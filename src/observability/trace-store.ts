import crypto from "node:crypto";
import fs from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import type { McpRegistry } from "../registry/sqlite-registry.ts";
import type { PolicyEngine } from "../execution/policy-engine.ts";
import type { OperationalMemory } from "../memory/operational-memory.ts";
import type { AgentCoordinator } from "../orchestration/agent-coordinator.ts";
import type { VerificationEngine } from "../verification/verification-engine.ts";
import type { AdaptivePerformanceEngine } from "../performance/adaptive-engine.ts";
import { redactSecrets } from "../security/redactor.ts";

export type TracePhaseName =
  | "request_received"
  | "request_interpretation"
  | "capability_discovery"
  | "candidate_selection"
  | "routing"
  | "tool_invocation"
  | "tool_response"
  | "result_delivery"
  | "verification";

export const TRACE_PHASE_ORDER: TracePhaseName[] = [
  "request_received",
  "request_interpretation",
  "capability_discovery",
  "candidate_selection",
  "routing",
  "tool_invocation",
  "tool_response",
  "result_delivery",
  "verification",
];

export type TracePhaseState =
  | "planned"
  | "started"
  | "completed"
  | "failed"
  | "cancelled"
  | "unavailable";

export type EvidenceSource = "OBSERVED" | "INFERRED_FROM_AUDIT" | "UNAVAILABLE";

export interface TraceEventInput {
  requestId?: string;
  executionId?: string;
  agentId?: string;
  sessionId?: string;
  projectId?: string;
  phase: TracePhaseName;
  state: Exclude<TracePhaseState, "unavailable">;
  summary: string;
  durationMs?: number;
  payload?: Record<string, unknown>;
  createdAt?: string;
}

export interface TraceEventRecord {
  eventId: string;
  requestId: string | null;
  executionId: string | null;
  agentId: string | null;
  sessionId: string | null;
  projectId: string | null;
  phase: TracePhaseName;
  state: Exclude<TracePhaseState, "unavailable">;
  summary: string;
  durationMs: number | null;
  payload: Record<string, unknown>;
  createdAt: string;
}

export interface ReconstructedTracePhase {
  phase: TracePhaseName;
  index: number;
  state: TracePhaseState;
  evidenceSource: EvidenceSource;
  summary: string;
  timestamp: string | null;
  durationMs: number | null;
  eventsCount: number;
  details: Record<string, unknown>;
}

export interface ReconstructedAgentTrace {
  traceKey: string;
  requestId: string | null;
  executionId: string | null;
  agentId: string | null;
  sessionId: string | null;
  projectId: string | null;
  mode: string | null;
  targetSummary: string | null;
  overallStatus: string;
  verificationStatus: string;
  startedAt: string | null;
  updatedAt: string | null;
  totalDurationMs: number;
  invocationsCount: number;
  rawResultBytes: number;
  returnedBytes: number;
  contextReductionPct: number;
  serversTouched: string[];
  phases: ReconstructedTracePhase[];
}

export interface DuplicateCallAnomaly {
  capabilityId: string;
  argsHash: string;
  agentId: string | null;
  sessionId: string | null;
  count: number;
  firstSeenAt: string;
  lastSeenAt: string;
  executionIds: string[];
}

export interface FailureCluster {
  target: string;
  errorCode: string;
  count: number;
  lastErrorMessage: string;
  lastSeenAt: string;
  sampleExecutionId: string;
}

export interface PendingApprovalSummary {
  approvalKey: string;
  executionId: string;
  stepId: string;
  canonicalId: string;
  status: string;
  createdAt: string;
  redactedArguments: unknown;
}

export interface DiagnosticsReport {
  generatedAt: string;
  totals: {
    executions: number;
    completed: number;
    failed: number;
    denied: number;
    pendingConfirmation: number;
    failureRatePct: number;
  };
  latency: {
    sampleCount: number;
    p50Ms: number;
    p95Ms: number;
    p99Ms: number;
    maxMs: number;
  };
  duplicateCalls: DuplicateCallAnomaly[];
  failureClusters: FailureCluster[];
  timeoutsAndRetries: Array<{
    executionId: string;
    target: string;
    kind: "timeout" | "retry" | "concurrency";
    detail: string;
    timestamp: string;
  }>;
  pendingApprovals: PendingApprovalSummary[];
  memoryHealth: {
    hostRssMb: number;
    heapUsedMb: number;
  };
}

export interface WorkspaceOverview {
  generatedAt: string;
  activeProfile: string;
  enabledServers: string[];
  enabledServersCount: number;
  totalRegisteredServers: number;
  connectedServersCount: number | null;
  totalIndexedCapabilities: number;
  enabledProfileCapabilities: number;
  executionsSummary: {
    total: number;
    running: number;
    completed: number;
    failed: number;
    denied: number;
    pendingConfirmation: number;
    avgContextReductionPct: number;
    totalPayloadBytesSaved: number;
  };
  activeAgentsCount: number;
  activeSessionsCount: number;
  pendingApprovalsCount: number;
  snippetsCount: number;
  operationalMemoryCount: number;
  recentExecutions: Array<{
    executionId: string;
    requestId: string | null;
    mode: string;
    status: string;
    targetSummary: string;
    durationMs: number;
    invocationsCount: number;
    contextReductionPct: number;
    verificationStatus: string;
    agentId: string | null;
    sessionId: string | null;
    createdAt: string;
  }>;
}

export interface RoutingDecisionRecord {
  id: string;
  source: "trace_event" | "rizzo_log";
  timestamp: string;
  requestId: string | null;
  agentId: string | null;
  task: string;
  primaryDomain: string | null;
  strategy: string;
  ecosystemMandate: string | null;
  selectedTools: string[];
  selectedSkills: string[];
  excludedOrBlocked: Array<{ id: string; reason: string }>;
  rizzoUsed: boolean;
  escalatedToLlm: boolean;
  latencyMs: number;
}

export interface AgentActivityRecord {
  agentId: string;
  sessions: string[];
  lastSeenAt: string;
  totalExecutions: number;
  completedExecutions: number;
  failedExecutions: number;
  pendingExecutions: number;
  recentTargets: string[];
}

