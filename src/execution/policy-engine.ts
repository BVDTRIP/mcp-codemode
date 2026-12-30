import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { sha256Json } from "../registry/identifiers.ts";
import {
  resolveOutOfBandHmacSecret,
  type HmacSecretOptions,
} from "../registry/sqlite-registry.ts";
import { redactSecrets } from "../security/redactor.ts";
import type { CapabilityRecord, PolicyAction } from "../types.ts";
import { evaluateDestructiveArgs } from "./destructive-arg-guard.ts";

export interface PolicyEngineOptions extends HmacSecretOptions {}

export interface PolicyConfig {
  defaultAction: PolicyAction;
  defaultRateLimitPerMin: number;
  serverPolicies: Record<string, PolicyAction>;
  toolPatternPolicies: Array<{
    pattern: string;
    action: PolicyAction;
    reason: string;
  }>;
  toolOverrides: Record<string, PolicyAction>;
}

export interface PolicyDecision {
  action: PolicyAction;
  reason: string;
}

export class PolicyEngine {
  private readonly compiledPatterns: Array<{
    regex: RegExp;
    action: PolicyAction;
    reason: string;
  }>;
  private readonly buckets = new Map<string, { tokens: number; lastRefillMs: number }>();
  private readonly hmacSecret: string;

  constructor(
    private readonly db: DatabaseSync,
    private readonly config: PolicyConfig,
    options?: PolicyEngineOptions,
  ) {
    this.compiledPatterns = (config.toolPatternPolicies ?? []).map((p) => ({
      regex: new RegExp(p.pattern, "i"),
      action: p.action,
      reason: p.reason,
    }));

    this.initApprovalSchema();
    this.hmacSecret = resolveOutOfBandHmacSecret(options);
  }

