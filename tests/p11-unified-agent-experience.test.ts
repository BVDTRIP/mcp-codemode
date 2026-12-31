import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  CODEMODE_EXPOSED_TOOLS,
  createCodeModeMcpServer,
} from "../src/mcp-gateway/codemode-mcp-server.ts";
import { McpRegistry } from "../src/registry/sqlite-registry.ts";
import { McpConnectionManager } from "../src/connection/connection-manager.ts";
import { PolicyEngine } from "../src/execution/policy-engine.ts";
import { CapabilityDiscoveryEngine } from "../src/discovery/discovery-engine.ts";
import { ExecutionRouter } from "../src/execution/execution-router.ts";
import { OperationalMemory } from "../src/memory/operational-memory.ts";
import { AgentCoordinator } from "../src/orchestration/agent-coordinator.ts";
import { VerificationEngine } from "../src/verification/verification-engine.ts";
import { AdaptivePerformanceEngine } from "../src/performance/adaptive-engine.ts";
import { SnippetStore } from "../src/snippets/snippet-store.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

function createTestHarness() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "codemode-p11-"));
  const dbPath = path.join(tmpDir, "registry.sqlite");
  const auditLogPath = path.join(tmpDir, "audit.jsonl");

  const registry = new McpRegistry(dbPath);
  registry.upsertServer({
    serverId: "demo",
    transport: "stdio",
    command: "node",
    args: [],
    originSource: "test",
    state: "CONNECTED",
    toolCount: 2,
  });
  registry.upsertCapabilities("demo", [
    {
      name: "read_item",
      description: "Read an item by id",
      inputSchema: {
        type: "object",
        properties: { id: { type: "string" } },
        required: ["id"],
      },
      annotations: { readOnlyHint: true },
    },
    {
      name: "delete_item",
      description: "Delete an item by id",
      inputSchema: {
        type: "object",
        properties: { id: { type: "string" } },
        required: ["id"],
      },
      annotations: { destructiveHint: true },
    },
  ], "LIVE_MCP", {
    enrichment: { enabledInPilot: true, category: "demo" },
  });

  const enabled = new Set(["demo"]);
  const connMgr = new McpConnectionManager();
  let upstreamCalls = 0;
  const origCallTool = connMgr.callTool.bind(connMgr);
  connMgr.callTool = async (serverId, toolName, args, opts) => {
    upstreamCalls += 1;
    if (serverId === "demo" && toolName === "read_item") {
      return {
        content: [{ type: "text", text: JSON.stringify({ id: args?.id, ok: true }) }],
        structuredContent: { id: args?.id, ok: true },
      };
    }
    return origCallTool(serverId, toolName, args, opts);
  };

  const policyEngine = new PolicyEngine(registry.db, {
    defaultAction: "allow",
    defaultRateLimitPerMin: 90,
    serverPolicies: {},
    toolPatternPolicies: [
      { pattern: "delete_.*", action: "require_confirmation", reason: "Delete requires confirmation" },
    ],
    toolOverrides: {},
  });
  const snippetStore = new SnippetStore(registry.db);
  const operationalMemory = new OperationalMemory(registry.db, snippetStore);
  const agentCoordinator = new AgentCoordinator({ db: registry.db });
  const verificationEngine = new VerificationEngine(registry.db);
  const adaptiveEngine = new AdaptivePerformanceEngine(registry.db);

  const discovery = new CapabilityDiscoveryEngine(
    registry,
    () => enabled,
    (cap) => policyEngine.evaluate(cap).action,
    snippetStore,
    operationalMemory,
    adaptiveEngine,
  );

  const router = new ExecutionRouter({
    registry,
    connectionManager: connMgr,
    policyEngine,
    getEnabledServers: () => enabled,
    activeProfileName: () => "test",
    auditLogPath,
    snippetStore,
    operationalMemory,
    agentCoordinator,
    verificationEngine,
    adaptiveEngine,
  });

  const mcpServer = createCodeModeMcpServer({
    discovery,
    router,
    getWorkerdHost: async () => ({
      executeCode: async () => ({
        executionId: "code_noop",
        status: "COMPLETED",
        mode: "code",
        invocationsCount: 0,
        durationMs: 1,
        serversTouched: [],
        rawResultBytes: 0,
        returnedBytes: 0,
        data: null,
      }),
    }),
  });

  return {
    tmpDir,
    registry,
    connMgr,
    policyEngine,
    snippetStore,
    operationalMemory,
    agentCoordinator,
    verificationEngine,
    adaptiveEngine,
    discovery,
    router,
    mcpServer,
    getUpstreamCalls: () => upstreamCalls,
    cleanup: () => {
      registry.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

async function connectClient(server: ReturnType<typeof createCodeModeMcpServer>) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "p11-test-client", version: "1.0.0" });
  await Promise.all([
    server.connect(serverTransport),
    client.connect(clientTransport),
  ]);
  return {
    client,
    close: async () => {
      await Promise.all([client.close(), server.close()]);
    },
  };
}

