import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const manifestPath = path.join(here, "..", "config", "capability-parity-baseline.json");

function loadManifest(): any {
  return JSON.parse(fs.readFileSync(manifestPath, "utf-8"));
}

test("capability parity baseline accounts for every active host MCP identity", () => {
  const manifest = loadManifest();
  const codex = manifest.mcp.filter((item: any) => item.sourceClient === "codex");
  const gemini = manifest.mcp.filter((item: any) => item.sourceClient === "gemini");
  const codexIds = codex.map((item: any) => item.sourceServerId).sort();
  const geminiIds = gemini.map((item: any) => item.sourceServerId).sort();

  assert.deepEqual(codexIds, [
    "JSTSUpgradeAssistant", "MCP_DOCKER", "aas", "agent-prompt-engineer",
    "capability-wiki", "capwiki", "colab-remote", "comfyui_t4", "computer_use",
    "cua_repl", "fastsh", "graphify", "impeccable-video", "langfuse-local-readonly",
    "lounge", "maglocal", "muse4ai", "music-vault-notebook", "node_repl", "sift", "ui-skills",
  ].sort());
  assert.deepEqual(geminiIds, ["capability-wiki", "codemode"]);
  assert.equal(manifest.hosts.codex.activeMcpCount, 6);
  assert.equal(manifest.hosts.codex.userConfigActiveMcpCount, 4);
  assert.equal(manifest.hosts.codex.configuredMcpCount, 46);
  assert.equal(manifest.hosts.codex.totalConfiguredMcpCount, 51);
  assert.equal(manifest.hosts.codex.codemodeGatewayConfigured, true);
  assert.equal(manifest.hosts.codex.activePluginMcpCount, 2);
  assert.equal(manifest.hosts.codex.configuredPluginMcpCount, 5);
  assert.equal(manifest.hosts.antigravity.activeMcpCount, 1);
  assert.equal(manifest.hosts.codex.enabledPluginIds.length, 11);
  assert.equal(manifest.hosts.antigravity.enabledPluginIds.length, 5);
  assert.ok(manifest.hosts.codex.enabledPluginIds.includes("superpowers@openai-curated-remote"));
  assert.ok(manifest.hosts.codex.enabledPluginIds.includes("ponytail@local-pc-plugins"));
  assert.equal(manifest.pluginMcpInventory.length, 5);
  assert.equal(manifest.pluginMcpInventory.filter((item: any) => item.enabledState === "ENABLED").length, 4);
  assert.equal(manifest.pluginMcpInventory.find((item: any) => item.sourceServerId === "codex_app").enabledState, "DISABLED");
  assert.equal(codex.filter((item: any) => item.pluginId == null).length, 17);
  assert.equal(codex.filter((item: any) => item.routeState === "GATEWAY_CANDIDATE").length, 14);
});

test("same-named MCP servers have different source-scoped registry identities", () => {
  const manifest = loadManifest();
  const codex = manifest.mcp.find((item: any) => item.sourceClient === "codex" && item.sourceServerId === "capability-wiki");
  const gemini = manifest.mcp.find((item: any) => item.sourceClient === "gemini" && item.sourceServerId === "capability-wiki");

  assert.ok(codex);
  assert.ok(gemini);
  assert.notEqual(codex.registryServerId, gemini.registryServerId);
  assert.ok(!codex.registryServerId.includes("__"));
  assert.equal(codex.toolInventoryState, "PENDING_CODEX_IMPORT");
  assert.equal(codex.routeState, "COVERED_BY_CANONICAL_GATEWAY");
  assert.equal(gemini.routeState, "GATEWAY_CANDIDATE");
  assert.ok(manifest.directExceptions.some((item: any) => item.sourceClient === "codex" && item.sourceServerId === "capwiki"));
});

test("all five Antigravity-active plugins have an explicit Codex parity state", () => {
  const manifest = loadManifest();
  const plugins = manifest.pluginParity;
  assert.deepEqual(plugins.map((item: any) => item.pluginId).sort(), [
    "caveman-plugin", "ponytail", "rtk", "superpowers", "tokeneconomizer",
  ]);
  for (const plugin of plugins) {
    assert.ok(plugin.codexState);
    assert.ok(plugin.verificationState);
  }
  assert.equal(plugins.find((item: any) => item.pluginId === "ponytail").codexPluginId, "ponytail@local-pc-plugins");
  assert.equal(plugins.find((item: any) => item.pluginId === "superpowers").codexPluginId, "superpowers@openai-curated-remote");
});

test("the baseline records the CodeMode gateway separately and contains no credentials or tool arguments", () => {
  const manifest = loadManifest();
  const gateway = manifest.mcp.find((item: any) => item.sourceClient === "gemini" && item.sourceServerId === "codemode");
  assert.equal(gateway.role, "gateway");
  assert.equal(gateway.routeState, "GATEWAY_ENTRY");
  assert.equal(manifest.codemode.activeProfile, "extended");
  assert.equal(manifest.codemode.configuredProfileServerCount, 42);

  const serialized = JSON.stringify(manifest).toLowerCase();
  for (const secretKey of ["api_key", "access_token", "client_secret", "authorization", "password", "command", "args", "env"]) {
    assert.ok(!serialized.includes(`"${secretKey}"`), `manifest must not contain secret-bearing or execution fields: ${secretKey}`);
  }
});
