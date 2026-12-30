import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parse as parseToml } from "@iarna/toml";

export type SupportedMcpHostId =
  | "gemini"
  | "codex"
  | "claude-desktop"
  | "cursor"
  | "opencode"
  | "vscode";

export interface DetectedMcpHost {
  id: SupportedMcpHostId;
  name: string;
  format: "json" | "toml" | "opencode-json" | "vscode-json";
  configPath: string;
  exists: boolean;
  alreadyRegistered: boolean;
}

export interface HostDetectionOptions {
  homeDir?: string;
  appDataDir?: string;
  platform?: NodeJS.Platform;
  geminiDir?: string;
  codexDir?: string;
}

export interface HostRegistrationEntryResult {
  hostId: SupportedMcpHostId;
  configPath: string;
  status: "registered" | "already_registered" | "skipped" | "error";
  backupPath?: string;
  verified: boolean;
  message: string;
}

export interface HostRegisterResult {
  ok: boolean;
  manifestPath?: string;
  results: HostRegistrationEntryResult[];
}

export interface HostRollbackResult {
  ok: boolean;
  restoredCount: number;
  restoredPaths: string[];
  errors: string[];
}

interface RegistrationBackupManifest {
  createdAt: string;
  entries: Array<{
    hostId: SupportedMcpHostId;
    configPath: string;
    backupPath: string;
    sha256: string;
  }>;
}

function sha256(content: string): string {
  return crypto.createHash("sha256").update(content, "utf-8").digest("hex");
}

function writeFileAtomic(targetPath: string, content: string): void {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${targetPath}.codemode-tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmpPath, content, "utf-8");
  fs.renameSync(tmpPath, targetPath);
}

function getClaudeDesktopConfigPath(homeDir: string, platform: NodeJS.Platform, appDataDir?: string): string {
  if (platform === "win32") {
    const appData = appDataDir || process.env.APPDATA || path.join(homeDir, "AppData", "Roaming");
    return path.join(appData, "Claude", "claude_desktop_config.json");
  }
  if (platform === "darwin") {
    return path.join(homeDir, "Library", "Application Support", "Claude", "claude_desktop_config.json");
  }
  return path.join(homeDir, ".config", "Claude", "claude_desktop_config.json");
}

function getVsCodeMcpConfigPath(homeDir: string, platform: NodeJS.Platform, appDataDir?: string): string {
  if (platform === "win32") {
    const appData = appDataDir || process.env.APPDATA || path.join(homeDir, "AppData", "Roaming");
    return path.join(appData, "Code", "User", "mcp.json");
  }
  if (platform === "darwin") {
    return path.join(homeDir, "Library", "Application Support", "Code", "User", "mcp.json");
  }
  return path.join(homeDir, ".config", "Code", "User", "mcp.json");
}

function getOpenCodeConfigPath(homeDir: string): string {
  return path.join(homeDir, ".config", "opencode", "opencode.json");
}

function isRegisteredInJson(configPath: string): boolean {
  if (!fs.existsSync(configPath)) return false;
  try {
    const parsed = JSON.parse(fs.readFileSync(configPath, "utf-8")) as { mcpServers?: Record<string, unknown> };
    return Boolean(parsed?.mcpServers && Object.prototype.hasOwnProperty.call(parsed.mcpServers, "codemode"));
  } catch {
    return false;
  }
}

function isRegisteredInOpenCode(configPath: string): boolean {
  if (!fs.existsSync(configPath)) return false;
  try {
    const parsed = JSON.parse(fs.readFileSync(configPath, "utf-8")) as { mcp?: Record<string, unknown> };
    return Boolean(parsed?.mcp && Object.prototype.hasOwnProperty.call(parsed.mcp, "codemode"));
  } catch {
    return false;
  }
}

function isRegisteredInVsCode(configPath: string): boolean {
  if (!fs.existsSync(configPath)) return false;
  try {
    const parsed = JSON.parse(fs.readFileSync(configPath, "utf-8")) as { servers?: Record<string, unknown> };
    return Boolean(parsed?.servers && Object.prototype.hasOwnProperty.call(parsed.servers, "codemode"));
  } catch {
    return false;
  }
}

