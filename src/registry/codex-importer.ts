import fs from "node:fs";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { parse as parseToml } from "@iarna/toml";
import type { McpRegistry } from "./sqlite-registry.js";
import { toSourceScopedServerId } from "./identifiers.js";
import type { ServerConnectionConfig, ServerRecord, TransportKind } from "../types.js";
import { redactText } from "../security/redactor.js";

export interface CodexDirectException {
  sourceClient: "codex";
  sourceServerId: string;
  pluginId?: string;
  reason: string;
}

export interface CodexImporterOptions {
  codexDir?: string;
  configPath?: string;
  projectDir?: string;
  parityManifestPath?: string;
  hostEnvironment?: NodeJS.ProcessEnv;
  directExceptions?: CodexDirectException[];
  includeDisabled?: boolean;
  includeDisabledPlugins?: boolean;
  ignoreStaleParityBaseline?: boolean;
}

export interface CodexUnresolvedEntry {
  sourceServerId?: string;
  pluginId?: string;
  sourceFile?: string;
  reason: string;
}

export interface CodexServerDefinition {
  registryServerId: string;
  sourceScope: string;
  sourceServerId: string;
  sourceFile: string;
  pluginId?: string;
  config: ServerConnectionConfig;
  enabled: boolean;
  gatewayEligible: boolean;
  directExceptionReason?: string;
  unresolvedReasons: string[];
}

export type CodexParityBaselineStatus = "FRESH" | "STALE" | "MISSING" | "INVALID" | "EXPLICIT";

export interface CodexDiscoveryResult {
  definitions: CodexServerDefinition[];
  unresolved: CodexUnresolvedEntry[];
  skippedDisabled: string[];
  activePluginCount: number;
  pluginMcpServerCount: number;
  profileScopedServerCount: number;
  projectConfigDetected: boolean;
  configPath: string;
  parityBaselineStatus: CodexParityBaselineStatus;
  parityBaselineWarnings: string[];
  effectiveConfigStatus: "USER_LEVEL_ONLY";
  configLayerCoverage: string[];
  unresolvedConfigLayers: string[];
}

export interface CodexImportResult {
  configs: CodexServerDefinition[];
  summary: {
    importedCount: number;
    userConfigServerCount: number;
    pluginServerCount: number;
    gatewayEligibleCount: number;
    directPreservedCount: number;
    unresolvedCount: number;
    skippedDisabled: string[];
    unresolved: CodexUnresolvedEntry[];
    profileScopedServerCount: number;
    projectConfigDetected: boolean;
    parityBaselineStatus: CodexParityBaselineStatus;
    parityBaselineWarnings: string[];
    effectiveConfigStatus: "USER_LEVEL_ONLY";
    configLayerCoverage: string[];
    unresolvedConfigLayers: string[];
  };
}

type PlainObject = Record<string, unknown>;

function isObject(value: unknown): value is PlainObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

function asStringArray(value: unknown, label: string, unresolved: string[]): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    unresolved.push(`${label} must be an array of strings`);
    return undefined;
  }
  return value as string[];
}

function positiveSecondsToMs(value: unknown, label: string, unresolved: string[]): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    unresolved.push(`${label} must be a positive number`);
    return undefined;
  }
  return Math.round(value * 1000);
}

function resolveString(
  input: string,
  context: { codexDir: string; pluginRoot?: string; hostEnvironment: NodeJS.ProcessEnv },
): { value: string; missing: string[] } {
  const missing = new Set<string>();
  const macros: Record<string, string> = {
    CODEX_HOME: context.codexDir,
    HOME: os.homedir(),
    USERPROFILE: context.hostEnvironment.USERPROFILE ?? os.homedir(),
  };
  if (context.pluginRoot) macros.PLUGIN_ROOT = context.pluginRoot;

  let value = input.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (match, name: string) => {
    if (macros[name] !== undefined) return macros[name];
    const envValue = context.hostEnvironment[name];
    if (typeof envValue === "string") return envValue;
    missing.add(name);
    return match;
  });
  value = value.replace(/%([A-Za-z_][A-Za-z0-9_]*)%/g, (match, name: string) => {
    const envValue = context.hostEnvironment[name];
    if (typeof envValue === "string") return envValue;
    missing.add(name);
    return match;
  });
  return { value, missing: [...missing] };
}

