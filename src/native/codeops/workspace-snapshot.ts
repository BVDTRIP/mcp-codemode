import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { sliceUtf8Safe } from "../../execution/payload-budget.ts";
import type { CodeopsToolResult } from "./batch-search.ts";
import { expandHome, toPosixPath } from "./ignore-and-fs.ts";

const execFileAsync = promisify(execFile);

export interface WorkspaceSnapshotInput {
  cwd?: string;
  maxDepth?: number;
  ruleSizeLimitBytes?: number;
}

const MAX_SNAPSHOT_BYTES = 2400;
const SKIPPED_TOP_DIRS = new Set([".git", "node_modules"]);
const DEFAULT_RULE_SIZE_LIMIT = 24_000;
const MAX_TOP_ENTRIES = 40;

interface GitSnapshotInfo {
  branch: string;
  headSha?: string;
  dirtyCount: number;
  untrackedCount: number;
}

interface ManifestInfo {
  type: string;
  name?: string;
  scripts?: string[];
}

interface OversizedRuleInfo {
  path: string;
  sizeBytes: number;
}

function clamp(value: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(value)));
}

async function readGitInfo(rootDir: string): Promise<GitSnapshotInfo | null> {
  try {
    const [statusRes, shaRes] = await Promise.all([
      execFileAsync("git", ["status", "--porcelain=v1", "-b"], {
        cwd: rootDir,
        timeout: 1500,
        maxBuffer: 256 * 1024,
        windowsHide: true,
      }),
      execFileAsync("git", ["rev-parse", "--short", "HEAD"], {
        cwd: rootDir,
        timeout: 1500,
        maxBuffer: 16 * 1024,
        windowsHide: true,
      }).catch(() => null),
    ]);

    const lines = statusRes.stdout.replace(/\r\n/g, "\n").split("\n").filter(Boolean);
    let branch = "HEAD";
    let dirtyCount = 0;
    let untrackedCount = 0;

    for (const line of lines) {
      if (line.startsWith("## ")) {
        const header = line.slice(3).trim();
        const noTrack = header.split("...")[0].trim();
        branch = noTrack.replace(/^No commits yet on\s+/i, "") || "HEAD";
      } else if (line.startsWith("?? ")) {
        untrackedCount++;
      } else {
        dirtyCount++;
      }
    }

    const headSha = shaRes?.stdout?.trim() || undefined;
    return { branch, headSha, dirtyCount, untrackedCount };
  } catch {
    return null;
  }
}

async function listEntries(rootDir: string, maxDepth: number): Promise<{ entries: string[]; totalCount: number }> {
  const results: string[] = [];
  let totalCount = 0;

  async function walk(dir: string, relPrefix: string, depth: number): Promise<void> {
    let dirents: fs.Dirent[];
    try {
      dirents = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }

    const filtered = dirents.filter((d) => !SKIPPED_TOP_DIRS.has(d.name));
    filtered.sort((a, b) => {
      if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
      return a.name.localeCompare(b.name);
    });

    for (const d of filtered) {
      totalCount++;
      const display = `${relPrefix}${d.name}${d.isDirectory() ? "/" : ""}`;
      if (results.length < MAX_TOP_ENTRIES) {
        results.push(display);
      }
      if (d.isDirectory() && depth < maxDepth && results.length < MAX_TOP_ENTRIES) {
        await walk(path.join(dir, d.name), `${relPrefix}${d.name}/`, depth + 1);
      }
    }
  }

  await walk(rootDir, "", 1);
  return { entries: results, totalCount };
}

async function detectManifests(rootDir: string): Promise<ManifestInfo[]> {
  const manifests: ManifestInfo[] = [];

  const pkgPath = path.join(rootDir, "package.json");
  try {
    const raw = await fs.promises.readFile(pkgPath, "utf8");
    const parsed = JSON.parse(raw) as { name?: unknown; scripts?: Record<string, unknown> };
    const scripts =
      parsed.scripts && typeof parsed.scripts === "object"
        ? Object.keys(parsed.scripts).slice(0, 20)
        : undefined;
    manifests.push({
      type: "package.json",
      name: typeof parsed.name === "string" ? parsed.name : undefined,
      scripts,
    });
  } catch {
    // not present or invalid JSON
  }

  const others = ["pyproject.toml", "Cargo.toml", "go.mod", "pnpm-workspace.yaml"];
  await Promise.all(
    others.map(async (file) => {
      try {
        const st = await fs.promises.stat(path.join(rootDir, file));
        if (st.isFile()) {
          manifests.push({ type: file });
        }
      } catch {
        // not present
      }
    }),
  );

  return manifests;
}

