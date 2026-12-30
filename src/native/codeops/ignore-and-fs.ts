import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const DEFAULT_IGNORED_DIRS: Set<string> = new Set([
  ".git",
  ".hg",
  ".svn",
  "node_modules",
  ".next",
  ".nuxt",
  ".svelte-kit",
  ".astro",
  "dist",
  "build",
  "out",
  "target",
  "__pycache__",
  ".venv",
  "venv",
  ".cache",
  ".turbo",
  ".parcel-cache",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  ".tox",
  ".gradle",
  ".terraform",
  ".yarn",
  ".pnpm-store",
  "coverage",
  ".superpowers",
]);

const SKIPPED_LOCKFILES: Set<string> = new Set([
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lockb",
  "cargo.lock",
  "poetry.lock",
  "uv.lock",
  "composer.lock",
]);

export function toPosixPath(p: string): string {
  return p.replace(/\\/g, "/");
}

export function expandHome(p: string): string {
  if (p === "~") {
    return os.homedir();
  }
  if (p.startsWith("~/") || p.startsWith("~\\")) {
    return path.join(os.homedir(), p.slice(2));
  }
  return p;
}

export function isSkippedNoiseFile(relPath: string): boolean {
  const posix = toPosixPath(relPath);
  const base = path.posix.basename(posix).toLowerCase();
  if (SKIPPED_LOCKFILES.has(base)) {
    return true;
  }
  if (base.endsWith(".map")) {
    return true;
  }
  if (
    base.endsWith(".min.js") ||
    base.endsWith(".min.css") ||
    base.endsWith(".min.mjs") ||
    base.endsWith(".min.cjs")
  ) {
    return true;
  }
  return false;
}

function isPathInsideRoot(resolvedTarget: string, resolvedRoot: string): boolean {
  const rel = path.relative(resolvedRoot, resolvedTarget);
  if (rel === "") {
    return true;
  }
  if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    return false;
  }
  return true;
}

const MAX_SYMLINK_DEPTH = 32;

function resolveWithSymlinkGuard(
  candidatePath: string,
  depth = 0,
  visited: Set<string> = new Set(),
): { resolved: string; existed: boolean } {
  const normalizedCandidate = path.resolve(candidatePath);
  if (depth > MAX_SYMLINK_DEPTH || visited.has(normalizedCandidate)) {
    throw new Error(
      `Symlink loop or excessive symlink depth detected while resolving "${candidatePath}"`,
    );
  }
  visited.add(normalizedCandidate);

  // Fast path: path exists (and if it's a valid symlink, realpathSync resolves it).
  try {
    return { resolved: fs.realpathSync(normalizedCandidate), existed: true };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ELOOP") {
      throw new Error(`Symlink loop detected while resolving "${candidatePath}"`);
    }
    // Check if candidatePath itself is a broken symlink.
    let isBrokenSymlink = false;
    try {
      isBrokenSymlink = fs.lstatSync(normalizedCandidate).isSymbolicLink();
    } catch {
      // Truly does not exist; walk up to nearest existing ancestor.
    }
    if (isBrokenSymlink) {
      const linkTarget = fs.readlinkSync(normalizedCandidate);
      const absLinkTarget = path.resolve(path.dirname(normalizedCandidate), linkTarget);
      const inner = resolveWithSymlinkGuard(absLinkTarget, depth + 1, visited);
      return { resolved: inner.resolved, existed: false };
    }
  }

  const tailSegments: string[] = [];
  let current = normalizedCandidate;
  while (true) {
    const parent = path.dirname(current);
    tailSegments.unshift(path.basename(current));
    if (parent === current) {
      return { resolved: normalizedCandidate, existed: false };
    }
    current = parent;
    try {
      const realParent = fs.realpathSync(current);
      return { resolved: path.join(realParent, ...tailSegments), existed: false };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ELOOP") {
        throw new Error(`Symlink loop detected while resolving "${current}"`);
      }
      // Check if this intermediate ancestor is a broken symlink.
      let isIntermediateSymlink = false;
      try {
        isIntermediateSymlink = fs.lstatSync(current).isSymbolicLink();
      } catch {
        // Ancestor does not exist; continue walking upward.
      }
      if (isIntermediateSymlink) {
        const linkTarget = fs.readlinkSync(current);
        const absLinkTarget = path.resolve(path.dirname(current), linkTarget);
        const redirected = path.join(absLinkTarget, ...tailSegments);
        const inner = resolveWithSymlinkGuard(redirected, depth + 1, visited);
        return { resolved: inner.resolved, existed: inner.existed };
      }
    }
  }
}

