import crypto from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { boundExecutionPayload, computeContextReductionPct, redactExecuteResponse, type ExecutionRouter, type GovernorInvocationContext } from "../execution/execution-router.ts";
import type { McpContentBlock } from "../mcp-gateway/multimodal-extractor.ts";
import type { McpRegistry } from "../registry/sqlite-registry.ts";
import { redactSecrets, redactText } from "../security/redactor.ts";
import type { CapabilityDiscoveryEngine } from "../discovery/discovery-engine.ts";
import type { ExecuteResponse } from "../types.ts";

export interface ProviderNamespaceManifest {
  namespace: string;
  methods: Array<{
    codeMethod: string;
    canonicalId: string;
  }>;
}

export interface LoopbackBridgeHandle {
  url: string;
  bearerToken: string;
  getNamespaceManifests: (filter?: { enabledServers?: ReadonlySet<string> }) => ProviderNamespaceManifest[];
  setRunAllowedServers?: (executionId: string, allowedServers?: string[]) => void;
  setRunGovernorContext?: (executionId: string, context: GovernorInvocationContext) => void;
  recordCodeModeRun: (params: {
    executionId: string;
    codeSummary: string;
    status: "COMPLETED" | "FAILED";
    invocationsCount: number;
    durationMs: number;
    rawResultBytes: number;
    returnedBytes: number;
    truncated?: boolean;
    originalBytes?: number;
    spillPath?: string;
    serversTouched: string[];
    result?: unknown;
    contentBlocks?: McpContentBlock[];
    logs?: string[];
    error?: string;
    errorCode?: string;
  }) => ExecuteResponse;
  consumeRunMetrics: (executionId: string) => {
    invocationsCount: number;
    rawResultBytes: number;
    serversTouched: string[];
  };
  hasActiveRpc?: (executionId: string) => boolean;
  close: () => Promise<void>;
}

