import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { ServerConnectionConfig } from "../types.ts";
import {
  toServerConnectionConfig,
  type NativeMcpProvider,
} from "../native/native-provider.ts";
import {
  createAbortError,
  ServerSemaphorePool,
} from "../execution/server-semaphore.ts";
import {
  extractSecretValuesFromConfig,
  redactText,
} from "../security/redactor.ts";
import {
  checkTcpPrerequisite,
  interpolateMacro,
  normalizeWindowsCommand,
} from "./windows-spawn.ts";

export interface RawMcpTool {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  annotations?: Record<string, unknown>;
}

export interface LiveIntrospectionResult {
  serverId: string;
  serverName: string;
  serverVersion?: string;
  tools: RawMcpTool[];
  resources: Array<Record<string, unknown>>;
  prompts: Array<Record<string, unknown>>;
}

export interface ServerHealthStatus {
  serverId: string;
  state: "CONNECTED" | "REGISTERED" | "PREREQUISITE_OFFLINE" | "DEGRADED";
  prerequisiteOk: boolean;
  offlinePorts: number[];
  lastError?: string;
}

export interface CallToolOptions {
  signal?: AbortSignal;
  readOnlyHint?: boolean;
  idempotentHint?: boolean;
  priority?: number;
}

interface ActiveSession {
  client: Client;
  transport: StdioClientTransport | StreamableHTTPClientTransport;
  lastUsedAt: number;
  idleTimer?: NodeJS.Timeout;
  secrets: string[];
}

function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  label: string,
  signal?: AbortSignal,
): Promise<T> {
  if (signal?.aborted) {
    return Promise.reject(createAbortError(signal.reason));
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      if (signal && onAbort) {
        signal.removeEventListener("abort", onAbort);
      }
    };
    const onAbort = signal
      ? () => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(createAbortError(signal.reason));
        }
      : undefined;
    if (signal && onAbort) {
      signal.addEventListener("abort", onAbort, { once: true });
    }
    let clampedMs = Number.isFinite(ms) ? Math.trunc(ms) : 30_000;
    if (clampedMs < 1) clampedMs = 1;
    if (clampedMs > 300_000) clampedMs = 300_000;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error(`${label} timed out after ${clampedMs}ms`));
    }, clampedMs);
    timer.unref?.();
    promise.then(
      (v) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(v);
      },
      (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      },
    );
  });
}

export function buildChildEnvironment(
  config: ServerConnectionConfig,
  hostEnvironment: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const merged: Record<string, string> = {};
  const inheritedNames = config.inheritEnv ?? Object.keys(hostEnvironment);
  for (const name of inheritedNames) {
    const value = hostEnvironment[name];
    if (typeof value === "string") merged[name] = value;
  }
  for (const [name, value] of Object.entries(config.env ?? {})) {
    merged[name] = interpolateMacro(value, config.pluginRoot);
  }
  return merged;
}

export function filterToolsByConfig(
  tools: RawMcpTool[],
  config: Pick<ServerConnectionConfig, "allowedTools" | "blockedTools">,
): RawMcpTool[] {
  const allowed = config.allowedTools === undefined ? undefined : new Set(config.allowedTools);
  const blocked = new Set(config.blockedTools ?? []);
  return tools.filter((tool) => (allowed === undefined || allowed.has(tool.name)) && !blocked.has(tool.name));
}

export class McpConnectionManager {
  private configs = new Map<string, ServerConnectionConfig>();
  private nativeProviders = new Map<string, NativeMcpProvider>();
  private sessions = new Map<string, ActiveSession>();
  private connecting = new Map<string, Promise<ActiveSession>>();
  private disconnecting = new Map<string, Promise<void>>();
  private lastErrors = new Map<string, string>();
  private readonly semaphore: ServerSemaphorePool;

  constructor(semaphore?: ServerSemaphorePool) {
    this.semaphore = semaphore ?? new ServerSemaphorePool();
  }

  registerServer(config: ServerConnectionConfig): void {
    this.configs.set(config.serverId, { ...config });
    this.semaphore.configureFromServerConfig(config);
  }

  registerNativeProvider(provider: NativeMcpProvider, opts?: { timeoutMs?: number }): void {
    this.nativeProviders.set(provider.serverId, provider);
    this.registerServer(toServerConnectionConfig(provider, opts));
  }

  getSemaphorePool(): ServerSemaphorePool {
    return this.semaphore;
  }

  getConfig(serverId: string): ServerConnectionConfig | undefined {
    return this.configs.get(serverId);
  }

  listRegisteredIds(): string[] {
    return Array.from(this.configs.keys());
  }

  isConnected(serverId: string): boolean {
    return this.nativeProviders.has(serverId) || this.sessions.has(serverId);
  }

