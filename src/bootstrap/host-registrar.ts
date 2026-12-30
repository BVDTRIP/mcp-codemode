import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parse as parseToml } from "@iarna/toml";

export type SupportedMcpHostId = "gemini" | "codex" | "claude-desktop" | "cursor";

export interface DetectedMcpHost {
  id: SupportedMcpHostId;
  name: string;
  format: "json" | "toml";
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

function isRegisteredInJson(configPath: string): boolean {
  if (!fs.existsSync(configPath)) return false;
  try {
    const parsed = JSON.parse(fs.readFileSync(configPath, "utf-8")) as { mcpServers?: Record<string, unknown> };
    return Boolean(parsed?.mcpServers && Object.prototype.hasOwnProperty.call(parsed.mcpServers, "codemode"));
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
  ];
}

function formatTomlString(value: string): string {
  return JSON.stringify(value);
}

function buildCodexServerSection(binPath: string): string {
  const normalizedBin = binPath.replace(/\\/g, "/");
  return [
    "[mcp_servers.codemode]",
    `command = ${formatTomlString("node")}`,
    `args = [${formatTomlString(normalizedBin)}, "mcp"]`,
    "enabled = true",
    "",
  ].join("\n");
}

function upsertCodexTomlSection(rawToml: string, binPath: string): string {
  const section = buildCodexServerSection(binPath);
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
}): HostRegisterResult {
  const repoRoot = path.resolve(opts.repoRoot);
  const binPath = path.join(repoRoot, "bin", "mcp-codemode.mjs");
  const detected = detectMcpHosts(opts.detection);
  const allowed = opts.hosts?.length ? new Set(opts.hosts) : null;
  const targets = detected.filter((h) => h.exists && (!allowed || allowed.has(h.id)));

  const backupDir = path.join(repoRoot, ".codemode-backups", "host-registration");
  const manifestPath = getHostRegistrationManifestPath(repoRoot);
  const manifestEntries: RegistrationBackupManifest["entries"] = [];
  const results: HostRegistrationEntryResult[] = [];

  for (const host of targets) {
    const raw = fs.readFileSync(host.configPath, "utf-8");

    if (host.format === "json") {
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

      const existingServers =
        parsed.mcpServers && typeof parsed.mcpServers === "object" && !Array.isArray(parsed.mcpServers)
          ? (parsed.mcpServers as Record<string, unknown>)
          : {};

      const desiredEntry = {
        command: "node",
        args: [binPath, "mcp"],
      };

      const currentEntry = existingServers.codemode as { command?: string; args?: string[] } | undefined;
      if (
        currentEntry &&
        currentEntry.command === desiredEntry.command &&
        Array.isArray(currentEntry.args) &&
        currentEntry.args.length === 2 &&
        currentEntry.args[0] === desiredEntry.args[0] &&
        currentEntry.args[1] === desiredEntry.args[1]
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
        mcpServers: {
          ...existingServers,
          codemode: desiredEntry,
        },
      };
      const serialized = `${JSON.stringify(merged, null, 2)}\n`;
      writeFileAtomic(host.configPath, serialized);

      const verified = isRegisteredInJson(host.configPath);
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

      const servers = parsed.mcp_servers as Record<string, { command?: string; args?: string[] }> | undefined;
      const normalizedBin = binPath.replace(/\\/g, "/");
      const current = servers?.codemode;
      if (
        current &&
        current.command === "node" &&
        Array.isArray(current.args) &&
        current.args[0]?.replace(/\\/g, "/") === normalizedBin &&
        current.args[1] === "mcp"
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

      const updated = upsertCodexTomlSection(raw, binPath);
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