function isRegisteredInCodexToml(configPath: string): boolean {
  if (!fs.existsSync(configPath)) return false;
  try {
    const parsed = parseToml(fs.readFileSync(configPath, "utf-8")) as {
      mcp_servers?: Record<string, unknown>;
    };
    return Boolean(parsed?.mcp_servers && Object.prototype.hasOwnProperty.call(parsed.mcp_servers, "codemode"));
  } catch {
    return false;
  }
}

export function detectMcpHosts(opts: HostDetectionOptions = {}): DetectedMcpHost[] {
  const homeDir = opts.homeDir || os.homedir();
  const platform = opts.platform || process.platform;
  const geminiConfig = path.join(opts.geminiDir || path.join(homeDir, ".gemini"), "config", "mcp_config.json");
  const codexConfig = path.join(opts.codexDir || path.join(homeDir, ".codex"), "config.toml");
  const claudeConfig = getClaudeDesktopConfigPath(homeDir, platform, opts.appDataDir);
  const cursorConfig = path.join(homeDir, ".cursor", "mcp.json");
  const openCodeConfig = getOpenCodeConfigPath(homeDir);
  const vsCodeConfig = getVsCodeMcpConfigPath(homeDir, platform, opts.appDataDir);

  return [
    {
      id: "gemini",
      name: "Antigravity / Gemini CLI",
      format: "json",
      configPath: geminiConfig,
      exists: fs.existsSync(geminiConfig),
      alreadyRegistered: isRegisteredInJson(geminiConfig),
    },
    {
      id: "codex",
      name: "OpenAI Codex CLI",
      format: "toml",
      configPath: codexConfig,
      exists: fs.existsSync(codexConfig),
      alreadyRegistered: isRegisteredInCodexToml(codexConfig),
    },
    {
      id: "claude-desktop",
      name: "Claude Desktop",
      format: "json",
      configPath: claudeConfig,
      exists: fs.existsSync(claudeConfig),
      alreadyRegistered: isRegisteredInJson(claudeConfig),
    },
    {
      id: "cursor",
      name: "Cursor",
      format: "json",
      configPath: cursorConfig,
      exists: fs.existsSync(cursorConfig),
      alreadyRegistered: isRegisteredInJson(cursorConfig),
    },
    {
      id: "opencode",
      name: "OpenCode",
      format: "opencode-json",
      configPath: openCodeConfig,
      exists: fs.existsSync(openCodeConfig),
      alreadyRegistered: isRegisteredInOpenCode(openCodeConfig),
    },
    {
      id: "vscode",
      name: "VS Code",
      format: "vscode-json",
      configPath: vsCodeConfig,
      exists: fs.existsSync(vsCodeConfig),
      alreadyRegistered: isRegisteredInVsCode(vsCodeConfig),
    },
  ];
}

function formatTomlString(value: string): string {
  return JSON.stringify(value);
}

function resolveNodeExecutable(useAbsoluteNode = false): string {
  return useAbsoluteNode ? process.execPath : "node";
}

function buildCodexArgs(
  binPath: string,
  repoRoot: string,
  existingArgs?: string[],
): string[] {
  const normalizedBin = binPath.replace(/\\/g, "/");
  if (!Array.isArray(existingArgs) || existingArgs.length <= 2) {
    return [normalizedBin, "mcp"];
  }
  const extraFlags = existingArgs.slice(2);
  const updatedExtras: string[] = [];
  for (let i = 0; i < extraFlags.length; i++) {
    const token = extraFlags[i]!;
    if (token === "--db" && i + 1 < extraFlags.length) {
      const prevDb = extraFlags[i + 1]!;
      const dbFileName = path.basename(prevDb) || "registry-codex.sqlite";
      updatedExtras.push("--db", path.join(repoRoot, "data", dbFileName).replace(/\\/g, "/"));
      i++;
    } else {
      updatedExtras.push(token);
    }
  }
  return [normalizedBin, "mcp", ...updatedExtras];
}

