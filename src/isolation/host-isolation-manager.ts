import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CODEMODE_EXPOSED_TOOLS } from "../mcp-gateway/codemode-mcp-server.ts";
import { estimateTokensFromBytes } from "../registry/identifiers.ts";

export const GATEWAY_SERVER_ID = "codemode";

export const DEFAULT_DIRECT_PASSTHROUGH_PLUGINS = ["agy-fast"] as const;

export interface HostExposureServerSummary {
  serverId: string;
  sourceFile: string;
  originType: "global" | "plugin";
  pluginName?: string;
  hostDisabled: boolean;
  enabledToolsFilter: string[] | null;
  totalToolsInCache: number;
  exposedToolsCount: number;
  exposedSchemaBytes: number;
  exposedPromptListingBytes: number;
}

export interface HostExposureAudit {
  geminiDir: string;
  exposedServersCount: number;
  exposedServerNames: string[];
  exposedToolsCount: number;
  exposedSchemaBytes: number;
  exposedSchemaTokensEst: number;
  exposedPromptIndexBytes: number;
  exposedPromptIndexTokensEst: number;
  servers: HostExposureServerSummary[];
}

function readJsonOptional(p: string): any | null {
  if (!fs.existsSync(p)) return null;
  try {
    return JSON.parse(fs.readFileSync(p, "utf-8").replace(/^\uFEFF/, ""));
  } catch {
    return null;
  }
}

function readJsonStrict(p: string): any | null {
  if (!fs.existsSync(p)) return null;
  const raw = fs.readFileSync(p, "utf-8").replace(/^\uFEFF/, "");
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new Error(
      `Failed to parse JSON in '${p}': ${err instanceof Error ? err.message : String(err)}. Refusing to modify host configuration.`,
    );
  }
}

function writeFileAtomic(targetPath: string, content: string): void {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${targetPath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmpPath, content, "utf-8");
  fs.renameSync(tmpPath, targetPath);
}

function inspectCacheForServer(
  geminiDir: string,
  candidates: string[],
): Array<{ name: string; bytes: number }> {
  const hotBase = path.join(geminiDir, "antigravity", "mcp");
  if (candidates.includes(GATEWAY_SERVER_ID) && !fs.existsSync(path.join(hotBase, GATEWAY_SERVER_ID))) {
    return CODEMODE_EXPOSED_TOOLS.map((t) => ({
      name: t.name,
      bytes: Buffer.byteLength(JSON.stringify(t), "utf-8"),
    }));
  }
  for (const cand of candidates) {
    const dir = path.join(hotBase, cand);
    if (fs.existsSync(dir) && fs.statSync(dir).isDirectory()) {
      const files = fs.readdirSync(dir).filter((f) => f.endsWith(".json")).sort();
      return files.map((f) => {
        const fp = path.join(dir, f);
        const parsed = readJsonOptional(fp);
        return {
          name: String(parsed?.name ?? path.basename(f, ".json")),
          bytes: fs.statSync(fp).size,
        };
      });
    }
  }
  return [];
}