test("CODEMODE_EXPOSED_TOOLS keeps strictly 4 eager tools with preserved names, annotations, and additionalProperties: false", () => {
  assert.equal(CODEMODE_EXPOSED_TOOLS.length, 4);
  const names = CODEMODE_EXPOSED_TOOLS.map((t) => t.name);
  assert.deepEqual(names, [
    "search_capabilities",
    "get_capability_details",
    "execute",
    "get_execution_status",
  ]);
  for (const tool of CODEMODE_EXPOSED_TOOLS) {
    assert.equal(tool.inputSchema.additionalProperties, false, `${tool.name} must keep additionalProperties: false`);
    assert.ok(tool.annotations && typeof tool.annotations === "object", `${tool.name} must have annotations`);
    assert.equal(typeof tool.annotations.readOnlyHint, "boolean");
    assert.equal(typeof tool.annotations.destructiveHint, "boolean");
    assert.equal(typeof tool.annotations.idempotentHint, "boolean");
    assert.equal(typeof tool.annotations.openWorldHint, "boolean");
  }
});

test("execute({ mode: 'plan', steps }) returns ExecutionPlan without invoking any upstream MCP tool", async () => {
  const h = createTestHarness();
  const { client, close } = await connectClient(h.mcpServer);
  try {
    const res = await client.callTool({
      name: "execute",
      arguments: {
        mode: "plan",
        steps: [
          { id: "s1", capabilityId: "demo__read_item", arguments: { id: "a" } },
          { id: "s2", capabilityId: "demo__delete_item", arguments: { id: "a" }, dependsOn: ["s1"] },
        ],
      },
    });
    assert.notEqual(res.isError, true);
    assert.equal(h.getUpstreamCalls(), 0, "plan mode must never invoke upstream MCP tools");
    const body = (res.structuredContent ?? JSON.parse(((res.content as Array<{ text: string }>)[0]).text)) as Record<string, any>;
    assert.equal(body.valid, true);
    assert.ok(Array.isArray(body.waves) && body.waves.length >= 2);
    assert.equal(typeof body.riskScore, "number");
    assert.equal(body.requiresApproval, true);
  } finally {
    await close();
    h.cleanup();
  }
});

test("get_execution_status({ execution_id, include_explain: true }) returns verificationStatus, stages, provenance, and latencyStats", async () => {
  const h = createTestHarness();
  const { client, close } = await connectClient(h.mcpServer);
  try {
    const execRes = await client.callTool({
      name: "execute",
      arguments: {
        mode: "single",
        capability_id: "demo__read_item",
        arguments: { id: "42" },
        agent_id: "agent-alpha",
        session_id: "sess-1",
        project_id: "proj-p11",
        verify: { policy: "auto" },
      },
    });
    assert.notEqual(execRes.isError, true);
    const execBody = (execRes.structuredContent ?? JSON.parse(((execRes.content as Array<{ text: string }>)[0]).text)) as Record<string, any>;
    assert.ok(execBody.executionId);

    // Seed P10 latency sample so explain includes latencyStats
    h.adaptiveEngine.recordToolSample("demo__read_item", 12, true, 128);

    const statusRes = await client.callTool({
      name: "get_execution_status",
      arguments: {
        execution_id: execBody.executionId,
        include_explain: true,
      },
    });
    assert.notEqual(statusRes.isError, true);
    const statusBody = (statusRes.structuredContent ?? JSON.parse(((statusRes.content as Array<{ text: string }>)[0]).text)) as Record<string, any>;
    assert.ok(statusBody.explain, "expected explain block when include_explain: true");
    assert.equal(statusBody.explain.executionId, execBody.executionId);
    assert.ok(["verified", "unverified", "failed", "partial"].includes(statusBody.explain.verificationStatus));
    assert.ok(statusBody.explain.stages && typeof statusBody.explain.stages === "object");
    assert.equal(statusBody.explain.provenance?.agentId, "agent-alpha");
    assert.ok(
      typeof statusBody.explain.latencyStats?.p95Ms === "number" &&
        statusBody.explain.latencyStats.p95Ms >= 12,
      `expected latencyStats.p95Ms >= 12, got ${statusBody.explain.latencyStats?.p95Ms}`,
    );
  } finally {
    await close();
    h.cleanup();
  }
});

