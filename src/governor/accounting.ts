import type { DatabaseSync } from "node:sqlite";
import { applyGovernorMigrations } from "./migrations.ts";
import type { AccountingEventInput, AccountingSummary } from "./types.ts";

export interface AccountingEventRecord {
  id: number;
  projectId: string;
  sessionId: string;
  eventKind: string;
  netSavedTokens: number;
  createdAt: string;
}

export interface AccountingSummaryOptions {
  sessionId?: string;
  sinceIso?: string;
}

interface AccountingAggregateRow {
  baseline_tokens: number;
  final_tokens: number;
  gross_saved_tokens: number;
  overhead_tokens: number;
  net_saved_tokens: number;
  judge_cost_usd: number;
  distillation_cost_usd: number;
  added_latency_ms: number;
  calls_avoided: number;
  errors_avoided: number;
  event_count: number;
  tokenizer_count: number;
}

export class GovernorAccounting {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
    applyGovernorMigrations(db);
  }

  recordEvent(input: AccountingEventInput): AccountingEventRecord {
    const baselineTokens = Math.trunc(input.baselineTokens ?? 0);
    const finalTokens = Math.trunc(input.finalTokens ?? 0);
    const grossSavedTokens = Math.trunc(input.grossSavedTokens ?? 0);
    const overheadTokens = Math.trunc(input.overheadTokens ?? 0);
    // Explicitly allowed to be negative when Governor overhead exceeds gross savings.
    const netSavedTokens = grossSavedTokens - overheadTokens;
    const judgeCostUsd = input.judgeCostUsd ?? 0;
    const distillationCostUsd = input.distillationCostUsd ?? 0;
    const addedLatencyMs = input.addedLatencyMs ?? 0;
    const callsAvoided = Math.trunc(input.callsAvoided ?? 0);
    const errorsAvoided = Math.trunc(input.errorsAvoided ?? 0);
    const tokenMethod = input.tokenMethod ?? "heuristic_cl100k_approx";
    const createdAt = new Date().toISOString();

    const result = this.db
      .prepare(
        `INSERT INTO governor_accounting_ledger (
          project_id,
          session_id,
          event_kind,
          baseline_tokens,
          final_tokens,
          gross_saved_tokens,
          overhead_tokens,
          net_saved_tokens,
          judge_cost_usd,
          distillation_cost_usd,
          added_latency_ms,
          calls_avoided,
          errors_avoided,
          token_method,
          created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.projectId,
        input.sessionId,
        input.eventKind,
        baselineTokens,
        finalTokens,
        grossSavedTokens,
        overheadTokens,
        netSavedTokens,
        judgeCostUsd,
        distillationCostUsd,
        addedLatencyMs,
        callsAvoided,
        errorsAvoided,
        tokenMethod,
        createdAt,
      );

    return {
      id: Number(result.lastInsertRowid),
      projectId: input.projectId,
      sessionId: input.sessionId,
      eventKind: input.eventKind,
      netSavedTokens,
      createdAt,
    };
  }

  getSummary(
    projectId: string,
    opts?: AccountingSummaryOptions,
  ): AccountingSummary {
    const clauses = ["project_id = ?"];
    const params: Array<string> = [projectId];

    if (opts?.sessionId !== undefined) {
      clauses.push("session_id = ?");
      params.push(opts.sessionId);
    }
    if (opts?.sinceIso !== undefined) {
      clauses.push("created_at >= ?");
      params.push(opts.sinceIso);
    }

    const row = this.db
      .prepare(
        `SELECT
          COALESCE(SUM(baseline_tokens), 0) AS baseline_tokens,
          COALESCE(SUM(final_tokens), 0) AS final_tokens,
          COALESCE(SUM(gross_saved_tokens), 0) AS gross_saved_tokens,
          COALESCE(SUM(overhead_tokens), 0) AS overhead_tokens,
          COALESCE(SUM(net_saved_tokens), 0) AS net_saved_tokens,
          COALESCE(SUM(judge_cost_usd), 0) AS judge_cost_usd,
          COALESCE(SUM(distillation_cost_usd), 0) AS distillation_cost_usd,
          COALESCE(SUM(added_latency_ms), 0) AS added_latency_ms,
          COALESCE(SUM(calls_avoided), 0) AS calls_avoided,
          COALESCE(SUM(errors_avoided), 0) AS errors_avoided,
          COUNT(*) AS event_count,
          COALESCE(SUM(CASE WHEN token_method = 'tokenizer' THEN 1 ELSE 0 END), 0) AS tokenizer_count
        FROM governor_accounting_ledger
        WHERE ${clauses.join(" AND ")}`,
      )
      .get(...params) as AccountingAggregateRow | undefined;

    const eventCount = Number(row?.event_count ?? 0);
    const tokenizerCount = Number(row?.tokenizer_count ?? 0);
    const tokenMethod =
      eventCount > 0 && tokenizerCount === eventCount
        ? "tokenizer"
        : "heuristic_cl100k_approx";

    return {
      baselineTokens: Number(row?.baseline_tokens ?? 0),
      finalTokens: Number(row?.final_tokens ?? 0),
      grossSavedTokens: Number(row?.gross_saved_tokens ?? 0),
      overheadTokens: Number(row?.overhead_tokens ?? 0),
      netSavedTokens: Number(row?.net_saved_tokens ?? 0),
      judgeCostUsd: Number(row?.judge_cost_usd ?? 0),
      distillationCostUsd: Number(row?.distillation_cost_usd ?? 0),
      addedLatencyMs: Number(row?.added_latency_ms ?? 0),
      callsAvoided: Number(row?.calls_avoided ?? 0),
      errorsAvoided: Number(row?.errors_avoided ?? 0),
      eventCount,
      tokenMethod,
    };
  }

  getOverheadRatio(
    projectId: string,
    opts?: AccountingSummaryOptions,
  ): number {
    const summary = this.getSummary(projectId, opts);
    return summary.overheadTokens / Math.max(1, summary.grossSavedTokens);
  }
}
