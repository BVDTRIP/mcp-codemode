import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { McpConnectionManager } from "../connection/connection-manager.ts";
import { CapabilityDiscoveryEngine } from "../discovery/discovery-engine.ts";
import { decideCapabilities, type CandidateCapability } from "../discovery/rizzo-decision-layer.ts";
import { ExecutionRouter } from "../execution/execution-router.ts";
import { PolicyEngine, type PolicyConfig } from "../execution/policy-engine.ts";
import { discoverGeminiServerConfigs, importGeminiEcosystem } from "../registry/gemini-importer.ts";
import {
  discoverCodexServerConfigs,
  importCodexEcosystem,
  type CodexImportResult,
} from "../registry/codex-importer.ts";
import { McpRegistry } from "../registry/sqlite-registry.ts";
import { SnippetStore } from "../snippets/snippet-store.ts";
import { OperationalMemory } from "../memory/operational-memory.ts";
import { AgentCoordinator } from "../orchestration/agent-coordinator.ts";
import { VerificationEngine } from "../verification/verification-engine.ts";
import { AdaptivePerformanceEngine } from "../performance/adaptive-engine.ts";
import { AgentTraceStore } from "../observability/trace-store.ts";
import { ExecutionGovernor } from "../governor/index.ts";
import { extractSecretValuesFromConfig, redactText } from "../security/redactor.ts";
import { startLoopbackBridge, type LoopbackBridgeHandle } from "../bridge/loopback-rpc-server.ts";
import { WorkerdCodeModeHost } from "../worker/workerd-host.ts";
import { RemoteWorkerCodeModeHost, type CodeModeExecutorHost } from "../worker/remote-worker-host.ts";
import { readBridgeSecret } from "../security/bridge-secret.ts";
import type { SetupMode } from "../bootstrap/types.ts";
import { getCapWikiVenvPython } from "../bootstrap/capwiki-bootstrap.ts";
import type { ServerConnectionConfig } from "../types.ts";
import {
  applyHostContextIsolation,
  auditHostClientExposure,
  enableDirectServerOverride,
  restoreHostContextIsolation,
} from "../isolation/host-isolation-manager.ts";
import {
  applyCodexHostIsolation,
  auditCodexHostExposure,
  planCodexHostIsolation,
  restoreCodexHostIsolation,
} from "../isolation/codex-host-isolation-manager.ts";
import { createCodeModeMcpServer } from "./codemode-mcp-server.ts";
import { startHttpCodeModeServer } from "./http-server.ts";
import { AGENT_BRIEF_SPEC, AGENT_CLI_SUBCOMMANDS, executeAgentCliCommand } from "./agent-cli.ts";
import { formatCliOutput, resolveCliOutputFormat } from "../formatting/output-formatter.ts";

function printCliPayload(payload: unknown, args: string[], title?: string, stream: "stdout" | "stderr" = "stdout"): void {
  const output = process[stream];
  const print = stream === "stderr" ? console.error : console.log;
  const format = resolveCliOutputFormat({ isTTY: output.isTTY, args });
  print(
    formatCliOutput(payload, {
      isTTY: output.isTTY,
      noColor: Boolean(process.env.NO_COLOR),
      format,
      title,
    }),
  );
}
import {
  DEFAULT_IDLE_TTL_MS,
  getDefaultDaemonStatePath,
  isDaemonAlive,
  readDaemonState,
  startLocalDaemon,
} from "../daemon/local-daemon.ts";
import { CODEOPS_SERVER_ID, createCodeOpsProvider } from "../native/codeops/index.ts";
import { CAPWIKI_SERVER_ID, createCapWikiProvider } from "../native/capwiki/index.ts";
import { resolveCapWikiSkillDirs } from "../native/capwiki/skill-store.ts";
import { registerNativeProviderIntoRegistry } from "../native/native-provider.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(__dirname, "..", "..");

export interface GatewayRuntimeOptions {
  dbPath?: string;
  serversConfigPath?: string;
  policiesConfigPath?: string;
  auditLogPath?: string;
  profileOverride?: string;
  autoImportGemini?: boolean;
  geminiDir?: string;
  autoImportCodex?: boolean;
  codexDir?: string;
  codexConfigPath?: string;
  codexParityManifestPath?: string;
  includeNativeProviders?: boolean;
  warmUpWorkerd?: boolean;
  executionMode?: SetupMode;
  remoteWorkerUrl?: string;
  remoteWorkerToken?: string;
  bridgePort?: number;
  repoRoot?: string;
}

export interface GatewayRuntime {
  registry: McpRegistry;
  connectionManager: McpConnectionManager;
  policyEngine: PolicyEngine;
  discovery: CapabilityDiscoveryEngine;
  router: ExecutionRouter;
  snippetStore?: SnippetStore;
  operationalMemory?: OperationalMemory;
  agentCoordinator?: AgentCoordinator;
  verificationEngine?: VerificationEngine;
  adaptiveEngine?: AdaptivePerformanceEngine;
  traceStore?: AgentTraceStore;
  governor?: ExecutionGovernor;
  getEnabledServers: () => Set<string>;
  getActiveProfile: () => string;
  codexImportSummary?: CodexImportResult["summary"];
  codexImportSkipped?: boolean;
  getWorkerdHost: () => Promise<CodeModeExecutorHost>;
  setDefaultWorkspaceCwd?: (cwd: string | undefined) => void;
  refreshLiveServers: (serverIds?: string[]) => Promise<Record<string, unknown>>;
  close: () => Promise<void>;
}

function resolveLayeredConfigPath(explicitPath: string | undefined, candidates: string[]): string {
  if (explicitPath) return explicitPath;
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return candidates[candidates.length - 1];
}