export function assertPathWithinBoundary(
  targetPath: string,
  rootDir: string,
  opts?: { allowNonExistent?: boolean },
): string {
  const allowNonExistent = opts?.allowNonExistent ?? true;
  const absRoot = path.resolve(expandHome(rootDir));
  const realRoot = fs.existsSync(absRoot) ? fs.realpathSync(absRoot) : absRoot;

  const expandedTarget = expandHome(targetPath);
  const candidate = path.isAbsolute(expandedTarget)
    ? path.resolve(expandedTarget)
    : path.resolve(realRoot, expandedTarget);

  const { resolved, existed } = resolveWithSymlinkGuard(candidate);

  if (!existed && !allowNonExistent) {
    throw new Error(`Path "${targetPath}" does not exist within boundary "${realRoot}"`);
  }

  if (!isPathInsideRoot(resolved, realRoot)) {
    throw new Error(`Path "${targetPath}" resolves outside workspace boundary "${realRoot}"`);
  }

  return resolved;
}

function escapeRegExpChar(ch: string): string {
  return /[.+^$|()\\]/.test(ch) ? `\\${ch}` : ch;
}

function splitTopLevelBraces(inner: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (ch === "{") depth++;
    else if (ch === "}") depth--;
    else if (ch === "," && depth === 0) {
      parts.push(inner.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(inner.slice(start));
  return parts;
}

function globBodyToRegExpSource(pattern: string): string {
  let out = "";
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i];
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        const prevIsBoundary = i === 0 || pattern[i - 1] === "/";
        const nextChar = pattern[i + 2];
        if (prevIsBoundary && nextChar === "/") {
          out += "(?:.*/)?";
          i += 3;
          continue;
        }
        out += ".*";
        i += 2;
        continue;
      }
      out += "[^/]*";
      i += 1;
      continue;
    }
    if (ch === "?") {
      out += "[^/]";
      i += 1;
      continue;
    }
    if (ch === "[") {
      let j = i + 1;
      if (j < pattern.length && (pattern[j] === "!" || pattern[j] === "^")) {
        j++;
      }
      if (j < pattern.length && pattern[j] === "]") {
        j++;
      }
      while (j < pattern.length && pattern[j] !== "]") {
        j++;
      }
      if (j < pattern.length && pattern[j] === "]") {
        let cls = pattern.slice(i + 1, j);
        if (cls.startsWith("!")) {
          cls = "^" + cls.slice(1);
        }
        out += `[${cls}]`;
        i = j + 1;
        continue;
      }
      out += "\\[";
      i += 1;
      continue;
    }
    if (ch === "{") {
      let depth = 1;
      let j = i + 1;
      while (j < pattern.length && depth > 0) {
        if (pattern[j] === "{") depth++;
        else if (pattern[j] === "}") depth--;
        j++;
      }
      if (depth === 0) {
        const inner = pattern.slice(i + 1, j - 1);
        const alternatives = splitTopLevelBraces(inner).map((alt) => globBodyToRegExpSource(alt));
        out += `(?:${alternatives.join("|")})`;
        i = j;
        continue;
      }
      out += "\\{";
      i += 1;
      continue;
    }
    out += escapeRegExpChar(ch);
    i += 1;
  }
  return out;
}

