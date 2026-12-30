import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { discoverCodexServerConfigs } from "../src/registry/codex-importer.ts";

function sha256(filePath: string): string {
  return createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function writeJson(filePath: string, value: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(value, null, 2) + "\n", "utf8");
}

function createFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codemode-codex-parity-"));
  const codexDir = path.join(root, "codex");
  const configPath = path.join(codexDir, "config.toml");
  const pluginRoot = path.join(codexDir, "plugins", "cache", "local", "fixture-plugin", "1.0.0");
  const manifestPath = path.join(pluginRoot, ".codex-plugin", "plugin.json");
  const mcpConfigPath = path.join(pluginRoot, ".mcp.json");
  const parityManifestPath = path.join(root, "capability-parity-baseline.json");

  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, [
    "[mcp_servers.read]",
    'command = "node"',
    'args = ["server.js"]',
    "",
    '[plugins."fixture-plugin@local"]',
    "enabled = true",
    "",
  ].join("\n"), "utf8");
  writeJson(manifestPath, { name: "fixture-plugin", mcpServers: ".mcp.json" });
  writeJson(mcpConfigPath, {
    mcpServers: {
      "plugin-read": {
        command: "node",
        args: ["${PLUGIN_ROOT}/server.js"],
        enabled_tools: ["read"],
      },
    },
  });

  const baseline = {
    hosts: { codex: { enabledPluginIds: ["fixture-plugin@local"] } },
    source_hashes: {
      codex_config_toml_sha256: sha256(configPath),
      codex_plugin_manifests_sha256: { "fixture-plugin@local": sha256(manifestPath) },
      codex_plugin_mcp_config_sha256: { "fixture-plugin@local": sha256(mcpConfigPath) },
    },
    directExceptions: [
      { sourceClient: "codex", sourceServerId: "read", reason: "fixture direct exception" },
    ],
  };
  writeJson(parityManifestPath, baseline);

  return { root, codexDir, configPath, manifestPath, mcpConfigPath, parityManifestPath };
}

test("fresh Codex parity baseline authorizes only the declared gateway candidates", () => {
  const fixture = createFixture();
  try {
    const result = discoverCodexServerConfigs({
      codexDir: fixture.codexDir,
      parityManifestPath: fixture.parityManifestPath,
      hostEnvironment: { CODEX_HOME: fixture.codexDir, PATH: process.env.PATH },
    });
    assert.equal(result.parityBaselineStatus, "FRESH");
    assert.equal(result.definitions.length, 2);
    assert.equal(result.definitions.filter((item) => item.gatewayEligible).length, 1);
    assert.equal(result.definitions.find((item) => item.sourceServerId === "read")?.directExceptionReason, "fixture direct exception");
    assert.deepEqual(result.parityBaselineWarnings, []);
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("stale plugin MCP source hash fails closed and preserves every direct route", () => {
  const fixture = createFixture();
  try {
    writeJson(fixture.mcpConfigPath, {
      mcpServers: {
        "plugin-read": { command: "node", args: ["changed.js"], enabled_tools: ["read"] },
      },
    });
    const result = discoverCodexServerConfigs({
      codexDir: fixture.codexDir,
      parityManifestPath: fixture.parityManifestPath,
      hostEnvironment: { CODEX_HOME: fixture.codexDir, PATH: process.env.PATH },
    });
    assert.equal(result.parityBaselineStatus, "STALE");
    assert.equal(result.definitions.every((item) => !item.gatewayEligible), true);
    assert.equal(result.definitions.every((item) => item.directExceptionReason?.includes("stale")), true);
    assert.ok(result.parityBaselineWarnings.some((warning) => warning.includes("plugin MCP config hash mismatch")));
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("missing parity baseline fails closed unless direct exceptions are supplied explicitly", () => {
  const fixture = createFixture();
  try {
    const result = discoverCodexServerConfigs({
      codexDir: fixture.codexDir,
      hostEnvironment: { CODEX_HOME: fixture.codexDir, PATH: process.env.PATH },
    });
    assert.equal(result.parityBaselineStatus, "MISSING");
    assert.equal(result.definitions.every((item) => !item.gatewayEligible), true);
    assert.ok(result.parityBaselineWarnings.length > 0);
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});
