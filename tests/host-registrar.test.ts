import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { parse as parseToml } from "@iarna/toml";
import {
  detectMcpHosts,
  registerCodeModeInHosts,
  rollbackHostRegistrations,
} from "../src/bootstrap/host-registrar.ts";
import { runLifecycle } from "../src/bootstrap/orchestrator.ts";

function setupFakeHome() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cm-hosts-"));
  const homeDir = path.join(root, "home");
  const appDataDir = path.join(root, "appdata");
  const repoRoot = path.join(root, "repo");
  fs.mkdirSync(path.join(repoRoot, "bin"), { recursive: true });
  fs.writeFileSync(path.join(repoRoot, "bin", "mcp-codemode.mjs"), "// fake entry", "utf-8");

  const geminiPath = path.join(homeDir, ".gemini", "config", "mcp_config.json");
  fs.mkdirSync(path.dirname(geminiPath), { recursive: true });
  fs.writeFileSync(
    geminiPath,
    JSON.stringify({ mcpServers: { existing_tool: { command: "npx", args: ["-y", "foo"] } } }, null, 2),
    "utf-8",
  );

  const codexPath = path.join(homeDir, ".codex", "config.toml");
  fs.mkdirSync(path.dirname(codexPath), { recursive: true });
  fs.writeFileSync(
    codexPath,
    '[mcp_servers.existing_codex]\ncommand = "npx"\nargs = ["-y", "bar"]\nenabled = true\n',
    "utf-8",
  );

  const claudePath = path.join(appDataDir, "Claude", "claude_desktop_config.json");
  fs.mkdirSync(path.dirname(claudePath), { recursive: true });
  fs.writeFileSync(
    claudePath,
    JSON.stringify({ mcpServers: { keep_me: { command: "node", args: ["a.js"] } } }, null, 2),
    "utf-8",
  );

  const cursorPath = path.join(homeDir, ".cursor", "mcp.json");
  fs.mkdirSync(path.dirname(cursorPath), { recursive: true });
  fs.writeFileSync(cursorPath, JSON.stringify({ mcpServers: {} }, null, 2), "utf-8");

  const openCodePath = path.join(homeDir, ".config", "opencode", "opencode.json");
  fs.mkdirSync(path.dirname(openCodePath), { recursive: true });
  fs.writeFileSync(openCodePath, JSON.stringify({ $schema: "https://opencode.ai/config.json", mcp: {} }, null, 2), "utf-8");

  const vsCodePath = path.join(appDataDir, "Code", "User", "mcp.json");
  fs.mkdirSync(path.dirname(vsCodePath), { recursive: true });
  fs.writeFileSync(vsCodePath, JSON.stringify({ servers: {}, inputs: [] }, null, 2), "utf-8");

  return { root, homeDir, appDataDir, repoRoot, geminiPath, codexPath, claudePath, cursorPath, openCodePath, vsCodePath };
}

