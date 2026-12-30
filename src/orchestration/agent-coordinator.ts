import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { AgentContext } from "../types.ts";

export function isP8Enabled(): boolean {
  const val = process.env.CODEMODE_ENABLE_P8;
  if (val === undefined) return true;
  const norm = val.trim().toLowerCase();
  return norm !== "false" && norm !== "0";
}

export class CoordinatorError extends Error {
  readonly code: "SESSION_OWNERSHIP_DENIED" | "WRITE_CONFLICT" | "QUOTA_EXCEEDED";

  constructor(
    code: "SESSION_OWNERSHIP_DENIED" | "WRITE_CONFLICT" | "QUOTA_EXCEEDED",
    message: string,
  ) {
    super(message);
    this.name = "CoordinatorError";
    this.code = code;
  }
}

export interface AgentCoordinatorOptions {
  db: DatabaseSync;
  quotaCapacity?: number;
  quotaRefillPerSec?: number;
  defaultWriteLockTtlMs?: number;
  defaultWriteLockWaitTimeoutMs?: number;
}

interface TokenBucket {
  tokens: number;
  lastRefillMs: number;
}

interface LockWaiter {
  agentId: string;
  sessionId: string;
  ttlMs: number;
  resolve: (release: () => void) => void;
  reject: (err: Error) => void;
  timer?: NodeJS.Timeout;
}

interface WriteLockEntry {
  ownerAgentId: string;
  ownerSessionId: string;
  expiresAt: number;
  waiters: LockWaiter[];
  expiryTimer?: NodeJS.Timeout;
}

const RESOURCE_KEY_FIELDS = ["path", "file", "repo", "table", "url"] as const;

function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableJson(item)).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableJson(obj[k])}`).join(",")}}`;
}

export function computeArgsHash(args: Record<string, unknown>): string {
  return crypto.createHash("sha256").update(stableJson(args), "utf-8").digest("hex").slice(0, 24);
}

export function computeScopeHash(projectId?: string, allowedServers?: string[]): string {
  const scope = {
    projectId: projectId?.trim() || "global",
    allowedServers: allowedServers ? [...new Set(allowedServers)].sort() : null,
  };
  return crypto.createHash("sha256").update(stableJson(scope), "utf-8").digest("hex").slice(0, 24);
}

export class AgentCoordinator {
  private readonly db: DatabaseSync;
  private readonly quotaCapacity: number;
  private readonly quotaRefillPerSec: number;
  private readonly defaultWriteLockTtlMs: number;
  private readonly defaultWriteLockWaitTimeoutMs: number;

  private readonly buckets = new Map<string, TokenBucket>();
  private readonly inflightReads = new Map<string, Promise<unknown>>();
  private readonly writeLocks = new Map<string, WriteLockEntry>();

