import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpRegistry } from "../src/registry/sqlite-registry.ts";
import { McpConnectionManager } from "../src/connection/connection-manager.ts";
import { PolicyEngine } from "../src/execution/policy-engine.ts";
import { CapabilityDiscoveryEngine } from "../src/discovery/discovery-engine.ts";
import { ExecutionRouter } from "../src/execution/execution-router.ts";
import { ExecutionGovernor } from "../src/governor/index.ts";
import {
  registerNativeProviderIntoRegistry,
  type NativeMcpProvider,
} from "../src/native/native-provider.ts";
import { DatabaseSync } from "node:sqlite";
import { createGatewayRuntime, type GatewayRuntime } from "../src/mcp-gateway/cli-runtime.ts";
import {
  AGENT_BRIEF_SPEC,
  AGENT_CLI_SUBCOMMANDS,
  executeAgentCliCommand,
} from "../src/mcp-gateway/agent-cli.ts";
import {
  CODEMODE_EXPOSED_TOOLS,
  createCodeModeMcpServer,
} from "../src/mcp-gateway/codemode-mcp-server.ts";

function createGovernorTestHarness() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "codemode-governor-cli-"));
  const dbPath = path.join(tmpDir, "registry.sqlite");
  const auditLogPath = path.join(tmpDir, "audit.jsonl");

  const registry = new McpRegistry(dbPath);
  const enabledSet = new Set(["fastsh", "unused-srv"]);
  const connectionManager = new McpConnectionManager();
  const policyEngine = new PolicyEngine(registry.db, {
    defaultAction: "allow",
    defaultRateLimitPerMin: 100,
    serverPolicies: {},
    toolPatternPolicies: [],
    toolOverrides: {},
  });
  const governor = new ExecutionGovernor(registry.db);
  const discovery = new CapabilityDiscoveryEngine(
    registry,
    () => enabledSet,
    (cap) => policyEngine.evaluate(cap).action,
    undefined,
    undefined,
    undefined,
    undefined,
    governor,
  );
  const router = new ExecutionRouter({
    registry,
    connectionManager,
    policyEngine,
    getEnabledServers: () => enabledSet,
    activeProfileName: () => "pilot",
    auditLogPath,
    governor,
  });

  const runtime: GatewayRuntime = {
    registry,
    connectionManager,
    policyEngine,
    discovery,
    router,
    governor,
    getEnabledServers: () => enabledSet,
    getActiveProfile: () => "pilot",
    getWorkerdHost: async () => {
      throw new Error("not used in governor cli tests");
    },
    refreshLiveServers: async () => ({}),
    close: async () => {
      await connectionManager.closeAll();
      registry.close();
    },
  };

  return {
    runtime,
    governor,
    discovery,
    router,
    enabledSet,
    cleanup: async () => {
      await runtime.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

test("governor migration failure does not block gateway startup", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "governor-migration-error-"));
  const dbPath = path.join(tmp, "registry.sqlite");
  try {
    const db = new DatabaseSync(dbPath);
    try { db.exec("CREATE TABLE governor_schema_meta (incompatible_column TEXT)"); }
    finally { db.close(); }
    const runtime = await createGatewayRuntime({ dbPath, auditLogPath: path.join(tmp, "audit.jsonl"), autoImportGemini: false, autoImportCodex: false });
    try {
      assert.equal(runtime.governor, undefined);
      assert.ok(await runtime.discovery.search({ limit: 1 }));
      const status = await executeAgentCliCommand("governor", ["status", "--json"], { runtime });
      assert.notEqual(status.exitCode, 0);
      assert.match(status.stderr + status.stdout, /GOVERNOR_UNAVAILABLE/);
    } finally { await runtime.close(); }
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test("governor subcommand is registered in CLI subcommands and help spec", () => {
  assert.equal(AGENT_CLI_SUBCOMMANDS.has("governor"), true);
  assert.equal(typeof (AGENT_BRIEF_SPEC.commands as Record<string, string>).governor, "string");
});

test("governor status --json returns valid JSON with expected fields", async () => {
  const h = createGovernorTestHarness();
  try {
    const res = await executeAgentCliCommand("governor", ["status", "--json"], {
      runtime: h.runtime,
    });
    assert.equal(res.exitCode, 0, res.stderr);
    const parsed = JSON.parse(res.stdout);
    assert.equal(typeof parsed.enabled, "boolean");
    assert.equal(parsed.projectId, "default");
    assert.equal(typeof parsed.envelope, "object");
    assert.equal(parsed.envelope.projectId, "default");
    assert.equal(typeof parsed.activeFacts, "number");
    assert.ok(Array.isArray(parsed.prunedServers));
    assert.ok(Array.isArray(parsed.pruneProposals));
  } finally {
    await h.cleanup();
  }
});

test("governor ingest, audit and accounting expose partial observation without double counting", async () => {
  const h = createGovernorTestHarness();
  const run = async (action: string, ...args: string[]) => {
    const result = await executeAgentCliCommand("governor", [action, "--project", "hooks", "--json", ...args], { runtime: h.runtime });
    assert.equal(result.exitCode, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  try {
    const payload = JSON.stringify({ hook_event_name: "PostToolUse", session_id: "s", tool_use_id: "i", tool_name: "Read" });
    const args = ["--host", "claude-code", "--payload", payload];
    assert.equal((await run("ingest", ...args)).event.observationMode, "partial");
    assert.equal((await run("ingest", ...args)).duplicate, true);
    assert.equal((await run("audit")).visibility.totalEvents, 1);
    assert.equal((await run("accounting")).netSavedTokens, 0);
    const prior = process.env.CODEMODE_GOVERNOR;
    try {
      process.env.CODEMODE_GOVERNOR = "0";
      const disabled = await executeAgentCliCommand("governor", ["ingest", "--project", "hooks", "--json", "--host", "claude-code", "--payload", payload.replace('"i"', '"i2"')], { runtime: h.runtime });
      assert.notEqual(disabled.exitCode, 0);
      assert.match(disabled.stderr + disabled.stdout, /GOVERNOR_DISABLED/);
      assert.equal((await run("audit")).visibility.totalEvents, 1);
    } finally {
      if (prior === undefined) delete process.env.CODEMODE_GOVERNOR;
      else process.env.CODEMODE_GOVERNOR = prior;
    }
  } finally {
    await h.cleanup();
  }
});

test("governor prune succeeds for non-core server and refuses protected core server", async () => {
  const h = createGovernorTestHarness();
  try {
    const okRes = await executeAgentCliCommand(
      "governor",
      ["prune", "unused-srv", "--project", "proj-cli", "--reason", "idle", "--json"],
      { runtime: h.runtime },
    );
    assert.equal(okRes.exitCode, 0, okRes.stderr);
    const okParsed = JSON.parse(okRes.stdout);
    assert.deepEqual(okParsed, {
      ok: true,
      serverId: "unused-srv",
      projectId: "proj-cli",
      protected: false,
    });
    assert.equal(h.governor.pruner.getPrunedServers("proj-cli").has("unused-srv"), true);

    const protRes = await executeAgentCliCommand(
      "governor",
      ["prune", "fastsh", "--project", "proj-cli", "--json"],
      { runtime: h.runtime },
    );
    assert.notEqual(protRes.exitCode, 0);
    const protParsed = JSON.parse(protRes.stdout);
    assert.deepEqual(protParsed, {
      ok: false,
      serverId: "fastsh",
      projectId: "proj-cli",
      protected: true,
    });
    assert.equal(h.governor.pruner.getPrunedServers("proj-cli").has("fastsh"), false);
  } finally {
    await h.cleanup();
  }
});

test("governor unprune restores a previously pruned server", async () => {
  const h = createGovernorTestHarness();
  try {
    const pruneRes = await executeAgentCliCommand(
      "governor",
      ["prune", "unused-srv", "--project", "proj-cli", "--json"],
      { runtime: h.runtime },
    );
    assert.equal(pruneRes.exitCode, 0, pruneRes.stderr);
    assert.equal(h.governor.pruner.getPrunedServers("proj-cli").has("unused-srv"), true);

    const unpruneRes = await executeAgentCliCommand(
      "governor",
      ["unprune", "unused-srv", "--project", "proj-cli", "--json"],
      { runtime: h.runtime },
    );
    assert.equal(unpruneRes.exitCode, 0, unpruneRes.stderr);
    const parsed = JSON.parse(unpruneRes.stdout);
    assert.deepEqual(parsed, {
      ok: true,
      serverId: "unused-srv",
      projectId: "proj-cli",
    });
    assert.equal(h.governor.pruner.getPrunedServers("proj-cli").has("unused-srv"), false);
    assert.equal(h.governor.getStatus("proj-cli", [...h.enabledSet]).prunedServers.includes("unused-srv"), false);
    assert.equal(h.governor.optimizer.getExcludedServers("proj-cli").has("unused-srv"), false);

    h.governor.pruner.recordServerUse("proj-cli", "sess-restored", "unused-srv");
    const audit = h.governor.optimizer.reAudit("proj-cli");
    assert.equal(audit.keptServers.find((entry) => entry.serverId === "unused-srv")?.reason, "user_restored");
  } finally {
    await h.cleanup();
  }
});

test("governor facts --project proj-cli --json returns valid JSON array", async () => {
  const h = createGovernorTestHarness();
  try {
    const res = await executeAgentCliCommand(
      "governor",
      ["facts", "--project", "proj-cli", "--json"],
      { runtime: h.runtime },
    );
    assert.equal(res.exitCode, 0, res.stderr);
    const parsed = JSON.parse(res.stdout);
    assert.ok(Array.isArray(parsed));
  } finally {
    await h.cleanup();
  }
});

test("MCP get_execution_status includes governor summary when project_id or include_explain is passed", async () => {
  const h = createGovernorTestHarness();
  const statusTool = CODEMODE_EXPOSED_TOOLS.find((t) => t.name === "get_execution_status");
  assert.ok(statusTool, "get_execution_status tool must exist");
  assert.ok("project_id" in statusTool.inputSchema.properties, "get_execution_status schema must accept project_id");

  const server = createCodeModeMcpServer({
    discovery: h.discovery,
    router: h.router,
    getWorkerdHost: async () => {
      throw new Error("not used");
    },
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "governor-test-client", version: "0.1.0" });

  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);

    const byProject = await client.callTool({
      name: "get_execution_status",
      arguments: { project_id: "proj-mcp" },
    });
    const byProjectData = byProject.structuredContent as Record<string, any>;
    assert.ok(byProjectData.governor, "governor summary expected when project_id is provided");
    assert.equal(byProjectData.governor.projectId, "proj-mcp");
    assert.equal(typeof byProjectData.governor.enabled, "boolean");
    assert.equal(typeof byProjectData.governor.activeFacts, "number");
    assert.ok(Array.isArray(byProjectData.governor.prunedServers));

    const byExplain = await client.callTool({
      name: "get_execution_status",
      arguments: { include_explain: true },
    });
    const byExplainData = byExplain.structuredContent as Record<string, any>;
    assert.ok(byExplainData.governor, "governor summary expected when include_explain is true");
    assert.equal(byExplainData.governor.projectId, "default");

    const plain = await client.callTool({
      name: "get_execution_status",
      arguments: {},
    });
    const plainData = plain.structuredContent as Record<string, any>;
    assert.equal(plainData.governor, undefined, "governor omitted when neither include_explain nor project_id passed");
  } finally {
    await client.close();
    await server.close();
    await h.cleanup();
  }
});

test("MCP execute forwards project_id and session_id even when agent_id is omitted", async () => {
  const h = createGovernorTestHarness();
  const demoProvider: NativeMcpProvider = {
    serverId: "demo-srv",
    displayName: "demo-srv",
    description: "Demo server",
    version: "1.0.0",
    defaultCategory: "test",
    tools: [
      {
        name: "ping",
        description: "Ping",
        inputSchema: { type: "object", properties: {} },
        handler: () => ({ content: [{ type: "text", text: "pong" }] }),
      },
    ],
  };
  h.enabledSet.add("demo-srv");
  h.runtime.connectionManager.registerNativeProvider(demoProvider);
  registerNativeProviderIntoRegistry(h.runtime.registry, demoProvider, { enabledInPilot: true });

  const server = createCodeModeMcpServer({
    discovery: h.discovery,
    router: h.router,
    getWorkerdHost: async () => {
      throw new Error("not used");
    },
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "governor-exec-test-client", version: "0.1.0" });

  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);

    await client.callTool({
      name: "execute",
      arguments: {
        mode: "single",
        capability_id: "demo-srv__ping",
        arguments: {},
        project_id: "proj-no-agent",
        session_id: "sess-no-agent",
      },
    });

    const usage = h.governor.pruner.getUsage("proj-no-agent");
    assert.equal(usage.length, 1, "project_id must be forwarded without agent_id");
    assert.equal(usage[0].serverId, "demo-srv");
    assert.equal(h.governor.pruner.getUsage("default").length, 0, "must not fall back to default project");
  } finally {
    await client.close();
    await server.close();
    await h.cleanup();
  }
});
