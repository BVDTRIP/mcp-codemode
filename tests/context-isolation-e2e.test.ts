import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { runLifecycle } from "../src/bootstrap/orchestrator.ts";
import { createGatewayRuntime } from "../src/mcp-gateway/cli-runtime.ts";

const REPO_ROOT = path.resolve(
  path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")),
  "..",
);

function createMockHostEnvironment(): {
  root: string;
  fakeRepo: string;
  fakeGeminiDir: string;
  fakeHostSkillsDir: string;
  coldSkillsDir: string;
} {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codemode-ctx-isolation-"));
  const fakeRepo = path.join(root, "repo");
  const fakeGeminiDir = path.join(root, "home", ".gemini");
  const fakeHostSkillsDir = path.join(root, "home", ".agents", "skills");
  const coldSkillsDir = path.join(fakeRepo, "data", "capwiki-cold-skills");

  fs.mkdirSync(path.join(fakeRepo, "config"), { recursive: true });
  fs.mkdirSync(path.join(fakeRepo, "skills"), { recursive: true });
  fs.mkdirSync(path.join(fakeGeminiDir, "config"), { recursive: true });
  fs.mkdirSync(path.join(fakeHostSkillsDir, "heavy-video-skill"), { recursive: true });
  fs.mkdirSync(path.join(fakeHostSkillsDir, "pinned-core-skill"), { recursive: true });

  fs.copyFileSync(path.join(REPO_ROOT, ".env.example"), path.join(fakeRepo, ".env.example"));
  fs.copyFileSync(
    path.join(REPO_ROOT, "config", "servers.example.json"),
    path.join(fakeRepo, "config", "servers.example.json"),
  );
  fs.copyFileSync(
    path.join(REPO_ROOT, "config", "policies.json"),
    path.join(fakeRepo, "config", "policies.json"),
  );

  // Mock host mcp_config.json with 2 directly exposed MCP servers
  fs.writeFileSync(
    path.join(fakeGeminiDir, "config", "mcp_config.json"),
    JSON.stringify(
      {
        mcpServers: {
          "mock-github": { command: "npx", args: ["-y", "@modelcontextprotocol/server-github"] },
          "mock-fs": { command: "npx", args: ["-y", "@modelcontextprotocol/server-filesystem", "."] },
        },
      },
      null,
      2,
    ),
    "utf-8",
  );

  // Mock 2 host skills (one will be offloaded to CapWiki, one stays pinned)
  fs.writeFileSync(
    path.join(fakeHostSkillsDir, "heavy-video-skill", "SKILL.md"),
    `---\nname: heavy-video-skill\ndescription: Offloaded video mastering workflow\ntags: [video, mastering]\n---\n# Heavy Video Skill\nInstructions served on demand via CapWiki.\n`,
    "utf-8",
  );
  fs.writeFileSync(
    path.join(fakeHostSkillsDir, "pinned-core-skill", "SKILL.md"),
    `---\nname: pinned-core-skill\ndescription: Pinned skill kept in host context\n---\n# Pinned\n`,
    "utf-8",
  );

  return { root, fakeRepo, fakeGeminiDir, fakeHostSkillsDir, coldSkillsDir };
}

