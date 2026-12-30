import fs from "node:fs";
import path from "node:path";
import { backupFileBeforeModify } from "./state-manager.ts";
import type { ConfigValidationResult } from "./types.ts";

export interface ParsedEnvFile {
  values: Record<string, string>;
  rawLines: string[];
}

export function parseEnvFile(content: string): ParsedEnvFile {
  const values: Record<string, string> = {};
  const rawLines = content.split(/\r?\n/);
  for (const line of rawLines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    let val = trimmed.slice(eqIdx + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    if (/^[A-Z0-9_]+$/i.test(key)) {
      values[key] = val;
    }
  }
  return { values, rawLines };
}

export function loadDotEnvIntoProcess(repoRoot: string): Record<string, string> {
  const envPath = path.join(repoRoot, ".env");
  if (!fs.existsSync(envPath)) return {};
  const parsed = parseEnvFile(fs.readFileSync(envPath, "utf-8"));
  for (const [k, v] of Object.entries(parsed.values)) {
    if (process.env[k] === undefined) {
      process.env[k] = v;
    }
  }
  return parsed.values;
}

export function ensureLocalEnvFile(
  repoRoot: string,
  overrides: Record<string, string> = {},
): { created: boolean; updated: boolean; envPath: string; backupPath?: string } {
  const envPath = path.join(repoRoot, ".env");
  const examplePath = path.join(repoRoot, ".env.example");

  if (!fs.existsSync(envPath)) {
    const base = fs.existsSync(examplePath)
      ? fs.readFileSync(examplePath, "utf-8")
      : "MCP_CODEMODE_PROFILE=core\nMCP_CODEMODE_AUTO_IMPORT_GEMINI=false\n";
    let content = base;
    for (const [k, v] of Object.entries(overrides)) {
      const activeRegex = new RegExp(`^#?\\s*${k}=.*$`, "m");
      if (activeRegex.test(content)) {
        content = content.replace(activeRegex, `${k}=${v}`);
      } else {
        content = content.trimEnd() + `\n${k}=${v}\n`;
      }
    }
    fs.writeFileSync(envPath, content, "utf-8");
    return { created: true, updated: false, envPath };
  }

  if (Object.keys(overrides).length === 0) {
    return { created: false, updated: false, envPath };
  }

  const existingContent = fs.readFileSync(envPath, "utf-8");
  const parsed = parseEnvFile(existingContent);
  let nextContent = existingContent;
  let changed = false;

  for (const [k, v] of Object.entries(overrides)) {
    if (parsed.values[k] === v) continue;
    const activeRegex = new RegExp(`^#?\\s*${k}=.*$`, "m");
    if (activeRegex.test(nextContent)) {
      nextContent = nextContent.replace(activeRegex, `${k}=${v}`);
    } else {
      nextContent = nextContent.trimEnd() + `\n${k}=${v}\n`;
    }
    changed = true;
  }

  if (!changed) {
    return { created: false, updated: false, envPath };
  }

  const backup = backupFileBeforeModify(repoRoot, envPath);
  fs.writeFileSync(envPath, nextContent, "utf-8");
  return { created: false, updated: true, envPath, backupPath: backup.backupPath };
}

export function ensureLocalServersConfig(
  repoRoot: string,
  opts?: { profile?: string; enableOptionalServers?: string[] },
): { created: boolean; updated: boolean; configPath: string; backupPath?: string } {
  const localPath = path.join(repoRoot, "config", "servers.local.json");
  const legacyPath = path.join(repoRoot, "config", "servers.json");
  const examplePath = path.join(repoRoot, "config", "servers.example.json");

  fs.mkdirSync(path.dirname(localPath), { recursive: true });

  if (!fs.existsSync(localPath)) {
    const sourcePath = fs.existsSync(legacyPath) ? legacyPath : examplePath;
    const baseCfg = JSON.parse(fs.readFileSync(sourcePath, "utf-8")) as {
      activeProfile?: string;
      profiles?: Record<string, { description?: string; enabledServers?: string[] }>;
      serverEnrichments?: Record<string, unknown>;
      customServers?: Record<string, unknown>;
    };
    if (opts?.profile && baseCfg.profiles?.[opts.profile]) {
      baseCfg.activeProfile = opts.profile;
    }
    if (opts?.enableOptionalServers?.length) {
      const targetProfile = baseCfg.activeProfile ?? "core";
      const profile = baseCfg.profiles?.[targetProfile];
      if (profile) {
        const merged = new Set(profile.enabledServers ?? []);
        for (const id of opts.enableOptionalServers) merged.add(id);
        profile.enabledServers = Array.from(merged);
      }
    }
    fs.writeFileSync(localPath, JSON.stringify(baseCfg, null, 2) + "\n", "utf-8");
    return { created: true, updated: false, configPath: localPath };
  }

  // Never overwrite existing local config unless explicit optional servers need additive merge
  if (!opts?.enableOptionalServers?.length) {
    return { created: false, updated: false, configPath: localPath };
  }

  const existing = JSON.parse(fs.readFileSync(localPath, "utf-8")) as {
    activeProfile?: string;
    profiles?: Record<string, { description?: string; enabledServers?: string[] }>;
  };
  const targetProfile = opts.profile ?? existing.activeProfile ?? "core";
  const profile = existing.profiles?.[targetProfile];
  if (!profile) {
    return { created: false, updated: false, configPath: localPath };
  }
  const before = new Set(profile.enabledServers ?? []);
  let changed = false;
  for (const id of opts.enableOptionalServers) {
    if (!before.has(id)) {
      before.add(id);
      changed = true;
    }
  }
  if (!changed) {
    return { created: false, updated: false, configPath: localPath };
  }

  const backup = backupFileBeforeModify(repoRoot, localPath);
  profile.enabledServers = Array.from(before);
  fs.writeFileSync(localPath, JSON.stringify(existing, null, 2) + "\n", "utf-8");
  return { created: false, updated: true, configPath: localPath, backupPath: backup.backupPath };
}

export function resolveActiveServersConfigPath(repoRoot: string): string {
  const candidates = [
    path.join(repoRoot, "config", "servers.local.json"),
    path.join(repoRoot, "config", "servers.json"),
    path.join(repoRoot, "config", "servers.example.json"),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return candidates[candidates.length - 1];
}

export function validateConfiguration(repoRoot: string): ConfigValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const envPath = path.join(repoRoot, ".env");
  const serversConfigPath = resolveActiveServersConfigPath(repoRoot);
  const policiesConfigPath = fs.existsSync(path.join(repoRoot, "config", "policies.local.json"))
    ? path.join(repoRoot, "config", "policies.local.json")
    : path.join(repoRoot, "config", "policies.json");

  let envValues: Record<string, string> = {};
  if (fs.existsSync(envPath)) {
    envValues = parseEnvFile(fs.readFileSync(envPath, "utf-8")).values;
  } else {
    warnings.push("Local .env not found; using built-in defaults.");
  }

  let activeProfile = envValues.MCP_CODEMODE_PROFILE || process.env.MCP_CODEMODE_PROFILE || "core";

  if (!fs.existsSync(serversConfigPath)) {
    errors.push(`Servers configuration not found: ${serversConfigPath}`);
  } else {
    try {
      const cfg = JSON.parse(fs.readFileSync(serversConfigPath, "utf-8")) as {
        activeProfile?: string;
        profiles?: Record<string, { enabledServers?: string[] }>;
      };
      if (!cfg.profiles || typeof cfg.profiles !== "object" || Object.keys(cfg.profiles).length === 0) {
        errors.push(`Invalid servers config (${serversConfigPath}): missing 'profiles' map.`);
      } else {
        activeProfile =
          envValues.MCP_CODEMODE_PROFILE ||
          process.env.MCP_CODEMODE_PROFILE ||
          cfg.activeProfile ||
          "core";
        if (!cfg.profiles[activeProfile]) {
          errors.push(
            `Active profile '${activeProfile}' does not exist in ${serversConfigPath} (available: ${Object.keys(cfg.profiles).join(", ")}).`,
          );
        }
      }
    } catch (err) {
      errors.push(`Malformed JSON in ${serversConfigPath}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  if (!fs.existsSync(policiesConfigPath)) {
    errors.push(`Policies configuration not found: ${policiesConfigPath}`);
  } else {
    try {
      const pol = JSON.parse(fs.readFileSync(policiesConfigPath, "utf-8")) as {
        defaultAction?: string;
      };
      if (!pol.defaultAction || !["allow", "require_confirmation", "deny"].includes(pol.defaultAction)) {
        errors.push(`Invalid defaultAction in ${policiesConfigPath}.`);
      }
    } catch (err) {
      errors.push(`Malformed JSON in ${policiesConfigPath}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const positiveIntVars = [
    "CODEMODE_WORKERD_CPU_MS",
    "CODEMODE_WORKERD_SUBREQUESTS",
    "CODEMODE_MAX_RESULT_BYTES",
    "CODEMODE_DAEMON_PORT",
  ];
  for (const name of positiveIntVars) {
    const raw = envValues[name];
    if (raw !== undefined && raw !== "") {
      const parsed = Number.parseInt(raw, 10);
      if (!Number.isFinite(parsed) || parsed <= 0) {
        errors.push(`Environment variable ${name} must be a positive integer (got '${raw}').`);
      }
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    envPath,
    serversConfigPath,
    policiesConfigPath,
    activeProfile,
  };
}
