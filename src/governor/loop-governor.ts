import type { DatabaseSync } from "node:sqlite";
import { redactText } from "../security/redactor.ts";
import {
  DEFAULT_GOVERNOR_THRESHOLDS,
  type GovernorThresholds,
  type GovernorTurnEvent,
  type LoopAdvisory,
  type ProjectEnvelopeStats,
} from "./types.ts";

export type LoopGovernorOptions = Partial<GovernorThresholds> & {
  turnIdleMs?: number;
  nowMs?: () => number;
};

interface SessionTurnState {
  projectId: string;
  sessionId: string;
  turnId: string;
  lastActivityMs: number;
  toolCalls: number;
  editTargetCounts: Map<string, number>;
  errorCount: number;
  errorSigCounts: Map<string, number>;
  nudgesEmitted: number;
  backstopEmitted: boolean;
}

const MAX_ACTIVE_TURNS = 256;
const MAX_MESSAGE_CHARS = 480;
const DEFAULT_TURN_IDLE_MS = 60_000;

function makeSessionKey(projectId: string, sessionId: string): string {
  return `${projectId}::${sessionId}`;
}

function makeTurnKey(projectId: string, sessionId: string, turnId?: string): string {
  return `${projectId}::${sessionId}::${turnId ?? "default"}`;
}

function topEntry(counts: Map<string, number>): { key: string; count: number } | undefined {
  let bestKey: string | undefined;
  let bestCount = 0;
  for (const [key, count] of counts.entries()) {
    if (count > bestCount) {
      bestKey = key;
      bestCount = count;
    }
  }
  return bestKey !== undefined ? { key: bestKey, count: bestCount } : undefined;
}

