import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export interface IndexedSkill {
  canonicalId: string;
  name: string;
  description: string;
  provenance: "CORE" | "WORKSPACE" | "LOCAL";
  tags: string[];
  triggers: string[];
  dependencies: string[];
  filePath: string;
  dirPath: string;
  bytes: number;
  sha256: string;
  searchTokens: string[];
}

export interface CapWikiIndexOptions {
  repoRoot: string;
  skillDirs?: string[];
}

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, " ")
    .split(/\s+/)
    .filter((t) => t.length >= 2);
}

function parseFrontmatter(raw: string): { meta: Record<string, unknown>; body: string } {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!match) return { meta: {}, body: raw };
  const yamlBlock = match[1];
  const body = match[2];
  const meta: Record<string, unknown> = {};

  for (const line of yamlBlock.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const colon = trimmed.indexOf(":");
    if (colon <= 0) continue;
    const key = trimmed.slice(0, colon).trim();
    let val = trimmed.slice(colon + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (val.startsWith("[") && val.endsWith("]")) {
      meta[key] = val
        .slice(1, -1)
        .split(",")
        .map((s) => s.trim().replace(/^['"]|['"]$/g, ""))
        .filter(Boolean);
    } else {
      meta[key] = val;
    }
  }

  return { meta, body };
}

export function resolveCapWikiSkillDirs(repoRoot: string, explicitDirs?: string[]): string[] {
  const envRaw = process.env.CODEMODE_CAPWIKI_SKILL_DIRS?.trim();
  const candidates = explicitDirs?.length
    ? explicitDirs
    : envRaw
      ? envRaw
          .split(path.delimiter === ";" ? /[;,]/ : /[:,]/)
          .map((s) => s.trim())
          .filter(Boolean)
      : ["skills"];

  const resolved: string[] = [];
  const seen = new Set<string>();
  for (const entry of candidates) {
    const abs = path.isAbsolute(entry) ? path.resolve(entry) : path.resolve(repoRoot, entry);
    if (!seen.has(abs)) {
      seen.add(abs);
      resolved.push(abs);
    }
  }
  return resolved;
}

export class NativeCapWikiStore {
  private skills: IndexedSkill[] = [];
  private byId = new Map<string, IndexedSkill>();
  private byName = new Map<string, IndexedSkill>();
  private readonly repoRoot: string;
  private readonly skillDirs: string[];

  constructor(opts: CapWikiIndexOptions) {
    this.repoRoot = path.resolve(opts.repoRoot);
    this.skillDirs = resolveCapWikiSkillDirs(this.repoRoot, opts.skillDirs);
    this.reindex();
  }

  getSkillDirs(): string[] {
    return [...this.skillDirs];
  }

  listAll(): IndexedSkill[] {
    return [...this.skills];
  }

  reindex(): { indexedCount: number; scannedDirs: string[] } {
    this.skills = [];
    this.byId.clear();
    this.byName.clear();

    const defaultSkillsDir = path.resolve(this.repoRoot, "skills");

    for (const rootDir of this.skillDirs) {
      if (!fs.existsSync(rootDir)) continue;
      const provenance: IndexedSkill["provenance"] =
        path.resolve(rootDir) === defaultSkillsDir
          ? "CORE"
          : path.resolve(rootDir).startsWith(this.repoRoot)
            ? "WORKSPACE"
            : "LOCAL";
      this.scanDirectory(rootDir, provenance, 0);
    }

    return { indexedCount: this.skills.length, scannedDirs: [...this.skillDirs] };
  }

  private scanDirectory(dir: string, provenance: IndexedSkill["provenance"], depth: number): void {
    if (depth > 4) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        this.scanDirectory(full, provenance, depth + 1);
      } else if (entry.isFile() && entry.name.toUpperCase() === "SKILL.MD") {
        this.indexSkillFile(full, provenance);
      }
    }
  }

  private indexSkillFile(filePath: string, provenance: IndexedSkill["provenance"]): void {
    try {
      const raw = fs.readFileSync(filePath, "utf-8");
      const { meta, body } = parseFrontmatter(raw);
      const dirPath = path.dirname(filePath);
      const fallbackName = path.basename(dirPath);
      const name = String(meta.name || fallbackName).trim();
      const canonicalId = `skill::${name}`;
      const description =
        String(meta.description || "").trim() ||
        body
          .split(/\r?\n/)
          .find((l) => l.trim() && !l.trim().startsWith("#"))
          ?.trim()
          .slice(0, 220) ||
        `Skill ${name}`;

      const tags = Array.isArray(meta.tags) ? meta.tags.map(String) : [];
      const triggers = Array.isArray(meta.triggers) ? meta.triggers.map(String) : [];
      const dependencies = Array.isArray(meta.dependencies) ? meta.dependencies.map(String) : [];
      const sha256 = crypto.createHash("sha256").update(raw, "utf-8").digest("hex");

      const skill: IndexedSkill = {
        canonicalId,
        name,
        description,
        provenance,
        tags,
        triggers,
        dependencies,
        filePath,
        dirPath,
        bytes: Buffer.byteLength(raw, "utf-8"),
        sha256,
        searchTokens: tokenize(
          `${name} ${description} ${tags.join(" ")} ${triggers.join(" ")} ${body.slice(0, 800)}`,
        ),
      };

      if (!this.byId.has(canonicalId)) {
        this.skills.push(skill);
        this.byId.set(canonicalId, skill);
        this.byName.set(name.toLowerCase(), skill);
      }
    } catch {
      // Skip unreadable skill files
    }
  }

  resolve(identifier: string): IndexedSkill | undefined {
    const trimmed = identifier.trim();
    if (!trimmed) return undefined;
    return (
      this.byId.get(trimmed) ??
      this.byId.get(`skill::${trimmed}`) ??
      this.byName.get(trimmed.toLowerCase()) ??
      this.byName.get(trimmed.replace(/^skill::/i, "").toLowerCase())
    );
  }

  search(query: string, limit = 8): Array<IndexedSkill & { score: number }> {
    const qTokens = tokenize(query);
    if (qTokens.length === 0) {
      return this.skills.slice(0, limit).map((s) => ({ ...s, score: 1 }));
    }

    const scored: Array<IndexedSkill & { score: number }> = [];
    for (const skill of this.skills) {
      let score = 0;
      const nameLower = skill.name.toLowerCase();
      const descLower = skill.description.toLowerCase();

      for (const qt of qTokens) {
        if (nameLower === qt) score += 12;
        else if (nameLower.includes(qt)) score += 6;
        if (descLower.includes(qt)) score += 4;
        if (skill.tags.some((t) => t.toLowerCase().includes(qt))) score += 5;
        if (skill.triggers.some((t) => t.toLowerCase().includes(qt))) score += 5;
        const tokenHits = skill.searchTokens.filter((t) => t === qt || t.startsWith(qt)).length;
        score += Math.min(tokenHits, 5);
      }

      if (score > 0) {
        scored.push({ ...skill, score });
      }
    }

    scored.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
    return scored.slice(0, Math.max(1, Math.min(limit, 50)));
  }

  readSkillContent(identifier: string): { skill: IndexedSkill; content: string } | null {
    const skill = this.resolve(identifier);
    if (!skill || !fs.existsSync(skill.filePath)) return null;
    return {
      skill,
      content: fs.readFileSync(skill.filePath, "utf-8"),
    };
  }
}
