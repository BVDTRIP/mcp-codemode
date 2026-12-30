import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getCapWikiVenvPython } from "../bootstrap/capwiki-bootstrap.ts";
import { ensureLocalEnvFile, parseEnvFile } from "../bootstrap/config-manager.ts";
import { BACKUP_DIRNAME } from "../bootstrap/state-manager.ts";

export interface DetectedHarnessSkillDir {
  harness: string;
  dir: string;
}

export interface DiscoveredHostSkill {
  name: string;
  harness?: string;
  sourceRoot: string;
  skillDir: string;
  skillMdPath: string;
  bytes: number;
  sha256: string;
  pinned: boolean;
}

export interface SkillIsolationAuditReport {
  detectedHarnesses: Array<{ harness: string; dir: string; activeSkillCount: number }>;
  sourceDirs: string[];
  inactiveSkillsDir: string;
  /** @deprecated Alias of inactiveSkillsDir kept for backwards compatibility. */
  coldSkillsDir: string;
  activeSkillsCount: number;
  inactiveSkillsCount: number;
  totalSkillsFound: number;
  pinnedSkills: string[];
  offloadCandidates: DiscoveredHostSkill[];
  estimatedPromptBytesSaved: number;
  estimatedPromptTokensSaved: number;
}

export interface SkillOffloadRecord {
  name: string;
  harness?: string;
  originalDir: string;
  inactiveDir: string;
  /** @deprecated Alias of inactiveDir kept for backwards compatibility. */
  coldDir: string;
  skillMdSha256: string;
  movedAt: string;
}

export interface SkillIsolationManifest {
  schemaVersion: "1.0.0";
  appliedAt: string;
  inactiveSkillsDir: string;
  /** @deprecated Alias of inactiveSkillsDir kept for backwards compatibility. */
  coldSkillsDir: string;
  records: SkillOffloadRecord[];
}

export interface SkillIsolationOptions {
  repoRoot: string;
  homeDir?: string;
  sourceDirs?: string[];
  inactiveSkillsDir?: string;
  /** @deprecated Alias of inactiveSkillsDir kept for backwards compatibility. */
  coldSkillsDir?: string;
  keepSkills?: string[];
  /** Test hook invoked after verified backup + manifest persist, right before deleting sourceDir. */
  onBeforeDeleteSource?: (candidate: DiscoveredHostSkill, index: number) => void;
}

export function detectHarnessSkillDirs(homeDir?: string): DetectedHarnessSkillDir[] {
  const home = path.resolve(homeDir ?? os.homedir());
  const candidates: DetectedHarnessSkillDir[] = [
    { harness: "antigravity", dir: path.join(home, ".gemini", "skills") },
    { harness: "antigravity", dir: path.join(home, ".gemini", "antigravity", "skills") },
    { harness: "codex", dir: path.join(home, ".codex", "skills") },
    { harness: "agents-shared", dir: path.join(home, ".agents", "skills") },
    { harness: "claude-code", dir: path.join(home, ".claude", "skills") },
    { harness: "opencode", dir: path.join(home, ".config", "opencode", "skills") },
  ];

  const seen = new Set<string>();
  const detected: DetectedHarnessSkillDir[] = [];
  for (const item of candidates) {
    const resolved = path.resolve(item.dir);
    if (seen.has(resolved)) continue;
    try {
      if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
        seen.add(resolved);
        detected.push({ harness: item.harness, dir: resolved });
      }
    } catch {
      // Skip unreadable candidate directories
    }
  }
  return detected;
}

export function getDefaultHostSkillDirs(homeDir?: string): string[] {
  return detectHarnessSkillDirs(homeDir).map((entry) => entry.dir);
}

export function getDefaultInactiveSkillsDir(repoRoot: string): string {
  return path.join(path.resolve(repoRoot), "data", "capwiki", "inactive-skills");
}

