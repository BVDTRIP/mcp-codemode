import crypto from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import type { GatewayRuntime } from "./cli-runtime.ts";
import { createCodeModeMcpServer } from "./codemode-mcp-server.ts";
import { renderInspectorHtml } from "./inspector-ui.ts";
import { SqliteEventStore } from "./sqlite-event-store.ts";
import { orchestrateTurn, type OrchestrateTurnInput } from "../discovery/orchestrate-turn.ts";
import { CACHE_TTL_WARN_MS, buildCacheTtlWarning } from "../execution/execution-router.ts";
import { redactSecrets } from "../security/redactor.ts";

export interface HttpServerOptions {
  authToken?: string;
  operatorToken?: string;
  statefulSessions?: boolean;
  eventStore?: SqliteEventStore;
  sessionIdleTtlMs?: number;
}

function timingSafeTokenEqual(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false;
  const hashA = crypto.createHash("sha256").update(a, "utf-8").digest();
  const hashB = crypto.createHash("sha256").update(b, "utf-8").digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

export async function startHttpCodeModeServer(
  runtime: GatewayRuntime,
  port = 0,
  host = "127.0.0.1",
  opts: HttpServerOptions = {},
): Promise<{ url: string; port: number; close: () => Promise<void> }> {
  const { authToken } = opts;
  const statefulSessions = opts.statefulSessions === true;
  const ownsEventStore = statefulSessions && !opts.eventStore;
  const effectiveEventStore = statefulSessions
    ? (opts.eventStore ?? new SqliteEventStore(":memory:"))
    : undefined;
  const sessionIdleTtlMs = opts.sessionIdleTtlMs ?? 30 * 60 * 1000;
  const sessions = new Map<
    string,
    { server: Server; transport: StreamableHTTPServerTransport; lastActivityAt: number }
  >();

  let idleCleanupTimer: ReturnType<typeof setInterval> | undefined;
  if (statefulSessions && sessionIdleTtlMs > 0) {
    const sweepIntervalMs = Math.min(Math.max(Math.floor(sessionIdleTtlMs / 2), 50), 60_000);
    idleCleanupTimer = setInterval(() => {
      const now = Date.now();
      for (const [sid, entry] of sessions.entries()) {
        if (now - entry.lastActivityAt > sessionIdleTtlMs) {
          sessions.delete(sid);
          void entry.transport.close();
          void entry.server.close();
        }
      }
    }, sweepIntervalMs);
    idleCleanupTimer.unref?.();
  }

  const rawOperatorToken =
    opts.operatorToken !== undefined ? opts.operatorToken : process.env.CODEMODE_OPERATOR_TOKEN;
  const effectiveOperatorToken = (rawOperatorToken ?? "").trim();

  const bearerOf = (req: http.IncomingMessage): string | undefined => {
    const header = req.headers.authorization;
    if (!header || !header.startsWith("Bearer ")) return undefined;
    return header.slice("Bearer ".length);
  };

  const isAgentAuthorized = (req: http.IncomingMessage): boolean => {
    if (!authToken) return true;
    return timingSafeTokenEqual(bearerOf(req), authToken);
  };

  const isOperatorAuthorized = (req: http.IncomingMessage): boolean => {
    if (!effectiveOperatorToken) return false;
    return timingSafeTokenEqual(bearerOf(req), effectiveOperatorToken);
  };

  const readJsonBody = (req: http.IncomingMessage): Promise<Record<string, unknown>> => {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        if (chunks.length === 0) return resolve({});
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString("utf-8")));
        } catch (err) {
          reject(err);
        }
      });
      req.on("error", reject);
    });
  };

  const httpServer = http.createServer(async (req, res) => {
    const urlPath = req.url?.split("?")[0];

    if (urlPath === "/health" && req.method === "GET") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        ok: true,
        exposedTools: 4,
        profile: runtime.getActiveProfile(),
        totalCapabilities: runtime.registry.listCapabilities({ includeCold: true }).length,
      }));
      return;
    }

    if (urlPath === "/ui" && req.method === "GET") {
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "x-content-type-options": "nosniff",
        "cache-control": "no-store",
      });
      res.end(renderInspectorHtml({ apiBaseUrl: "" }));
      return;
    }

    if (urlPath === "/api/inspector-state" && req.method === "GET") {
      if (!isAgentAuthorized(req)) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }
      const enabledServers = runtime.getEnabledServers();
      const servers = runtime.registry.listServers().map((s) => ({
        serverId: s.serverId,
        displayName: s.displayName,
        transport: s.transport,
        state: s.state,
        toolCount: s.toolCount,
        disabled: s.disabled,
        enabled: enabledServers.has(s.serverId),
        ...(s.lastError ? { lastError: s.lastError } : {}),
      }));
      const statusSnap = runtime.router.getExecutionStatus(undefined, 20, false);
      const recentExecutions = statusSnap.recent;
      const latestDurationMs = recentExecutions[0]?.durationMs ?? 0;
      const warning = buildCacheTtlWarning(latestDurationMs);
      const payload = redactSecrets({
        profile: runtime.getActiveProfile(),
        totalCapabilities: runtime.registry.listCapabilities({ includeCold: true }).length,
        servers,
        recentExecutions,
        cacheTtlIndicator: {
          warnThresholdMs: CACHE_TTL_WARN_MS,
          latestDurationMs,
          status: warning ? "warning" : "ok",
          ...(warning ? { warning } : {}),
        },
      });
      res.writeHead(200, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
      });
      res.end(JSON.stringify(payload));
      return;
    }

    if (urlPath === "/mcp") {
      if (!isAgentAuthorized(req)) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }

      const handleStateless = async (parsedBody?: unknown): Promise<void> => {
        const mcpServer = createCodeModeMcpServer({
          discovery: runtime.discovery,
          router: runtime.router,
          getWorkerdHost: runtime.getWorkerdHost,
        });
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: undefined,
        });
        res.on("close", () => {
          void transport.close();
          void mcpServer.close();
        });
        await mcpServer.connect(transport);
        await transport.handleRequest(req, res, parsedBody);
      };

      if (!statefulSessions) {
        await handleStateless();
        return;
      }

      const rawSessionId = req.headers["mcp-session-id"];
      const sessionId = Array.isArray(rawSessionId) ? rawSessionId[0] : rawSessionId;

      if (sessionId) {
        const existing = sessions.get(sessionId);
        if (!existing) {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              error: { code: -32001, message: "Session not found" },
              id: null,
            }),
          );
          return;
        }
        existing.lastActivityAt = Date.now();
        await existing.transport.handleRequest(req, res);
        return;
      }

      if (req.method !== "POST") {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Mcp-Session-Id header required" }));
        return;
      }

      let body: unknown;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
        return;
      }

      const isInit = Array.isArray(body)
        ? body.some((item) => isInitializeRequest(item))
        : isInitializeRequest(body);

      if (!isInit) {
        await handleStateless(body);
        return;
      }

      const mcpServer = createCodeModeMcpServer({
        discovery: runtime.discovery,
        router: runtime.router,
        getWorkerdHost: runtime.getWorkerdHost,
      });
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => crypto.randomUUID(),
        eventStore: effectiveEventStore,
        onsessioninitialized: (sid) => {
          sessions.set(sid, { server: mcpServer, transport, lastActivityAt: Date.now() });
        },
        onsessionclosed: (sid) => {
          const entry = sessions.get(sid);
          sessions.delete(sid);
          if (entry) {
            void entry.server.close();
          }
        },
      });
      transport.onclose = () => {
        if (transport.sessionId) {
          sessions.delete(transport.sessionId);
        }
        void mcpServer.close();
      };
      try {
        await mcpServer.connect(transport);
        await transport.handleRequest(req, res, body);
      } catch (err) {
        if (!transport.sessionId) {
          void transport.close();
          void mcpServer.close();
        }
        throw err;
      }
      return;
    }

    if (urlPath === "/orchestrate" && req.method === "POST") {
      if (!isAgentAuthorized(req)) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }
      try {
        const body = await readJsonBody(req);
        const input: OrchestrateTurnInput = {
          task: String(body.task ?? ""),
          surface: body.surface === "code" ? "code" : "agent",
          workspaceHints: body.workspaceHints as OrchestrateTurnInput["workspaceHints"],
          recentErrors: Array.isArray(body.recentErrors) ? (body.recentErrors as string[]) : undefined,
          maxSkills: typeof body.maxSkills === "number" ? body.maxSkills : undefined,
          maxTools: typeof body.maxTools === "number" ? body.maxTools : undefined,
          rizzoTimeoutMs: typeof body.rizzoTimeoutMs === "number" ? body.rizzoTimeoutMs : undefined,
        };
        const result = await orchestrateTurn(input, { runtime });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(result));
      } catch (err) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
      }
      return;
    }

    if (urlPath === "/approve" && req.method === "POST") {
      if (!effectiveOperatorToken) {
        res.writeHead(403, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "OPERATOR_TOKEN_NOT_CONFIGURED" }));
        return;
      }
      const origin = req.headers.origin;
      if (origin !== undefined) {
        const actualPort = (httpServer.address() as AddressInfo | null)?.port ?? port;
        const allowedOrigins = new Set([
          `http://127.0.0.1:${actualPort}`,
          `http://localhost:${actualPort}`,
        ]);
        if (!allowedOrigins.has(origin)) {
          res.writeHead(403, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "FORBIDDEN_ORIGIN" }));
          return;
        }
      }
      if (!isOperatorAuthorized(req)) {
        const presented = bearerOf(req);
        const isAgentTok =
          Boolean(authToken) &&
          timingSafeTokenEqual(presented, authToken) &&
          !timingSafeTokenEqual(authToken, effectiveOperatorToken);
        const code = isAgentTok ? 403 : 401;
        res.writeHead(code, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: code === 403 ? "forbidden" : "unauthorized" }));
        return;
      }
      try {
        const body = await readJsonBody(req);
        const executionId = String(body.executionId ?? "");
        if (!executionId) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "executionId required" }));
          return;
        }
        const approved = runtime.policyEngine.approveExecution(executionId);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(approved));
      } catch (err) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
      }
      return;
    }

    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "Not found" }));
  });

  await new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(port, host, () => resolve());
  });

  const addr = httpServer.address() as AddressInfo;
  return {
    url: `http://${host}:${addr.port}/mcp`,
    port: addr.port,
    close: async () => {
      if (idleCleanupTimer) {
        clearInterval(idleCleanupTimer);
        idleCleanupTimer = undefined;
      }
      const activeEntries = Array.from(sessions.values());
      sessions.clear();
      await Promise.allSettled(
        activeEntries.flatMap((entry) => [entry.transport.close(), entry.server.close()]),
      );
      if (ownsEventStore && effectiveEventStore) {
        effectiveEventStore.close();
      }
      await new Promise<void>((resolve) => {
        httpServer.close(() => resolve());
        httpServer.closeAllConnections?.();
      });
    },
  };
}