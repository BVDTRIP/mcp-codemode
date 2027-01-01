import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Miniflare } from "miniflare";
import * as esbuild from "esbuild";
import type { LoopbackBridgeHandle, ProviderNamespaceManifest } from "../bridge/loopback-rpc-server.ts";
import {
  DEFAULT_MAX_RESULT_BYTES,
  boundExecutionPayload,
  computeContextReductionPct,
  type GovernorInvocationContext,
  redactExecuteResponse,
  writeRedactedSpillArtifact,
} from "../execution/execution-router.ts";
import {
  extractMcpContentBlocks,
  type McpContentBlock,
} from "../mcp-gateway/multimodal-extractor.ts";
import { redactSecrets } from "../security/redactor.ts";
import { analyzeSandboxCode } from "../security/ast-preflight.ts";
import type { AgentContext, ExecuteResponse, ProcessMemoryStats, WorkerdExecutionLimits } from "../types.ts";

const execFileAsync = promisify(execFile);
const WORKERD_RSS_CACHE_TTL_MS = 5_000;

export { DEFAULT_MAX_RESULT_BYTES, boundExecutionPayload };
export type { WorkerdExecutionLimits } from "../types.ts";

export const DEFAULT_WORKERD_LIMITS: WorkerdExecutionLimits = {
  cpuMs: 5_000,
  subRequests: 50,
  maxLogChars: 24_000,
};

export const DEFAULT_WORKERD_RSS_LIMIT_MB = 256;
export const DEFAULT_WORKERD_MAX_EXECUTIONS = 0;

function normalizeForStripComparison(source: string): string {
  return source.replace(/\s+/g, " ").replace(/;\s*$/, "").trim();
}

