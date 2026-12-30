import type { ServerConnectionConfig } from "../types.ts";

export const DEFAULT_STDIO_MAX_CONCURRENT = 4;
export const DEFAULT_HTTP_MAX_CONCURRENT = 16;
export const DEFAULT_SQLITE_MAX_CONCURRENT = 1;

const SQLITE_BACKED_SERVER_IDS = new Set<string>(["capability-wiki"]);

export function createAbortError(reason?: unknown): Error {
  if (reason instanceof Error && reason.name === "AbortError") {
    return reason;
  }
  const message =
    reason instanceof Error
      ? reason.message
      : typeof reason === "string" && reason.length > 0
        ? reason
        : "The operation was aborted";
  const err = new Error(message);
  err.name = "AbortError";
  return err;
}

export function resolveDefaultMaxConcurrent(
  cfg?: Pick<ServerConnectionConfig, "serverId" | "transport" | "maxConcurrent">,
): number {
  if (typeof cfg?.maxConcurrent === "number" && Number.isFinite(cfg.maxConcurrent) && cfg.maxConcurrent >= 1) {
    return Math.floor(cfg.maxConcurrent);
  }
  if (cfg?.serverId && SQLITE_BACKED_SERVER_IDS.has(cfg.serverId)) {
    return DEFAULT_SQLITE_MAX_CONCURRENT;
  }
  if (cfg?.transport === "streamable-http") {
    return DEFAULT_HTTP_MAX_CONCURRENT;
  }
  return DEFAULT_STDIO_MAX_CONCURRENT;
}

interface Waiter {
  priority: number;
  seq: number;
  resolve: (release: () => void) => void;
  reject: (err: Error) => void;
  cleanup?: () => void;
}

interface ServerSemaphoreState {
  limit: number;
  inFlight: number;
  queue: Waiter[];
}

export class ServerSemaphorePool {
  private readonly states = new Map<string, ServerSemaphoreState>();
  private readonly defaultLimit: number;
  private nextSeq = 0;

  constructor(options?: { defaultLimit?: number; overrides?: Record<string, number> }) {
    this.defaultLimit =
      typeof options?.defaultLimit === "number" && Number.isFinite(options.defaultLimit) && options.defaultLimit >= 1
        ? Math.floor(options.defaultLimit)
        : DEFAULT_STDIO_MAX_CONCURRENT;
    if (options?.overrides) {
      for (const [serverId, limit] of Object.entries(options.overrides)) {
        this.configureServer(serverId, limit);
      }
    }
  }

  private getOrCreateState(serverId: string): ServerSemaphoreState {
    let state = this.states.get(serverId);
    if (!state) {
      const limit = SQLITE_BACKED_SERVER_IDS.has(serverId)
        ? DEFAULT_SQLITE_MAX_CONCURRENT
        : this.defaultLimit;
      state = { limit, inFlight: 0, queue: [] };
      this.states.set(serverId, state);
    }
    return state;
  }

  private makeRelease(state: ServerSemaphoreState): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;

      if (state.inFlight > state.limit) {
        state.inFlight = Math.max(0, state.inFlight - 1);
        return;
      }

      const next = state.queue.shift();
      if (next) {
        next.cleanup?.();
        next.resolve(this.makeRelease(state));
        return;
      }

      state.inFlight = Math.max(0, state.inFlight - 1);
    };
  }

  configureServer(serverId: string, maxConcurrent: number): void {
    const normalized = Math.max(1, Math.floor(maxConcurrent));
    const state = this.getOrCreateState(serverId);
    state.limit = normalized;
    while (state.inFlight < state.limit && state.queue.length > 0) {
      const next = state.queue.shift()!;
      next.cleanup?.();
      state.inFlight += 1;
      next.resolve(this.makeRelease(state));
    }
  }

  configureFromServerConfig(
    cfg: Pick<ServerConnectionConfig, "serverId" | "transport" | "maxConcurrent">,
  ): void {
    this.configureServer(cfg.serverId, resolveDefaultMaxConcurrent(cfg));
  }

  getLimit(serverId: string): number {
    return this.getOrCreateState(serverId).limit;
  }

  getInFlight(serverId: string): number {
    return this.getOrCreateState(serverId).inFlight;
  }

  getQueueLength(serverId: string): number {
    return this.getOrCreateState(serverId).queue.length;
  }

  acquire(serverId: string, signal?: AbortSignal, priority = 0): Promise<() => void> {
    if (signal?.aborted) {
      return Promise.reject(createAbortError(signal.reason));
    }

    const normalizedPriority = Number.isFinite(priority) ? priority : 0;
    const state = this.getOrCreateState(serverId);
    if (state.inFlight < state.limit && state.queue.length === 0) {
      state.inFlight += 1;
      return Promise.resolve(this.makeRelease(state));
    }

    return new Promise<() => void>((resolve, reject) => {
      const waiter: Waiter = {
        priority: normalizedPriority,
        seq: this.nextSeq++,
        resolve,
        reject,
      };
      if (signal) {
        const onAbort = () => {
          const idx = state.queue.indexOf(waiter);
          if (idx !== -1) {
            state.queue.splice(idx, 1);
          }
          reject(createAbortError(signal.reason));
        };
        waiter.cleanup = () => {
          signal.removeEventListener("abort", onAbort);
        };
        signal.addEventListener("abort", onAbort, { once: true });
      }
      // Insert by descending priority while preserving stable FIFO order within equal priority
      let insertAt = state.queue.length;
      for (let i = 0; i < state.queue.length; i += 1) {
        const existing = state.queue[i];
        if (
          waiter.priority > existing.priority ||
          (waiter.priority === existing.priority && waiter.seq < existing.seq)
        ) {
          insertAt = i;
          break;
        }
      }
      state.queue.splice(insertAt, 0, waiter);
    });
  }
}