export async function createGatewayRuntime(opts: GatewayRuntimeOptions = {}): Promise<GatewayRuntime & { snippetStore: SnippetStore }> {
  const dbPath = opts.dbPath ?? path.join(REPO_ROOT, "data", "registry.sqlite");
  const serversCfgPath = resolveLayeredConfigPath(opts.serversConfigPath, [
    path.join(REPO_ROOT, "config", "servers.local.json"),
    path.join(REPO_ROOT, "config", "servers.json"),
    path.join(REPO_ROOT, "config", "servers.example.json"),
  ]);
  const policiesCfgPath = resolveLayeredConfigPath(opts.policiesConfigPath, [
    path.join(REPO_ROOT, "config", "policies.local.json"),
    path.join(REPO_ROOT, "config", "policies.json"),
  ]);
  const auditLogPath = opts.auditLogPath ?? path.join(REPO_ROOT, "logs", "audit.jsonl");

  const serversCfg = JSON.parse(fs.readFileSync(serversCfgPath, "utf-8"));
  const policiesCfg = JSON.parse(fs.readFileSync(policiesCfgPath, "utf-8")) as PolicyConfig;

  const activeProfile = opts.profileOverride || process.env.MCP_CODEMODE_PROFILE || serversCfg.activeProfile || "pilot";
  const profileDef = serversCfg.profiles?.[activeProfile] ?? serversCfg.profiles?.pilot ?? { enabledServers: [] };
  const enabledSet = new Set<string>(profileDef.enabledServers ?? []);
  const profilesMap = (serversCfg.profiles ?? {}) as Record<string, { enabledServers?: string[] }>;
  const profilesIncludeCodeOps = Object.values(profilesMap).some(
    (p) => Array.isArray(p?.enabledServers) && p.enabledServers.includes(CODEOPS_SERVER_ID),
  );
  if (profilesIncludeCodeOps) {
    enabledSet.add(CODEOPS_SERVER_ID);
  }
  const profilesIncludeCapWiki = Object.values(profilesMap).some(
    (p) => Array.isArray(p?.enabledServers) && p.enabledServers.includes(CAPWIKI_SERVER_ID),
  );
  if (profilesIncludeCapWiki) {
    enabledSet.add(CAPWIKI_SERVER_ID);
  }

  const registry = new McpRegistry(dbPath);
  const connectionManager = new McpConnectionManager();

  const discoveredConfigs = discoverGeminiServerConfigs({
    geminiDir: opts.geminiDir,
    serverEnrichments: serversCfg.serverEnrichments,
    customServers: serversCfg.customServers,
  });

  for (const [serverId, entry] of discoveredConfigs.entries()) {
    const enrich = serversCfg.serverEnrichments?.[serverId] ?? {};
    connectionManager.registerServer({
      ...entry.config,
      timeoutMs: enrich.timeoutMs ?? entry.config.timeoutMs,
      prerequisitePorts: enrich.prerequisitePorts ?? entry.config.prerequisitePorts,
    });
  }

  if (opts.autoImportGemini !== false) {
    const geminiDir = opts.geminiDir ?? path.join(os.homedir(), ".gemini");
    const sigFiles = [
      path.join(geminiDir, "config", "mcp_config.json"),
      path.join(geminiDir, "config", "config.json"),
      serversCfgPath,
    ];
    const currentSig = sigFiles
      .map((p) => {
        if (!fs.existsSync(p)) return `${p}:missing`;
        const st = fs.statSync(p);
        return `${p}:${st.mtimeMs}:${st.size}`;
      })
      .join("|");

    registry.db.exec(`CREATE TABLE IF NOT EXISTS sync_metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);`);
    const lastRow = registry.db
      .prepare("SELECT value FROM sync_metadata WHERE key = 'gemini_config_sig'")
      .get() as { value: string } | undefined;
    const existingCount = registry.listCapabilities({ includeCold: true }).length;

    if (existingCount === 0 || lastRow?.value !== currentSig) {
      importGeminiEcosystem(registry, {
        geminiDir: opts.geminiDir,
        pilotServers: Array.from(enabledSet),
        serverEnrichments: serversCfg.serverEnrichments,
        customServers: serversCfg.customServers,
      });
      registry.db
        .prepare("INSERT OR REPLACE INTO sync_metadata (key, value) VALUES ('gemini_config_sig', ?)")
        .run(currentSig);
    }
  }

  let codexImportSummary: CodexImportResult["summary"] | undefined;
  let codexImportSkipped: boolean | undefined;
  if (opts.autoImportCodex === true) {
    const resolvedCodexDir = path.resolve(
      opts.codexDir ?? process.env.CODEX_HOME ?? path.join(os.homedir(), ".codex"),
    );
    const resolvedCodexConfigPath = path.resolve(
      opts.codexConfigPath ?? path.join(resolvedCodexDir, "config.toml"),
    );
    const resolvedParityPath =
      opts.codexParityManifestPath ?? path.join(REPO_ROOT, "config", "capability-parity-baseline.json");

    const codexSigFiles = [resolvedCodexConfigPath, serversCfgPath, resolvedParityPath];
    const currentCodexSig = codexSigFiles
      .map((p) => {
        if (!fs.existsSync(p)) return `${p}:missing`;
        const st = fs.statSync(p);
        return `${p}:${st.mtimeMs}:${st.size}`;
      })
      .join("|");

    registry.db.exec(`CREATE TABLE IF NOT EXISTS sync_metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);`);
    const lastCodexRow = registry.db
      .prepare("SELECT value FROM sync_metadata WHERE key = 'codex_config_sig'")
      .get() as { value: string } | undefined;
    const existingServerCount = registry.listServers().length;

    const codexImporterOpts = {
      codexDir: opts.codexDir,
      configPath: opts.codexConfigPath,
      parityManifestPath: resolvedParityPath,
      includeDisabled: true,
      includeDisabledPlugins: true,
      ignoreStaleParityBaseline: true,
    };

    if (existingServerCount > 0 && lastCodexRow?.value === currentCodexSig) {
      const discovery = discoverCodexServerConfigs(codexImporterOpts);
      for (const definition of discovery.definitions) {
        connectionManager.registerServer(definition.config);
      }
      codexImportSkipped = true;
    } else {
      const codexImport = importCodexEcosystem(registry, codexImporterOpts);
      for (const definition of codexImport.configs) {
        connectionManager.registerServer(definition.config);
      }
      codexImportSummary = codexImport.summary;
      codexImportSkipped = false;
      registry.db
        .prepare("INSERT OR REPLACE INTO sync_metadata (key, value) VALUES ('codex_config_sig', ?)")
        .run(currentCodexSig);
    }
  }

  let defaultWorkspaceCwd: string | undefined;
  const setDefaultWorkspaceCwd = (cwd: string | undefined): void => {
    defaultWorkspaceCwd = cwd;
  };

  let codeOpsProvider: ReturnType<typeof createCodeOpsProvider> | undefined;
  if (
    opts.includeNativeProviders === true ||
    (opts.includeNativeProviders !== false && enabledSet.has(CODEOPS_SERVER_ID))
  ) {
    const codeOpsEnrich = serversCfg.serverEnrichments?.[CODEOPS_SERVER_ID];
    codeOpsProvider = createCodeOpsProvider({
      getDefaultCwd: () => defaultWorkspaceCwd,
    });
    connectionManager.registerNativeProvider(codeOpsProvider, {
      timeoutMs: codeOpsEnrich?.timeoutMs,
    });
    registerNativeProviderIntoRegistry(registry, codeOpsProvider, {
      enabledInPilot: enabledSet.has(codeOpsProvider.serverId),
      timeoutMs: codeOpsEnrich?.timeoutMs,
    });
  }

  const resolvedRepoRoot = opts.repoRoot ?? REPO_ROOT;

  let capWikiProvider: ReturnType<typeof createCapWikiProvider> | undefined;
  const rawCapWikiMode = (process.env.CODEMODE_CAPWIKI_MODE ?? "auto").trim().toLowerCase();
  const capWikiMode: "auto" | "python" | "native" | "external" =
    rawCapWikiMode === "python" || rawCapWikiMode === "native" || rawCapWikiMode === "external"
      ? rawCapWikiMode
      : "auto";
  const shouldManageCapWiki =
    capWikiMode !== "external" &&
    (opts.includeNativeProviders === true ||
      (opts.includeNativeProviders !== false && enabledSet.has(CAPWIKI_SERVER_ID)));

  if (shouldManageCapWiki) {
    const capWikiEnrich = serversCfg.serverEnrichments?.[CAPWIKI_SERVER_ID];
    const venvPython = getCapWikiVenvPython(resolvedRepoRoot);
    const mcpServerScript = path.join(resolvedRepoRoot, "vendor", "capwiki", "engine", "mcp_server.py");
    const vendorCwd = path.join(resolvedRepoRoot, "vendor", "capwiki");
    const hasVendoredPython = fs.existsSync(venvPython) && fs.existsSync(mcpServerScript);

    const registerNativeCapWiki = () => {
      const baseSkillDirs = resolveCapWikiSkillDirs(resolvedRepoRoot);
      const inactiveSkillsDir = path.resolve(resolvedRepoRoot, "data", "capwiki", "inactive-skills");
      const mergedSkillDirs = baseSkillDirs.includes(inactiveSkillsDir)
        ? baseSkillDirs
        : [...baseSkillDirs, inactiveSkillsDir];
      capWikiProvider = createCapWikiProvider({
        repoRoot: resolvedRepoRoot,
        skillDirs: mergedSkillDirs,
      });
      connectionManager.registerNativeProvider(capWikiProvider, {
        timeoutMs: capWikiEnrich?.timeoutMs,
      });
      registerNativeProviderIntoRegistry(registry, capWikiProvider, {
        enabledInPilot: enabledSet.has(capWikiProvider.serverId),
        timeoutMs: capWikiEnrich?.timeoutMs,
      });
    };

    const registerVendoredPythonCapWiki = async () => {
      const rawVaultRoot = process.env.ACW_VAULT_ROOT?.trim();
      const vaultRoot = rawVaultRoot
        ? path.resolve(resolvedRepoRoot, rawVaultRoot)
        : path.join(resolvedRepoRoot, "data", "capwiki");
      fs.mkdirSync(path.join(vaultRoot, "skills"), { recursive: true });
      fs.mkdirSync(path.join(vaultRoot, "inactive-skills"), { recursive: true });
      const bundledSkillsDir = path.join(resolvedRepoRoot, "skills");

      const vendoredEnv: Record<string, string> = {
        PYTHONUTF8: "1",
        PYTHONIOENCODING: "utf-8",
        ACW_VAULT_ROOT: vaultRoot,
        ACW_CLIENT: process.env.ACW_CLIENT ?? "antigravity",
      };
      if (fs.existsSync(bundledSkillsDir)) {
        vendoredEnv.ACW_BUNDLED_SKILLS_DIR = bundledSkillsDir;
      }

      const vendoredConfig: ServerConnectionConfig = {
        serverId: CAPWIKI_SERVER_ID,
        displayName: "Vendored Capability Wiki (Python 10-tool)",
        description: "Full 10-tool vendored Python Agent Capability Wiki MCP server.",
        transport: "stdio",
        command: venvPython,
        args: ["-B", mcpServerScript],
        cwd: vendorCwd,
        env: vendoredEnv,
        originSource: "codemode-vendored-capwiki",
        verificationClass: "VERIFIED_WORKING",
        authMode: "none",
        defaultCategory: capWikiEnrich?.category ?? "knowledge-and-docs",
        defaultRiskClass: capWikiEnrich?.defaultRiskClass ?? "read_only",
        timeoutMs: capWikiEnrich?.timeoutMs ?? 30_000,
      };

      connectionManager.registerServer(vendoredConfig);
      registry.upsertServer({
        ...vendoredConfig,
        state: "REGISTERED",
        toolCount: 0,
      });
      await registry.refreshFromLive(CAPWIKI_SERVER_ID, connectionManager, {
        ...capWikiEnrich,
        enabledInPilot: enabledSet.has(CAPWIKI_SERVER_ID),
      });
    };

    if (capWikiMode === "python") {
      if (!hasVendoredPython) {
        await connectionManager.closeAll();
        registry.close();
        const missing = !fs.existsSync(venvPython)
          ? `isolated Python venv not found at '${venvPython}'`
          : `vendored CapWiki server not found at '${mcpServerScript}'`;
        throw new Error(
          `CODEMODE_CAPWIKI_MODE=python requires the vendored 10-tool CapWiki Python runtime, but ${missing}. Run \`setup\` (e.g. \`./setup.ps1\` or \`./setup.sh\`) to initialize \`.venv-capwiki\`, or set \`CODEMODE_CAPWIKI_MODE=native\` to use the built-in Node fallback.`,
        );
      }
      try {
        await registerVendoredPythonCapWiki();
      } catch (err) {
        await connectionManager.closeAll();
        registry.close();
        const msg = err instanceof Error ? err.message : String(err);
        throw new Error(
          `CODEMODE_CAPWIKI_MODE=python failed to start vendored CapWiki server: ${msg}. Re-run \`setup\` or set \`CODEMODE_CAPWIKI_MODE=native\`.`,
        );
      }
    } else if (capWikiMode === "auto") {
      if (hasVendoredPython) {
        try {
          await registerVendoredPythonCapWiki();
        } catch (err) {
          await connectionManager.disconnect(CAPWIKI_SERVER_ID).catch(() => {});
          const msg = err instanceof Error ? err.message : String(err);
          console.error(
            `[codemode] vendored CapWiki Python startup failed in auto mode (${redactText(msg)}); falling back to native TS provider.`,
          );
          registerNativeCapWiki();
        }
      } else {
        registerNativeCapWiki();
      }
    } else {
      registerNativeCapWiki();
    }
  }

  const policyEngine = new PolicyEngine(registry.db, policiesCfg);
  const snippetStore = new SnippetStore(registry.db, () =>
    connectionManager.listRegisteredIds().flatMap((id) => {
      const cfg = connectionManager.getConfig(id);
      const inherited = (cfg?.inheritEnv ?? []).map((name) => process.env[name]);
      return [...extractSecretValuesFromConfig(cfg?.env, cfg?.headers), ...inherited]
        .filter((value): value is string => typeof value === "string" && value.length >= 4);
    }));
  const operationalMemory = new OperationalMemory(registry.db, snippetStore);
  const agentCoordinator = new AgentCoordinator({ db: registry.db });
  const verificationEngine = new VerificationEngine(registry.db);
  const adaptiveEngine = new AdaptivePerformanceEngine(registry.db);
  const traceStore = new AgentTraceStore({
    db: registry.db,
    registry,
    isServerConnected: (serverId) => connectionManager.isConnected(serverId),
    policyEngine,
    operationalMemory,
    agentCoordinator,
    verificationEngine,
    adaptiveEngine,
    auditLogPath,
    rizzoDecisionLogPath: path.join(REPO_ROOT, "data", "rizzo-decisions.jsonl"),
    getActiveProfile: () => activeProfile,
    getEnabledServers: () => enabledSet,
  });

  let governor: ExecutionGovernor | undefined;
  try {
    governor = new ExecutionGovernor(registry.db);
  } catch (error) {
    console.error(`[codemode] adaptive governor unavailable: ${redactText(error instanceof Error ? error.message : String(error))}`);
  }

  const discovery = new CapabilityDiscoveryEngine(
    registry,
    () => enabledSet,
    (cap) => policyEngine.evaluate(cap).action,
    snippetStore,
    operationalMemory,
    adaptiveEngine,
    traceStore,
    governor,
  );

  const router = new ExecutionRouter({
    registry,
    connectionManager,
    policyEngine,
    getEnabledServers: () => enabledSet,
    activeProfileName: () => activeProfile,
    auditLogPath,
    snippetStore,
    operationalMemory,
    agentCoordinator,
    verificationEngine,
    adaptiveEngine,
    traceStore,
    governor,
  });

  const rawExecMode = (opts.executionMode ?? process.env.CODEMODE_EXECUTION_MODE ?? "local")
    .trim()
    .toLowerCase();
  const executionMode: SetupMode =
    rawExecMode === "cloud" || rawExecMode === "hybrid" ? rawExecMode : "local";

  let bridge: LoopbackBridgeHandle | null = null;
  let workerdHost: CodeModeExecutorHost | null = null;
  let workerdInstancePromise: Promise<CodeModeExecutorHost> | null = null;
  let workerdInitPromise: Promise<CodeModeExecutorHost> | null = null;
  let workerdWarmUpPromise: Promise<void> | null = null;
  let closed = false;

  const ensureWorkerdHostInstance = async (): Promise<CodeModeExecutorHost> => {
    if (closed) {
      throw new Error("GatewayRuntime has been closed");
    }
    if (workerdHost) return workerdHost;
    if (workerdInstancePromise) return workerdInstancePromise;
    workerdInstancePromise = (async () => {
      if (executionMode === "cloud" || executionMode === "hybrid") {
        const remoteWorkerUrl =
          opts.remoteWorkerUrl ?? process.env.CODEMODE_CF_WORKER_URL ?? "";
        if (!remoteWorkerUrl.trim()) {
          throw new Error(
            `Execution mode '${executionMode}' requires CODEMODE_CF_WORKER_URL (or opts.remoteWorkerUrl). Run \`setup --mode ${executionMode}\` first.`,
          );
        }
        const sharedToken =
          opts.remoteWorkerToken ??
          process.env.CODEMODE_CF_BRIDGE_TOKEN ??
          readBridgeSecret(resolvedRepoRoot) ??
          "";
        if (!sharedToken.trim()) {
          throw new Error(
            `Execution mode '${executionMode}' requires a shared BRIDGE_TOKEN in .codemode-bridge.secret or CODEMODE_CF_BRIDGE_TOKEN.`,
          );
        }
        if (executionMode === "hybrid" && !bridge) {
          const bridgePort =
            opts.bridgePort ??
            (process.env.CODEMODE_BRIDGE_PORT ? Number(process.env.CODEMODE_BRIDGE_PORT) : 0);
          bridge = await startLoopbackBridge({
            router,
            registry,
            discovery,
            bearerToken: sharedToken,
            port: Number.isFinite(bridgePort) ? bridgePort : 0,
          });
          if (closed) {
            const b = bridge;
            bridge = null;
            await b.close().catch(() => {});
            throw new Error("GatewayRuntime has been closed");
          }
        }
        if (!workerdHost) {
          workerdHost = new RemoteWorkerCodeModeHost({
            workerUrl: remoteWorkerUrl,
            bearerToken: sharedToken,
            mode: executionMode,
            bridge: bridge ?? undefined,
          });
        }
        return workerdHost;
      }

      if (!bridge) {
        bridge = await startLoopbackBridge({ router, registry, discovery });
        if (closed) {
          const b = bridge;
          bridge = null;
          await b.close().catch(() => {});
          throw new Error("GatewayRuntime has been closed");
        }
      }
      if (!workerdHost) {
        workerdHost = new WorkerdCodeModeHost({
          bridgeUrl: bridge.url,
          bridgeBearerToken: bridge.bearerToken,
          bridge,
        });
      }
      return workerdHost;
    })();
    try {
      return await workerdInstancePromise;
    } finally {
      workerdInstancePromise = null;
    }
  };

  const getWorkerdHost = async (): Promise<CodeModeExecutorHost> => {
    if (closed) {
      throw new Error("GatewayRuntime has been closed");
    }
    if (workerdHost && workerdHost.isWarm()) return workerdHost;
    if (workerdInitPromise) return workerdInitPromise;
    workerdInitPromise = (async () => {
      const host = await ensureWorkerdHostInstance();
      await host.start();
      if (closed) {
        await host.dispose().catch(() => {});
        throw new Error("GatewayRuntime has been closed");
      }
      return host;
    })();
    try {
      return await workerdInitPromise;
    } finally {
      workerdInitPromise = null;
    }
  };

  if (opts.warmUpWorkerd === true) {
    workerdWarmUpPromise = ensureWorkerdHostInstance()
      .then((host) => {
        if (!closed) {
          host.warmUp();
        }
      })
      .catch((err) => {
        if (closed) return;
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`[codemode] background workerd warmUp failed: ${redactText(msg)}`);
      });
  }

  const refreshLiveServers = async (serverIds?: string[]) => {
    const targets = serverIds ?? Array.from(enabledSet);
    const out: Record<string, unknown> = {};
    for (const id of targets) {
      try {
        const enrich = serversCfg.serverEnrichments?.[id] ?? {};
        if (id === CODEOPS_SERVER_ID && codeOpsProvider) {
          out[id] = registerNativeProviderIntoRegistry(registry, codeOpsProvider, {
            enabledInPilot: enabledSet.has(id),
            timeoutMs: enrich.timeoutMs,
          });
        } else if (id === CAPWIKI_SERVER_ID && capWikiProvider) {
          out[id] = registerNativeProviderIntoRegistry(registry, capWikiProvider, {
            enabledInPilot: enabledSet.has(id),
            timeoutMs: enrich.timeoutMs,
          });
        } else {
          out[id] = await registry.refreshFromLive(id, connectionManager, {
            ...enrich,
            enabledInPilot: enabledSet.has(id),
          });
        }
      } catch (err) {
        out[id] = { error: err instanceof Error ? err.message : String(err) };
      }
    }
    return out;
  };

  const close = async () => {
    closed = true;
    const bounded = (p: Promise<unknown> | null, ms = 10_000): Promise<unknown> =>
      p
        ? Promise.race([
            p.catch(() => {}),
            new Promise((resolve) => setTimeout(resolve, ms).unref()),
          ])
        : Promise.resolve();
    try {
      try {
        await bounded(workerdWarmUpPromise);
        workerdWarmUpPromise = null;
        await bounded(workerdInitPromise);
        await bounded(workerdInstancePromise);
      } finally {
        try {
          if (workerdHost) {
            const h = workerdHost;
            workerdHost = null;
            await bounded(h.dispose(), 15_000);
          }
        } finally {
          try {
            if (bridge) {
              const b = bridge;
              bridge = null;
              await bounded(b.close());
            }
          } finally {
            await connectionManager.closeAll();
          }
        }
      }
    } finally {
      try {
        governor?.flush();
      } catch {
        // Best-effort flush before closing registry DB
      }
      registry.close();
    }
  };

  return {
    registry,
    connectionManager,
    policyEngine,
    discovery,
    router,
    snippetStore,
    operationalMemory,
    agentCoordinator,
    verificationEngine,
    adaptiveEngine,
    traceStore,
    governor,
    getEnabledServers: () => enabledSet,
    getActiveProfile: () => activeProfile,
    ...(codexImportSummary ? { codexImportSummary } : {}),
    ...(codexImportSkipped !== undefined ? { codexImportSkipped } : {}),
    getWorkerdHost,
    setDefaultWorkspaceCwd,
    refreshLiveServers,
    close,
  };
}