function resolveStringMap(
  value: unknown,
  label: string,
  context: { codexDir: string; pluginRoot?: string; hostEnvironment: NodeJS.ProcessEnv },
  unresolved: string[],
): Record<string, string> | undefined {
  if (value === undefined) return undefined;
  if (!isObject(value)) {
    unresolved.push(`${label} must be a string map`);
    return undefined;
  }
  const output: Record<string, string> = {};
  for (const [key, raw] of Object.entries(value)) {
    if (typeof raw !== "string") {
      unresolved.push(`${label}.${key} must be a string`);
      continue;
    }
    const resolved = resolveString(raw, context);
    output[key] = resolved.value;
    for (const name of resolved.missing) unresolved.push(`${label}.${key} references unavailable environment variable ${name}`);
  }
  return output;
}

function resolveEnvVars(
  value: unknown,
  hostEnvironment: NodeJS.ProcessEnv,
  unresolved: string[],
): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    unresolved.push("env_vars must be an array");
    return undefined;
  }
  const names: string[] = [];
  for (const item of value) {
    let name: string | undefined;
    let source = "local";
    if (typeof item === "string") {
      name = item;
    } else if (isObject(item)) {
      name = asString(item.name);
      source = asString(item.source) ?? "local";
    }
    if (!name) {
      unresolved.push("env_vars contains an entry without a valid name");
      continue;
    }
    if (source !== "local") {
      unresolved.push(`env_vars entry ${name} uses unsupported ${source} environment source`);
      continue;
    }
    names.push(name);
    if (typeof hostEnvironment[name] !== "string") {
      unresolved.push(`env_vars references unavailable local environment variable ${name}`);
    }
  }
  return [...new Set(names)];
}

function resolveHeaders(
  raw: PlainObject,
  context: { codexDir: string; pluginRoot?: string; hostEnvironment: NodeJS.ProcessEnv },
  unresolved: string[],
): Record<string, string> | undefined {
  const headers: Record<string, string> = {};
  const literalHeaders = resolveStringMap(raw.http_headers ?? raw.headers, "http_headers", context, unresolved);
  Object.assign(headers, literalHeaders ?? {});

  if (raw.env_http_headers !== undefined) {
    if (!isObject(raw.env_http_headers)) {
      unresolved.push("env_http_headers must be a string map");
    } else {
      for (const [headerName, envNameValue] of Object.entries(raw.env_http_headers)) {
        const envName = asString(envNameValue);
        if (!envName) {
          unresolved.push(`env_http_headers.${headerName} must name an environment variable`);
          continue;
        }
        const value = context.hostEnvironment[envName];
        if (typeof value !== "string") {
          unresolved.push(`env_http_headers.${headerName} references unavailable environment variable ${envName}`);
          continue;
        }
        headers[headerName] = value;
      }
    }
  }

  if (raw.bearer_token_env_var !== undefined) {
    const envName = asString(raw.bearer_token_env_var);
    if (!envName) {
      unresolved.push("bearer_token_env_var must be a string");
    } else {
      const token = context.hostEnvironment[envName];
      if (typeof token !== "string" || token.length === 0) {
        unresolved.push(`bearer_token_env_var references unavailable environment variable ${envName}`);
      } else if (headers.Authorization !== undefined) {
        unresolved.push("bearer_token_env_var conflicts with an explicit Authorization header");
      } else {
        headers.Authorization = `Bearer ${token}`;
      }
    }
  }

  return Object.keys(headers).length > 0 ? headers : undefined;
}

interface PluginSourceEvidence {
  pluginRoot?: string;
  pluginMcp?: { manifestPath?: string; sourceFile?: string; servers?: PlainObject; reason?: string };
  reason?: string;
}

interface ParityBaselineValidation {
  status: CodexParityBaselineStatus;
  exceptions: CodexDirectException[];
  warnings: string[];
}

function sha256File(filePath: string | undefined): string | undefined {
  if (!filePath || !fs.existsSync(filePath)) return undefined;
  return createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function loadCodexDirectExceptions(value: unknown): CodexDirectException[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is CodexDirectException =>
    isObject(item)
    && item.sourceClient === "codex"
    && typeof item.sourceServerId === "string"
    && (item.pluginId === undefined || typeof item.pluginId === "string")
    && typeof item.reason === "string",
  );
}

