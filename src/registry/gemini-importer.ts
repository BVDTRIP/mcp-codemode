import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  DEFAULT_DIRECT_PASSTHROUGH_PLUGINS,
  GATEWAY_SERVER_ID,
} from "../isolation/host-isolation-manager.ts";
import type { RawMcpTool } from "../connection/connection-manager.ts";
import type {
  RiskClass,
  ServerConnectionConfig,
  ServerRecord,
  TransportKind,
} from "../types.ts";
import type { EnrichmentSeed, McpRegistry } from "./sqlite-registry.ts";

export const DEFAULT_SAFE_INHERIT_ENV = [
  "PATH",
  "Path",
  "PATHEXT",
  "COMSPEC",
  "ComSpec",
  "SystemRoot",
  "WINDIR",
  "TEMP",
  "TMP",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "HOME",
  "APPDATA",
  "LOCALAPPDATA",
  "NODE_ENV",
  "NODE_OPTIONS",
];

export const DEFAULT_IGNORED_ORPHAN_CACHES = [
  "9router-sidecar",
  "capwiki",
  "chrome_devtools",
  "instagram-mcp",
  "magnitude-subagent_magnitude-subagent",
];

export interface GeminiImportOptions {
  geminiDir?: string;
  pilotServers?: string[];
  serverEnrichments?: Record<string, EnrichmentSeed>;
  customServers?: Record<string, Partial<ServerConnectionConfig>>;
  ignoredOrphanCaches?: string[];
  excludePlugins?: readonly string[];
}

export interface ImportSummary {
  serversImported: number;
  toolsImported: number;
  liveReadyServers: string[];
  coldSnapshotServers: string[];
}

