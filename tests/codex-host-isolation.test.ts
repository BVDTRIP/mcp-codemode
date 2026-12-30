import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parse as parseToml } from "@iarna/toml";
import {
  DEFAULT_CODEX_DIRECT_MCP_SERVERS,
  DEFAULT_CODEX_ENABLED_PLUGINS,
  auditCodexHostExposure,
  planCodexHostIsolation,
  applyCodexHostIsolation,
  restoreCodexHostIsolation,
} from "../src/isolation/codex-host-isolation-manager.ts";

function sha256(content: string | Buffer): string {
  return crypto.createHash("sha256").update(content).digest("hex");
}

function createSampleToml(): string {
  return [
    'model = "gpt-5.4"',
    "",
    "[hooks.state.'C:\\Users\\dev\\.codex\\hooks.json:pre_tool_use:0:0']",
    "enabled = true",
    "trusted_hash = 'sha256:KEEP_ME'",
    "",
    "[model_providers.custom]",
    'base_url = "http://127.0.0.1:8080/v1"',
    "",
    "[projects.'D:\\repo']",
    'trust_level = "trusted"',
    "",
    "[mcp_servers.codemode]",
    'command = "node"',
    "args = ['C:\\tools\\bin\\mcp-codemode.mjs', 'mcp', '--profile', 'codex-pilot', '--auto-import-codex']",
    "enabled = true",
    "",
    "# >>> capwiki managed >>>",
    "[mcp_servers.capability-wiki]",
    'command = "python"',
    'args = ["server.py"]',
    "enabled = true",
    "# <<< capwiki managed <<<",
    "",
    "[mcp_servers.capwiki]",
    'command = "python"',
    'args = ["old.py"]',
    "enabled = true",
    "",
    "[mcp_servers.node_repl]",
    'command = "node"',
    'args = ["repl.js"]',
    "enabled = true",
    "",
    "[mcp_servers.node_repl.env]",
    'NODE_ENV = "production"',
    "",
    "[mcp_servers.computer_use]",
    'command = "node"',
    'args = ["cu.js"]',
    "",
    "[mcp_servers.music-vault-notebook]",
    'command = "python"',
    'args = ["mv.py"]',
    "enabled = false",
    "",
    "[mcp_servers.music-vault-notebook.tools.studio_open]",
    'approval_mode = "approve"',
    "",
    "[mcp_servers.fastsh]",
    'command = "fastsh-mcp"',
    "enabled = true",
    "",
    "[mcp_servers.'MCP_DOCKER']",
    'command = "docker"',
    'args = ["mcp", "gateway", "run"]',
    "enabled = true",
    "",
    '[mcp_servers."aas"]',
    'command = "node"',
    'args = ["aas.js"]',
    "",
    '[plugins."superpowers@openai-curated-remote"]',
    "enabled = true",
    "",
    '[plugins."music-vault-studio@music-vault-studio-local"]',
    "enabled = true",
    "",
    '[plugins."codex-sift-plugin@agent-context"]',
    "enabled = true",
    "",
    "[plugins.'impeccable-video@local-pc-plugins']",
    "enabled = true",
    "",
    '[plugins."documents@openai-primary-runtime"]',
    "enabled = true",
    "",
  ].join("\n");
}