function validateParityBaseline(
  manifestPath: string | undefined,
  configPath: string,
  activePluginIds: string[],
  pluginSources: Map<string, PluginSourceEvidence>,
  explicitExceptions?: CodexDirectException[],
): ParityBaselineValidation {
  if (explicitExceptions !== undefined) {
    return { status: "EXPLICIT", exceptions: explicitExceptions, warnings: [] };
  }
  if (!manifestPath || !fs.existsSync(manifestPath)) {
    return { status: "MISSING", exceptions: [], warnings: [`Parity baseline not found${manifestPath ? `: ${manifestPath}` : ""}`] };
  }

  let baseline: PlainObject;
  try {
    baseline = JSON.parse(fs.readFileSync(manifestPath, "utf8").replace(/^\uFEFF/, "")) as PlainObject;
  } catch {
    return { status: "INVALID", exceptions: [], warnings: ["Parity baseline is not valid JSON"] };
  }
  if (!isObject(baseline)) {
    return { status: "INVALID", exceptions: [], warnings: ["Parity baseline root must be an object"] };
  }

  const warnings: string[] = [];
  const sourceHashes = isObject(baseline.source_hashes) ? baseline.source_hashes : {};
  const expectedConfigHash = asString(sourceHashes.codex_config_toml_sha256);
  const actualConfigHash = sha256File(configPath);
  if (!expectedConfigHash || !actualConfigHash || expectedConfigHash !== actualConfigHash) {
    warnings.push("Codex config TOML hash missing or mismatched");
  }

  const codexHost = isObject(baseline.hosts) && isObject(baseline.hosts.codex) ? baseline.hosts.codex : {};
  const expectedPluginIds = Array.isArray(codexHost.enabledPluginIds)
    && codexHost.enabledPluginIds.every((item) => typeof item === "string")
    ? [...codexHost.enabledPluginIds as string[]].sort()
    : undefined;
  const actualPluginIds = [...activePluginIds].sort();
  if (!expectedPluginIds || JSON.stringify(expectedPluginIds) !== JSON.stringify(actualPluginIds)) {
    warnings.push("Enabled Codex plugin ID inventory missing or mismatched");
  }

  const expectedManifestHashes = isObject(sourceHashes.codex_plugin_manifests_sha256)
    ? sourceHashes.codex_plugin_manifests_sha256
    : {};
  const expectedMcpHashes = isObject(sourceHashes.codex_plugin_mcp_config_sha256)
    ? sourceHashes.codex_plugin_mcp_config_sha256
    : {};
  if (JSON.stringify(Object.keys(expectedManifestHashes).sort()) !== JSON.stringify(actualPluginIds)) {
    warnings.push("Codex plugin manifest hash inventory missing or mismatched");
  }

  const currentPluginMcpIds = [...pluginSources.entries()]
    .filter(([, evidence]) => Boolean(evidence.pluginMcp?.servers))
    .map(([pluginId]) => pluginId)
    .sort();
  if (JSON.stringify(Object.keys(expectedMcpHashes).sort()) !== JSON.stringify(currentPluginMcpIds)) {
    warnings.push("Codex plugin MCP config hash inventory missing or mismatched");
  }

  for (const pluginId of actualPluginIds) {
    const evidence = pluginSources.get(pluginId);
    const expectedHash = asString(expectedManifestHashes[pluginId]);
    const actualHash = sha256File(evidence?.pluginMcp?.manifestPath);
    if (!expectedHash || !actualHash || expectedHash !== actualHash) {
      warnings.push(`plugin manifest hash mismatch for ${pluginId}`);
    }
  }
  for (const pluginId of currentPluginMcpIds) {
    const evidence = pluginSources.get(pluginId);
    const expectedHash = asString(expectedMcpHashes[pluginId]);
    const actualHash = sha256File(evidence?.pluginMcp?.sourceFile);
    if (!expectedHash || !actualHash || expectedHash !== actualHash) {
      warnings.push(`plugin MCP config hash mismatch for ${pluginId}`);
    }
  }

  if (warnings.length > 0) return { status: "STALE", exceptions: [], warnings };
  return { status: "FRESH", exceptions: loadCodexDirectExceptions(baseline.directExceptions), warnings: [] };
}