const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;

function decodeStrictBase64(raw: string): string {
  const cleaned = raw.replace(/\s+/g, "");
  if (!cleaned || cleaned.length % 4 !== 0 || !BASE64_PATTERN.test(cleaned)) {
    throw new Error("Invalid base64 payload");
  }
  return Buffer.from(cleaned, "base64").toString("utf-8");
}

export function parseExecJsonInput(opts: {
  inline?: string;
  argsFile?: string;
  argsBase64?: string;
  stdinText?: string;
}): Record<string, unknown> {
  let raw: string | undefined;
  if (opts.argsFile) {
    raw = fs.readFileSync(path.resolve(opts.argsFile), "utf-8");
  } else if (opts.argsBase64 !== undefined) {
    raw = decodeStrictBase64(opts.argsBase64);
  } else if (opts.stdinText !== undefined) {
    raw = opts.stdinText;
  } else {
    raw = opts.inline;
  }
  if (!raw || !raw.trim()) {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Invalid JSON arguments: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("Arguments payload must be a JSON object");
  }
  return parsed as Record<string, unknown>;
}

export function parseCodeInput(opts: {
  inline?: string;
  codeFile?: string;
  codeBase64?: string;
  stdinText?: string;
}): string {
  let raw: string | undefined;
  if (opts.codeFile) {
    raw = fs.readFileSync(path.resolve(opts.codeFile), "utf-8");
  } else if (opts.codeBase64 !== undefined) {
    raw = decodeStrictBase64(opts.codeBase64);
  } else if (opts.stdinText !== undefined) {
    raw = opts.stdinText;
  } else {
    raw = opts.inline;
  }
  const trimmed = (raw ?? "").trim();
  if (!trimmed) {
    throw new Error("code is required");
  }
  return trimmed;
}

