
import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { redactText } from "../security/redactor.ts";
import { applyGovernorMigrations } from "./migrations.ts";
import type {
  GovernorObservationEvent,
  HostId,
  ObservationMode,
} from "./types.ts";

export interface HostCapabilityInfo {
  hostId: HostId;
  observationMode: ObservationMode;
  supportsNativeHooks: boolean;
  summary: string;
  blindspots: readonly string[];
}

export const HOST_CAPABILITIES: Readonly<Record<HostId, HostCapabilityInfo>> =
  Object.freeze({
    codemode: Object.freeze({
      hostId: "codemode",
      observationMode: "full",
      supportsNativeHooks: false,
      summary: "Full visibility for gateway-routed MCP calls.",
      blindspots: Object.freeze([
        "Host-native tools executed outside the codemode gateway are unseen.",
      ]),
    }),
    antigravity: Object.freeze({
      hostId: "antigravity",
      observationMode: "partial",
      supportsNativeHooks: true,
      summary: "Gateway calls plus optional hook ingest.",
      blindspots: Object.freeze([
        "Native Antigravity tools (read_file, edit_file, write_file) are unseen unless forwarded via hooks.",
      ]),
    }),
    codex: Object.freeze({
      hostId: "codex",
      observationMode: "partial",
      supportsNativeHooks: true,
      summary: "Gateway calls plus optional hook/CLI ingest.",
      blindspots: Object.freeze([
        "Native Codex shell and apply_patch actions are unseen unless forwarded via hooks or CLI ingest.",
      ]),
    }),
    "claude-code": Object.freeze({
      hostId: "claude-code",
      observationMode: "partial",
      supportsNativeHooks: true,
      summary:
        "Ingests Claude Code PostToolUse/UserPromptSubmit/Stop hook JSON alongside gateway calls.",
      blindspots: Object.freeze([
        "Internal model reasoning and unhooked Claude Code tool invocations are unseen.",
      ]),
    }),
    opencode: Object.freeze({
      hostId: "opencode",
      observationMode: "partial",
      supportsNativeHooks: true,
      summary: "Ingests OpenCode hook/event JSON alongside gateway calls.",
      blindspots: Object.freeze([
        "Native OpenCode actions outside configured hooks and gateway calls are unseen.",
      ]),
    }),
    generic: Object.freeze({
      hostId: "generic",
      observationMode: "partial",
      supportsNativeHooks: false,
      summary:
        "Host without native hooks; degrades gracefully with partial visibility.",
      blindspots: Object.freeze([
        "No native host hooks configured; only gateway-routed calls or manually forwarded events are visible.",
      ]),
    }),
  });

export interface ParseHostHookDefaults {
  projectId?: string;
  sessionId?: string;
}

export interface IngestResult {
  accepted: boolean;
  duplicate: boolean;
  event: GovernorObservationEvent;
}

export interface ObservedEventFilter {
  sessionId?: string;
  turnId?: string;
  executionMode?: GovernorObservationEvent["executionMode"];
  hostId?: HostId;
  limit?: number;
}

export interface HostVisibilityEntry {
  count: number;
  observationMode: ObservationMode;
}

export interface HostVisibilityReport {
  projectId: string;
  totalEvents: number;
  overallObservationMode: ObservationMode;
  byHost: Record<string, HostVisibilityEntry>;
  byExecutionMode: Record<string, number>;
  blindspots: string[];
}

const EDIT_TOOL_NAMES = new Set([
  "edit",
  "write",
  "multiedit",
  "notebookedit",
  "edit_file",
  "write_file",
  "apply_patch",
  "str_replace_editor",
]);