function findDirectException(
  sourceServerId: string,
  pluginId: string | undefined,
  exceptions: CodexDirectException[],
): CodexDirectException | undefined {
  return exceptions.find((item) => item.sourceClient === "codex"
    && item.sourceServerId === sourceServerId
    && (item.pluginId ?? undefined) === pluginId);
}

function makeDefinition(
  sourceServerId: string,
  rawConfig: unknown,
  sourceFile: string,
  sourceScope: string,
  options: {
    codexDir: string;
    pluginRoot?: string;
    pluginId?: string;
    hostEnvironment: NodeJS.ProcessEnv;
    directExceptions: CodexDirectException[];
    parityBaselineStaleReason?: string;
    enabled?: boolean;
    allowDisabledForGateway?: boolean;
  },
): { definition?: CodexServerDefinition; unresolved?: CodexUnresolvedEntry } {
  if (!isObject(rawConfig)) {
    return { unresolved: { sourceServerId, pluginId: options.pluginId, sourceFile, reason: "server configuration must be an object" } };
  }

  const unresolvedReasons: string[] = [];
  const context = {
    codexDir: options.codexDir,
    pluginRoot: options.pluginRoot,
    hostEnvironment: options.hostEnvironment,
  };
  const rawUrl = asString(rawConfig.url);
  const rawCommand = asString(rawConfig.command);
  if (rawUrl && rawCommand) unresolvedReasons.push("server defines both url and command");
  if (!rawUrl && !rawCommand) {
    return { unresolved: { sourceServerId, pluginId: options.pluginId, sourceFile, reason: "server has neither a valid url nor command" } };
  }

  const transport: TransportKind = rawUrl ? "streamable-http" : "stdio";
  const resolvedCommand = rawCommand ? resolveString(rawCommand, context) : undefined;
  const resolvedUrl = rawUrl ? resolveString(rawUrl, context) : undefined;
  for (const name of resolvedCommand?.missing ?? []) unresolvedReasons.push(`command references unavailable environment variable ${name}`);
  for (const name of resolvedUrl?.missing ?? []) unresolvedReasons.push(`url references unavailable environment variable ${name}`);

  if (resolvedUrl) {
    try {
      const parsed = new URL(resolvedUrl.value);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        unresolvedReasons.push("url transport must use http or https");
      }
    } catch {
      unresolvedReasons.push("url must be an absolute http or https URL");
    }
  }

  const rawArgs = asStringArray(rawConfig.args, "args", unresolvedReasons);
  const args = rawArgs?.map((arg) => {
    const resolved = resolveString(arg, context);
    for (const name of resolved.missing) unresolvedReasons.push(`args reference unavailable environment variable ${name}`);
    return options.pluginRoot && resolved.value.toLowerCase().startsWith(options.pluginRoot.toLowerCase())
      ? path.normalize(resolved.value)
      : resolved.value;
  });

  const env = resolveStringMap(rawConfig.env, "env", context, unresolvedReasons) ?? {};
  env.CODEX_HOME ??= options.codexDir;
  const headers = resolveHeaders(rawConfig, context, unresolvedReasons);
  const declaredEnv = resolveEnvVars(rawConfig.env_vars, options.hostEnvironment, unresolvedReasons) ?? [];
  const baseEnv = ["PATH", "SystemRoot", "WINDIR", "TEMP", "TMP", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA"]
    .filter((name) => typeof options.hostEnvironment[name] === "string");
  const inheritEnv = [...new Set([...baseEnv, ...declaredEnv])];
  const allowedTools = asStringArray(rawConfig.enabled_tools, "enabled_tools", unresolvedReasons);
  const blockedTools = asStringArray(rawConfig.disabled_tools, "disabled_tools", unresolvedReasons);

  const cwdRaw = asString(rawConfig.cwd);
  const cwdResolved = cwdRaw ? resolveString(cwdRaw, context) : undefined;
  for (const name of cwdResolved?.missing ?? []) unresolvedReasons.push(`cwd references unavailable environment variable ${name}`);
  const cwd = cwdResolved?.value
    ? (options.pluginRoot && !path.isAbsolute(cwdResolved.value) ? path.resolve(options.pluginRoot, cwdResolved.value) : cwdResolved.value)
    : undefined;

  const startupTimeoutMs = positiveSecondsToMs(rawConfig.startup_timeout_sec, "startup_timeout_sec", unresolvedReasons);
  const toolTimeoutMs = positiveSecondsToMs(rawConfig.tool_timeout_sec, "tool_timeout_sec", unresolvedReasons);

  const environmentId = asString(rawConfig.environment_id);
  if (environmentId && environmentId !== "local") {
    unresolvedReasons.push(`server uses unsupported ${environmentId} environment`);
  }

  const enabled = options.enabled ?? rawConfig.enabled !== false;
  const directException = findDirectException(sourceServerId, options.pluginId, options.directExceptions)
    ?? (options.parityBaselineStaleReason ? { reason: options.parityBaselineStaleReason } : undefined);
  const registryServerId = toSourceScopedServerId("codex", sourceScope, sourceServerId);
  const originSource = options.pluginId ? `codex:plugin:${options.pluginId}` : "codex:user-config";

  const config: ServerConnectionConfig = {
    serverId: registryServerId,
    displayName: options.pluginId ? `${options.pluginId}/${sourceServerId}` : sourceServerId,
    transport,
    ...(resolvedCommand ? { command: resolvedCommand.value } : {}),
    ...(args ? { args } : {}),
    ...(resolvedUrl ? { url: resolvedUrl.value } : {}),
    ...(cwd ? { cwd } : {}),
    ...(env ? { env } : {}),
    ...(inheritEnv ? { inheritEnv } : {}),
    ...(headers ? { headers } : {}),
    ...(allowedTools !== undefined ? { allowedTools } : {}),
    ...(blockedTools !== undefined ? { blockedTools } : {}),
    ...(options.pluginRoot ? { pluginRoot: options.pluginRoot } : {}),
    ...(startupTimeoutMs !== undefined ? { startupTimeoutMs } : {}),
    ...(toolTimeoutMs !== undefined ? { toolTimeoutMs } : {}),
    defaultCategory: "codex-imported",
    ...(sourceServerId === "computer_use" || sourceServerId === "MCP_DOCKER"
      ? { defaultPolicyAction: "require_confirmation" as const }
      : {}),
    sourceClient: "codex",
    sourceFile,
    ...(options.pluginId ? { pluginId: options.pluginId } : {}),
    sourceServerId,
    originSource,
    disabled: !enabled,
    verificationClass: unresolvedReasons.length > 0 ? "MISSING_INFO" : "PRESENT_UNVERIFIED",
    authMode: rawConfig.bearer_token_env_var
      ? "bearer-env"
      : headers
        ? "headers"
        : [...Object.keys(env), ...inheritEnv].some((name) => /(?:token|key|secret|password|credential|auth|cookie)/i.test(name))
          ? "env"
          : "none",
  };

  return {
    definition: {
      registryServerId,
      sourceScope,
      sourceServerId,
      sourceFile,
      ...(options.pluginId ? { pluginId: options.pluginId } : {}),
      config,
      enabled,
      gatewayEligible: (enabled || Boolean(options.allowDisabledForGateway)) && unresolvedReasons.length === 0 && !directException,
      ...(directException ? { directExceptionReason: directException.reason } : {}),
      unresolvedReasons,
    },
  };
}

