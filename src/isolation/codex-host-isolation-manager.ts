import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";

const __codexIsoDir = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_CODEMODE_ENTRY_SCRIPT = path.resolve(__codexIsoDir, "..", "..", "bin", "mcp-codemode.mjs");
import { parse as parseToml } from "@iarna/toml";

export const DEFAULT_CODEX_DIRECT_MCP_SERVERS = [
  "codemode",
  "node_repl",
  "computer_use",
  "music-vault-notebook",
] as const;

export const DEFAULT_CODEX_ENABLED_PLUGINS = [
  "superpowers@openai-curated-remote",
  "ponytail@local-pc-plugins",
  "tokeneconomizer@tokeneconomizer",
  "browser@openai-bundled",
  "chrome@openai-bundled",
  "computer-use@openai-bundled",
  "unified-computer-use@openai-bundled",
  "codex-app-tools@openai-bundled",
  "plan@openai-bundled",
  "visualize@openai-bundled",
  "music-vault-studio@music-vault-studio-local",
] as const;

export interface CodexHostExposureAudit {
  codexDir: string;
  configPath: string;
  totalUserMcpCount: number;
  enabledUserMcpCount: number;
  enabledUserMcpServers: string[];
  disabledUserMcpServers: string[];
  totalPluginCount: number;
  enabledPluginCount: number;
  enabledPlugins: string[];
  disabledPlugins: string[];
}

export interface CodexIsolationOptions {
  codexDir?: string;
  configPath?: string;
  stateDir?: string;
  codexDbPath?: string;
  profile?: string;
  directMcpServers?: readonly string[];
  enabledPlugins?: readonly string[];
}

export interface CodexIsolationPlan {
  configPath: string;
  before: CodexHostExposureAudit;
  after: CodexHostExposureAudit;
  changedMcpServers: Array<{ id: string; from: boolean; to: boolean }>;
  changedPlugins: Array<{ id: string; from: boolean; to: boolean }>;
  codemodeArgsUpdated: boolean;
  unrelatedSectionsIdentical: boolean;
  updatedToml: string;
}

type PlainObject = Record<string, unknown>;

