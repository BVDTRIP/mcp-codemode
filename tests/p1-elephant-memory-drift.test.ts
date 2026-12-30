import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { McpRegistry } from "../src/registry/sqlite-registry.ts";
import { SnippetStore } from "../src/snippets/snippet-store.ts";
import { OperationalMemory } from "../src/memory/operational-memory.ts";
import { ExecutionRouter } from "../src/execution/execution-router.ts";
import { PolicyEngine } from "../src/execution/policy-engine.ts";

function createTestEnv(t: test.TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-p1-elephant-"));
  const registry = new McpRegistry(path.join(dir, "registry.sqlite"));
  const snippetStore = new SnippetStore(registry.db);
  const memory = new OperationalMemory(
    registry.db,
    snippetStore,
    () => registry.getCapabilityRevision(),
  );
  t.after(() => {
    registry.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, registry, snippetStore, memory };
}

test("getPreflightAdvisories emits low_reliability + failure_pattern for flaky tools and skips <3 runs or >=0.7 reliability", (t) => {
  const { memory } = createTestEnv(t);

  // Flaky tool: 4 runs, 1 success, 3 failures with known cause
  memory.recordToolKnowledge("fastsh__run_batch", { runs: 1, successes: 1 });
  memory.recordToolKnowledge("fastsh__run_batch", {
    runs: 3,
    failures: 3,
    recentCause: "use cmds instead of commands",
  });
  memory.recordFailure({
    canonicalId: "fastsh__run_batch",
    errorCode: "INVALID_PARAMS",
    errorMessage: "Missing required property 'cmds'",
    cause: "use cmds instead of commands",
  });

  // Too few runs (<3): 2 runs, 2 failures -> no advisory
  memory.recordToolKnowledge("fastsh__few_runs", {
    runs: 2,
    failures: 2,
    recentCause: "transient timeout",
  });

  // High reliability (>=0.7): 10 runs, 8 successes, 2 failures -> 0.8 reliability -> no advisory
  memory.recordToolKnowledge("fastsh__reliable", {
    runs: 10,
    successes: 8,
    failures: 2,
    recentCause: "occasional flake",
  });

  const advisories = memory.getPreflightAdvisories([
    "fastsh__run_batch",
    "fastsh__few_runs",
    "fastsh__reliable",
    "fastsh__unknown",
  ]);

  const flakyAdvisories = advisories.filter((a) => a.canonicalId === "fastsh__run_batch");
  assert.ok(flakyAdvisories.length >= 2, "expected low_reliability and failure_pattern advisories");

  const lowRel = flakyAdvisories.find((a) => a.kind === "low_reliability");
  assert.ok(lowRel, "expected low_reliability advisory");
  assert.equal(lowRel.reliabilityRate, 0.25);
  assert.equal(lowRel.recentCause, "use cmds instead of commands");
  assert.match(lowRel.message, /fastsh__run_batch/);

  const failPat = flakyAdvisories.find((a) => a.kind === "failure_pattern");
  assert.ok(failPat, "expected failure_pattern advisory");
  assert.equal(failPat.recentCause, "use cmds instead of commands");
  assert.match(failPat.message, /use cmds instead of commands/);

  assert.equal(
    advisories.filter((a) => a.canonicalId === "fastsh__few_runs").length,
    0,
    "must not advise for <3 runs",
  );
  assert.equal(
    advisories.filter((a) => a.canonicalId === "fastsh__reliable").length,
    0,
    "must not advise for >=0.7 reliability",
  );
  assert.equal(
    advisories.filter((a) => a.canonicalId === "fastsh__unknown").length,
    0,
    "must not advise for unknown tools",
  );
});

test("getPreflightAdvisories redacts secret-like tokens (sk-..., Bearer ..., ghp_...) in recorded errors", (t) => {
  const { registry, memory } = createTestEnv(t);

  const fakeSk = ["sk", "proj1234567890abcdefghij"].join("-");
  const fakeBearer = ["Bearer", "eyJhbGciOiJIUzI1NiJ9.tokenpayloadvalue"].join(" ");
  const fakeGhp = ["ghp", "ABCDEFGHIJKLMNOPQRSTUVWXYZ1234"].join("_");
  const now = new Date().toISOString();

  // Simulate legacy or unredacted rows already present in SQLite
  registry.db
    .prepare(
      `INSERT INTO tool_knowledge (
        id, canonical_id, scope_type, scope_id, runs, successes, failures,
        recent_causes_json, notes_json, trust_state, updated_at
      ) VALUES (?, ?, 'global', 'global', 4, 1, 3, ?, '[]', 'observed', ?)`,
    )
    .run(
      "tk-secret-1",
      "github__create_issue",
      JSON.stringify([`auth failed with ${fakeSk} and ${fakeBearer}`]),
      now,
    );

  registry.db
    .prepare(
      `INSERT INTO failure_memory (
        id, canonical_id, scope_type, scope_id, error_code, error_message,
        cause, tags_json, occurrences, trust_state, created_at, updated_at
      ) VALUES (?, ?, 'global', 'global', 'AUTH_ERROR', ?, ?, '[]', 3, 'observed', ?, ?)`,
    )
    .run(
      "fm-secret-1",
      "github__create_issue",
      `rejected token ${fakeGhp} using ${fakeBearer} and ${fakeSk}`,
      `bad credential ${fakeGhp}`,
      now,
      now,
    );

  const advisories = memory.getPreflightAdvisories(["github__create_issue"]);
  assert.ok(advisories.length >= 2);

  for (const adv of advisories) {
    assert.ok(!adv.message.includes(fakeSk), "sk- token leaked in message");
    assert.ok(!adv.message.includes(fakeBearer), "Bearer token leaked in message");
    assert.ok(!adv.message.includes(fakeGhp), "ghp_ token leaked in message");
    if (adv.recentCause) {
      assert.ok(!adv.recentCause.includes(fakeSk), "sk- token leaked in recentCause");
      assert.ok(!adv.recentCause.includes(fakeBearer), "Bearer token leaked in recentCause");
      assert.ok(!adv.recentCause.includes(fakeGhp), "ghp_ token leaked in recentCause");
    }
    assert.match(adv.message, /REDACTED/);
  }
});

test("detectSchemaDrift flags drifted snippets and workflows and autoDeprecate transitions trustState to deprecated", (t) => {
  const { memory } = createTestEnv(t);

  const driftedSnippet = memory.recordSnippet(
    {
      name: "batch-runner",
      description: "runs batched fastsh commands",
      code: "async () => await mcp.fastsh.run_batch({ cmds: ['pwd'] })",
      requiredServers: ["fastsh"],
      tags: ["batch"],
      source: "curated",
    },
    undefined,
    1,
    { fastsh__run_batch: "hash_old_v1" },
  );

  const stableSnippet = memory.recordSnippet(
    {
      name: "stable-runner",
      description: "runs stable fastsh command",
      code: "async () => await mcp.fastsh.run({ cmd: 'pwd' })",
      requiredServers: ["fastsh"],
      tags: ["run"],
      source: "curated",
    },
    undefined,
    1,
    { fastsh__run: "hash_stable_v1" },
  );

  const driftedWorkflow = memory.recordWorkflow(
    {
      name: "batch-workflow",
      description: "workflow using fastsh__run_batch",
      steps: [{ id: "s1", capabilityId: "fastsh__run_batch", arguments: { cmds: ["ls"] } }],
      tags: ["batch"],
    },
    undefined,
    1,
    { fastsh__run_batch: "hash_old_v1" },
  );

  const currentHashes = {
    fastsh__run_batch: "hash_new_v2",
    fastsh__run: "hash_stable_v1",
  };

  // Dry report (autoDeprecate omitted / false)
  const dryReport = memory.detectSchemaDrift(currentHashes);
  assert.equal(dryReport.driftedSnippets.length, 1);
  assert.equal(dryReport.driftedSnippets[0].id, driftedSnippet.id);
  assert.equal(dryReport.driftedSnippets[0].name, "batch-runner");
  assert.deepEqual(dryReport.driftedSnippets[0].changedCapabilities, ["fastsh__run_batch"]);

  assert.equal(dryReport.driftedWorkflows.length, 1);
  assert.equal(dryReport.driftedWorkflows[0].id, driftedWorkflow.id);
  assert.equal(dryReport.driftedWorkflows[0].name, "batch-workflow");
  assert.deepEqual(dryReport.driftedWorkflows[0].changedCapabilities, ["fastsh__run_batch"]);

  // Still observed when autoDeprecate is not true
  assert.equal(memory.getSnippet(driftedSnippet.id)?.trustState, "observed");
  assert.equal(memory.getWorkflow(driftedWorkflow.id)?.trustState, "observed");

  // Now with autoDeprecate: true
  const depReport = memory.detectSchemaDrift(currentHashes, { autoDeprecate: true });
  assert.equal(depReport.driftedSnippets.length, 1);
  assert.equal(depReport.driftedWorkflows.length, 1);
  assert.equal(memory.getSnippet(driftedSnippet.id)?.trustState, "deprecated");
  assert.equal(memory.getWorkflow(driftedWorkflow.id)?.trustState, "deprecated");
  assert.equal(memory.getSnippet(stableSnippet.id)?.trustState, "observed");
});

test("ExecutionRouter attaches non-blocking pre-flight advisories to warnings on plan and execute", async (t) => {
  const { registry, snippetStore, memory } = createTestEnv(t);
  registry.upsertServer({
    serverId: "fastsh",
    transport: "unknown",
    originSource: "test",
    state: "CONNECTED",
    toolCount: 1,
  });
  registry.upsertCapabilities(
    "fastsh",
    [
      {
        name: "run_batch",
        description: "Run batch commands",
        inputSchema: { type: "object", properties: { cmds: { type: "array" } } },
        annotations: { readOnlyHint: true },
      },
    ],
    "LIVE_MCP",
  );

  // Record 4 runs / 3 failures to trigger Elephant pre-flight advisories
  memory.recordToolKnowledge("fastsh__run_batch", { runs: 1, successes: 1 });
  memory.recordToolKnowledge("fastsh__run_batch", {
    runs: 3,
    failures: 3,
    recentCause: "use cmds instead of commands",
  });

  const mockConnMgr = {
    callTool: async () => ({ content: [{ type: "text", text: "batch ok" }], isError: false }),
    checkPrerequisites: async () => ({ ok: true, offlinePorts: [] }),
  } as any;

  const router = new ExecutionRouter({
    registry,
    connectionManager: mockConnMgr,
    policyEngine: new PolicyEngine(registry.db, {
      defaultAction: "allow",
      defaultRateLimitPerMin: 60,
      serverPolicies: {},
      toolPatternPolicies: [],
      toolOverrides: {},
    }),
    getEnabledServers: () => new Set(["fastsh"]),
    activeProfileName: () => "pilot",
    snippetStore,
    operationalMemory: memory,
  });

  // 1. planExecution (single)
  const singlePlan = router.planExecution({
    mode: "single",
    capabilityId: "fastsh__run_batch",
    arguments: { cmds: ["echo hi"] },
  });
  assert.equal(singlePlan.valid, true);
  assert.equal(singlePlan.requiresApproval, false);
  assert.ok(
    singlePlan.warnings.some((w) => w.includes("fastsh__run_batch") && w.includes("use cmds instead of commands")),
    `expected preflight advisory in singlePlan.warnings, got: ${JSON.stringify(singlePlan.warnings)}`,
  );

  // 2. planExecution (workflow)
  const wfPlan = router.planExecution({
    mode: "workflow",
    steps: [{ id: "s1", capabilityId: "fastsh__run_batch", arguments: { cmds: ["echo hi"] } }],
  });
  assert.equal(wfPlan.valid, true);
  assert.ok(
    wfPlan.warnings.some((w) => w.includes("fastsh__run_batch")),
    `expected preflight advisory in wfPlan.warnings, got: ${JSON.stringify(wfPlan.warnings)}`,
  );

  // 3. executeSingle: succeeds (non-blocking) and attaches warnings
  const singleRes = await router.executeSingle({
    capabilityId: "fastsh__run_batch",
    arguments: { cmds: ["echo hi"] },
  });
  assert.equal(singleRes.status, "COMPLETED");
  assert.ok(
    (singleRes.warnings ?? []).some((w) => w.includes("fastsh__run_batch") && w.includes("use cmds instead of commands")),
    `expected preflight advisory in singleRes.warnings, got: ${JSON.stringify(singleRes.warnings)}`,
  );

  // 4. executeWorkflow: succeeds (non-blocking) and attaches warnings
  const wfRes = await router.executeWorkflow({
    steps: [{ id: "s1", capabilityId: "fastsh__run_batch", arguments: { cmds: ["echo hi"] } }],
  });
  assert.equal(wfRes.status, "COMPLETED");
  assert.ok(
    (wfRes.warnings ?? []).some((w) => w.includes("fastsh__run_batch")),
    `expected preflight advisory in wfRes.warnings, got: ${JSON.stringify(wfRes.warnings)}`,
  );

  // 5. Router without operationalMemory safely no-ops
  const bareRouter = new ExecutionRouter({
    registry,
    connectionManager: mockConnMgr,
    policyEngine: new PolicyEngine(registry.db, {
      defaultAction: "allow",
      defaultRateLimitPerMin: 60,
      serverPolicies: {},
      toolPatternPolicies: [],
      toolOverrides: {},
    }),
    getEnabledServers: () => new Set(["fastsh"]),
    activeProfileName: () => "pilot",
  });
  const bareRes = await bareRouter.executeSingle({
    capabilityId: "fastsh__run_batch",
    arguments: { cmds: ["echo hi"] },
  });
  assert.equal(bareRes.status, "COMPLETED");
});