function resolvePluginCacheRoot(codexDir: string, pluginId: string): { root?: string; reason?: string } {
  const at = pluginId.lastIndexOf("@");
  if (at <= 0 || at === pluginId.length - 1) return { reason: `plugin id ${pluginId} is not marketplace-qualified` };
  const pluginName = pluginId.slice(0, at);
  const marketplace = pluginId.slice(at + 1);
  const cacheBase = path.join(codexDir, "plugins", "cache", marketplace, pluginName);
  if (!fs.existsSync(cacheBase)) return { reason: `plugin cache root not found for ${pluginId}` };
  const versions = fs.readdirSync(cacheBase, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  if (versions.length === 0) return { reason: `plugin cache has no installed version for ${pluginId}` };
  if (versions.length > 1) return { reason: `plugin cache has multiple versions for ${pluginId}: ${versions.sort().join(", ")}` };
  return { root: path.join(cacheBase, versions[0]) };
}

function loadPluginMcpServers(
  pluginRoot: string,
): { manifestPath?: string; sourceFile?: string; servers?: PlainObject; reason?: string } {
  const manifestPath = path.join(pluginRoot, ".codex-plugin", "plugin.json");
  if (!fs.existsSync(manifestPath)) return { manifestPath, reason: "plugin manifest is missing" };
  let manifest: PlainObject;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8").replace(/^\uFEFF/, "")) as PlainObject;
  } catch {
    return { manifestPath, reason: "plugin manifest is not valid JSON" };
  }

  const reference = manifest.mcpServers;
  if (reference === undefined) return { manifestPath };
  if (isObject(reference)) return { manifestPath, sourceFile: manifestPath, servers: reference };
  if (typeof reference !== "string" || reference.trim().length === 0) {
    return { manifestPath, reason: "plugin manifest mcpServers must be a relative path or server map" };
  }

  const sourceFile = path.resolve(pluginRoot, reference);
  const relative = path.relative(pluginRoot, sourceFile);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    return { manifestPath, reason: "plugin manifest mcpServers path escapes the plugin cache root" };
  }
  if (!fs.existsSync(sourceFile)) return { manifestPath, sourceFile, reason: "plugin MCP config file is missing" };

  try {
    const parsed = JSON.parse(fs.readFileSync(sourceFile, "utf8").replace(/^\uFEFF/, "")) as unknown;
    if (!isObject(parsed)) return { manifestPath, sourceFile, reason: "plugin MCP config must be a JSON object" };
    const servers = isObject(parsed.mcpServers) ? parsed.mcpServers : parsed;
    return { manifestPath, sourceFile, servers };
  } catch {
    return { manifestPath, sourceFile, reason: "plugin MCP config is not valid JSON" };
  }
}