async function detectOversizedRules(
  rootDir: string,
  limitBytes: number,
): Promise<OversizedRuleInfo[]> {
  const candidates: string[] = [
    "AGENTS.md",
    "GEMINI.md",
    "CLAUDE.md",
    ".cursorrules",
  ];

  // Check .gemini/rules/*.md
  const geminiRulesDir = path.join(rootDir, ".gemini", "rules");
  try {
    const dirents = await fs.promises.readdir(geminiRulesDir, { withFileTypes: true });
    for (const d of dirents) {
      if (d.isFile() && d.name.toLowerCase().endsWith(".md")) {
        candidates.push(toPosixPath(path.join(".gemini", "rules", d.name)));
      }
    }
  } catch {
    // no .gemini/rules directory
  }

  const oversized: OversizedRuleInfo[] = [];
  await Promise.all(
    candidates.map(async (rel) => {
      try {
        const st = await fs.promises.stat(path.join(rootDir, rel));
        if (st.isFile() && st.size > limitBytes) {
          oversized.push({ path: rel, sizeBytes: st.size });
        }
      } catch {
        // file does not exist
      }
    }),
  );

  oversized.sort((a, b) => a.path.localeCompare(b.path));
  return oversized;
}

export async function runWorkspaceSnapshot(
  input: WorkspaceSnapshotInput,
): Promise<CodeopsToolResult> {
  const rootDir = input.cwd ? path.resolve(expandHome(input.cwd)) : process.cwd();
  try {
    const st = fs.statSync(rootDir);
    if (!st.isDirectory()) {
      return { text: `Error: cwd is not a directory: ${rootDir}`, isError: true };
    }
  } catch {
    return { text: `Error: cwd does not exist: ${rootDir}`, isError: true };
  }

  const maxDepth = clamp(input.maxDepth, 1, 1, 3);
  const ruleLimit = clamp(input.ruleSizeLimitBytes, DEFAULT_RULE_SIZE_LIMIT, 1024, 1_000_000);

  const [entryInfo, gitInfo, manifests, oversizedRules] = await Promise.all([
    listEntries(rootDir, maxDepth),
    readGitInfo(rootDir),
    detectManifests(rootDir),
    detectOversizedRules(rootDir, ruleLimit),
  ]);

  const lines: string[] = [];
  lines.push(`Workspace: ${toPosixPath(rootDir)}`);

  if (gitInfo) {
    const shaPart = gitInfo.headSha ? ` @ ${gitInfo.headSha}` : "";
    lines.push(
      `Git: ${gitInfo.branch}${shaPart} (dirty: ${gitInfo.dirtyCount}, untracked: ${gitInfo.untrackedCount})`,
    );
  }

  if (manifests.length > 0) {
    const parts = manifests.map((m) => {
      if (m.type === "package.json") {
        const namePart = m.name ? ` (${m.name})` : "";
        const scriptPart =
          m.scripts && m.scripts.length > 0 ? ` scripts=[${m.scripts.join(", ")}]` : "";
        return `package.json${namePart}${scriptPart}`;
      }
      return m.type;
    });
    lines.push(`Manifests: ${parts.join("; ")}`);
  }

  const overflow = entryInfo.totalCount - entryInfo.entries.length;
  const entryList =
    entryInfo.entries.join(", ") + (overflow > 0 ? `, (+${overflow} more)` : "");
  lines.push(`Entries: ${entryList || "(empty)"}`);

  if (oversizedRules.length > 0) {
    const ruleList = oversizedRules
      .map((r) => `${r.path} (${r.sizeBytes}B)`)
      .join(", ");
    lines.push(`WARN oversized rule file(s) (>${ruleLimit}B): ${ruleList}`);
  }

  const rawText = lines.join("\n");
  const text = sliceUtf8Safe(rawText, MAX_SNAPSHOT_BYTES);

  return {
    text,
    isError: false,
    structuredContent: {
      cwd: rootDir,
      git: gitInfo,
      manifests,
      entries: entryInfo.entries,
      totalEntryCount: entryInfo.totalCount,
      oversizedRules,
      totalBytes: Buffer.byteLength(text, "utf8"),
    },
  };
}
