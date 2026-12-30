import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import {
  computeWaterFillBudgets,
  sliceUtf8Safe,
} from "../../execution/payload-budget.ts";
import {
  type SpillOptions,
  writePrivateSpillArtifact,
} from "../../execution/spill-manager.ts";
import {
  assertPathWithinBoundary,
  expandHome,
  readTextFileSafe,
  toPosixPath,
  walkWorkspaceFiles,
  type WalkedFileEntry,
} from "./ignore-and-fs.ts";
import { extractOutline, type OutlineSymbol } from "./outliners.ts";

const execFileAsync = promisify(execFile);

export interface BatchSearchQuery {
  type: "text" | "regex" | "glob" | "fuzzy" | "git" | "symbol" | "related";
  pattern: string;
  path?: string;
  cwd?: string;
  glob?: string;
  fileType?: string;
  multiline?: boolean;
  outputMode?: "content" | "files_with_matches" | "count";
  sortBy?: "path" | "mtime";
  caseSensitive?: boolean;
  contextLines?: number;
  maxResults?: number;
  enclosing?: boolean;
}

export interface BatchSearchInput {
  cwd?: string;
  queries: BatchSearchQuery[];
  maxChars?: number;
}

export interface BatchSearchOptions {
  spillOptions?: SpillOptions;
  spillDir?: string;
  executionId?: string;
  signal?: AbortSignal;
}

export interface CodeopsToolResult {
  text: string;
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
}

export const READ_ONLY_GIT_SUBCOMMANDS: Set<string> = new Set([
  "status",
  "log",
  "diff",
  "show",
  "branch",
  "tag",
  "rev-parse",
  "ls-files",
  "blame",
  "shortlog",
  "describe",
  "ls-tree",
  "cat-file",
  "rev-list",
  "name-rev",
  "merge-base",
  "diff-tree",
  "diff-index",
  "diff-files",
  "grep",
  "config",
]);