function redactArgs(args: string[] | undefined): string[] | undefined {
  if (!args) return undefined;
  const output: string[] = [];
  const sensitiveFlag = /^--?(?:api[-_]?key|token|secret|password|authorization|cookie|client[-_]?secret)$/i;
  const sensitiveInline = /^(--?(?:api[-_]?key|token|secret|password|authorization|cookie|client[-_]?secret)=).+$/i;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (sensitiveFlag.test(arg)) {
      output.push(arg);
      if (index + 1 < args.length) {
        output.push("[REDACTED]");
        index += 1;
      }
    } else if (sensitiveInline.test(arg)) {
      output.push(arg.replace(sensitiveInline, "$1[REDACTED]"));
    } else {
      output.push(redactText(arg));
    }
  }
  return output;
}

function redactUrl(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    const parsed = new URL(url);
    if (parsed.username) parsed.username = "[REDACTED]";
    if (parsed.password) parsed.password = "[REDACTED]";
    for (const key of [...parsed.searchParams.keys()]) {
      if (/(?:token|key|secret|password|auth|signature|credential)/i.test(key)) {
        parsed.searchParams.set(key, "[REDACTED]");
      }
    }
    return parsed.toString();
  } catch {
    return "[REDACTED_URL]";
  }
}

function toRegistryRecord(definition: CodexServerDefinition): ServerRecord {
  const config = definition.config;
  return {
    ...config,
    ...(config.command ? { command: redactText(config.command) } : {}),
    ...(config.args ? { args: redactArgs(config.args) } : {}),
    ...(config.url ? { url: redactUrl(config.url) } : {}),
    state: "COLD_ONLY",
    toolCount: 0,
    verificationClass: definition.unresolvedReasons.length > 0 ? "MISSING_INFO" : "PRESENT_UNVERIFIED",
  };
}

