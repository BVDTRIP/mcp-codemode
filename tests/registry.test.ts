import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { toCanonicalId, toCodeIdentifier } from "../src/registry/identifiers.ts";
import { McpRegistry } from "../src/registry/sqlite-registry.ts";
import { importGeminiEcosystem } from "../src/registry/gemini-importer.ts";
import { McpConnectionManager } from "../src/connection/connection-manager.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MOCK_SERVER = path.join(__dirname, "fixtures", "mock-stdio-mcp.mjs");

test("toCodeIdentifier avoids JS reserved keywords and resolves symbol collisions deterministically", () => {
  const used = new Set<string>();
  const a = toCodeIdentifier("query-docs", used);
  const b = toCodeIdentifier("query_docs", used);
  const kw = toCodeIdentifier("delete", used);
  const leadNum = toCodeIdentifier("9router-sidecar", used);

  assert.equal(a, "query_docs");
  assert.equal(b, "query_docs_2");
  assert.equal(kw, "fn_delete");
  assert.equal(leadNum, "s_9router_sidecar");
  assert.equal(toCanonicalId("context7", "query-docs"), "context7__query-docs");
});

test("McpRegistry preserves original schema verbatim, updates dynamically on v1->v2 refresh, and retains enriched tags", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-reg-test-"));
  const dbPath = path.join(tmpDir, "registry.sqlite");
  const reg = new McpRegistry(dbPath);
  const mgr = new McpConnectionManager();

  try {
    reg.upsertServer({
      serverId: "mock-stdio",
      transport: "stdio",
      command: process.execPath,
      args: [MOCK_SERVER],
      env: { MOCK_MCP_VARIANT: "v1" },
      originSource: "unit-test",
      state: "REGISTERED",
      toolCount: 0,
    });

    mgr.registerServer({
      serverId: "mock-stdio",
      transport: "stdio",
      command: process.execPath,
      args: [MOCK_SERVER],
      env: { MOCK_MCP_VARIANT: "v1" },
      originSource: "unit-test",
    });

    const diff1 = await reg.refreshFromLive("mock-stdio", mgr, {
      category: "testing-domain",
      tags: ["custom-operator-tag"],
      enabledInPilot: true,
    });
    assert.equal(diff1.added, 3);
    assert.equal(diff1.removed, 0);

    const echoCap = reg.getCapability("mock-stdio__echo_json");
    assert.ok(echoCap);
    assert.equal(
      echoCap.original.inputSchema.$schema,
      "https://json-schema.org/draft/2020-12/schema",
    );
    assert.equal(echoCap.original.toolName, "echo_json");
    assert.equal(echoCap.enriched.category, "testing-domain");
    assert.deepEqual(echoCap.enriched.tags, ["custom-operator-tag"]);

    // Switch mock server to v2 (adds added_in_v2) and verify dynamic refresh preserves enriched metadata
    await mgr.closeAll();
    mgr.registerServer({
      serverId: "mock-stdio",
      transport: "stdio",
      command: process.execPath,
      args: [MOCK_SERVER],
      env: { MOCK_MCP_VARIANT: "v2" },
      originSource: "unit-test",
    });

    const diff2 = await reg.refreshFromLive("mock-stdio", mgr);
    assert.equal(diff2.added, 1);

    const echoAfter = reg.getCapability("mock-stdio__echo_json");
    assert.ok(echoAfter);
    assert.equal(echoAfter.enriched.category, "testing-domain");
    assert.deepEqual(echoAfter.enriched.tags, ["custom-operator-tag"]);

    const v2Cap = reg.getCapability("mock-stdio__added_in_v2");
    assert.ok(v2Cap);
    assert.equal(v2Cap.original.sourceType, "LIVE_MCP");
  } finally {
    await mgr.closeAll();
    reg.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("importGeminiEcosystem reads .gemini configs and cold caches in read-only mode without touching .codex", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-imp-test-"));
  const geminiRoot = path.join(tmpDir, ".gemini");
  fs.mkdirSync(path.join(geminiRoot, "config", "plugins", "demo-plugin"), { recursive: true });
  fs.mkdirSync(path.join(geminiRoot, "antigravity", "mcp", "demo_srv"), { recursive: true });
  fs.mkdirSync(path.join(geminiRoot, "antigravity", "mcp", "demo-plugin_plug-srv"), { recursive: true });

  fs.writeFileSync(
    path.join(geminiRoot, "config", "mcp_config.json"),
    JSON.stringify({
      mcpServers: {
        demo_srv: { command: "node", args: ["srv.js"] },
      },
    }),
  );
  fs.writeFileSync(
    path.join(geminiRoot, "config", "config.json"),
    JSON.stringify({ plugins: { "demo-plugin": { enabled: true } } }),
  );
  fs.writeFileSync(
    path.join(geminiRoot, "config", "plugins", "demo-plugin", "mcp_config.json"),
    JSON.stringify({
      mcpServers: {
        "plug-srv": { command: "node", args: ["${PLUGIN_ROOT}/index.js"] },
      },
    }),
  );
  fs.writeFileSync(
    path.join(geminiRoot, "antigravity", "mcp", "demo_srv", "ping.json"),
    JSON.stringify({
      name: "ping",
      description: "Ping tool",
      parameters: { type: "object", properties: { host: { type: "string" } }, required: ["host"] },
    }),
  );
  fs.writeFileSync(
    path.join(geminiRoot, "antigravity", "mcp", "demo-plugin_plug-srv", "hello-world.json"),
    JSON.stringify({
      name: "hello-world",
      description: "Hello tool",
      parameters: { type: "object", properties: {} },
    }),
  );

  const reg = new McpRegistry(path.join(tmpDir, "reg.sqlite"));
  try {
    const summary = importGeminiEcosystem(reg, {
      geminiDir: geminiRoot,
      pilotServers: ["demo_srv"],
    });
    assert.equal(summary.serversImported, 2);
    assert.equal(summary.toolsImported, 2);
    const ping = reg.getCapability("demo_srv__ping");
    assert.ok(ping);
    assert.equal(ping.original.sourceType, "CACHE_SNAPSHOT");
    assert.equal(ping.original.sourceClient, "gemini");
    assert.equal(ping.original.sourceFile, path.join(geminiRoot, "config", "mcp_config.json"));
    assert.equal(ping.original.sourceServerId, "demo_srv");
    assert.deepEqual(ping.derived.requiredParams, ["host"]);
    assert.equal(ping.enriched.enabledInPilot, true);

    const plugTool = reg.getCapability("plug-srv__hello-world");
    assert.ok(plugTool);
    assert.equal(plugTool.original.sourceClient, "gemini");
    assert.equal(plugTool.original.sourceFile, path.join(geminiRoot, "config", "plugins", "demo-plugin", "mcp_config.json"));
    assert.equal(plugTool.original.pluginId, "demo-plugin");
    assert.equal(plugTool.original.sourceServerId, "plug-srv");
    assert.equal(plugTool.enriched.enabledInPilot, false);
  } finally {
    reg.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("importGeminiEcosystem purges ignored orphan schema caches and removes phantom collision groups", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-orphan-purge-"));
  const geminiDir = path.join(tmpDir, ".gemini");
  fs.mkdirSync(path.join(geminiDir, "config"), { recursive: true });
  fs.writeFileSync(
    path.join(geminiDir, "config", "mcp_config.json"),
    JSON.stringify({ mcpServers: { "capability-wiki": { command: "python", args: ["srv.py"] } } }),
  );
  fs.mkdirSync(path.join(geminiDir, "antigravity", "mcp", "capability-wiki"), { recursive: true });
  fs.writeFileSync(
    path.join(geminiDir, "antigravity", "mcp", "capability-wiki", "read_skill.json"),
    JSON.stringify({ name: "read_skill", description: "canonical" }),
  );
  fs.mkdirSync(path.join(geminiDir, "antigravity", "mcp", "capwiki"), { recursive: true });
  fs.writeFileSync(
    path.join(geminiDir, "antigravity", "mcp", "capwiki", "read_skill.json"),
    JSON.stringify({ name: "read_skill", description: "stale duplicate" }),
  );

  const reg = new McpRegistry(path.join(tmpDir, "reg.sqlite"));
  try {
    reg.upsertServer({
      serverId: "capwiki",
      transport: "unknown",
      originSource: "gemini:orphan_schema_cache",
      state: "COLD_ONLY",
      toolCount: 1,
    });
    reg.upsertCapabilities(
      "capwiki",
      [{ name: "read_skill", inputSchema: { type: "object" } }],
      "CACHE_SNAPSHOT",
    );

    importGeminiEcosystem(reg, { geminiDir });
    assert.equal(reg.listServers().some((s) => s.serverId === "capwiki"), false);
    assert.deepEqual(reg.getSiblingCollisions("read_skill", "capability-wiki__read_skill"), []);

    // Deleting a non-existent server is a fast no-op and does not bump mutationVersion
    const verBefore = reg.getMutationVersion();
    assert.equal(reg.deleteServer("non_existent_orphan_xyz"), 0);
    assert.equal(reg.getMutationVersion(), verBefore);
  } finally {
    reg.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("discoverGeminiServerConfigs prefixes plugin serverId on collision even when srvName === pluginName", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-plug-collide-"));
  const geminiRoot = path.join(tmpDir, ".gemini");
  fs.mkdirSync(path.join(geminiRoot, "config", "plugins", "alpha"), { recursive: true });
  fs.writeFileSync(
    path.join(geminiRoot, "config", "mcp_config.json"),
    JSON.stringify({ mcpServers: { alpha: { command: "node", args: ["main.js"] } } }),
  );
  fs.writeFileSync(
    path.join(geminiRoot, "config", "config.json"),
    JSON.stringify({ plugins: { alpha: { enabled: true } } }),
  );
  fs.writeFileSync(
    path.join(geminiRoot, "config", "plugins", "alpha", "mcp_config.json"),
    JSON.stringify({ mcpServers: { alpha: { command: "node", args: ["plugin.js"] } } }),
  );

  const reg = new McpRegistry(path.join(tmpDir, "reg.sqlite"));
  try {
    importGeminiEcosystem(reg, { geminiDir: geminiRoot });
    const ids = reg.listServers().map((s) => s.serverId).sort();
    assert.deepEqual(ids, ["alpha", "alpha-alpha"]);
  } finally {
    reg.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
