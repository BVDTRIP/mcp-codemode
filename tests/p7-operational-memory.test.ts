import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { McpRegistry } from "../src/registry/sqlite-registry.ts";
import { SnippetStore } from "../src/snippets/snippet-store.ts";
import { CapabilityDiscoveryEngine } from "../src/discovery/discovery-engine.ts";
import { ExecutionRouter } from "../src/execution/execution-router.ts";
import { PolicyEngine } from "../src/execution/policy-engine.ts";
import { OperationalMemory } from "../src/memory/operational-memory.ts";

function createTestEnv(t: test.TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-p7-mem-"));
  const registry = new McpRegistry(path.join(dir, "registry.sqlite"));
  const snippetStore = new SnippetStore(registry.db);
  const memory = new OperationalMemory(registry.db, snippetStore, () => registry.getCapabilityRevision());
  t.after(() => {
    registry.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, registry, snippetStore, memory };
}

test("new snippet/workflow starts as observed; promotion to validated requires explicit verification evidence", (t) => {
  const { memory } = createTestEnv(t);

  const snip = memory.recordSnippet({
    name: "fetch user",
    description: "fetch user profile and preferences",
    code: "async () => { const a = await mcp.srv.one({}); const b = await mcp.srv.two({}); return [a, b]; }",
    requiredServers: ["srv"],
    tags: ["user"],
    source: "auto",
  });
  assert.equal(snip.trustState, "observed");
  assert.equal(snip.scopeType, "global");
  assert.equal(snip.scopeId, "global");
  assert.equal(snip.version, 1);

  assert.throws(
    () => memory.promoteTrustState("snippet", snip.id, "validated", {}),
    /verification evidence/i,
  );
  assert.throws(
    () => memory.promoteTrustState("snippet", snip.id, "validated", { verifiedExecutions: 1 }),
    /verification evidence/i,
  );

  // observed -> candidate requires successes >= 1
  assert.throws(
    () => memory.promoteTrustState("snippet", snip.id, "candidate", {}),
    /success/i,
  );
  memory.recordSnippetRun(snip.id, true, 12);
  memory.promoteTrustState("snippet", snip.id, "candidate", { reason: "ran once" });
  const asCandidate = memory.getSnippet(snip.id);
  assert.equal(asCandidate?.trustState, "candidate");

  memory.promoteTrustState("snippet", snip.id, "validated", {
    verifiedExecutions: 1,
    lastVerificationStatus: "verified",
    reason: "verified output",
  });
  assert.equal(memory.getSnippet(snip.id)?.trustState, "validated");

  const wf = memory.recordWorkflow({
    name: "sync pipeline",
    description: "pull then push records",
    steps: [
      { id: "s1", capabilityId: "srv__pull", arguments: {} },
      { id: "s2", capabilityId: "srv__push", arguments: {}, dependsOn: ["s1"] },
    ],
    tags: ["sync"],
  });
  assert.equal(wf.trustState, "observed");
  assert.throws(
    () => memory.promoteTrustState("workflow", wf.id, "validated", {}),
    /verification evidence/i,
  );
  memory.promoteTrustState("workflow", wf.id, "validated", {
    verifiedExecutions: 1,
    lastVerificationStatus: "verified",
    operatorApproved: true,
  });
  assert.equal(memory.getWorkflow(wf.id)?.trustState, "validated");
});

test("scope isolation separates project alpha, project beta, and agent scopes while sharing global", (t) => {
  const { memory } = createTestEnv(t);

  const globalWf = memory.recordWorkflow(
    {
      name: "shared deploy",
      description: "deploy release artifact",
      steps: [{ id: "s1", capabilityId: "srv__deploy", arguments: {} }],
      tags: ["deploy"],
    },
    { scopeType: "global", scopeId: "global" },
  );
  const alphaWf = memory.recordWorkflow(
    {
      name: "alpha deploy",
      description: "deploy alpha release artifact",
      steps: [{ id: "s1", capabilityId: "srv__deploy", arguments: { env: "alpha" } }],
      tags: ["deploy"],
    },
    { scopeType: "project", scopeId: "alpha" },
  );
  const betaWf = memory.recordWorkflow(
    {
      name: "beta deploy",
      description: "deploy beta release artifact",
      steps: [{ id: "s1", capabilityId: "srv__deploy", arguments: { env: "beta" } }],
      tags: ["deploy"],
    },
    { scopeType: "project", scopeId: "beta" },
  );

  memory.recordFailure(
    {
      canonicalId: "srv__deploy",
      errorCode: "ALPHA_ONLY_ERR",
      errorMessage: "alpha deployment quota exceeded",
      cause: "quota",
    },
    { scopeType: "project", scopeId: "alpha" },
  );
  memory.recordFailure(
    {
      canonicalId: "srv__deploy",
      errorCode: "GLOBAL_ERR",
      errorMessage: "global network timeout on deploy",
      cause: "timeout",
    },
    { scopeType: "global", scopeId: "global" },
  );

  const alphaHits = memory.searchMemory("deploy", {
    scope: { scopeType: "project", scopeId: "alpha" },
    kinds: ["workflow", "failure"],
  });
  const alphaIds = alphaHits.map((h) => h.id);
  assert.ok(alphaIds.includes(globalWf.id));
  assert.ok(alphaIds.includes(alphaWf.id));
  assert.ok(!alphaIds.includes(betaWf.id));
  assert.ok(alphaHits.some((h) => h.kind === "failure" && h.summary.includes("alpha deployment quota")));
  assert.ok(alphaHits.some((h) => h.kind === "failure" && h.summary.includes("global network timeout")));

  const betaHits = memory.searchMemory("deploy", {
    scope: { scopeType: "project", scopeId: "beta" },
    kinds: ["workflow", "failure"],
  });
  const betaIds = betaHits.map((h) => h.id);
  assert.ok(betaIds.includes(globalWf.id));
  assert.ok(betaIds.includes(betaWf.id));
  assert.ok(!betaIds.includes(alphaWf.id));
  assert.ok(!betaHits.some((h) => h.kind === "failure" && h.summary.includes("alpha deployment quota")));
  assert.ok(betaHits.some((h) => h.kind === "failure" && h.summary.includes("global network timeout")));
});

test("schema revision invalidation marks workflows pinned to changed schemaHashes as deprecated", (t) => {
  const { memory } = createTestEnv(t);

  const wf = memory.recordWorkflow(
    {
      name: "pinned workflow",
      description: "calls srv__tool with pinned schema",
      steps: [{ id: "s1", capabilityId: "srv__tool", arguments: {} }],
    },
    { scopeType: "global", scopeId: "global" },
    1,
    { srv__tool: "hash_v1" },
  );
  memory.promoteTrustState("workflow", wf.id, "validated", {
    verifiedExecutions: 1,
    lastVerificationStatus: "verified",
  });

  const unchanged = memory.invalidateStaleByCapabilityRevision(2, { srv__tool: "hash_v1" });
  assert.equal(unchanged, 0);
  assert.equal(memory.getWorkflow(wf.id)?.trustState, "validated");

  const invalidated = memory.invalidateStaleByCapabilityRevision(3, { srv__tool: "hash_v2" });
  assert.equal(invalidated, 1);
  assert.equal(memory.getWorkflow(wf.id)?.trustState, "deprecated");
});

test("secret scanning rejects saving memory containing recognizable credentials", (t) => {
  const { memory } = createTestEnv(t);
  const fakeBearer = ["Bearer", ["secret", "token", "value", "12345"].join("_")].join(" ");

  assert.throws(() => {
    memory.recordSnippet({
      name: "bad snippet",
      description: `uses ${fakeBearer}`,
      code: "async () => 1",
      source: "curated",
    });
  }, /credential|secret/i);

  assert.throws(() => {
    memory.recordWorkflow({
      name: "bad wf",
      description: "normal",
      steps: [{ id: "s1", capabilityId: "srv__t", arguments: { auth: fakeBearer } }],
    });
  }, /credential|secret/i);

  assert.throws(() => {
    memory.recordFailure({
      canonicalId: "srv__t",
      errorCode: "AUTH_FAIL",
      errorMessage: `failed with ${fakeBearer}`,
    });
  }, /credential|secret/i);

  assert.throws(() => {
    memory.recordToolKnowledge("srv__t", {
      notes: `remember ${fakeBearer}`,
    });
  }, /credential|secret/i);
});

test("failure memory and tool knowledge integrate with ExecutionRouter and CapabilityDiscoveryEngine.getDetails() gated by CODEMODE_ENABLE_P7", async (t) => {
  const { registry, snippetStore, memory } = createTestEnv(t);
  registry.upsertServer({
    serverId: "srv",
    transport: "unknown",
    originSource: "test",
    state: "CONNECTED",
    toolCount: 1,
  });
  registry.upsertCapabilities(
    "srv",
    [{ name: "flaky", description: "sometimes fails", inputSchema: { type: "object", properties: {} } }],
    "LIVE_MCP",
  );

  let callCount = 0;
  const mockConnMgr = {
    callTool: async () => {
      callCount++;
      if (callCount === 1) {
        return { content: [{ type: "text", text: "ok" }], isError: false };
      }
      return { content: [{ type: "text", text: "upstream rate limit" }], isError: true };
    },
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
    getEnabledServers: () => new Set(["srv"]),
    activeProfileName: () => "pilot",
    snippetStore,
    operationalMemory: memory,
  });

  const r1 = await router.executeSingle({ capabilityId: "srv__flaky", arguments: {} });
  assert.equal(r1.status, "COMPLETED");
  const r2 = await router.executeSingle({ capabilityId: "srv__flaky", arguments: {} });
  assert.equal(r2.status, "FAILED");

  const knowledge = memory.getToolKnowledge("srv__flaky");
  assert.equal(knowledge.runs, 2);
  assert.equal(knowledge.successes, 1);
  assert.equal(knowledge.failures, 1);
  assert.equal(knowledge.reliabilityRate, 0.5);
  assert.ok(knowledge.recentCauses.some((c) => /rate limit/i.test(c)));

  const discovery = new CapabilityDiscoveryEngine(
    registry,
    () => new Set(["srv"]),
    undefined,
    snippetStore,
    memory,
  );

  const prevFlag = process.env.CODEMODE_ENABLE_P7;
  try {
    process.env.CODEMODE_ENABLE_P7 = "true";
    const detailsEnabled = await discovery.getDetails({ capabilityIds: ["srv__flaky"] });
    assert.equal(detailsEnabled.length, 1);
    assert.ok(detailsEnabled[0].toolKnowledge);
    assert.equal(detailsEnabled[0].toolKnowledge?.runs, 2);
    assert.equal(detailsEnabled[0].toolKnowledge?.reliabilityRate, 0.5);

    process.env.CODEMODE_ENABLE_P7 = "false";
    const detailsDisabled = await discovery.getDetails({ capabilityIds: ["srv__flaky"] });
    assert.equal(detailsDisabled[0].toolKnowledge, undefined);
  } finally {
    if (prevFlag === undefined) delete process.env.CODEMODE_ENABLE_P7;
    else process.env.CODEMODE_ENABLE_P7 = prevFlag;
  }
});

