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
import { AgentTraceStore } from "../src/observability/trace-store.ts";
import type { GatewayRuntime } from "../src/mcp-gateway/cli-runtime.ts";
import { executeAgentCliCommand, AGENT_BRIEF_SPEC } from "../src/mcp-gateway/agent-cli.ts";

function createAgentCliHarness() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "codemode-agent-cli-"));
  const dbPath = path.join(tmpDir, "registry.sqlite");
  const auditLogPath = path.join(tmpDir, "audit.jsonl");

  const registry = new McpRegistry(dbPath);
  registry.upsertServer({
    serverId: "repo",
    transport: "stdio",
    command: "node",
    args: [],
    originSource: "test",
    state: "CONNECTED",
    toolCount: 2,
  });
  registry.upsertServer({
    serverId: "impeccable-video",
    transport: "stdio",
    command: "node",
    args: [],
    originSource: "test",
    state: "COLD_ONLY",
    toolCount: 1,
  });

  registry.upsertCapabilities(
    "repo",
    [
      {
        name: "get_branch",
        description: "Get active git branch and commit sha",
        inputSchema: {
          type: "object",
          properties: { repoPath: { type: "string" } },
          required: ["repoPath"],
        },
        annotations: { readOnlyHint: true },
      },
      {
        name: "delete_branch",
        description: "Force delete git branch",
        inputSchema: {
          type: "object",
          properties: { branch: { type: "string" } },
          required: ["branch"],
        },
        annotations: { destructiveHint: true },
      },
    ],
    "LIVE_MCP",
    { enrichment: { enabledInPilot: true, category: "vcs" } },
  );

  registry.upsertCapabilities(
    "impeccable-video",
    [
      {
        name: "video_route_pipeline",
        description: "Canonical router for impeccable video rendering pipeline",
        inputSchema: {
          type: "object",
          properties: { brief: { type: "string" } },
          required: ["brief"],
        },
      },
    ],
    "CACHE_SNAPSHOT",
    { enrichment: { enabledInPilot: false, category: "video" } },
  );

  const enabledSet = new Set(["repo"]);
  const connMgr = new McpConnectionManager();
  connMgr.callTool = async (serverId, toolName, args) => {
    if (serverId === "repo" && toolName === "get_branch") {
      return {
        content: [{ type: "text", text: JSON.stringify({ repoPath: args?.repoPath, branch: "master", clean: true }) }],
        structuredContent: { repoPath: args?.repoPath, branch: "master", clean: true },
      };
    }
    throw new Error(`Unexpected tool ${serverId}__${toolName}`);
  };

  const policyEngine = new PolicyEngine(registry.db, {
    defaultAction: "allow",
    defaultRateLimitPerMin: 100,
    serverPolicies: {},
    toolPatternPolicies: [
      { pattern: "delete_.*", action: "require_confirmation", reason: "Branch deletion requires approval" },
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
    getActiveProfile: () => "pilot",
    getEnabledServers: () => enabledSet,
    isServerConnected: (serverId) => connMgr.isConnected(serverId),
  });

  const discovery = new CapabilityDiscoveryEngine(
    registry,
    () => enabledSet,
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
    getEnabledServers: () => enabledSet,
    activeProfileName: () => "pilot",
    auditLogPath,
    snippetStore,
    operationalMemory,
    agentCoordinator,
    verificationEngine,
    adaptiveEngine,
    traceStore,
  });

  const runtime: GatewayRuntime = {
    registry,
    connectionManager: connMgr,
    policyEngine,
    discovery,
    router,
    snippetStore,
    operationalMemory,
    agentCoordinator,
    verificationEngine,
    adaptiveEngine,
    traceStore,
    getEnabledServers: () => enabledSet,
    getActiveProfile: () => "pilot",
    getWorkerdHost: async () => ({
      executeCode: async () => ({
        executionId: "code_stub",
        status: "COMPLETED",
        mode: "code",
        invocationsCount: 0,
        durationMs: 1,
        serversTouched: [],
        rawResultBytes: 2,
        returnedBytes: 2,
        data: {},
      }),
    }) as any,
    refreshLiveServers: async () => ({}),
    close: async () => {
      registry.close();
    },
  };

  return {
    tmpDir,
    runtime,
    cleanup: () => {
      try {
        registry.close();
      } catch {
        // already closed
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

test("AGENT_BRIEF_SPEC exposes compact self-description and deterministic exit codes", () => {
  assert.equal(AGENT_BRIEF_SPEC.tool, "mcp-codemode");
  assert.equal(AGENT_BRIEF_SPEC.defaultOutput, "json");
  assert.deepEqual(AGENT_BRIEF_SPEC.exitCodes, {
    0: "OK",
    1: "EXECUTION_OR_RUNTIME_ERROR",
    2: "USAGE_OR_VALIDATION_ERROR",
    3: "CONFIRMATION_OR_POLICY_BLOCKED",
  });
});

test("executeAgentCliCommand supports end-to-end agent lifecycle: workspace -> route -> plan -> workflow -> trace -> explain -> diagnostics", async () => {
  const h = createAgentCliHarness();
  try {
    const ws = await executeAgentCliCommand("workspace", [], { runtime: h.runtime });
    assert.equal(ws.exitCode, 0);
    const wsJson = JSON.parse(ws.stdout);
    assert.equal(wsJson.ok, true);
    assert.equal(wsJson.workspace.totalRegisteredServers, 2);
    assert.equal(wsJson.workspace.totalIndexedCapabilities, 3);
    assert.equal(wsJson.workspace.connectedServersCount, 0);
    assert.equal(wsJson.workspace.enabledServersCount, 1);
    assert.ok(!('totalTokensSavedEst' in wsJson.workspace.executionsSummary));

    const routeRes = await executeAgentCliCommand(
      "route",
      ["Check active git branch in repository", "--request-id", "req_agent_77", "--agent", "coder-1", "--session", "s-77"],
      { runtime: h.runtime, rizzoQueryFn: async () => ({ ok: false, escalatedReason: "local_only" }) },
    );
    assert.equal(routeRes.exitCode, 0);
    const routeJson = JSON.parse(routeRes.stdout);
    assert.equal(routeJson.ok, true);
    assert.equal(routeJson.requestId, "req_agent_77");
    assert.ok(routeJson.candidates.some((c: any) => c.canonicalId === "repo__get_branch"));
    assert.ok(Array.isArray(routeJson.selectionCriteria));

    // Plan a destructive operation -> exit code 0 with requiresApproval: true
    const planGate = await executeAgentCliCommand(
      "plan",
      ["--capability", "repo__delete_branch", "--args", '{"branch":"feature/old"}'],
      { runtime: h.runtime },
    );
    assert.equal(planGate.exitCode, 0);
    const planJson = JSON.parse(planGate.stdout);
    assert.equal(planJson.valid, true);
    assert.equal(planJson.requiresApproval, true);

    // Execute workflow with $steps interpolation -> exitCode 0
    const wfSteps = JSON.stringify([
      { id: "s1", capabilityId: "repo__get_branch", arguments: { repoPath: "/workspace/app" } },
      { id: "s2", capabilityId: "repo__get_branch", arguments: { repoPath: "$steps.s1.data.branch" }, dependsOn: ["s1"] },
    ]);
    const wfRes = await executeAgentCliCommand(
      "workflow",
      [wfSteps, "--request-id", "req_agent_77", "--agent", "coder-1", "--session", "s-77"],
      { runtime: h.runtime },
    );
    assert.equal(wfRes.exitCode, 0);
    const wfJson = JSON.parse(wfRes.stdout);
    assert.equal(wfJson.status, "COMPLETED");
    assert.equal(wfJson.invocationsCount, 2);

    // Trace reconstruction by requestId links route + workflow invocations
    const traceRes = await executeAgentCliCommand("trace", ["req_agent_77"], { runtime: h.runtime });
    assert.equal(traceRes.exitCode, 0);
    const traceJson = JSON.parse(traceRes.stdout);
    assert.equal(traceJson.trace.requestId, "req_agent_77");
    assert.equal(traceJson.trace.executionId, wfJson.executionId);
    assert.equal(traceJson.trace.phases.length, 9);

    // Explain execution
    const explainRes = await executeAgentCliCommand("explain", [wfJson.executionId, "--agent", "coder-1"], {
      runtime: h.runtime,
    });
    assert.equal(explainRes.exitCode, 0);
    const explainJson = JSON.parse(explainRes.stdout);
    assert.equal(explainJson.executionId, wfJson.executionId);

    // Servers, context, diagnostics, audit
    for (const sub of ["servers", "executions", "context", "diagnostics", "audit"] as const) {
      const r = await executeAgentCliCommand(sub, ["--limit", "5"], { runtime: h.runtime });
      assert.equal(r.exitCode, 0, `Expected ${sub} to exit 0`);
      const parsed = JSON.parse(r.stdout);
      assert.equal(parsed.ok, true, `Expected ok: true for ${sub}`);
    }
  } finally {
    h.cleanup();
  }
});

test("route does not invent an exclusion reason for an eligible unselected candidate", async () => {
  const h = createAgentCliHarness();
  try {
    const result = await executeAgentCliCommand("route", ["get active git branch"], {
      runtime: h.runtime,
      rizzoQueryFn: async (request) => {
        const { questions } = request as { questions: Record<string, unknown> };
        return {
          ok: true,
          answers: "primary_domain" in questions ? {
            primary_domain: { status: "ok", choice: "vcs", uncertainty: { top_probability: 0.99 } },
            strategy: { status: "ok", choice: "direct" },
            need_more_discovery: { status: "ok", value: false },
          } : Object.fromEntries(Object.keys(questions).map((id) => [id, {
            status: "ok", value: false, probability_true_given_available: 0.02,
            uncertainty: { top_probability: 0.99 },
          }])),
        };
      },
    });
    const candidate = JSON.parse(result.stdout).candidates.find((entry: { canonicalId: string }) => entry.canonicalId === "repo__get_branch");
    assert.equal(candidate.selected, false);
    assert.equal(candidate.enabledInActiveProfile, true);
    assert.equal(candidate.exclusionReason, undefined);
  } finally {
    h.cleanup();
  }
});

test("context reports unavailable unmeasured schema metrics", async () => {
  const h = createAgentCliHarness();
  try {
    const result = await executeAgentCliCommand("context", [], { runtime: h.runtime });
    const { schemaEconomy } = JSON.parse(result.stdout).context;
    assert.equal(schemaEconomy.eagerGatewayTokensEst, null);
    assert.equal(schemaEconomy.staticSchemaReductionPct, null);
  } finally {
    h.cleanup();
  }
});

test("servers reads persisted namespace without assigning it", async () => {
  const h = createAgentCliHarness();
  try {
    h.runtime.registry.getOrAssignNamespace = () => { throw new Error("assign called"); };
    const result = await executeAgentCliCommand("servers", [], { runtime: h.runtime });
    assert.equal(result.exitCode, 0);
    const repo = JSON.parse(result.stdout).servers.find((entry: { serverId: string }) => entry.serverId === "repo");
    assert.equal(repo.codeNamespace, "repo");
    assert.equal(repo.liveConnected, false);
  } finally {
    h.cleanup();
  }
});

test("audit export refuses to overwrite an existing report", async () => {
  const h = createAgentCliHarness();
  try {
    const file = path.join(h.tmpDir, "report.json");
    const args = ["--export", file];
    const first = await executeAgentCliCommand("audit", args, { runtime: h.runtime });
    assert.equal(first.exitCode, 0);
    const original = fs.readFileSync(file, "utf8");
    const second = await executeAgentCliCommand("audit", args, { runtime: h.runtime });
    assert.equal(second.exitCode, 1);
    assert.equal(JSON.parse(second.stderr).code, "AUDIT_EXPORT_EXISTS");
    assert.equal(fs.readFileSync(file, "utf8"), original);
  } finally {
    h.cleanup();
  }
});

test("executeAgentCliCommand returns exitCode 2 on missing required arguments with structured stderr JSON", async () => {
  const h = createAgentCliHarness();
  try {
    const res = await executeAgentCliCommand("route", [], { runtime: h.runtime });
    assert.equal(res.exitCode, 2);
    const errJson = JSON.parse(res.stderr);
    assert.equal(errJson.error, true);
    assert.equal(errJson.code, "MISSING_REQUIRED_ARGUMENT");
    assert.equal(typeof errJson.suggestion, "string");
  } finally {
    h.cleanup();
  }
});