export interface ContextEngineeringSnapshot {
  generatedAt: string;
  schemaEconomy: {
    indexedCapabilities: number;
    estimatedFullCatalogTokens: number;
    exposedGatewayTools: number;
    eagerGatewayTokensEst: null;
    staticSchemaReductionPct: null;
  };
  payloadEconomy: {
    totalRawBytes: number;
    totalReturnedBytes: number;
    payloadReductionPct: number;
  };
  reusableSnippets: Array<{
    id: string;
    name: string;
    source: string;
    runs: number;
    successRate: number;
    requiredServers: string[];
  }>;
  toolKnowledge: Array<{
    canonicalId: string;
    runs: number;
    reliabilityRate: number;
    failures: number;
    recentCauses: string[];
  }>;
  sharedContextEntries: Array<{
    namespace: string;
    key: string;
    updatedByAgent: string;
    updatedAt: string;
  }>;
  pendingApprovals: PendingApprovalSummary[];
}

export interface AuditTimelineEntry {
  timestamp: string;
  source: "audit_log" | "execution_db" | "rizzo_decision" | "approval";
  executionId: string | null;
  requestId: string | null;
  agentId: string | null;
  mode: string;
  target: string;
  status: string;
  durationMs: number | null;
  summary: string;
  details: Record<string, unknown>;
}

export const MAX_TRACE_EVENTS = 2500;

function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function computePct(rawBytes: number, returnedBytes: number): number {
  if (rawBytes <= 0 || returnedBytes >= rawBytes) return 0;
  return Number((((rawBytes - returnedBytes) / rawBytes) * 100).toFixed(2));
}

function percentile(sortedAsc: number[], p: number): number {
  if (sortedAsc.length === 0) return 0;
  const idx = Math.min(
    sortedAsc.length - 1,
    Math.max(0, Math.ceil((p / 100) * sortedAsc.length) - 1),
  );
  return Math.round(sortedAsc[idx] * 100) / 100;
}

function stableArgsHash(value: unknown): string {
  const norm = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(norm);
    if (v && typeof v === "object") {
      const entries = Object.entries(v as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b));
      return Object.fromEntries(entries.map(([k, val]) => [k, norm(val)]));
    }
    return v;
  };
  return crypto.createHash("sha256").update(JSON.stringify(norm(value ?? {}))).digest("hex").slice(0, 12);
}

export interface AgentTraceStoreDeps {
  db: DatabaseSync;
  registry: McpRegistry;
  policyEngine?: PolicyEngine;
  operationalMemory?: OperationalMemory;
  agentCoordinator?: AgentCoordinator;
  verificationEngine?: VerificationEngine;
  adaptiveEngine?: AdaptivePerformanceEngine;
  auditLogPath?: string;
  rizzoDecisionLogPath?: string;
  getActiveProfile: () => string;
  getEnabledServers: () => Set<string>;
  isServerConnected?: (serverId: string) => boolean;
}

export class AgentTraceStore {
  private readonly db: DatabaseSync;
  private readonly registry: McpRegistry;
  private readonly auditLogPath?: string;
  private readonly rizzoDecisionLogPath?: string;
  private readonly getActiveProfile: () => string;
  private readonly getEnabledServers: () => Set<string>;
  private readonly isServerConnected?: (serverId: string) => boolean;
  private readonly verificationEngine?: VerificationEngine;
  private insertCounter = 0;

  constructor(deps: AgentTraceStoreDeps) {
    this.db = deps.db;
    this.registry = deps.registry;
    this.auditLogPath = deps.auditLogPath;
    this.rizzoDecisionLogPath = deps.rizzoDecisionLogPath;
    this.getActiveProfile = deps.getActiveProfile;
    this.getEnabledServers = deps.getEnabledServers;
    this.isServerConnected = deps.isServerConnected;
    this.verificationEngine = deps.verificationEngine;
    this.ensureSchema();
  }