export function discoverCodexServerConfigs(options: CodexImporterOptions = {}): CodexDiscoveryResult {
  const codexDir = path.resolve(options.codexDir ?? process.env.CODEX_HOME ?? path.join(os.homedir(), ".codex"));
  const configPath = path.resolve(options.configPath ?? path.join(codexDir, "config.toml"));
  if (!fs.existsSync(configPath)) throw new Error(`Codex config not found: ${configPath}`);

  let parsed: PlainObject;
  try {
    parsed = parseToml(fs.readFileSync(configPath, "utf-8")) as unknown as PlainObject;
  } catch (error) {
    throw new Error(`Failed to parse Codex TOML config: ${error instanceof Error ? error.message : String(error)}`);
  }

  const hostEnvironment: NodeJS.ProcessEnv = {
    ...(options.hostEnvironment ?? process.env),
    CODEX_HOME: options.hostEnvironment?.CODEX_HOME ?? process.env.CODEX_HOME ?? codexDir,
  };
  const plugins = isObject(parsed.plugins) ? parsed.plugins : {};
  const activePlugins = Object.entries(plugins).filter(([, value]) => isObject(value) && value.enabled !== false);
  const pluginSources = new Map<string, PluginSourceEvidence>();
  const pluginsToInspect = options.includeDisabledPlugins
    ? Object.entries(plugins).filter(([, value]) => isObject(value))
    : activePlugins;
  for (const [pluginId] of pluginsToInspect) {
    const resolvedRoot = resolvePluginCacheRoot(codexDir, pluginId);
    if (!resolvedRoot.root) {
      pluginSources.set(pluginId, { reason: resolvedRoot.reason ?? "plugin cache root could not be resolved" });
      continue;
    }
    const pluginMcp = loadPluginMcpServers(resolvedRoot.root);
    pluginSources.set(pluginId, {
      pluginRoot: resolvedRoot.root,
      pluginMcp,
      ...(pluginMcp.reason ? { reason: pluginMcp.reason } : {}),
    });
  }

  const parityBaseline = validateParityBaseline(
    options.parityManifestPath,
    configPath,
    activePlugins.map(([pluginId]) => pluginId),
    pluginSources,
    options.directExceptions,
  );
  const directExceptions = parityBaseline.exceptions;
  const parityBaselineStaleReason = options.ignoreStaleParityBaseline
    || parityBaseline.status === "FRESH"
    || parityBaseline.status === "EXPLICIT"
    ? undefined
    : `Parity baseline ${parityBaseline.status.toLowerCase()}: ${parityBaseline.warnings.join("; ")}. Preserve direct exposure until refreshed.`;
  const definitions: CodexServerDefinition[] = [];
  const unresolved: CodexUnresolvedEntry[] = [];
  const skippedDisabled: string[] = [];
  for (const warning of parityBaseline.warnings) {
    unresolved.push({ sourceFile: options.parityManifestPath ?? configPath, reason: `parity baseline ${parityBaseline.status.toLowerCase()}: ${warning}` });
  }

  const userServers = isObject(parsed.mcp_servers) ? parsed.mcp_servers : {};

  for (const [serverId, rawConfig] of Object.entries(userServers)) {
    if (!isObject(rawConfig)) {
      unresolved.push({ sourceServerId: serverId, sourceFile: configPath, reason: "server configuration must be an object" });
      continue;
    }
    const enabled = rawConfig.enabled !== false;
    if (!enabled && !options.includeDisabled) {
      skippedDisabled.push(serverId);
      continue;
    }
    if (serverId.toLowerCase() === "codemode") {
      skippedDisabled.push(serverId);
      continue;
    }
    const normalized = makeDefinition(serverId, rawConfig, configPath, "user", {
      codexDir,
      hostEnvironment,
      directExceptions,
      parityBaselineStaleReason,
      enabled,
      allowDisabledForGateway: Boolean(options.includeDisabled),
    });
    if (normalized.definition) definitions.push(normalized.definition);
    if (normalized.unresolved) unresolved.push(normalized.unresolved);
    if (normalized.definition?.unresolvedReasons.length) {
      for (const reason of normalized.definition.unresolvedReasons) {
        unresolved.push({ sourceServerId: serverId, sourceFile: configPath, reason });
      }
    }
  }

  let pluginMcpServerCount = 0;

  for (const [pluginId, rawPluginConfig] of Object.entries(plugins)) {
    if (!isObject(rawPluginConfig)) {
      unresolved.push({ pluginId, sourceFile: configPath, reason: "plugin configuration must be an object" });
      continue;
    }
    const pluginEnabled = rawPluginConfig.enabled !== false;
    if (!pluginEnabled && !options.includeDisabledPlugins) {
      skippedDisabled.push(pluginId);
      continue;
    }

    const evidence = pluginSources.get(pluginId);
    if (!evidence || evidence.reason || !evidence.pluginRoot || !evidence.pluginMcp) {
      if (pluginEnabled) {
        unresolved.push({ pluginId, sourceFile: evidence?.pluginMcp?.manifestPath ?? configPath, reason: evidence?.reason ?? "plugin source evidence is unavailable" });
      }
      continue;
    }
    const pluginRoot = evidence.pluginRoot;
    const pluginMcp = evidence.pluginMcp;
    if (!pluginMcp.servers) continue;

    for (const [serverId, rawConfig] of Object.entries(pluginMcp.servers)) {
      if (isObject(rawConfig) && rawConfig.enabled === false) {
        skippedDisabled.push(`${pluginId}:${serverId}`);
        continue;
      }
      const normalized = makeDefinition(serverId, rawConfig, pluginMcp.sourceFile!, `plugin:${pluginId}`, {
        codexDir,
        pluginRoot,
        pluginId,
        hostEnvironment,
        directExceptions,
        parityBaselineStaleReason,
        enabled: pluginEnabled,
        allowDisabledForGateway: Boolean(options.includeDisabledPlugins),
      });
      if (normalized.definition) {
        definitions.push(normalized.definition);
        pluginMcpServerCount += 1;
      }
      if (normalized.unresolved) unresolved.push({ ...normalized.unresolved, pluginId });
      if (normalized.definition?.unresolvedReasons.length) {
        for (const reason of normalized.definition.unresolvedReasons) {
          unresolved.push({ sourceServerId: serverId, pluginId, sourceFile: pluginMcp.sourceFile, reason });
        }
      }
    }
  }

  let profileScopedServerCount = 0;
  if (isObject(parsed.profiles)) {
    for (const profile of Object.values(parsed.profiles)) {
      if (isObject(profile) && isObject(profile.mcp_servers)) {
        profileScopedServerCount += Object.keys(profile.mcp_servers).length;
      }
    }
  }

  const projectConfigPath = options.projectDir
    ? path.join(path.resolve(options.projectDir), ".codex", "config.toml")
    : undefined;

  return {
    definitions,
    unresolved,
    skippedDisabled,
    activePluginCount: activePlugins.length,
    pluginMcpServerCount,
    profileScopedServerCount,
    projectConfigDetected: Boolean(projectConfigPath && fs.existsSync(projectConfigPath)),
    configPath,
    parityBaselineStatus: parityBaseline.status,
    parityBaselineWarnings: parityBaseline.warnings,
    effectiveConfigStatus: "USER_LEVEL_ONLY",
    configLayerCoverage: ["user config.toml", "enabled plugin manifests", "plugin MCP config files"],
    unresolvedConfigLayers: ["managed/system overrides", "session CLI flags", "project config (not imported globally)"],
  };
}

