import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { discoverCodexServerConfigs, importCodexEcosystem } from "../src/registry/codex-importer.ts";
import { McpRegistry } from "../src/registry/sqlite-registry.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const fixtureRoot = path.join(here, "fixtures", "codex-importer");
const codexDir = path.join(fixtureRoot, "codex");
const projectDir = path.join(fixtureRoot, "project");
const hostEnvironment = {
  CODEX_HOME: "C:/Codex",
  FIXTURE_TOKEN: "fixture-secret",
  FIXTURE_BEARER: "bearer-secret",
  FIXTURE_TRACE: "trace-secret",
  PLUGIN_SHARED: "plugin-shared-value",
};

function options() {
  return {
    codexDir,
    projectDir,
    hostEnvironment,
    directExceptions: [{ sourceClient: "codex" as const, sourceServerId: "stdio-main", reason: "fixture direct exception" }],
  };
}

test("Codex importer reads user MCP config and enabled plugin MCP manifests without importing disabled or scoped sources", () => {
  const result = discoverCodexServerConfigs(options());
  const bySourceId = new Map(result.definitions.map((item) => [item.sourceServerId, item]));

  assert.ok(bySourceId.has("stdio-main"));
  assert.ok(bySourceId.has("http-main"));
  assert.ok(bySourceId.has("remote-env"));
  assert.ok(bySourceId.has("plugin-server"));
  assert.ok(bySourceId.has("inline-server"));
  assert.equal(bySourceId.has("disabled-main"), false);
  assert.equal(bySourceId.has("inactive-server"), false);
  assert.equal(bySourceId.has("profile-only"), false);
  assert.equal(bySourceId.has("project-only"), false);

  const stdio = bySourceId.get("stdio-main")!;
  assert.equal(stdio.config.sourceClient, "codex");
  assert.equal(stdio.config.sourceFile, path.join(codexDir, "config.toml"));
  assert.equal(stdio.config.env?.API_TOKEN, "fixture-secret");
  assert.deepEqual(stdio.config.inheritEnv, ["CODEX_HOME", "FIXTURE_TOKEN"]);
  assert.deepEqual(stdio.config.allowedTools, ["read", "write"]);
  assert.deepEqual(stdio.config.blockedTools, ["write"]);
  assert.equal(stdio.config.startupTimeoutMs, 15_000);
  assert.equal(stdio.config.toolTimeoutMs, 45_000);
  assert.equal(stdio.gatewayEligible, false);
  assert.equal(stdio.directExceptionReason, "fixture direct exception");

  const http = bySourceId.get("http-main")!;
  assert.equal(http.config.transport, "streamable-http");
  assert.equal(http.config.headers?.Authorization, "Bearer bearer-secret");
  assert.equal(http.config.headers?.["X-Mode"], "test");
  assert.equal(http.config.headers?.["X-Trace"], "trace-secret");
  assert.equal(http.config.toolTimeoutMs, 10_000);

  const plugin = bySourceId.get("plugin-server")!;
  assert.equal(plugin.pluginId, "fixture-plugin@local");
  assert.equal(plugin.config.pluginId, "fixture-plugin@local");
  assert.equal(plugin.config.sourceFile, path.join(codexDir, "plugins", "cache", "local", "fixture-plugin", "1.2.3", ".mcp.json"));
  assert.equal(plugin.config.pluginRoot, path.join(codexDir, "plugins", "cache", "local", "fixture-plugin", "1.2.3"));
  assert.equal(plugin.config.args?.[0], path.join(plugin.config.pluginRoot!, "server.js"));
  assert.deepEqual(plugin.config.allowedTools, ["plugin_read"]);
  assert.deepEqual(plugin.config.inheritEnv, ["PLUGIN_SHARED"]);

  const remote = bySourceId.get("remote-env")!;
  assert.equal(remote.gatewayEligible, false);
  assert.ok(remote.unresolvedReasons.some((reason) => reason.includes("remote environment")));

  assert.ok(result.unresolved.some((item) => item.sourceServerId === "invalid-main"));
  assert.ok(result.unresolved.some((item) => item.pluginId === "ambiguous-plugin@local"));
  assert.ok(result.skippedDisabled.includes("disabled-main"));
  assert.ok(result.skippedDisabled.includes("inactive-plugin@local"));
  assert.equal(result.profileScopedServerCount, 1);
  assert.equal(result.projectConfigDetected, true);
  assert.equal(result.effectiveConfigStatus, "USER_LEVEL_ONLY");
  assert.ok(result.configLayerCoverage.includes("user config.toml"));
  assert.ok(result.unresolvedConfigLayers.includes("managed/system overrides"));
});