export async function stripTypeScriptForSandbox(
  code: string,
): Promise<{ js: string; stripped: boolean }> {
  const isAnonFnExpr = /^\s*(?:async\s+)?function\s*\(/.test(code);
  const input = isAnonFnExpr ? `(${code}\n)` : code;
  const transformed = await esbuild.transform(input, {
    loader: "ts",
    target: "es2022",
    legalComments: "none",
  });
  const js = transformed.code.trim().replace(/;\s*$/, "").trimEnd();
  const stripped = normalizeForStripComparison(js) !== normalizeForStripComparison(input);
  return { js, stripped };
}

function parsePositiveIntEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function parseNonNegativeIntEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

function boundHostLogs(logs: string[] | undefined, maxLogChars: number): string[] | undefined {
  if (!logs || logs.length === 0) return logs;
  const bounded: string[] = [];
  let used = 0;
  let truncated = false;
  for (const entry of logs) {
    const line = String(entry);
    const remaining = maxLogChars - used;
    if (remaining <= 0) {
      truncated = true;
      break;
    }
    if (line.length <= remaining) {
      bounded.push(line);
      used += line.length;
    } else {
      bounded.push(line.slice(0, remaining));
      used += remaining;
      truncated = true;
      break;
    }
  }
  if (truncated) {
    const marker = `[logs truncated at ${maxLogChars} chars]`;
    if (bounded[bounded.length - 1] !== marker) {
      bounded.push(marker);
    }
  }
  return bounded;
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..", "..");
const WORKER_BUNDLE_PATH = path.join(REPO_ROOT, "dist", "codemode-worker.mjs");

export interface WorkerdCodeModeHostOptions {
  bridgeUrl: string;
  bridgeBearerToken: string;
  bridge?: LoopbackBridgeHandle;
  limits?: Partial<WorkerdExecutionLimits>;
  rssLimitMb?: number;
  maxExecutionsBeforeRecycle?: number;
  getRssBytes?: () => number;
  getWorkerdRssBytes?: () => Promise<number | null>;
}

export class WorkerdCodeModeHost {
  private mf: Miniflare | null = null;
  private startPromise: Promise<void> | null = null;
  private executionCountSinceBoot = 0;
  private activeExecutions = 0;
  private recycleCount = 0;
  private recyclingPromise: Promise<boolean> | null = null;
  private disposed = false;
  private workerdRssCache: { bytes: number | null; pids: number[]; expiresAtMs: number } | null = null;
  private probePromise: Promise<{ bytes: number | null; pids: number[] }> | null = null;
  private probeGeneration = 0;

  constructor(private readonly opts: WorkerdCodeModeHostOptions) {}

  isDisposed(): boolean {
    return this.disposed;
  }

  isWarm(): boolean {
    return !this.disposed && this.mf !== null;
  }

  warmUp(): void {
    if (this.disposed || this.mf || this.startPromise || this.recyclingPromise) return;
    void this.start().catch((err) => {
      if (this.disposed) return;
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[codemode] workerd warmUp failed: ${String(redactSecrets(msg))}`);
    });
  }

  getExecutionCountSinceBoot(): number {
    return this.executionCountSinceBoot;
  }

  getRecycleCount(): number {
    return this.recycleCount;
  }

  getCurrentRssMb(): number {
    const bytes = this.opts.getRssBytes ? this.opts.getRssBytes() : process.memoryUsage().rss;
    return Math.round((bytes / (1024 * 1024)) * 100) / 100;
  }

  private async probeWorkerdChildren(): Promise<{ bytes: number | null; pids: number[] }> {
    const now = Date.now();
    if (this.workerdRssCache && now < this.workerdRssCache.expiresAtMs) {
      return { bytes: this.workerdRssCache.bytes, pids: this.workerdRssCache.pids };
    }
    if (this.probePromise) {
      return this.probePromise;
    }

    const gen = this.probeGeneration;
    this.probePromise = (async () => {
      let bytes: number | null = null;
      const pids: number[] = [];

      try {
        if (process.platform === "win32") {
          const script = `Get-CimInstance Win32_Process -Filter "ParentProcessId = ${process.pid} AND Name LIKE '%workerd%'" | Select-Object ProcessId, WorkingSetSize | ConvertTo-Json -Compress`;
          const { stdout } = await execFileAsync(
            "powershell.exe",
            ["-NoProfile", "-NonInteractive", "-Command", script],
            { timeout: 3_000, windowsHide: true },
          );
          const trimmed = stdout.trim();
          if (trimmed) {
            const parsed = JSON.parse(trimmed) as
              | { ProcessId?: number; WorkingSetSize?: number }
              | Array<{ ProcessId?: number; WorkingSetSize?: number }>;
            const list = Array.isArray(parsed) ? parsed : [parsed];
            let total = 0;
            for (const proc of list) {
              if (typeof proc.ProcessId === "number") pids.push(proc.ProcessId);
              if (typeof proc.WorkingSetSize === "number" && proc.WorkingSetSize > 0) {
                total += proc.WorkingSetSize;
              }
            }
            if (pids.length > 0) bytes = total;
          }
        } else {
          const { stdout } = await execFileAsync(
            "ps",
            ["-o", "pid=,ppid=,rss=,comm=", "--ppid", String(process.pid)],
            { timeout: 3_000 },
          );
          let total = 0;
          for (const line of stdout.split("\n")) {
            const parts = line.trim().split(/\s+/);
            if (parts.length < 4) continue;
            const [pidStr, , rssKbStr, comm] = parts;
            if (!comm.toLowerCase().includes("workerd")) continue;
            const pid = Number.parseInt(pidStr, 10);
            const rssKb = Number.parseInt(rssKbStr, 10);
            if (Number.isFinite(pid)) pids.push(pid);
            if (Number.isFinite(rssKb) && rssKb > 0) total += rssKb * 1024;
          }
          if (pids.length > 0) bytes = total;
        }
      } catch {
        bytes = null;
      }

      if (gen === this.probeGeneration) {
        this.workerdRssCache = {
          bytes,
          pids,
          expiresAtMs: Date.now() + WORKERD_RSS_CACHE_TTL_MS,
        };
      }
      return { bytes, pids };
    })();

    try {
      return await this.probePromise;
    } finally {
      this.probePromise = null;
    }
  }

  async getProcessMemoryStats(): Promise<ProcessMemoryStats> {
    const hostRssMb = this.getCurrentRssMb();
    let workerdBytes: number | null;
    let workerdPids: number[] = [];

    if (this.opts.getWorkerdRssBytes) {
      workerdBytes = await this.opts.getWorkerdRssBytes();
    } else {
      const probed = await this.probeWorkerdChildren();
      workerdBytes = probed.bytes;
      workerdPids = probed.pids;
    }

    const workerdRssMb =
      workerdBytes !== null && Number.isFinite(workerdBytes) && workerdBytes >= 0
        ? Math.round((workerdBytes / (1024 * 1024)) * 100) / 100
        : null;

    return {
      hostRssMb,
      workerdRssMb,
      workerdPids,
      sampledAt: new Date().toISOString(),
    };
  }

  async recycleIfNeeded(overrides?: {
    rssLimitMb?: number;
    maxExecutions?: number;
    currentRssMb?: number;
  }): Promise<boolean> {
    if (this.disposed) {
      return false;
    }
    if (this.recyclingPromise) {
      return this.recyclingPromise;
    }
    if (!this.mf || this.activeExecutions > 0) {
      return false;
    }

    const rssLimitMb =
      overrides?.rssLimitMb ??
      this.opts.rssLimitMb ??
      parseNonNegativeIntEnv("CODEMODE_WORKERD_RSS_LIMIT_MB", DEFAULT_WORKERD_RSS_LIMIT_MB);
    const maxExecutions =
      overrides?.maxExecutions ??
      this.opts.maxExecutionsBeforeRecycle ??
      parseNonNegativeIntEnv("CODEMODE_WORKERD_MAX_EXECUTIONS", DEFAULT_WORKERD_MAX_EXECUTIONS);

    let effectiveRssMb: number;
    if (overrides?.currentRssMb !== undefined) {
      effectiveRssMb = overrides.currentRssMb;
    } else if (rssLimitMb > 0 && (this.opts.getWorkerdRssBytes || !this.opts.getRssBytes)) {
      const mem = await this.getProcessMemoryStats();
      effectiveRssMb = mem.workerdRssMb ?? mem.hostRssMb;
    } else {
      effectiveRssMb = this.getCurrentRssMb();
    }

    const rssExceeded = rssLimitMb > 0 && effectiveRssMb >= rssLimitMb;
    const execExceeded = maxExecutions > 0 && this.executionCountSinceBoot >= maxExecutions;
    if (!rssExceeded && !execExceeded) {
      return false;
    }

    this.recyclingPromise = (async () => {
      if (this.disposed || this.activeExecutions > 0 || !this.mf) return false;
      const old = this.mf;
      this.mf = null;
      this.probeGeneration += 1;
      this.workerdRssCache = null;
      this.executionCountSinceBoot = 0;
      try {
        await old.dispose();
      } catch {
        // Ignore disposal errors when recycling a live isolate
      }
      if (this.disposed) return false;
      await this.start();
      if (this.disposed) {
        const created = this.mf as Miniflare | null;
        this.mf = null;
        if (created) await created.dispose().catch(() => {});
        return false;
      }
      this.recycleCount += 1;
      return true;
    })();

    try {
      return await this.recyclingPromise;
    } finally {
      this.recyclingPromise = null;
    }
  }

  async start(): Promise<void> {
    if (this.disposed) {
      throw new Error("WorkerdCodeModeHost has been disposed");
    }
    if (this.mf) return;
    if (this.startPromise) return this.startPromise;

    this.startPromise = (async () => {
      if (!fs.existsSync(WORKER_BUNDLE_PATH)) {
        throw new Error(
          `Bundled Cloudflare Worker '${WORKER_BUNDLE_PATH}' not found. Run 'npm run build:worker' first.`,
        );
      }
      const workerCode = fs.readFileSync(WORKER_BUNDLE_PATH, "utf-8");

      const mf = new Miniflare({
        host: "127.0.0.1",
        port: 0,
        logRequests: false,
        telemetry: { enabled: false },
        enableDevRegistry: false,
        workers: [
          {
            config: {
              name: "codemode-orchestrator",
              compatibilityDate: "2025-06-01",
              compatibilityFlags: ["nodejs_compat"],
              manifest: {
                mainModule: "codemode-worker.mjs",
                modulesRoot: path.dirname(WORKER_BUNDLE_PATH),
                modules: {
                  "codemode-worker.mjs": {
                    type: "esm",
                    contents: workerCode,
                  },
                },
              },
              env: {
                LOADER: { type: "worker-loader" },
                BRIDGE_URL: { type: "text", value: this.opts.bridgeUrl },
                BRIDGE_TOKEN: { type: "text", value: this.opts.bridgeBearerToken },
              },
            },
          },
        ],
      } as any);

      try {
        const healthResp = await mf.dispatchFetch("http://localhost/health");
        if (!healthResp.ok) {
          throw new Error(`workerd healthcheck failed with HTTP ${healthResp.status}`);
        }
        if (this.disposed) {
          await mf.dispose().catch(() => {});
          return;
        }
        this.mf = mf;
        this.executionCountSinceBoot = 0;
      } catch (err) {
        await mf.dispose().catch(() => {});
        throw err;
      }
    })();

    try {
      await this.startPromise;
    } finally {
      this.startPromise = null;
    }
  }

  private async fetchManifests(allowedServers?: string[]): Promise<ProviderNamespaceManifest[]> {
    const allowedSet =
      allowedServers && allowedServers.length > 0 ? new Set(allowedServers) : undefined;
    if (this.opts.bridge) {
      return this.opts.bridge.getNamespaceManifests(
        allowedSet ? { enabledServers: allowedSet } : undefined,
      );
    }
    const qs = allowedSet
      ? `?allowed_servers=${encodeURIComponent(Array.from(allowedSet).join(","))}`
      : "";
    const resp = await fetch(`${this.opts.bridgeUrl}/manifests${qs}`, {
      headers: { authorization: `Bearer ${this.opts.bridgeBearerToken}` },
    });
    const body = (await resp.json()) as { namespaces: ProviderNamespaceManifest[] };
    return body.namespaces ?? [];
  }

  private recycleHungInstance(instance: Miniflare | null): void {
    if (this.mf === instance) {
      this.mf = null;
      this.executionCountSinceBoot = 0;
    }
    if (instance) {
      void instance.dispose().catch(() => {});
    }
  }

  async executeCode(params: {
    code: string;
    timeoutMs?: number;
    cpuMs?: number;
    maxSubRequests?: number;
    subRequests?: number;
    maxLogChars?: number;
    limits?: Partial<WorkerdExecutionLimits>;
    maxResultBytes?: number;
    allowedServers?: string[];
    executionId?: string;
    approvalToken?: string;
    approvalExecutionId?: string;
    agentContext?: AgentContext;
    governorContext?: GovernorInvocationContext;
  }): Promise<ExecuteResponse> {
    if (this.recyclingPromise) {
      await this.recyclingPromise.catch(() => {});
    }
    await this.start();
    const started = Date.now();
    const executionId = params.executionId ?? `code_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;

    let outcome: { result?: unknown; error?: string; errorCode?: string; logs?: string[] } = {};
    let metrics = { invocationsCount: 0, rawResultBytes: 0, serversTouched: [] as string[] };
    let effectiveMaxLogChars =
      params.maxLogChars ??
      params.limits?.maxLogChars ??
      this.opts.limits?.maxLogChars ??
      DEFAULT_WORKERD_LIMITS.maxLogChars;

    this.activeExecutions += 1;
    try {
      const namespaces = await this.fetchManifests(params.allowedServers);

      const envCpuMs = parsePositiveIntEnv("CODEMODE_WORKERD_CPU_MS", DEFAULT_WORKERD_LIMITS.cpuMs);
      const envSubRequests = parsePositiveIntEnv(
        "CODEMODE_WORKERD_SUBREQUESTS",
        DEFAULT_WORKERD_LIMITS.subRequests,
      );
      const effectiveTimeoutMs = Math.min(Math.max(params.timeoutMs ?? 30_000, 500), 660_000);
      const effectiveCpuMs =
        params.cpuMs ?? params.limits?.cpuMs ?? this.opts.limits?.cpuMs ?? envCpuMs;
      const effectiveSubRequests =
        params.maxSubRequests ??
        params.subRequests ??
        params.limits?.subRequests ??
        this.opts.limits?.subRequests ??
        envSubRequests;
      effectiveMaxLogChars =
        params.maxLogChars ??
        params.limits?.maxLogChars ??
        this.opts.limits?.maxLogChars ??
        DEFAULT_WORKERD_LIMITS.maxLogChars;

      let preparedCode: string | null = null;
      try {
        const stripped = await stripTypeScriptForSandbox(params.code);
        preparedCode = stripped.js;
        const ast = analyzeSandboxCode(preparedCode);
        if (!ast.ok) {
          preparedCode = null;
          outcome = {
            errorCode: "AST_PREFLIGHT_REJECTED",
            error: `AST preflight rejected code: ${ast.violations.join("; ")}`,
          };
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        outcome = {
          errorCode: "CODEMODE_SYNTAX_ERROR",
          error: String(redactSecrets(msg)),
        };
      }

      const mfInstance = this.mf!;
      const hostTimeoutMs = effectiveTimeoutMs + 250;
      const cpuBudgetMs = Math.min(effectiveCpuMs, effectiveTimeoutMs);
      let hostTimer: NodeJS.Timeout | undefined;
      let cpuWatchdog: NodeJS.Timeout | undefined;
      if (preparedCode !== null) {
        this.executionCountSinceBoot += 1;
        this.opts.bridge?.setRunAllowedServers?.(executionId, params.allowedServers);
        if (params.governorContext) {
          this.opts.bridge?.setRunGovernorContext?.(executionId, params.governorContext);
        }
        try {
          const fetchPromise = mfInstance.dispatchFetch("http://localhost/execute-code", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              executionId,
              code: preparedCode,
              timeoutMs: effectiveTimeoutMs,
              cpuMs: effectiveCpuMs,
              maxSubRequests: effectiveSubRequests,
              maxLogChars: effectiveMaxLogChars,
              namespaces,
              allowedServers: params.allowedServers,
              approvalToken: params.approvalToken,
              approvalExecutionId: params.approvalExecutionId,
            }),
          });
          // Prevent unhandled rejection if host timeout wins the race
          fetchPromise.catch(() => {});

          const timeoutPromise = new Promise<"__HOST_TIMEOUT__">((resolve) => {
            hostTimer = setTimeout(() => resolve("__HOST_TIMEOUT__"), hostTimeoutMs);
            hostTimer.unref?.();

            let nonRpcMs = 0;
            let lastTick = Date.now();
            cpuWatchdog = setInterval(() => {
              const now = Date.now();
              const delta = now - lastTick;
              lastTick = now;
              const rpcActive = this.opts.bridge?.hasActiveRpc?.(executionId) ?? false;
              if (!rpcActive) {
                nonRpcMs += delta;
              }
              if (nonRpcMs >= cpuBudgetMs) {
                resolve("__HOST_TIMEOUT__");
              }
            }, 100);
            cpuWatchdog.unref?.();
          });

          const raceResult = await Promise.race([fetchPromise, timeoutPromise]);
          if (raceResult === "__HOST_TIMEOUT__") {
            this.recycleHungInstance(mfInstance);
            outcome = {
              errorCode: "CODEMODE_TIMEOUT",
              error: `Code Mode execution exceeded timeout (${effectiveTimeoutMs}ms) or CPU limit (${effectiveCpuMs}ms); worker isolate was recycled.`,
            };
          } else if (!raceResult.ok) {
            const errBody = await raceResult.text();
            outcome = { error: `Worker HTTP ${raceResult.status}: ${errBody}` };
          } else {
            outcome = (await raceResult.json()) as {
              result?: unknown;
              error?: string;
              logs?: string[];
            };
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          outcome = { error: msg };
        } finally {
          if (hostTimer) clearTimeout(hostTimer);
          if (cpuWatchdog) clearInterval(cpuWatchdog);
          if (this.opts.bridge) {
            metrics = this.opts.bridge.consumeRunMetrics(executionId);
          }
        }
      }
    } finally {
      this.activeExecutions = Math.max(0, this.activeExecutions - 1);
    }

    await this.recycleIfNeeded().catch(() => {});

    const durationMs = Date.now() - started;
    const boundedLogs = boundHostLogs(outcome.logs, effectiveMaxLogChars);

    const extracted =
      outcome.error === undefined && outcome.result !== undefined
        ? extractMcpContentBlocks(outcome.result)
        : { sanitized: outcome.result, blocks: [] as McpContentBlock[] };
    const redactedResult =
      extracted.sanitized !== undefined ? redactSecrets(extracted.sanitized) : undefined;
    const bounded =
      outcome.error !== undefined
        ? { value: undefined, truncated: false, originalBytes: 0, returnedBytes: 0 }
        : boundExecutionPayload(redactedResult, params.maxResultBytes ?? DEFAULT_MAX_RESULT_BYTES);
    const boundedResult = bounded.value;
    const returnedBytes = bounded.returnedBytes;
    const spillPath = bounded.truncated
      ? writeRedactedSpillArtifact(executionId, redactedResult)
      : undefined;
    const contentBlocks = extracted.blocks.length > 0 ? extracted.blocks : undefined;

    const status = outcome.error !== undefined ? "FAILED" : "COMPLETED";
    if (this.opts.bridge) {
      return this.opts.bridge.recordCodeModeRun({
        executionId,
        codeSummary: params.code.replace(/\s+/g, " ").slice(0, 120),
        status,
        invocationsCount: metrics.invocationsCount,
        durationMs,
        rawResultBytes: metrics.rawResultBytes,
        returnedBytes,
        truncated: bounded.truncated,
        originalBytes: bounded.originalBytes,
        spillPath,
        serversTouched: metrics.serversTouched,
        result: boundedResult,
        contentBlocks,
        logs: boundedLogs,
        error: outcome.error,
        errorCode: outcome.errorCode,
      });
    }

    const inferredCode = outcome.error?.includes("[SERVER_NOT_IN_RUN_SCOPE]")
      ? "SERVER_NOT_IN_RUN_SCOPE"
      : outcome.error?.includes("[MODE_NOT_ALLOWED]")
        ? "MODE_NOT_ALLOWED"
        : undefined;

    return redactExecuteResponse({
      executionId,
      status,
      mode: "code",
      invocationsCount: metrics.invocationsCount,
      durationMs,
      serversTouched: metrics.serversTouched,
      rawResultBytes: metrics.rawResultBytes,
      returnedBytes,
      contextReductionPct: computeContextReductionPct(metrics.rawResultBytes, returnedBytes),
      ...(bounded.truncated ? { truncated: true, originalBytes: bounded.originalBytes } : {}),
      ...(spillPath ? { spillPath } : {}),
      ...(status === "COMPLETED" ? { data: boundedResult } : {}),
      ...(contentBlocks ? { contentBlocks } : {}),
      ...(boundedLogs?.length ? { logs: boundedLogs } : {}),
      ...(outcome.error
        ? {
            error: {
              code: outcome.errorCode ?? inferredCode ?? "CODEMODE_EXECUTION_ERROR",
              message: outcome.error,
            },
          }
        : {}),
    });
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    if (this.recyclingPromise) {
      await this.recyclingPromise.catch(() => {});
    }
    if (this.startPromise) {
      await this.startPromise.catch(() => {});
    }
    if (!this.mf) return;
    const instance = this.mf;
    this.mf = null;
    await instance.dispose();
  }
}
