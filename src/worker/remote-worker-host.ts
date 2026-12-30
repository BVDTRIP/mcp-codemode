import crypto from "node:crypto";
import type { LoopbackBridgeHandle, ProviderNamespaceManifest } from "../bridge/loopback-rpc-server.ts";
import { analyzeSandboxCode } from "../security/ast-preflight.ts";
import { redactSecrets, redactText } from "../security/redactor.ts";
import type { AgentContext, ExecuteResponse, ProcessMemoryStats, WorkerdExecutionLimits } from "../types.ts";
import {
  boundExecutionPayload,
  DEFAULT_MAX_RESULT_BYTES,
  stripTypeScriptForSandbox,
} from "./workerd-host.ts";

export interface CodeModeExecutorHost {
  isDisposed(): boolean;
  isWarm(): boolean;
  warmUp(): void;
  start(): Promise<void>;
  dispose(): Promise<void>;
  getExecutionCountSinceBoot(): number;
  getRecycleCount(): number;
  getCurrentRssMb(): number;
  getProcessMemoryStats(): Promise<ProcessMemoryStats>;
  executeCode(params: {
    code: string;
    timeoutMs?: number;
    cpuMs?: number;
    maxSubRequests?: number;
    subRequests?: number;
    maxLogChars?: number;
    maxResultBytes?: number;
    allowedServers?: string[];
    executionId?: string;
    approvalToken?: string;
    approvalExecutionId?: string;
    limits?: WorkerdExecutionLimits;
    agentContext?: AgentContext;
  }): Promise<ExecuteResponse>;
}

export interface RemoteWorkerCodeModeHostOptions {
  workerUrl: string;
  bearerToken: string;
  mode: "cloud" | "hybrid";
  bridge?: LoopbackBridgeHandle;
  fetchFn?: typeof fetch;
}

export class RemoteWorkerCodeModeHost implements CodeModeExecutorHost {
  private warm = false;
  private disposed = false;
  private executionCount = 0;
  private readonly workerUrl: string;
  private readonly fetchFn: typeof fetch;

  constructor(private readonly opts: RemoteWorkerCodeModeHostOptions) {
    this.workerUrl = opts.workerUrl.replace(/\/+$/, "");
    this.fetchFn = opts.fetchFn ?? fetch;
  }

  isDisposed(): boolean {
    return this.disposed;
  }

  isWarm(): boolean {
    return this.warm && !this.disposed;
  }

  warmUp(): void {
    if (this.disposed || this.warm) return;
    void this.start().catch(() => {});
  }

  getExecutionCountSinceBoot(): number {
    return this.executionCount;
  }

  getRecycleCount(): number {
    return 0;
  }

  getCurrentRssMb(): number {
    return Math.round((process.memoryUsage().rss / (1024 * 1024)) * 100) / 100;
  }

  async getProcessMemoryStats(): Promise<ProcessMemoryStats> {
    return {
      hostRssMb: this.getCurrentRssMb(),
      workerdRssMb: null,
      workerdPids: [],
      sampledAt: new Date().toISOString(),
    };
  }

  async start(): Promise<void> {
    if (this.disposed) {
      throw new Error("RemoteWorkerCodeModeHost has been disposed");
    }
    if (this.warm) return;

    const resp = await this.fetchFn(`${this.workerUrl}/health`, {
      method: "GET",
      headers: {
        authorization: `Bearer ${this.opts.bearerToken}`,
      },
    });
    if (!resp.ok) {
      throw new Error(`Remote Cloudflare Worker healthcheck failed with HTTP ${resp.status} (${this.workerUrl}/health)`);
    }
    const body = (await resp.json()) as { ok?: boolean };
    if (!body?.ok) {
      throw new Error(`Remote Cloudflare Worker returned unhealthy response (${this.workerUrl}/health)`);
    }
    this.warm = true;
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.warm = false;
  }

  private getNamespaces(allowedServers?: string[]): ProviderNamespaceManifest[] {
    if (!this.opts.bridge) return [];
    const allowedSet =
      allowedServers && allowedServers.length > 0 ? new Set(allowedServers) : undefined;
    return this.opts.bridge.getNamespaceManifests(
      allowedSet ? { enabledServers: allowedSet } : undefined,
    );
  }