export function globToRegExp(pattern: string, opts?: { caseInsensitive?: boolean }): RegExp {
  const normalized = toPosixPath(pattern).replace(/^\.\//, "");
  const source = globBodyToRegExpSource(normalized);
  return new RegExp(`^${source}$`, opts?.caseInsensitive ? "i" : "");
}

export interface GitignoreRule {
  pattern: string;
  negated: boolean;
  dirOnly: boolean;
  anchored: boolean;
  baseRelDir: string;
  regex: RegExp;
}

function normalizeBaseRelDir(baseRelDir: string): string {
  return toPosixPath(baseRelDir).replace(/^\/+|\/+$/g, "");
}

export function parseGitignoreRules(content: string, baseRelDir = ""): GitignoreRule[] {
  const normBase = normalizeBaseRelDir(baseRelDir);
  const rules: GitignoreRule[] = [];
  const lines = content.split(/\r?\n/);

  for (const rawLine of lines) {
    // Strip trailing unescaped spaces
    let line = rawLine.replace(/(?<!\\) +$/, "");
    if (!line || line.startsWith("#")) {
      continue;
    }

    let negated = false;
    if (line.startsWith("!")) {
      negated = true;
      line = line.slice(1);
    } else if (line.startsWith("\\#") || line.startsWith("\\!")) {
      line = line.slice(1);
    }

    if (!line) {
      continue;
    }

    let dirOnly = false;
    if (line.endsWith("/")) {
      dirOnly = true;
      line = line.replace(/\/+$/, "");
    }
    if (!line) {
      continue;
    }

    let anchored = false;
    if (line.startsWith("/")) {
      anchored = true;
      line = line.replace(/^\/+/, "");
    } else if (line.includes("/")) {
      anchored = true;
    }

    const bodySource = globBodyToRegExpSource(toPosixPath(line));
    const regex = anchored
      ? new RegExp(`^${bodySource}$`)
      : new RegExp(`(?:^|/)${bodySource}$`);

    rules.push({
      pattern: rawLine,
      negated,
      dirOnly,
      anchored,
      baseRelDir: normBase,
      regex,
    });
  }

  return rules;
}

function rebaseAncestorRule(rule: GitignoreRule, relPrefixFromAncestor: string): GitignoreRule | null {
  if (!relPrefixFromAncestor) {
    return rule;
  }
  if (!rule.anchored) {
    return { ...rule, baseRelDir: "" };
  }
  // For anchored rules in an ancestor directory above rootDir, only keep if they can match under relPrefixFromAncestor.
  const prefix = relPrefixFromAncestor.replace(/^\/+|\/+$/g, "");
  const rawClean = rule.pattern
    .replace(/^!/, "")
    .replace(/^\/+/, "")
    .replace(/\/+$/, "");
  if (rawClean.startsWith(`${prefix}/`)) {
    const subPattern = rawClean.slice(prefix.length + 1);
    if (!subPattern) return null;
    const bodySource = globBodyToRegExpSource(toPosixPath(subPattern));
    return {
      ...rule,
      baseRelDir: "",
      regex: new RegExp(`^${bodySource}$`),
    };
  }
  if (rawClean.includes("**")) {
    return { ...rule, baseRelDir: "" };
  }
  return null;
}

export function loadAncestorIgnoreRules(rootDir: string): GitignoreRule[] {
  const absRoot = path.resolve(expandHome(rootDir));
  const chain: string[] = [];
  let gitRoot: string | null = null;

  let cur = absRoot;
  while (true) {
    chain.push(cur);
    const gitMarker = path.join(cur, ".git");
    if (fs.existsSync(gitMarker)) {
      gitRoot = cur;
      break;
    }
    const parent = path.dirname(cur);
    if (parent === cur) {
      break;
    }
    cur = parent;
  }

  const dirsToCheck = gitRoot ? chain.reverse() : [absRoot];
  const rules: GitignoreRule[] = [];

  // Load .git/info/exclude first if gitRoot has a .git directory
  if (gitRoot) {
    const excludePath = path.join(gitRoot, ".git", "info", "exclude");
    try {
      if (fs.existsSync(excludePath) && fs.statSync(excludePath).isFile()) {
        const content = fs.readFileSync(excludePath, "utf8");
        const relPrefix = toPosixPath(path.relative(gitRoot, absRoot));
        for (const r of parseGitignoreRules(content, "")) {
          const rebased = rebaseAncestorRule(r, relPrefix);
          if (rebased) rules.push(rebased);
        }
      }
    } catch {
      // Ignore unreadable exclude files
    }
  }

  for (const dir of dirsToCheck) {
    const giPath = path.join(dir, ".gitignore");
    try {
      if (fs.existsSync(giPath) && fs.statSync(giPath).isFile()) {
        const content = fs.readFileSync(giPath, "utf8");
        const relPrefix = toPosixPath(path.relative(dir, absRoot));
        for (const r of parseGitignoreRules(content, "")) {
          const rebased = rebaseAncestorRule(r, relPrefix);
          if (rebased) rules.push(rebased);
        }
      }
    } catch {
      // Ignore unreadable .gitignore files
    }
  }

  return rules;
}

function getAncestorDirPaths(relPosixPath: string): string[] {
  const parts = relPosixPath.split("/");
  const ancestors: string[] = [];
  for (let i = 1; i < parts.length; i++) {
    ancestors.push(parts.slice(0, i).join("/"));
  }
  return ancestors;
}

export function isIgnoredByRules(
  relPosixPath: string,
  isDir: boolean,
  rules: GitignoreRule[],
): boolean {
  const normPath = toPosixPath(relPosixPath).replace(/^\.\//, "").replace(/^\/+|\/+$/g, "");
  if (!normPath) {
    return false;
  }

  let ignored = false;
  for (const rule of rules) {
    let targetRel: string;
    if (rule.baseRelDir === "") {
      targetRel = normPath;
    } else if (normPath.startsWith(`${rule.baseRelDir}/`)) {
      targetRel = normPath.slice(rule.baseRelDir.length + 1);
    } else {
      continue;
    }

    let matched = false;
    if (rule.dirOnly) {
      if (isDir && rule.regex.test(targetRel)) {
        matched = true;
      } else {
        for (const anc of getAncestorDirPaths(targetRel)) {
          if (rule.regex.test(anc)) {
            matched = true;
            break;
          }
        }
      }
    } else {
      if (rule.regex.test(targetRel)) {
        matched = true;
      } else if (!rule.negated) {
        for (const anc of getAncestorDirPaths(targetRel)) {
          if (rule.regex.test(anc)) {
            matched = true;
            break;
          }
        }
      }
    }

    if (matched) {
      ignored = !rule.negated;
    }
  }

  return ignored;
}

export function isLikelyBinary(buf: Buffer): boolean {
  if (buf.length >= 2) {
    // UTF-16LE or UTF-16BE BOM -> text, not binary
    if (
      (buf[0] === 0xff && buf[1] === 0xfe) ||
      (buf[0] === 0xfe && buf[1] === 0xff)
    ) {
      return false;
    }
  }
  const limit = Math.min(buf.length, 8192);
  for (let i = 0; i < limit; i++) {
    if (buf[i] === 0x00) {
      return true;
    }
  }
  return false;
}

export function decodeTextBuffer(buf: Buffer): {
  text: string;
  encoding: "utf-8" | "utf-16le" | "utf-16be";
  hadBom: boolean;
} {
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return {
      text: buf.subarray(3).toString("utf8"),
      encoding: "utf-8",
      hadBom: true,
    };
  }
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return {
      text: buf.subarray(2).toString("utf16le"),
      encoding: "utf-16le",
      hadBom: true,
    };
  }
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    const payload = buf.subarray(2);
    const swapped = Buffer.allocUnsafe(payload.length - (payload.length % 2));
    for (let i = 0; i < swapped.length; i += 2) {
      swapped[i] = payload[i + 1];
      swapped[i + 1] = payload[i];
    }
    return {
      text: swapped.toString("utf16le"),
      encoding: "utf-16be",
      hadBom: true,
    };
  }
  return {
    text: buf.toString("utf8"),
    encoding: "utf-8",
    hadBom: false,
  };
}

