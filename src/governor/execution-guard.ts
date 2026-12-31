import type { DatabaseSync } from "node:sqlite";
import { redactText } from "../security/redactor.ts";
import type { BudgetedJudgeRunner } from "./judge.ts";
import { applyGovernorMigrations } from "./migrations.ts";
import {
  DEFAULT_GOVERNOR_THRESHOLDS,
  type GovernorThresholds,
  type GovernorTurnEvent,
  type GuardAdvisory,
  type ProjectEnvelopeStats,
} from "./types.ts";

export interface ExecutionGuardOptions {
  thresholds?: Partial<GovernorThresholds>;
  readLoopRepeatThreshold?: number;
  maxNudges?: number;
  turnIdleMs?: number;
  nowMs?: () => number;
  judgeRunner?: BudgetedJudgeRunner;
}

export interface ExecutionGuardEvent extends GovernorTurnEvent {
  agentId?: string;
  argsHash?: string;
  verificationStatus?: "verified" | "partial" | "failed" | "unverified";
  errorText?: string;
}

export interface TurnStateSnapshot {
  projectId: string;
  sessionId: string;
  agentId: string;
  turnId: string;
  totalToolCalls: number;
  segmentToolCalls: number;
  errorCount: number;
  segmentErrorCount: number;
  nudgesEmitted: number;
  judgeRedirectEmitted: boolean;
  backstopEmitted: boolean;
  awaitingRecovery: boolean;
  recoveryVerified: boolean;
  lastLoopType: "edit_churn" | "read_retry" | "error_spiral" | null;
}

interface ActiveTurnState {
  projectId: string;
  sessionId: string;
  agentId: string;
  turnId: string;
  lastActivityMs: number;
  totalToolCalls: number;
  segmentToolCalls: number;
  editTargetCounts: Map<string, number>;
  errorCount: number;
  segmentErrorCount: number;
  errorSigCounts: Map<string, number>;
  callSigCounts: Map<string, number>;
  nudgesEmitted: number;
  judgeRedirectEmitted: boolean;
  backstopEmitted: boolean;
  awaitingRecovery: boolean;
  consecutivePostNudgeSuccesses: number;
  recoveryVerified: boolean;
  lastLoopType: "edit_churn" | "read_retry" | "error_spiral" | null;
}

const MAX_ACTIVE_TURNS = 256;
const MAX_MESSAGE_CHARS = 480;
const DEFAULT_TURN_IDLE_MS = 60_000;
const DEFAULT_READ_LOOP_REPEAT_THRESHOLD = 5;
const RECOVERY_SUCCESS_STREAK = 2;

function makeAgentSessionKey(projectId: string, sessionId: string, agentId: string): string {
  return `${projectId}::${sessionId}::${agentId}`;
}

