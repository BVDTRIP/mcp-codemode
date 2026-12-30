import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { GatewayRuntime, GatewayRuntimeOptions } from "../mcp-gateway/cli-runtime.ts";
import { createCodeModeMcpServer } from "../mcp-gateway/codemode-mcp-server.ts";
import { orchestrateTurn, type OrchestrateTurnInput } from "../discovery/orchestrate-turn.ts";
import { CoordinatorError, isP8Enabled } from "../orchestration/agent-coordinator.ts";
import type { AgentContext, WorkflowStepInput } from "../types.ts";

export const DEFAULT_DAEMON_PORT = 4319;
export const DEFAULT_IDLE_TTL_MS = 30 * 60 * 1000;

export interface DaemonState {
  pid: number;
  port: number;
  token: string;
  profile: string;
  dbPath: string;
  startedAt: string;
}

export interface LocalDaemonOptions {
  port?: number;
  stateDir?: string;
  statePath?: string;
  token?: string;
  idleTtlMs?: number;
  dbPath?: string;
  runtime?: GatewayRuntime;
  runtimeOptions?: GatewayRuntimeOptions;
  closeRuntimeOnShutdown?: boolean;
  autoImportLu?: boolean;
  storeBackupPath?: string;
}

export interface LocalDaemonHandle {
  host: "127.0.0.1";
  port: number;
  url: string;
  token: string;
  statePath: string;
  state: DaemonState;
  runtime: GatewayRuntime;
  closed: Promise<void>;
  close: () => Promise<void>;
}

export function getDefaultDaemonStatePath(stateDir?: string): string {
  if (!stateDir && process.env.CODEMODE_DAEMON_STATE?.trim()) {
    return path.resolve(process.env.CODEMODE_DAEMON_STATE.trim());
  }
  const dir = stateDir ? path.resolve(stateDir) : path.join(os.homedir(), ".codemode");
  return path.join(dir, "daemon.json");
}

export function readDaemonState(statePath?: string): DaemonState | null {
  const target = statePath ? path.resolve(statePath) : getDefaultDaemonStatePath();
  if (!fs.existsSync(target)) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(target, "utf-8")) as Partial<DaemonState>;
    if (
      typeof raw.pid !== "number" ||
      typeof raw.port !== "number" ||
      typeof raw.token !== "string" ||
      !raw.token
    ) {
      return null;
    }
    return {
      pid: raw.pid,
      port: raw.port,
      token: raw.token,
      profile: typeof raw.profile === "string" ? raw.profile : "unknown",
      dbPath: typeof raw.dbPath === "string" ? raw.dbPath : "",
      startedAt: typeof raw.startedAt === "string" ? raw.startedAt : "",
    };
  } catch {
    return null;
  }
}

export async function isDaemonAlive(state: DaemonState | null, timeoutMs = 1500): Promise<boolean> {
  if (!state || !Number.isFinite(state.port) || state.port <= 0) return false;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const res = await fetch(`http://127.0.0.1:${state.port}/health`, {
      method: "GET",
      signal: controller.signal,
    });
    if (!res.ok) return false;
    const body = (await res.json()) as { ok?: boolean };
    return body?.ok === true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

function timingSafeTokenEqual(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false;
  const hashA = crypto.createHash("sha256").update(a, "utf-8").digest();
  const hashB = crypto.createHash("sha256").update(b, "utf-8").digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

function bearerOf(req: http.IncomingMessage): string | undefined {
  const header = req.headers.authorization;
  if (!header || !header.startsWith("Bearer ")) return undefined;
  return header.slice("Bearer ".length);
}

function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      if (chunks.length === 0) return resolve({});
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf-8")) as unknown;
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
          return reject(new Error("Request body must be a JSON object"));
        }
        resolve(parsed as Record<string, unknown>);
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

function headerString(req: http.IncomingMessage, name: string): string | undefined {
  const val = req.headers[name];
  if (typeof val === "string" && val.trim().length > 0) return val.trim();
  if (Array.isArray(val) && typeof val[0] === "string" && val[0].trim().length > 0) return val[0].trim();
  return undefined;
}

function extractAgentContext(
  req: http.IncomingMessage,
  body: Record<string, unknown>,
): AgentContext | undefined {
  if (!isP8Enabled()) return undefined;
  const fromBody =
    typeof body.agentContext === "object" && body.agentContext !== null && !Array.isArray(body.agentContext)
      ? (body.agentContext as Partial<AgentContext>)
      : undefined;
  const agentId = headerString(req, "x-codemode-agent-id") ?? fromBody?.agentId?.trim();
  const sessionId = headerString(req, "x-codemode-session-id") ?? fromBody?.sessionId?.trim();
  if (!agentId || !sessionId) return undefined;
  const projectId = headerString(req, "x-codemode-project-id") ?? fromBody?.projectId?.trim();
  const priorityRaw = headerString(req, "x-codemode-priority");
  const priority =
    priorityRaw !== undefined && Number.isFinite(Number(priorityRaw))
      ? Number(priorityRaw)
      : typeof fromBody?.priority === "number" && Number.isFinite(fromBody.priority)
        ? fromBody.priority
        : undefined;
  return {
    agentId,
    sessionId,
    ...(projectId ? { projectId } : {}),
    ...(priority !== undefined ? { priority } : {}),
  };
}

function countWarmServers(runtime: GatewayRuntime): number {
  let count = 0;
  for (const id of runtime.connectionManager.listRegisteredIds()) {
    if (runtime.connectionManager.isConnected(id)) count += 1;
  }
  return count;
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(payload));
}