test("Codex registry import preserves provenance and filters while keeping credentials out of persisted records", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "codemode-codex-import-"));
  const registry = new McpRegistry(path.join(tmpDir, "registry.sqlite"));
  const configHashBefore = fs.readFileSync(path.join(codexDir, "config.toml"));
  try {
    const result = importCodexEcosystem(registry, options());
    assert.equal(result.summary.importedCount, 5);
    assert.ok(result.summary.gatewayEligibleCount >= 1);
    assert.ok(result.summary.directPreservedCount >= 1);

    const stdio = result.configs.find((item) => item.sourceServerId === "stdio-main");
    assert.ok(stdio);
    assert.equal(stdio.config.env?.API_TOKEN, "fixture-secret");

    const persisted = registry.listServers();
    const serialized = JSON.stringify({ persisted, summary: result.summary });
    assert.ok(!serialized.includes("fixture-secret"));
    assert.ok(!serialized.includes("bearer-secret"));
    assert.ok(!serialized.includes("trace-secret"));

    const stdioRecord = persisted.find((item) => item.serverId === stdio.registryServerId);
    assert.ok(stdioRecord);
    assert.ok(!JSON.stringify(stdioRecord.args).includes("fixture-secret"));
    assert.ok(!JSON.stringify(stdioRecord).includes("fixture-secret"));

    const http = result.configs.find((item) => item.sourceServerId === "http-main");
    assert.ok(http);
    assert.ok(http.config.url?.includes("api_key=fixture-secret"));
    const httpRecord = persisted.find((item) => item.serverId === http.registryServerId);
    assert.ok(httpRecord);
    assert.ok(httpRecord.url?.includes("api_key=%5BREDACTED%5D") || httpRecord.url?.includes("api_key=%5Bredacted%5D"));

    assert.deepEqual(fs.readFileSync(path.join(codexDir, "config.toml")), configHashBefore);
    assert.equal(persisted.every((item) => item.state === "COLD_ONLY"), true);
  } finally {
    registry.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("discoverCodexServerConfigs imports disabled user and disabled-plugin MCPs when includeDisabled and includeDisabledPlugins are true", () => {
  const result = discoverCodexServerConfigs({
    ...options(),
    includeDisabled: true,
    includeDisabledPlugins: true,
    ignoreStaleParityBaseline: true,
    directExceptions: [],
  });
  const bySourceId = new Map(result.definitions.map((item) => [item.sourceServerId, item]));
  assert.ok(bySourceId.has("disabled-main"), "disabled user MCP should be imported");
  assert.ok(bySourceId.has("inactive-server"), "disabled plugin MCP should be imported");

  const disabledUser = bySourceId.get("disabled-main")!;
  assert.equal(disabledUser.gatewayEligible, true);
  assert.equal(disabledUser.config.defaultPolicyAction, undefined);
  assert.equal(disabledUser.config.defaultRiskClass, undefined);

  const inactivePluginServer = bySourceId.get("inactive-server")!;
  assert.equal(inactivePluginServer.pluginId, "inactive-plugin@local");
  assert.equal(inactivePluginServer.gatewayEligible, true);
  assert.equal(inactivePluginServer.config.defaultPolicyAction, undefined);
});

test("MCP_DOCKER and computer_use retain require_confirmation while other Codex servers defer to policies.json", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "codemode-codex-policy-"));
  try {
    fs.writeFileSync(
      path.join(tmpDir, "config.toml"),
      [
        "[mcp_servers.aas]",
        'command = "node"',
        'args = ["aas.js"]',
        "enabled = false",
        "",
        "[mcp_servers.MCP_DOCKER]",
        'command = "docker"',
        'args = ["mcp", "gateway", "run"]',
        "enabled = false",
        "",
        "[mcp_servers.computer_use]",
        'command = "node"',
        'args = ["cu.js"]',
        "enabled = true",
        "",
        '[plugins."disabled-mcp@local"]',
        "enabled = false",
      ].join("\n"),
      "utf8",
    );
    const pluginDir = path.join(tmpDir, "plugins", "cache", "local", "disabled-mcp", "1.0.0");
    fs.mkdirSync(path.join(pluginDir, ".codex-plugin"), { recursive: true });
    fs.writeFileSync(
      path.join(pluginDir, ".codex-plugin", "plugin.json"),
      JSON.stringify({ name: "disabled-mcp", mcpServers: "./.mcp.json" }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(pluginDir, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          codex_app: { command: "node", args: ["app.js"], enabled: false },
          sift: { command: "node", args: ["sift.js"] },
        },
      }),
      "utf8",
    );

    const res = discoverCodexServerConfigs({
      codexDir: tmpDir,
      includeDisabled: true,
      includeDisabledPlugins: true,
      ignoreStaleParityBaseline: true,
      directExceptions: [],
    });
    const byId = new Map(res.definitions.map((d) => [d.sourceServerId, d]));
    assert.equal(byId.get("aas")?.config.defaultPolicyAction, undefined);
    assert.equal(byId.get("MCP_DOCKER")?.config.defaultPolicyAction, "require_confirmation");
    assert.equal(byId.get("computer_use")?.config.defaultPolicyAction, "require_confirmation");
    assert.ok(byId.has("sift"), "enabled MCP inside disabled plugin should be imported");
    assert.equal(byId.has("codex_app"), false, "MCP disabled inside plugin .mcp.json must stay skipped");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