function buildCodexServerSection(
  binPath: string,
  repoRoot: string,
  nodeCmd: string,
  existing?: {
    args?: string[];
    startup_timeout_sec?: number;
    tool_timeout_sec?: number;
  },
): string {
  const args = buildCodexArgs(binPath, repoRoot, existing?.args);
  const lines = [
    "[mcp_servers.codemode]",
    `command = ${formatTomlString(nodeCmd)}`,
    `args = [${args.map((a) => formatTomlString(a)).join(", ")}]`,
    "enabled = true",
  ];
  if (typeof existing?.startup_timeout_sec === "number") {
    lines.push(`startup_timeout_sec = ${existing.startup_timeout_sec}`);
  }
  if (typeof existing?.tool_timeout_sec === "number") {
    lines.push(`tool_timeout_sec = ${existing.tool_timeout_sec}`);
  }
  lines.push("");
  return lines.join("\n");
}

function upsertCodexTomlSection(
  rawToml: string,
  binPath: string,
  repoRoot: string,
  nodeCmd: string,
  existing?: {
    args?: string[];
    startup_timeout_sec?: number;
    tool_timeout_sec?: number;
  },
): string {
  const section = buildCodexServerSection(binPath, repoRoot, nodeCmd, existing);
  const headerRe = /^\[mcp_servers\.codemode\]\s*$/m;
  const match = headerRe.exec(rawToml);
  if (!match) {
    const trimmed = rawToml.trimEnd();
    return `${trimmed ? `${trimmed}\n\n` : ""}${section}`;
  }
  const start = match.index;
  const rest = rawToml.slice(start + match[0].length);
  const nextSectionMatch = /\r?\n\[[^\]]+\]/m.exec(rest);
  const end = nextSectionMatch ? start + match[0].length + nextSectionMatch.index + 1 : rawToml.length;
  return `${rawToml.slice(0, start)}${section}${rawToml.slice(end)}`;
}

export function getHostRegistrationManifestPath(repoRoot: string): string {
  return path.join(repoRoot, ".codemode-backups", "host-registration", "manifest.json");
}