export type ReadTextFileSafeResult =
  | { ok: true; text: string; lines: string[]; encoding: string; sizeBytes: number }
  | { ok: false; reason: "binary" | "too_large" | "not_found" | "error"; message: string };

export function readTextFileSafe(
  filePath: string,
  maxBytes = 2 * 1024 * 1024,
): ReadTextFileSafeResult {
  try {
    let stat: fs.Stats;
    try {
      stat = fs.statSync(filePath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT") {
        return { ok: false, reason: "not_found", message: `File not found: ${filePath}` };
      }
      return { ok: false, reason: "error", message: String(err) };
    }

    if (!stat.isFile()) {
      return { ok: false, reason: "error", message: `Path is not a regular file: ${filePath}` };
    }
    if (stat.size > maxBytes) {
      return {
        ok: false,
        reason: "too_large",
        message: `File size ${stat.size} exceeds maxBytes ${maxBytes}: ${filePath}`,
      };
    }

    const buf = fs.readFileSync(filePath);
    if (isLikelyBinary(buf)) {
      return { ok: false, reason: "binary", message: `File appears to be binary: ${filePath}` };
    }

    const decoded = decodeTextBuffer(buf);
    const lines = decoded.text.split(/\r?\n/);
    return {
      ok: true,
      text: decoded.text,
      lines,
      encoding: decoded.encoding,
      sizeBytes: stat.size,
    };
  } catch (err) {
    return { ok: false, reason: "error", message: String(err) };
  }
}