export function getSkillManifestPath(repoRoot: string): string {
  return path.join(repoRoot, BACKUP_DIRNAME, "skill-isolation-manifest.json");
}

function hashFile(filePath: string): string {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function writeManifestAtomic(manifestPath: string, manifest: SkillIsolationManifest): void {
  fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
  const tmpPath = `${manifestPath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(manifest, null, 2) + "\n", "utf-8");
  fs.renameSync(tmpPath, manifestPath);
}

function countSkillsInDir(rootDir: string): number {
  if (!fs.existsSync(rootDir)) return 0;
  let count = 0;
  try {
    for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      if (fs.existsSync(path.join(rootDir, entry.name, "SKILL.md"))) {
        count += 1;
      }
    }
  } catch {
    return 0;
  }
  return count;
}

function inferHarnessForDir(dir: string, detected: DetectedHarnessSkillDir[]): string {
  const resolved = path.resolve(dir);
  const match = detected.find((d) => path.resolve(d.dir) === resolved);
  if (match) return match.harness;
  const norm = resolved.replace(/\\/g, "/").toLowerCase();
  if (norm.includes("/.gemini/")) return "antigravity";
  if (norm.includes("/.codex/")) return "codex";
  if (norm.includes("/.claude/")) return "claude-code";
  if (norm.includes("/opencode/")) return "opencode";
  if (norm.includes("/.agents/")) return "agents-shared";
  return "custom";
}

function triggerVendoredCapWikiRefresh(repoRoot: string): boolean {
  const resolvedRepo = path.resolve(repoRoot);
  const venvPython = getCapWikiVenvPython(resolvedRepo);
  const vendorDir = path.join(resolvedRepo, "vendor", "capwiki");
  const inventoryPy = path.join(vendorDir, "engine", "inventory.py");
  if (!fs.existsSync(venvPython) || !fs.existsSync(inventoryPy)) {
    return false;
  }

  const rawVaultRoot = process.env.ACW_VAULT_ROOT?.trim();
  const vaultRoot = rawVaultRoot
    ? path.resolve(resolvedRepo, rawVaultRoot)
    : path.join(resolvedRepo, "data", "capwiki");
  const bundledDir = path.join(resolvedRepo, "skills");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PYTHONUTF8: "1",
    PYTHONIOENCODING: "utf-8",
    ACW_VAULT_ROOT: vaultRoot,
  };
  if (fs.existsSync(bundledDir)) {
    env.ACW_BUNDLED_SKILLS_DIR = bundledDir;
  }

  try {
    execFileSync(
      venvPython,
      [
        "-B",
        "-c",
        "import os; from pathlib import Path; from engine.inventory import ensure_fresh_inventory; ensure_fresh_inventory(Path(os.environ['ACW_VAULT_ROOT']), force=True)",
      ],
      {
        cwd: vendorDir,
        env,
        timeout: 30_000,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    return true;
  } catch {
    return false;
  }
}

export function auditSkillContextIsolation(opts: SkillIsolationOptions): SkillIsolationAuditReport {
  const autoDetected = detectHarnessSkillDirs(opts.homeDir);
  const sourceEntries: DetectedHarnessSkillDir[] = opts.sourceDirs
    ? opts.sourceDirs.map((d) => ({
        harness: inferHarnessForDir(d, autoDetected),
        dir: path.resolve(d),
      }))
    : autoDetected;
  const sourceDirs = sourceEntries.map((e) => e.dir);
  const inactiveSkillsDir = path.resolve(
    opts.inactiveSkillsDir ?? opts.coldSkillsDir ?? getDefaultInactiveSkillsDir(opts.repoRoot),
  );
  const keepSet = new Set((opts.keepSkills ?? []).map((s) => s.trim().toLowerCase()).filter(Boolean));

  const discovered: DiscoveredHostSkill[] = [];
  const detectedHarnesses: Array<{ harness: string; dir: string; activeSkillCount: number }> = [];

  for (const entrySpec of sourceEntries) {
    const root = entrySpec.dir;
    if (!fs.existsSync(root)) continue;
    let countInRoot = 0;
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      const skillDir = path.join(root, entry.name);
      const skillMdPath = path.join(skillDir, "SKILL.md");
      if (!fs.existsSync(skillMdPath)) continue;
      const bytes = fs.statSync(skillMdPath).size;
      const pinned = keepSet.has(entry.name.toLowerCase());
      discovered.push({
        name: entry.name,
        harness: entrySpec.harness,
        sourceRoot: root,
        skillDir,
        skillMdPath,
        bytes,
        sha256: hashFile(skillMdPath),
        pinned,
      });
      countInRoot += 1;
    }
    detectedHarnesses.push({
      harness: entrySpec.harness,
      dir: root,
      activeSkillCount: countInRoot,
    });
  }

  const offloadCandidates = discovered.filter((d) => !d.pinned);
  const inactiveSkillsCount = countSkillsInDir(inactiveSkillsDir);
  // Host injects skill name + description (~240 bytes/skill) into <skills> prompt every turn
  const estimatedPromptBytesSaved = offloadCandidates.length * 240;
  const estimatedPromptTokensSaved = Math.ceil(estimatedPromptBytesSaved / 4);

  return {
    detectedHarnesses,
    sourceDirs,
    inactiveSkillsDir,
    coldSkillsDir: inactiveSkillsDir,
    activeSkillsCount: discovered.length,
    inactiveSkillsCount,
    totalSkillsFound: discovered.length,
    pinnedSkills: discovered.filter((d) => d.pinned).map((d) => d.name),
    offloadCandidates,
    estimatedPromptBytesSaved,
    estimatedPromptTokensSaved,
  };
}

export function applySkillContextIsolation(opts: SkillIsolationOptions): {
  ok: boolean;
  detectedHarnesses: Array<{ harness: string; dir: string; activeSkillCount: number }>;
  inactiveSkillsDir: string;
  /** @deprecated Alias of inactiveSkillsDir kept for backwards compatibility. */
  coldSkillsDir: string;
  movedCount: number;
  skippedCount: number;
  manifestPath: string;
  capwikiSkillDirs: string[];
  movedSkills: string[];
  capwikiIndexRefreshed: boolean;
} {
  const audit = auditSkillContextIsolation(opts);
  fs.mkdirSync(audit.inactiveSkillsDir, { recursive: true });

  const manifestPath = getSkillManifestPath(opts.repoRoot);
  let existingRecords: SkillOffloadRecord[] = [];
  if (fs.existsSync(manifestPath)) {
    try {
      const prev = JSON.parse(fs.readFileSync(manifestPath, "utf-8")) as SkillIsolationManifest;
      if (Array.isArray(prev.records)) existingRecords = prev.records;
    } catch {
      existingRecords = [];
    }
  }

  const persistManifest = () => {
    const manifest: SkillIsolationManifest = {
      schemaVersion: "1.0.0",
      appliedAt: new Date().toISOString(),
      inactiveSkillsDir: audit.inactiveSkillsDir,
      coldSkillsDir: audit.inactiveSkillsDir,
      records: existingRecords,
    };
    writeManifestAtomic(manifestPath, manifest);
  };

  const movedSkills: string[] = [];
  let skippedCount = 0;

  for (let idx = 0; idx < audit.offloadCandidates.length; idx++) {
    const candidate = audit.offloadCandidates[idx];
    let targetDir = path.join(audit.inactiveSkillsDir, candidate.name);
    let reusedExisting = false;

    if (fs.existsSync(targetDir)) {
      const existingSkillMd = path.join(targetDir, "SKILL.md");
      if (fs.existsSync(existingSkillMd) && hashFile(existingSkillMd) === candidate.sha256) {
        reusedExisting = true;
      } else {
        targetDir = path.join(audit.inactiveSkillsDir, `${candidate.name}-${candidate.sha256.slice(0, 8)}`);
      }
    }

    if (!reusedExisting) {
      fs.mkdirSync(path.dirname(targetDir), { recursive: true });
      fs.cpSync(candidate.skillDir, targetDir, { recursive: true });
      const copiedSkillMd = path.join(targetDir, "SKILL.md");
      if (!fs.existsSync(copiedSkillMd) || hashFile(copiedSkillMd) !== candidate.sha256) {
        fs.rmSync(targetDir, { recursive: true, force: true });
        throw new Error(
          `SHA-256 verification failed while backing up skill '${candidate.name}' to '${targetDir}'. Source directory was not modified.`,
        );
      }
    }

    const alreadyRecorded = existingRecords.some(
      (r) =>
        path.resolve(r.originalDir) === path.resolve(candidate.skillDir) &&
        path.resolve(r.inactiveDir ?? r.coldDir) === path.resolve(targetDir),
    );
    if (!alreadyRecorded) {
      existingRecords.push({
        name: candidate.name,
        harness: candidate.harness,
        originalDir: candidate.skillDir,
        inactiveDir: targetDir,
        coldDir: targetDir,
        skillMdSha256: candidate.sha256,
        movedAt: new Date().toISOString(),
      });
    }

    // Persist manifest atomically BEFORE deleting the source directory so any interruption is fully recoverable.
    persistManifest();
    opts.onBeforeDeleteSource?.(candidate, idx);

    fs.rmSync(candidate.skillDir, { recursive: true, force: true });
    if (reusedExisting) {
      skippedCount += 1;
    } else {
      movedSkills.push(candidate.name);
    }
  }

  // Always ensure manifest exists even when 0 candidates were moved
  persistManifest();

  // Wire inactiveSkillsDir into CODEMODE_CAPWIKI_SKILL_DIRS in .env (additive, idempotent)
  const envPath = path.join(opts.repoRoot, ".env");
  const currentEnv = fs.existsSync(envPath)
    ? parseEnvFile(fs.readFileSync(envPath, "utf-8")).values
    : {};
  const existingDirs = (currentEnv.CODEMODE_CAPWIKI_SKILL_DIRS || "skills")
    .split(/[;,]/)
    .map((s) => s.trim())
    .filter(Boolean);
  const relOrAbsInactive = path.relative(opts.repoRoot, audit.inactiveSkillsDir).startsWith("..")
    ? audit.inactiveSkillsDir
    : path.relative(opts.repoRoot, audit.inactiveSkillsDir).replace(/\\/g, "/");
  if (!existingDirs.includes(relOrAbsInactive)) {
    existingDirs.push(relOrAbsInactive);
  }
  const joinedDirs = existingDirs.join(",");
  const envUpdates: Record<string, string> = {
    CODEMODE_CAPWIKI_SKILL_DIRS: joinedDirs,
  };
  if (!currentEnv.CODEMODE_CAPWIKI_MODE) {
    envUpdates.CODEMODE_CAPWIKI_MODE = "auto";
  }
  ensureLocalEnvFile(opts.repoRoot, envUpdates);

  // Resolve relative entries against opts.repoRoot for the live process
  process.env.CODEMODE_CAPWIKI_SKILL_DIRS = existingDirs
    .map((d) => (path.isAbsolute(d) ? d : path.resolve(opts.repoRoot, d)))
    .join(",");

  const capwikiIndexRefreshed = triggerVendoredCapWikiRefresh(opts.repoRoot);

  return {
    ok: true,
    detectedHarnesses: audit.detectedHarnesses,
    inactiveSkillsDir: audit.inactiveSkillsDir,
    coldSkillsDir: audit.inactiveSkillsDir,
    movedCount: movedSkills.length,
    skippedCount,
    manifestPath,
    capwikiSkillDirs: existingDirs,
    movedSkills,
    capwikiIndexRefreshed,
  };
}

export function restoreSkillContextIsolation(repoRoot: string): {
  ok: boolean;
  restoredCount: number;
  skippedCount: number;
  message: string;
} {
  const manifestPath = getSkillManifestPath(repoRoot);
  if (!fs.existsSync(manifestPath)) {
    return {
      ok: true,
      restoredCount: 0,
      skippedCount: 0,
      message: "No skill isolation manifest found; nothing to restore.",
    };
  }

  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf-8")) as SkillIsolationManifest;
  const records = [...(manifest.records ?? [])];
  const refCounts = new Map<string, number>();
  for (const rec of records) {
    const rawBackupDir = rec.inactiveDir ?? rec.coldDir;
    if (!rawBackupDir) continue;
    const key = path.resolve(rawBackupDir);
    refCounts.set(key, (refCounts.get(key) ?? 0) + 1);
  }

  const restoredCounts = new Map<string, number>();
  let restoredCount = 0;
  let skippedCount = 0;

  for (const rec of [...records].reverse()) {
    const backupDir = rec.inactiveDir ?? rec.coldDir;
    if (!backupDir || !fs.existsSync(backupDir)) {
      skippedCount += 1;
      continue;
    }

    const resolvedBackupDir = path.resolve(backupDir);
    const backupSkillMd = path.join(resolvedBackupDir, "SKILL.md");
    if (rec.skillMdSha256 && (!fs.existsSync(backupSkillMd) || hashFile(backupSkillMd) !== rec.skillMdSha256)) {
      throw new Error(
        `SHA-256 integrity check failed for backed-up skill '${rec.name}' at '${resolvedBackupDir}' (missing or corrupted SKILL.md); refusing to overwrite '${rec.originalDir}'.`,
      );
    }

    if (fs.existsSync(rec.originalDir)) {
      const origSkillMd = path.join(rec.originalDir, "SKILL.md");
      // Handle recovery from a mid-migration crash where source was not yet deleted
      if (rec.skillMdSha256 && fs.existsSync(origSkillMd) && hashFile(origSkillMd) === rec.skillMdSha256) {
        restoredCounts.set(resolvedBackupDir, (restoredCounts.get(resolvedBackupDir) ?? 0) + 1);
        restoredCount += 1;
        continue;
      }
      skippedCount += 1;
      continue;
    }

    fs.mkdirSync(path.dirname(rec.originalDir), { recursive: true });
    fs.cpSync(resolvedBackupDir, rec.originalDir, { recursive: true });
    const restoredSkillMd = path.join(rec.originalDir, "SKILL.md");
    if (rec.skillMdSha256 && (!fs.existsSync(restoredSkillMd) || hashFile(restoredSkillMd) !== rec.skillMdSha256)) {
      throw new Error(
        `SHA-256 verification failed after restoring skill '${rec.name}' to '${rec.originalDir}'. Backup preserved at '${resolvedBackupDir}'.`,
      );
    }
    restoredCounts.set(resolvedBackupDir, (restoredCounts.get(resolvedBackupDir) ?? 0) + 1);
    restoredCount += 1;
  }

  // Defer deleting each backupDir until ALL manifest records referencing it have been restored & verified
  for (const [resolvedBackupDir, totalRefs] of refCounts.entries()) {
    if ((restoredCounts.get(resolvedBackupDir) ?? 0) === totalRefs && fs.existsSync(resolvedBackupDir)) {
      fs.rmSync(resolvedBackupDir, { recursive: true, force: true });
    }
  }

  fs.rmSync(manifestPath, { force: true });
  triggerVendoredCapWikiRefresh(repoRoot);

  return {
    ok: true,
    restoredCount,
    skippedCount,
    message: `Restored ${restoredCount} skill(s) back to their original active host directories (${skippedCount} skipped).`,
  };
}