  async checkPrerequisites(serverId: string): Promise<{ ok: boolean; offlinePorts: number[] }> {
    const cfg = this.configs.get(serverId);
    if (!cfg || !cfg.prerequisitePorts?.length) {
      return { ok: true, offlinePorts: [] };
    }
    const offlinePorts: number[] = [];
    for (const port of cfg.prerequisitePorts) {
      const open = await checkTcpPrerequisite("127.0.0.1", port, 300);
      if (!open) offlinePorts.push(port);
    }
    return { ok: offlinePorts.length === 0, offlinePorts };
  }

  async healthCheck(serverId: string): Promise<ServerHealthStatus> {
    if (this.nativeProviders.has(serverId)) {
      return {
        serverId,
        state: "CONNECTED",
        prerequisiteOk: true,
        offlinePorts: [],
      };
    }
    const cfg = this.configs.get(serverId);
    if (!cfg) {
      return {
        serverId,
        state: "DEGRADED",
        prerequisiteOk: false,
        offlinePorts: [],
        lastError: `Unknown serverId: ${serverId}`,
      };
    }
    const prereq = await this.checkPrerequisites(serverId);
    if (!prereq.ok) {
      return {
        serverId,
        state: "PREREQUISITE_OFFLINE",
        prerequisiteOk: false,
        offlinePorts: prereq.offlinePorts,
        lastError: `Required local TCP port(s) offline: ${prereq.offlinePorts.join(", ")}`,
      };
    }
    const lastErr = this.lastErrors.get(serverId);
    return {
      serverId,
      state: this.sessions.has(serverId) ? "CONNECTED" : lastErr ? "DEGRADED" : "REGISTERED",
      prerequisiteOk: true,
      offlinePorts: [],
      ...(lastErr ? { lastError: lastErr } : {}),
    };
  }

  private bumpIdleTimer(serverId: string, session: ActiveSession, idleMs: number): void {
    session.lastUsedAt = Date.now();
    if (session.idleTimer) clearTimeout(session.idleTimer);
    session.idleTimer = setTimeout(() => {
      void this.disconnect(serverId);
    }, idleMs);
    session.idleTimer.unref?.();
  }

  private async ensureSession(serverId: string): Promise<ActiveSession> {
    const pendingDisconnect = this.disconnecting.get(serverId);
    if (pendingDisconnect) {
      await pendingDisconnect;
    }

    const existing = this.sessions.get(serverId);
    const cfg = this.configs.get(serverId);
    if (!cfg) {
      throw new Error(`Server '${serverId}' is not registered in McpConnectionManager`);
    }
    const idleMs = cfg.idleTimeoutMs ?? 300_000;
    if (existing) {
      this.bumpIdleTimer(serverId, existing, idleMs);
      return existing;
    }

    const inflight = this.connecting.get(serverId);
    if (inflight) return inflight;

    const connectPromise = this.connectNewSession(cfg);
    this.connecting.set(serverId, connectPromise);
    try {
      const session = await connectPromise;
      this.sessions.set(serverId, session);
      this.lastErrors.delete(serverId);
      this.bumpIdleTimer(serverId, session, idleMs);
      return session;
    } finally {
      this.connecting.delete(serverId);
    }
  }