export async function runCli(argv: string[]): Promise<void> {
  if (argv.includes("--brief") || argv[0] === "brief") {
    console.log(JSON.stringify({ ok: true, ...AGENT_BRIEF_SPEC }, null, 2));
    return;
  }
  const [subcmd = "mcp", ...rest] = argv;
  const getFlag = (name: string): string | undefined => {
    const idx = rest.indexOf(name);
    return idx >= 0 && idx + 1 < rest.length ? rest[idx + 1] : undefined;
  };
  const hasFlag = (name: string): boolean => rest.includes(name);

  const resolveOptionalPath = (value: string | undefined): string | undefined => value ? path.resolve(value) : undefined;
  const dbPath = getFlag("--db") ?? process.env.MCP_CODEMODE_DB_PATH;
  const profileOverride = getFlag("--profile") ?? process.env.MCP_CODEMODE_PROFILE;
  const disableAllAutoImport = hasFlag("--no-auto-import");
  const autoImportGemini = !disableAllAutoImport
    && !hasFlag("--no-auto-import-gemini")
    && process.env.MCP_CODEMODE_AUTO_IMPORT_GEMINI !== "false";
  const autoImportCodex = !disableAllAutoImport
    && !hasFlag("--no-auto-import-codex")
    && (hasFlag("--auto-import-codex") || process.env.MCP_CODEMODE_AUTO_IMPORT_CODEX === "true");
  const serversConfigPath = resolveOptionalPath(getFlag("--servers-config") ?? process.env.MCP_CODEMODE_SERVERS_CONFIG);
  const policiesConfigPath = resolveOptionalPath(getFlag("--policies-config") ?? process.env.MCP_CODEMODE_POLICIES_CONFIG);
  const geminiDir = resolveOptionalPath(getFlag("--gemini-dir") ?? process.env.GEMINI_HOME);
  const codexDir = resolveOptionalPath(getFlag("--codex-dir") ?? process.env.CODEX_HOME);
  const codexConfigPath = resolveOptionalPath(getFlag("--codex-config") ?? process.env.MCP_CODEMODE_CODEX_CONFIG);
  const codexParityManifestPath = resolveOptionalPath(getFlag("--parity-manifest") ?? process.env.MCP_CODEMODE_PARITY_MANIFEST);
  const storeBackupPath = resolveOptionalPath(getFlag("--lu-store-backup") ?? process.env.LU_STORE_BACKUP_PATH);
  const autoImportLu = hasFlag("--auto-import-lu") || process.env.MCP_CODEMODE_AUTO_IMPORT_LU === "true";
  const authToken = getFlag("--auth-token") ?? process.env.MCP_CODEMODE_AUTH_TOKEN;
  const operatorToken = getFlag("--operator-token") ?? process.env.MCP_CODEMODE_OPERATOR_TOKEN;
  const runtimeOptions: GatewayRuntimeOptions = {
    dbPath,
    profileOverride,
    autoImportGemini,
    autoImportCodex,
    serversConfigPath,
    policiesConfigPath,
    geminiDir,
    codexDir,
    codexConfigPath,
    codexParityManifestPath,
  };

  if (subcmd === "tui") {
    const snapshot = hasFlag("--snapshot");
    const failTui = (code: string, message: string) => {
      console.error(JSON.stringify({ ok: false, error: { code, message } }));
      process.exitCode = 2;
    };
    if (!snapshot && (!process.stdin.isTTY || !process.stdout.isTTY || process.env.TERM === "dumb")) {
      failTui("TUI_REQUIRES_TTY", "Interactive TUI requires a VT terminal on stdin and stdout; use --snapshot when redirected.");
      return;
    }
    const [{ captureSnapshot, runTui }, { createTuiSource, VIEWS }] = await Promise.all([
      import("../tui/app.ts"), import("../tui/views.ts"),
    ]);
    const viewName = getFlag("--view") ?? (hasFlag("--view") ? "" : "workspace");
    const view = VIEWS.find((name) => name === viewName.toLowerCase());
    if (!view) {
      failTui("TUI_INVALID_VIEW", `Choose one of: ${VIEWS.join(", ")}.`);
      return;
    }
    const runtime = await createGatewayRuntime({ ...runtimeOptions, autoImportGemini: false, autoImportCodex: false });
    try {
      const source = createTuiSource(runtime, REPO_ROOT);
      const query = getFlag("--query") ?? "";
      if (snapshot) process.stdout.write(await captureSnapshot(source, view, 100, 28, query));
      else await runTui(source, view, query);
    } finally {
      await runtime.close();
    }
    return;
  }

  if (subcmd === "mcp") {
    const runtime = await createGatewayRuntime({ ...runtimeOptions, warmUpWorkerd: true });
    const server = createCodeModeMcpServer({
      discovery: runtime.discovery,
      router: runtime.router,
      getWorkerdHost: runtime.getWorkerdHost,
      onWorkspaceRootChanged: runtime.setDefaultWorkspaceCwd,
    });
    const transport = new StdioServerTransport();
    let closing = false;
    const cleanup = async () => {
      if (closing) return;
      closing = true;
      await runtime.close();
      process.exit(0);
    };
    transport.onclose = () => void cleanup();
    process.stdin.once("end", () => setImmediate(() => void cleanup()));
    process.once("SIGINT", () => void cleanup());
    process.once("SIGTERM", () => void cleanup());
    await server.connect(transport);
    return;
  }

  if (subcmd === "serve") {
    const port = Number(getFlag("--port") ?? "4319");
    const runtime = await createGatewayRuntime({ ...runtimeOptions, warmUpWorkerd: true });
    if (autoImportLu) {
      const { importLuEcosystem } = await import("../registry/lu-importer.ts");
      const res = importLuEcosystem({ registry: runtime.registry, storeBackupPath, enabledServers: runtime.getEnabledServers() });
      for (const cfg of res.serverConfigs) runtime.connectionManager.registerServer(cfg);
    }
    const srv = await startHttpCodeModeServer(runtime, port, "127.0.0.1", { authToken, operatorToken });
    console.log(JSON.stringify({ listening: srv.url, port: srv.port, exposedTools: 4, authRequired: Boolean(authToken) }));
    const cleanup = async () => {
      await srv.close();
      await runtime.close();
      process.exit(0);
    };
    process.once("SIGINT", () => void cleanup());
    process.once("SIGTERM", () => void cleanup());
    return;
  }

  if (subcmd === "daemon") {
    const action = rest[0] || "status";
    const statePath = resolveOptionalPath(getFlag("--state-path")) ?? getDefaultDaemonStatePath();

    if (action === "start") {
      const portRaw = getFlag("--port");
      let port: number | undefined;
      if (portRaw !== undefined) {
        const parsed = portRaw.trim() === "" ? NaN : Number(portRaw);
        if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
          console.error(`Invalid --port '${portRaw}'. Expected finite integer between 0 and 65535.`);
          process.exit(1);
        }
        port = parsed;
      }
      const idleTtlRaw = getFlag("--idle-ttl-ms");
      let idleTtlMs = DEFAULT_IDLE_TTL_MS;
      if (idleTtlRaw !== undefined) {
        const parsed = idleTtlRaw.trim() === "" ? NaN : Number(idleTtlRaw);
        if (!Number.isFinite(parsed) || parsed < 0) {
          console.error(`Invalid --idle-ttl-ms '${idleTtlRaw}'. Expected finite number >= 0.`);
          process.exit(1);
        }
        idleTtlMs = parsed;
      }
      const handle = await startLocalDaemon({
        port,
        statePath,
        idleTtlMs,
        token: authToken,
        dbPath,
        runtimeOptions,
        autoImportLu,
        storeBackupPath,
      });
      console.log(
        JSON.stringify({
          listening: handle.url,
          port: handle.port,
          pid: process.pid,
          profile: handle.state.profile,
          statePath: handle.statePath,
          idleTtlMs,
          exposedTools: 4,
        }),
      );
      const cleanup = async () => {
        await handle.close();
        process.exit(0);
      };
      process.once("SIGINT", () => void cleanup());
      process.once("SIGTERM", () => void cleanup());
      return;
    }

    if (action === "status") {
      const state = readDaemonState(statePath);
      const alive = await isDaemonAlive(state);
      if (alive && state) {
        let health: unknown = null;
        try {
          const res = await fetch(`http://127.0.0.1:${state.port}/health`);
          if (res.ok) health = await res.json();
        } catch {
          // ignore
        }
        console.log(
          JSON.stringify(
            {
              running: true,
              pid: state.pid,
              port: state.port,
              profile: state.profile,
              dbPath: state.dbPath,
              startedAt: state.startedAt,
              statePath,
              health,
            },
            null,
            2,
          ),
        );
      } else {
        console.log(
          JSON.stringify(
            {
              running: false,
              statePath,
              staleState: Boolean(state),
            },
            null,
            2,
          ),
        );
      }
      return;
    }

    if (action === "stop") {
      const state = readDaemonState(statePath);
      if (!state) {
        console.log(JSON.stringify({ stopped: false, reason: "no_state_file", statePath }, null, 2));
        return;
      }
      try {
        const res = await fetch(`http://127.0.0.1:${state.port}/api/shutdown`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${state.token}`,
          },
          body: JSON.stringify({}),
        });
        if (res.ok) {
          console.log(JSON.stringify({ stopped: true, pid: state.pid, port: state.port, statePath }, null, 2));
          return;
        }
        console.error(JSON.stringify({ stopped: false, status: res.status, statePath }));
        process.exit(1);
      } catch {
        fs.rmSync(statePath, { force: true });
        console.log(
          JSON.stringify(
            { stopped: false, reason: "not_reachable", cleanedStaleState: true, statePath },
            null,
            2,
          ),
        );
        return;
      }
    }

    console.error("Usage: mcp-codemode daemon <start|status|stop> [--port 4319] [--state-path <path>] [--idle-ttl-ms <ms>]");
    process.exit(1);
  }

  if (subcmd === "approve") {
    const execId = rest[0];
    if (!execId) {
      console.error("Usage: mcp-codemode approve <executionId> [--db <path>]");
      process.exit(1);
    }
    const runtime = await createGatewayRuntime({ dbPath, autoImportGemini: false, autoImportCodex: false });
    try {
      const approved = runtime.policyEngine.approveExecution(execId);
      console.log(JSON.stringify(approved, null, 2));
    } finally {
      await runtime.close();
    }
    return;
  }

  if (subcmd === "refresh") {
    const serversCfgPath = resolveLayeredConfigPath(serversConfigPath, [
      path.join(REPO_ROOT, "config", "servers.local.json"),
      path.join(REPO_ROOT, "config", "servers.json"),
      path.join(REPO_ROOT, "config", "servers.example.json"),
    ]);
    const serversCfg = JSON.parse(fs.readFileSync(serversCfgPath, "utf-8"));
    const runtime = await createGatewayRuntime(runtimeOptions);
    try {
      const summary = autoImportGemini ? importGeminiEcosystem(runtime.registry, {
        pilotServers: Array.from(runtime.getEnabledServers()),
        serverEnrichments: serversCfg.serverEnrichments,
        customServers: serversCfg.customServers,
      }) : null;
      const live = hasFlag("--live") ? await runtime.refreshLiveServers() : {};
      console.log(JSON.stringify({ catalogImport: summary, codexImport: runtime.codexImportSummary ?? null, liveIntrospection: live }, null, 2));
    } finally {
      await runtime.close();
    }
    return;
  }

  if (subcmd === "status") {
    const runtime = await createGatewayRuntime(runtimeOptions);
    try {
      const servers = runtime.registry.listServers();
      const caps = runtime.registry.listCapabilities({ includeCold: true });
      printCliPayload(
        {
          activeProfile: runtime.getActiveProfile(),
          enabledServers: Array.from(runtime.getEnabledServers()),
          totalRegisteredServers: servers.length,
          totalIndexedCapabilities: caps.length,
          codexImport: runtime.codexImportSummary ?? null,
          exposedGatewayTools: 4,
        },
        rest,
        "Gateway Status",
      );
    } finally {
      await runtime.close();
    }
    return;
  }

  if (subcmd === "isolation") {
    const action = rest[0] || "audit";
    const stateDir = getFlag("--state-dir") ?? path.join(REPO_ROOT, "data", "host-isolation");
    const geminiDir = getFlag("--gemini-dir");

    if (action === "audit") {
      console.log(JSON.stringify(auditHostClientExposure({ geminiDir }), null, 2));
      return;
    }
    if (action === "apply") {
      const passthroughRaw = getFlag("--keep-direct");
      const passthrough = passthroughRaw
        ? passthroughRaw.split(",").map((s) => s.trim()).filter(Boolean)
        : [];
      const res = applyHostContextIsolation({
        geminiDir,
        stateDir,
        gatewayRepoRoot: REPO_ROOT,
        directPassthroughServers: passthrough,
      });
      console.log(
        JSON.stringify(
          {
            applied: true,
            manifestPath: res.manifestPath,
            beforeToolsExposed: res.before.exposedToolsCount,
            afterToolsExposed: res.after.exposedToolsCount,
            beforeServersExposed: res.before.exposedServersCount,
            afterServersExposed: res.after.exposedServersCount,
            exposedServers: res.after.exposedServerNames,
          },
          null,
          2,
        ),
      );
      return;
    }
    if (action === "restore") {
      const res = restoreHostContextIsolation({ geminiDir, stateDir });
      const after = auditHostClientExposure({ geminiDir });
      console.log(
        JSON.stringify(
          {
            restored: true,
            restoredFilesCount: res.restoredFilesCount,
            exposedServersCount: after.exposedServersCount,
            exposedToolsCount: after.exposedToolsCount,
          },
          null,
          2,
        ),
      );
      return;
    }
    if (action === "direct-enable" || action === "direct-disable") {
      const srv = rest[1];
      if (!srv) {
        console.error(`Usage: mcp-codemode isolation ${action} <serverName>`);
        process.exit(1);
      }
      const after = enableDirectServerOverride({
        geminiDir,
        stateDir,
        serverName: srv,
        directEnabled: action === "direct-enable",
      });
      console.log(
        JSON.stringify(
          {
            serverName: srv,
            directEnabled: action === "direct-enable",
            exposedServersCount: after.exposedServersCount,
            exposedToolsCount: after.exposedToolsCount,
            exposedServers: after.exposedServerNames,
          },
          null,
          2,
        ),
      );
      return;
    }
    console.error("Usage: mcp-codemode isolation <audit|apply|restore|direct-enable|direct-disable>");
    process.exit(1);
  }

  if (subcmd === "codex-isolation") {
    const action = rest[0] || "audit";
    const stateDir = getFlag("--state-dir") ?? path.join(REPO_ROOT, "data", "codex-host-isolation");
    const codexDir = getFlag("--codex-dir");
    const codexDbPath = getFlag("--codex-db") ?? path.join(REPO_ROOT, "data", "registry-codex.sqlite");
    const profile = getFlag("--profile") ?? "codex-full";

    if (action === "audit") {
      console.log(JSON.stringify(auditCodexHostExposure({ codexDir }), null, 2));
      return;
    }
    if (action === "plan") {
      const plan = planCodexHostIsolation({ codexDir, codexDbPath, profile });
      console.log(
        JSON.stringify(
          {
            configPath: plan.configPath,
            before: {
              enabledUserMcpCount: plan.before.enabledUserMcpCount,
              enabledUserMcpServers: plan.before.enabledUserMcpServers,
              enabledPluginCount: plan.before.enabledPluginCount,
              enabledPlugins: plan.before.enabledPlugins,
            },
            after: {
              enabledUserMcpCount: plan.after.enabledUserMcpCount,
              enabledUserMcpServers: plan.after.enabledUserMcpServers,
              enabledPluginCount: plan.after.enabledPluginCount,
              enabledPlugins: plan.after.enabledPlugins,
            },
            changedMcpServers: plan.changedMcpServers,
            changedPlugins: plan.changedPlugins,
            codemodeArgsUpdated: plan.codemodeArgsUpdated,
            unrelatedSectionsIdentical: plan.unrelatedSectionsIdentical,
          },
          null,
          2,
        ),
      );
      return;
    }
    if (action === "apply") {
      const res = applyCodexHostIsolation({ codexDir, stateDir, codexDbPath, profile });
      console.log(
        JSON.stringify(
          {
            applied: true,
            manifestPath: res.manifestPath,
            beforeEnabledUserMcpCount: res.before.enabledUserMcpCount,
            afterEnabledUserMcpCount: res.after.enabledUserMcpCount,
            afterEnabledUserMcpServers: res.after.enabledUserMcpServers,
            beforeEnabledPluginCount: res.before.enabledPluginCount,
            afterEnabledPluginCount: res.after.enabledPluginCount,
            afterEnabledPlugins: res.after.enabledPlugins,
            changedMcpCount: res.changedMcpServers.length,
            changedPluginCount: res.changedPlugins.length,
          },
          null,
          2,
        ),
      );
      return;
    }
    if (action === "restore") {
      const res = restoreCodexHostIsolation({ codexDir, stateDir });
      const after = auditCodexHostExposure({ codexDir });
      console.log(
        JSON.stringify(
          {
            restored: res.restored,
            configPath: res.configPath,
            enabledUserMcpCount: after.enabledUserMcpCount,
            enabledPluginCount: after.enabledPluginCount,
          },
          null,
          2,
        ),
      );
      return;
    }
    console.error("Usage: mcp-codemode codex-isolation <audit|plan|apply|restore>");
    process.exit(1);
  }

  const VALUE_FLAGS = new Set([
    "--db",
    "--profile",
    "--servers-config",
    "--policies-config",
    "--gemini-dir",
    "--codex-dir",
    "--codex-config",
    "--parity-manifest",
    "--limit",
    "--server",
    "--category",
    "--args-file",
    "--args-base64",
    "--code-file",
    "--code-base64",
    "--client",
    "--timeout-ms",
    "--max-bytes",
    "--execution-id",
    "--approval-token",
    "--request-id",
    "--agent",
    "--session",
    "--project",
  ]);
  const getPositionalArgs = (args: string[]): string[] => {
    const out: string[] = [];
    for (let i = 0; i < args.length; i += 1) {
      const token = args[i];
      if (VALUE_FLAGS.has(token)) {
        i += 1;
        continue;
      }
      if (token.startsWith("--")) continue;
      out.push(token);
    }
    return out;
  };

  if (subcmd === "search") {
    const positional = getPositionalArgs(rest);
    const query = positional.join(" ").trim() || undefined;
    const limitRaw = getFlag("--limit");
    const limit = limitRaw ? Number(limitRaw) : 8;
    const runtime = await createGatewayRuntime(runtimeOptions);
    try {
      const result = await runtime.discovery.search({
        query,
        category: getFlag("--category"),
        serverId: getFlag("--server"),
        includeCold: !hasFlag("--no-cold"),
        onlyEnabledProfile: hasFlag("--only-enabled"),
        limit: Number.isFinite(limit) && limit > 0 ? limit : 8,
      });
      printCliPayload(result, rest, "Search Capabilities");
    } finally {
      await runtime.close();
    }
    return;
  }

  if (subcmd === "details") {
    const ids = getPositionalArgs(rest);
    if (ids.length === 0) {
      console.error("Usage: mcp-codemode details <capability_id> [capability_id...] [--no-schema] [--no-ts]");
      process.exit(1);
    }
    const runtime = await createGatewayRuntime(runtimeOptions);
    try {
      const details = await runtime.discovery.getDetails({
        capabilityIds: ids,
        includeRawSchema: !hasFlag("--no-schema"),
        includeTypescript: !hasFlag("--no-ts"),
      });
      printCliPayload({ count: details.length, capabilities: details }, rest, "Capability Details");
    } finally {
      await runtime.close();
    }
    return;
  }

  if (subcmd === "exec") {
    const positional = getPositionalArgs(rest);
    const capabilityId = positional[0];
    if (!capabilityId) {
      console.error("Usage: mcp-codemode exec <capability_id> [<json_args>] [--args-file <path>] [--args-base64 <b64>] [--stdin]");
      process.exit(1);
    }
    let parsedArgs: Record<string, unknown>;
    try {
      const stdinText = hasFlag("--stdin") ? fs.readFileSync(0, "utf-8") : undefined;
      parsedArgs = parseExecJsonInput({
        inline: positional[1],
        argsFile: getFlag("--args-file"),
        argsBase64: getFlag("--args-base64"),
        stdinText,
      });
    } catch (err) {
      printCliPayload({ status: "FAILED", error: err instanceof Error ? err.message : String(err) }, rest, "Execute", "stderr");
      process.exitCode = 1;
      return;
    }
    const timeoutRaw = getFlag("--timeout-ms");
    const maxBytesRaw = getFlag("--max-bytes");
    const reqId = getFlag("--request-id");
    const agentId = getFlag("--agent");
    const sessionId = getFlag("--session") ?? reqId;
    const projectId = getFlag("--project");
    const runtime = await createGatewayRuntime(runtimeOptions);
    try {
      const res = await runtime.router.executeSingle({
        capabilityId,
        arguments: parsedArgs,
        timeoutMs: timeoutRaw ? Number(timeoutRaw) : undefined,
        maxResultBytes: maxBytesRaw ? Number(maxBytesRaw) : undefined,
        executionId: getFlag("--execution-id"),
        requestId: reqId,
        approvalToken: getFlag("--approval-token"),
        ...(agentId
          ? {
              agentContext: {
                agentId,
                sessionId: sessionId ?? `sess_${agentId}`,
                ...(projectId ? { projectId } : {}),
                ...(reqId ? { requestId: reqId } : {}),
              },
            }
          : {}),
      });
      printCliPayload(res, rest);
      if (res.status !== "COMPLETED") {
        process.exitCode = 1;
      }
    } finally {
      await runtime.close();
    }
    return;
  }

  if (subcmd === "code") {
    const positional = getPositionalArgs(rest);
    let code: string;
    try {
      const stdinText = hasFlag("--stdin") ? fs.readFileSync(0, "utf-8") : undefined;
      code = parseCodeInput({
        inline: positional.join(" "),
        codeFile: getFlag("--code-file"),
        codeBase64: getFlag("--code-base64"),
        stdinText,
      });
    } catch (err) {
      printCliPayload({ status: "FAILED", error: err instanceof Error ? err.message : String(err) }, rest, "Code", "stderr");
      process.exitCode = 1;
      return;
    }
    const timeoutRaw = getFlag("--timeout-ms");
    const maxBytesRaw = getFlag("--max-bytes");
    const runtime = await createGatewayRuntime(runtimeOptions);
    try {
      const host = await runtime.getWorkerdHost();
      const res = await host.executeCode({
        code,
        timeoutMs: timeoutRaw ? Number(timeoutRaw) : undefined,
        maxResultBytes: maxBytesRaw ? Number(maxBytesRaw) : undefined,
        approvalExecutionId: getFlag("--execution-id"),
        approvalToken: getFlag("--approval-token"),
      });
      printCliPayload(res, rest);
      if (res.status !== "COMPLETED") {
        process.exitCode = 1;
      }
    } finally {
      await runtime.close();
    }
    return;
  }

  if (subcmd === "skills") {
    const positional = getPositionalArgs(rest);
    const query = positional.join(" ").trim();
    if (!query) {
      console.error("Usage: mcp-codemode skills <query> [--limit <N>] [--client <name>]");
      process.exit(1);
    }
    const limitRaw = getFlag("--limit");
    const limit = limitRaw ? Number(limitRaw) : 8;
    const client = getFlag("--client") ?? "chatgpt";
    const runtime = await createGatewayRuntime(runtimeOptions);
    try {
      const res = await runtime.router.executeSingle({
        capabilityId: "capability-wiki__search_skills",
        arguments: {
          query,
          limit: Number.isFinite(limit) && limit > 0 ? limit : 8,
          client,
        },
      });
      console.log(JSON.stringify(res, null, 2));
      if (res.status !== "COMPLETED") {
        process.exitCode = 1;
      }
    } finally {
      await runtime.close();
    }
    return;
  }

  if (subcmd === "read-skill") {
    const positional = getPositionalArgs(rest);
    const identifier = positional[0];
    if (!identifier) {
      console.error("Usage: mcp-codemode read-skill <skill_id_or_name> [--client <name>]");
      process.exit(1);
    }
    const client = getFlag("--client") ?? "chatgpt";
    const runtime = await createGatewayRuntime(runtimeOptions);
    try {
      const res = await runtime.router.executeSingle({
        capabilityId: "capability-wiki__read_skill",
        arguments: { identifier, client },
      });
      console.log(JSON.stringify(res, null, 2));
      if (res.status !== "COMPLETED") {
        process.exitCode = 1;
      }
    } finally {
      await runtime.close();
    }
    return;
  }

  if (subcmd === "decide") {
    const positional = getPositionalArgs(rest);
    const task = getFlag("--task") ?? positional.join(" ").trim();
    if (!task) {
      console.error("Usage: mcp-codemode decide --task <description> [--limit <n>] [--threshold <0..1>]");
      process.exit(1);
    }
    const limit = Number(getFlag("--limit") ?? "12");
    const threshold = Number(getFlag("--threshold") ?? "0.6");
    const runtime = await createGatewayRuntime(runtimeOptions);
    try {
      const found = await runtime.discovery.search({ query: task, limit, includeCold: false });
      const candidates: CandidateCapability[] = found.results.map((r) => ({
        id: r.canonicalId,
        kind: "mcp_tool",
        summary: r.summary,
        domain: r.category || r.serverId || "general",
        enabledInActiveProfile: r.enabledInActiveProfile,
        prerequisiteOk: r.prerequisiteOk,
      }));
      const decision = await decideCapabilities({
        task,
        candidates,
        thresholds: { activationThreshold: threshold },
        decisionLogPath: path.join(REPO_ROOT, "data", "rizzo-decisions.jsonl"),
      });
      printCliPayload(decision, rest, "Capability Decision");
    } finally {
      await runtime.close();
    }
    return;
  }

  if (AGENT_CLI_SUBCOMMANDS.has(subcmd)) {
    const runtime = await createGatewayRuntime(runtimeOptions);
    try {
      const out = await executeAgentCliCommand(subcmd, rest, {
        runtime,
        repoRoot: REPO_ROOT,
      });
      if (out.stdout) console.log(out.stdout);
      if (out.stderr) console.error(out.stderr);
      if (out.exitCode !== 0) {
        process.exitCode = out.exitCode;
      }
    } finally {
      await runtime.close();
    }
    return;
  }

  console.error(
    `Unknown subcommand '${subcmd}'. Supported: mcp | serve | daemon | tui | workspace | route | plan | workflow | trace | explain | executions | servers | context | diagnostics | audit | brief | search | details | exec | code | decide | skills | read-skill | approve | refresh | status | isolation | codex-isolation`,
  );
  process.exit(2);
}