const FILE_TYPE_EXTENSIONS: Record<string, Set<string>> = {
  ts: new Set([".ts", ".tsx", ".mts", ".cts"]),
  js: new Set([".js", ".jsx", ".mjs", ".cjs"]),
  py: new Set([".py", ".pyi"]),
  go: new Set([".go"]),
  rs: new Set([".rs"]),
  rust: new Set([".rs"]),
  c: new Set([".c", ".h"]),
  cpp: new Set([".cpp", ".cc", ".cxx", ".hpp", ".hh", ".hxx", ".h"]),
  cs: new Set([".cs"]),
  java: new Set([".java"]),
  kt: new Set([".kt", ".kts"]),
  swift: new Set([".swift"]),
  md: new Set([".md", ".markdown", ".mdx"]),
  yaml: new Set([".yaml", ".yml"]),
  yml: new Set([".yaml", ".yml"]),
  json: new Set([".json", ".jsonc"]),
  sql: new Set([".sql"]),
  sh: new Set([".sh", ".bash", ".zsh"]),
  css: new Set([".css", ".scss", ".sass", ".less"]),
  html: new Set([".html", ".htm"]),
};

function matchesFileType(relPosixPath: string, fileType: string): boolean {
  const ft = fileType.toLowerCase().replace(/^\./, "");
  const ext = path.posix.extname(relPosixPath).toLowerCase();
  const group = FILE_TYPE_EXTENSIONS[ft];
  if (group) {
    return group.has(ext);
  }
  return ext === `.${ft}`;
}

export interface WalkWorkspaceOptions {
  includeGlobs?: string[];
  excludeGlobs?: string[];
  skipNoiseFiles?: boolean;
  respectGitignore?: boolean;
  maxFiles?: number;
  fileType?: string;
}

export interface WalkedFileEntry {
  absPath: string;
  relPath: string;
  mtimeMs: number;
  size: number;
}

export async function walkWorkspaceFiles(
  rootDir: string,
  opts?: WalkWorkspaceOptions,
): Promise<WalkedFileEntry[]> {
  const absRoot = path.resolve(expandHome(rootDir));
  const skipNoiseFiles = opts?.skipNoiseFiles ?? true;
  const respectGitignore = opts?.respectGitignore ?? true;
  const maxFiles = opts?.maxFiles ?? 5000;
  const fileType = opts?.fileType;

  const includeRegexes = (opts?.includeGlobs ?? []).map((g) => globToRegExp(g));
  const excludeRegexes = (opts?.excludeGlobs ?? []).map((g) => globToRegExp(g));

  const rootRules = respectGitignore ? loadAncestorIgnoreRules(absRoot) : [];
  const results: WalkedFileEntry[] = [];

  async function visitDir(absDir: string, relDir: string, inheritedRules: GitignoreRule[]): Promise<void> {
    if (results.length >= maxFiles) {
      return;
    }

    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(absDir, { withFileTypes: true });
    } catch {
      return;
    }

    let activeRules = inheritedRules;
    if (respectGitignore && relDir !== "") {
      const localGi = path.join(absDir, ".gitignore");
      try {
        const stat = await fs.promises.stat(localGi);
        if (stat.isFile()) {
          const content = await fs.promises.readFile(localGi, "utf8");
          const localRules = parseGitignoreRules(content, relDir);
          if (localRules.length > 0) {
            activeRules = [...inheritedRules, ...localRules];
          }
        }
      } catch {
        // No local .gitignore
      }
    }

    // Sort entries for deterministic traversal
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (results.length >= maxFiles) {
        return;
      }
      if (entry.isSymbolicLink()) {
        continue;
      }

      const relPosix = relDir ? `${relDir}/${entry.name}` : entry.name;
      const absPath = path.join(absDir, entry.name);

      if (entry.isDirectory()) {
        if (DEFAULT_IGNORED_DIRS.has(entry.name)) {
          continue;
        }
        if (respectGitignore && isIgnoredByRules(relPosix, true, activeRules)) {
          continue;
        }
        if (excludeRegexes.some((re) => re.test(relPosix) || re.test(`${relPosix}/`))) {
          continue;
        }
        await visitDir(absPath, relPosix, activeRules);
      } else if (entry.isFile()) {
        if (skipNoiseFiles && isSkippedNoiseFile(relPosix)) {
          continue;
        }
        if (respectGitignore && isIgnoredByRules(relPosix, false, activeRules)) {
          continue;
        }
        if (excludeRegexes.some((re) => re.test(relPosix))) {
          continue;
        }
        if (includeRegexes.length > 0 && !includeRegexes.some((re) => re.test(relPosix))) {
          continue;
        }
        if (fileType && !matchesFileType(relPosix, fileType)) {
          continue;
        }

        try {
          const stat = await fs.promises.stat(absPath);
          results.push({
            absPath,
            relPath: relPosix,
            mtimeMs: stat.mtimeMs,
            size: stat.size,
          });
        } catch {
          // File disappeared during walk
        }
      }
    }
  }

  await visitDir(absRoot, "", rootRules);
  return results;
}