const SHELL_METACHAR_RE = /[;|&$`><\r\n\0]/;

const GLOBAL_FORBIDDEN_GIT_FLAGS = new Set([
  "-c",
  "--config",
  "--config-env",
  "--exec-path",
  "--git-dir",
  "--work-tree",
  "--upload-pack",
  "--ext-diff",
  "--textconv",
  "--output",
  "-o",
  "-O",
  "--open-files-in-pager",
  "--no-index",
]);

const BRANCH_READ_ONLY_VALUE_FLAGS = new Set([
  "--contains",
  "--no-contains",
  "--merged",
  "--no-merged",
  "--points-at",
  "--sort",
  "--format",
  "--color",
  "--abbrev",
  "--column",
]);

const BRANCH_READ_ONLY_FLAGS = new Set([
  "-a",
  "--all",
  "-r",
  "--remotes",
  "-v",
  "-vv",
  "--verbose",
  "-l",
  "--list",
  "--show-current",
  "--no-color",
  "--no-column",
  "--no-abbrev",
  "-i",
  "--ignore-case",
]);

const TAG_READ_ONLY_VALUE_FLAGS = new Set([
  "--contains",
  "--no-contains",
  "--merged",
  "--no-merged",
  "--points-at",
  "--sort",
  "--format",
  "--color",
  "--column",
  "-n",
]);

const TAG_READ_ONLY_FLAGS = new Set([
  "-l",
  "--list",
  "-v",
  "--verify",
  "--no-color",
  "--no-column",
  "-i",
  "--ignore-case",
]);

const CONFIG_REQUIRED_READ_FLAGS = new Set([
  "--get",
  "--get-all",
  "--get-regexp",
  "--get-urlmatch",
  "--list",
  "-l",
]);

const CONFIG_FORBIDDEN_FLAGS = new Set([
  "--add",
  "--unset",
  "--unset-all",
  "--replace-all",
  "--rename-section",
  "--remove-section",
  "-e",
  "--edit",
  "-f",
  "--file",
  "--blob",
]);

function tokenizeGitArgs(input: string): { ok: true; tokens: string[] } | { ok: false; error: string } {
  const tokens: string[] = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;
  let hasToken = false;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (inSingle) {
      if (ch === "'") {
        inSingle = false;
      } else {
        current += ch;
      }
      continue;
    }
    if (inDouble) {
      if (ch === '"') {
        inDouble = false;
      } else if (ch === "\\" && i + 1 < input.length && (input[i + 1] === '"' || input[i + 1] === "\\")) {
        current += input[i + 1];
        i++;
      } else {
        current += ch;
      }
      continue;
    }

    if (ch === "'") {
      inSingle = true;
      hasToken = true;
    } else if (ch === '"') {
      inDouble = true;
      hasToken = true;
    } else if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(current);
        current = "";
        hasToken = false;
      }
    } else {
      current += ch;
      hasToken = true;
    }
  }

  if (inSingle || inDouble) {
    return { ok: false, error: "Rejected git command: unclosed quote" };
  }
  if (hasToken) {
    tokens.push(current);
  }
  return { ok: true, tokens };
}

export function validateReadOnlyGitCommand(
  pattern: string,
): { ok: true; args: string[] } | { ok: false; error: string } {
  const trimmed = pattern.trim();
  if (!trimmed) {
    return { ok: false, error: "Rejected git command: empty pattern" };
  }
  if (SHELL_METACHAR_RE.test(trimmed)) {
    return { ok: false, error: "Rejected git command: disallowed shell metacharacter" };
  }

  const parsed = tokenizeGitArgs(trimmed);
  if (!parsed.ok) {
    return parsed;
  }

  const tokens = [...parsed.tokens];
  if (tokens.length === 0) {
    return { ok: false, error: "Rejected git command: empty arguments" };
  }

  if (tokens[0] === "git") {
    tokens.shift();
  }
  if (tokens.length === 0) {
    return { ok: false, error: "Rejected git command: missing subcommand" };
  }

  const subcommand = tokens[0];
  if (subcommand.startsWith("-")) {
    return {
      ok: false,
      error: `Rejected git command: leading git option '${subcommand}' is not allowed`,
    };
  }
  if (!READ_ONLY_GIT_SUBCOMMANDS.has(subcommand)) {
    return {
      ok: false,
      error: `Rejected git command: subcommand '${subcommand}' is not in the read-only allowlist`,
    };
  }

  const rest = tokens.slice(1);
  for (const arg of rest) {
    const flagName = arg.includes("=") ? arg.slice(0, arg.indexOf("=")) : arg;
    if (GLOBAL_FORBIDDEN_GIT_FLAGS.has(flagName)) {
      return {
        ok: false,
        error: `Rejected git command: forbidden option '${flagName}'`,
      };
    }
  }

  if (subcommand === "branch") {
    let sawListMode = false;
    let expectFlagValue = false;
    for (const arg of rest) {
      if (expectFlagValue) {
        expectFlagValue = false;
        continue;
      }
      if (arg.startsWith("-")) {
        const eqIdx = arg.indexOf("=");
        const flagName = eqIdx >= 0 ? arg.slice(0, eqIdx) : arg;
        if (BRANCH_READ_ONLY_FLAGS.has(flagName)) {
          if (flagName === "--list" || flagName === "-l") sawListMode = true;
          continue;
        }
        if (BRANCH_READ_ONLY_VALUE_FLAGS.has(flagName)) {
          if (eqIdx < 0) expectFlagValue = true;
          continue;
        }
        return {
          ok: false,
          error: `Rejected git branch option '${arg}': only read-only listing options are allowed`,
        };
      } else if (!sawListMode) {
        return {
          ok: false,
          error: `Rejected git branch positional argument '${arg}' without --list (prevents branch creation)`,
        };
      }
    }
  } else if (subcommand === "tag") {
    let sawListOrVerify = false;
    let expectFlagValue = false;
    for (const arg of rest) {
      if (expectFlagValue) {
        expectFlagValue = false;
        continue;
      }
      if (arg.startsWith("-")) {
        const eqIdx = arg.indexOf("=");
        const flagName = eqIdx >= 0 ? arg.slice(0, eqIdx) : arg;
        if (TAG_READ_ONLY_FLAGS.has(flagName)) {
          if (flagName === "-l" || flagName === "--list" || flagName === "-v" || flagName === "--verify") {
            sawListOrVerify = true;
          }
          continue;
        }
        if (TAG_READ_ONLY_VALUE_FLAGS.has(flagName)) {
          if (eqIdx < 0) expectFlagValue = true;
          continue;
        }
        return {
          ok: false,
          error: `Rejected git tag option '${arg}': only read-only listing/verify options are allowed`,
        };
      } else if (!sawListOrVerify) {
        return {
          ok: false,
          error: `Rejected git tag positional argument '${arg}' without --list/--verify (prevents tag creation)`,
        };
      }
    }
  } else if (subcommand === "config") {
    let hasReadFlag = false;
    for (const arg of rest) {
      const flagName = arg.includes("=") ? arg.slice(0, arg.indexOf("=")) : arg;
      if (CONFIG_FORBIDDEN_FLAGS.has(flagName)) {
        return {
          ok: false,
          error: `Rejected git config option '${flagName}'`,
        };
      }
      if (CONFIG_REQUIRED_READ_FLAGS.has(flagName)) {
        hasReadFlag = true;
      }
    }
    if (!hasReadFlag) {
      return {
        ok: false,
        error: "Rejected git config: must explicitly specify a read-only flag (--get, --get-all, --get-regexp, or --list)",
      };
    }
  }

  return { ok: true, args: tokens };
}

let cachedRgAvailable: boolean | null = null;

async function isRgAvailable(): Promise<boolean> {
  if (cachedRgAvailable !== null) return cachedRgAvailable;
  try {
    await execFileAsync("rg", ["--version"], {
      timeout: 2_000,
      shell: false,
      windowsHide: true,
    });
    cachedRgAvailable = true;
  } catch {
    cachedRgAvailable = false;
  }
  return cachedRgAvailable;
}

const RG_NOISE_EXCLUSIONS = [
  "!package-lock.json",
  "!yarn.lock",
  "!pnpm-lock.yaml",
  "!bun.lockb",
  "!bun.lock",
  "!Cargo.lock",
  "!poetry.lock",
  "!composer.lock",
  "!Gemfile.lock",
  "!*.min.js",
  "!*.min.css",
  "!*.min.mjs",
  "!*.min.cjs",
  "!*.map",
];

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function clamp(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(Math.max(Math.floor(value), min), max);
}

function findEnclosingSymbol(symbols: readonly OutlineSymbol[], lineNum: number): OutlineSymbol | undefined {
  let best: OutlineSymbol | undefined;
  let bestSpan = Number.POSITIVE_INFINITY;
  for (const sym of symbols) {
    if (sym.startLine <= lineNum && lineNum <= sym.endLine) {
      const span = sym.endLine - sym.startLine;
      if (span < bestSpan || (span === bestSpan && sym.parent && !best?.parent)) {
        best = sym;
        bestSpan = span;
      }
    }
  }
  return best;
}

function formatEnclosingTag(sym: OutlineSymbol | undefined): string {
  if (!sym) return "";
  const qual = sym.parent ? `${sym.parent}.${sym.name}` : sym.name;
  return ` [${sym.kind} ${qual}]`;
}

function sortEntries(entries: WalkedFileEntry[], sortBy?: "path" | "mtime"): WalkedFileEntry[] {
  const copy = [...entries];
  if (sortBy === "mtime") {
    copy.sort((a, b) => b.mtimeMs - a.mtimeMs || a.relPath.localeCompare(b.relPath));
  } else {
    copy.sort((a, b) => a.relPath.localeCompare(b.relPath));
  }
  return copy;
}

async function resolveQueryTarget(
  q: BatchSearchQuery,
  baseCwd: string,
): Promise<{ searchDir: string; singleFile?: { absPath: string; relPath: string } }> {
  const effectiveCwd = q.cwd ? path.resolve(expandHome(q.cwd)) : baseCwd;
  let cwdStat: fs.Stats;
  try {
    cwdStat = fs.statSync(effectiveCwd);
  } catch {
    throw new Error(`Working directory does not exist: ${effectiveCwd}`);
  }
  if (!cwdStat.isDirectory()) {
    throw new Error(`Working directory is not a directory: ${effectiveCwd}`);
  }

  if (!q.path) {
    return { searchDir: effectiveCwd };
  }

  const resolvedTarget = assertPathWithinBoundary(q.path, effectiveCwd);
  const st = fs.statSync(resolvedTarget);
  if (st.isFile()) {
    return {
      searchDir: effectiveCwd,
      singleFile: {
        absPath: resolvedTarget,
        relPath: toPosixPath(path.relative(effectiveCwd, resolvedTarget)),
      },
    };
  }
  return { searchDir: resolvedTarget };
}

async function runTextOrRegexViaRg(
  q: BatchSearchQuery,
  searchDir: string,
  maxResults: number,
  contextLines: number,
  outputMode: "content" | "files_with_matches" | "count",
  signal?: AbortSignal,
): Promise<string | null> {
  const args: string[] = ["--color=never", "--no-messages", "--no-heading"];
  if (q.type === "text") {
    args.push("--fixed-strings");
  }
  if (q.caseSensitive === false) {
    args.push("--ignore-case");
  }

  if (outputMode === "files_with_matches") {
    args.push("--files-with-matches");
  } else if (outputMode === "count") {
    args.push("--count");
  } else {
    args.push("--with-filename", "--line-number");
    if (contextLines > 0) {
      args.push("-C", String(contextLines));
    }
  }

  for (const excl of RG_NOISE_EXCLUSIONS) {
    args.push("--glob", excl);
  }
  if (q.glob) {
    args.push("--glob", q.glob);
  }

  args.push("--", q.pattern, ".");

  try {
    const { stdout } = await execFileAsync("rg", args, {
      cwd: searchDir,
      shell: false,
      timeout: 15_000,
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
      signal,
    });
    return formatRgStdout(stdout, outputMode, maxResults);
  } catch (err) {
    const e = err as { code?: number | string; stdout?: string; stderr?: string };
    // rg exit code 1 means 0 matches
    if (e.code === 1) {
      return "(no matches)";
    }
    return null;
  }
}

function formatRgStdout(
  stdout: string,
  outputMode: "content" | "files_with_matches" | "count",
  maxResults: number,
): string {
  const rawLines = stdout
    .split(/\r?\n/)
    .map((l) => l.replace(/^\.[\\/]/, ""))
    .filter((l) => l.length > 0);

  if (rawLines.length === 0) return "(no matches)";

  if (outputMode === "files_with_matches") {
    const normalized = rawLines.map((l) => toPosixPath(l));
    const capped = normalized.slice(0, maxResults);
    const suffix = normalized.length > maxResults ? `\n... (${normalized.length - maxResults} more files)` : "";
    return capped.join("\n") + suffix;
  }

  if (outputMode === "count") {
    const formatted: string[] = [];
    let total = 0;
    for (const line of rawLines) {
      const lastColon = line.lastIndexOf(":");
      if (lastColon <= 0) continue;
      const rel = toPosixPath(line.slice(0, lastColon));
      const count = Number.parseInt(line.slice(lastColon + 1), 10);
      if (Number.isFinite(count)) {
        total += count;
        if (formatted.length < maxResults) {
          formatted.push(`${rel}: ${count}`);
        }
      }
    }
    formatted.push(`Total matches: ${total} across ${rawLines.length} file(s)`);
    return formatted.join("\n");
  }

  const out: string[] = [];
  for (const line of rawLines) {
    if (out.length >= maxResults) {
      out.push(`... (truncated at maxResults=${maxResults})`);
      break;
    }
    const match = line.match(/^([^:]+):(\d+):(.*)$/);
    if (match) {
      out.push(`${toPosixPath(match[1])}:${match[2]}: ${match[3]}`);
    } else {
      out.push(line);
    }
  }
  return out.join("\n");
}

function buildLineStarts(text: string): number[] {
  const starts: number[] = [0];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\n") starts.push(i + 1);
  }
  return starts;
}

function offsetToLineNumber(lineStarts: readonly number[], offset: number): number {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lineStarts[mid] <= offset) {
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return Math.max(1, lo);
}

async function runTextOrRegexQuery(
  q: BatchSearchQuery,
  baseCwd: string,
  signal?: AbortSignal,
): Promise<string> {
  const { searchDir, singleFile } = await resolveQueryTarget(q, baseCwd);
  const maxResults = clamp(q.maxResults, 40, 1, 200);
  const contextLines = clamp(q.contextLines, 0, 0, 20);
  const outputMode = q.outputMode ?? "content";
  const caseSensitive = q.caseSensitive ?? true;

  // Validate regex early so invalid patterns always fail cleanly
  const regexSource = q.type === "text" ? escapeRegExp(q.pattern) : q.pattern;
  const baseFlags = (caseSensitive ? "" : "i") + (q.multiline ? "ms" : "");
  let matcher: RegExp;
  try {
    matcher = new RegExp(regexSource, baseFlags);
  } catch (err) {
    throw new Error(`Invalid regex pattern '${q.pattern}': ${(err as Error).message}`);
  }

  // Try rg fast-path when applicable
  if (
    !singleFile &&
    !q.enclosing &&
    !q.sortBy &&
    !q.multiline &&
    !q.fileType &&
    (await isRgAvailable())
  ) {
    const rgOut = await runTextOrRegexViaRg(
      q,
      searchDir,
      maxResults,
      contextLines,
      outputMode,
      signal,
    );
    if (rgOut !== null) {
      return rgOut;
    }
  }

  let files: WalkedFileEntry[];
  if (singleFile) {
    const st = fs.statSync(singleFile.absPath);
    files = [{ absPath: singleFile.absPath, relPath: singleFile.relPath, mtimeMs: st.mtimeMs, size: st.size }];
  } else {
    files = await walkWorkspaceFiles(searchDir, {
      includeGlobs: q.glob ? [q.glob] : undefined,
      fileType: q.fileType,
      skipNoiseFiles: true,
      respectGitignore: true,
    });
    files = sortEntries(files, q.sortBy);
  }

  const matchedFiles: string[] = [];
  const countRows: Array<{ relPath: string; count: number }> = [];
  const contentLines: string[] = [];
  let totalMatches = 0;

  for (const file of files) {
    if (signal?.aborted) break;
    const read = readTextFileSafe(file.absPath);
    if (!read.ok) continue;

    if (q.multiline) {
      const globalRe = new RegExp(regexSource, `${baseFlags}g`);
      const matchLines = new Set<number>();
      let m: RegExpExecArray | null;
      let fileCount = 0;
      const lineStarts = buildLineStarts(read.text);
      while ((m = globalRe.exec(read.text)) !== null) {
        fileCount++;
        matchLines.add(offsetToLineNumber(lineStarts, m.index));
        if (m[0].length === 0) globalRe.lastIndex++;
      }
      if (fileCount === 0) continue;

      totalMatches += fileCount;
      matchedFiles.push(file.relPath);
      countRows.push({ relPath: file.relPath, count: fileCount });

      if (outputMode === "content" && contentLines.length < maxResults) {
        const symbols = q.enclosing ? extractOutline(file.relPath, read.text, "outline").symbols : [];
        for (const lineNum of matchLines) {
          if (contentLines.length >= maxResults) break;
          const enc = q.enclosing ? formatEnclosingTag(findEnclosingSymbol(symbols, lineNum)) : "";
          contentLines.push(`${file.relPath}:${lineNum}:${enc} ${read.lines[lineNum - 1] ?? ""}`);
        }
      }
      continue;
    }

    const matchingLineIndices: number[] = [];
    for (let i = 0; i < read.lines.length; i++) {
      if (matcher.test(read.lines[i])) {
        matchingLineIndices.push(i);
      }
    }
    if (matchingLineIndices.length === 0) continue;

    totalMatches += matchingLineIndices.length;
    matchedFiles.push(file.relPath);
    countRows.push({ relPath: file.relPath, count: matchingLineIndices.length });

    if (outputMode === "content" && contentLines.length < maxResults) {
      const symbols = q.enclosing ? extractOutline(file.relPath, read.text, "outline").symbols : [];
      for (const idx of matchingLineIndices) {
        if (contentLines.length >= maxResults) break;
        const lineNum = idx + 1;
        if (contextLines > 0) {
          const ctxStart = Math.max(0, idx - contextLines);
          for (let c = ctxStart; c < idx; c++) {
            contentLines.push(`${file.relPath}-${c + 1}- ${read.lines[c]}`);
          }
        }
        const enc = q.enclosing ? formatEnclosingTag(findEnclosingSymbol(symbols, lineNum)) : "";
        contentLines.push(`${file.relPath}:${lineNum}:${enc} ${read.lines[idx]}`);
        if (contextLines > 0) {
          const ctxEnd = Math.min(read.lines.length - 1, idx + contextLines);
          for (let c = idx + 1; c <= ctxEnd; c++) {
            contentLines.push(`${file.relPath}-${c + 1}- ${read.lines[c]}`);
          }
        }
      }
    }
  }

  if (matchedFiles.length === 0) {
    return "(no matches)";
  }

  if (outputMode === "files_with_matches") {
    const shown = matchedFiles.slice(0, maxResults);
    const suffix = matchedFiles.length > maxResults ? `\n... (${matchedFiles.length - maxResults} more files)` : "";
    return shown.join("\n") + suffix;
  }

  if (outputMode === "count") {
    const shown = countRows.slice(0, maxResults).map((r) => `${r.relPath}: ${r.count}`);
    shown.push(`Total matches: ${totalMatches} across ${countRows.length} file(s)`);
    return shown.join("\n");
  }

  if (totalMatches > maxResults) {
    contentLines.push(`... (${totalMatches - maxResults} more matches)`);
  }
  return contentLines.join("\n");
}

async function runSymbolQuery(q: BatchSearchQuery, baseCwd: string): Promise<string> {
  const { searchDir } = await resolveQueryTarget(q, baseCwd);
  const maxResults = clamp(q.maxResults, 40, 1, 200);
  const caseSensitive = q.caseSensitive ?? true;
  const target = caseSensitive ? q.pattern : q.pattern.toLowerCase();

  let files = await walkWorkspaceFiles(searchDir, {
    includeGlobs: q.glob ? [q.glob] : undefined,
    fileType: q.fileType,
    skipNoiseFiles: true,
    respectGitignore: true,
  });
  files = sortEntries(files, q.sortBy);

  const exactDefs: string[] = [];
  const partialDefs: string[] = [];
  const defLineKeys = new Set<string>();
  const references: string[] = [];
  const identRe = new RegExp(`\\b${escapeRegExp(q.pattern)}\\b`, caseSensitive ? "" : "i");

  for (const file of files) {
    const read = readTextFileSafe(file.absPath);
    if (!read.ok) continue;

    const hay = caseSensitive ? read.text : read.text.toLowerCase();
    if (!hay.includes(target)) continue;

    const outline = extractOutline(file.relPath, read.text, "outline");
    for (const sym of outline.symbols) {
      const qual = sym.parent ? `${sym.parent}.${sym.name}` : sym.name;
      const cmpName = caseSensitive ? sym.name : sym.name.toLowerCase();
      const cmpQual = caseSensitive ? qual : qual.toLowerCase();

      if (cmpName === target || cmpQual === target) {
        exactDefs.push(`${file.relPath}:L${sym.startLine}-L${sym.endLine} [${sym.kind}] ${qual} :: ${sym.signature}`);
        defLineKeys.add(`${file.relPath}:${sym.startLine}`);
      } else if (cmpName.includes(target) || cmpQual.includes(target)) {
        partialDefs.push(`${file.relPath}:L${sym.startLine}-L${sym.endLine} [${sym.kind}] ${qual} :: ${sym.signature}`);
        defLineKeys.add(`${file.relPath}:${sym.startLine}`);
      }
    }

    for (let i = 0; i < read.lines.length; i++) {
      const lineNum = i + 1;
      if (defLineKeys.has(`${file.relPath}:${lineNum}`)) continue;
      if (identRe.test(read.lines[i])) {
        references.push(`${file.relPath}:${lineNum}: ${read.lines[i].trim()}`);
      }
    }
  }

  const allDefs = [...exactDefs, ...partialDefs];
  if (allDefs.length === 0 && references.length === 0) {
    return "(no symbol definitions or references found)";
  }

  const shownDefs = allDefs.slice(0, maxResults);
  const remaining = Math.max(0, maxResults - shownDefs.length);
  const shownRefs = references.slice(0, remaining);

  const parts: string[] = [];
  if (shownDefs.length > 0) {
    parts.push(`### Definitions (${allDefs.length})\n${shownDefs.join("\n")}`);
  }
  if (shownRefs.length > 0) {
    parts.push(`### References (${references.length})\n${shownRefs.join("\n")}`);
  }
  return parts.join("\n\n");
}

