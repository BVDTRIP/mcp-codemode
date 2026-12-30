import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { McpConnectionManager } from "../src/connection/connection-manager.ts";
import { ExecutionPlanner } from "../src/execution/execution-planner.ts";
import { ExecutionRouter } from "../src/execution/execution-router.ts";
import { PolicyEngine } from "../src/execution/policy-engine.ts";
import { McpRegistry } from "../src/registry/sqlite-registry.ts";
import { analyzeSandboxCode, analyzeSandboxCodeDetailed } from "../src/security/ast-preflight.ts";

function createTestEnv() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-p5-test-"));
  const reg = new McpRegistry(path.join(tmpDir, "reg.sqlite"));

  reg.upsertServer({
    serverId: "fastsh",
    transport: "stdio",
    command: "fastsh",
    originSource: "test",
    state: "CONNECTED",
    toolCount: 3,
  });
  reg.upsertCapabilities(
    "fastsh",
    [
      {
        name: "read_file",
        description: "Read a file",
        inputSchema: { type: "object", properties: { path: { type: "string" } } },
        annotations: { readOnlyHint: true },
      },
      {
        name: "list_dir",
        description: "List directory contents",
        inputSchema: { type: "object", properties: { path: { type: "string" } } },
        annotations: { readOnlyHint: true },
      },
      {
        name: "run",
        description: "Run shell command",
        inputSchema: { type: "object", properties: { cmd: { type: "string" } } },
        annotations: { readOnlyHint: false },
      },
      {
        name: "unannotated_op",
        description: "Tool with omitted annotations",
        inputSchema: { type: "object", properties: {} },
      },
    ],
    "LIVE_MCP",
    { enrichment: { enabledInPilot: true } },
  );

  reg.upsertServer({
    serverId: "github",
    transport: "stdio",
    command: "github-mcp",
    originSource: "test",
    state: "CONNECTED",
    toolCount: 2,
  });
  reg.upsertCapabilities(
    "github",
    [
      {
        name: "get_issue",
        description: "Fetch issue details",
        inputSchema: { type: "object", properties: { id: { type: "number" } } },
        annotations: { readOnlyHint: true },
      },
      {
        name: "delete_repo",
        description: "Delete a repository",
        inputSchema: { type: "object", properties: { repo: { type: "string" } } },
        annotations: { destructiveHint: true },
      },
    ],
    "LIVE_MCP",
    { enrichment: { enabledInPilot: true } },
  );

  const policy = new PolicyEngine(
    reg.db,
    {
      defaultAction: "allow",
      defaultRateLimitPerMin: 100,
      serverPolicies: {},
      toolPatternPolicies: [
        { pattern: "^delete_", action: "require_confirmation", reason: "Destructive delete operation" },
      ],
      toolOverrides: {},
    },
    { hmacSecret: "test-p5-secret" },
  );

  const enabled = new Set(["fastsh", "github"]);
  const connMgr = new McpConnectionManager();
  let callToolInvocations = 0;
  connMgr.callTool = (async () => {
    callToolInvocations++;
    throw new Error("Upstream callTool must NOT be invoked during planning");
  }) as typeof connMgr.callTool;

  const planner = new ExecutionPlanner(reg, policy, () => enabled);
  const router = new ExecutionRouter({
    registry: reg,
    connectionManager: connMgr,
    policyEngine: policy,
    getEnabledServers: () => enabled,
    activeProfileName: () => "pilot",
    auditLogPath: path.join(tmpDir, "audit.jsonl"),
  });

  return {
    reg,
    policy,
    planner,
    router,
    getCallToolInvocations: () => callToolInvocations,
    close() {
      reg.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

test("AST preflight tracks local mcp aliases and rejects computed access + aliased eval/Function", () => {
  const computedOnAlias = analyzeSandboxCode(
    `async () => { const m = mcp; const ns = m.fastsh; return ns["run"]({}); }`,
  );
  assert.equal(computedOnAlias.ok, false);
  assert.ok(computedOnAlias.violations.some((v) => /computed access/i.test(v)));
  assert.deepEqual(computedOnAlias.referencedNamespaces, ["fastsh"]);

  const aliasedEval = analyzeSandboxCode(`async () => { const e = eval; return e("1"); }`);
  assert.equal(aliasedEval.ok, false);
  assert.ok(aliasedEval.violations.some((v) => /eval/i.test(v)));

  const aliasedFn = analyzeSandboxCode(`async () => { const F = Function; return new F("return 1")(); }`);
  assert.equal(aliasedFn.ok, false);
  assert.ok(aliasedFn.violations.some((v) => /Function/i.test(v)));

  const destructuredEval = analyzeSandboxCode(`async () => { const { eval: e } = globalThis; return e("1"); }`);
  assert.equal(destructuredEval.ok, false);
  assert.ok(destructuredEval.violations.some((v) => /eval/i.test(v)));

  const destructuredFn = analyzeSandboxCode(`async () => { const { Function: F } = globalThis; return F("1"); }`);
  assert.equal(destructuredFn.ok, false);
  assert.ok(destructuredFn.violations.some((v) => /Function/i.test(v)));

  const benignAlias = analyzeSandboxCodeDetailed(
    `async () => { const m = mcp; const ns = m.fastsh; return await ns.read_file({ path: "a.txt" }); }`,
  );
  assert.equal(benignAlias.ok, true);
  assert.deepEqual(benignAlias.referencedNamespaces, ["fastsh"]);
  assert.deepEqual(benignAlias.referencedCalls, [
    { namespace: "fastsh", method: "read_file", inPromiseAll: false },
  ]);
});

test("ExecutionPlanner.planWorkflow groups independent read_only steps and isolates mutating/approval steps", () => {
  const fx = createTestEnv();
  try {
    const plan = fx.planner.planWorkflow([
      { id: "s1", capabilityId: "fastsh__read_file", arguments: { path: "a.ts" } },
      { id: "s2", capabilityId: "fastsh__list_dir", arguments: { path: "." } },
      { id: "s3", capabilityId: "fastsh__run", arguments: { cmd: "npm test" }, dependsOn: ["s1", "s2"] },
      { id: "s4", capabilityId: "github__delete_repo", arguments: { repo: "demo" }, dependsOn: ["s3"] },
    ]);

    assert.equal(plan.valid, true);
    assert.equal(plan.mode, "workflow");
    assert.ok(plan.riskScore > 0);
    assert.equal(plan.requiresApproval, true);

    assert.equal(plan.waves.length, 3);
    assert.equal(plan.waves[0].parallel, true);
    assert.deepEqual(
      plan.waves[0].steps.map((s) => s.id),
      ["s1", "s2"],
    );

    assert.equal(plan.waves[1].parallel, false);
    assert.equal(plan.waves[1].steps.length, 1);
    assert.equal(plan.waves[1].steps[0].id, "s3");
    assert.equal(plan.waves[1].steps[0].safetyClass, "mutating");

    assert.equal(plan.waves[2].parallel, false);
    assert.equal(plan.waves[2].steps.length, 1);
    assert.equal(plan.waves[2].steps[0].id, "s4");
    assert.equal(plan.waves[2].steps[0].safetyClass, "approval_required");

    // Two independent mutating steps in the same topological layer must NEVER be parallelized
    const twoMutating = fx.planner.planWorkflow([
      { id: "m1", capabilityId: "fastsh__run", arguments: { cmd: "echo 1 > a.txt" } },
      { id: "m2", capabilityId: "fastsh__run", arguments: { cmd: "echo 2 > b.txt" } },
    ]);
    assert.equal(twoMutating.valid, true);
    assert.equal(twoMutating.waves.length, 2);
    for (const wave of twoMutating.waves) {
      assert.equal(wave.parallel, false);
      assert.equal(wave.steps.length, 1);
    }

    // Destructive-arg-guard on fastsh__run escalates to approval_required
    const destructiveArgs = fx.planner.planWorkflow([
      { id: "d1", capabilityId: "fastsh__run", arguments: { cmd: "git reset --hard HEAD~1" } },
    ]);
    assert.equal(destructiveArgs.valid, true);
    assert.equal(destructiveArgs.requiresApproval, true);
    assert.equal(destructiveArgs.waves[0].steps[0].safetyClass, "approval_required");

    // Unannotated tools (annotations: null/omitted) default conservatively to mutating and are NOT auto-parallelized
    const unannotated = fx.planner.planWorkflow([
      { id: "u1", capabilityId: "fastsh__unannotated_op", arguments: {} },
      { id: "u2", capabilityId: "fastsh__unannotated_op", arguments: {} },
    ]);
    assert.equal(unannotated.valid, true);
    assert.equal(unannotated.waves.length, 2);
    for (const wave of unannotated.waves) {
      assert.equal(wave.parallel, false);
      assert.equal(wave.steps.length, 1);
      assert.equal(wave.steps[0].safetyClass, "mutating");
    }
  } finally {
    fx.close();
  }
});

test("ExecutionPlanner.planWorkflow detects CYCLE_DETECTED and UNKNOWN_DEPENDENCY", () => {
  const fx = createTestEnv();
  try {
    const cyclePlan = fx.planner.planWorkflow([
      { id: "a", capabilityId: "fastsh__read_file", arguments: {}, dependsOn: ["b"] },
      { id: "b", capabilityId: "fastsh__list_dir", arguments: {}, dependsOn: ["a"] },
    ]);
    assert.equal(cyclePlan.valid, false);
    assert.ok(cyclePlan.errors?.some((e) => e.includes("CYCLE_DETECTED")));

    const missingDepPlan = fx.planner.planWorkflow([
      { id: "a", capabilityId: "fastsh__read_file", arguments: {}, dependsOn: ["nonexistent"] },
    ]);
    assert.equal(missingDepPlan.valid, false);
    assert.ok(missingDepPlan.errors?.some((e) => e.includes("UNKNOWN_DEPENDENCY")));
  } finally {
    fx.close();
  }
});

test("ExecutionPlanner.planCode extracts aliased mcp calls, flags approval and Promise.all mutations", () => {
  const fx = createTestEnv();
  try {
    const plan = fx.planner.planCode(`
      async () => {
        const m = mcp;
        const sh = m.fastsh;
        const gh = m.github;
        return await Promise.all([
          sh.run({ cmd: "echo mutate" }),
          gh.delete_repo({ repo: "demo" })
        ]);
      }
    `);

    assert.equal(plan.valid, true);
    assert.equal(plan.mode, "code");
    assert.equal(plan.requiresApproval, true);
    assert.ok(plan.riskScore > 0);
    assert.ok(
      plan.warnings.some((w) => /Promise\.all/i.test(w)),
      `expected Promise.all mutation warning, got: ${JSON.stringify(plan.warnings)}`,
    );
  } finally {
    fx.close();
  }
});

test("ExecutionRouter.planExecution supports single, workflow, and code modes without invoking upstream tools", () => {
  const fx = createTestEnv();
  try {
    const singlePlan = fx.router.planExecution({
      mode: "single",
      capabilityId: "fastsh__read_file",
      arguments: { path: "README.md" },
    });
    assert.equal(singlePlan.valid, true);
    assert.equal(singlePlan.mode, "single");
    assert.equal(singlePlan.waves.length, 1);

    const wfPlan = fx.router.planExecution({
      mode: "workflow",
      steps: [
        { id: "r1", capabilityId: "fastsh__read_file", arguments: { path: "a" } },
        { id: "r2", capabilityId: "github__get_issue", arguments: { id: 1 } },
      ],
    });
    assert.equal(wfPlan.valid, true);
    assert.equal(wfPlan.mode, "workflow");
    assert.equal(wfPlan.waves[0].parallel, true);

    const codePlan = fx.router.planExecution({
      mode: "code",
      code: `async () => await mcp.fastsh.read_file({ path: "a" })`,
    });
    assert.equal(codePlan.valid, true);
    assert.equal(codePlan.mode, "code");

    assert.equal(fx.getCallToolInvocations(), 0);
  } finally {
    fx.close();
  }
});

test("CODEMODE_ENABLE_P5=false disables parallel wave grouping", () => {
  const fx = createTestEnv();
  const prev = process.env.CODEMODE_ENABLE_P5;
  process.env.CODEMODE_ENABLE_P5 = "false";
  try {
    const plan = fx.planner.planWorkflow([
      { id: "r1", capabilityId: "fastsh__read_file", arguments: { path: "a" } },
      { id: "r2", capabilityId: "fastsh__list_dir", arguments: { path: "." } },
    ]);
    assert.equal(plan.valid, true);
    assert.equal(plan.waves.length, 2);
    assert.equal(plan.waves[0].parallel, false);
    assert.equal(plan.waves[1].parallel, false);
  } finally {
    if (prev === undefined) delete process.env.CODEMODE_ENABLE_P5;
    else process.env.CODEMODE_ENABLE_P5 = prev;
    fx.close();
  }
});