test("Codex host isolation preserves comments, unrelated sections, and subtables while isolating MCPs and plugins", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "codemode-codex-iso-"));
  const codexDir = path.join(tmpDir, "codex");
  const stateDir = path.join(tmpDir, "state");
  fs.mkdirSync(codexDir, { recursive: true });
  const configPath = path.join(codexDir, "config.toml");
  const original = createSampleToml();
  fs.writeFileSync(configPath, original, "utf8");
  const codexDbPath = "C:\\Users\\dev\\tools\\mcp-codemode-foundation\\data\\registry-codex.sqlite";

  try {
    assert.ok(DEFAULT_CODEX_DIRECT_MCP_SERVERS.includes("music-vault-notebook"));
    assert.ok(DEFAULT_CODEX_ENABLED_PLUGINS.includes("music-vault-studio@music-vault-studio-local"));

    const beforeAudit = auditCodexHostExposure({ codexDir });
    assert.equal(beforeAudit.enabledUserMcpCount, 8);
    assert.equal(beforeAudit.enabledPluginCount, 5);

    const plan = planCodexHostIsolation({ codexDir, codexDbPath, profile: "codex-full" });
    assert.equal(plan.unrelatedSectionsIdentical, true);
    assert.equal(plan.after.enabledUserMcpCount, 4);
    assert.equal(plan.after.enabledPluginCount, 2);

    // Must preserve capwiki managed comments and subtable lines
    assert.ok(plan.updatedToml.includes("# >>> capwiki managed >>>"));
    assert.ok(plan.updatedToml.includes("# <<< capwiki managed <<<"));
    assert.ok(plan.updatedToml.includes("[mcp_servers.node_repl.env]\nNODE_ENV = \"production\""));
    assert.ok(plan.updatedToml.includes("[mcp_servers.music-vault-notebook.tools.studio_open]\napproval_mode = \"approve\""));

    const applied = applyCodexHostIsolation({ codexDir, stateDir, codexDbPath, profile: "codex-full" });
    assert.equal(applied.after.enabledUserMcpCount, 4);
    assert.equal(applied.after.enabledPluginCount, 2);
    assert.ok(fs.existsSync(applied.manifestPath));

    const parsedAfter = parseToml(fs.readFileSync(configPath, "utf8")) as any;
    assert.equal(parsedAfter.mcp_servers.codemode.enabled, true);
    assert.ok(parsedAfter.mcp_servers.codemode.args.includes("--profile"));
    assert.ok(parsedAfter.mcp_servers.codemode.args.includes("codex-full"));
    assert.ok(parsedAfter.mcp_servers.codemode.args.includes("--auto-import-codex"));
    assert.ok(parsedAfter.mcp_servers.codemode.args.includes("--db"));
    assert.ok(parsedAfter.mcp_servers.codemode.args.includes(codexDbPath));

    assert.equal(parsedAfter.mcp_servers["capability-wiki"].enabled, false);
    assert.equal(parsedAfter.mcp_servers.node_repl.enabled, true);
    assert.equal(parsedAfter.mcp_servers.node_repl.env.NODE_ENV, "production");
    assert.equal(parsedAfter.mcp_servers.computer_use.enabled, true);
    assert.equal(parsedAfter.mcp_servers["music-vault-notebook"].enabled, true);
    assert.equal(parsedAfter.mcp_servers["music-vault-notebook"].tools.studio_open.approval_mode, "approve");

    assert.equal(parsedAfter.mcp_servers.capwiki.enabled, false);
    assert.equal(parsedAfter.mcp_servers.fastsh.enabled, false);
    assert.equal(parsedAfter.mcp_servers.MCP_DOCKER.enabled, false);
    assert.equal(parsedAfter.mcp_servers.aas.enabled, false);

    assert.equal(parsedAfter.plugins["superpowers@openai-curated-remote"].enabled, true);
    assert.equal(parsedAfter.plugins["music-vault-studio@music-vault-studio-local"].enabled, true);
    assert.equal(parsedAfter.plugins["codex-sift-plugin@agent-context"].enabled, false);
    assert.equal(parsedAfter.plugins["impeccable-video@local-pc-plugins"].enabled, false);
    assert.equal(parsedAfter.plugins["documents@openai-primary-runtime"].enabled, false);

    // Restore reproduces exact original bytes
    const restored = restoreCodexHostIsolation({ codexDir, stateDir });
    assert.equal(restored.restored, true);
    assert.equal(sha256(fs.readFileSync(configPath)), sha256(original));

    // Corrupted backup aborts fail-closed
    applyCodexHostIsolation({ codexDir, stateDir, codexDbPath, profile: "codex-full" });
    const manifest = JSON.parse(fs.readFileSync(applied.manifestPath, "utf8"));
    fs.writeFileSync(manifest.backupPath, "corrupted = true\n", "utf8");
    assert.throws(() => restoreCodexHostIsolation({ codexDir, stateDir }), /checksum|sha256|mismatch/i);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