  private ensureSchema(): void {
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS trace_events (
        event_id TEXT PRIMARY KEY,
        request_id TEXT,
        execution_id TEXT,
        agent_id TEXT,
        session_id TEXT,
        project_id TEXT,
        phase TEXT NOT NULL,
        state TEXT NOT NULL,
        summary TEXT NOT NULL,
        duration_ms REAL,
        payload_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_trace_events_exec ON trace_events(execution_id, created_at ASC);
      CREATE INDEX IF NOT EXISTS idx_trace_events_req ON trace_events(request_id, created_at ASC);
      CREATE INDEX IF NOT EXISTS idx_trace_events_time ON trace_events(created_at DESC);
    `);
  }

  private tableExists(tableName: string): boolean {
    const row = this.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(tableName) as { name: string } | undefined;
    return Boolean(row);
  }

  private tableHasColumn(tableName: string, colName: string): boolean {
    if (!this.tableExists(tableName)) return false;
    const cols = this.db.prepare(`PRAGMA table_info(${tableName})`).all() as Array<{ name: string }>;
    return cols.some((c) => c.name === colName);
  }

  recordEvent(input: TraceEventInput): TraceEventRecord | null {
    try {
      const eventId = `tev_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
      const createdAt = input.createdAt ?? new Date().toISOString();
      const redactedPayload = (redactSecrets(input.payload ?? {}) ?? {}) as Record<string, unknown>;
      const redactedSummary = String(redactSecrets(input.summary) ?? input.summary);

      this.db
        .prepare(
          `INSERT INTO trace_events (
            event_id, request_id, execution_id, agent_id, session_id, project_id,
            phase, state, summary, duration_ms, payload_json, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          eventId,
          input.requestId ?? null,
          input.executionId ?? null,
          input.agentId ?? null,
          input.sessionId ?? null,
          input.projectId ?? null,
          input.phase,
          input.state,
          redactedSummary,
          input.durationMs ?? null,
          JSON.stringify(redactedPayload),
          createdAt,
        );

      this.insertCounter += 1;
      if (this.insertCounter % 100 === 0) {
        this.pruneEvents(MAX_TRACE_EVENTS);
      }

      return {
        eventId,
        requestId: input.requestId ?? null,
        executionId: input.executionId ?? null,
        agentId: input.agentId ?? null,
        sessionId: input.sessionId ?? null,
        projectId: input.projectId ?? null,
        phase: input.phase,
        state: input.state,
        summary: redactedSummary,
        durationMs: input.durationMs ?? null,
        payload: redactedPayload,
        createdAt,
      };
    } catch {
      // Never block agent tool execution if observability write encounters contention
      return null;
    }
  }

  pruneEvents(keepRows = MAX_TRACE_EVENTS): number {
    const res = this.db
      .prepare(
        `DELETE FROM trace_events
         WHERE event_id NOT IN (
           SELECT event_id FROM trace_events ORDER BY created_at DESC, rowid DESC LIMIT ?
         )`,
      )
      .run(keepRows);
    return Number(res.changes ?? 0);
  }

  private mapEventRow(row: Record<string, unknown>): TraceEventRecord {
    return {
      eventId: String(row.event_id),
      requestId: row.request_id ? String(row.request_id) : null,
      executionId: row.execution_id ? String(row.execution_id) : null,
      agentId: row.agent_id ? String(row.agent_id) : null,
      sessionId: row.session_id ? String(row.session_id) : null,
      projectId: row.project_id ? String(row.project_id) : null,
      phase: String(row.phase) as TracePhaseName,
      state: String(row.state) as Exclude<TracePhaseState, "unavailable">,
      summary: String(row.summary),
      durationMs: typeof row.duration_ms === "number" ? row.duration_ms : null,
      payload: safeJsonParse<Record<string, unknown>>(
        typeof row.payload_json === "string" ? row.payload_json : null,
        {},
      ),
      createdAt: String(row.created_at),
    };
  }

  private readJsonlTail(filePath: string | undefined, maxLines = 250): Array<Record<string, unknown>> {
    if (!filePath || !fs.existsSync(filePath)) return [];
    try {
      const stat = fs.statSync(filePath);
      if (stat.size === 0) return [];
      const readBytes = Math.min(stat.size, 256 * 1024);
      const fd = fs.openSync(filePath, "r");
      try {
        const buf = Buffer.alloc(readBytes);
        fs.readSync(fd, buf, 0, readBytes, stat.size - readBytes);
        const text = buf.toString("utf-8");
        const rawLines = text.split(/\r?\n/).filter((l) => l.trim().startsWith("{"));
        const slice = rawLines.slice(-maxLines);
        const out: Array<Record<string, unknown>> = [];
        for (const line of slice) {
          try {
            const parsed = JSON.parse(line) as unknown;
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
              out.push(redactSecrets(parsed) as Record<string, unknown>);
            }
          } catch {
            // Skip partial first line when reading from byte offset
          }
        }
        return out;
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      return [];
    }
  }

  reconstructTrace(executionOrRequestId: string): ReconstructedAgentTrace | null {
    const hasReqCol = this.tableHasColumn("executions", "request_id");
    let execRow: Record<string, unknown> | undefined;

    if (this.tableExists("executions")) {
      execRow = this.db
        .prepare(
          hasReqCol
            ? "SELECT * FROM executions WHERE execution_id = ? OR request_id = ? ORDER BY created_at DESC LIMIT 1"
            : "SELECT * FROM executions WHERE execution_id = ? ORDER BY created_at DESC LIMIT 1",
        )
        .get(...(hasReqCol ? [executionOrRequestId, executionOrRequestId] : [executionOrRequestId])) as
        | Record<string, unknown>
        | undefined;
    }

    let eventsRows = this.db
      .prepare(
        `SELECT * FROM trace_events
         WHERE execution_id = ? OR request_id = ?
         ORDER BY created_at ASC, rowid ASC`,
      )
      .all(executionOrRequestId, executionOrRequestId) as Array<Record<string, unknown>>;

    let requestId: string | null =
      (execRow && hasReqCol && execRow.request_id ? String(execRow.request_id) : null) ??
      (eventsRows.find((r) => r.request_id)?.request_id
        ? String(eventsRows.find((r) => r.request_id)!.request_id)
        : null);

    let executionId: string | null =
      (execRow?.execution_id ? String(execRow.execution_id) : null) ??
      (eventsRows.find((r) => r.execution_id)?.execution_id
        ? String(eventsRows.find((r) => r.execution_id)!.execution_id)
        : null);

    if (requestId && executionId) {
      eventsRows = this.db
        .prepare(
          `SELECT * FROM trace_events
           WHERE execution_id = ? OR request_id = ?
           ORDER BY created_at ASC, rowid ASC`,
        )
        .all(executionId, requestId) as Array<Record<string, unknown>>;
    } else if (!execRow && executionId && this.tableExists("executions")) {
      execRow = this.db
        .prepare("SELECT * FROM executions WHERE execution_id = ? LIMIT 1")
        .get(executionId) as Record<string, unknown> | undefined;
    }

    if (!execRow && eventsRows.length === 0) {
      return null;
    }

    const events = eventsRows.map((r) => this.mapEventRow(r));
    const eventsByPhase = new Map<TracePhaseName, TraceEventRecord[]>();
    for (const ev of events) {
      const list = eventsByPhase.get(ev.phase) ?? [];
      list.push(ev);
      eventsByPhase.set(ev.phase, list);
    }

    const auditEntries = executionId
      ? this.readJsonlTail(this.auditLogPath, 400).filter(
          (a) => a.executionId === executionId || a.parentExecutionId === executionId,
        )
      : [];

    const verRecord =
      executionId && this.verificationEngine
        ? this.verificationEngine.getVerificationRecord(executionId)
        : null;

    const agentId =
      (execRow?.agent_id ? String(execRow.agent_id) : null) ??
      events.find((e) => e.agentId)?.agentId ??
      null;
    const sessionId =
      (execRow?.session_id ? String(execRow.session_id) : null) ??
      events.find((e) => e.sessionId)?.sessionId ??
      null;
    const projectId =
      (execRow?.project_id ? String(execRow.project_id) : null) ??
      events.find((e) => e.projectId)?.projectId ??
      null;

    const overallStatus = execRow?.status
      ? String(execRow.status)
      : events.some((e) => e.state === "failed")
        ? "FAILED"
        : "OBSERVED_PARTIAL";

    const verificationStatus =
      verRecord?.verificationStatus ??
      (execRow?.verification_status ? String(execRow.verification_status) : "unverified");

    const rawBytes = typeof execRow?.raw_result_bytes === "number" ? execRow.raw_result_bytes : 0;
    const retBytes = typeof execRow?.returned_bytes === "number" ? execRow.returned_bytes : 0;
    const serversTouched = execRow?.servers_touched_json
      ? safeJsonParse<string[]>(String(execRow.servers_touched_json), [])
      : [];

    const phases: ReconstructedTracePhase[] = TRACE_PHASE_ORDER.map((phase, idx) => {
      const phaseEvents = (eventsByPhase.get(phase) ?? []).filter(
        // Historical router events recorded persistence, not delivery to the caller.
        (event) => phase !== "result_delivery" || event.payload.deliveryConfirmed === true,
      );
      if (phaseEvents.length > 0) {
        const latest = phaseEvents[phaseEvents.length - 1];
        const totalPhaseMs = phaseEvents.reduce((acc, item) => acc + (item.durationMs ?? 0), 0);
        return {
          phase,
          index: idx + 1,
          state: latest.state,
          evidenceSource: "OBSERVED",
          summary: latest.summary,
          timestamp: latest.createdAt,
          durationMs: latest.durationMs ?? (totalPhaseMs > 0 ? totalPhaseMs : null),
          eventsCount: phaseEvents.length,
          details: latest.payload,
        };
      }

      // Honest fallback from persisted execution/audit/verification records when trace_events were not emitted (e.g. historical runs)
      if (execRow) {
        const execStatus = String(execRow.status);
        const mappedState: TracePhaseState =
          execStatus === "COMPLETED"
            ? "completed"
            : execStatus === "FAILED" || execStatus === "DENIED"
              ? "failed"
              : execStatus === "PENDING_CONFIRMATION"
                ? "planned"
                : "started";

        if (phase === "tool_invocation" && auditEntries.length > 0) {
          const dispatches = auditEntries.filter((a) => a.mode === "tool-dispatch" || a.capabilityId);
          if (dispatches.length > 0) {
            return {
              phase,
              index: idx + 1,
              state: mappedState,
              evidenceSource: "INFERRED_FROM_AUDIT",
              summary: `Audit log recorded ${dispatches.length} tool dispatch(es)`,
              timestamp: String(dispatches[0].timestamp ?? execRow.created_at),
              durationMs: typeof dispatches[0].durationMs === "number" ? dispatches[0].durationMs : null,
              eventsCount: dispatches.length,
              details: {
                capabilities: dispatches.map((d) => d.capabilityId).filter(Boolean),
              },
            };
          }
        }

        if (phase === "verification" && verRecord) {
          return {
            phase,
            index: idx + 1,
            state:
              verRecord.verificationStatus === "verified"
                ? "completed"
                : verRecord.verificationStatus === "failed"
                  ? "failed"
                  : "started",
            evidenceSource: "OBSERVED",
            summary: `Verification ${verRecord.verificationStatus} (${verRecord.assertions.length} assertions)`,
            timestamp: verRecord.checkedAt,
            durationMs: null,
            eventsCount: 1,
            details: {
              verificationStatus: verRecord.verificationStatus,
              assertionsCount: verRecord.assertions.length,
            },
          };
        }
      }

      return {
        phase,
        index: idx + 1,
        state: "unavailable",
        evidenceSource: "UNAVAILABLE",
        summary: phase === "result_delivery" ? "No caller delivery confirmation recorded" : "No runtime event recorded for this phase",
        timestamp: null,
        durationMs: null,
        eventsCount: 0,
        details: {},
      };
    });

    return {
      traceKey: executionId ?? requestId ?? executionOrRequestId,
      requestId,
      executionId,
      agentId,
      sessionId,
      projectId,
      mode: execRow?.mode ? String(execRow.mode) : null,
      targetSummary: execRow?.target_summary ? String(execRow.target_summary) : null,
      overallStatus,
      verificationStatus,
      startedAt:
        (execRow?.created_at ? String(execRow.created_at) : null) ??
        (events[0]?.createdAt ?? null),
      updatedAt:
        (execRow?.updated_at ? String(execRow.updated_at) : null) ??
        (events[events.length - 1]?.createdAt ?? null),
      totalDurationMs:
        typeof execRow?.duration_ms === "number"
          ? execRow.duration_ms
          : events.reduce((acc, e) => acc + (e.durationMs ?? 0), 0),
      invocationsCount:
        typeof execRow?.invocations_count === "number" ? execRow.invocations_count : 0,
      rawResultBytes: rawBytes,
      returnedBytes: retBytes,
      contextReductionPct: computePct(rawBytes, retBytes),
      serversTouched,
      phases,
    };
  }

  listTraces(opts?: {
    limit?: number;
    agentId?: string;
    sessionId?: string;
    status?: string;
  }): ReconstructedAgentTrace[] {
    const limit = Math.min(Math.max(opts?.limit ?? 15, 1), 50);
    const keys: string[] = [];
    const seen = new Set<string>();

    if (this.tableExists("executions")) {
      const where: string[] = [];
      const params: Array<string | number> = [];
      if (opts?.agentId) {
        where.push("agent_id = ?");
        params.push(opts.agentId);
      }
      if (opts?.sessionId) {
        where.push("session_id = ?");
        params.push(opts.sessionId);
      }
      if (opts?.status) {
        where.push("status = ?");
        params.push(opts.status);
      }
      const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
      const rows = this.db
        .prepare(`SELECT execution_id FROM executions ${whereSql} ORDER BY created_at DESC LIMIT ?`)
        .all(...params, limit) as Array<{ execution_id: string }>;
      for (const r of rows) {
        if (!seen.has(r.execution_id)) {
          seen.add(r.execution_id);
          keys.push(r.execution_id);
        }
      }
    }

    if (keys.length < limit) {
      const reqRows = this.db
        .prepare(
          `SELECT DISTINCT COALESCE(execution_id, request_id) AS k, MAX(created_at) AS latest
           FROM trace_events
           WHERE COALESCE(execution_id, request_id) IS NOT NULL
           GROUP BY k
           ORDER BY latest DESC
           LIMIT ?`,
        )
        .all(limit) as Array<{ k: string }>;
      for (const r of reqRows) {
        if (r.k && !seen.has(r.k) && keys.length < limit) {
          seen.add(r.k);
          keys.push(r.k);
        }
      }
    }

    const traces: ReconstructedAgentTrace[] = [];
    for (const k of keys) {
      const t = this.reconstructTrace(k);
      if (!t) continue;
      if (opts?.agentId && t.agentId !== opts.agentId) continue;
      if (opts?.sessionId && t.sessionId !== opts.sessionId) continue;
      if (opts?.status && t.overallStatus !== opts.status) continue;
      traces.push(t);
    }
    return traces;
  }

  getPendingApprovals(limit = 25): PendingApprovalSummary[] {
    if (!this.tableExists("pending_approvals")) return [];
    const rows = this.db
      .prepare(
        `SELECT approval_key, execution_id, step_id, canonical_id, redacted_args_json, status, created_at
         FROM pending_approvals
         WHERE status = 'PENDING'
         ORDER BY created_at DESC
         LIMIT ?`,
      )
      .all(limit) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      approvalKey: String(r.approval_key),
      executionId: String(r.execution_id),
      stepId: String(r.step_id ?? ""),
      canonicalId: String(r.canonical_id),
      status: String(r.status),
      createdAt: String(r.created_at),
      redactedArguments: safeJsonParse(String(r.redacted_args_json ?? "{}"), {}),
    }));
  }

  getWorkspaceOverview(recentLimit = 12): WorkspaceOverview {
    const enabledSet = this.getEnabledServers();
    const servers = this.registry.listServers();
    const caps = this.registry.listCapabilities({ includeCold: true });
    const enabledCaps = caps.filter((c) => enabledSet.has(c.derived.serverId));
    const isConnected = this.isServerConnected;
    const connectedCount = isConnected ? servers.filter((s) => isConnected(s.serverId)).length : null;

    let totalExec = 0;
    let running = 0;
    let completed = 0;
    let failed = 0;
    let denied = 0;
    let pendingConf = 0;
    let sumRaw = 0;
    let sumRet = 0;
    const recentExecutions: WorkspaceOverview["recentExecutions"] = [];

    const hasReqCol = this.tableHasColumn("executions", "request_id");
    if (this.tableExists("executions")) {
      const aggRows = this.db
        .prepare(
          `SELECT status, COUNT(*) AS cnt, COALESCE(SUM(raw_result_bytes), 0) AS raw_b, COALESCE(SUM(returned_bytes), 0) AS ret_b
           FROM executions GROUP BY status`,
        )
        .all() as Array<{ status: string; cnt: number; raw_b: number; ret_b: number }>;
      for (const r of aggRows) {
        totalExec += r.cnt;
        sumRaw += r.raw_b;
        sumRet += r.ret_b;
        if (r.status === "RUNNING") running += r.cnt;
        else if (r.status === "COMPLETED") completed += r.cnt;
        else if (r.status === "FAILED") failed += r.cnt;
        else if (r.status === "DENIED") denied += r.cnt;
        else if (r.status === "PENDING_CONFIRMATION") pendingConf += r.cnt;
      }

      const recRows = this.db
        .prepare(`SELECT * FROM executions ORDER BY created_at DESC LIMIT ?`)
        .all(recentLimit) as Array<Record<string, unknown>>;
      for (const r of recRows) {
        const rawB = typeof r.raw_result_bytes === "number" ? r.raw_result_bytes : 0;
        const retB = typeof r.returned_bytes === "number" ? r.returned_bytes : 0;
        recentExecutions.push({
          executionId: String(r.execution_id),
          requestId: hasReqCol && r.request_id ? String(r.request_id) : null,
          mode: String(r.mode),
          status: String(r.status),
          targetSummary: String(r.target_summary),
          durationMs: typeof r.duration_ms === "number" ? r.duration_ms : 0,
          invocationsCount: typeof r.invocations_count === "number" ? r.invocations_count : 0,
          contextReductionPct: computePct(rawB, retB),
          verificationStatus: r.verification_status ? String(r.verification_status) : "unverified",
          agentId: r.agent_id ? String(r.agent_id) : null,
          sessionId: r.session_id ? String(r.session_id) : null,
          createdAt: String(r.created_at),
        });
      }
    }

    let activeAgentsCount = 0;
    let activeSessionsCount = 0;
    if (this.tableExists("agent_sessions")) {
      const sRow = this.db
        .prepare("SELECT COUNT(DISTINCT agent_id) AS a, COUNT(DISTINCT session_id) AS s FROM agent_sessions")
        .get() as { a: number; s: number };
      activeAgentsCount = sRow.a;
      activeSessionsCount = sRow.s;
    }
    if (activeAgentsCount === 0 && this.tableExists("executions")) {
      const eRow = this.db
        .prepare(
          "SELECT COUNT(DISTINCT agent_id) AS a, COUNT(DISTINCT session_id) AS s FROM executions WHERE agent_id IS NOT NULL",
        )
        .get() as { a: number; s: number };
      activeAgentsCount = eRow.a;
      activeSessionsCount = eRow.s;
    }

    const snippetsCount = this.tableExists("snippets")
      ? ((this.db.prepare("SELECT COUNT(*) AS c FROM snippets").get() as { c: number }).c ?? 0)
      : 0;

    let memCount = 0;
    for (const tbl of ["workflow_memory", "tool_knowledge", "failure_memory"]) {
      if (this.tableExists(tbl)) {
        memCount += (this.db.prepare(`SELECT COUNT(*) AS c FROM ${tbl}`).get() as { c: number }).c ?? 0;
      }
    }

    const pendingApprovalsCount = this.getPendingApprovals(100).length;

    return {
      generatedAt: new Date().toISOString(),
      activeProfile: this.getActiveProfile(),
      enabledServers: Array.from(enabledSet).sort(),
      enabledServersCount: enabledSet.size,
      totalRegisteredServers: servers.length,
      connectedServersCount: connectedCount,
      totalIndexedCapabilities: caps.length,
      enabledProfileCapabilities: enabledCaps.length,
      executionsSummary: {
        total: totalExec,
        running,
        completed,
        failed,
        denied,
        pendingConfirmation: pendingConf,
        avgContextReductionPct: computePct(sumRaw, sumRet),
        totalPayloadBytesSaved: Math.max(0, sumRaw - sumRet),
      },
      activeAgentsCount,
      activeSessionsCount,
      pendingApprovalsCount,
      snippetsCount,
      operationalMemoryCount: memCount,
      recentExecutions,
    };
  }

  getAgentsActivity(limit = 30): AgentActivityRecord[] {
    const map = new Map<
      string,
      {
        sessions: Set<string>;
        lastSeenAt: string;
        total: number;
        completed: number;
        failed: number;
        pending: number;
        targets: string[];
      }
    >();

    const ensure = (agentId: string, ts: string) => {
      let rec = map.get(agentId);
      if (!rec) {
        rec = {
          sessions: new Set(),
          lastSeenAt: ts,
          total: 0,
          completed: 0,
          failed: 0,
          pending: 0,
          targets: [],
        };
        map.set(agentId, rec);
      }
      if (ts > rec.lastSeenAt) rec.lastSeenAt = ts;
      return rec;
    };

    if (this.tableExists("agent_sessions")) {
      const sRows = this.db
        .prepare("SELECT session_id, agent_id, updated_at FROM agent_sessions ORDER BY updated_at DESC LIMIT 200")
        .all() as Array<{ session_id: string; agent_id: string; updated_at: string }>;
      for (const r of sRows) {
        const rec = ensure(r.agent_id || "anonymous", r.updated_at || "");
        if (r.session_id) rec.sessions.add(r.session_id);
      }
    }

    if (this.tableExists("executions")) {
      const eRows = this.db
        .prepare("SELECT agent_id, session_id, status, target_summary, updated_at FROM executions ORDER BY created_at DESC LIMIT 200")
        .all() as Array<Record<string, unknown>>;
      for (const r of eRows) {
        const aid = r.agent_id ? String(r.agent_id) : "unattributed_host";
        const rec = ensure(aid, String(r.updated_at ?? ""));
        if (r.session_id) rec.sessions.add(String(r.session_id));
        rec.total += 1;
        const st = String(r.status);
        if (st === "COMPLETED") rec.completed += 1;
        else if (st === "FAILED" || st === "DENIED") rec.failed += 1;
        else rec.pending += 1;
        const tgt = String(r.target_summary ?? "");
        if (tgt && !rec.targets.includes(tgt) && rec.targets.length < 5) {
          rec.targets.push(tgt);
        }
      }
    }

    return Array.from(map.entries())
      .map(([agentId, v]) => ({
        agentId,
        sessions: Array.from(v.sessions).slice(0, 8),
        lastSeenAt: v.lastSeenAt,
        totalExecutions: v.total,
        completedExecutions: v.completed,
        failedExecutions: v.failed,
        pendingExecutions: v.pending,
        recentTargets: v.targets,
      }))
      .sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt))
      .slice(0, limit);
  }

  getRoutingDecisions(limit = 25): RoutingDecisionRecord[] {
    const out: RoutingDecisionRecord[] = [];

    const rows = this.db
      .prepare(
        `SELECT * FROM trace_events
         WHERE phase = 'routing'
         ORDER BY created_at DESC
         LIMIT ?`,
      )
      .all(limit) as Array<Record<string, unknown>>;

    for (const r of rows) {
      const ev = this.mapEventRow(r);
      const p = ev.payload;
      out.push({
        id: ev.eventId,
        source: "trace_event",
        timestamp: ev.createdAt,
        requestId: ev.requestId,
        agentId: ev.agentId,
        task: typeof p.task === "string" ? p.task : ev.summary,
        primaryDomain: typeof p.primaryDomain === "string" ? p.primaryDomain : null,
        strategy: typeof p.strategy === "string" ? p.strategy : "direct",
        ecosystemMandate:
          p.ecosystemMandate && typeof p.ecosystemMandate === "object"
            ? String((p.ecosystemMandate as Record<string, unknown>).routerTool ?? (p.ecosystemMandate as Record<string, unknown>).id ?? "")
            : typeof p.ecosystemMandate === "string"
              ? p.ecosystemMandate
              : null,
        selectedTools: Array.isArray(p.selectedTools) ? p.selectedTools.map(String) : [],
        selectedSkills: Array.isArray(p.selectedSkills) ? p.selectedSkills.map(String) : [],
        excludedOrBlocked: Array.isArray(p.blockedCapabilities)
          ? (p.blockedCapabilities as Array<Record<string, unknown>>).map((b) => ({
              id: String(b.id ?? ""),
              reason: String(b.reason ?? "blocked"),
            }))
          : [],
        rizzoUsed: Boolean(p.rizzoUsed),
        escalatedToLlm: Boolean(p.escalatedToLlm),
        latencyMs: ev.durationMs ?? 0,
      });
    }

    const rizzoLines = this.readJsonlTail(this.rizzoDecisionLogPath, limit);
    for (const item of rizzoLines.reverse()) {
      if (out.length >= limit) break;
      const id = typeof item.decisionLogId === "string" ? item.decisionLogId : `rizzo_${out.length}`;
      if (out.some((o) => o.id === id)) continue;
      const blocked = Array.isArray(item.blockedByAvailability)
        ? (item.blockedByAvailability as Array<Record<string, unknown>>).map((b) => ({
            id: String(b.id ?? ""),
            reason: String(b.reason ?? "blocked_by_availability"),
          }))
        : [];
      const excluded = Array.isArray(item.excludedCapabilities)
        ? (item.excludedCapabilities as unknown[]).slice(0, 6).map((e) => ({
            id: String(e),
            reason: "below_activation_threshold",
          }))
        : [];
      out.push({
        id,
        source: "rizzo_log",
        timestamp: typeof item.ts === "string" ? item.ts : "",
        requestId: null,
        agentId: null,
        task: typeof item.task === "string" ? item.task : "",
        primaryDomain: typeof item.primaryDomain === "string" ? item.primaryDomain : null,
        strategy: typeof item.strategy === "string" ? item.strategy : "unknown",
        ecosystemMandate: null,
        selectedTools: Array.isArray(item.selectedServers) ? item.selectedServers.map(String) : [],
        selectedSkills: Array.isArray(item.selectedSkills) ? item.selectedSkills.map(String) : [],
        excludedOrBlocked: [...blocked, ...excluded],
        rizzoUsed: true,
        escalatedToLlm: Boolean(item.escalateToLlm),
        latencyMs: typeof item.latencyMs === "number" ? item.latencyMs : 0,
      });
    }

    return out.sort((a, b) => b.timestamp.localeCompare(a.timestamp)).slice(0, limit);
  }

  getDiagnosticsReport(opts?: { duplicateWindowMs?: number; limit?: number }): DiagnosticsReport {
    const duplicateWindowMs = opts?.duplicateWindowMs ?? 120_000;
    const limit = opts?.limit ?? 20;

    let total = 0;
    let completed = 0;
    let failed = 0;
    let denied = 0;
    let pendingConfirmation = 0;
    const durations: number[] = [];
    const clusterMap = new Map<string, FailureCluster>();
    const timeoutsAndRetries: DiagnosticsReport["timeoutsAndRetries"] = [];

    if (this.tableExists("executions")) {
      const rows = this.db
        .prepare("SELECT * FROM executions ORDER BY created_at DESC LIMIT 200")
        .all() as Array<Record<string, unknown>>;

      for (const r of rows) {
        total += 1;
        const st = String(r.status);
        const dur = typeof r.duration_ms === "number" ? r.duration_ms : 0;
        if (dur > 0) durations.push(dur);

        if (st === "COMPLETED") completed += 1;
        else if (st === "FAILED") failed += 1;
        else if (st === "DENIED") denied += 1;
        else if (st === "PENDING_CONFIRMATION") pendingConfirmation += 1;

        if (st === "FAILED" || st === "DENIED") {
          const code = r.error_code ? String(r.error_code) : "UNKNOWN_ERROR";
          const target = String(r.target_summary ?? "unknown");
          const msg = r.error_message ? String(r.error_message) : st;
          const key = `${target}::${code}`;
          const existing = clusterMap.get(key);
          if (existing) {
            existing.count += 1;
          } else {
            clusterMap.set(key, {
              target,
              errorCode: code,
              count: 1,
              lastErrorMessage: msg.slice(0, 180),
              lastSeenAt: String(r.created_at),
              sampleExecutionId: String(r.execution_id),
            });
          }

          const lower = `${code} ${msg}`.toLowerCase();
          if (lower.includes("timeout") || lower.includes("timed out") || lower.includes("abort")) {
            timeoutsAndRetries.push({
              executionId: String(r.execution_id),
              target,
              kind: "timeout",
              detail: `${code}: ${msg.slice(0, 120)}`,
              timestamp: String(r.created_at),
            });
          } else if (lower.includes("lock") || lower.includes("quota") || lower.includes("rate_limit") || lower.includes("ownership")) {
            timeoutsAndRetries.push({
              executionId: String(r.execution_id),
              target,
              kind: "concurrency",
              detail: `${code}: ${msg.slice(0, 120)}`,
              timestamp: String(r.created_at),
            });
          }
        }
      }
    }

    // Duplicate call detection from invocation trace events + audit log dispatches
    const dupGroups = new Map<
      string,
      {
        capabilityId: string;
        argsHash: string;
        agentId: string | null;
        sessionId: string | null;
        timestamps: number[];
        isoTimes: string[];
        executionIds: string[];
      }
    >();

    const invEvents = this.db
      .prepare(
        `SELECT * FROM trace_events
         WHERE phase = 'tool_invocation' AND state = 'started'
         ORDER BY created_at DESC LIMIT 300`,
      )
      .all() as Array<Record<string, unknown>>;

    if (invEvents.length > 0) {
      for (const row of invEvents) {
        const ev = this.mapEventRow(row);
        const capId = typeof ev.payload.capabilityId === "string" ? ev.payload.capabilityId : ev.summary;
        const aHash = typeof ev.payload.argsHash === "string" ? ev.payload.argsHash : stableArgsHash(ev.payload.arguments);
        const key = `${ev.agentId ?? "anon"}::${ev.sessionId ?? "global"}::${capId}::${aHash}`;
        const tsMs = Date.parse(ev.createdAt) || 0;
        let grp = dupGroups.get(key);
        if (!grp) {
          grp = {
            capabilityId: capId,
            argsHash: aHash,
            agentId: ev.agentId,
            sessionId: ev.sessionId,
            timestamps: [],
            isoTimes: [],
            executionIds: [],
          };
          dupGroups.set(key, grp);
        }
        grp.timestamps.push(tsMs);
        grp.isoTimes.push(ev.createdAt);
        if (ev.executionId && !grp.executionIds.includes(ev.executionId)) {
          grp.executionIds.push(ev.executionId);
        }
      }
    } else {
      const auditDispatches = this.readJsonlTail(this.auditLogPath, 300).filter((a) => a.mode === "tool-dispatch" && a.capabilityId);
      for (const a of auditDispatches) {
        const capId = String(a.capabilityId);
        const aHash = stableArgsHash(a.arguments);
        const key = `audit::${capId}::${aHash}`;
        const iso = typeof a.timestamp === "string" ? a.timestamp : "";
        const tsMs = Date.parse(iso) || 0;
        let grp = dupGroups.get(key);
        if (!grp) {
          grp = {
            capabilityId: capId,
            argsHash: aHash,
            agentId: null,
            sessionId: null,
            timestamps: [],
            isoTimes: [],
            executionIds: [],
          };
          dupGroups.set(key, grp);
        }
        grp.timestamps.push(tsMs);
        grp.isoTimes.push(iso);
        if (typeof a.executionId === "string" && !grp.executionIds.includes(a.executionId)) {
          grp.executionIds.push(a.executionId);
        }
      }
    }

    const duplicateCalls: DuplicateCallAnomaly[] = [];
    for (const grp of dupGroups.values()) {
      if (grp.timestamps.length < 2) continue;
      const sortedTs = [...grp.timestamps].sort((a, b) => a - b);
      const span = sortedTs[sortedTs.length - 1] - sortedTs[0];
      if (span <= duplicateWindowMs) {
        const sortedIso = [...grp.isoTimes].sort();
        duplicateCalls.push({
          capabilityId: grp.capabilityId,
          argsHash: grp.argsHash,
          agentId: grp.agentId,
          sessionId: grp.sessionId,
          count: grp.timestamps.length,
          firstSeenAt: sortedIso[0] ?? "",
          lastSeenAt: sortedIso[sortedIso.length - 1] ?? "",
          executionIds: grp.executionIds.slice(0, 6),
        });
      }
    }

    durations.sort((a, b) => a - b);
    const mem = process.memoryUsage();

    return {
      generatedAt: new Date().toISOString(),
      totals: {
        executions: total,
        completed,
        failed,
        denied,
        pendingConfirmation,
        failureRatePct: total > 0 ? Number((((failed + denied) / total) * 100).toFixed(2)) : 0,
      },
      latency: {
        sampleCount: durations.length,
        p50Ms: percentile(durations, 50),
        p95Ms: percentile(durations, 95),
        p99Ms: percentile(durations, 99),
        maxMs: durations.length > 0 ? durations[durations.length - 1] : 0,
      },
      duplicateCalls: duplicateCalls.sort((a, b) => b.count - a.count).slice(0, limit),
      failureClusters: Array.from(clusterMap.values())
        .sort((a, b) => b.count - a.count)
        .slice(0, limit),
      timeoutsAndRetries: timeoutsAndRetries.slice(0, limit),
      pendingApprovals: this.getPendingApprovals(limit),
      memoryHealth: {
        hostRssMb: Number((mem.rss / (1024 * 1024)).toFixed(2)),
        heapUsedMb: Number((mem.heapUsed / (1024 * 1024)).toFixed(2)),
      },
    };
  }

  getContextSnapshot(): ContextEngineeringSnapshot {
    const caps = this.registry.listCapabilities({ includeCold: true });
    const fullTokens = caps.reduce((acc, c) => acc + (c.derived.estimatedTokens || 0), 0);

    let totalRaw = 0;
    let totalRet = 0;
    if (this.tableExists("executions")) {
      const row = this.db
        .prepare(
          "SELECT COALESCE(SUM(raw_result_bytes), 0) AS r, COALESCE(SUM(returned_bytes), 0) AS b FROM executions",
        )
        .get() as { r: number; b: number };
      totalRaw = row.r;
      totalRet = row.b;
    }

    const reusableSnippets: ContextEngineeringSnapshot["reusableSnippets"] = [];
    if (this.tableExists("snippets")) {
      const sRows = this.db
        .prepare(
          "SELECT id, name, source, runs, successes, required_servers_json FROM snippets ORDER BY runs DESC, updated_at DESC LIMIT 20",
        )
        .all() as Array<Record<string, unknown>>;
      for (const r of sRows) {
        const runs = Number(r.runs ?? 0);
        const succ = Number(r.successes ?? 0);
        reusableSnippets.push({
          id: String(r.id),
          name: String(r.name),
          source: String(r.source ?? "auto"),
          runs,
          successRate: runs > 0 ? Number(((succ / runs) * 100).toFixed(1)) : 100,
          requiredServers: safeJsonParse<string[]>(String(r.required_servers_json ?? "[]"), []),
        });
      }
    }

    const toolKnowledge: ContextEngineeringSnapshot["toolKnowledge"] = [];
    if (this.tableExists("tool_knowledge")) {
      const tkRows = this.db
        .prepare(
          "SELECT canonical_id, runs, successes, failures, recent_causes_json FROM tool_knowledge ORDER BY runs DESC LIMIT 20",
        )
        .all() as Array<Record<string, unknown>>;
      for (const r of tkRows) {
        const runs = Number(r.runs ?? 0);
        const succ = Number(r.successes ?? 0);
        toolKnowledge.push({
          canonicalId: String(r.canonical_id),
          runs,
          reliabilityRate: runs > 0 ? Number((succ / runs).toFixed(3)) : 1,
          failures: Number(r.failures ?? 0),
          recentCauses: safeJsonParse<string[]>(String(r.recent_causes_json ?? "[]"), []),
        });
      }
    }

    const sharedContextEntries: ContextEngineeringSnapshot["sharedContextEntries"] = [];
    if (this.tableExists("shared_context")) {
      const scRows = this.db
        .prepare(
          "SELECT namespace, key, owner_agent_id, created_at FROM shared_context ORDER BY created_at DESC LIMIT 20",
        )
        .all() as Array<Record<string, unknown>>;
      for (const r of scRows) {
        const tsRaw = r.created_at;
        const tsIso =
          typeof tsRaw === "number" && Number.isFinite(tsRaw)
            ? new Date(tsRaw).toISOString()
            : String(tsRaw ?? "");
        sharedContextEntries.push({
          namespace: String(r.namespace ?? "default"),
          key: String(r.key ?? ""),
          updatedByAgent: String(r.owner_agent_id ?? "unknown"),
          updatedAt: tsIso,
        });
      }
    }

    return {
      generatedAt: new Date().toISOString(),
      schemaEconomy: {
        indexedCapabilities: caps.length,
        estimatedFullCatalogTokens: fullTokens,
        exposedGatewayTools: 4,
        eagerGatewayTokensEst: null,
        staticSchemaReductionPct: null,
      },
      payloadEconomy: {
        totalRawBytes: totalRaw,
        totalReturnedBytes: totalRet,
        payloadReductionPct: computePct(totalRaw, totalRet),
      },
      reusableSnippets,
      toolKnowledge,
      sharedContextEntries,
      pendingApprovals: this.getPendingApprovals(15),
    };
  }

  getAuditTimeline(limit = 50): AuditTimelineEntry[] {
    const entries: AuditTimelineEntry[] = [];

    for (const a of this.readJsonlTail(this.auditLogPath, limit * 2)) {
      entries.push({
        timestamp: typeof a.timestamp === "string" ? a.timestamp : "",
        source: "audit_log",
        executionId: typeof a.executionId === "string" ? a.executionId : null,
        requestId: typeof a.requestId === "string" ? a.requestId : null,
        agentId: typeof a.agentId === "string" ? a.agentId : null,
        mode: typeof a.mode === "string" ? a.mode : "audit",
        target:
          typeof a.capabilityId === "string"
            ? a.capabilityId
            : Array.isArray(a.serversTouched)
              ? a.serversTouched.join(",")
              : "codemode",
        status: typeof a.status === "string" ? a.status : "RECORDED",
        durationMs: typeof a.durationMs === "number" ? a.durationMs : null,
        summary: `${a.mode ?? "op"} ${a.capabilityId ?? ""} -> ${a.status ?? "OK"}`.trim(),
        details: a,
      });
    }

    for (const p of this.getPendingApprovals(20)) {
      entries.push({
        timestamp: p.createdAt,
        source: "approval",
        executionId: p.executionId,
        requestId: null,
        agentId: null,
        mode: "policy-gate",
        target: p.canonicalId,
        status: p.status,
        durationMs: null,
        summary: `Approval required for ${p.canonicalId} (${p.executionId})`,
        details: { approvalKey: p.approvalKey, stepId: p.stepId, arguments: p.redactedArguments },
      });
    }

    return entries
      .filter((e) => e.timestamp)
      .sort((a, b) => b.timestamp.localeCompare(a.timestamp))
      .slice(0, limit);
  }
}

export function hashArgumentsForTrace(args: unknown): string {
  return stableArgsHash(args);
}