export function registerCodeModeInHosts(opts: {
  repoRoot: string;
  hosts?: SupportedMcpHostId[];
  detection?: HostDetectionOptions;
  dryRun?: boolean;
  useAbsoluteNode?: boolean;
}): HostRegisterResult {
  const repoRoot = path.resolve(opts.repoRoot);
  const binPath = path.join(repoRoot, "bin", "mcp-codemode.mjs");
  const nodeCmd = resolveNodeExecutable(opts.useAbsoluteNode);
  const detected = detectMcpHosts(opts.detection);
  const allowed = opts.hosts?.length ? new Set(opts.hosts) : null;
  const targets = detected.filter((h) => h.exists && (!allowed || allowed.has(h.id)));

  const backupDir = path.join(repoRoot, ".codemode-backups", "host-registration");
  const manifestPath = getHostRegistrationManifestPath(repoRoot);
  const manifestEntries: RegistrationBackupManifest["entries"] = [];
  const results: HostRegistrationEntryResult[] = [];

  for (const host of targets) {
    const raw = fs.readFileSync(host.configPath, "utf-8");

    if (host.format === "json" || host.format === "opencode-json" || host.format === "vscode-json") {
      let parsed: Record<string, unknown>;
      try {
        const value = JSON.parse(raw);
        if (!value || typeof value !== "object" || Array.isArray(value)) {
          throw new Error("Root JSON must be an object");
        }
        parsed = value as Record<string, unknown>;
      } catch (err) {
        results.push({
          hostId: host.id,
          configPath: host.configPath,
          status: "error",
          verified: false,
          message: `Malformed JSON in ${host.configPath}; left untouched (${err instanceof Error ? err.message : String(err)}).`,
        });
        continue;
      }

      const containerKey =
        host.format === "opencode-json"
          ? "mcp"
          : host.format === "vscode-json"
            ? "servers"
            : "mcpServers";

      const existingContainer =
        parsed[containerKey] && typeof parsed[containerKey] === "object" && !Array.isArray(parsed[containerKey])
          ? (parsed[containerKey] as Record<string, unknown>)
          : {};

      const currentEntry =
        existingContainer.codemode &&
        typeof existingContainer.codemode === "object" &&
        !Array.isArray(existingContainer.codemode)
          ? (existingContainer.codemode as Record<string, unknown>)
          : undefined;

      let desiredEntry: Record<string, unknown>;
      let alreadyMatches = false;

      if (host.format === "opencode-json") {
        const desiredCmd = [nodeCmd, binPath, "mcp"];
        desiredEntry = {
          ...(currentEntry ?? {}),
          type: "local",
          command: desiredCmd,
          enabled: true,
        };
        const curCmd = currentEntry?.command;
        alreadyMatches =
          currentEntry?.type === "local" &&
          currentEntry?.enabled === true &&
          Array.isArray(curCmd) &&
          curCmd.length === desiredCmd.length &&
          curCmd.every((v, idx) => v === desiredCmd[idx]);
      } else if (host.format === "vscode-json") {
        const desiredArgs = [binPath, "mcp"];
        desiredEntry = {
          ...(currentEntry ?? {}),
          type: "stdio",
          command: nodeCmd,
          args: desiredArgs,
        };
        const curArgs = currentEntry?.args;
        alreadyMatches =
          currentEntry?.type === "stdio" &&
          currentEntry?.command === nodeCmd &&
          Array.isArray(curArgs) &&
          curArgs.length === desiredArgs.length &&
          curArgs.every((v, idx) => v === desiredArgs[idx]);
      } else {
        const desiredArgs = [binPath, "mcp"];
        const hasExternalCapWiki =
          host.id === "gemini" &&
          Object.prototype.hasOwnProperty.call(existingContainer, "capability-wiki");
        const existingEnv =
          currentEntry?.env && typeof currentEntry.env === "object" && !Array.isArray(currentEntry.env)
            ? (currentEntry.env as Record<string, string>)
            : undefined;
        const desiredEnv = hasExternalCapWiki
          ? { ...(existingEnv ?? {}), CODEMODE_CAPWIKI_MODE: "external" }
          : existingEnv;
        desiredEntry = {
          ...(currentEntry ?? {}),
          command: nodeCmd,
          args: desiredArgs,
          ...(desiredEnv ? { env: desiredEnv } : {}),
        };
        const curArgs = currentEntry?.args;
        const envMatches = !hasExternalCapWiki || existingEnv?.CODEMODE_CAPWIKI_MODE === "external";
        alreadyMatches =
          currentEntry?.command === nodeCmd &&
          envMatches &&
          Array.isArray(curArgs) &&
          curArgs.length === desiredArgs.length &&
          curArgs.every((v, idx) => v === desiredArgs[idx]);
      }

      if (alreadyMatches) {
        results.push({
          hostId: host.id,
          configPath: host.configPath,
          status: "already_registered",
          verified: true,
          message: `${host.name} already registered with current Code Mode entrypoint.`,
        });
        continue;
      }

      if (opts.dryRun) {
        results.push({
          hostId: host.id,
          configPath: host.configPath,
          status: "skipped",
          verified: false,
          message: `dry-run: would register codemode in ${host.configPath} (preserving all other MCP servers).`,
        });
        continue;
      }

      fs.mkdirSync(backupDir, { recursive: true });
      const backupPath = path.join(backupDir, `${host.id}-${Date.now()}.bak.json`);
      fs.writeFileSync(backupPath, raw, "utf-8");
      manifestEntries.push({
        hostId: host.id,
        configPath: host.configPath,
        backupPath,
        sha256: sha256(raw),
      });

      const merged = {
        ...parsed,
        [containerKey]: {
          ...existingContainer,
          codemode: desiredEntry,
        },
      };
      const serialized = `${JSON.stringify(merged, null, 2)}\n`;
      writeFileAtomic(host.configPath, serialized);

      const verified =
        host.format === "opencode-json"
          ? isRegisteredInOpenCode(host.configPath)
          : host.format === "vscode-json"
            ? isRegisteredInVsCode(host.configPath)
            : isRegisteredInJson(host.configPath);
      results.push({
        hostId: host.id,
        configPath: host.configPath,
        status: verified ? "registered" : "error",
        backupPath,
        verified,
        message: verified
          ? `Registered codemode in ${host.name} (backup saved, existing servers preserved).`
          : `Verification failed after writing ${host.configPath}.`,
      });
    } else {
      // TOML (Codex)
      let parsed: Record<string, unknown>;
      try {
        parsed = parseToml(raw) as Record<string, unknown>;
      } catch (err) {
        results.push({
          hostId: host.id,
          configPath: host.configPath,
          status: "error",
          verified: false,
          message: `Malformed TOML in ${host.configPath}; left untouched (${err instanceof Error ? err.message : String(err)}).`,
        });
        continue;
      }

      const servers = parsed.mcp_servers as
        | Record<
            string,
            {
              command?: string;
              args?: string[];
              startup_timeout_sec?: number;
              tool_timeout_sec?: number;
            }
          >
        | undefined;
      const current = servers?.codemode;
      const desiredArgs = buildCodexArgs(binPath, repoRoot, current?.args);
      const currentArgsNorm = Array.isArray(current?.args)
        ? current.args.map((a) => a.replace(/\\/g, "/"))
        : [];
      if (
        current &&
        current.command === nodeCmd &&
        currentArgsNorm.length === desiredArgs.length &&
        currentArgsNorm.every((v, idx) => v === desiredArgs[idx])
      ) {
        results.push({
          hostId: host.id,
          configPath: host.configPath,
          status: "already_registered",
          verified: true,
          message: `${host.name} already registered with current Code Mode entrypoint.`,
        });
        continue;
      }

      if (opts.dryRun) {
        results.push({
          hostId: host.id,
          configPath: host.configPath,
          status: "skipped",
          verified: false,
          message: `dry-run: would register [mcp_servers.codemode] in ${host.configPath}.`,
        });
        continue;
      }

      const updated = upsertCodexTomlSection(raw, binPath, repoRoot, nodeCmd, current);
      try {
        parseToml(updated);
      } catch (err) {
        results.push({
          hostId: host.id,
          configPath: host.configPath,
          status: "error",
          verified: false,
          message: `Generated TOML failed validation; original left untouched (${err instanceof Error ? err.message : String(err)}).`,
        });
        continue;
      }

      fs.mkdirSync(backupDir, { recursive: true });
      const backupPath = path.join(backupDir, `${host.id}-${Date.now()}.bak.toml`);
      fs.writeFileSync(backupPath, raw, "utf-8");
      manifestEntries.push({
        hostId: host.id,
        configPath: host.configPath,
        backupPath,
        sha256: sha256(raw),
      });

      writeFileAtomic(host.configPath, updated);
      const verified = isRegisteredInCodexToml(host.configPath);
      results.push({
        hostId: host.id,
        configPath: host.configPath,
        status: verified ? "registered" : "error",
        backupPath,
        verified,
        message: verified
          ? `Registered [mcp_servers.codemode] in ${host.name} (backup saved).`
          : `Verification failed after writing ${host.configPath}.`,
      });
    }
  }

  if (manifestEntries.length > 0 && !opts.dryRun) {
    const manifest: RegistrationBackupManifest = {
      createdAt: new Date().toISOString(),
      entries: manifestEntries,
    };
    writeFileAtomic(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  }

  return {
    ok: results.every((r) => r.status !== "error"),
    manifestPath: manifestEntries.length > 0 ? manifestPath : undefined,
    results,
  };
}

export function rollbackHostRegistrations(repoRoot: string): HostRollbackResult {
  const manifestPath = getHostRegistrationManifestPath(path.resolve(repoRoot));
  if (!fs.existsSync(manifestPath)) {
    return { ok: true, restoredCount: 0, restoredPaths: [], errors: [] };
  }

  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf-8")) as RegistrationBackupManifest;
  const restoredPaths: string[] = [];
  const errors: string[] = [];

  for (const entry of manifest.entries) {
    try {
      if (!fs.existsSync(entry.backupPath)) {
        errors.push(`Backup missing for ${entry.configPath}: ${entry.backupPath}`);
        continue;
      }
      const backupContent = fs.readFileSync(entry.backupPath, "utf-8");
      if (sha256(backupContent) !== entry.sha256) {
        errors.push(`Backup SHA-256 mismatch for ${entry.configPath}; refusing unsafe restore.`);
        continue;
      }
      writeFileAtomic(entry.configPath, backupContent);
      restoredPaths.push(entry.configPath);
    } catch (err) {
      errors.push(
        `Failed to restore ${entry.configPath}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  return {
    ok: errors.length === 0,
    restoredCount: restoredPaths.length,
    restoredPaths,
    errors,
  };
}