  async executeCode(params: {
    code: string;
    timeoutMs?: number;
    cpuMs?: number;
    maxSubRequests?: number;
    subRequests?: number;
    maxLogChars?: number;
    maxResultBytes?: number;
    allowedServers?: string[];
    executionId?: string;
    approvalToken?: string;
    approvalExecutionId?: string;
    limits?: WorkerdExecutionLimits;
    agentContext?: AgentContext;
  }): Promise<ExecuteResponse> {
    const started = Date.now();
    const executionId = params.executionId || `code_${crypto.randomBytes(8).toString("hex")}`;
    const codeSummary = params.code.replace(/\s+/g, " ").trim().slice(0, 140);

    const finalize = (payload: {
      status: "COMPLETED" | "FAILED";
      result?: unknown;
      logs?: string[];
      error?: string;
      errorCode?: string;
    }): ExecuteResponse => {
      const durationMs = Math.max(Date.now() - started, 1);
      const metrics = this.opts.bridge
        ? this.opts.bridge.consumeRunMetrics(executionId)
        : { invocationsCount: 0, rawResultBytes: 0, serversTouched: [] };
      const maxBytes = params.maxResultBytes ?? DEFAULT_MAX_RESULT_BYTES;
      const bounded =
        payload.result !== undefined
          ? boundExecutionPayload(redactSecrets(payload.result), maxBytes)
          : { value: undefined, returnedBytes: 0, truncated: false, originalBytes: 0 };

      if (this.opts.bridge) {
        return this.opts.bridge.recordCodeModeRun({
          executionId,
          codeSummary,
          status: payload.status,
          invocationsCount: metrics.invocationsCount,
          durationMs,
          rawResultBytes: metrics.rawResultBytes,
          returnedBytes: bounded.returnedBytes,
          truncated: bounded.truncated,
          originalBytes: bounded.originalBytes,
          serversTouched: metrics.serversTouched,
          result: bounded.value,
          logs: payload.logs,
          error: payload.error,
          errorCode: payload.errorCode,
        });
      }

      return {
        executionId,
        status: payload.status,
        mode: "code",
        invocationsCount: metrics.invocationsCount,
        durationMs,
        serversTouched: metrics.serversTouched,
        rawResultBytes: metrics.rawResultBytes,
        returnedBytes: bounded.returnedBytes,
        contextReductionPct: 0,
        ...(bounded.truncated ? { truncated: true, originalBytes: bounded.originalBytes } : {}),
        ...(payload.status === "COMPLETED" ? { data: bounded.value } : {}),
        ...(payload.logs?.length ? { logs: payload.logs.map((l) => redactText(l)) } : {}),
        ...(payload.error
          ? {
              error: {
                code: payload.errorCode ?? "REMOTE_WORKER_EXECUTION_ERROR",
                message: redactText(payload.error),
              },
            }
          : {}),
      };
    };

    try {
      await this.start();

      const stripped = await stripTypeScriptForSandbox(params.code);
      const preflight = analyzeSandboxCode(stripped.js);
      if (!preflight.ok) {
        return finalize({
          status: "FAILED",
          errorCode: "AST_PREFLIGHT_REJECTED",
          error: `AST preflight rejected code: ${preflight.violations.join("; ")}`,
        });
      }

      const namespaces = this.getNamespaces(params.allowedServers);
      if (this.opts.bridge?.setRunAllowedServers) {
        this.opts.bridge.setRunAllowedServers(executionId, params.allowedServers);
      }

      const resp = await this.fetchFn(`${this.workerUrl}/execute-code`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${this.opts.bearerToken}`,
        },
        body: JSON.stringify({
          executionId,
          code: stripped.js,
          timeoutMs: params.timeoutMs ?? 30_000,
          cpuMs: params.cpuMs ?? params.limits?.cpuMs,
          maxSubRequests: params.maxSubRequests ?? params.subRequests ?? params.limits?.subRequests,
          maxLogChars: params.maxLogChars ?? params.limits?.maxLogChars,
          namespaces,
          allowedServers: params.allowedServers,
          approvalToken: params.approvalToken,
          approvalExecutionId: params.approvalExecutionId,
        }),
      });

      this.executionCount++;

      if (!resp.ok) {
        const errText = await resp.text().catch(() => "");
        return finalize({
          status: "FAILED",
          errorCode: resp.status === 401 ? "REMOTE_WORKER_UNAUTHORIZED" : "REMOTE_WORKER_HTTP_ERROR",
          error: `Remote Cloudflare Worker returned HTTP ${resp.status}: ${errText.slice(0, 300)}`,
        });
      }

      const body = (await resp.json()) as {
        result?: unknown;
        logs?: string[];
        error?: string;
      };

      if (body.error) {
        return finalize({
          status: "FAILED",
          logs: body.logs,
          error: body.error,
        });
      }

      return finalize({
        status: "COMPLETED",
        result: body.result,
        logs: body.logs,
      });
    } catch (err) {
      return finalize({
        status: "FAILED",
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}