function makeTurnKey(
  projectId: string,
  sessionId: string,
  agentId: string,
  turnId: string,
): string {
  return `${projectId}::${sessionId}::${agentId}::${turnId}`;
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

function formatGuardMessage(
  rung: "nudge" | "judge_redirect" | "still_stuck",
  loopType: "edit_churn" | "read_retry" | "error_spiral",
  state: ActiveTurnState,
  stagnationRatio: number,
  envelope: number | null,
  extraGuidance?: string,
): string {
  const topTarget = topEntry(state.editTargetCounts);
  const topErr = topEntry(state.errorSigCounts);
  const topCall = topEntry(state.callSigCounts);
  const pct = Math.round(stagnationRatio * 100);

  const prefix =
    rung === "nudge"
      ? `Execution guard nudge [${loopType}] (${state.totalToolCalls} calls, ${state.errorCount} errors, ${pct}% repeated):`
      : rung === "judge_redirect"
        ? `Execution guard judge redirect [${loopType}] (${state.totalToolCalls} calls, ${state.errorCount} errors):`
        : `Still-stuck notice [${loopType}] (${state.totalToolCalls} calls, ${state.errorCount} errors, ${pct}% repeated${envelope !== null ? `, p90=${envelope}` : ""}):`;

  const parts: string[] = [prefix];
  if (loopType === "edit_churn" && topTarget) {
    parts.push(
      `repeated edits on '${truncate(topTarget.key, 80)}' (${topTarget.count}x, ${state.editTargetCounts.size} files)`,
    );
  }
  if (loopType === "read_retry" && topCall) {
    parts.push(`repeated identical call '${truncate(topCall.key, 80)}' (${topCall.count}x)`);
  }
  if (topErr) {
    parts.push(`recurring error '${truncate(topErr.key, 120)}' (${topErr.count}x)`);
  }
  if (extraGuidance) {
    parts.push(truncate(extraGuidance, 160));
  } else {
    parts.push("Re-examine the root cause or change strategy instead of repeating the same loop.");
  }

  return truncate(redactText(parts.join(" ")), MAX_MESSAGE_CHARS);
}

export class ExecutionGuard {
  private readonly db: DatabaseSync;
  private readonly thresholds: GovernorThresholds;
  private readonly readLoopRepeatThreshold: number;
  private readonly maxNudges: number;
  private readonly turnIdleMs: number;
  private readonly nowMs: () => number;
  private readonly defaultJudgeRunner: BudgetedJudgeRunner | undefined;
  private readonly turns = new Map<string, ActiveTurnState>();
  private readonly activeAgentTurn = new Map<string, string>();

  constructor(db: DatabaseSync, options?: ExecutionGuardOptions) {
    this.db = db;
    this.thresholds = {
      ...DEFAULT_GOVERNOR_THRESHOLDS,
      ...options?.thresholds,
    };
    this.readLoopRepeatThreshold = Math.max(
      2,
      options?.readLoopRepeatThreshold ?? DEFAULT_READ_LOOP_REPEAT_THRESHOLD,
    );
    this.maxNudges = Math.max(1, options?.maxNudges ?? this.thresholds.maxNudges);
    this.turnIdleMs = Math.max(1, options?.turnIdleMs ?? DEFAULT_TURN_IDLE_MS);
    this.nowMs = options?.nowMs ?? Date.now;
    this.defaultJudgeRunner = options?.judgeRunner;
    applyGovernorMigrations(this.db);
  }

  getBackstopThreshold(effectiveThreshold: number): number {
    return Math.max(
      effectiveThreshold + 5,
      Math.ceil(effectiveThreshold * this.thresholds.backstopMult),
    );
  }

  private getOrCreateState(
    key: string,
    projectId: string,
    sessionId: string,
    agentId: string,
    turnId: string,
    now: number,
  ): ActiveTurnState {
    const existing = this.turns.get(key);
    if (existing) {
      this.turns.delete(key);
      this.turns.set(key, existing);
      return existing;
    }

    const created: ActiveTurnState = {
      projectId,
      sessionId,
      agentId,
      turnId,
      lastActivityMs: now,
      totalToolCalls: 0,
      segmentToolCalls: 0,
      editTargetCounts: new Map(),
      errorCount: 0,
      segmentErrorCount: 0,
      errorSigCounts: new Map(),
      callSigCounts: new Map(),
      nudgesEmitted: 0,
      judgeRedirectEmitted: false,
      backstopEmitted: false,
      awaitingRecovery: false,
      consecutivePostNudgeSuccesses: 0,
      recoveryVerified: false,
      lastLoopType: null,
    };
    this.turns.set(key, created);

    if (this.turns.size > MAX_ACTIVE_TURNS) {
      const oldestKey = this.turns.keys().next().value;
      if (oldestKey !== undefined) {
        const oldest = this.turns.get(oldestKey);
        this.turns.delete(oldestKey);
        if (oldest) {
          const oldestAgentKey = makeAgentSessionKey(
            oldest.projectId,
            oldest.sessionId,
            oldest.agentId,
          );
          if (this.activeAgentTurn.get(oldestAgentKey) === oldestKey) {
            this.activeAgentTurn.delete(oldestAgentKey);
          }
        }
      }
    }

    return created;
  }

  private afterNudge(state: ActiveTurnState): void {
    state.segmentToolCalls = 0;
    state.segmentErrorCount = 0;
    state.editTargetCounts.clear();
    state.errorSigCounts.clear();
    state.callSigCounts.clear();
    state.awaitingRecovery = true;
    state.consecutivePostNudgeSuccesses = 0;
    state.recoveryVerified = false;
  }

  private computeMetrics(state: ActiveTurnState): {
    stagnationRatio: number;
    maxEditChurn: number;
    maxRepeatCall: number;
  } {
    let repeatedErrorEvents = 0;
    for (const count of state.errorSigCounts.values()) {
      if (count >= 2) {
        repeatedErrorEvents += count;
      }
    }
    const stagnationRatio =
      state.segmentToolCalls > 0 ? repeatedErrorEvents / state.segmentToolCalls : 0;

    let maxEditChurn = 0;
    for (const count of state.editTargetCounts.values()) {
      if (count > maxEditChurn) {
        maxEditChurn = count;
      }
    }

    let maxRepeatCall = 0;
    for (const count of state.callSigCounts.values()) {
      if (count > maxRepeatCall) {
        maxRepeatCall = count;
      }
    }

    return { stagnationRatio, maxEditChurn, maxRepeatCall };
  }

  private detectLoopType(
    state: ActiveTurnState,
    effectiveThreshold: number,
    metrics: { stagnationRatio: number; maxEditChurn: number; maxRepeatCall: number },
  ): "edit_churn" | "read_retry" | "error_spiral" | null {
    const t = this.thresholds;
    const hasEditChurnOrScatter =
      metrics.maxEditChurn >= t.editChurn ||
      state.editTargetCounts.size >= t.distinctEditFiles;

    if (
      state.totalToolCalls >= effectiveThreshold &&
      hasEditChurnOrScatter &&
      state.segmentErrorCount >= t.errorOutputs &&
      metrics.stagnationRatio >= t.stagnation
    ) {
      return "edit_churn";
    }

    if (metrics.maxRepeatCall >= this.readLoopRepeatThreshold) {
      return "read_retry";
    }

    if (
      state.segmentErrorCount >= t.errorOutputs &&
      metrics.stagnationRatio >= t.stagnation &&
      !hasEditChurnOrScatter
    ) {
      return "error_spiral";
    }

    return null;
  }

  recordInvocation(event: ExecutionGuardEvent): GuardAdvisory | undefined {
    const now = this.nowMs();
    const agentId = event.agentId ?? "default";
    const turnId = event.turnId ?? "default";
    const agentSessionKey = makeAgentSessionKey(event.projectId, event.sessionId, agentId);

    const prevKey = this.activeAgentTurn.get(agentSessionKey);
    if (prevKey) {
      const prevState = this.turns.get(prevKey);
      if (
        prevState &&
        (prevState.turnId !== turnId || now - prevState.lastActivityMs >= this.turnIdleMs)
      ) {
        const prevResolved =
          (prevState.nudgesEmitted === 0 && prevState.errorCount < this.thresholds.errorOutputs) ||
          prevState.recoveryVerified;
        this.completeTurn(
          event.projectId,
          event.sessionId,
          prevResolved,
          prevState.turnId,
          prevState.agentId,
        );
      }
    }

    const key = makeTurnKey(event.projectId, event.sessionId, agentId, turnId);
    const state = this.getOrCreateState(key, event.projectId, event.sessionId, agentId, turnId, now);
    state.lastActivityMs = now;
    this.activeAgentTurn.set(agentSessionKey, key);

    state.totalToolCalls += 1;
    state.segmentToolCalls += 1;

    const sanitizedTarget = event.target ? redactText(event.target).trim() : "";
    if (event.isEdit) {
      const targetKey = (sanitizedTarget || event.capabilityId).slice(0, 200);
      state.editTargetCounts.set(targetKey, (state.editTargetCounts.get(targetKey) ?? 0) + 1);
    }

    if (event.argsHash) {
      const callKey = `${event.capabilityId}::${event.argsHash}`.slice(0, 200);
      state.callSigCounts.set(callKey, (state.callSigCounts.get(callKey) ?? 0) + 1);
    }

    if (!event.ok) {
      state.errorCount += 1;
      state.segmentErrorCount += 1;
      const rawErr = event.errorSignature ?? event.errorText ?? "";
      const sanitizedErr = rawErr ? redactText(rawErr).trim() : "";
      const sig = (sanitizedErr || `${event.capabilityId}:error`).slice(0, 200);
      state.errorSigCounts.set(sig, (state.errorSigCounts.get(sig) ?? 0) + 1);
    }

    // Recovery verification tracking after a nudge
    if (state.awaitingRecovery) {
      if (event.verificationStatus === "verified") {
        state.recoveryVerified = true;
        state.awaitingRecovery = false;
        state.consecutivePostNudgeSuccesses = 0;
      } else if (event.ok) {
        state.consecutivePostNudgeSuccesses += 1;
        if (state.consecutivePostNudgeSuccesses >= RECOVERY_SUCCESS_STREAK) {
          state.recoveryVerified = true;
          state.awaitingRecovery = false;
        }
      } else {
        state.consecutivePostNudgeSuccesses = 0;
      }
    }

    const envelope = this.getEnvelope(event.projectId);
    const effectiveThreshold = envelope.effectiveThreshold;
    const metrics = this.computeMetrics(state);
    const detectedLoop = this.detectLoopType(state, effectiveThreshold, metrics);

    // Rung 1: Nudge
    if (detectedLoop && state.nudgesEmitted < this.maxNudges) {
      state.nudgesEmitted += 1;
      state.lastLoopType = detectedLoop;
      const reason = redactText(
        `${detectedLoop}(calls=${state.totalToolCalls},threshold=${effectiveThreshold},churn=${metrics.maxEditChurn},repeats=${metrics.maxRepeatCall},errors=${state.segmentErrorCount},stagnation=${metrics.stagnationRatio.toFixed(2)})`,
      );
      const message = formatGuardMessage(
        "nudge",
        detectedLoop,
        state,
        metrics.stagnationRatio,
        envelope.p90,
      );
      const advisory: GuardAdvisory = {
        kind: "nudge",
        rung: "nudge",
        loopType: detectedLoop,
        recoveryVerified: false,
        reason,
        message,
        toolCalls: state.totalToolCalls,
        errorCount: state.errorCount,
        stagnationRatio: metrics.stagnationRatio,
        envelope: envelope.p90,
      };
      this.persistLoopEvent(
        event.projectId,
        event.sessionId,
        "nudge",
        reason,
        state.totalToolCalls,
      );
      this.afterNudge(state);
      return advisory;
    }

    // Rung 3: Still-stuck backstop (only if not recovered)
    if (
      state.nudgesEmitted >= this.maxNudges &&
      !state.backstopEmitted &&
      !state.recoveryVerified
    ) {
      const backstopThreshold = this.getBackstopThreshold(effectiveThreshold);
      const stillFailing =
        detectedLoop !== null || (state.awaitingRecovery && state.segmentErrorCount > 0);
      if (state.totalToolCalls >= backstopThreshold && stillFailing) {
        state.backstopEmitted = true;
        const loopType = detectedLoop ?? state.lastLoopType ?? "error_spiral";
        const reason = redactText(
          `backstop_exceeded(calls=${state.totalToolCalls}>=${backstopThreshold},effectiveThreshold=${effectiveThreshold},mult=${this.thresholds.backstopMult})`,
        );
        const message = formatGuardMessage(
          "still_stuck",
          loopType,
          state,
          metrics.stagnationRatio,
          envelope.p90,
        );
        this.persistLoopEvent(
          event.projectId,
          event.sessionId,
          "still_stuck",
          reason,
          state.totalToolCalls,
        );
        return {
          kind: "still_stuck",
          rung: "still_stuck",
          loopType,
          recoveryVerified: false,
          reason,
          message,
          toolCalls: state.totalToolCalls,
          errorCount: state.errorCount,
          stagnationRatio: metrics.stagnationRatio,
          envelope: envelope.p90,
        };
      }
    }

    return undefined;
  }

  /**
   * Rung 2 (optional): Selective judge-backed contextual redirect when still failing after a nudge.
   */
  async evaluateGuardWithJudge(
    event: ExecutionGuardEvent,
    judgeRunner?: BudgetedJudgeRunner,
  ): Promise<GuardAdvisory | undefined> {
    const runner = judgeRunner ?? this.defaultJudgeRunner;
    if (!runner) return undefined;

    const agentId = event.agentId ?? "default";
    const turnId = event.turnId ?? "default";
    const key = makeTurnKey(event.projectId, event.sessionId, agentId, turnId);
    const state = this.turns.get(key);
    if (!state) return undefined;
    if (
      !state.awaitingRecovery ||
      state.recoveryVerified ||
      state.judgeRedirectEmitted ||
      state.segmentErrorCount <= 0
    ) {
      return undefined;
    }

    const envelope = this.getEnvelope(event.projectId);
    const metrics = this.computeMetrics(state);
    const loopType = state.lastLoopType ?? "error_spiral";
    const topErr = topEntry(state.errorSigCounts);

    const verdict = await runner.evaluate({
      projectId: event.projectId,
      sessionId: event.sessionId,
      kind: "execution_guard_redirect",
      summary: redactText(
        `Turn still failing after nudge (${state.totalToolCalls} calls, ${state.segmentErrorCount} post-nudge errors, loop=${loopType}, topErr=${topErr?.key ?? "unknown"})`,
      ),
      context: {
        loopType,
        totalToolCalls: state.totalToolCalls,
        segmentErrorCount: state.segmentErrorCount,
        stagnationRatio: metrics.stagnationRatio,
      },
    });

    if (verdict.verdict !== "nudge") {
      return undefined;
    }

    state.judgeRedirectEmitted = true;
    const reason = redactText(`judge_redirect(${verdict.reason || loopType})`);
    const message = formatGuardMessage(
      "judge_redirect",
      loopType,
      state,
      metrics.stagnationRatio,
      envelope.p90,
      verdict.reason,
    );
    this.persistLoopEvent(
      event.projectId,
      event.sessionId,
      "judge_redirect",
      reason,
      state.totalToolCalls,
    );

    return {
      kind: "nudge",
      rung: "judge_redirect",
      loopType,
      recoveryVerified: false,
      reason,
      message,
      toolCalls: state.totalToolCalls,
      errorCount: state.errorCount,
      stagnationRatio: metrics.stagnationRatio,
      envelope: envelope.p90,
    };
  }

  getTurnState(
    projectId: string,
    sessionId: string,
    agentId = "default",
    turnId = "default",
  ): TurnStateSnapshot | undefined {
    const key = makeTurnKey(projectId, sessionId, agentId, turnId);
    const state = this.turns.get(key);
    if (!state) return undefined;
    return {
      projectId: state.projectId,
      sessionId: state.sessionId,
      agentId: state.agentId,
      turnId: state.turnId,
      totalToolCalls: state.totalToolCalls,
      segmentToolCalls: state.segmentToolCalls,
      errorCount: state.errorCount,
      segmentErrorCount: state.segmentErrorCount,
      nudgesEmitted: state.nudgesEmitted,
      judgeRedirectEmitted: state.judgeRedirectEmitted,
      backstopEmitted: state.backstopEmitted,
      awaitingRecovery: state.awaitingRecovery,
      recoveryVerified: state.recoveryVerified,
      lastLoopType: state.lastLoopType,
    };
  }

  completeTurn(
    projectId: string,
    sessionId: string,
    resolved: boolean,
    turnId = "default",
    agentId = "default",
  ): void {
    const key = makeTurnKey(projectId, sessionId, agentId, turnId);
    const state = this.turns.get(key);
    if (!state) return;

    this.turns.delete(key);
    const agentSessionKey = makeAgentSessionKey(projectId, sessionId, agentId);
    if (this.activeAgentTurn.get(agentSessionKey) === key) {
      this.activeAgentTurn.delete(agentSessionKey);
    }

    if (state.totalToolCalls <= 0) return;
    this.db
      .prepare(
        `INSERT INTO governor_turn_envelopes (project_id, session_id, tool_calls, resolved, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(
        projectId,
        sessionId,
        state.totalToolCalls,
        resolved ? 1 : 0,
        new Date().toISOString(),
      );
  }

  flushActiveTurns(): void {
    const active = Array.from(this.turns.values());
    for (const state of active) {
      const resolved =
        (state.nudgesEmitted === 0 && state.errorCount < this.thresholds.errorOutputs) ||
        state.recoveryVerified;
      this.completeTurn(
        state.projectId,
        state.sessionId,
        resolved,
        state.turnId,
        state.agentId,
      );
    }
  }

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
    kind: "nudge" | "judge_redirect" | "still_stuck",
    reason: string,
    toolCalls: number,
  ): void {
    this.db
      .prepare(
        `INSERT INTO governor_loop_events (project_id, session_id, kind, reason, tool_calls, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(projectId, sessionId, kind, redactText(reason), toolCalls, new Date().toISOString());
  }
}