test("get_capability_details with include_knowledge returns toolKnowledge and P10 latencyStats", async () => {
  const h = createTestHarness();
  const { client, close } = await connectClient(h.mcpServer);
  try {
    h.operationalMemory.recordToolKnowledge("demo__read_item", { runs: 1, successes: 1, notes: "fast and reliable" });
    h.adaptiveEngine.recordToolSample("demo__read_item", 25, true, 64);

    const res = await client.callTool({
      name: "get_capability_details",
      arguments: {
        capability_ids: ["demo__read_item"],
        include_knowledge: true,
      },
    });
    assert.notEqual(res.isError, true);
    const body = (res.structuredContent ?? JSON.parse(((res.content as Array<{ text: string }>)[0]).text)) as Record<string, any>;
    assert.equal(body.count, 1);
    assert.ok(body.capabilities[0].toolKnowledge);
    assert.equal(body.capabilities[0].latencyStats?.p95Ms, 25);
  } finally {
    await close();
    h.cleanup();
  }
});

test("explainExecution enforces P8 ownership check for cross-agent access", async () => {
  const h = createTestHarness();
  try {
    const res = await h.router.executeSingle({
      capabilityId: "demo__read_item",
      arguments: { id: "owned" },
      agentContext: { agentId: "agent-a", sessionId: "sess-a" },
    });
    assert.equal(res.status, "COMPLETED");

    // Owner succeeds
    const own = h.router.explainExecution(res.executionId, { agentId: "agent-a", sessionId: "sess-a" });
    assert.ok(own);

    // Different agent rejected with SESSION_OWNERSHIP_DENIED
    assert.throws(
      () => h.router.explainExecution(res.executionId, { agentId: "agent-b", sessionId: "sess-b" }),
      (err: unknown) =>
        err instanceof Error &&
        (err as { code?: string }).code === "SESSION_OWNERSHIP_DENIED",
    );
  } finally {
    h.cleanup();
  }
});

test("explainExecution redacts secrets inside verification assertions and evidence", async () => {
  const h = createTestHarness();
  try {
    const res = await h.router.executeSingle({
      capabilityId: "demo__read_item",
      arguments: { id: "sec" },
      verify: { policy: "auto" },
    });
    assert.equal(res.status, "COMPLETED");

    const fakeSecret = "sk-proj-1234567890abcdefghijklmnop";
    h.registry.db
      .prepare("UPDATE verification_records SET evidence_json = ?, assertions_json = ? WHERE execution_id = ?")
      .run(
        JSON.stringify({ token: fakeSecret, note: `Bearer ${fakeSecret}` }),
        JSON.stringify([{ path: "data.token", op: "equals", expected: fakeSecret, actual: fakeSecret, passed: true }]),
        res.executionId,
      );

    const explained = h.router.explainExecution(res.executionId);
    assert.ok(explained);
    const serialized = JSON.stringify({
      evidence: explained.evidence,
      assertions: explained.assertions,
    });
    assert.equal(serialized.includes(fakeSecret), false, "secret must be redacted from explainExecution output");
  } finally {
    h.cleanup();
  }
});

test("CLI search fastsh --json outputs clean parseable JSON on stdout", () => {
  const cliPath = path.join(REPO_ROOT, "bin", "mcp-codemode.mjs");
  const stdout = execFileSync(process.execPath, [cliPath, "search", "fastsh", "--json"], {
    cwd: REPO_ROOT,
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  const parsed = JSON.parse(stdout);
  assert.ok(Array.isArray(parsed.results));
  assert.equal(typeof parsed.totalIndexed, "number");
});