  private async connectNewSession(cfg: ServerConnectionConfig): Promise<ActiveSession> {
    const prereq = await this.checkPrerequisites(cfg.serverId);
    if (!prereq.ok) {
      const msg = `PREREQUISITE_OFFLINE: server '${cfg.serverId}' requires local TCP port(s) ${prereq.offlinePorts.join(", ")}`;
      this.lastErrors.set(cfg.serverId, msg);
      throw new Error(msg);
    }

    const inheritedSecrets = (cfg.inheritEnv ?? [])
      .filter((name) => /(?:token|key|secret|password|credential|auth|cookie)/i.test(name))
      .map((name) => process.env[name])
      .filter((value): value is string => typeof value === "string" && value.length >= 4);
    const secrets = [...extractSecretValuesFromConfig(cfg.env, cfg.headers), ...inheritedSecrets];
    const connectTimeout = Math.min(cfg.startupTimeoutMs ?? cfg.timeoutMs ?? 20_000, 180_000);
    const client = new Client(
      { name: "mcp-codemode-foundation", version: "0.1.0" },
      { capabilities: {} },
    );

    let transport: StdioClientTransport | StreamableHTTPClientTransport;

    if (cfg.transport === "stdio") {
      if (!cfg.command) {
        throw new Error(`STDIO server '${cfg.serverId}' is missing 'command'`);
      }
      const norm = normalizeWindowsCommand(cfg.command, cfg.args ?? [], cfg.pluginRoot);
      const mergedEnv = buildChildEnvironment(cfg);
      transport = new StdioClientTransport({
        command: norm.command,
        args: norm.args,
        env: mergedEnv,
        cwd: cfg.cwd ? interpolateMacro(cfg.cwd, cfg.pluginRoot) : undefined,
        stderr: "pipe",
      });
      // Drain child stderr continuously so verbose servers never block on a full OS pipe buffer
      const stderrStream = (transport as any).stderr;
      if (stderrStream && typeof stderrStream.on === "function") {
        let stderrRing = "";
        stderrStream.on("data", (chunk: Buffer | string) => {
          const text = typeof chunk === "string" ? chunk : chunk.toString("utf-8");
          stderrRing = (stderrRing + text).slice(-4096);
          this.lastErrors.set(cfg.serverId, redactText(stderrRing.trim(), secrets));
        });
      }
    } else if (cfg.transport === "streamable-http") {
      if (!cfg.url || cfg.url.includes("${")) {
        throw new Error(`HTTP server '${cfg.serverId}' has missing or unresolved URL '${cfg.url ?? ""}'`);
      }
      const headers: Record<string, string> = { ...(cfg.headers ?? {}) };
      transport = new StreamableHTTPClientTransport(new URL(cfg.url), {
        requestInit: Object.keys(headers).length > 0 ? { headers } : undefined,
      });
    } else {
      throw new Error(`Unsupported transport '${cfg.transport}' for server '${cfg.serverId}'`);
    }

    transport.onclose = () => {
      const s = this.sessions.get(cfg.serverId);
      if (s?.idleTimer) clearTimeout(s.idleTimer);
      this.sessions.delete(cfg.serverId);
    };

    try {
      await withTimeout(client.connect(transport), connectTimeout, `Connect(${cfg.serverId})`);
      return {
        client,
        transport,
        lastUsedAt: Date.now(),
        secrets,
      };
    } catch (err) {
      try {
        await transport.close();
      } catch {
        // ignore cleanup error
      }
      const cleanMsg = redactText(err instanceof Error ? err.message : String(err), secrets);
      this.lastErrors.set(cfg.serverId, cleanMsg);
      throw new Error(`Failed connecting to '${cfg.serverId}': ${cleanMsg}`);
    }
  }

  async introspect(serverId: string): Promise<LiveIntrospectionResult> {
    const cfg = this.configs.get(serverId);
    const nativeProvider = this.nativeProviders.get(serverId);
    if (nativeProvider) {
      return {
        serverId,
        serverName: nativeProvider.displayName || serverId,
        serverVersion: nativeProvider.version,
        tools: filterToolsByConfig(
          nativeProvider.tools.map((t) => ({
            name: t.name,
            description: t.description,
            inputSchema: (t.inputSchema ?? { type: "object", properties: {} }) as Record<string, unknown>,
            ...(t.outputSchema ? { outputSchema: t.outputSchema } : {}),
            ...(t.annotations ? { annotations: t.annotations } : {}),
          })),
          cfg ?? {},
        ),
        resources: [],
        prompts: [],
      };
    }
    const timeout = cfg?.startupTimeoutMs ?? cfg?.timeoutMs ?? 20_000;
    const session = await this.ensureSession(serverId);
    const serverVersionInfo = session.client.getServerVersion();
    const caps = session.client.getServerCapabilities();

    const toolsResp = await withTimeout(
      session.client.listTools(),
      timeout,
      `listTools(${serverId})`,
    );

    let resources: Array<Record<string, unknown>> = [];
    if (caps?.resources) {
      try {
        const resResp = await withTimeout(
          session.client.listResources(),
          timeout,
          `listResources(${serverId})`,
        );
        resources = (resResp.resources ?? []) as Array<Record<string, unknown>>;
      } catch {
        resources = [];
      }
    }

    let prompts: Array<Record<string, unknown>> = [];
    if (caps?.prompts) {
      try {
        const prResp = await withTimeout(
          session.client.listPrompts(),
          timeout,
          `listPrompts(${serverId})`,
        );
        prompts = (prResp.prompts ?? []) as Array<Record<string, unknown>>;
      } catch {
        prompts = [];
      }
    }

    return {
      serverId,
      serverName: serverVersionInfo?.name ?? serverId,
      serverVersion: serverVersionInfo?.version,
      tools: filterToolsByConfig(
        (toolsResp.tools ?? []).map((t) => ({
          name: t.name,
          description: t.description,
          inputSchema: (t.inputSchema ?? { type: "object", properties: {} }) as Record<string, unknown>,
          ...(t.outputSchema ? { outputSchema: t.outputSchema as Record<string, unknown> } : {}),
          ...(t.annotations ? { annotations: t.annotations as Record<string, unknown> } : {}),
        })),
        cfg ?? {},
      ),
      resources,
      prompts,
    };
  }