  constructor(options: AgentCoordinatorOptions) {
    this.db = options.db;
    this.quotaCapacity = Math.max(1, options.quotaCapacity ?? 60);
    this.quotaRefillPerSec = Math.max(0.01, options.quotaRefillPerSec ?? 10);
    this.defaultWriteLockTtlMs = Math.max(100, options.defaultWriteLockTtlMs ?? 30_000);
    this.defaultWriteLockWaitTimeoutMs = Math.max(50, options.defaultWriteLockWaitTimeoutMs ?? 10_000);

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS agent_sessions (
        session_id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL,
        project_id TEXT,
        priority INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS shared_context (
        namespace TEXT NOT NULL,
        key TEXT NOT NULL,
        value_json TEXT NOT NULL,
        owner_agent_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER,
        PRIMARY KEY (namespace, key)
      );
    `);
  }

  registerSession(ctx: AgentContext): void {
    const existing = this.db
      .prepare("SELECT agent_id FROM agent_sessions WHERE session_id = ?")
      .get(ctx.sessionId) as { agent_id: string } | undefined;

    if (existing && existing.agent_id !== ctx.agentId) {
      throw new CoordinatorError(
        "SESSION_OWNERSHIP_DENIED",
        `Session '${ctx.sessionId}' is owned by agent '${existing.agent_id}' and cannot be claimed by '${ctx.agentId}'.`,
      );
    }

    const now = new Date().toISOString();
    const priority = Number.isFinite(ctx.priority) ? Math.floor(ctx.priority!) : 0;
    this.db
      .prepare(
        `INSERT INTO agent_sessions (session_id, agent_id, project_id, priority, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(session_id) DO UPDATE SET
           project_id = excluded.project_id,
           priority = excluded.priority,
           updated_at = excluded.updated_at`,
      )
      .run(ctx.sessionId, ctx.agentId, ctx.projectId ?? null, priority, now, now);
  }

  assertSessionOwnership(sessionId: string, agentId: string): void {
    const row = this.db
      .prepare("SELECT agent_id FROM agent_sessions WHERE session_id = ?")
      .get(sessionId) as { agent_id: string } | undefined;

    if (row && row.agent_id !== agentId) {
      throw new CoordinatorError(
        "SESSION_OWNERSHIP_DENIED",
        `Session '${sessionId}' belongs to agent '${row.agent_id}', not '${agentId}'.`,
      );
    }
  }

  checkQuota(agentId: string): { allowed: boolean; retryAfterMs?: number } {
    const now = Date.now();
    let bucket = this.buckets.get(agentId);
    if (!bucket) {
      bucket = { tokens: this.quotaCapacity, lastRefillMs: now };
      this.buckets.set(agentId, bucket);
    } else {
      const elapsedSec = Math.max(0, (now - bucket.lastRefillMs) / 1000);
      bucket.tokens = Math.min(this.quotaCapacity, bucket.tokens + elapsedSec * this.quotaRefillPerSec);
      bucket.lastRefillMs = now;
    }

    if (bucket.tokens >= 1) {
      bucket.tokens -= 1;
      return { allowed: true };
    }

    const retryAfterMs = Math.max(1, Math.ceil(((1 - bucket.tokens) / this.quotaRefillPerSec) * 1000));
    return { allowed: false, retryAfterMs };
  }

  deduplicateRead<T>(key: string, scopeHash: string, fn: () => Promise<T>): Promise<T> {
    const compositeKey = `${scopeHash}\0${key}`;
    const existing = this.inflightReads.get(compositeKey);
    if (existing) {
      return existing as Promise<T>;
    }

    const promise = Promise.resolve()
      .then(fn)
      .finally(() => {
        if (this.inflightReads.get(compositeKey) === promise) {
          this.inflightReads.delete(compositeKey);
        }
      });

    this.inflightReads.set(compositeKey, promise);
    return promise;
  }

  private scheduleLeaseExpiry(resourceKey: string, entry: WriteLockEntry, ttlMs: number): void {
    if (entry.expiryTimer) clearTimeout(entry.expiryTimer);
    entry.expiresAt = Date.now() + ttlMs;
    entry.expiryTimer = setTimeout(() => {
      if (this.writeLocks.get(resourceKey) === entry && entry.expiresAt <= Date.now()) {
        this.releaseOrHandoff(resourceKey, entry);
      }
    }, ttlMs);
    entry.expiryTimer.unref?.();
  }

  private makeLockRelease(resourceKey: string, entry: WriteLockEntry, expectedSessionId: string): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (this.writeLocks.get(resourceKey) !== entry) return;
      if (entry.ownerSessionId !== expectedSessionId) return;
      this.releaseOrHandoff(resourceKey, entry);
    };
  }

  private releaseOrHandoff(resourceKey: string, entry: WriteLockEntry): void {
    if (entry.expiryTimer) {
      clearTimeout(entry.expiryTimer);
      entry.expiryTimer = undefined;
    }

    const next = entry.waiters.shift();
    if (!next) {
      this.writeLocks.delete(resourceKey);
      return;
    }

    if (next.timer) clearTimeout(next.timer);
    entry.ownerAgentId = next.agentId;
    entry.ownerSessionId = next.sessionId;
    this.scheduleLeaseExpiry(resourceKey, entry, next.ttlMs);
    next.resolve(this.makeLockRelease(resourceKey, entry, next.sessionId));
  }

  acquireWriteLock(
    resourceKey: string,
    agentId: string,
    sessionId: string,
    mode: "wait" | "fail_fast",
    timeoutMs?: number,
  ): Promise<() => void> {
    const ttlMs = this.defaultWriteLockTtlMs;
    const now = Date.now();
    const existing = this.writeLocks.get(resourceKey);

    if (existing && existing.expiresAt <= now) {
      this.releaseOrHandoff(resourceKey, existing);
    }

    const current = this.writeLocks.get(resourceKey);
    if (!current) {
      const entry: WriteLockEntry = {
        ownerAgentId: agentId,
        ownerSessionId: sessionId,
        expiresAt: now + ttlMs,
        waiters: [],
      };
      this.writeLocks.set(resourceKey, entry);
      this.scheduleLeaseExpiry(resourceKey, entry, ttlMs);
      return Promise.resolve(this.makeLockRelease(resourceKey, entry, sessionId));
    }

    if (mode === "fail_fast") {
      return Promise.reject(
        new CoordinatorError(
          "WRITE_CONFLICT",
          `Resource '${resourceKey}' is write-locked by agent '${current.ownerAgentId}' (session '${current.ownerSessionId}').`,
        ),
      );
    }

    const waitTimeoutMs = timeoutMs ?? this.defaultWriteLockWaitTimeoutMs;
    return new Promise<() => void>((resolve, reject) => {
      const waiter: LockWaiter = { agentId, sessionId, ttlMs, resolve, reject };
      waiter.timer = setTimeout(() => {
        const idx = current.waiters.indexOf(waiter);
        if (idx !== -1) current.waiters.splice(idx, 1);
        reject(
          new CoordinatorError(
            "WRITE_CONFLICT",
            `Timed out waiting ${waitTimeoutMs}ms for write lock on resource '${resourceKey}'.`,
          ),
        );
      }, waitTimeoutMs);
      waiter.timer.unref?.();
      current.waiters.push(waiter);
    });
  }

  setSharedContext(
    namespace: string,
    key: string,
    value: unknown,
    ownerAgentId: string,
    ttlMs?: number,
  ): void {
    const now = Date.now();
    const existing = this.db
      .prepare("SELECT owner_agent_id, expires_at FROM shared_context WHERE namespace = ? AND key = ?")
      .get(namespace, key) as { owner_agent_id: string; expires_at: number | null } | undefined;

    if (
      existing &&
      (existing.expires_at === null || existing.expires_at > now) &&
      existing.owner_agent_id !== ownerAgentId
    ) {
      throw new CoordinatorError(
        "SESSION_OWNERSHIP_DENIED",
        `Shared context '${namespace}:${key}' is owned by '${existing.owner_agent_id}' and cannot be overwritten by '${ownerAgentId}'.`,
      );
    }

    const expiresAt = ttlMs !== undefined ? now + Math.max(0, ttlMs) : null;
    this.db
      .prepare(
        `INSERT INTO shared_context (namespace, key, value_json, owner_agent_id, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(namespace, key) DO UPDATE SET
           value_json = excluded.value_json,
           owner_agent_id = excluded.owner_agent_id,
           created_at = excluded.created_at,
           expires_at = excluded.expires_at`,
      )
      .run(namespace, key, JSON.stringify(value ?? null), ownerAgentId, now, expiresAt);
  }

  getSharedContext(namespace: string, key: string, requesterAgentId?: string): unknown | undefined {
    const row = this.db
      .prepare("SELECT value_json, owner_agent_id, expires_at FROM shared_context WHERE namespace = ? AND key = ?")
      .get(namespace, key) as { value_json: string; owner_agent_id: string; expires_at: number | null } | undefined;

    if (!row) return undefined;

    if (row.expires_at !== null && row.expires_at <= Date.now()) {
      this.db.prepare("DELETE FROM shared_context WHERE namespace = ? AND key = ?").run(namespace, key);
      return undefined;
    }

    if (requesterAgentId !== undefined && row.owner_agent_id !== requesterAgentId) {
      return undefined;
    }

    return JSON.parse(row.value_json);
  }

  extractResourceKey(serverId: string, toolName: string, args: Record<string, unknown>): string {
    for (const field of RESOURCE_KEY_FIELDS) {
      const raw = args[field];
      if (typeof raw === "string" && raw.trim().length > 0) {
        const normalized = field === "path" || field === "file"
          ? raw.trim().replace(/\\/g, "/")
          : raw.trim();
        return `${serverId}:${field}:${normalized}`;
      }
    }
    return `${serverId}:${toolName}`;
  }
}
