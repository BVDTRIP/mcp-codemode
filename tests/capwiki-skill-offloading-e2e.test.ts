import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { bootstrapCapWikiEngine, detectPython312, getCapWikiVenvPython } from "../src/bootstrap/capwiki-bootstrap.ts";
import { runLifecycle } from "../src/bootstrap/orchestrator.ts";
import {
  applySkillContextIsolation,
  detectHarnessSkillDirs,
  getSkillManifestPath,
  restoreSkillContextIsolation,
  type SkillIsolationManifest,
} from "../src/isolation/skill-isolation-manager.ts";
import { createGatewayRuntime } from "../src/mcp-gateway/cli-runtime.ts";

const REPO_ROOT = path.resolve(
  path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")),
  "..",
);

function sha256Buffer(buf: Buffer): string {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

async function withEnv(
  overrides: Record<string, string | undefined>,
  fn: () => Promise<void>,
): Promise<void> {
  const saved: Record<string, string | undefined> = {};
  for (const key of Object.keys(overrides)) {
    saved[key] = process.env[key];
    const next = overrides[key];
    if (next === undefined) delete process.env[key];
    else process.env[key] = next;
  }
  try {
    await fn();
  } finally {
    for (const key of Object.keys(saved)) {
      const prev = saved[key];
      if (prev === undefined) delete process.env[key];
      else process.env[key] = prev;
    }
  }
}

function createFakeMultiHarnessEnv(): {
  root: string;
  fakeRepo: string;
  fakeHome: string;
  sampleAPath: string;
  sampleBPath: string;
  sampleAContent: string;
  sampleBContent: string;
} {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codemode-skill-offload-"));
  const fakeRepo = path.join(root, "repo");
  const fakeHome = path.join(root, "fake-home");

  fs.mkdirSync(path.join(fakeRepo, "config"), { recursive: true });
  fs.mkdirSync(path.join(fakeRepo, "skills"), { recursive: true });
  fs.copyFileSync(path.join(REPO_ROOT, ".env.example"), path.join(fakeRepo, ".env.example"));
  fs.copyFileSync(
    path.join(REPO_ROOT, "config", "servers.example.json"),
    path.join(fakeRepo, "config", "servers.example.json"),
  );
  fs.copyFileSync(
    path.join(REPO_ROOT, "config", "policies.json"),
    path.join(fakeRepo, "config", "policies.json"),
  );
  fs.cpSync(path.join(REPO_ROOT, "skills"), path.join(fakeRepo, "skills"), { recursive: true });

  const geminiSkillDir = path.join(fakeHome, ".gemini", "skills", "sample-a");
  const codexSkillDir = path.join(fakeHome, ".codex", "skills", "sample-b");
  fs.mkdirSync(geminiSkillDir, { recursive: true });
  fs.mkdirSync(codexSkillDir, { recursive: true });

  const sampleAContent = [
    "---",
    "name: sample-a",
    "description: Alpha audio mastering pipeline for multi-harness offload test",
    "tags: [audio, alpha-mastering]",
    "---",
    "# Sample A",
    "Unique alpha payload token: ALPHA_OFFLOAD_991.",
    "",
  ].join("\n");

  const sampleBContent = [
    "---",
    "name: sample-b",
    "description: Beta container hardening checklist for multi-harness offload test",
    "tags: [containers, beta-hardening]",
    "---",
    "# Sample B",
    "Unique beta payload token: BETA_OFFLOAD_772.",
    "",
  ].join("\n");

  const sampleAPath = path.join(geminiSkillDir, "SKILL.md");
  const sampleBPath = path.join(codexSkillDir, "SKILL.md");
  fs.writeFileSync(sampleAPath, sampleAContent, "utf-8");
  fs.writeFileSync(sampleBPath, sampleBContent, "utf-8");

  return {
    root,
    fakeRepo,
    fakeHome,
    sampleAPath,
    sampleBPath,
    sampleAContent,
    sampleBContent,
  };
}

test("detectHarnessSkillDirs discovers all supported AI harness skill directories in a fake home", () => {
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "codemode-harness-detect-"));
  try {
    const dirs = [
      path.join(fakeHome, ".gemini", "skills"),
      path.join(fakeHome, ".gemini", "antigravity", "skills"),
      path.join(fakeHome, ".codex", "skills"),
      path.join(fakeHome, ".agents", "skills"),
      path.join(fakeHome, ".claude", "skills"),
      path.join(fakeHome, ".config", "opencode", "skills"),
    ];
    for (const d of dirs) fs.mkdirSync(d, { recursive: true });

    const detected = detectHarnessSkillDirs(fakeHome);
    const detectedPaths = detected.map((d) => path.resolve(d.dir));
    for (const d of dirs) {
      assert.ok(detectedPaths.includes(path.resolve(d)), `Expected harness dir to be detected: ${d}`);
    }
    const harnessNames = new Set(detected.map((d) => d.harness));
    assert.ok(harnessNames.has("antigravity"));
    assert.ok(harnessNames.has("codex"));
    assert.ok(harnessNames.has("agents-shared"));
    assert.ok(harnessNames.has("claude-code"));
    assert.ok(harnessNames.has("opencode"));
  } finally {
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }
});