test("Unified context isolation extracts MCPs -> Code Mode & skills -> CapWiki, removes from host context, and restores cleanly", async () => {
  const env = createMockHostEnvironment();
  const prevCapDirs = process.env.CODEMODE_CAPWIKI_SKILL_DIRS;
  try {
    // 1. Audit before apply
    const auditRes = await runLifecycle({
      repoRoot: env.fakeRepo,
      command: "isolate",
      isolateAction: "audit",
      geminiDir: env.fakeGeminiDir,
      skillSourceDirs: [env.fakeHostSkillsDir],
      coldSkillsDir: env.coldSkillsDir,
      keepSkills: ["pinned-core-skill"],
    });
    assert.equal(auditRes.ok, true);
    const skillAudit = auditRes.details.skillAudit as { offloadCandidates: unknown[]; pinnedSkills: string[] };
    assert.equal(skillAudit.offloadCandidates.length, 1);
    assert.deepEqual(skillAudit.pinnedSkills, ["pinned-core-skill"]);

    // 2. Apply unified isolation
    const applyRes = await runLifecycle({
      repoRoot: env.fakeRepo,
      command: "isolate",
      isolateAction: "apply",
      geminiDir: env.fakeGeminiDir,
      skillSourceDirs: [env.fakeHostSkillsDir],
      coldSkillsDir: env.coldSkillsDir,
      keepSkills: ["pinned-core-skill"],
    });
    assert.equal(applyRes.ok, true);

    // Verify host MCP config now disables upstream MCPs and registers codemode
    const mcpCfg = JSON.parse(
      fs.readFileSync(path.join(env.fakeGeminiDir, "config", "mcp_config.json"), "utf-8"),
    ) as { mcpServers: Record<string, { disabled?: boolean }> };
    assert.equal(mcpCfg.mcpServers["mock-github"].disabled, true, "mock-github removed from host context");
    assert.equal(mcpCfg.mcpServers["mock-fs"].disabled, true, "mock-fs removed from host context");
    assert.ok(mcpCfg.mcpServers.codemode, "codemode registered as sole gateway");

    // Verify offloaded skill was removed from host active skills dir & moved to CapWiki cold storage
    assert.equal(
      fs.existsSync(path.join(env.fakeHostSkillsDir, "heavy-video-skill")),
      false,
      "offloaded skill must be removed from host context directory",
    );
    assert.equal(
      fs.existsSync(path.join(env.fakeHostSkillsDir, "pinned-core-skill")),
      true,
      "pinned skill must remain in host context directory",
    );
    assert.equal(
      fs.existsSync(path.join(env.coldSkillsDir, "heavy-video-skill", "SKILL.md")),
      true,
      "offloaded skill must exist in CapWiki cold storage",
    );

    // 3. Verify offloaded skill is live & communicating inside Code Mode workerd <-> CapWiki!
    const prevCapWikiMode = process.env.CODEMODE_CAPWIKI_MODE;
    process.env.CODEMODE_CAPWIKI_MODE = "native";
    const runtime = await createGatewayRuntime({
      dbPath: path.join(env.root, "registry.sqlite"),
      auditLogPath: path.join(env.root, "audit.jsonl"),
      serversConfigPath: path.join(REPO_ROOT, "config", "servers.example.json"),
      policiesConfigPath: path.join(REPO_ROOT, "config", "policies.json"),
      profileOverride: "core",
      autoImportGemini: false,
      autoImportCodex: false,
    });
    try {
      const host = await runtime.getWorkerdHost();
      const execRes = await host.executeCode({
        code: `async () => {
          const s = await mcp.capability_wiki.search_skills({ query: "mastering video" });
          const hit = s.data.items.find(i => i.name === "heavy-video-skill");
          const loaded = hit ? await mcp.capability_wiki.load_skill({ identifier: hit.canonicalId }) : null;
          return { found: Boolean(hit), contentOk: Boolean(loaded?.data?.content?.includes("served on demand via CapWiki")) };
        }`,
        timeoutMs: 15_000,
      });
      assert.equal(execRes.status, "COMPLETED", execRes.error?.message);
      const data = execRes.data as { found: boolean; contentOk: boolean };
      assert.equal(data.found, true, "offloaded skill must be discoverable via CapWiki inside Code Mode");
      assert.equal(data.contentOk, true, "offloaded skill SKILL.md must be loadable via CapWiki inside Code Mode");
    } finally {
      await runtime.close();
      if (prevCapWikiMode === undefined) delete process.env.CODEMODE_CAPWIKI_MODE;
      else process.env.CODEMODE_CAPWIKI_MODE = prevCapWikiMode;
    }

    // 4. Restore byte-for-byte
    const restoreRes = await runLifecycle({
      repoRoot: env.fakeRepo,
      command: "isolate",
      isolateAction: "restore",
      geminiDir: env.fakeGeminiDir,
    });
    assert.equal(restoreRes.ok, true);
    assert.equal(
      fs.existsSync(path.join(env.fakeHostSkillsDir, "heavy-video-skill", "SKILL.md")),
      true,
      "restored skill must return to original host directory",
    );
    const restoredMcp = JSON.parse(
      fs.readFileSync(path.join(env.fakeGeminiDir, "config", "mcp_config.json"), "utf-8"),
    ) as { mcpServers: Record<string, { disabled?: boolean }> };
    assert.equal(restoredMcp.mcpServers["mock-github"].disabled, undefined, "host MCP config restored");
  } finally {
    if (prevCapDirs === undefined) delete process.env.CODEMODE_CAPWIKI_SKILL_DIRS;
    else process.env.CODEMODE_CAPWIKI_SKILL_DIRS = prevCapDirs;
    fs.rmSync(env.root, { recursive: true, force: true });
  }
});
