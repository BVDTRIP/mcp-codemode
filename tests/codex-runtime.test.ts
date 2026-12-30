import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createGatewayRuntime } from "../src/mcp-gateway/cli-runtime.ts";
import { toSourceScopedServerId } from "../src/registry/identifiers.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const runtimeFixture = path.join(here, "fixtures", "codex-runtime");

function sha256(filePath: string): string {
  return createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function writeJson(filePath: string, value: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(value, null, 2) + "\n", "utf8");
}

test("gateway runtime registers Codex user and plugin sources without connecting or changing the active profile", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "codemode-codex-runtime-"));
  const codexDir = path.join(tmpDir, "codex");
  const configPath = path.join(codexDir, "config.toml");
  const pluginRoot = path.join(codexDir, "plugins", "cache", "local", "fixture-plugin", "1.0.0");
  const manifestPath = path.join(pluginRoot, ".codex-plugin", "plugin.json");
  const mcpConfigPath = path.join(pluginRoot, ".mcp.json");
  const parityManifestPath = path.join(tmpDir, "capability-parity-baseline.json");
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, [
    "[mcp_servers.user-read]",
    'command = "node"',
    'args = ["read.js"]',
    "",
    "[mcp_servers.user-write]",
    'command = "node"',
    'args = ["write.js"]',
    "",
    '[plugins."fixture-plugin@local"]',
    "enabled = true",
    "",
  ].join("\n"), "utf8");
  writeJson(manifestPath, { name: "fixture-plugin", mcpServers: ".mcp.json" });
  writeJson(mcpConfigPath, {
    mcpServers: {
      "plugin-server": {
        command: "node",
        args: ["${PLUGIN_ROOT}/server.js"],
        enabled_tools: ["plugin_read"],
      },
    },
  });
  writeJson(parityManifestPath, {
    hosts: { codex: { enabledPluginIds: ["fixture-plugin@local"] } },
    source_hashes: {
      codex_config_toml_sha256: sha256(configPath),
      codex_plugin_manifests_sha256: { "fixture-plugin@local": sha256(manifestPath) },
      codex_plugin_mcp_config_sha256: { "fixture-plugin@local": sha256(mcpConfigPath) },
    },
    directExceptions: [
      { sourceClient: "codex", sourceServerId: "user-read", reason: "runtime fixture direct exception" },
    ],
  });

  const runtime = await createGatewayRuntime({
    dbPath: path.join(tmpDir, "registry.sqlite"),
    serversConfigPath: path.join(runtimeFixture, "servers.json"),
    profileOverride: "test",
    autoImportGemini: false,
    autoImportCodex: true,
    geminiDir: path.join(tmpDir, "missing-gemini"),
    codexDir,
    codexParityManifestPath: parityManifestPath,
  });

  try {
    assert.equal(runtime.getActiveProfile(), "test");
    assert.equal(runtime.getEnabledServers().size, 0);
    assert.equal(runtime.codexImportSummary?.parityBaselineStatus, "FRESH");
    assert.equal(runtime.codexImportSummary?.importedCount, 3);
    assert.equal(runtime.codexImportSummary?.gatewayEligibleCount, 2);
    assert.equal(runtime.codexImportSummary?.directPreservedCount, 1);

    const pluginServerId = toSourceScopedServerId("codex", "plugin:fixture-plugin@local", "plugin-server");
    const pluginConfig = runtime.connectionManager.getConfig(pluginServerId);
    assert.ok(pluginConfig);
    assert.equal(pluginConfig.sourceClient, "codex");
    assert.equal(pluginConfig.pluginId, "fixture-plugin@local");
    assert.deepEqual(pluginConfig.allowedTools, ["plugin_read"]);
    assert.equal(pluginConfig.defaultPolicyAction, undefined);

    const servers = runtime.registry.listServers();
    assert.equal(servers.length, 3);
    assert.ok(servers.every((server) => server.state === "COLD_ONLY"));
    assert.equal(runtime.registry.listCapabilities({ includeCold: true }).length, 0);
  } finally {
    await runtime.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