test("recordSnippet refuses cross-scope hijack and preserves validated trust state on duplicate code", (t) => {
  const { memory } = createTestEnv(t);
  const sharedCode = "async () => { const a = await mcp.srv.one({}); return a; }";
  const alphaScope = { scopeType: "project" as const, scopeId: "alpha" };
  const betaScope = { scopeType: "project" as const, scopeId: "beta" };

  const savedAlpha = memory.recordSnippet(
    { name: "alpha snippet", description: "owned by alpha", code: sharedCode, source: "curated" },
    alphaScope,
  );
  memory.promoteTrustState("snippet", savedAlpha.id, "validated", {
    verifiedExecutions: 1,
    lastVerificationStatus: "verified",
  });

  // Cross-scope re-save must throw and leave alpha intact
  assert.throws(
    () =>
      memory.recordSnippet(
        { name: "beta hijack", description: "hijack", code: sharedCode, source: "curated" },
        betaScope,
      ),
    /scope conflict/i,
  );
  const afterHijack = memory.getSnippet(savedAlpha.id);
  assert.equal(afterHijack?.scopeType, "project");
  assert.equal(afterHijack?.scopeId, "alpha");
  assert.equal(afterHijack?.trustState, "validated");

  // Same-scope re-save preserves trust_state
  const resaved = memory.recordSnippet(
    { name: "alpha snippet", description: "owned by alpha", code: sharedCode, source: "curated" },
    alphaScope,
  );
  assert.equal(resaved.trustState, "validated");
  assert.equal(resaved.scopeId, "alpha");
});

