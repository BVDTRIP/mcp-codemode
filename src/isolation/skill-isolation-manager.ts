import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ensureLocalEnvFile, parseEnvFile } from "../bootstrap/config-manager.ts";
import { BACKUP_DIRNAME } from "../bootstrap/state-manager.ts";

export interface DiscoveredHostSkill {
  name: string;
  sourceRoot: string;
  skillDir: string;
  skillMdPath: string;
  bytes: number;
  sha256: string;
  pinned: boolean;
}

export interface SkillIsolationAuditReport {
  sourceDirs: string[];
  coldSkillsDir: string;
  totalSkillsFound: number;
  pinnedSkills: string[];
  offloadCandidates: DiscoveredHostSkill[];
  estimatedPromptBytesSaved: number;
  estimatedPromptTokensSaved: number;
}

export interface SkillOffloadRecord {
  name: string;
  originalDir: string;
  coldDir: string;
  skillMdSha256: string;
  movedAt: string;
}

export interface SkillIsolationManifest {
  schemaVersion: "1.0.0";
  appliedAt: string;
  coldSkillsDir: string;
  records: SkillOffloadRecord[];
}

export interface SkillIsolationOptions {
  repoRoot: string;
  sourceDirs?: string[];
  coldSkillsDir?: string;
  keepSkills?: string[];
}

export function getDefaultHostSkillDirs(): string[] {
  const home = os.homedir();
  const candidates = [
    path.join(home, ".gemini", "antigravity", "skills"),
    path.join(home, ".agents", "skills"),
    path.join(home, ".codex", "skills"),
  ];
  return candidates.filter((d) => fs.existsSync(d));
}

export function getSkillManifestPath(repoRoot: string): string {
  return path.join(repoRoot, BACKUP_DIRNAME, "skill-isolation-manifest.json");
}

function hashFile(filePath: string): string {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function moveDirectorySafe(src: string, dst: string): void {
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  try {
    fs.renameSync(src, dst);
  } catch (err: unknown) {
    const code = (err as { code?: string })?.code;
    if (code === "EXDEV" || code === "EPERM") {
      fs.cpSync(src, dst, { recursive: true });
      fs.rmSync(src, { recursive: true, force: true });
    } else {
      throw err;
    }
  }
}

export function auditSkillContextIsolation(opts: SkillIsolationOptions): SkillIsolationAuditReport {
  const sourceDirs = (opts.sourceDirs ?? getDefaultHostSkillDirs()).map((d) => path.resolve(d));
  const coldSkillsDir = path.resolve(
    opts.coldSkillsDir ?? path.join(opts.repoRoot, "data", "capwiki-cold-skills"),
  );
  const keepSet = new Set((opts.keepSkills ?? []).map((s) => s.trim().toLowerCase()).filter(Boolean));

  const discovered: DiscoveredHostSkill[] = [];
  for (const root of sourceDirs) {
    if (!fs.existsSync(root)) continue;
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      const skillDir = path.join(root, entry.name);
      const skillMdPath = path.join(skillDir, "SKILL.md");
      if (!fs.existsSync(skillMdPath)) continue;
      const bytes = fs.statSync(skillMdPath).size;
      const pinned = keepSet.has(entry.name.toLowerCase());
      discovered.push({
        name: entry.name,
        sourceRoot: root,
        skillDir,
        skillMdPath,
        bytes,
        sha256: hashFile(skillMdPath),
        pinned,
      });
    }
  }

  const offloadCandidates = discovered.filter((d) => !d.pinned);
  // Host injects skill name + description (~220 bytes/skill) into <skills> prompt every turn
  const estimatedPromptBytesSaved = offloadCandidates.length * 240;
  const estimatedPromptTokensSaved = Math.ceil(estimatedPromptBytesSaved / 4);

  return {
    sourceDirs,
    coldSkillsDir,
    totalSkillsFound: discovered.length,
    pinnedSkills: discovered.filter((d) => d.pinned).map((d) => d.name),
    offloadCandidates,
    estimatedPromptBytesSaved,
    estimatedPromptTokensSaved,
  };
}