function removeOwnStateFile(statePath: string, expectedPid: number, expectedPort: number): void {
  try {
    const existing = readDaemonState(statePath);
    if (!existing || (existing.pid === expectedPid && existing.port === expectedPort)) {
      fs.rmSync(statePath, { force: true });
    }
  } catch {
    // Ignore cleanup errors during shutdown
  }
}

export async function startLocalDaemon(opts: LocalDaemonOptions = {}): Promise<LocalDaemonHandle> {
  const host = "127.0.0.1" as const;
  const envPortRaw = process.env.CODEMODE_DAEMON_PORT;
  const envPort = envPortRaw !== undefined ? Number(envPortRaw) : undefined;
  const requestedPort =
    opts.port !== undefined
      ? opts.port
      : envPort !== undefined && Number.isFinite(envPort)
        ? envPort
        : DEFAULT_DAEMON_PORT;

  const statePath = opts.statePath
    ? path.resolve(opts.statePath)
    : getDefaultDaemonStatePath(opts.stateDir);
  const idleTtlMs = opts.idleTtlMs !== undefined ? opts.idleTtlMs : DEFAULT_IDLE_TTL_MS;

  let runtime: GatewayRuntime;
  let ownsRuntime = false;
  if (opts.runtime) {
    runtime = opts.runtime;
    ownsRuntime = opts.closeRuntimeOnShutdown ?? false;
  } else {
    const { createGatewayRuntime } = await import("../mcp-gateway/cli-runtime.ts");
    runtime = await createGatewayRuntime(opts.runtimeOptions ?? {});
    ownsRuntime = opts.closeRuntimeOnShutdown ?? true;
    if (opts.autoImportLu) {
      const { importLuEcosystem } = await import("../registry/lu-importer.ts");
      const res = importLuEcosystem({
        registry: runtime.registry,
        storeBackupPath: opts.storeBackupPath,
        enabledServers: runtime.getEnabledServers(),
      });
      for (const cfg of res.serverConfigs) {
        runtime.connectionManager.registerServer(cfg);
      }
    }
  }

  const token = (opts.token?.trim() || crypto.randomBytes(32).toString("hex"));
  const startedAtMs = Date.now();
  const startedAt = new Date(startedAtMs).toISOString();
  const resolvedDbPath = opts.dbPath ?? opts.runtimeOptions?.dbPath ?? "";

  let idleTimer: NodeJS.Timeout | null = null;
  let closePromise: Promise<void> | null = null;
  let resolveClosed!: () => void;
  const closed = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });

  const clearIdleTimer = () => {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  };

  let boundPort = requestedPort;

  const close = async (): Promise<void> => {
    if (closePromise) return closePromise;
    closePromise = (async () => {
      clearIdleTimer();
      removeOwnStateFile(statePath, process.pid, boundPort);
      await new Promise<void>((resolve) => {
        httpServer.close(() => resolve());
        httpServer.closeIdleConnections?.();
      });
      if (ownsRuntime) {
        await runtime.close();
      }
      resolveClosed();
    })();
    return closePromise;
  };

  const bumpIdleTimer = () => {
    if (idleTtlMs <= 0 || closePromise) return;
    clearIdleTimer();
    idleTimer = setTimeout(() => {
      void close();
    }, idleTtlMs);
    idleTimer.unref?.();
  };

  const isAuthorized = (req: http.IncomingMessage): boolean => {
    return timingSafeTokenEqual(bearerOf(req), token);
  };

  const httpServer = http.createServer(async (req, res) => {
    const urlPath = req.url?.split("?")[0] ?? "/";

    if (urlPath === "/health" && req.method === "GET") {
      sendJson(res, 200, {
        ok: true,
        pid: process.pid,
        profile: runtime.getActiveProfile(),
        uptimeMs: Date.now() - startedAtMs,
        warmServers: countWarmServers(runtime),
        exposedTools: 4,
        totalCapabilities: runtime.registry.listCapabilities({ includeCold: true }).length,
      });
      return;
    }

    if (!isAuthorized(req)) {
      sendJson(res, 401, { error: "unauthorized" });
      return;
    }

    bumpIdleTimer();

    if (urlPath === "/api/shutdown" && req.method === "POST") {
      clearIdleTimer();
      removeOwnStateFile(statePath, process.pid, boundPort);
      res.writeHead(200, {
        "content-type": "application/json; charset=utf-8",
        connection: "close",
      });
      res.end(JSON.stringify({ ok: true, shuttingDown: true }));
      const triggerClose = () => {
        void close();
      };
      res.once("finish", triggerClose);
      const fallback = setTimeout(triggerClose, 50);
      fallback.unref?.();
      return;
    }

    if (urlPath === "/mcp") {
      let mcpServer: ReturnType<typeof createCodeModeMcpServer> | undefined;
      let transport: StreamableHTTPServerTransport | undefined;
      try {
        mcpServer = createCodeModeMcpServer({
          discovery: runtime.discovery,
          router: runtime.router,
          getWorkerdHost: runtime.getWorkerdHost,
        });
        transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: undefined,
        });
        const activeTransport = transport;
        const activeServer = mcpServer;
        res.on("close", () => {
          void activeTransport.close();
          void activeServer.close();
        });
        await mcpServer.connect(transport);
        await transport.handleRequest(req, res);
      } catch (err) {
        void transport?.close();
        void mcpServer?.close();
        if (!res.headersSent) {
          sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
        } else {
          res.end();
        }
      }
      return;
    }

    if (req.method !== "POST") {
      sendJson(res, 404, { error: "Not found" });
      return;
    }

    let body: Record<string, unknown>;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
      return;
    }

    try {
      if (urlPath === "/api/search") {
        const result = await runtime.discovery.search({
          query: typeof body.query === "string" ? body.query : undefined,
          category: typeof body.category === "string" ? body.category : undefined,
          serverId: typeof body.serverId === "string" ? body.serverId : undefined,
          includeCold: typeof body.includeCold === "boolean" ? body.includeCold : true,
          onlyEnabledProfile: typeof body.onlyEnabledProfile === "boolean" ? body.onlyEnabledProfile : false,
          limit: typeof body.limit === "number" && Number.isFinite(body.limit) && body.limit > 0 ? body.limit : 8,
        });
        sendJson(res, 200, result);
        return;
      }

      if (urlPath === "/api/details") {
        const capabilityIds = Array.isArray(body.capabilityIds)
          ? body.capabilityIds.map((id) => String(id))
          : [];
        if (capabilityIds.length === 0) {
          sendJson(res, 400, { error: "capabilityIds array is required" });
          return;
        }
        const details = await runtime.discovery.getDetails({
          capabilityIds,
          includeRawSchema: typeof body.includeRawSchema === "boolean" ? body.includeRawSchema : true,
          includeTypescript: typeof body.includeTypescript === "boolean" ? body.includeTypescript : true,
        });
        sendJson(res, 200, { count: details.length, capabilities: details });
        return;
      }

      if (urlPath === "/api/exec") {
        const capabilityId = typeof body.capabilityId === "string" ? body.capabilityId : "";
        if (!capabilityId) {
          sendJson(res, 400, { error: "capabilityId is required" });
          return;
        }
        const args =
          typeof body.arguments === "object" && body.arguments !== null && !Array.isArray(body.arguments)
            ? (body.arguments as Record<string, unknown>)
            : {};
        const result = await runtime.router.executeSingle({
          capabilityId,
          arguments: args,
          timeoutMs: typeof body.timeoutMs === "number" ? body.timeoutMs : undefined,
          maxResultBytes: typeof body.maxResultBytes === "number" ? body.maxResultBytes : undefined,
          allowedServers: Array.isArray(body.allowedServers) ? body.allowedServers.map(String) : undefined,
          executionId: typeof body.executionId === "string" ? body.executionId : undefined,
          approvalToken: typeof body.approvalToken === "string" ? body.approvalToken : undefined,
          agentContext: extractAgentContext(req, body),
        });
        sendJson(res, 200, result);
        return;
      }

      if (urlPath === "/api/workflow") {
        if (!Array.isArray(body.steps) || body.steps.length === 0) {
          sendJson(res, 400, { error: "steps array is required" });
          return;
        }
        const result = await runtime.router.executeWorkflow({
          steps: body.steps as WorkflowStepInput[],
          timeoutMs: typeof body.timeoutMs === "number" ? body.timeoutMs : undefined,
          maxResultBytes: typeof body.maxResultBytes === "number" ? body.maxResultBytes : undefined,
          allowedServers: Array.isArray(body.allowedServers) ? body.allowedServers.map(String) : undefined,
          executionId: typeof body.executionId === "string" ? body.executionId : undefined,
          approvalToken: typeof body.approvalToken === "string" ? body.approvalToken : undefined,
          agentContext: extractAgentContext(req, body),
        });
        sendJson(res, 200, result);
        return;
      }

      if (urlPath === "/api/code") {
        const code = typeof body.code === "string" ? body.code.trim() : "";
        if (!code) {
          sendJson(res, 400, { error: "code is required" });
          return;
        }
        const hostRunner = await runtime.getWorkerdHost();
        const result = await hostRunner.executeCode({
          code,
          timeoutMs: typeof body.timeoutMs === "number" ? body.timeoutMs : undefined,
          maxResultBytes: typeof body.maxResultBytes === "number" ? body.maxResultBytes : undefined,
          allowedServers: Array.isArray(body.allowedServers) ? body.allowedServers.map(String) : undefined,
          executionId: typeof body.executionId === "string" ? body.executionId : undefined,
          approvalExecutionId: typeof body.approvalExecutionId === "string" ? body.approvalExecutionId : undefined,
          approvalToken: typeof body.approvalToken === "string" ? body.approvalToken : undefined,
          agentContext: extractAgentContext(req, body),
        });
        sendJson(res, 200, result);
        return;
      }

      if (urlPath === "/api/plan") {
        const mode: "single" | "workflow" | "code" =
          body.mode === "single" || body.mode === "workflow" || body.mode === "code"
            ? body.mode
            : Array.isArray(body.steps) && body.steps.length > 0
              ? "workflow"
              : typeof body.code === "string" && body.code.trim().length > 0
                ? "code"
                : "single";
        const plan = runtime.router.planExecution({
          mode,
          capabilityId: typeof body.capabilityId === "string" ? body.capabilityId : undefined,
          arguments:
            typeof body.arguments === "object" && body.arguments !== null && !Array.isArray(body.arguments)
              ? (body.arguments as Record<string, unknown>)
              : undefined,
          steps: Array.isArray(body.steps) ? (body.steps as WorkflowStepInput[]) : undefined,
          code: typeof body.code === "string" ? body.code : undefined,
          allowedServers: Array.isArray(body.allowedServers) ? body.allowedServers.map(String) : undefined,
        });
        sendJson(res, 200, plan);
        return;
      }

      if (urlPath === "/api/explain") {
        const executionId = typeof body.executionId === "string" ? body.executionId : "";
        if (!executionId) {
          sendJson(res, 400, { error: "executionId is required" });
          return;
        }
        try {
          const explanation = runtime.router.explainExecution(executionId, extractAgentContext(req, body));
          if (!explanation) {
            sendJson(res, 404, { error: `Execution '${executionId}' not found` });
            return;
          }
          sendJson(res, 200, explanation);
        } catch (err) {
          if (err instanceof CoordinatorError && err.code === "SESSION_OWNERSHIP_DENIED") {
            sendJson(res, 403, { error: err.message, code: err.code });
            return;
          }
          throw err;
        }
        return;
      }

      if (urlPath === "/api/status") {
        const executionId = typeof body.executionId === "string" ? body.executionId : undefined;
        const includeRecent = typeof body.includeRecent === "number" ? body.includeRecent : 10;
        const includeRawResult = typeof body.includeRawResult === "boolean" ? body.includeRawResult : false;
        const execStatus = runtime.router.getExecutionStatus(executionId, includeRecent, includeRawResult);

        if (body.gatewaySummary === true && !executionId) {
          const servers = runtime.registry.listServers();
          const caps = runtime.registry.listCapabilities({ includeCold: true });
          sendJson(res, 200, {
            activeProfile: runtime.getActiveProfile(),
            enabledServers: Array.from(runtime.getEnabledServers()),
            totalRegisteredServers: servers.length,
            totalIndexedCapabilities: caps.length,
            codexImport: runtime.codexImportSummary ?? null,
            exposedGatewayTools: 4,
            daemon: {
              pid: process.pid,
              port: boundPort,
              warmServers: countWarmServers(runtime),
              uptimeMs: Date.now() - startedAtMs,
            },
          });
          return;
        }

        sendJson(res, 200, execStatus);
        return;
      }

      if (urlPath === "/orchestrate") {
        const input: OrchestrateTurnInput = {
          task: String(body.task ?? ""),
          surface: body.surface === "code" ? "code" : "agent",
          requestId: typeof body.requestId === "string" ? body.requestId : undefined,
          agentContext: extractAgentContext(req, body),
          workspaceHints: body.workspaceHints as OrchestrateTurnInput["workspaceHints"],
          recentErrors: Array.isArray(body.recentErrors) ? (body.recentErrors as string[]) : undefined,
          maxSkills: typeof body.maxSkills === "number" ? body.maxSkills : undefined,
          maxTools: typeof body.maxTools === "number" ? body.maxTools : undefined,
          rizzoTimeoutMs: typeof body.rizzoTimeoutMs === "number" ? body.rizzoTimeoutMs : undefined,
        };
        const result = await orchestrateTurn(input, { runtime });
        sendJson(res, 200, result);
        return;
      }

      if (urlPath === "/api/workspace" && runtime.traceStore) {
        const limit = typeof body.limit === "number" ? body.limit : 15;
        sendJson(res, 200, { ok: true, workspace: runtime.traceStore.getWorkspaceOverview(limit) });
        return;
      }

      if (urlPath === "/api/trace" && runtime.traceStore) {
        const targetId = typeof body.targetId === "string" ? body.targetId : typeof body.executionId === "string" ? body.executionId : "";
        if (targetId) {
          const trace = runtime.traceStore.reconstructTrace(targetId);
          if (!trace) {
            sendJson(res, 404, { error: `Trace '${targetId}' not found` });
            return;
          }
          sendJson(res, 200, { ok: true, trace });
          return;
        }
        const limit = typeof body.limit === "number" ? body.limit : 15;
        const traces = runtime.traceStore.listTraces({
          limit,
          agentId: typeof body.agentId === "string" ? body.agentId : undefined,
          sessionId: typeof body.sessionId === "string" ? body.sessionId : undefined,
          status: typeof body.status === "string" ? body.status : undefined,
        });
        sendJson(res, 200, { ok: true, count: traces.length, traces });
        return;
      }

      if (urlPath === "/api/diagnostics" && runtime.traceStore) {
        const limit = typeof body.limit === "number" ? body.limit : 20;
        const duplicateWindowMs = typeof body.duplicateWindowMs === "number" ? body.duplicateWindowMs : 120_000;
        sendJson(res, 200, { ok: true, diagnostics: runtime.traceStore.getDiagnosticsReport({ limit, duplicateWindowMs }) });
        return;
      }

      if (urlPath === "/api/context" && runtime.traceStore) {
        const limit = typeof body.limit === "number" ? body.limit : 20;
        sendJson(res, 200, {
          ok: true,
          context: runtime.traceStore.getContextSnapshot(),
          agents: runtime.traceStore.getAgentsActivity(limit),
        });
        return;
      }

      if (urlPath === "/api/audit" && runtime.traceStore) {
        const limit = typeof body.limit === "number" ? body.limit : 50;
        sendJson(res, 200, {
          ok: true,
          timeline: runtime.traceStore.getAuditTimeline(limit),
          routingDecisions: runtime.traceStore.getRoutingDecisions(Math.min(limit, 20)),
        });
        return;
      }

      sendJson(res, 404, { error: "Not found" });
    } catch (err) {
      sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  });

  await new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(requestedPort, host, () => resolve());
  });

  const addr = httpServer.address() as AddressInfo;
  boundPort = addr.port;

  const state: DaemonState = {
    pid: process.pid,
    port: boundPort,
    token,
    profile: runtime.getActiveProfile(),
    dbPath: resolvedDbPath,
    startedAt,
  };

  fs.mkdirSync(path.dirname(statePath), { recursive: true, mode: 0o700 });
  fs.writeFileSync(statePath, JSON.stringify(state, null, 2) + "\n", {
    encoding: "utf-8",
    mode: 0o600,
  });

  bumpIdleTimer();

  return {
    host,
    port: boundPort,
    url: `http://${host}:${boundPort}`,
    token,
    statePath,
    state,
    runtime,
    closed,
    close,
  };
}