export function importCodexEcosystem(registry: McpRegistry, options: CodexImporterOptions = {}): CodexImportResult {
  const discovery = discoverCodexServerConfigs(options);
  for (const definition of discovery.definitions) {
    registry.upsertServer(toRegistryRecord(definition));
  }

  const userConfigServerCount = discovery.definitions.filter((item) => !item.pluginId).length;
  const pluginServerCount = discovery.definitions.filter((item) => Boolean(item.pluginId)).length;
  const gatewayEligibleCount = discovery.definitions.filter((item) => item.gatewayEligible).length;
  const directPreservedCount = discovery.definitions.length - gatewayEligibleCount;

  return {
    configs: discovery.definitions,
    summary: {
      importedCount: discovery.definitions.length,
      userConfigServerCount,
      pluginServerCount,
      gatewayEligibleCount,
      directPreservedCount,
      unresolvedCount: discovery.unresolved.length,
      skippedDisabled: discovery.skippedDisabled,
      unresolved: discovery.unresolved,
      profileScopedServerCount: discovery.profileScopedServerCount,
      projectConfigDetected: discovery.projectConfigDetected,
      parityBaselineStatus: discovery.parityBaselineStatus,
      parityBaselineWarnings: discovery.parityBaselineWarnings,
      effectiveConfigStatus: discovery.effectiveConfigStatus,
      configLayerCoverage: discovery.configLayerCoverage,
      unresolvedConfigLayers: discovery.unresolvedConfigLayers,
    },
  };
}