export function auditHostClientExposure(opts?: { geminiDir?: string }): HostExposureAudit {
  const geminiDir = opts?.geminiDir ?? path.join(os.homedir(), ".gemini");
  const cfgDir = path.join(geminiDir, "config");
  const mainMcpPath = path.join(cfgDir, "mcp_config.json");
  const appConfigPath = path.join(cfgDir, "config.json");

  const mainMcp = readJsonStrict(mainMcpPath)?.mcpServers ?? {};
  const appPlugins = readJsonStrict(appConfigPath)?.plugins ?? {};
  const servers: HostExposureServerSummary[] = [];

  const evaluateEntry = (
    serverId: string,
    raw: any,
    sourceFile: string,
    originType: "global" | "plugin",
    cacheCandidates: string[],
    pluginName?: string,
  ) => {
    const hostDisabled = Boolean(raw?.disabled);
    const enabledToolsFilter: string[] | null = Array.isArray(raw?.enabledTools)
      ? raw.enabledTools.map(String)
      : null;
    const disabledToolsSet = new Set<string>(
      Array.isArray(raw?.disabledTools) ? raw.disabledTools.map(String) : [],
    );

    const cached = inspectCacheForServer(geminiDir, cacheCandidates);
    let exposedTools: Array<{ name: string; bytes: number }> = [];

    if (!hostDisabled) {
      if (serverId === GATEWAY_SERVER_ID && cached.length === 0) {
        exposedTools = CODEMODE_EXPOSED_TOOLS.map((t) => ({
          name: t.name,
          bytes: Buffer.byteLength(JSON.stringify(t), "utf-8"),
        }));
      } else if (enabledToolsFilter !== null) {
        const allow = new Set(enabledToolsFilter);
        exposedTools = cached.filter((t) => allow.has(t.name) && !disabledToolsSet.has(t.name));
      } else {
        exposedTools = cached.filter((t) => !disabledToolsSet.has(t.name));
      }
    }

    const exposedSchemaBytes = exposedTools.reduce((acc, t) => acc + t.bytes, 0);
    const exposedPromptListingBytes =
      exposedTools.length > 0
        ? Buffer.byteLength(
            `# ${serverId}\nLazy:\n${exposedTools.map((t) => t.name).join("\n")}\n`,
            "utf-8",
          )
        : 0;

    servers.push({
      serverId,
      sourceFile,
      originType,
      ...(pluginName ? { pluginName } : {}),
      hostDisabled,
      enabledToolsFilter,
      totalToolsInCache: cached.length,
      exposedToolsCount: exposedTools.length,
      exposedSchemaBytes,
      exposedPromptListingBytes,
    });
  };

  for (const [name, raw] of Object.entries<any>(mainMcp)) {
    if (!raw || typeof raw !== "object") continue;
    evaluateEntry(name, raw, mainMcpPath, "global", [name]);
  }

  const pluginsDir = path.join(cfgDir, "plugins");
  if (fs.existsSync(pluginsDir)) {
    for (const pluginName of fs.readdirSync(pluginsDir).sort()) {
      if (appPlugins[pluginName]?.enabled === false) continue;
      const pMcpPath = path.join(pluginsDir, pluginName, "mcp_config.json");
      const pServers = readJsonStrict(pMcpPath)?.mcpServers;
      if (!pServers || typeof pServers !== "object") continue;
      for (const [srvName, raw] of Object.entries<any>(pServers)) {
        if (!raw || typeof raw !== "object") continue;
        evaluateEntry(
          `${pluginName}/${srvName}`,
          raw,
          pMcpPath,
          "plugin",
          [`${pluginName}_${srvName}`, srvName],
          pluginName,
        );
      }
    }
  }

  const exposedServers = servers.filter((s) => s.exposedToolsCount > 0);
  const exposedToolsCount = exposedServers.reduce((a, s) => a + s.exposedToolsCount, 0);
  const exposedSchemaBytes = exposedServers.reduce((a, s) => a + s.exposedSchemaBytes, 0);
  const exposedPromptIndexBytes = exposedServers.reduce((a, s) => a + s.exposedPromptListingBytes, 0);

  return {
    geminiDir,
    exposedServersCount: exposedServers.length,
    exposedServerNames: exposedServers.map((s) => s.serverId),
    exposedToolsCount,
    exposedSchemaBytes,
    exposedSchemaTokensEst: estimateTokensFromBytes(exposedSchemaBytes),
    exposedPromptIndexBytes,
    exposedPromptIndexTokensEst: estimateTokensFromBytes(exposedPromptIndexBytes),
    servers,
  };
}

interface BackupSnapshotManifest {
  appliedAt: string;
  gatewayRepoRoot: string;
  directPassthroughServers: string[];
  files: Array<{
    targetPath: string;
    backupFile: string;
    sha256Before: string;
  }>;
}