  async callTool(
    serverId: string,
    toolName: string,
    args: Record<string, unknown> = {},
    timeoutMs?: number,
    options?: CallToolOptions,
  ): Promise<{
    content: Array<Record<string, unknown>>;
    structuredContent?: unknown;
    isError?: boolean;
  }> {
    const cfg = this.configs.get(serverId);
    if (cfg?.allowedTools !== undefined && !cfg.allowedTools.includes(toolName)) {
      throw new Error(`Tool '${toolName}' is not in the allowed-tools list for server '${serverId}'`);
    }
    if (cfg?.blockedTools?.includes(toolName)) {
      throw new Error(`Tool '${toolName}' is blocked for server '${serverId}'`);
    }
    const effectiveTimeout = timeoutMs ?? cfg?.toolTimeoutMs ?? cfg?.timeoutMs ?? 30_000;
    const signal = options?.signal;
    const canRetryOnEof =
      (options?.readOnlyHint === true || options?.idempotentHint === true) && !signal?.aborted;
    const requestOptions = signal ? { signal } : undefined;

    const release = await this.semaphore.acquire(serverId, signal, options?.priority);
    try {
      if (signal?.aborted) {
        throw createAbortError(signal.reason);
      }
      const nativeProvider = this.nativeProviders.get(serverId);
      if (nativeProvider) {
        const tool = nativeProvider.tools.find((t) => t.name === toolName);
        if (!tool) {
          throw new Error(`Unknown tool '${toolName}' on native server '${serverId}'`);
        }
        try {
          const result = await withTimeout(
            Promise.resolve().then(() =>
              tool.handler(args, { signal, timeoutMs: effectiveTimeout }),
            ),
            effectiveTimeout,
            `callTool(${serverId}/${toolName})`,
            signal,
          );
          return result;
        } catch (err) {
          if ((err instanceof Error && err.name === "AbortError") || signal?.aborted) {
            throw err instanceof Error && err.name === "AbortError"
              ? err
              : createAbortError(signal?.reason ?? err);
          }
          const msg = err instanceof Error ? err.message : String(err);
          this.lastErrors.set(serverId, msg);
          throw err instanceof Error ? err : new Error(msg);
        }
      }
      let session = await this.ensureSession(serverId);
      if (signal?.aborted) {
        throw createAbortError(signal.reason);
      }
      try {
        const result = await withTimeout(
          session.client.callTool({ name: toolName, arguments: args }, undefined, requestOptions),
          effectiveTimeout,
          `callTool(${serverId}/${toolName})`,
          signal,
        );
        return result as {
          content: Array<Record<string, unknown>>;
          structuredContent?: unknown;
          isError?: boolean;
        };
      } catch (err) {
        if ((err instanceof Error && err.name === "AbortError") || signal?.aborted) {
          throw err instanceof Error && err.name === "AbortError"
            ? err
            : createAbortError(signal?.reason ?? err);
        }
        const msg = err instanceof Error ? err.message : String(err);
        // Controlled single reconnect on unexpected transport EOF strictly for read-only/idempotent tools
        if (canRetryOnEof && !/timed out/i.test(msg) && /closed|eof|pipe|connection/i.test(msg)) {
          await this.disconnect(serverId);
          if (signal?.aborted) {
            throw createAbortError(signal.reason);
          }
          session = await this.ensureSession(serverId);
          if (signal?.aborted) {
            throw createAbortError(signal.reason);
          }
          const retryResult = await withTimeout(
            session.client.callTool({ name: toolName, arguments: args }, undefined, requestOptions),
            effectiveTimeout,
            `callTool-retry(${serverId}/${toolName})`,
            signal,
          );
          return retryResult as {
            content: Array<Record<string, unknown>>;
            structuredContent?: unknown;
            isError?: boolean;
          };
        }
        const cleanMsg = redactText(msg, session.secrets);
        this.lastErrors.set(serverId, cleanMsg);
        throw new Error(cleanMsg);
      }
    } finally {
      release();
    }
  }

  async disconnect(serverId: string): Promise<void> {
    const inFlight = this.disconnecting.get(serverId);
    if (inFlight) return inFlight;

    const disconnectPromise = (async () => {
      const session = this.sessions.get(serverId);
      if (!session) return;
      if (session.idleTimer) clearTimeout(session.idleTimer);
      this.sessions.delete(serverId);
      try {
        await session.client.close();
      } catch {
        try {
          await session.transport.close();
        } catch {
          // ignore
        }
      }
    })().finally(() => {
      this.disconnecting.delete(serverId);
    });

    this.disconnecting.set(serverId, disconnectPromise);
    return disconnectPromise;
  }

  async closeAll(): Promise<void> {
    const ids = Array.from(this.sessions.keys());
    await Promise.all(ids.map((id) => this.disconnect(id)));
  }
}