export function applySkillContextIsolation(opts: SkillIsolationOptions): {
  ok: boolean;
  coldSkillsDir: string;
  movedCount: number;
  skippedCount: number;
  manifestPath: string;
  capwikiSkillDirs: string[];
  movedSkills: string[];
} {
  const audit = auditSkillContextIsolation(opts);
  fs.mkdirSync(audit.coldSkillsDir, { recursive: true });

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

  const movedSkills: string[] = [];
  let skippedCount = 0;

  for (const candidate of audit.offloadCandidates) {
    let targetDir = path.join(audit.coldSkillsDir, candidate.name);
    if (fs.existsSync(targetDir)) {
      // Avoid collisions across multiple source roots while staying idempotent
      const existingSkillMd = path.join(targetDir, "SKILL.md");
      if (fs.existsSync(existingSkillMd) && hashFile(existingSkillMd) === candidate.sha256) {
        // Identical skill already in cold storage; remove duplicate from active host dir
        fs.rmSync(candidate.skillDir, { recursive: true, force: true });
        skippedCount += 1;
        continue;
      }
      targetDir = path.join(audit.coldSkillsDir, `${candidate.name}-${candidate.sha256.slice(0, 8)}`);
    }

    moveDirectorySafe(candidate.skillDir, targetDir);
    existingRecords.push({
      name: candidate.name,
      originalDir: candidate.skillDir,
      coldDir: targetDir,
      skillMdSha256: candidate.sha256,
      movedAt: new Date().toISOString(),
    });
    movedSkills.push(candidate.name);
  }

  fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
  const manifest: SkillIsolationManifest = {
    schemaVersion: "1.0.0",
    appliedAt: new Date().toISOString(),
    coldSkillsDir: audit.coldSkillsDir,
    records: existingRecords,
  };
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n", "utf-8");

  // Wire coldSkillsDir into CODEMODE_CAPWIKI_SKILL_DIRS in .env (additive, idempotent)
  const envPath = path.join(opts.repoRoot, ".env");
  const currentEnv = fs.existsSync(envPath)
    ? parseEnvFile(fs.readFileSync(envPath, "utf-8")).values
    : {};
  const existingDirs = (currentEnv.CODEMODE_CAPWIKI_SKILL_DIRS || "skills")
    .split(/[;,]/)
    .map((s) => s.trim())
    .filter(Boolean);
  const relOrAbsCold = path.relative(opts.repoRoot, audit.coldSkillsDir).startsWith("..")
    ? audit.coldSkillsDir
    : path.relative(opts.repoRoot, audit.coldSkillsDir).replace(/\\/g, "/");
  if (!existingDirs.includes(relOrAbsCold)) {
    existingDirs.push(relOrAbsCold);
  }
  const joinedDirs = existingDirs.join(",");
  ensureLocalEnvFile(opts.repoRoot, {
    CODEMODE_CAPWIKI_MODE: "native",
    CODEMODE_CAPWIKI_SKILL_DIRS: joinedDirs,
  });
  // Resolve relative entries against opts.repoRoot for the live process
  process.env.CODEMODE_CAPWIKI_SKILL_DIRS = existingDirs
    .map((d) => (path.isAbsolute(d) ? d : path.resolve(opts.repoRoot, d)))
    .join(",");

  return {
    ok: true,
    coldSkillsDir: audit.coldSkillsDir,
    movedCount: movedSkills.length,
    skippedCount,
    manifestPath,
    capwikiSkillDirs: existingDirs,
    movedSkills,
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
  let restoredCount = 0;
  let skippedCount = 0;

  for (const rec of [...(manifest.records ?? [])].reverse()) {
    if (!fs.existsSync(rec.coldDir)) {
      skippedCount += 1;
      continue;
    }
    if (fs.existsSync(rec.originalDir)) {
      skippedCount += 1;
      continue;
    }
    moveDirectorySafe(rec.coldDir, rec.originalDir);
    restoredCount += 1;
  }

  fs.rmSync(manifestPath, { force: true });
  return {
    ok: true,
    restoredCount,
    skippedCount,
    message: `Restored ${restoredCount} skill(s) back to their original host directories (${skippedCount} skipped).`,
  };
}