test("detectMcpHosts, registerCodeModeInHosts (idempotent merge), and rollbackHostRegistrations work across 6 hosts", () => {
  const fx = setupFakeHome();
  try {
    const detection = { homeDir: fx.homeDir, appDataDir: fx.appDataDir, platform: "win32" as const };
    const detected = detectMcpHosts(detection);
    assert.equal(detected.filter((h) => h.exists).length, 6);

    const origGemini = fs.readFileSync(fx.geminiPath, "utf-8");
    const origCodex = fs.readFileSync(fx.codexPath, "utf-8");
    const origOpenCode = fs.readFileSync(fx.openCodePath, "utf-8");
    const origVsCode = fs.readFileSync(fx.vsCodePath, "utf-8");

    const first = registerCodeModeInHosts({ repoRoot: fx.repoRoot, detection });
    assert.equal(first.ok, true);
    assert.equal(first.results.filter((r) => r.status === "registered" && r.verified).length, 6);

    // Existing servers preserved verbatim
    const gemJson = JSON.parse(fs.readFileSync(fx.geminiPath, "utf-8"));
    assert.ok(gemJson.mcpServers.existing_tool);
    assert.ok(gemJson.mcpServers.codemode);

    const codexParsed = parseToml(fs.readFileSync(fx.codexPath, "utf-8")) as any;
    assert.ok(codexParsed.mcp_servers.existing_codex);
    assert.ok(codexParsed.mcp_servers.codemode);

    const ocJson = JSON.parse(fs.readFileSync(fx.openCodePath, "utf-8"));
    assert.equal(ocJson.mcp.codemode.type, "local");
    assert.equal(ocJson.mcp.codemode.enabled, true);

    const vsJson = JSON.parse(fs.readFileSync(fx.vsCodePath, "utf-8"));
    assert.equal(vsJson.servers.codemode.type, "stdio");

    // Second run is idempotent
    const second = registerCodeModeInHosts({ repoRoot: fx.repoRoot, detection });
    assert.equal(second.ok, true);
    assert.equal(second.results.filter((r) => r.status === "already_registered").length, 6);

    // Rollback restores original files byte-for-byte
    const rb = rollbackHostRegistrations(fx.repoRoot);
    assert.equal(rb.ok, true);
    assert.equal(rb.restoredCount, 6);
    assert.equal(fs.readFileSync(fx.geminiPath, "utf-8"), origGemini);
    assert.equal(fs.readFileSync(fx.codexPath, "utf-8"), origCodex);
    assert.equal(fs.readFileSync(fx.openCodePath, "utf-8"), origOpenCode);
    assert.equal(fs.readFileSync(fx.vsCodePath, "utf-8"), origVsCode);
  } finally {
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});

test("Review Focus #4: malformed host JSON fails safely without overwriting original file", () => {
  const fx = setupFakeHome();
  try {
    const broken = "{ invalid json !!!";
    fs.writeFileSync(fx.cursorPath, broken, "utf-8");

    const res = registerCodeModeInHosts({
      repoRoot: fx.repoRoot,
      hosts: ["cursor"],
      detection: { homeDir: fx.homeDir, appDataDir: fx.appDataDir, platform: "win32" },
    });
    assert.equal(res.ok, false);
    assert.equal(res.results[0]?.status, "error");
    assert.equal(fs.readFileSync(fx.cursorPath, "utf-8"), broken, "malformed config must never be overwritten");
  } finally {
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});

test("orchestrator isolate command handles Gemini + Codex + CapWiki skills together", async () => {
  const fx = setupFakeHome();
  try {
    const skillSrc = path.join(fx.root, "host-skills");
    fs.mkdirSync(path.join(skillSrc, "demo-skill"), { recursive: true });
    fs.writeFileSync(
      path.join(skillSrc, "demo-skill", "SKILL.md"),
      "---\nname: demo-skill\ndescription: demo\n---\n# Demo\n",
      "utf-8",
    );
    fs.writeFileSync(path.join(fx.repoRoot, ".env.example"), "CODEMODE_CAPWIKI_SKILL_DIRS=skills\n", "utf-8");

    const audit = await runLifecycle({
      repoRoot: fx.repoRoot,
      command: "isolate",
      isolateAction: "audit",
      geminiDir: path.join(fx.homeDir, ".gemini"),
      codexDir: path.join(fx.homeDir, ".codex"),
      skillSourceDirs: [skillSrc],
    });
    assert.equal(audit.ok, true);
    assert.ok(audit.details.codexAudit, "Codex audit must be included in isolate command");

    const applied = await runLifecycle({
      repoRoot: fx.repoRoot,
      command: "isolate",
      isolateAction: "apply",
      geminiDir: path.join(fx.homeDir, ".gemini"),
      codexDir: path.join(fx.homeDir, ".codex"),
      skillSourceDirs: [skillSrc],
    });
    assert.equal(applied.ok, true);
    assert.ok(applied.details.codexApplied, "Codex isolation must be applied");

    const restored = await runLifecycle({
      repoRoot: fx.repoRoot,
      command: "isolate",
      isolateAction: "restore",
      geminiDir: path.join(fx.homeDir, ".gemini"),
      codexDir: path.join(fx.homeDir, ".codex"),
      skillSourceDirs: [skillSrc],
    });
    assert.equal(restored.ok, true);
    assert.ok(restored.details.codexRestore, "Codex isolation must be restored");
  } finally {
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});