function isObject(v: unknown): v is PlainObject {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function sha256(buf: Buffer | string): string {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function writeFileAtomic(targetPath: string, content: string): void {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${targetPath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmpPath, content, "utf-8");
  fs.renameSync(tmpPath, targetPath);
}

function resolveCodexPaths(opts?: { codexDir?: string; configPath?: string }): {
  codexDir: string;
  configPath: string;
} {
  const codexDir = path.resolve(opts?.codexDir ?? process.env.CODEX_HOME ?? path.join(os.homedir(), ".codex"));
  const configPath = path.resolve(opts?.configPath ?? path.join(codexDir, "config.toml"));
  return { codexDir, configPath };
}

function auditParsedToml(codexDir: string, configPath: string, parsed: PlainObject): CodexHostExposureAudit {
  const mcpServers = isObject(parsed.mcp_servers) ? parsed.mcp_servers : {};
  const plugins = isObject(parsed.plugins) ? parsed.plugins : {};

  const enabledUserMcpServers: string[] = [];
  const disabledUserMcpServers: string[] = [];
  for (const [id, cfg] of Object.entries(mcpServers)) {
    if (!isObject(cfg)) continue;
    if (cfg.enabled === false) disabledUserMcpServers.push(id);
    else enabledUserMcpServers.push(id);
  }

  const enabledPlugins: string[] = [];
  const disabledPlugins: string[] = [];
  for (const [id, cfg] of Object.entries(plugins)) {
    if (!isObject(cfg)) continue;
    if (cfg.enabled === false) disabledPlugins.push(id);
    else enabledPlugins.push(id);
  }

  return {
    codexDir,
    configPath,
    totalUserMcpCount: enabledUserMcpServers.length + disabledUserMcpServers.length,
    enabledUserMcpCount: enabledUserMcpServers.length,
    enabledUserMcpServers: enabledUserMcpServers.sort(),
    disabledUserMcpServers: disabledUserMcpServers.sort(),
    totalPluginCount: enabledPlugins.length + disabledPlugins.length,
    enabledPluginCount: enabledPlugins.length,
    enabledPlugins: enabledPlugins.sort(),
    disabledPlugins: disabledPlugins.sort(),
  };
}

export function auditCodexHostExposure(opts?: { codexDir?: string; configPath?: string }): CodexHostExposureAudit {
  const { codexDir, configPath } = resolveCodexPaths(opts);
  if (!fs.existsSync(configPath)) {
    throw new Error(`Codex config not found: ${configPath}`);
  }
  const raw = fs.readFileSync(configPath, "utf-8");
  const parsed = parseToml(raw) as unknown as PlainObject;
  return auditParsedToml(codexDir, configPath, parsed);
}

/**
 * Matches ONLY top-level [mcp_servers.<key>] or [plugins.<key>] headers (NOT subtables like
 * [mcp_servers.node_repl.env] or [mcp_servers.music-vault-notebook.tools.studio_open]).
 */
function parseTopLevelSectionHeader(line: string): { kind: "mcp_servers" | "plugins"; key: string } | null {
  const trimmed = line.trim();
  const match = /^\[(mcp_servers|plugins)\.([^\[\]]+)\]\s*(?:#.*)?$/.exec(trimmed);
  if (!match) return null;
  const kind = match[1] as "mcp_servers" | "plugins";
  const rawKey = match[2].trim();

  if (rawKey.startsWith("'") && rawKey.endsWith("'") && rawKey.length >= 2) {
    const inner = rawKey.slice(1, -1);
    if (inner.includes("'")) return null;
    return { kind, key: inner };
  }
  if (rawKey.startsWith('"') && rawKey.endsWith('"') && rawKey.length >= 2) {
    try {
      const inner = JSON.parse(rawKey);
      if (typeof inner === "string") return { kind, key: inner };
    } catch {
      return null;
    }
    return null;
  }
  // Bare key: must NOT contain a dot (which would indicate a subtable)
  if (/^[A-Za-z0-9_-]+$/.test(rawKey)) {
    return { kind, key: rawKey };
  }
  return null;
}

function formatTomlString(value: string): string {
  if (!value.includes("'") && !value.includes("\n") && !value.includes("\r")) {
    return `'${value}'`;
  }
  return JSON.stringify(value);
}

function computeTargetCodemodeArgs(existingArgs: unknown, profile: string, codexDbPath?: string): string[] {
  const arr = Array.isArray(existingArgs) ? existingArgs.map((x) => String(x)) : [];
  const entryScript = arr[0] ?? DEFAULT_CODEMODE_ENTRY_SCRIPT;
  const result = [entryScript, "mcp", "--profile", profile, "--auto-import-codex"];
  if (codexDbPath) {
    result.push("--db", codexDbPath);
  }
  return result;
}

function stripNonEnabledFields(obj: PlainObject): PlainObject {
  const out: PlainObject = {};
  for (const [k, v] of Object.entries(obj)) {
    if (k === "mcp_servers" || k === "plugins") continue;
    out[k] = v;
  }
  return out;
}

function stripTableValuesForEquality(
  table: PlainObject,
  ignoreKeys: Set<string>,
  ignoreCodemodeArgs: boolean,
): PlainObject {
  const out: PlainObject = {};
  for (const [id, entry] of Object.entries(table)) {
    if (!isObject(entry)) {
      out[id] = entry;
      continue;
    }
    const copy: PlainObject = {};
    for (const [k, v] of Object.entries(entry)) {
      if (ignoreKeys.has(k)) continue;
      if (ignoreCodemodeArgs && id === "codemode" && k === "args") continue;
      copy[k] = v;
    }
    out[id] = copy;
  }
  return out;
}

function detectEol(text: string): string {
  return text.includes("\r\n") ? "\r\n" : "\n";
}

function setEnabledInBlock(blockLines: string[], targetEnabled: boolean, eol: string): string[] {
  const out = [...blockLines];
  for (let i = 1; i < out.length; i += 1) {
    const lineNoEol = out[i].replace(/\r?\n$/, "");
    const m = /^(\s*enabled\s*=\s*)(true|false)(\s*(?:#.*)?)$/.exec(lineNoEol);
    if (m) {
      const lineEol = out[i].slice(lineNoEol.length);
      out[i] = `${m[1]}${targetEnabled ? "true" : "false"}${m[3]}${lineEol}`;
      return out;
    }
  }
  // Insert right before trailing blank lines or comment-only marker lines (e.g. # <<< capwiki managed <<<)
  let insertAt = out.length;
  while (insertAt > 1) {
    const prev = out[insertAt - 1].trim();
    if (prev === "" || prev.startsWith("#")) {
      insertAt -= 1;
    } else {
      break;
    }
  }
  // Ensure line before insertion ends with a newline
  if (insertAt > 0 && !out[insertAt - 1].endsWith("\n")) {
    out[insertAt - 1] += eol;
  }
  out.splice(insertAt, 0, `enabled = ${targetEnabled ? "true" : "false"}${eol}`);
  return out;
}

function setArgsInBlock(blockLines: string[], targetArgs: string[], eol: string): { lines: string[]; updated: boolean } {
  const formatted = `args = [${targetArgs.map(formatTomlString).join(", ")}]`;
  const out = [...blockLines];
  for (let i = 1; i < out.length; i += 1) {
    const lineNoEol = out[i].replace(/\r?\n$/, "");
    if (/^\s*args\s*=\s*\[/.test(lineNoEol)) {
      // Find closing bracket (supports single-line or multi-line array)
      let endIdx = i;
      while (endIdx < out.length && !out[endIdx].includes("]")) {
        endIdx += 1;
      }
      const trailingEol = out[endIdx].slice(out[endIdx].replace(/\r?\n$/, "").length) || eol;
      const replacement = `${formatted}${trailingEol}`;
      const existing = out.slice(i, endIdx + 1).join("");
      if (existing === replacement) return { lines: out, updated: false };
      out.splice(i, endIdx - i + 1, replacement);
      return { lines: out, updated: true };
    }
  }
  // If args line was missing, insert right after header
  out.splice(1, 0, `${formatted}${eol}`);
  return { lines: out, updated: true };
}

export function planCodexHostIsolation(opts: CodexIsolationOptions = {}): CodexIsolationPlan {
  const { codexDir, configPath } = resolveCodexPaths(opts);
  if (!fs.existsSync(configPath)) {
    throw new Error(`Codex config not found: ${configPath}`);
  }
  const raw = fs.readFileSync(configPath, "utf-8");
  const parsedBefore = parseToml(raw) as unknown as PlainObject;
  const before = auditParsedToml(codexDir, configPath, parsedBefore);

  const directMcpSet = new Set(opts.directMcpServers ?? DEFAULT_CODEX_DIRECT_MCP_SERVERS);
  const enabledPluginSet = new Set(opts.enabledPlugins ?? DEFAULT_CODEX_ENABLED_PLUGINS);
  const profile = opts.profile ?? "codex-full";
  const eol = detectEol(raw);

  // Split preserving exact line endings
  const lines = raw.match(/[^\r\n]*(?:\r\n|\n|$)/g)?.filter((s, idx, arr) => !(idx === arr.length - 1 && s === "")) ?? [];
  const outLines: string[] = [];
  let codemodeArgsUpdated = false;

  let i = 0;
  while (i < lines.length) {
    const header = parseTopLevelSectionHeader(lines[i]);
    if (!header) {
      outLines.push(lines[i]);
      i += 1;
      continue;
    }

    // Collect block up to next TOML table header '['
    let j = i + 1;
    while (j < lines.length && !lines[j].trimStart().startsWith("[")) {
      j += 1;
    }
    let block = lines.slice(i, j);

    if (header.kind === "mcp_servers") {
      const wantEnabled = directMcpSet.has(header.key);
      block = setEnabledInBlock(block, wantEnabled, eol);
      if (header.key === "codemode") {
        const existingArgs = isObject(parsedBefore.mcp_servers) && isObject(parsedBefore.mcp_servers.codemode)
          ? parsedBefore.mcp_servers.codemode.args
          : undefined;
        const targetArgs = computeTargetCodemodeArgs(existingArgs, profile, opts.codexDbPath);
        const argsRes = setArgsInBlock(block, targetArgs, eol);
        block = argsRes.lines;
        codemodeArgsUpdated = argsRes.updated;
      }
    } else if (header.kind === "plugins") {
      const wantEnabled = enabledPluginSet.has(header.key);
      block = setEnabledInBlock(block, wantEnabled, eol);
    }

    outLines.push(...block);
    i = j;
  }

  const updatedToml = outLines.join("");
  const parsedAfter = parseToml(updatedToml) as unknown as PlainObject;
  const after = auditParsedToml(codexDir, configPath, parsedAfter);

  const unrelatedOk = isDeepStrictEqual(stripNonEnabledFields(parsedBefore), stripNonEnabledFields(parsedAfter))
    && isDeepStrictEqual(
      stripTableValuesForEquality(isObject(parsedBefore.mcp_servers) ? parsedBefore.mcp_servers : {}, new Set(["enabled"]), true),
      stripTableValuesForEquality(isObject(parsedAfter.mcp_servers) ? parsedAfter.mcp_servers : {}, new Set(["enabled"]), true),
    )
    && isDeepStrictEqual(
      stripTableValuesForEquality(isObject(parsedBefore.plugins) ? parsedBefore.plugins : {}, new Set(["enabled"]), false),
      stripTableValuesForEquality(isObject(parsedAfter.plugins) ? parsedAfter.plugins : {}, new Set(["enabled"]), false),
    );

  const changedMcpServers: Array<{ id: string; from: boolean; to: boolean }> = [];
  const beforeMcpEnabled = new Set(before.enabledUserMcpServers);
  const afterMcpEnabled = new Set(after.enabledUserMcpServers);
  for (const id of [...new Set([...before.enabledUserMcpServers, ...before.disabledUserMcpServers])].sort()) {
    const f = beforeMcpEnabled.has(id);
    const t = afterMcpEnabled.has(id);
    if (f !== t) changedMcpServers.push({ id, from: f, to: t });
  }

  const changedPlugins: Array<{ id: string; from: boolean; to: boolean }> = [];
  const beforePluginEnabled = new Set(before.enabledPlugins);
  const afterPluginEnabled = new Set(after.enabledPlugins);
  for (const id of [...new Set([...before.enabledPlugins, ...before.disabledPlugins])].sort()) {
    const f = beforePluginEnabled.has(id);
    const t = afterPluginEnabled.has(id);
    if (f !== t) changedPlugins.push({ id, from: f, to: t });
  }

  return {
    configPath,
    before,
    after,
    changedMcpServers,
    changedPlugins,
    codemodeArgsUpdated,
    unrelatedSectionsIdentical: unrelatedOk,
    updatedToml,
  };
}

export function applyCodexHostIsolation(opts: CodexIsolationOptions = {}): {
  before: CodexHostExposureAudit;
  after: CodexHostExposureAudit;
  manifestPath: string;
  changedMcpServers: Array<{ id: string; from: boolean; to: boolean }>;
  changedPlugins: Array<{ id: string; from: boolean; to: boolean }>;
} {
  const plan = planCodexHostIsolation(opts);
  if (!plan.unrelatedSectionsIdentical) {
    throw new Error("Refusing to write Codex config.toml: unrelated sections or subtables diverged from baseline.");
  }

  const stateDir = path.resolve(opts.stateDir ?? path.join(process.cwd(), "data", "codex-host-isolation"));
  fs.mkdirSync(stateDir, { recursive: true });
  const manifestPath = path.join(stateDir, "codex-isolation-backup-manifest.json");
  const backupPath = path.join(stateDir, "config.toml.backup");

  const originalBytes = fs.readFileSync(plan.configPath);
  const originalSha = sha256(originalBytes);

  // Preserve original pre-isolation backup if not already backed up; always record latest snapshot if fresh
  if (!fs.existsSync(manifestPath)) {
    fs.writeFileSync(backupPath, originalBytes);
    const manifest = {
      createdAt: new Date().toISOString(),
      configPath: plan.configPath,
      backupPath,
      originalSha256: originalSha,
      sizeBytes: originalBytes.length,
    };
    writeFileAtomic(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
  }

  writeFileAtomic(plan.configPath, plan.updatedToml);

  const verifiedAfter = auditCodexHostExposure({ codexDir: plan.before.codexDir, configPath: plan.configPath });
  return {
    before: plan.before,
    after: verifiedAfter,
    manifestPath,
    changedMcpServers: plan.changedMcpServers,
    changedPlugins: plan.changedPlugins,
  };
}

export function restoreCodexHostIsolation(opts: {
  codexDir?: string;
  configPath?: string;
  stateDir: string;
}): { restored: boolean; configPath: string } {
  const stateDir = path.resolve(opts.stateDir);
  const manifestPath = path.join(stateDir, "codex-isolation-backup-manifest.json");
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`Codex isolation backup manifest not found: ${manifestPath}`);
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf-8")) as {
    configPath: string;
    backupPath: string;
    originalSha256: string;
  };
  if (!fs.existsSync(manifest.backupPath)) {
    throw new Error(`Backup file missing: ${manifest.backupPath}`);
  }
  const backupBytes = fs.readFileSync(manifest.backupPath);
  const actualSha = sha256(backupBytes);
  if (actualSha !== manifest.originalSha256) {
    throw new Error(
      `Backup SHA-256 checksum mismatch for '${manifest.backupPath}': expected ${manifest.originalSha256}, got ${actualSha}`,
    );
  }
  const targetPath = opts.configPath ?? manifest.configPath;
  parseToml(backupBytes.toString("utf-8")); // fail-closed
  writeFileAtomic(targetPath, backupBytes.toString("utf-8"));
  return { restored: true, configPath: targetPath };
}