function truncate(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(0, maxChars - 3))}...`;
}

function formatAdvisoryMessage(
  kind: "nudge" | "still_stuck",
  state: SessionTurnState,
  stagnationRatio: number,
  envelope: number | null,
): string {
  const topTarget = topEntry(state.editTargetCounts);
  const topErr = topEntry(state.errorSigCounts);
  const pct = Math.round(stagnationRatio * 100);
  const prefix =
    kind === "nudge"
      ? `Trajectory notice (${state.toolCalls} calls, ${state.errorCount} errors, ${pct}% repeated):`
      : `Still-stuck backstop (${state.toolCalls} calls, ${state.errorCount} errors, ${pct}% repeated${envelope !== null ? `, p90=${envelope}` : ""}):`;
  const parts: string[] = [prefix];
  if (topTarget) {
    parts.push(`repeated edits on '${truncate(topTarget.key, 80)}' (${topTarget.count}x, ${state.editTargetCounts.size} files)`);
  }
  if (topErr) {
    parts.push(`recurring error '${truncate(topErr.key, 120)}' (${topErr.count}x)`);
  }
  parts.push("Re-examine the failure before repeating the same edit/check loop.");
  return truncate(parts.join(" "), MAX_MESSAGE_CHARS);
}

export class LoopGovernor {
  private readonly db: DatabaseSync;
  private readonly thresholds: GovernorThresholds;
  private readonly turnIdleMs: number;
  private readonly nowMs: () => number;
  private readonly turns = new Map<string, SessionTurnState>();
  private readonly activeSessionTurn = new Map<string, string>();

  constructor(db: DatabaseSync, options?: LoopGovernorOptions) {
    this.db = db;
    const { turnIdleMs, nowMs, ...thresholds } = options ?? {};
    this.thresholds = { ...DEFAULT_GOVERNOR_THRESHOLDS, ...thresholds };
    this.turnIdleMs = Math.max(1, turnIdleMs ?? DEFAULT_TURN_IDLE_MS);
    this.nowMs = nowMs ?? Date.now;
    this.ensureSchema();
  }

  private ensureSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS governor_turn_envelopes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        project_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        tool_calls INTEGER NOT NULL,
        resolved INTEGER NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_governor_turn_envelopes_project
        ON governor_turn_envelopes (project_id, resolved);

      CREATE TABLE IF NOT EXISTS governor_loop_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        project_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        reason TEXT NOT NULL,
        tool_calls INTEGER NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_governor_loop_events_project
        ON governor_loop_events (project_id);
    `);
  }

  private getOrCreateState(
    key: string,
    projectId: string,
    sessionId: string,
    turnId: string,
    now: number,
  ): SessionTurnState {
    const existing = this.turns.get(key);
    if (existing) {
      // Refresh LRU position.
      this.turns.delete(key);
      this.turns.set(key, existing);
      return existing;
    }
    const created: SessionTurnState = {
      projectId,
      sessionId,
      turnId,
      lastActivityMs: now,
      toolCalls: 0,
      editTargetCounts: new Map(),
      errorCount: 0,
      errorSigCounts: new Map(),
      nudgesEmitted: 0,
      backstopEmitted: false,
    };
    this.turns.set(key, created);
    if (this.turns.size > MAX_ACTIVE_TURNS) {
      const oldestKey = this.turns.keys().next().value;
      if (oldestKey !== undefined) {
        const oldest = this.turns.get(oldestKey);
        this.turns.delete(oldestKey);
        if (oldest) {
          const oldestSessionKey = makeSessionKey(oldest.projectId, oldest.sessionId);
          if (this.activeSessionTurn.get(oldestSessionKey) === oldestKey) {
            this.activeSessionTurn.delete(oldestSessionKey);
          }
        }
      }
    }
    return created;
  }

  recordInvocation(event: GovernorTurnEvent): LoopAdvisory | undefined {
    const now = this.nowMs();
    const sessionKey = makeSessionKey(event.projectId, event.sessionId);
    const nextTurnId = event.turnId ?? "default";
    const prevKey = this.activeSessionTurn.get(sessionKey);
    if (prevKey) {
      const prevState = this.turns.get(prevKey);
      if (
        prevState &&
        (prevState.turnId !== nextTurnId || now - prevState.lastActivityMs >= this.turnIdleMs)
      ) {
        const prevResolved =
          prevState.nudgesEmitted === 0 && prevState.errorCount < this.thresholds.errorOutputs;
        this.completeTurn(event.projectId, event.sessionId, prevResolved, prevState.turnId);
      }
    }

    const key = makeTurnKey(event.projectId, event.sessionId, nextTurnId);
    const state = this.getOrCreateState(key, event.projectId, event.sessionId, nextTurnId, now);
    state.lastActivityMs = now;
    this.activeSessionTurn.set(sessionKey, key);
    state.toolCalls += 1;

    if (event.isEdit) {
      const sanitizedTarget = event.target ? redactText(event.target).trim() : "";
      const targetKey = (sanitizedTarget || event.capabilityId).slice(0, 200);
      state.editTargetCounts.set(targetKey, (state.editTargetCounts.get(targetKey) ?? 0) + 1);
    }

    if (!event.ok) {
      state.errorCount += 1;
      const sanitizedErr = event.errorSignature ? redactText(event.errorSignature).trim() : "";
      const sig = (sanitizedErr || `${event.capabilityId}:error`).slice(0, 200);
      state.errorSigCounts.set(sig, (state.errorSigCounts.get(sig) ?? 0) + 1);
    }

    let repeatedErrorEvents = 0;
    for (const count of state.errorSigCounts.values()) {
      if (count >= 2) {
        repeatedErrorEvents += count;
      }
    }
    const stagnationRatio = state.toolCalls > 0 ? repeatedErrorEvents / state.toolCalls : 0;

    let maxEditChurn = 0;
    for (const count of state.editTargetCounts.values()) {
      if (count > maxEditChurn) {
        maxEditChurn = count;
      }
    }

    const t = this.thresholds;
    const envelope = this.getEnvelope(event.projectId);
    const turnThreshold = envelope.effectiveThreshold;
    const hasChurnOrScatter =
      maxEditChurn >= t.editChurn || state.editTargetCounts.size >= t.distinctEditFiles;
    const isStuck =
      state.toolCalls >= turnThreshold &&
      hasChurnOrScatter &&
      state.errorCount >= t.errorOutputs &&
      stagnationRatio >= t.stagnation;

    if (!isStuck) {
      return undefined;
    }

    if (state.nudgesEmitted < t.maxNudges) {
      state.nudgesEmitted += 1;
      const reason = redactText(
        `stuck_conjunction(calls=${state.toolCalls}>=${turnThreshold},churn=${maxEditChurn},files=${state.editTargetCounts.size},errors=${state.errorCount},stagnation=${stagnationRatio.toFixed(2)})`,
      );
      const message = redactText(formatAdvisoryMessage("nudge", state, stagnationRatio, envelope.p90));
      this.persistLoopEvent(event.projectId, event.sessionId, "nudge", reason, state.toolCalls);
      return {
        kind: "nudge",
        reason,
        message,
        toolCalls: state.toolCalls,
        errorCount: state.errorCount,
        stagnationRatio,
        envelope: envelope.p90,
      };
    }

    if (!state.backstopEmitted) {
      const backstopBase = envelope.p90 ?? t.minTurns;
      const backstopThreshold = Math.ceil(backstopBase * t.backstopMult);
      if (state.toolCalls >= backstopThreshold) {
        state.backstopEmitted = true;
        const reason = redactText(
          `backstop_exceeded(calls=${state.toolCalls}>=${backstopThreshold},base=${backstopBase},mult=${t.backstopMult})`,
        );
        const message = redactText(
          formatAdvisoryMessage("still_stuck", state, stagnationRatio, envelope.p90),
        );
        this.persistLoopEvent(event.projectId, event.sessionId, "still_stuck", reason, state.toolCalls);
        return {
          kind: "still_stuck",
          reason,
          message,
          toolCalls: state.toolCalls,
          errorCount: state.errorCount,
          stagnationRatio,
          envelope: envelope.p90,
        };
      }
    }

    return undefined;
  }

  completeTurn(projectId: string, sessionId: string, resolved: boolean, turnId?: string): void {
    const key = makeTurnKey(projectId, sessionId, turnId);
    const state = this.turns.get(key);
    if (!state) return;
    this.turns.delete(key);
    const sessionKey = makeSessionKey(projectId, sessionId);
    if (this.activeSessionTurn.get(sessionKey) === key) {
      this.activeSessionTurn.delete(sessionKey);
    }
    if (state.toolCalls <= 0) return;
    this.db
      .prepare(
        `INSERT INTO governor_turn_envelopes (project_id, session_id, tool_calls, resolved, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(projectId, sessionId, state.toolCalls, resolved ? 1 : 0, new Date().toISOString());
  }

  flushActiveTurns(): void {
    const active = Array.from(this.turns.values());
    for (const state of active) {
      const resolved =
        state.nudgesEmitted === 0 && state.errorCount < this.thresholds.errorOutputs;
      this.completeTurn(state.projectId, state.sessionId, resolved, state.turnId);
    }
  }

  /**
   * Computes outlier-resistant P90 envelope using floor nearest-rank index
   * `Math.floor((envelopePct / 100) * (n - 1))` over resolved turn tool counts.
   */
  getEnvelope(projectId: string): ProjectEnvelopeStats {
    const rows = this.db
      .prepare(
        `SELECT tool_calls FROM governor_turn_envelopes
         WHERE project_id = ? AND resolved = 1
         ORDER BY tool_calls ASC`,
      )
      .all(projectId) as Array<{ tool_calls: number }>;

    const sampleCount = rows.length;
    const t = this.thresholds;
    if (sampleCount < t.envelopeMinSamples) {
      return {
        projectId,
        sampleCount,
        p90: null,
        effectiveThreshold: t.minTurns,
      };
    }

    const idx = Math.min(
      sampleCount - 1,
      Math.max(0, Math.floor((t.envelopePct / 100) * (sampleCount - 1))),
    );
    const p90 = Number(rows[idx].tool_calls);
    const effectiveThreshold = Math.max(t.minTurns, Math.ceil(p90 * t.envelopeMargin));

    return {
      projectId,
      sampleCount,
      p90,
      effectiveThreshold,
    };
  }

  getRecentLoopEventCount(projectId: string): number {
    const row = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM governor_loop_events WHERE project_id = ?`)
      .get(projectId) as { cnt?: number } | undefined;
    return Number(row?.cnt ?? 0);
  }

  private persistLoopEvent(
    projectId: string,
    sessionId: string,
    kind: "nudge" | "still_stuck",
    reason: string,
    toolCalls: number,
  ): void {
    this.db
      .prepare(
        `INSERT INTO governor_loop_events (project_id, session_id, kind, reason, tool_calls, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(projectId, sessionId, kind, reason, toolCalls, new Date().toISOString());
  }
}