const TEST_FILE_RE = /(?:^|\/)(?:test_[^/]+|[^/]+\.(?:test|spec)\.[^/.]+|[^/]+_test\.[^/.]+)$/i;

function stripExtension(p: string): string {
  const ext = path.posix.extname(p);
  return ext ? p.slice(0, -ext.length) : p;
}

async function runRelatedQuery(q: BatchSearchQuery, baseCwd: string): Promise<string> {
  const { searchDir } = await resolveQueryTarget(q, baseCwd);
  const maxResults = clamp(q.maxResults, 40, 1, 200);
  const rawPattern = toPosixPath(q.pattern.trim()).replace(/^\.\//, "");
  const baseName = path.posix.basename(rawPattern);
  const stem = stripExtension(baseName);
  const stemLower = stem.toLowerCase();
  const pathWithoutExt = stripExtension(rawPattern);

  const files = await walkWorkspaceFiles(searchDir, {
    skipNoiseFiles: true,
    respectGitignore: true,
  });

  const testFiles: string[] = [];
  const importers: string[] = [];
  const importedByTarget: string[] = [];

  const targetEntry = files.find(
    (f) => f.relPath === rawPattern || f.relPath.endsWith(`/${rawPattern}`),
  );

  // Parse imports inside target file if it exists
  if (targetEntry) {
    const read = readTextFileSafe(targetEntry.absPath);
    if (read.ok) {
      const targetDir = path.posix.dirname(targetEntry.relPath);
      const specifiers = new Set<string>();
      const importPatterns = [
        /(?:import|export)\s+(?:[^'"]*?\s+from\s+)?["']([^"']+)["']/g,
        /require\(\s*["']([^"']+)["']\s*\)/g,
        /^\s*(?:from\s+([\w.]+)\s+import|import\s+([\w.]+))/gm,
      ];
      for (const re of importPatterns) {
        let m: RegExpExecArray | null;
        while ((m = re.exec(read.text)) !== null) {
          const spec = m[1] || m[2];
          if (spec) specifiers.add(spec);
        }
      }
      for (const spec of specifiers) {
        if (spec.startsWith(".")) {
          const joined = path.posix.normalize(path.posix.join(targetDir, spec));
          const joinedNoExt = stripExtension(joined);
          const resolved = files.find(
            (f) =>
              f.relPath === joined ||
              stripExtension(f.relPath) === joinedNoExt ||
              stripExtension(f.relPath) === `${joinedNoExt}/index`,
          );
          if (resolved && resolved.relPath !== targetEntry.relPath) {
            importedByTarget.push(resolved.relPath);
          }
        }
      }
    }
  }

  const identRe = new RegExp(`\\b${escapeRegExp(stem)}\\b`);

  for (const file of files) {
    if (targetEntry && file.relPath === targetEntry.relPath) continue;
    const isTest = TEST_FILE_RE.test(file.relPath);
    const fileLower = file.relPath.toLowerCase();

    if (isTest && stemLower.length >= 2 && fileLower.includes(stemLower)) {
      testFiles.push(file.relPath);
      continue;
    }

    const read = readTextFileSafe(file.absPath);
    if (!read.ok) continue;

    const mentionsPath =
      read.text.includes(rawPattern) ||
      (pathWithoutExt.length >= 3 && read.text.includes(pathWithoutExt)) ||
      (stem.length >= 2 && identRe.test(read.text));

    if (!mentionsPath) continue;

    if (isTest) {
      testFiles.push(file.relPath);
    } else {
      importers.push(file.relPath);
    }
  }

  const parts: string[] = [];
  if (testFiles.length > 0) {
    parts.push(`### Tests (${testFiles.length})\n${testFiles.slice(0, maxResults).join("\n")}`);
  }
  if (importers.length > 0) {
    parts.push(`### Importers / References (${importers.length})\n${importers.slice(0, maxResults).join("\n")}`);
  }
  if (importedByTarget.length > 0) {
    parts.push(`### Imported By Target (${importedByTarget.length})\n${importedByTarget.slice(0, maxResults).join("\n")}`);
  }

  return parts.length > 0 ? parts.join("\n\n") : "(no related files found)";
}

async function runGlobQuery(q: BatchSearchQuery, baseCwd: string): Promise<string> {
  const { searchDir } = await resolveQueryTarget(q, baseCwd);
  const maxResults = clamp(q.maxResults, 40, 1, 200);

  let files = await walkWorkspaceFiles(searchDir, {
    includeGlobs: [q.pattern],
    fileType: q.fileType,
    skipNoiseFiles: true,
    respectGitignore: true,
  });
  files = sortEntries(files, q.sortBy);

  if (files.length === 0) return "(no matching files)";
  const shown = files.slice(0, maxResults).map((f) => f.relPath);
  if (files.length > maxResults) {
    shown.push(`... (${files.length - maxResults} more files)`);
  }
  return shown.join("\n");
}

function fuzzyScore(relPath: string, query: string): number {
  const q = query.toLowerCase();
  const p = relPath.toLowerCase();
  if (!q) return 0;
  if (p === q) return 10_000;

  let qi = 0;
  let score = 0;
  let consecutive = 0;
  const baseStart = p.lastIndexOf("/") + 1;

  for (let pi = 0; pi < p.length && qi < q.length; pi++) {
    if (p[pi] === q[qi]) {
      score += 10;
      if (consecutive > 0) {
        score += 15 * consecutive;
      }
      if (pi === baseStart) {
        score += 25;
      } else if (pi === 0 || p[pi - 1] === "/" || p[pi - 1] === "." || p[pi - 1] === "-" || p[pi - 1] === "_") {
        score += 18;
      } else if (relPath[pi] >= "A" && relPath[pi] <= "Z") {
        score += 12;
      }
      if (pi >= baseStart) {
        score += 5;
      }
      consecutive++;
      qi++;
    } else {
      consecutive = 0;
    }
  }

  if (qi < q.length) return -1;
  // Prefer shorter paths for equal match quality
  score -= Math.floor(relPath.length * 0.5);
  return score;
}

async function runFuzzyQuery(q: BatchSearchQuery, baseCwd: string): Promise<string> {
  const { searchDir } = await resolveQueryTarget(q, baseCwd);
  const maxResults = clamp(q.maxResults, 40, 1, 200);

  const files = await walkWorkspaceFiles(searchDir, {
    includeGlobs: q.glob ? [q.glob] : undefined,
    fileType: q.fileType,
    skipNoiseFiles: true,
    respectGitignore: true,
  });

  const scored: Array<{ relPath: string; score: number }> = [];
  for (const file of files) {
    const score = fuzzyScore(file.relPath, q.pattern);
    if (score >= 0) {
      scored.push({ relPath: file.relPath, score });
    }
  }

  scored.sort((a, b) => b.score - a.score || a.relPath.localeCompare(b.relPath));
  if (scored.length === 0) return "(no fuzzy matches)";

  const shown = scored.slice(0, maxResults).map((s) => s.relPath);
  if (scored.length > maxResults) {
    shown.push(`... (${scored.length - maxResults} more files)`);
  }
  return shown.join("\n");
}

async function runGitQuery(
  q: BatchSearchQuery,
  baseCwd: string,
  signal?: AbortSignal,
): Promise<{ body: string; isError: boolean }> {
  const validated = validateReadOnlyGitCommand(q.pattern);
  if (!validated.ok) {
    return { body: `Error: ${validated.error}`, isError: true };
  }

  const { searchDir } = await resolveQueryTarget(q, baseCwd);
  try {
    const { stdout, stderr } = await execFileAsync("git", validated.args, {
      cwd: searchDir,
      shell: false,
      timeout: 15_000,
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
      signal,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    });
    const text = stdout.trimEnd() || stderr.trimEnd() || "(no output)";
    return { body: text, isError: false };
  } catch (err) {
    const e = err as { stderr?: string; stdout?: string; message?: string };
    const msg = (e.stderr || e.stdout || e.message || String(err)).trim();
    return { body: `Error: git command failed: ${msg}`, isError: true };
  }
}

interface ExecutedQuerySection {
  key: string;
  text: string;
  isError: boolean;
}

async function executeSingleQuery(
  q: BatchSearchQuery,
  idx: number,
  baseCwd: string,
  signal?: AbortSignal,
): Promise<ExecutedQuerySection> {
  const header = `## Query ${idx + 1} [${q.type}] ${q.pattern}`;
  try {
    switch (q.type) {
      case "text":
      case "regex": {
        const body = await runTextOrRegexQuery(q, baseCwd, signal);
        return { key: `q${idx + 1}`, text: `${header}\n${body}`, isError: false };
      }
      case "symbol": {
        const body = await runSymbolQuery(q, baseCwd);
        return { key: `q${idx + 1}`, text: `${header}\n${body}`, isError: false };
      }
      case "related": {
        const body = await runRelatedQuery(q, baseCwd);
        return { key: `q${idx + 1}`, text: `${header}\n${body}`, isError: false };
      }
      case "glob": {
        const body = await runGlobQuery(q, baseCwd);
        return { key: `q${idx + 1}`, text: `${header}\n${body}`, isError: false };
      }
      case "fuzzy": {
        const body = await runFuzzyQuery(q, baseCwd);
        return { key: `q${idx + 1}`, text: `${header}\n${body}`, isError: false };
      }
      case "git": {
        const res = await runGitQuery(q, baseCwd, signal);
        return { key: `q${idx + 1}`, text: `${header}\n${res.body}`, isError: res.isError };
      }
      default:
        return {
          key: `q${idx + 1}`,
          text: `${header}\nError: unsupported query type '${String((q as { type?: unknown }).type)}'`,
          isError: true,
        };
    }
  } catch (err) {
    return {
      key: `q${idx + 1}`,
      text: `${header}\nError: ${(err as Error).message || String(err)}`,
      isError: true,
    };
  }
}

export async function runBatchSearch(
  input: BatchSearchInput,
  opts?: BatchSearchOptions,
): Promise<CodeopsToolResult> {
  if (!Array.isArray(input.queries) || input.queries.length === 0 || input.queries.length > 20) {
    return {
      text: "Error: 'queries' must be an array containing between 1 and 20 queries.",
      isError: true,
    };
  }

  const baseCwd = input.cwd ? path.resolve(expandHome(input.cwd)) : process.cwd();
  try {
    const st = fs.statSync(baseCwd);
    if (!st.isDirectory()) {
      return { text: `Error: cwd is not a directory: ${baseCwd}`, isError: true };
    }
  } catch {
    return { text: `Error: cwd does not exist: ${baseCwd}`, isError: true };
  }

  const maxBytes = clamp(input.maxChars, 8500, 500, 8800);
  const sections = await Promise.all(
    input.queries.map((q, idx) => executeSingleQuery(q, idx, baseCwd, opts?.signal)),
  );

  const allErrors = sections.every((s) => s.isError);
  const separator = "\n\n";
  const rawText = sections.map((s) => s.text).join(separator);
  const rawBytes = Buffer.byteLength(rawText, "utf8");

  if (rawBytes <= maxBytes) {
    return {
      text: rawText,
      isError: allErrors,
      structuredContent: {
        truncated: false,
        totalBytes: rawBytes,
        queryCount: sections.length,
        errorCount: sections.filter((s) => s.isError).length,
      },
    };
  }

  const spillOpts: SpillOptions | undefined =
    opts?.spillOptions ?? (opts?.spillDir ? { spillDir: opts.spillDir } : undefined);
  const spill = writePrivateSpillArtifact(
    opts?.executionId ?? "codeops-batch-search",
    { text: rawText, queryCount: sections.length },
    spillOpts,
  );
  const spillNotice = spill ? `\n\n[Full output saved: ${spill.spillPath}]` : "";

  const sepBytes = Buffer.byteLength(separator, "utf8") * Math.max(0, sections.length - 1);
  const noticeBytes = Buffer.byteLength(spillNotice, "utf8");
  const contentBudget = Math.max(64, maxBytes - sepBytes - noticeBytes);

  const sizes = sections.map((s) => Buffer.byteLength(s.text, "utf8"));
  const budgets = computeWaterFillBudgets(sizes, contentBudget);

  const fitted = sections.map((sec, i) => {
    if (sizes[i] <= budgets[i]) return sec.text;
    const suffix = ` --- TRUNCATED (${sizes[i]}B) ---`;
    const suffixBytes = Buffer.byteLength(suffix, "utf8");
    return budgets[i] > suffixBytes
      ? sliceUtf8Safe(sec.text, budgets[i] - suffixBytes) + suffix
      : sliceUtf8Safe(suffix, budgets[i]);
  });

  const finalText = fitted.join(separator) + spillNotice;

  return {
    text: finalText,
    isError: allErrors,
    structuredContent: {
      truncated: true,
      originalBytes: rawBytes,
      totalBytes: Buffer.byteLength(finalText, "utf8"),
      spillPath: spill?.spillPath,
      queryCount: sections.length,
      errorCount: sections.filter((s) => s.isError).length,
    },
  };
}