  private initApprovalSchema(): void {
    const existingCols = this.db
      .prepare("PRAGMA table_info(pending_approvals)")
      .all() as Array<{ name: string }>;

    if (existingCols.length === 0) {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS pending_approvals (
          approval_key TEXT PRIMARY KEY,
          execution_id TEXT NOT NULL,
          step_id TEXT NOT NULL DEFAULT '',
          canonical_id TEXT NOT NULL,
          request_hash TEXT NOT NULL,
          redacted_args_json TEXT NOT NULL,
          status TEXT NOT NULL,
          token_hash TEXT,
          created_at TEXT NOT NULL,
          approved_at TEXT,
          UNIQUE(execution_id, step_id)
        );
        CREATE INDEX IF NOT EXISTS idx_pending_approvals_exec
          ON pending_approvals(execution_id, status);
      `);
      return;
    }

    const colNames = new Set(existingCols.map((c) => c.name));
    if (!colNames.has("step_id") || !colNames.has("approval_key")) {
      this.db.exec("BEGIN IMMEDIATE;");
      try {
        this.db.exec(`
          ALTER TABLE pending_approvals RENAME TO pending_approvals_legacy;
          CREATE TABLE pending_approvals (
            approval_key TEXT PRIMARY KEY,
            execution_id TEXT NOT NULL,
            step_id TEXT NOT NULL DEFAULT '',
            canonical_id TEXT NOT NULL,
            request_hash TEXT NOT NULL,
            redacted_args_json TEXT NOT NULL,
            status TEXT NOT NULL,
            token_hash TEXT,
            created_at TEXT NOT NULL,
            approved_at TEXT,
            UNIQUE(execution_id, step_id)
          );
          INSERT INTO pending_approvals (
            approval_key, execution_id, step_id, canonical_id, request_hash,
            redacted_args_json, status, token_hash, created_at, approved_at
          )
          SELECT
            execution_id, execution_id, '', canonical_id, request_hash,
            redacted_args_json, status, token_hash, created_at, approved_at
          FROM pending_approvals_legacy;
          DROP TABLE pending_approvals_legacy;
          CREATE INDEX IF NOT EXISTS idx_pending_approvals_exec
            ON pending_approvals(execution_id, status);
        `);
        this.db.exec("COMMIT;");
      } catch (err) {
        this.db.exec("ROLLBACK;");
        throw err;
      }
    }
  }

  private evaluateBase(cap: CapabilityRecord): PolicyDecision {
    const cid = cap.derived.canonicalId;
    if (this.config.toolOverrides?.[cid]) {
      return {
        action: this.config.toolOverrides[cid],
        reason: `Explicit toolOverride for '${cid}'`,
      };
    }
    if (cap.enriched.policyAction) {
      return {
        action: cap.enriched.policyAction,
        reason: `Enriched capability policy on '${cid}'`,
      };
    }
    for (const pat of this.compiledPatterns) {
      if (pat.regex.test(cap.original.toolName)) {
        return { action: pat.action, reason: pat.reason };
      }
    }
    const srvPol = this.config.serverPolicies?.[cap.derived.serverId];
    if (srvPol) {
      return {
        action: srvPol,
        reason: `Server policy for '${cap.derived.serverId}'`,
      };
    }
    return {
      action: this.config.defaultAction ?? "allow",
      reason: "Default policy",
    };
  }

  evaluate(cap: CapabilityRecord, args?: Record<string, unknown>): PolicyDecision {
    const base = this.evaluateBase(cap);
    if (base.action === "deny") {
      return base;
    }
    const guard = evaluateDestructiveArgs(cap.derived.canonicalId, args);
    if (guard.blocked) {
      return {
        action: "require_confirmation",
        reason: guard.reason ?? `Destructive argument blocked (${guard.matchedPattern ?? "guard"})`,
      };
    }
    return base;
  }

  checkRateLimit(serverId: string, limitPerMin?: number): { allowed: boolean; retryAfterMs: number } {
    const capacity = Math.max(1, limitPerMin ?? this.config.defaultRateLimitPerMin ?? 90);
    const now = Date.now();
    const refillPerMs = capacity / 60_000;
    const current = this.buckets.get(serverId) ?? { tokens: capacity, lastRefillMs: now };
    const elapsed = Math.max(0, now - current.lastRefillMs);
    const refilled = Math.min(capacity, current.tokens + elapsed * refillPerMs);

    if (refilled < 1) {
      this.buckets.set(serverId, { tokens: refilled, lastRefillMs: now });
      return {
        allowed: false,
        retryAfterMs: Math.ceil((1 - refilled) / refillPerMs),
      };
    }

    this.buckets.set(serverId, { tokens: refilled - 1, lastRefillMs: now });
    return { allowed: true, retryAfterMs: 0 };
  }

  computeRequestHash(canonicalId: string, args: Record<string, unknown>): string {
    return sha256Json({ canonicalId, arguments: args ?? {} });
  }

  private makeApprovalKey(executionId: string, stepId = ""): string {
    return stepId ? `${executionId}_${stepId}` : executionId;
  }

  resolvePendingParentExecutionId(executionIdOrKey: string): string | null {
    const row = this.db
      .prepare(
        `SELECT execution_id FROM pending_approvals
         WHERE approval_key = ? OR execution_id = ?
         ORDER BY rowid DESC LIMIT 1`,
      )
      .get(executionIdOrKey, executionIdOrKey) as { execution_id: string } | undefined;
    return row ? row.execution_id : null;
  }

  registerPendingApproval(
    executionId: string,
    canonicalId: string,
    args: Record<string, unknown>,
    stepId = "",
  ): void {
    const approvalKey = this.makeApprovalKey(executionId, stepId);
    const requestHash = this.computeRequestHash(canonicalId, args);
    const redactedArgs = JSON.stringify(redactSecrets(args ?? {}));
    this.db
      .prepare(
        `INSERT INTO pending_approvals (
           approval_key, execution_id, step_id, canonical_id, request_hash, redacted_args_json, status, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, 'PENDING', ?)
         ON CONFLICT(execution_id, step_id) DO NOTHING`,
      )
      .run(approvalKey, executionId, stepId, canonicalId, requestHash, redactedArgs, new Date().toISOString());
  }

  approveExecution(executionIdOrKey: string): {
    executionId: string;
    canonicalId: string;
    redactedArguments: unknown;
    requestHash: string;
    approvalToken: string;
  } {
    const pendingRow = this.db
      .prepare(
        `SELECT approval_key, execution_id, step_id, canonical_id, request_hash, redacted_args_json, status
         FROM pending_approvals
         WHERE (execution_id = ? OR approval_key = ?) AND status = 'PENDING'
         ORDER BY rowid DESC LIMIT 1`,
      )
      .get(executionIdOrKey, executionIdOrKey) as
      | {
          approval_key: string;
          execution_id: string;
          step_id: string;
          canonical_id: string;
          request_hash: string;
          redacted_args_json: string;
          status: string;
        }
      | undefined;

    if (!pendingRow) {
      const anyRow = this.db
        .prepare(
          `SELECT status FROM pending_approvals
           WHERE execution_id = ? OR approval_key = ?
           ORDER BY rowid DESC LIMIT 1`,
        )
        .get(executionIdOrKey, executionIdOrKey) as { status: string } | undefined;
      if (!anyRow) {
        throw new Error(`No pending confirmation found for executionId '${executionIdOrKey}'`);
      }
      throw new Error(
        `Execution '${executionIdOrKey}' is in '${anyRow.status}' state (not in PENDING state) and cannot be re-approved`,
      );
    }

    const approvalToken = crypto
      .createHmac("sha256", this.hmacSecret)
      .update(`${pendingRow.approval_key}:${pendingRow.canonical_id}:${pendingRow.request_hash}:approved`)
      .digest("hex");
    const tokenHash = crypto.createHash("sha256").update(approvalToken).digest("hex");

    const res = this.db
      .prepare(
        `UPDATE pending_approvals
         SET status = 'APPROVED', token_hash = ?, approved_at = ?
         WHERE approval_key = ? AND status = 'PENDING'`,
      )
      .run(tokenHash, new Date().toISOString(), pendingRow.approval_key);

    if (res.changes !== 1) {
      throw new Error(`Concurrent approval race: execution '${executionIdOrKey}' is not in PENDING state`);
    }

    return {
      executionId: pendingRow.execution_id,
      canonicalId: pendingRow.canonical_id,
      redactedArguments: JSON.parse(pendingRow.redacted_args_json),
      requestHash: pendingRow.request_hash,
      approvalToken,
    };
  }

  verifyAndConsumeApproval(
    executionId: string | undefined,
    canonicalId: string,
    args: Record<string, unknown>,
    token: string | undefined,
    stepId = "",
  ): { ok: true } | { ok: false; code: "INVALID_APPROVAL_TOKEN" | "APPROVAL_PAYLOAD_MISMATCH" } {
    if (!executionId || !token) {
      return { ok: false, code: "INVALID_APPROVAL_TOKEN" };
    }
    let row = this.db
      .prepare(
        `SELECT approval_key, canonical_id, request_hash, status, token_hash
         FROM pending_approvals
         WHERE execution_id = ? AND step_id = ?`,
      )
      .get(executionId, stepId) as
      | {
          approval_key: string;
          canonical_id: string;
          request_hash: string;
          status: string;
          token_hash: string | null;
        }
      | undefined;

    if (!row && stepId === "") {
      row = this.db
        .prepare(
          `SELECT approval_key, canonical_id, request_hash, status, token_hash
           FROM pending_approvals
           WHERE approval_key = ?`,
        )
        .get(executionId) as
        | {
            approval_key: string;
            canonical_id: string;
            request_hash: string;
            status: string;
            token_hash: string | null;
          }
        | undefined;
    }

    if (!row || row.status !== "APPROVED" || !row.token_hash) {
      return { ok: false, code: "INVALID_APPROVAL_TOKEN" };
    }

    const presentedHash = crypto.createHash("sha256").update(token).digest("hex");
    const expectedBuf = Buffer.from(row.token_hash, "hex");
    const presentedBuf = Buffer.from(presentedHash, "hex");
    if (expectedBuf.length !== presentedBuf.length || !crypto.timingSafeEqual(expectedBuf, presentedBuf)) {
      return { ok: false, code: "INVALID_APPROVAL_TOKEN" };
    }

    const actualReqHash = this.computeRequestHash(canonicalId, args);
    if (row.canonical_id !== canonicalId || row.request_hash !== actualReqHash) {
      return { ok: false, code: "APPROVAL_PAYLOAD_MISMATCH" };
    }

    this.db
      .prepare("UPDATE pending_approvals SET status = 'CONSUMED' WHERE approval_key = ?")
      .run(row.approval_key);
    return { ok: true };
  }
}
