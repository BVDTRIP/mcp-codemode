import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { toSourceScopedServerId } from "./identifiers.ts";
import { DEFAULT_SAFE_INHERIT_ENV } from "./gemini-importer.ts";
import type { McpRegistry } from "./sqlite-registry.ts";
import type { ServerConnectionConfig } from "../types.ts";

export interface LuImportOptions {
  registry: McpRegistry;
  storeBackupPath?: string;
  enabledServers?: Set<string>;
}

export interface LuImportResult {
  imported: number;
  skippedAuth: string[];
  serverConfigs: ServerConnectionConfig[];
}

interface ParsedLuEntry {
  rawId: string;
  displayName: string;
  cfg: Record<string, unknown>;
}

function defaultLuStoreBackupPath(): string {
  return path.join(os.homedir(), "AppData", "Roaming", "Locally Uncensored", "store_backup.json");
}

function extractLuEntries(rawValue: unknown): ParsedLuEntry[] {
  let value: unknown = rawValue;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return [];
    }
  }
  if (!value || typeof value !== "object") return [];

  // Format A: Zustand persist { state: { servers: [...] } }
  if (!Array.isArray(value) && "state" in value) {
    const state = (value as Record<string, unknown>).state;
    if (state && typeof state === "object" && !Array.isArray(state) && Array.isArray((state as Record<string, unknown>).servers)) {
      const out: ParsedLuEntry[] = [];
      for (const item of (state as Record<string, unknown>).servers as unknown[]) {
        if (!item || typeof item !== "object" || Array.isArray(item)) continue;
        const rec = item as Record<string, unknown>;
        const rawId = typeof rec.id === "string" && rec.id.trim() ? rec.id.trim() : typeof rec.name === "string" ? rec.name.trim() : "";
        if (!rawId) continue;
        const displayName = typeof rec.name === "string" && rec.name.trim() ? rec.name.trim() : rawId;
        out.push({ rawId, displayName, cfg: rec });
      }
      return out;
    }
  }

  // Format B: Direct map { [serverId]: { transport, ... } }
  if (!Array.isArray(value)) {
    const out: ParsedLuEntry[] = [];
    for (const [rawId, rawCfg] of Object.entries(value as Record<string, unknown>)) {
      if (!rawCfg || typeof rawCfg !== "object" || Array.isArray(rawCfg)) continue;
      const rec = rawCfg as Record<string, unknown>;
      const displayName = typeof rec.name === "string" && rec.name.trim() ? rec.name.trim() : rawId;
      out.push({ rawId, displayName, cfg: rec });
    }
    return out;
  }

  return [];
}

export function importLuEcosystem(opts: LuImportOptions): LuImportResult {
  const { registry, enabledServers } = opts;
  const resolvedPath = opts.storeBackupPath ?? defaultLuStoreBackupPath();
  const skippedAuth: string[] = [];
  const serverConfigs: ServerConnectionConfig[] = [];
  let imported = 0;

  if (!resolvedPath || !fs.existsSync(resolvedPath)) {
    return { imported: 0, skippedAuth: [], serverConfigs: [] };
  }

  let store: unknown;
  try {
    store = JSON.parse(fs.readFileSync(resolvedPath, "utf-8"));
  } catch {
    return { imported: 0, skippedAuth: [], serverConfigs: [] };
  }

  const rawMcpServers =
    store && typeof store === "object" && !Array.isArray(store) && "locally-uncensored-mcp-servers" in store
      ? (store as Record<string, unknown>)["locally-uncensored-mcp-servers"]
      : null;

  const entries = extractLuEntries(rawMcpServers);
  for (const { rawId, displayName, cfg } of entries) {
    if (rawId.toLowerCase() === "codemode" || displayName.toLowerCase() === "codemode") continue;

    const rawTransport = typeof cfg.transport === "string" ? cfg.transport : typeof cfg.type === "string" ? cfg.type : undefined;
    const url = typeof cfg.url === "string" && cfg.url.trim() ? cfg.url.trim() : undefined;
    const command = typeof cfg.command === "string" && cfg.command.trim() ? cfg.command.trim() : undefined;
    const transport: "stdio" | "streamable-http" =
      rawTransport === "http" || rawTransport === "streamable-http" || (!command && Boolean(url))
        ? "streamable-http"
        : "stdio";

    const args = Array.isArray(cfg.args) ? (cfg.args as unknown[]).filter((a): a is string => typeof a === "string") : undefined;
    const env =
      cfg.env && typeof cfg.env === "object" && !Array.isArray(cfg.env)
        ? (Object.fromEntries(Object.entries(cfg.env as Record<string, unknown>).filter(([, v]) => typeof v === "string")) as Record<string, string>)
        : undefined;
    const headers =
      cfg.headers && typeof cfg.headers === "object" && !Array.isArray(cfg.headers)
        ? (Object.fromEntries(Object.entries(cfg.headers as Record<string, unknown>).filter(([, v]) => typeof v === "string")) as Record<string, string>)
        : undefined;

    const hasAuth =
      cfg.hasAuth === true ||
      Boolean(headers && Object.keys(headers).some((k) => /auth|token|key|secret|bearer/i.test(k))) ||
      Boolean(
        env &&
          Object.entries(env).some(
            ([k, v]) =>
              v.length > 0 && (/token|key|secret|password|auth/i.test(k) || /token|key|secret|password/i.test(v)),
          ),
      );

    if (hasAuth) {
      skippedAuth.push(rawId);
      continue;
    }

    const disabled = cfg.enabled === false || cfg.disabled === true;
    const serverId = toSourceScopedServerId("lu", "user", rawId);
    const config: ServerConnectionConfig = {
      serverId,
      displayName,
      transport,
      ...(command ? { command } : {}),
      ...(args ? { args } : {}),
      ...(url ? { url } : {}),
      ...(env ? { env } : {}),
      inheritEnv: [...DEFAULT_SAFE_INHERIT_ENV],
      ...(headers ? { headers } : {}),
      defaultCategory: "locally-uncensored",
      sourceClient: "locally-uncensored",
      sourceFile: resolvedPath,
      sourceServerId: rawId,
      originSource: "locally-uncensored:store-backup",
      disabled,
      verificationClass: "PRESENT_UNVERIFIED",
      authMode: "none",
    };

    serverConfigs.push(config);
    registry.upsertServer({
      ...config,
      state: "COLD_ONLY",
      toolCount: 0,
      verificationClass: "PRESENT_UNVERIFIED",
    });
    if (!disabled && enabledServers) {
      enabledServers.add(serverId);
    }
    imported += 1;
  }

  return { imported, skippedAuth, serverConfigs };
}