function sha256File(p: string): string {
  return crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex");
}

export function applyHostContextIsolation(opts: {
  geminiDir?: string;
  stateDir: string;
  gatewayRepoRoot: string;
  directPassthroughServers?: string[];
}): {
  before: HostExposureAudit;
  after: HostExposureAudit;
  manifestPath: string;
} {
  const geminiDir = opts.geminiDir ?? path.join(os.homedir(), ".gemini");
  const cfgDir = path.join(geminiDir, "config");
  const mainMcpPath = path.join(cfgDir, "mcp_config.json");
  const appConfigPath = path.join(cfgDir, "config.json");
  const manifestPath = path.join(opts.stateDir, "isolation-backup-manifest.json");
  const passthrough = new Set<string>([
    ...DEFAULT_DIRECT_PASSTHROUGH_PLUGINS,
    ...(opts.directPassthroughServers ?? []),
  ]);

  if (fs.existsSync(manifestPath)) {
    restoreHostContextIsolation({ geminiDir, stateDir: opts.stateDir });
  }

  // Phase 1: Parse & validate EVERY target JSON strictly BEFORE backing up or mutating anything
  const before = auditHostClientExposure({ geminiDir });
  const mainDoc = readJsonStrict(mainMcpPath) ?? { mcpServers: {} };
  const appConfigDoc = readJsonStrict(appConfigPath);
  const appPlugins = appConfigDoc?.plugins ?? {};

  const pluginTargets: Array<{ pluginName: string; path: string; doc: any }> = [];
  const pluginsDir = path.join(cfgDir, "plugins");
  if (fs.existsSync(pluginsDir)) {
    for (const pluginName of fs.readdirSync(pluginsDir).sort()) {
      if (appPlugins[pluginName]?.enabled === false) continue;
      const pMcpPath = path.join(pluginsDir, pluginName, "mcp_config.json");
      const pDoc = readJsonStrict(pMcpPath);
      if (pDoc?.mcpServers && typeof pDoc.mcpServers === "object") {
        pluginTargets.push({ pluginName, path: pMcpPath, doc: pDoc });
      }
    }
  }

  // Phase 2: Copy backups and persist isolation-backup-manifest.json atomically BEFORE mutating any target file!
  fs.mkdirSync(path.join(opts.stateDir, "backups"), { recursive: true });
  const backedUpFiles: BackupSnapshotManifest["files"] = [];
  const snapshotFile = (targetPath: string, tag: string) => {
    if (!fs.existsSync(targetPath)) return;
    const backupFile = path.join(opts.stateDir, "backups", `${tag}.bak.json`);
    fs.copyFileSync(targetPath, backupFile);
    const expectedSha = sha256File(targetPath);
    if (sha256File(backupFile) !== expectedSha) {
      throw new Error(`Backup verification failed for '${targetPath}'`);
    }
    backedUpFiles.push({
      targetPath,
      backupFile,
      sha256Before: expectedSha,
    });
  };

  snapshotFile(mainMcpPath, "global_mcp_config");
  for (const pt of pluginTargets) {
    snapshotFile(pt.path, `plugin_${pt.pluginName}_mcp_config`);
  }

  const manifest: BackupSnapshotManifest = {
    appliedAt: new Date().toISOString(),
    gatewayRepoRoot: opts.gatewayRepoRoot,
    directPassthroughServers: Array.from(passthrough),
    files: backedUpFiles,
  };
  writeFileAtomic(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

  // Phase 3: Apply mutations atomically (rolls back automatically if any write fails)
  try {
    mainDoc.mcpServers = mainDoc.mcpServers ?? {};
    for (const [name, srv] of Object.entries<any>(mainDoc.mcpServers)) {
      if (!srv || typeof srv !== "object" || name === GATEWAY_SERVER_ID) continue;
      if (passthrough.has(name)) {
        delete srv.disabled;
      } else {
        srv.disabled = true;
      }
    }

    mainDoc.mcpServers[GATEWAY_SERVER_ID] = {
      command: process.execPath,
      args: [path.join(opts.gatewayRepoRoot, "bin", "mcp-codemode.mjs"), "mcp"],
      tools: {
        search_capabilities: { eager: true },
        get_capability_details: { eager: true },
        execute: { eager: true },
        get_execution_status: { eager: true },
      },
    };
    writeFileAtomic(mainMcpPath, `${JSON.stringify(mainDoc, null, 2)}\n`);

    for (const pt of pluginTargets) {
      for (const [srvName, srv] of Object.entries<any>(pt.doc.mcpServers)) {
        if (!srv || typeof srv !== "object") continue;
        const qualified = `${pt.pluginName}/${srvName}`;
        if (passthrough.has(srvName) || passthrough.has(qualified) || passthrough.has(pt.pluginName)) {
          delete srv.enabledTools;
        } else {
          srv.enabledTools = [];
        }
      }
      writeFileAtomic(pt.path, `${JSON.stringify(pt.doc, null, 2)}\n`);
    }
  } catch (err) {
    restoreHostContextIsolation({ geminiDir, stateDir: opts.stateDir });
    throw err;
  }

  const after = auditHostClientExposure({ geminiDir });
  return { before, after, manifestPath };
}

export function enableDirectServerOverride(opts: {
  geminiDir?: string;
  stateDir: string;
  serverName: string;
  directEnabled: boolean;
}): HostExposureAudit {
  const geminiDir = opts.geminiDir ?? path.join(os.homedir(), ".gemini");
  const manifestPath = path.join(opts.stateDir, "isolation-backup-manifest.json");
  if (!fs.existsSync(manifestPath)) {
    throw new Error("Host Tool Context Isolation is not currently active. Run apply first.");
  }
  const manifest = readJsonStrict(manifestPath) as BackupSnapshotManifest;
  const passthrough = new Set(manifest.directPassthroughServers);
  if (opts.directEnabled) {
    passthrough.add(opts.serverName);
  } else {
    passthrough.delete(opts.serverName);
  }

  const res = applyHostContextIsolation({
    geminiDir,
    stateDir: opts.stateDir,
    gatewayRepoRoot: manifest.gatewayRepoRoot,
    directPassthroughServers: Array.from(passthrough),
  });
  return res.after;
}

export function restoreHostContextIsolation(opts: {
  geminiDir?: string;
  stateDir: string;
}): { restoredFilesCount: number } {
  const manifestPath = path.join(opts.stateDir, "isolation-backup-manifest.json");
  if (!fs.existsSync(manifestPath)) {
    return { restoredFilesCount: 0 };
  }
  const manifest = readJsonStrict(manifestPath) as BackupSnapshotManifest;

  // Pre-flight verification: ensure ALL backup files exist and match original SHA-256 BEFORE overwriting any target!
  for (const item of manifest.files) {
    if (!fs.existsSync(item.backupFile)) {
      throw new Error(
        `Missing backup file '${item.backupFile}' for '${item.targetPath}'. Keeping manifest intact.`,
      );
    }
    const backupSha = sha256File(item.backupFile);
    if (backupSha !== item.sha256Before) {
      throw new Error(
        `SHA-256 mismatch on backup '${item.backupFile}' (expected ${item.sha256Before}, got ${backupSha}). Refusing to overwrite '${item.targetPath}'.`,
      );
    }
  }

  let count = 0;
  for (const item of manifest.files) {
    const content = fs.readFileSync(item.backupFile, "utf-8");
    writeFileAtomic(item.targetPath, content);
    if (sha256File(item.targetPath) !== item.sha256Before) {
      throw new Error(`Post-restore SHA-256 mismatch on '${item.targetPath}'`);
    }
    count++;
  }

  fs.rmSync(manifestPath, { force: true });
  return { restoredFilesCount: count };
}