function readJsonSafe(filePath: string): any | null {
  if (!fs.existsSync(filePath)) return null;
  try {
    const raw = fs.readFileSync(filePath, "utf-8").replace(/^\uFEFF/, "");
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function inferCategory(serverId: string): string {
  const s = serverId.toLowerCase();
  if (s.includes("craft")) return "creative-craft-suite";
  if (s.includes("video") || s.includes("film")) return "video-production";
  if (s.includes("rhyme") || s.includes("music") || s.includes("sound")) return "music-and-audio";
  if (s.includes("chrome") || s.includes("puppeteer") || s.includes("browser")) return "browser-automation";
  if (s.includes("git") || s.includes("rust") || s.includes("fast") || s.includes("rea")) return "developer-tools";
  if (s.includes("context7") || s.includes("docs") || s.includes("wiki") || s.includes("notebook")) return "knowledge-and-docs";
  if (s.includes("cloudflare") || s.includes("mongo") || s.includes("redis")) return "cloud-and-data";
  return "general";
}

function getGeminiSourceMetadata(
  config: ServerConnectionConfig,
  geminiDir: string,
  registryServerId: string,
): { sourceClient: string; sourceFile?: string; pluginId?: string; sourceServerId: string } {
  const origin = config.originSource;
  const pluginId = origin.startsWith("gemini:plugin:") ? origin.slice("gemini:plugin:".length) : undefined;
  let candidate: string | undefined;
  if (origin === "gemini:mcp_config.json") {
    candidate = path.join(geminiDir, "config", "mcp_config.json");
  } else if (pluginId && config.pluginRoot) {
    candidate = path.join(config.pluginRoot, "mcp_config.json");
  } else if (origin.startsWith("gemini:") && origin.slice("gemini:".length).endsWith(".json")) {
    candidate = path.join(geminiDir, "config", origin.slice("gemini:".length));
  } else if (origin === "operator:servers.json") {
    candidate = path.join(geminiDir, "config", "servers.json");
  }
  return {
    sourceClient: "gemini",
    ...(candidate && fs.existsSync(candidate) ? { sourceFile: candidate } : {}),
    ...(pluginId ? { pluginId } : {}),
    sourceServerId: config.displayName?.split("/").at(-1) ?? registryServerId,
  };
}

function loadCachedToolsFromDir(dirPath: string): RawMcpTool[] {
  if (!fs.existsSync(dirPath) || !fs.statSync(dirPath).isDirectory()) return [];
  const entries = fs.readdirSync(dirPath).filter((f) => f.endsWith(".json")).sort();
  const tools: RawMcpTool[] = [];
  for (const file of entries) {
    const data = readJsonSafe(path.join(dirPath, file));
    if (!data || typeof data !== "object") continue;
    const name = data.name || path.basename(file, ".json");
    const inputSchema = data.parameters || data.inputSchema || { type: "object", properties: {} };
    tools.push({
      name: String(name),
      description: typeof data.description === "string" ? data.description : "",
      inputSchema,
      ...(data.outputSchema ? { outputSchema: data.outputSchema } : {}),
    });
  }
  return tools;
}

export function discoverGeminiServerConfigs(
  options: GeminiImportOptions = {},
): Map<string, { config: ServerConnectionConfig; cacheCandidates: string[] }> {
  const geminiDir = options.geminiDir ?? path.join(os.homedir(), ".gemini");
  const cfgDir = path.join(geminiDir, "config");
  const discovered = new Map<string, { config: ServerConnectionConfig; cacheCandidates: string[] }>();

  // 1. Main mcp_config.json
  const mainMcp = readJsonSafe(path.join(cfgDir, "mcp_config.json"))?.mcpServers ?? {};
  for (const [name, raw] of Object.entries<any>(mainMcp)) {
    if (!raw || typeof raw !== "object" || name === GATEWAY_SERVER_ID) continue;
    const transport: TransportKind = raw.command ? "stdio" : raw.url || raw.serverUrl ? "streamable-http" : "unknown";
    discovered.set(name, {
      config: {
        serverId: name,
        transport,
        command: raw.command,
        args: Array.isArray(raw.args) ? raw.args : undefined,
        cwd: raw.cwd,
        env: raw.env,
        inheritEnv: Array.isArray(raw.inheritEnv) ? raw.inheritEnv : [...DEFAULT_SAFE_INHERIT_ENV],
        url: raw.url || raw.serverUrl,
        headers: raw.headers,
        timeoutMs: typeof raw.timeout === "number" ? raw.timeout : undefined,
        disabled: Boolean(raw.disabled),
        originSource: "gemini:mcp_config.json",
        authMode: raw.oauth ? "oauth2" : raw.env ? "env" : "none",
      },
      cacheCandidates: [name],
    });
  }

  // 2. Plugins plugins/*/mcp_config.json
  const appPlugins = readJsonSafe(path.join(cfgDir, "config.json"))?.plugins ?? {};
  const excludedPlugins = new Set(
    options.excludePlugins ?? DEFAULT_DIRECT_PASSTHROUGH_PLUGINS,
  );
  const pluginsDir = path.join(cfgDir, "plugins");
  if (fs.existsSync(pluginsDir)) {
    for (const pluginName of fs.readdirSync(pluginsDir).sort()) {
      if (excludedPlugins.has(pluginName)) continue;
      const pluginRoot = path.join(pluginsDir, pluginName);
      const pluginMcpFile = path.join(pluginRoot, "mcp_config.json");
      const rawPluginMcp = readJsonSafe(pluginMcpFile)?.mcpServers;
      if (!rawPluginMcp || typeof rawPluginMcp !== "object") continue;
      const pluginEnabled = appPlugins[pluginName]?.enabled !== false;
      for (const [srvName, raw] of Object.entries<any>(rawPluginMcp)) {
        if (!raw || typeof raw !== "object") continue;
        const serverId = discovered.has(srvName) ? `${pluginName}-${srvName}` : srvName;
        const transport: TransportKind = raw.command ? "stdio" : raw.url || raw.serverUrl ? "streamable-http" : "unknown";
        discovered.set(serverId, {
          config: {
            serverId,
            displayName: `${pluginName}/${srvName}`,
            transport,
            command: raw.command,
            args: Array.isArray(raw.args) ? raw.args : undefined,
            cwd: raw.cwd,
            env: raw.env,
            inheritEnv: Array.isArray(raw.inheritEnv) ? raw.inheritEnv : [...DEFAULT_SAFE_INHERIT_ENV],
            url: raw.url || raw.serverUrl,
            headers: raw.headers,
            pluginRoot,
            disabled: !pluginEnabled || Boolean(raw.disabled),
            originSource: `gemini:plugin:${pluginName}`,
            authMode: raw.oauth ? "oauth2" : raw.headers ? "headers" : "none",
          },
          cacheCandidates: [`${pluginName}_${srvName}`, srvName],
        });
      }
    }
  }

  // 3. Archives (mcp_config.archive.json & mcp_config.craft_archive.json)
  for (const archName of ["mcp_config.archive.json", "mcp_config.craft_archive.json"]) {
    const archData = readJsonSafe(path.join(cfgDir, archName));
    if (!archData || typeof archData !== "object") continue;
    const entries = archData.mcpServers ?? archData;
    for (const [name, raw] of Object.entries<any>(entries)) {
      if (!raw || typeof raw !== "object" || discovered.has(name)) continue;
      const transport: TransportKind = raw.command ? "stdio" : raw.url || raw.serverUrl ? "streamable-http" : "unknown";
      discovered.set(name, {
        config: {
          serverId: name,
          transport,
          command: raw.command,
          args: Array.isArray(raw.args) ? raw.args : undefined,
          cwd: raw.cwd,
          env: raw.env,
          inheritEnv: Array.isArray(raw.inheritEnv) ? raw.inheritEnv : [...DEFAULT_SAFE_INHERIT_ENV],
          url: raw.url || raw.serverUrl,
          headers: raw.headers,
          disabled: Boolean(raw.disabled),
          originSource: `gemini:${archName}`,
          authMode: raw.env ? "env" : "none",
        },
        cacheCandidates: [name],
      });
    }
  }

  // 4. Custom operator overrides from config/servers.json
  for (const [name, custom] of Object.entries(options.customServers ?? {})) {
    if (!custom) continue;
    const prev = discovered.get(name)?.config;
    discovered.set(name, {
      config: {
        serverId: name,
        transport: custom.transport ?? prev?.transport ?? "stdio",
        command: custom.command ?? prev?.command,
        args: custom.args ?? prev?.args,
        cwd: custom.cwd ?? prev?.cwd,
        env: custom.env ?? prev?.env,
        inheritEnv: custom.inheritEnv ?? prev?.inheritEnv ?? [...DEFAULT_SAFE_INHERIT_ENV],
        url: custom.url ?? prev?.url,
        headers: custom.headers ?? prev?.headers,
        pluginRoot: custom.pluginRoot ?? prev?.pluginRoot,
        timeoutMs: custom.timeoutMs ?? prev?.timeoutMs,
        prerequisitePorts: custom.prerequisitePorts ?? prev?.prerequisitePorts,
        disabled: custom.disabled ?? prev?.disabled ?? false,
        originSource: custom.originSource ?? prev?.originSource ?? "operator:servers.json",
        authMode: custom.authMode ?? prev?.authMode ?? "none",
      },
      cacheCandidates: discovered.get(name)?.cacheCandidates ?? [name],
    });
  }

  return discovered;
}

export function importGeminiEcosystem(
  registry: McpRegistry,
  options: GeminiImportOptions = {},
): ImportSummary {
  const geminiDir = options.geminiDir ?? path.join(os.homedir(), ".gemini");
  const hotCacheRoot = path.join(geminiDir, "antigravity", "mcp");
  const coldCacheRoot = path.join(geminiDir, "antigravity", "mcp_cold");
  const pilotSet = new Set(options.pilotServers ?? []);
  const enrichments = options.serverEnrichments ?? {};

  const discovered = discoverGeminiServerConfigs(options);
  const claimedCacheDirs = new Set<string>();

  let serversImported = 0;
  let toolsImported = 0;
  const liveReadyServers: string[] = [];
  const coldSnapshotServers: string[] = [];

  for (const [serverId, entry] of discovered.entries()) {
    const enrich = enrichments[serverId] ?? {};
    let cachedTools: RawMcpTool[] = [];
    for (const cand of entry.cacheCandidates) {
      const hotDir = path.join(hotCacheRoot, cand);
      const coldDir = path.join(coldCacheRoot, cand);
      if (fs.existsSync(hotDir)) {
        cachedTools = loadCachedToolsFromDir(hotDir);
        claimedCacheDirs.add(cand);
        break;
      }
      if (fs.existsSync(coldDir)) {
        cachedTools = loadCachedToolsFromDir(coldDir);
        claimedCacheDirs.add(cand);
        break;
      }
    }

    const isPilot = pilotSet.has(serverId);
    const serverRec: ServerRecord = {
      ...entry.config,
      timeoutMs: enrich.timeoutMs ?? entry.config.timeoutMs,
      prerequisitePorts: enrich.prerequisitePorts ?? entry.config.prerequisitePorts,
      state: isPilot ? "REGISTERED" : "COLD_ONLY",
      toolCount: cachedTools.length,
    };
    registry.upsertServer(serverRec);
    serversImported++;

    if (isPilot) liveReadyServers.push(serverId);
    else coldSnapshotServers.push(serverId);

    if (cachedTools.length > 0) {
      registry.upsertCapabilities(serverId, cachedTools, "CACHE_SNAPSHOT", {
        serverName: entry.config.displayName ?? serverId,
        ...getGeminiSourceMetadata(entry.config, geminiDir, serverId),
        enrichment: {
          category: enrich.category ?? inferCategory(serverId),
          tags: enrich.tags ?? [],
          riskClass: (enrich.riskClass as RiskClass) ?? "read_only",
          authMode: entry.config.authMode ?? "none",
          prerequisitePorts: serverRec.prerequisitePorts ?? [],
          envRequired: Object.keys(entry.config.env ?? {}),
          enabledInPilot: isPilot,
          timeoutMs: serverRec.timeoutMs ?? 30_000,
          rateLimitPerMin: enrich.rateLimitPerMin ?? 90,
        },
      });
      toolsImported += cachedTools.length;
    }
  }

  // 5. Purge known duplicate/stale orphan schema caches, then index valid orphan caches
  const ignoredOrphans = new Set(options.ignoredOrphanCaches ?? DEFAULT_IGNORED_ORPHAN_CACHES);
  for (const orphanId of ignoredOrphans) {
    if (!discovered.has(orphanId)) {
      registry.deleteServer(orphanId);
    }
  }

  for (const cacheRoot of [hotCacheRoot, coldCacheRoot]) {
    if (!fs.existsSync(cacheRoot)) continue;
    for (const folder of fs.readdirSync(cacheRoot).sort()) {
      if (
        folder === GATEWAY_SERVER_ID ||
        ignoredOrphans.has(folder) ||
        claimedCacheDirs.has(folder) ||
        discovered.has(folder)
      ) {
        continue;
      }
      const fullDir = path.join(cacheRoot, folder);
      if (!fs.statSync(fullDir).isDirectory()) continue;
      const tools = loadCachedToolsFromDir(fullDir);
      if (tools.length === 0) continue;
      claimedCacheDirs.add(folder);

      registry.upsertServer({
        serverId: folder,
        transport: "unknown",
        originSource: "gemini:orphan_schema_cache",
        verificationClass: "MISSING_INFO",
        state: "COLD_ONLY",
        toolCount: tools.length,
      });
      serversImported++;
      coldSnapshotServers.push(folder);

      registry.upsertCapabilities(folder, tools, "CACHE_SNAPSHOT", {
        serverName: folder,
        sourceClient: "gemini",
        sourceServerId: folder,
        enrichment: {
          category: inferCategory(folder),
          tags: ["orphan-cache"],
          riskClass: "read_only",
          authMode: "unknown",
          prerequisitePorts: [],
          envRequired: [],
          enabledInPilot: false,
          timeoutMs: 30_000,
          rateLimitPerMin: 60,
        },
      });
      toolsImported += tools.length;
    }
  }

  return {
    serversImported,
    toolsImported,
    liveReadyServers,
    coldSnapshotServers,
  };
}