test("searchMemory queries tool_knowledge with scope and minTrustState filters", (t) => {
  const { memory } = createTestEnv(t);
  memory.recordToolKnowledge(
    "srv__indexer",
    { runs: 4, successes: 4, notes: "prefers incremental indexing", recentCause: "none" },
    { scopeType: "project", scopeId: "alpha" },
  );
  memory.recordToolKnowledge(
    "srv__indexer",
    { runs: 2, successes: 1, failures: 1, notes: "beta indexing quirk", recentCause: "timeout" },
    { scopeType: "project", scopeId: "beta" },
  );

  const alphaHits = memory.searchMemory("indexing", {
    scope: { scopeType: "project", scopeId: "alpha" },
    kinds: ["tool_knowledge"],
  });
  assert.equal(alphaHits.length, 1);
  assert.equal(alphaHits[0].kind, "tool_knowledge");
  assert.equal(alphaHits[0].canonicalId, "srv__indexer");
  assert.match(alphaHits[0].summary, /incremental/i);
  assert.equal(alphaHits[0].reliabilityRate, 1);

  const validatedOnly = memory.searchMemory("indexing", {
    scope: { scopeType: "project", scopeId: "alpha" },
    kinds: ["tool_knowledge"],
    minTrustState: "validated",
  });
  assert.equal(validatedOnly.length, 0);
});

test("promoteTrustState rejects cross-scope mutation and recordWorkflowRun advances counters", (t) => {
  const { memory } = createTestEnv(t);
  const alphaScope = { scopeType: "project" as const, scopeId: "alpha" };
  const betaScope = { scopeType: "project" as const, scopeId: "beta" };

  const wf = memory.recordWorkflow(
    {
      name: "alpha wf",
      description: "scoped workflow",
      steps: [{ id: "s1", capabilityId: "srv__op", arguments: {} }],
    },
    alphaScope,
  );

  assert.throws(
    () =>
      memory.promoteTrustState(
        "workflow",
        wf.id,
        "deprecated",
        { reason: "cross-scope attempt" },
        betaScope,
      ),
    /scope violation/i,
  );
  assert.equal(memory.getWorkflow(wf.id)?.trustState, "observed");

  memory.recordWorkflowRun(wf.id, true);
  assert.equal(memory.getWorkflow(wf.id)?.runs, 1);
  assert.equal(memory.getWorkflow(wf.id)?.successes, 1);

  memory.promoteTrustState("workflow", wf.id, "candidate", { reason: "ran once" }, alphaScope);
  assert.equal(memory.getWorkflow(wf.id)?.trustState, "candidate");
});