export async function startLoopbackBridge(deps: {
  router: ExecutionRouter;
  registry: McpRegistry;
  discovery?: CapabilityDiscoveryEngine;
  bearerToken?: string;
  port?: number;
  host?: string;
}): Promise<LoopbackBridgeHandle> {
  const bearerToken =
    typeof deps.bearerToken === "string" && deps.bearerToken.trim().length > 0
      ? deps.bearerToken.trim()
      : crypto.randomBytes(32).toString("hex");
  const expectedAuth = `Bearer ${bearerToken}`;

  const runMetrics = new Map<
    string,
    { invocationsCount: number; rawResultBytes: number; serversTouched: Set<string> }
  >();
  const activeRpcCounts = new Map<string, number>();
  const runAllowedServers = new Map<string, string[]>();
  const runGovernorContexts = new Map<string, GovernorInvocationContext>();

  const getNamespaceManifests = (filter?: {
    enabledServers?: ReadonlySet<string>;
  }): ProviderNamespaceManifest[] => deps.registry.getNamespaceManifests(filter);

  const server = http.createServer(async (req, res) => {
    const authHeader = req.headers.authorization ?? "";
    const aBuf = Buffer.from(authHeader);
    const eBuf = Buffer.from(expectedAuth);
    if (aBuf.length !== eBuf.length || !crypto.timingSafeEqual(aBuf, eBuf)) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "Unauthorized bridge call" }));
      return;
    }

    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method === "GET" && reqUrl.pathname === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, bridge: "loopback-rpc" }));
      return;
    }
    if (req.method === "GET" && reqUrl.pathname === "/manifests") {
      const allowedParam = reqUrl.searchParams.get("allowed_servers");
      const allowedSet = allowedParam
        ? new Set(allowedParam.split(",").map((s) => s.trim()).filter(Boolean))
        : undefined;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          namespaces: getNamespaceManifests(
            allowedSet && allowedSet.size > 0 ? { enabledServers: allowedSet } : undefined,
          ),
        }),
      );
      return;
    }

    if (req.method === "POST" && reqUrl.pathname === "/invoke") {
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(chunk as Buffer);
      }
      let body: any;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString("utf-8"));
      } catch {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "Invalid JSON body" }));
        return;
      }

      const parentExecId = String(body.executionId || "code_exec");
      let metrics = runMetrics.get(parentExecId);
      if (!metrics) {
        metrics = { invocationsCount: 0, rawResultBytes: 0, serversTouched: new Set() };
        runMetrics.set(parentExecId, metrics);
      }

      activeRpcCounts.set(parentExecId, (activeRpcCounts.get(parentExecId) ?? 0) + 1);
      const scopedServers =
        runAllowedServers.get(parentExecId) ??
        (Array.isArray(body.allowedServers) ? body.allowedServers.map(String) : undefined);
      let outcome: Awaited<ReturnType<ExecutionRouter["invokeValidatedTool"]>>;
      try {
        outcome = await deps.router.invokeValidatedTool({
          capabilityId: String(body.capabilityId ?? ""),
          arguments: (body.arguments ?? {}) as Record<string, unknown>,
          timeoutMs: typeof body.timeoutMs === "number" ? body.timeoutMs : undefined,
          executionId: typeof body.approvalExecutionId === "string" ? body.approvalExecutionId : parentExecId,
          approvalToken: typeof body.approvalToken === "string" ? body.approvalToken : undefined,
          allowedServers: scopedServers,
          mode: "code",
          parentExecutionId: parentExecId,
          governorContext: runGovernorContexts.get(parentExecId),
        });
      } finally {
        const nextCount = (activeRpcCounts.get(parentExecId) ?? 1) - 1;
        if (nextCount <= 0) activeRpcCounts.delete(parentExecId);
        else activeRpcCounts.set(parentExecId, nextCount);
      }

      if (!outcome.ok) {
        const cap = deps.registry.getCapability(String(body.capabilityId ?? ""));
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            ok: false,
            canonicalId: cap?.derived.canonicalId ?? String(body.capabilityId ?? ""),
            code: outcome.code,
            message: outcome.message,
            status: outcome.status,
            envelope: {
              ok: false,
              data: null,
              text: outcome.message,
              raw: {
                isError: true,
                content: [{ type: "text", text: outcome.message }],
              },
              error: {
                code: outcome.code,
                message: outcome.message,
                status: outcome.status,
                ...(outcome.details !== undefined ? { details: outcome.details } : {}),
              },
            },
          }),
        );
        return;
      }

      metrics.invocationsCount++;
      metrics.rawResultBytes += outcome.rawBytes;
      metrics.serversTouched.add(outcome.serverId);

      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          ok: outcome.unwrapped.ok,
          canonicalId: outcome.canonicalId,
          envelope: outcome.unwrapped,
        }),
      );
      return;
    }

    if (req.method === "POST" && reqUrl.pathname === "/rpc/batch") {
      const MAX_BATCH_CALLS = 32;
      const MAX_BATCH_CONCURRENCY = 8;
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(chunk as Buffer);
      }
      let body: any;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString("utf-8"));
      } catch {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "Invalid JSON body" }));
        return;
      }

      if (!body || typeof body !== "object" || Array.isArray(body)) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "Request body must be a JSON object" }));
        return;
      }
      if (body.executionId !== undefined && typeof body.executionId !== "string") {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "executionId must be a string" }));
        return;
      }
      if (!Array.isArray(body.calls) || body.calls.length < 1 || body.calls.length > MAX_BATCH_CALLS) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            ok: false,
            error: `calls must be a non-empty array of at most ${MAX_BATCH_CALLS} items`,
          }),
        );
        return;
      }

      interface BatchCallItem {
        canonicalId: string;
        args?: Record<string, unknown>;
        timeoutMs?: number;
      }

      const calls: BatchCallItem[] = [];
      for (let i = 0; i < body.calls.length; i++) {
        const item = body.calls[i];
        if (!item || typeof item !== "object" || Array.isArray(item)) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: `calls[${i}] must be an object` }));
          return;
        }
        if (typeof item.canonicalId !== "string" || item.canonicalId.trim().length === 0) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(
            JSON.stringify({ ok: false, error: `calls[${i}].canonicalId must be a non-empty string` }),
          );
          return;
        }
        if (
          item.args !== undefined &&
          (item.args === null || typeof item.args !== "object" || Array.isArray(item.args))
        ) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: `calls[${i}].args must be a JSON object` }));
          return;
        }
        if (
          item.timeoutMs !== undefined &&
          (typeof item.timeoutMs !== "number" || !Number.isFinite(item.timeoutMs) || item.timeoutMs <= 0)
        ) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(
            JSON.stringify({ ok: false, error: `calls[${i}].timeoutMs must be a positive number` }),
          );
          return;
        }
        calls.push({
          canonicalId: item.canonicalId,
          args: (item.args ?? {}) as Record<string, unknown>,
          timeoutMs: item.timeoutMs,
        });
      }

      const parentExecId = String(body.executionId || "code_batch");
      let metrics = runMetrics.get(parentExecId);
      if (!metrics) {
        metrics = { invocationsCount: 0, rawResultBytes: 0, serversTouched: new Set() };
        runMetrics.set(parentExecId, metrics);
      }

      const scopedServers =
        runAllowedServers.get(parentExecId) ??
        (Array.isArray(body.allowedServers) ? body.allowedServers.map(String) : undefined);

      type BatchItemResult = {
        index: number;
        ok: boolean;
        data?: unknown;
        text?: string;
        error?: string;
      };
      const results = new Array<BatchItemResult>(calls.length);
      let nextIdx = 0;

      const workerCount = Math.min(MAX_BATCH_CONCURRENCY, calls.length);
      const workers = Array.from({ length: workerCount }, async () => {
        while (true) {
          const index = nextIdx++;
          if (index >= calls.length) break;
          const call = calls[index];
          activeRpcCounts.set(parentExecId, (activeRpcCounts.get(parentExecId) ?? 0) + 1);
          try {
            const outcome = await deps.router.invokeValidatedTool({
              capabilityId: call.canonicalId,
              arguments: call.args ?? {},
              timeoutMs: call.timeoutMs,
              executionId:
                typeof body.approvalExecutionId === "string"
                  ? body.approvalExecutionId
                  : parentExecId,
              approvalToken:
                typeof body.approvalToken === "string" ? body.approvalToken : undefined,
              allowedServers: scopedServers,
              mode: "code",
              parentExecutionId: parentExecId,
              governorContext: runGovernorContexts.get(parentExecId),
            });

            if (!outcome.ok) {
              results[index] = {
                index,
                ok: false,
                error: redactText(outcome.message),
              };
            } else {
              metrics!.invocationsCount++;
              metrics!.rawResultBytes += outcome.rawBytes;
              metrics!.serversTouched.add(outcome.serverId);

              if (outcome.unwrapped.ok) {
                results[index] = {
                  index,
                  ok: true,
                  ...(outcome.unwrapped.data !== undefined
                    ? { data: redactSecrets(outcome.unwrapped.data) }
                    : {}),
                  ...(outcome.unwrapped.text !== undefined
                    ? { text: redactText(outcome.unwrapped.text) }
                    : {}),
                };
              } else {
                results[index] = {
                  index,
                  ok: false,
                  ...(outcome.unwrapped.data !== undefined
                    ? { data: redactSecrets(outcome.unwrapped.data) }
                    : {}),
                  ...(outcome.unwrapped.text !== undefined
                    ? { text: redactText(outcome.unwrapped.text) }
                    : {}),
                  error: redactText(outcome.unwrapped.text || "Tool execution failed"),
                };
              }
            }
          } catch {
            results[index] = {
              index,
              ok: false,
              error: "RPC invocation failed",
            };
          } finally {
            const nextCount = (activeRpcCounts.get(parentExecId) ?? 1) - 1;
            if (nextCount <= 0) activeRpcCounts.delete(parentExecId);
            else activeRpcCounts.set(parentExecId, nextCount);
          }
        }
      });

      await Promise.all(workers);

      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ results }));
      return;
    }

    if (req.method === "POST" && (reqUrl.pathname === "/discover" || reqUrl.pathname === "/describe")) {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      let body: any;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString("utf-8"));
      } catch {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "Invalid JSON body" }));
        return;
      }
      const send = (status: number, payload: unknown) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(payload));
      };
      if (!deps.discovery) {
        send(503, { ok: false, error: "Discovery unavailable" });
        return;
      }
      if (typeof body?.executionId !== "string" || body.executionId.length === 0) {
        send(400, { ok: false, error: "executionId required" });
        return;
      }
      const scoped = runAllowedServers.get(body.executionId);
      const allowed = scoped && scoped.length > 0 ? new Set(scoped) : undefined;
      try {
        if (reqUrl.pathname === "/discover") {
          const limit = Math.min(Math.max(Number(body.limit) || 8, 1), 10);
          const found = await deps.discovery.search({
            query: typeof body.query === "string" ? body.query.slice(0, 500) : undefined,
            category: typeof body.category === "string" ? body.category : undefined,
            serverId: typeof body.serverId === "string" ? body.serverId : undefined,
            includeCold: false,
            onlyEnabledProfile: true,
            limit: allowed ? 25 : limit,
          });
          const hits = found.results.filter((h) => !allowed || allowed.has(h.serverId)).slice(0, limit);
          const bounded = boundExecutionPayload(redactSecrets(hits), 32 * 1024);
          send(200, { ok: true, data: bounded.value });
          return;
        }
        const ids = (Array.isArray(body.canonicalIds) ? body.canonicalIds : [])
          .map(String)
          .slice(0, 10)
          .filter((id: string) => {
            const cap = deps.registry.getCapability(id);
            return !!cap && (!allowed || allowed.has(cap.derived.serverId));
          });
        const details = await deps.discovery.getDetails({
          capabilityIds: ids,
          includeRawSchema: body.includeRawSchema === true,
          includeTypescript: body.includeTypescript !== false,
        });
        const safe = details
          .filter((d) => d.enabledInActiveProfile)
          .map(({ sourceFile: _sf, ...rest }) => rest);
        const bounded = boundExecutionPayload(redactSecrets(safe), 64 * 1024);
        send(200, { ok: true, data: bounded.value });
      } catch {
        send(500, { ok: false, error: "Discovery request failed" });
      }
      return;
    }

    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: false, error: "Not found" }));
  });

  const bindHost = deps.host ?? "127.0.0.1";
  const bindPort = typeof deps.port === "number" && Number.isFinite(deps.port) ? deps.port : 0;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(bindPort, bindHost, () => resolve());
  });

  const addr = server.address() as AddressInfo;
  const url = `http://${bindHost}:${addr.port}`;

  return {
    url,
    bearerToken,
    getNamespaceManifests,
    setRunAllowedServers(executionId: string, allowedServers?: string[]) {
      if (allowedServers && allowedServers.length > 0) {
        runAllowedServers.set(executionId, allowedServers);
      } else {
        runAllowedServers.delete(executionId);
      }
    },
    setRunGovernorContext(executionId, context) {
      runGovernorContexts.set(executionId, context);
    },
    consumeRunMetrics(executionId: string) {
      const m = runMetrics.get(executionId);
      runMetrics.delete(executionId);
      activeRpcCounts.delete(executionId);
      runAllowedServers.delete(executionId);
      runGovernorContexts.delete(executionId);
      return {
        invocationsCount: m?.invocationsCount ?? 0,
        rawResultBytes: m?.rawResultBytes ?? 0,
        serversTouched: m ? Array.from(m.serversTouched) : [],
      };
    },
    hasActiveRpc(executionId: string) {
      return (activeRpcCounts.get(executionId) ?? 0) > 0;
    },
    recordCodeModeRun(params) {
      const now = new Date().toISOString();
      const isPending = Boolean(params.error && params.error.includes("[CONFIRMATION_REQUIRED]"));
      const finalStatus = isPending ? "PENDING_CONFIRMATION" : params.status;
      const inferredCode = params.error?.includes("[SERVER_NOT_IN_RUN_SCOPE]")
        ? "SERVER_NOT_IN_RUN_SCOPE"
        : params.error?.includes("[MODE_NOT_ALLOWED]")
          ? "MODE_NOT_ALLOWED"
          : undefined;
      const errCode = isPending
        ? "CONFIRMATION_REQUIRED"
        : (params.errorCode ?? inferredCode ?? "CODEMODE_EXECUTION_ERROR");
      const redactedSummary = redactText(params.codeSummary);
      const redactedError = params.error ? redactText(params.error) : undefined;
      const redactedResult = params.result !== undefined ? redactSecrets(params.result) : undefined;
      const redactedLogs = params.logs ? params.logs.map((l) => redactText(l)) : undefined;

      const contextReductionPct = computeContextReductionPct(
        params.rawResultBytes,
        params.returnedBytes,
      );

      deps.router.writeAudit({
        executionId: params.executionId,
        mode: "code",
        status: finalStatus,
        invocationsCount: params.invocationsCount,
        serversTouched: params.serversTouched,
        rawResultBytes: params.rawResultBytes,
        returnedBytes: params.returnedBytes,
        contextReductionPct,
        durationMs: params.durationMs,
        ...(redactedError ? { errorCode: errCode, errorMessage: redactedError } : {}),
      });

      deps.router.recordExecutionState({
        executionId: params.executionId,
        mode: "code",
        status: finalStatus,
        targetSummary: redactedSummary,
        invocationsCount: params.invocationsCount,
        durationMs: params.durationMs,
        rawResultBytes: params.rawResultBytes,
        returnedBytes: params.returnedBytes,
        serversTouched: params.serversTouched,
        createdAt: now,
        updatedAt: now,
        ...(redactedError ? { errorCode: errCode, errorMessage: redactedError } : {}),
        resultPreview: redactedResult,
        rawResult: { result: redactedResult, logs: redactedLogs ?? [] },
      });

      return redactExecuteResponse({
        executionId: params.executionId,
        status: finalStatus,
        mode: "code",
        invocationsCount: params.invocationsCount,
        durationMs: params.durationMs,
        serversTouched: params.serversTouched,
        rawResultBytes: params.rawResultBytes,
        returnedBytes: params.returnedBytes,
        contextReductionPct,
        ...(params.truncated ? { truncated: true, originalBytes: params.originalBytes } : {}),
        ...(params.spillPath ? { spillPath: params.spillPath } : {}),
        ...(finalStatus === "COMPLETED" ? { data: redactedResult } : {}),
        ...(params.contentBlocks?.length ? { contentBlocks: params.contentBlocks } : {}),
        ...(redactedLogs?.length ? { logs: redactedLogs } : {}),
        ...(redactedError
          ? {
              error: {
                code: errCode,
                message: redactedError,
              },
            }
          : {}),
      });
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}
