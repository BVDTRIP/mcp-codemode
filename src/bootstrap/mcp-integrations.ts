import fs from "node:fs";
import path from "node:path";
import { ensureLocalServersConfig, resolveActiveServersConfigPath } from "./config-manager.ts";
import type { McpIntegrationSpec, McpIntegrationStatus } from "./types.ts";

export function loadIntegrationsCatalog(repoRoot: string): McpIntegrationSpec[] {
  const catalogPath = path.join(repoRoot, "config", "mcp-integrations.catalog.json");
  if (!fs.existsSync(catalogPath)) return [];
  const parsed = JSON.parse(fs.readFileSync(catalogPath, "utf-8")) as {
    integrations?: McpIntegrationSpec[];
  };
  return Array.isArray(parsed.integrations) ? parsed.integrations : [];
}

export function inspectMcpIntegrations(repoRoot: string): McpIntegrationStatus[] {
  const catalog = loadIntegrationsCatalog(repoRoot);
  const serversCfgPath = resolveActiveServersConfigPath(repoRoot);
  let enabledSet = new Set<string>(["codeops"]);
  if (fs.existsSync(serversCfgPath)) {
    try {
      const cfg = JSON.parse(fs.readFileSync(serversCfgPath, "utf-8")) as {
        activeProfile?: string;
        profiles?: Record<string, { enabledServers?: string[] }>;
      };
      const profileName = process.env.MCP_CODEMODE_PROFILE || cfg.activeProfile || "core";
      const list = cfg.profiles?.[profileName]?.enabledServers ?? [];
      enabledSet = new Set(list);
    } catch {
      // Keep default core set
    }
  }

  return catalog.map((item) => {
    const platformOk = item.platforms.includes(process.platform);
    const enabled = enabledSet.has(item.id);
    let authReady = true;
    let reason = item.tier === "core" ? "Built-in core provider (always available)." : "Optional integration.";

    if (item.auth.startsWith("env:")) {
      const envKey = item.auth.slice(4);
      authReady = Boolean(process.env[envKey]?.trim());
      if (!authReady) {
        reason = `Requires ${envKey} environment variable when enabled.`;
      }
    }
    if (!platformOk) {
      reason = `Unsupported on platform ${process.platform}.`;
    }

    return {
      id: item.id,
      name: item.name,
      tier: item.tier,
      enabled,
      available: platformOk,
      authReady,
      reason,
    };
  });
}

export function enableOptionalIntegrations(
  repoRoot: string,
  integrationIds: string[],
): { enabled: string[]; skipped: Array<{ id: string; reason: string }> } {
  const catalog = loadIntegrationsCatalog(repoRoot);
  const byId = new Map(catalog.map((i) => [i.id, i]));
  const enabled: string[] = [];
  const skipped: Array<{ id: string; reason: string }> = [];

  for (const id of integrationIds) {
    const spec = byId.get(id);
    if (!spec) {
      skipped.push({ id, reason: "Unknown integration ID in catalog." });
      continue;
    }
    if (!spec.platforms.includes(process.platform)) {
      skipped.push({ id, reason: `Not supported on ${process.platform}.` });
      continue;
    }
    enabled.push(id);
  }

  if (enabled.length > 0) {
    const res = ensureLocalServersConfig(repoRoot, { enableOptionalServers: enabled });
    const cfg = JSON.parse(fs.readFileSync(res.configPath, "utf-8")) as {
      customServers?: Record<string, unknown>;
    };
    cfg.customServers = cfg.customServers ?? {};
    let mutated = false;
    for (const id of enabled) {
      const spec = byId.get(id)!;
      if (spec.config && !cfg.customServers[id]) {
        cfg.customServers[id] = spec.config;
        mutated = true;
      }
    }
    if (mutated) {
      fs.writeFileSync(res.configPath, JSON.stringify(cfg, null, 2) + "\n", "utf-8");
    }
  }

  return { enabled, skipped };
}
