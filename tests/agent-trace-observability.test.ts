import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { McpRegistry } from "../src/registry/sqlite-registry.ts";
import { McpConnectionManager } from "../src/connection/connection-manager.ts";
import { PolicyEngine } from "../src/execution/policy-engine.ts";
import { CapabilityDiscoveryEngine } from "../src/discovery/discovery-engine.ts";
import { ExecutionRouter } from "../src/execution/execution-router.ts";
import { SnippetStore } from "../src/snippets/snippet-store.ts";
import { OperationalMemory } from "../src/memory/operational-memory.ts";
import { AgentCoordinator } from "../src/orchestration/agent-coordinator.ts";
import { VerificationEngine } from "../src/verification/verification-engine.ts";
import { AdaptivePerformanceEngine } from "../src/performance/adaptive-engine.ts";
import { orchestrateTurn } from "../src/discovery/orchestrate-turn.ts";
import { AgentTraceStore, TRACE_PHASE_ORDER, type ReconstructedTracePhase } from "../src/observability/trace-store.ts";

function createObservabilityHarness() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "codemode-obs-"));
  const dbPath = path.join(tmpDir, "registry.sqlite");
  const auditLogPath = path.join(tmpDir, "audit.jsonl");
  const rizzoLogPath = path.join(tmpDir, "rizzo-decisions.jsonl");

  const registry = new McpRegistry(dbPath);
  registry.upsertServer({
    serverId: "alpha",
    transport: "stdio",
    command: "node",
    args: [],
    originSource: "test",
    state: "CONNECTED",
    toolCount: 2,
  });
  registry.upsertServer({
    serverId: "cold_srv",
    transport: "stdio",
    command: "node",
    args: [],
    originSource: "test",
    state: "COLD_ONLY",
    toolCount: 1,
  });
  registry.upsertCapabilities(
    "alpha",
    [
      {
        name: "fetch_item",
        description: "Fetch an item by ID and apiToken",
        inputSchema: {
          type: "object",
          properties: {
            id: { type: "string" },
            apiToken: { type: "string" },
          },
          required: ["id"],
        },
        annotations: { readOnlyHint: true },
      },
      {
        name: "purge_item",
        description: "Delete an item permanently",
        inputSchema: {
          type: "object",
          properties: { id: { type: "string" } },
          required: ["id"],
        },
        annotations: { destructiveHint: true },
      },
    ],
    "LIVE_MCP",
    { enrichment: { enabledInPilot: true, category: "storage" } },
  );
  registry.upsertCapabilities(
    "cold_srv",
    [
      {
        name: "archive_item",
        description: "Archive item to cold storage",
        inputSchema: {
          type: "object",
          properties: { id: { type: "string" } },
          required: ["id"],
        },
      },
    ],
    "CACHE_SNAPSHOT",
    { enrichment: { enabledInPilot: false, category: "storage" } },
  );

  const enabled = new Set(["alpha"]);
  const connMgr = new McpConnectionManager();
  connMgr.callTool = async (serverId, toolName, args) => {
    if (serverId === "alpha" && toolName === "fetch_item") {
      if (args?.id === "boom") {
        return {
          content: [{ type: "text", text: "UPSTREAM_TIMEOUT: timed out after 500ms" }],
          isError: true,
        };
      }
      return {
        content: [{ type: "text", text: JSON.stringify({ id: args?.id, status: "active" }) }],
        structuredContent: { id: args?.id, status: "active" },
      };
    }
    throw new Error(`Unexpected upstream tool ${serverId}__${toolName}`);
  };

  const policyEngine = new PolicyEngine(registry.db, {
    defaultAction: "allow",
    defaultRateLimitPerMin: 120,
    serverPolicies: {},
    toolPatternPolicies: [
      { pattern: "purge_.*", action: "require_confirmation", reason: "Destructive purge requires operator approval" },
    ],
    toolOverrides: {},
  });

  const snippetStore = new SnippetStore(registry.db);
  const operationalMemory = new OperationalMemory(registry.db, snippetStore);
  const agentCoordinator = new AgentCoordinator({ db: registry.db });
  const verificationEngine = new VerificationEngine(registry.db);
  const adaptiveEngine = new AdaptivePerformanceEngine(registry.db);
  const traceStore = new AgentTraceStore({
    db: registry.db,
    registry,
    policyEngine,
    operationalMemory,
    agentCoordinator,
    verificationEngine,
    adaptiveEngine,
    auditLogPath,
    rizzoDecisionLogPath: rizzoLogPath,
    getActiveProfile: () => "pilot",
    getEnabledServers: () => enabled,
  });

  const discovery = new CapabilityDiscoveryEngine(
    registry,
    () => enabled,
    (cap) => policyEngine.evaluate(cap).action,
    snippetStore,
    operationalMemory,
    adaptiveEngine,
    traceStore,
  );

  const router = new ExecutionRouter({
    registry,
    connectionManager: connMgr,
    policyEngine,
    getEnabledServers: () => enabled,
    activeProfileName: () => "pilot",
    auditLogPath,
    snippetStore,
    operationalMemory,
    agentCoordinator,
    verificationEngine,
    adaptiveEngine,
    traceStore,
  });

  return {
    tmpDir,
    auditLogPath,
    rizzoLogPath,
    registry,
    policyEngine,
    discovery,
    router,
    traceStore,
    cleanup: () => {
      registry.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

test("AgentTraceStore reconstructs correlated 9-phase trace across orchestrateTurn + executeSingle and redacts secrets", async () => {
  const h = createObservabilityHarness();
  try {
    const requestId = "req_turn_001";
    const agentContext = {
      agentId: "agent-alpha",
      sessionId: "sess-101",
      projectId: "proj-codemode",
      requestId,
    };

    const routed = await orchestrateTurn(
      {
        task: "Fetch storage item 42 using MCP tool",
        surface: "agent",
        requestId,
        agentContext,
      },
      {
        runtime: {
          registry: h.registry,
          discovery: h.discovery,
          router: h.router,
          policyEngine: h.policyEngine,
          traceStore: h.traceStore,
          getActiveProfile: () => "pilot",
          getEnabledServers: () => new Set(["alpha"]),
        } as any,
        queryFn: async () => ({ ok: false, escalatedReason: "offline" }),
      },
    );

    assert.equal(routed.skipped, false);
    assert.ok(routed.selectedMcpTools.some((t) => t.canonicalId === "alpha__fetch_item"));

    const secretToken = "" + "";
    const execRes = await h.router.executeSingle({
      capabilityId: "alpha__fetch_item",
      arguments: { id: "item-42", apiToken: secretToken },
      requestId,
      agentContext,
      verify: {
        policy: "strict",
        assertions: [{ path: "$.status", op: "equals", expected: "active" }],
      },
    });

    assert.equal(execRes.status, "COMPLETED");

    const trace = h.traceStore.reconstructTrace(execRes.executionId);
    assert.ok(trace, "Expected trace to be reconstructed by executionId");
    assert.equal(trace.requestId, requestId);
    assert.equal(trace.executionId, execRes.executionId);
    assert.equal(trace.agentId, "agent-alpha");
    assert.equal(trace.sessionId, "sess-101");
    assert.equal(trace.overallStatus, "COMPLETED");
    assert.deepEqual(
      trace.phases.map((p) => p.phase),
      TRACE_PHASE_ORDER,
    );

    for (let i = 0; i < TRACE_PHASE_ORDER.length; i += 1) {
      const phaseName = TRACE_PHASE_ORDER[i];
      const foundPhase: ReconstructedTracePhase | undefined = trace.phases.find((p) => p.phase === phaseName);
      assert.ok(foundPhase, `Missing phase ${phaseName}`);
      if (phaseName === "result_delivery") {
        assert.equal(foundPhase.state, "unavailable");
        assert.equal(foundPhase.evidenceSource, "UNAVAILABLE");
        continue;
      }
      assert.equal(foundPhase.state, "completed", `Expected phase ${phaseName} to be completed, got ${foundPhase.state}`);
      assert.equal(foundPhase.evidenceSource, "OBSERVED");
    }

    const serialized = JSON.stringify(trace);
    assert.equal(serialized.includes(secretToken), false, "Secret token must be redacted from trace");
    assert.ok(serialized.includes("REDACTED"), "Expected REDACTED marker in trace payload");

    const traceByReq = h.traceStore.reconstructTrace(requestId);
    assert.ok(traceByReq);
    assert.equal(traceByReq.executionId, execRes.executionId);
  } finally {
    h.cleanup();
  }
});

test("AgentTraceStore marks unobserved discovery/selection phases as unavailable without inventing telemetry", async () => {
  const h = createObservabilityHarness();
  try {
    const execRes = await h.router.executeSingle({
      capabilityId: "alpha__fetch_item",
      arguments: { id: "direct-1" },
      verify: { policy: "none" },
    });
    assert.equal(execRes.status, "COMPLETED");

    const trace = h.traceStore.reconstructTrace(execRes.executionId);
    assert.ok(trace);
    const discoveryPhase = trace.phases.find((p) => p.phase === "capability_discovery");
    const selectionPhase = trace.phases.find((p) => p.phase === "candidate_selection");
    const invocationPhase = trace.phases.find((p) => p.phase === "tool_invocation");
    const verificationPhase = trace.phases.find((p) => p.phase === "verification");

    assert.equal(discoveryPhase?.state, "unavailable");
    assert.equal(discoveryPhase?.evidenceSource, "UNAVAILABLE");
    assert.equal(selectionPhase?.state, "unavailable");
    assert.equal(invocationPhase?.state, "completed");
    assert.equal(invocationPhase?.evidenceSource, "OBSERVED");
    assert.equal(verificationPhase?.state, "unavailable");

    h.traceStore.recordEvent({
      executionId: execRes.executionId,
      phase: "result_delivery",
      state: "completed",
      summary: "Delivered single COMPLETED (42B/42B)",
      payload: { mode: "single", status: "COMPLETED", returnedBytes: 42, rawResultBytes: 42 },
    });
    const delivery = h.traceStore.reconstructTrace(execRes.executionId)?.phases.find((p) => p.phase === "result_delivery");
    assert.equal(delivery?.state, "unavailable");
    assert.equal(delivery?.evidenceSource, "UNAVAILABLE");
  } finally {
    h.cleanup();
  }
});

test("AgentTraceStore diagnostics detects duplicate calls, failures, and pending approvals", async () => {
  const h = createObservabilityHarness();
  try {
    const agentContext = { agentId: "agent-dup", sessionId: "sess-dup" };
    await h.router.executeSingle({
      capabilityId: "alpha__fetch_item",
      arguments: { id: "dup-9" },
      agentContext,
    });
    await h.router.executeSingle({
      capabilityId: "alpha__fetch_item",
      arguments: { id: "dup-9" },
      agentContext,
    });
    await h.router.executeSingle({
      capabilityId: "alpha__fetch_item",
      arguments: { id: "boom" },
      agentContext,
    });
    const pending = await h.router.executeSingle({
      capabilityId: "alpha__purge_item",
      arguments: { id: "item-99" },
      agentContext,
    });
    assert.equal(pending.status, "PENDING_CONFIRMATION");

    const diag = h.traceStore.getDiagnosticsReport({ duplicateWindowMs: 60_000 });
    assert.ok(diag.duplicateCalls.length >= 1, "Expected duplicate call detection");
    assert.equal(diag.duplicateCalls[0].capabilityId, "alpha__fetch_item");
    assert.equal(diag.duplicateCalls[0].count, 2);
    assert.ok(diag.failureClusters.length >= 1, "Expected failure cluster for boom call");
    assert.ok(diag.pendingApprovals.some((p) => p.executionId === pending.executionId));

    const overview = h.traceStore.getWorkspaceOverview();
    assert.equal(overview.totalRegisteredServers, 2);
    assert.equal(overview.enabledServersCount, 1);
    assert.equal(overview.totalIndexedCapabilities, 3);
    assert.equal(overview.pendingApprovalsCount, 1);
  } finally {
    h.cleanup();
  }
});