const VALID_EXECUTION_MODES = new Set<GovernorObservationEvent["executionMode"]>([
  "single",
  "workflow",
  "code",
  "external_hook",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

function asBoolean(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function safeJsonByteLength(value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string") return Buffer.byteLength(value, "utf8");
  try {
    return Buffer.byteLength(JSON.stringify(value), "utf8");
  } catch {
    return undefined;
  }
}

/**
 * Deterministic fallback event ID for payloads without explicit event/invocation IDs.
 * Hashes the canonicalized raw payload so replaying the identical transport payload
 * yields the same event ID (dedup via INSERT OR IGNORE), while distinct payloads
 * yield distinct IDs. Never invents a random UUID: those are non-deduplicable and
 * silently lose rows on replay.
 */
function computeFallbackEventId(raw: Record<string, unknown>): string {
  const hash = createHash("sha256");
  try {
    hash.update(
      JSON.stringify(raw, (_key, value) =>
        isRecord(value)
          ? Object.keys(value)
              .sort()
              .reduce<Record<string, unknown>>((acc, k) => {
                acc[k] = value[k];
                return acc;
              }, {})
          : value,
      ),
    );
  } catch {
    // Unserializable payload: fall back to an ID that is unique but stable per process.
    hash.update(String(process.pid));
  }
  return `fallback:${hash.digest("hex").slice(0, 32)}`;
}

function normalizeExecutionMode(
  raw: unknown,
  fallback: GovernorObservationEvent["executionMode"],
): GovernorObservationEvent["executionMode"] {
  if (
    typeof raw === "string" &&
    VALID_EXECUTION_MODES.has(raw as GovernorObservationEvent["executionMode"])
  ) {
    return raw as GovernorObservationEvent["executionMode"];
  }
  return fallback;
}

function inferIsEdit(
  explicit: boolean | undefined,
  capabilityId: string | undefined,
): boolean | undefined {
  if (explicit !== undefined) return explicit;
  if (!capabilityId) return undefined;
  const base = capabilityId.includes("__")
    ? capabilityId.slice(capabilityId.indexOf("__") + 2)
    : capabilityId;
  return EDIT_TOOL_NAMES.has(base.toLowerCase());
}

function extractTargetFromInput(input: unknown): string | undefined {
  if (!isRecord(input)) return undefined;
  return (
    asString(input.file_path) ??
    asString(input.path) ??
    asString(input.target) ??
    asString(input.command) ??
    asString(input.cmd)
  );
}

function extractErrorFromResponse(
  raw: Record<string, unknown>,
  toolResponse: unknown,
): string | undefined {
  const direct = asString(raw.errorText) ?? asString(raw.error_text) ?? asString(raw.error);
  if (direct) return direct;
  if (isRecord(toolResponse)) {
    return (
      asString(toolResponse.error) ??
      asString(toolResponse.error_text) ??
      (toolResponse.is_error === true || toolResponse.ok === false
        ? asString(toolResponse.stderr) ?? asString(toolResponse.message)
        : undefined)
    );
  }
  return undefined;
}

function parseClaudeCodePayload(
  raw: Record<string, unknown>,
  defaults?: ParseHostHookDefaults,
): GovernorObservationEvent | null {
  const hookEventName = asString(raw.hook_event_name);
  const toolName = asString(raw.tool_name) ?? asString(raw.capability_id);
  if (!hookEventName && !toolName) {
    return null;
  }

  const sessionId =
    asString(raw.session_id) ??
    asString(raw.sessionId) ??
    defaults?.sessionId ??
    "unknown-session";
  const projectId =
    asString(raw.project_id) ??
    asString(raw.projectId) ??
    defaults?.projectId ??
    "default";
  const invocationId =
    asString(raw.tool_use_id) ??
    asString(raw.invocation_id) ??
    asString(raw.invocationId);
  const eventId =
    asString(raw.event_id) ??
    asString(raw.eventId) ??
    (invocationId ? `claude-code:${sessionId}:${invocationId}` : computeFallbackEventId(raw));

  const toolInput = raw.tool_input;
  const toolResponse = raw.tool_response;

  const rawTarget =
    asString(raw.target) ??
    asString(raw.file_path) ??
    extractTargetFromInput(toolInput);
  const target = rawTarget ? redactText(rawTarget) : undefined;

  const rawError = extractErrorFromResponse(raw, toolResponse);
  const errorText = rawError ? redactText(rawError) : undefined;

  const respIsError =
    isRecord(toolResponse) &&
    (toolResponse.is_error === true || toolResponse.ok === false);
  const ok =
    asBoolean(raw.ok) ??
    (raw.is_error === true || respIsError || Boolean(errorText) ? false : true);

  const capabilityId = toolName ?? hookEventName;
  const serverId =
    asString(raw.server_id) ??
    asString(raw.serverId) ??
    (capabilityId && capabilityId.includes("__")
      ? capabilityId.slice(0, capabilityId.indexOf("__"))
      : undefined);

  return {
    eventId,
    hostId: "claude-code",
    observationMode: HOST_CAPABILITIES["claude-code"].observationMode,
    projectId,
    sessionId,
    agentId: asString(raw.agent_id) ?? asString(raw.agentId),
    taskId: asString(raw.task_id) ?? asString(raw.taskId),
    turnId: asString(raw.turn_id) ?? asString(raw.turnId),
    executionMode: normalizeExecutionMode(
      raw.execution_mode ?? raw.executionMode,
      "external_hook",
    ),
    invocationId,
    capabilityId,
    serverId,
    argsHash: asString(raw.args_hash) ?? asString(raw.argsHash),
    ok,
    isEdit: inferIsEdit(
      asBoolean(raw.is_edit) ?? asBoolean(raw.isEdit),
      capabilityId,
    ),
    target,
    bytesIn: asNumber(raw.bytes_in) ?? asNumber(raw.bytesIn) ?? safeJsonByteLength(toolInput),
    bytesOut: asNumber(raw.bytes_out) ?? asNumber(raw.bytesOut) ?? safeJsonByteLength(toolResponse),
    durationMs: asNumber(raw.duration_ms) ?? asNumber(raw.durationMs),
    errorText,
    timestampMs: asNumber(raw.timestamp_ms) ?? asNumber(raw.timestampMs) ?? Date.now(),
  };
}

export function parseHostHookPayload(
  hostId: HostId,
  rawPayload: unknown,
  defaults?: ParseHostHookDefaults,
): GovernorObservationEvent | null {
  if (!isRecord(rawPayload)) return null;

  if (hostId === "claude-code") {
    return parseClaudeCodePayload(rawPayload, defaults);
  }

  const capabilityId =
    asString(rawPayload.capabilityId) ??
    asString(rawPayload.capability_id) ??
    asString(rawPayload.tool_name) ??
    asString(rawPayload.toolName) ??
    asString(rawPayload.tool) ??
    asString(rawPayload.event) ??
    asString(rawPayload.hook_event_name);

  const eventId =
    asString(rawPayload.eventId) ??
    asString(rawPayload.event_id) ??
    asString(rawPayload.id);

  if (!capabilityId && !eventId) {
    return null;
  }

  const sessionId =
    asString(rawPayload.sessionId) ??
    asString(rawPayload.session_id) ??
    defaults?.sessionId ??
    "unknown-session";
  const projectId =
    asString(rawPayload.projectId) ??
    asString(rawPayload.project_id) ??
    defaults?.projectId ??
    "default";
  const invocationId =
    asString(rawPayload.invocationId) ??
    asString(rawPayload.invocation_id) ??
    asString(rawPayload.tool_use_id);

  const rawTarget =
    asString(rawPayload.target) ??
    asString(rawPayload.file_path) ??
    asString(rawPayload.path) ??
    extractTargetFromInput(rawPayload.tool_input ?? rawPayload.input ?? rawPayload.args);
  const target = rawTarget ? redactText(rawTarget) : undefined;

  const rawError = extractErrorFromResponse(
    rawPayload,
    rawPayload.tool_response ?? rawPayload.response ?? rawPayload.result,
  );
  const errorText = rawError ? redactText(rawError) : undefined;

  const ok =
    asBoolean(rawPayload.ok) ??
    asBoolean(rawPayload.success) ??
    (rawPayload.is_error === true || Boolean(errorText) ? false : true);

  const serverId =
    asString(rawPayload.serverId) ??
    asString(rawPayload.server_id) ??
    (capabilityId && capabilityId.includes("__")
      ? capabilityId.slice(0, capabilityId.indexOf("__"))
      : undefined);

  const defaultExecMode: GovernorObservationEvent["executionMode"] =
    hostId === "codemode" ? "single" : "external_hook";

  return {
    eventId:
      eventId ??
      (invocationId
        ? `${hostId}:${sessionId}:${invocationId}`
        : computeFallbackEventId(rawPayload)),
    hostId,
    observationMode: HOST_CAPABILITIES[hostId].observationMode,
    projectId,
    sessionId,
    agentId: asString(rawPayload.agentId) ?? asString(rawPayload.agent_id),
    taskId: asString(rawPayload.taskId) ?? asString(rawPayload.task_id),
    turnId: asString(rawPayload.turnId) ?? asString(rawPayload.turn_id),
    executionMode: normalizeExecutionMode(
      rawPayload.executionMode ?? rawPayload.execution_mode,
      defaultExecMode,
    ),
    invocationId,
    capabilityId,
    serverId,
    argsHash: asString(rawPayload.argsHash) ?? asString(rawPayload.args_hash),
    ok,
    isEdit: inferIsEdit(
      asBoolean(rawPayload.isEdit) ?? asBoolean(rawPayload.is_edit),
      capabilityId,
    ),
    target,
    bytesIn:
      asNumber(rawPayload.bytesIn) ??
      asNumber(rawPayload.bytes_in) ??
      safeJsonByteLength(rawPayload.tool_input ?? rawPayload.input),
    bytesOut:
      asNumber(rawPayload.bytesOut) ??
      asNumber(rawPayload.bytes_out) ??
      safeJsonByteLength(rawPayload.tool_response ?? rawPayload.output),
    durationMs: asNumber(rawPayload.durationMs) ?? asNumber(rawPayload.duration_ms),
    errorText,
    timestampMs:
      asNumber(rawPayload.timestampMs) ??
      asNumber(rawPayload.timestamp_ms) ??
      Date.now(),
  };
}

interface ObservedEventRow {
  event_id: string;
  host_id: HostId;
  observation_mode: ObservationMode;
  project_id: string;
  session_id: string;
  agent_id: string | null;
  task_id: string | null;
  turn_id: string | null;
  execution_mode: GovernorObservationEvent["executionMode"];
  capability_id: string | null;
  server_id: string | null;
  ok: number;
  duration_ms: number | null;
  bytes_out: number | null;
  created_at: string;
}

export class ObservationIngestor {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
    applyGovernorMigrations(db);
  }

  parseHostHookPayload(
    hostId: HostId,
    rawPayload: unknown,
    defaults?: ParseHostHookDefaults,
  ): GovernorObservationEvent | null {
    return parseHostHookPayload(hostId, rawPayload, defaults);
  }

  ingest(event: GovernorObservationEvent): IngestResult {
    const capability = HOST_CAPABILITIES[event.hostId] ?? HOST_CAPABILITIES.generic;
    // Never let a partial host claim full visibility.
    const honestObservationMode: ObservationMode =
      capability.observationMode === "partial" ? "partial" : event.observationMode;

    const normalized: GovernorObservationEvent = {
      ...event,
      observationMode: honestObservationMode,
      target: event.target ? redactText(event.target) : undefined,
      errorText: event.errorText ? redactText(event.errorText) : undefined,
    };

    const createdAt =
      normalized.timestampMs !== undefined
        ? new Date(normalized.timestampMs).toISOString()
        : new Date().toISOString();

    const result = this.db
      .prepare(
        `INSERT OR IGNORE INTO governor_observed_events (
          event_id,
          host_id,
          observation_mode,
          project_id,
          session_id,
          agent_id,
          task_id,
          turn_id,
          execution_mode,
          capability_id,
          server_id,
          ok,
          duration_ms,
          bytes_out,
          created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        normalized.eventId,
        normalized.hostId,
        normalized.observationMode,
        normalized.projectId,
        normalized.sessionId,
        normalized.agentId ?? null,
        normalized.taskId ?? null,
        normalized.turnId ?? null,
        normalized.executionMode,
        normalized.capabilityId ?? null,
        normalized.serverId ?? null,
        normalized.ok ? 1 : 0,
        normalized.durationMs ?? null,
        normalized.bytesOut ?? null,
        createdAt,
      );

    const duplicate = Number(result.changes) === 0;
    return {
      accepted: !duplicate,
      duplicate,
      event: normalized,
    };
  }

  getObservedEvents(
    projectId: string,
    opts?: ObservedEventFilter,
  ): GovernorObservationEvent[] {
    const clauses = ["project_id = ?"];
    const params: Array<string | number> = [projectId];

    if (opts?.sessionId !== undefined) {
      clauses.push("session_id = ?");
      params.push(opts.sessionId);
    }
    if (opts?.turnId !== undefined) {
      clauses.push("turn_id = ?");
      params.push(opts.turnId);
    }
    if (opts?.executionMode !== undefined) {
      clauses.push("execution_mode = ?");
      params.push(opts.executionMode);
    }
    if (opts?.hostId !== undefined) {
      clauses.push("host_id = ?");
      params.push(opts.hostId);
    }

    const limitSql = opts?.limit !== undefined ? " LIMIT ?" : "";
    if (opts?.limit !== undefined) {
      params.push(Math.max(1, Math.trunc(opts.limit)));
    }

    const rows = this.db
      .prepare(
        `SELECT
          event_id,
          host_id,
          observation_mode,
          project_id,
          session_id,
          agent_id,
          task_id,
          turn_id,
          execution_mode,
          capability_id,
          server_id,
          ok,
          duration_ms,
          bytes_out,
          created_at
        FROM governor_observed_events
        WHERE ${clauses.join(" AND ")}
        ORDER BY created_at ASC, rowid ASC${limitSql}`,
      )
      .all(...params) as unknown as ObservedEventRow[];

    return rows.map((row) => ({
      eventId: row.event_id,
      hostId: row.host_id,
      observationMode: row.observation_mode,
      projectId: row.project_id,
      sessionId: row.session_id,
      agentId: row.agent_id ?? undefined,
      taskId: row.task_id ?? undefined,
      turnId: row.turn_id ?? undefined,
      executionMode: row.execution_mode,
      capabilityId: row.capability_id ?? undefined,
      serverId: row.server_id ?? undefined,
      ok: row.ok === 1,
      durationMs: row.duration_ms ?? undefined,
      bytesOut: row.bytes_out ?? undefined,
      timestampMs: Date.parse(row.created_at) || undefined,
    }));
  }

  getHostVisibilityReport(projectId: string): HostVisibilityReport {
    const hostRows = this.db
      .prepare(
        `SELECT host_id, observation_mode, COUNT(*) AS cnt
         FROM governor_observed_events
         WHERE project_id = ?
         GROUP BY host_id, observation_mode`,
      )
      .all(projectId) as Array<{
      host_id: HostId;
      observation_mode: ObservationMode;
      cnt: number;
    }>;

    const modeRows = this.db
      .prepare(
        `SELECT execution_mode, COUNT(*) AS cnt
         FROM governor_observed_events
         WHERE project_id = ?
         GROUP BY execution_mode`,
      )
      .all(projectId) as Array<{
      execution_mode: string;
      cnt: number;
    }>;

    const byHost: Record<string, HostVisibilityEntry> = {};
    const blindspotSet = new Set<string>();
    let totalEvents = 0;
    let hasPartial = false;

    for (const row of hostRows) {
      const count = Number(row.cnt);
      totalEvents += count;
      const existing = byHost[row.host_id];
      const mode: ObservationMode =
        row.observation_mode === "partial" ||
        existing?.observationMode === "partial" ||
        HOST_CAPABILITIES[row.host_id]?.observationMode === "partial"
          ? "partial"
          : "full";
      byHost[row.host_id] = {
        count: (existing?.count ?? 0) + count,
        observationMode: mode,
      };
      if (mode === "partial") {
        hasPartial = true;
        const cap = HOST_CAPABILITIES[row.host_id] ?? HOST_CAPABILITIES.generic;
        for (const blindspot of cap.blindspots) {
          blindspotSet.add(blindspot);
        }
      }
    }

    const byExecutionMode: Record<string, number> = {};
    for (const row of modeRows) {
      byExecutionMode[row.execution_mode] = Number(row.cnt);
    }

    if (totalEvents === 0) {
      hasPartial = true;
      blindspotSet.add(
        "No host events observed yet; visibility cannot be verified as full.",
      );
    }

    return {
      projectId,
      totalEvents,
      overallObservationMode: hasPartial ? "partial" : "full",
      byHost,
      byExecutionMode,
      blindspots: Array.from(blindspotSet),
    };
  }
}