test("Multi-harness audit -> apply -> CapWiki search -> byte-for-byte restore (native mode, active vs inactive)", async () => {
  const env = createFakeMultiHarnessEnv();
  const origHashA = sha256Buffer(fs.readFileSync(env.sampleAPath));
  const origHashB = sha256Buffer(fs.readFileSync(env.sampleBPath));

  try {
    await withEnv(
      {
        CODEMODE_CAPWIKI_MODE: "native",
        CODEMODE_CAPWIKI_SKILL_DIRS: undefined,
      },
      async () => {
        // 1. Audit without mutating disk
        const auditRes = await runLifecycle({
          repoRoot: env.fakeRepo,
          command: "isolate",
          isolateAction: "audit",
          homeDir: env.fakeHome,
        });
        assert.equal(auditRes.ok, true);
        assert.doesNotMatch(auditRes.summary, /\bcold\b|\bwarm\b/i, "Summary must use active/inactive terminology only");

        const skillAudit = auditRes.details.skillAudit as {
          detectedHarnesses: Array<{ harness: string; dir: string; activeSkillCount: number }>;
          inactiveSkillsDir: string;
          activeSkillsCount: number;
          inactiveSkillsCount: number;
          offloadCandidates: Array<{ name: string }>;
        };
        assert.equal(skillAudit.activeSkillsCount, 2);
        assert.equal(skillAudit.inactiveSkillsCount, 0);
        assert.equal(skillAudit.offloadCandidates.length, 2);
        assert.equal(
          path.resolve(skillAudit.inactiveSkillsDir),
          path.resolve(env.fakeRepo, "data", "capwiki", "inactive-skills"),
        );
        assert.ok(skillAudit.detectedHarnesses.some((h) => h.harness === "antigravity"));
        assert.ok(skillAudit.detectedHarnesses.some((h) => h.harness === "codex"));
        // Disk untouched
        assert.equal(fs.existsSync(env.sampleAPath), true);
        assert.equal(fs.existsSync(env.sampleBPath), true);

        // 2. Apply active -> inactive offloading
        const applyRes = await runLifecycle({
          repoRoot: env.fakeRepo,
          command: "isolate",
          isolateAction: "apply",
          homeDir: env.fakeHome,
        });
        assert.equal(applyRes.ok, true);
        assert.doesNotMatch(applyRes.summary, /\bcold\b|\bwarm\b/i, "Apply summary must use active/inactive terminology only");

        const inactiveRoot = path.join(env.fakeRepo, "data", "capwiki", "inactive-skills");
        assert.equal(fs.existsSync(env.sampleAPath), false, "sample-a must be removed from active .gemini/skills");
        assert.equal(fs.existsSync(env.sampleBPath), false, "sample-b must be removed from active .codex/skills");
        assert.equal(fs.existsSync(path.join(inactiveRoot, "sample-a", "SKILL.md")), true);
        assert.equal(fs.existsSync(path.join(inactiveRoot, "sample-b", "SKILL.md")), true);

        // Verify SHA-256 manifest
        const manifestPath = getSkillManifestPath(env.fakeRepo);
        assert.equal(fs.existsSync(manifestPath), true);
        const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf-8")) as SkillIsolationManifest;
        assert.equal(manifest.records.length, 2);
        const recA = manifest.records.find((r) => r.name === "sample-a");
        const recB = manifest.records.find((r) => r.name === "sample-b");
        assert.equal(recA?.skillMdSha256, origHashA);
        assert.equal(recB?.skillMdSha256, origHashB);

        // Verify post-offload CapWiki verification in orchestrator result
        const verification = applyRes.details.capwikiVerification as {
          ok: boolean;
          verifiedCount: number;
          totalMoved: number;
          missing: string[];
        };
        assert.equal(verification.ok, true);
        assert.equal(verification.verifiedCount, 2);
        assert.deepEqual(verification.missing, []);

        // 3. Verify Code Mode workerd <-> CapWiki (native) discovers both inactive skills WITHOUT manual CODEMODE_CAPWIKI_SKILL_DIRS
        delete process.env.CODEMODE_CAPWIKI_SKILL_DIRS;
        const runtime = await createGatewayRuntime({
          repoRoot: env.fakeRepo,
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
              const sa = await mcp.capability_wiki.search_skills({ query: "alpha mastering audio" });
              const sb = await mcp.capability_wiki.search_skills({ query: "beta container hardening" });
              const hitA = sa.data.items.find((i) => i.name === "sample-a");
              const hitB = sb.data.items.find((i) => i.name === "sample-b");
              const loadA = hitA ? await mcp.capability_wiki.load_skill({ identifier: hitA.canonicalId }) : null;
              const loadB = hitB ? await mcp.capability_wiki.load_skill({ identifier: hitB.canonicalId }) : null;
              return {
                foundA: Boolean(hitA),
                foundB: Boolean(hitB),
                tokenA: Boolean(loadA?.data?.content?.includes("ALPHA_OFFLOAD_991")),
                tokenB: Boolean(loadB?.data?.content?.includes("BETA_OFFLOAD_772")),
              };
            }`,
            timeoutMs: 15_000,
          });
          assert.equal(execRes.status, "COMPLETED", execRes.error?.message);
          const data = execRes.data as { foundA: boolean; foundB: boolean; tokenA: boolean; tokenB: boolean };
          assert.equal(data.foundA, true, "sample-a must be searchable in CapWiki");
          assert.equal(data.foundB, true, "sample-b must be searchable in CapWiki");
          assert.equal(data.tokenA, true, "sample-a content must load via CapWiki");
          assert.equal(data.tokenB, true, "sample-b content must load via CapWiki");
        } finally {
          await runtime.close();
        }

        // 4. Restore byte-for-byte
        const restoreRes = await runLifecycle({
          repoRoot: env.fakeRepo,
          command: "isolate",
          isolateAction: "restore",
          homeDir: env.fakeHome,
        });
        assert.equal(restoreRes.ok, true);
        assert.equal(fs.existsSync(env.sampleAPath), true);
        assert.equal(fs.existsSync(env.sampleBPath), true);
        assert.equal(sha256Buffer(fs.readFileSync(env.sampleAPath)), origHashA, "sample-a must match byte-for-byte");
        assert.equal(sha256Buffer(fs.readFileSync(env.sampleBPath)), origHashB, "sample-b must match byte-for-byte");
      },
    );
  } finally {
    fs.rmSync(env.root, { recursive: true, force: true });
  }
});

test("Atomic safety: simulated mid-migration crash never deletes unbacked-up host skill and restore recovers cleanly", () => {
  const env = createFakeMultiHarnessEnv();
  const origHashA = sha256Buffer(fs.readFileSync(env.sampleAPath));
  const origHashB = sha256Buffer(fs.readFileSync(env.sampleBPath));

  try {
    assert.throws(
      () =>
        applySkillContextIsolation({
          repoRoot: env.fakeRepo,
          homeDir: env.fakeHome,
          onBeforeDeleteSource: (_candidate, index) => {
            if (index === 1) {
              throw new Error("SIMULATED_MID_MIGRATION_CRASH");
            }
          },
        }),
      /SIMULATED_MID_MIGRATION_CRASH/,
    );

    // Skill 1 (index 0) was moved after verified SHA-256 backup + manifest persist;
    // Skill 2 (index 1) MUST still exist intact at its original host path because crash occurred before delete!
    assert.equal(fs.existsSync(env.sampleBPath), true, "Interrupted skill must NOT be deleted from host dir");
    assert.equal(sha256Buffer(fs.readFileSync(env.sampleBPath)), origHashB);

    // Manifest must already be persisted for recovery
    const manifestPath = getSkillManifestPath(env.fakeRepo);
    assert.equal(fs.existsSync(manifestPath), true, "Manifest must be persisted atomically before deleting any skill");

    // Restore must recover everything cleanly byte-for-byte
    const restored = restoreSkillContextIsolation(env.fakeRepo);
    assert.equal(restored.ok, true);
    assert.equal(fs.existsSync(env.sampleAPath), true);
    assert.equal(fs.existsSync(env.sampleBPath), true);
    assert.equal(sha256Buffer(fs.readFileSync(env.sampleAPath)), origHashA);
    assert.equal(sha256Buffer(fs.readFileSync(env.sampleBPath)), origHashB);
  } finally {
    fs.rmSync(env.root, { recursive: true, force: true });
  }
});

test("Vendored Python CapWiki discovers both bundled skills (ACW_BUNDLED_SKILLS_DIR) and offloaded inactive skills on a clean machine", { timeout: 300_000 }, async (t) => {
  const py = detectPython312();
  if (!py.available) {
    t.skip("Python >= 3.12 not installed on this machine");
    return;
  }

  const env = createFakeMultiHarnessEnv();
  const cleanEmptyHome = path.join(env.root, "clean-empty-home");
  fs.mkdirSync(cleanEmptyHome, { recursive: true });

  try {
    fs.cpSync(path.join(REPO_ROOT, "vendor", "capwiki"), path.join(env.fakeRepo, "vendor", "capwiki"), {
      recursive: true,
    });

    const boot = await bootstrapCapWikiEngine({ repoRoot: env.fakeRepo });
    assert.equal(boot.ok, true, boot.error ?? boot.message);
    assert.equal(boot.mode, "python_venv", boot.error ?? boot.message);
    assert.equal(fs.existsSync(getCapWikiVenvPython(env.fakeRepo)), true);

    // Offload sample-a and sample-b from fakeHome into fakeRepo/data/capwiki/inactive-skills
    const applied = applySkillContextIsolation({
      repoRoot: env.fakeRepo,
      homeDir: env.fakeHome,
    });
    assert.equal(applied.ok, true);
    assert.equal(applied.movedCount, 2);

    // Now run Code Mode in python mode with a completely EMPTY fake home (clean machine!)
    await withEnv(
      {
        CODEMODE_CAPWIKI_MODE: "python",
        ACW_VAULT_ROOT: path.join(env.fakeRepo, "data", "capwiki"),
        ACW_CLIENT: "antigravity",
        CAPWIKI_TARGET_HOME: cleanEmptyHome,
      },
      async () => {
        const runtime = await createGatewayRuntime({
          repoRoot: env.fakeRepo,
          dbPath: path.join(env.root, "py-registry.sqlite"),
          auditLogPath: path.join(env.root, "py-audit.jsonl"),
          serversConfigPath: path.join(REPO_ROOT, "config", "servers.example.json"),
          policiesConfigPath: path.join(REPO_ROOT, "config", "policies.json"),
          profileOverride: "core",
          autoImportGemini: false,
          autoImportCodex: false,
        });
        try {
          const host = await runtime.getWorkerdHost();
          const pyPid = (runtime.connectionManager as any).sessions?.get("capability-wiki")?.transport?.pid;
          t.after(() => {
            // safety net: never leak the Python child if an assertion/timeout aborts before close()
            try {
              if (typeof pyPid === "number") process.kill(pyPid, "SIGKILL");
            } catch {
              /* already gone */
            }
          });
          // Warm the vault index with a cheap call so the timed execution below measures steady state.
          await host.executeCode({
            code: `async () => mcp.capability_wiki.search_skills({ query: "warmup" })`,
            timeoutMs: 120_000,
          });
          const execRes = await host.executeCode({
            code: `async () => {
              const bundledSearch = await mcp.capability_wiki.search_skills({ query: "cloudflare wrangler" });
              const bundledLoad = await mcp.capability_wiki.load_skill({ identifier: "cloudflare-workers-setup" });
              const inactiveSearchA = await mcp.capability_wiki.search_skills({ query: "alpha audio mastering" });
              const inactiveLoadA = await mcp.capability_wiki.load_skill({ identifier: "sample-a" });
              const inactiveLoadB = await mcp.capability_wiki.load_skill({ identifier: "sample-b" });
              const asText = (r) => typeof r?.text === "string" ? r.text : JSON.stringify(r?.data ?? "");
              const asInstructions = (r) => typeof r?.data?.instructions === "string" ? r.data.instructions : asText(r);
              return {
                bundledSearchOk: Boolean(bundledSearch && !bundledSearch.isError && asText(bundledSearch).includes("cloudflare-workers-setup")),
                bundledLoadOk: Boolean(bundledLoad && !bundledLoad.isError && asInstructions(bundledLoad).length > 50),
                inactiveSearchAOk: Boolean(inactiveSearchA && !inactiveSearchA.isError && asText(inactiveSearchA).includes("sample-a")),
                inactiveLoadAOk: Boolean(inactiveLoadA && !inactiveLoadA.isError && asInstructions(inactiveLoadA).includes("ALPHA_OFFLOAD_991")),
                inactiveLoadBOk: Boolean(inactiveLoadB && !inactiveLoadB.isError && asInstructions(inactiveLoadB).includes("BETA_OFFLOAD_772")),
              };
            }`,
            timeoutMs: 120_000,
          });
          assert.equal(execRes.status, "COMPLETED", execRes.error?.message);
          const data = execRes.data as {
            bundledSearchOk: boolean;
            bundledLoadOk: boolean;
            inactiveSearchAOk: boolean;
            inactiveLoadAOk: boolean;
            inactiveLoadBOk: boolean;
          };
          assert.equal(data.bundledSearchOk, true, "Bundled skill must be discoverable on clean machine in python mode");
          assert.equal(data.bundledLoadOk, true, "Bundled skill must be loadable on clean machine in python mode");
          assert.equal(data.inactiveSearchAOk, true, "Offloaded inactive skill sample-a must be discoverable in python mode");
          assert.equal(data.inactiveLoadAOk, true, "Offloaded inactive skill sample-a must be loadable in python mode");
          assert.equal(data.inactiveLoadBOk, true, "Offloaded inactive skill sample-b must be loadable in python mode");
        } finally {
          await runtime.close();
        }
      },
    );
  } finally {
    fs.rmSync(env.root, { recursive: true, force: true });
  }
});

test("Shared identical skill across multiple harnesses restores to EVERY harness byte-for-byte without data loss", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codemode-shared-skill-restore-"));
  const fakeRepo = path.join(root, "repo");
  const fakeHome = path.join(root, "fake-home");

  try {
    fs.mkdirSync(path.join(fakeRepo, "config"), { recursive: true });
    fs.mkdirSync(path.join(fakeRepo, "skills"), { recursive: true });
    fs.copyFileSync(path.join(REPO_ROOT, ".env.example"), path.join(fakeRepo, ".env.example"));

    const sharedContent = [
      "---",
      "name: shared",
      "description: Identical skill installed in both Gemini and Codex harnesses",
      "---",
      "# Shared Skill",
      "Payload: SHARED_MULTI_HARNESS_42.",
      "",
    ].join("\n");

    const geminiShared = path.join(fakeHome, ".gemini", "skills", "shared", "SKILL.md");
    const codexShared = path.join(fakeHome, ".codex", "skills", "shared", "SKILL.md");
    fs.mkdirSync(path.dirname(geminiShared), { recursive: true });
    fs.mkdirSync(path.dirname(codexShared), { recursive: true });
    fs.writeFileSync(geminiShared, sharedContent, "utf-8");
    fs.writeFileSync(codexShared, sharedContent, "utf-8");
    const origHash = sha256Buffer(Buffer.from(sharedContent, "utf-8"));

    const applied = applySkillContextIsolation({ repoRoot: fakeRepo, homeDir: fakeHome });
    assert.equal(applied.ok, true);
    assert.equal(fs.existsSync(geminiShared), false);
    assert.equal(fs.existsSync(codexShared), false);

    const restored = restoreSkillContextIsolation(fakeRepo);
    assert.equal(restored.ok, true);
    assert.equal(restored.restoredCount, 2, "Both harness copies must be restored");
    assert.equal(restored.skippedCount, 0);
    assert.equal(fs.existsSync(geminiShared), true, ".gemini/skills/shared must be restored");
    assert.equal(fs.existsSync(codexShared), true, ".codex/skills/shared must be restored");
    assert.equal(sha256Buffer(fs.readFileSync(geminiShared)), origHash);
    assert.equal(sha256Buffer(fs.readFileSync(codexShared)), origHash);
    assert.equal(
      fs.existsSync(path.join(fakeRepo, "data", "capwiki", "inactive-skills", "shared")),
      false,
      "Shared inactive backup dir should be cleaned up once all referencing records are restored",
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("capwikiVerification succeeds when SKILL.md frontmatter name differs from directory name, and missing backup SKILL.md blocks restore pre-copy", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codemode-frontmatter-and-integrity-"));
  const fakeRepo = path.join(root, "repo");
  const fakeHome = path.join(root, "fake-home");

  try {
    fs.mkdirSync(path.join(fakeRepo, "config"), { recursive: true });
    fs.mkdirSync(path.join(fakeRepo, "skills"), { recursive: true });
    fs.copyFileSync(path.join(REPO_ROOT, ".env.example"), path.join(fakeRepo, ".env.example"));
    fs.copyFileSync(
      path.join(REPO_ROOT, "config", "servers.example.json"),
      path.join(fakeRepo, "config", "servers.example.json"),
    );
    fs.copyFileSync(
      path.join(REPO_ROOT, "config", "policies.json"),
      path.join(fakeRepo, "config", "policies.json"),
    );

    const skillDir = path.join(fakeHome, ".gemini", "skills", "folder-slug-name");
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(
      path.join(skillDir, "SKILL.md"),
      "---\nname: custom-frontmatter-name\ndescription: Skill whose frontmatter name differs from folder name\n---\n# Custom\n",
      "utf-8",
    );

    const applyRes = await runLifecycle({
      repoRoot: fakeRepo,
      command: "isolate",
      isolateAction: "apply",
      homeDir: fakeHome,
    });
    assert.equal(applyRes.ok, true, "apply must succeed when frontmatter name differs from folder name");
    const verification = applyRes.details.capwikiVerification as {
      ok: boolean;
      verifiedCount: number;
      missing: string[];
    };
    assert.equal(verification.ok, true);
    assert.equal(verification.verifiedCount, 1);
    assert.deepEqual(verification.missing, []);

    // Simulate corrupted backup (delete SKILL.md inside inactive-skills backup)
    const backupSkillMd = path.join(fakeRepo, "data", "capwiki", "inactive-skills", "folder-slug-name", "SKILL.md");
    fs.rmSync(backupSkillMd, { force: true });

    assert.throws(
      () => restoreSkillContextIsolation(fakeRepo),
      /SHA-256 integrity check failed/i,
      "Restore must fail before copying when backup SKILL.md is missing",
    );
    assert.equal(
      fs.existsSync(skillDir),
      false,
      "Corrupted backup must NOT be copied into original host directory",
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
