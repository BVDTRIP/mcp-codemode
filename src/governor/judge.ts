import type {
  GovernorJudgeConfig,
  GovernorJudgeRequest,
  GovernorJudgeVerdict,
} from "./types.ts";

export interface GovernorJudgeProvider {
  readonly modelId: string;
  evaluate(req: GovernorJudgeRequest): Promise<GovernorJudgeVerdict>;
}

export class NoopGovernorJudge implements GovernorJudgeProvider {
  readonly modelId = "noop";

  async evaluate(_req: GovernorJudgeRequest): Promise<GovernorJudgeVerdict> {
    return {
      verdict: "abstain",
      confidence: 0,
      reason: "noop_judge",
      promptTokens: 0,
      completionTokens: 0,
      costUsd: 0,
      latencyMs: 0,
      modelId: this.modelId,
    };
  }
}

interface SessionJudgeBudgetState {
  seenCalls: number;
  lastEvaluatedAtCall: number | null;
  spentCostUsd: number;
}

export interface BudgetedJudgeRunnerOptions {
  timeoutMs?: number;
  nowMs?: () => number;
}

export class BudgetedJudgeRunner {
  private readonly provider: GovernorJudgeProvider | undefined;
  private readonly config: GovernorJudgeConfig;
  private readonly timeoutMs: number;
  private readonly nowMs: () => number;
  private readonly sessions = new Map<string, SessionJudgeBudgetState>();

  constructor(
    provider: GovernorJudgeProvider | undefined,
    config: GovernorJudgeConfig,
    opts?: BudgetedJudgeRunnerOptions,
  ) {
    this.provider = provider;
    this.config = { ...config };
    this.timeoutMs = Math.max(1, opts?.timeoutMs ?? 5000);
    this.nowMs = opts?.nowMs ?? Date.now;
  }

  getSessionCostUsd(sessionId: string): number {
    return this.sessions.get(sessionId)?.spentCostUsd ?? 0;
  }

  resetSession(sessionId: string): void {
    this.sessions.delete(sessionId);
  }

  private abstain(reason: string, latencyMs = 0): GovernorJudgeVerdict {
    return {
      verdict: "abstain",
      confidence: 0,
      reason,
      promptTokens: 0,
      completionTokens: 0,
      costUsd: 0,
      latencyMs,
      modelId: this.provider?.modelId ?? "none",
    };
  }

  async evaluate(req: GovernorJudgeRequest): Promise<GovernorJudgeVerdict> {
    if (!this.config.enabled) {
      return this.abstain("judge_disabled");
    }
    if (!this.provider) {
      return this.abstain("no_provider");
    }

    let state = this.sessions.get(req.sessionId);
    if (!state) {
      state = { seenCalls: 0, lastEvaluatedAtCall: null, spentCostUsd: 0 };
      this.sessions.set(req.sessionId, state);
    }

    state.seenCalls += 1;

    const minInterval = Math.max(1, this.config.minIntervalCalls);
    if (
      state.lastEvaluatedAtCall !== null &&
      state.seenCalls - state.lastEvaluatedAtCall < minInterval
    ) {
      return this.abstain("interval_gated");
    }

    if (state.spentCostUsd >= this.config.maxCostUsdPerSession) {
      return this.abstain("cost_cap_exceeded");
    }

    state.lastEvaluatedAtCall = state.seenCalls;
    const startMs = this.nowMs();

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const verdict = await Promise.race<GovernorJudgeVerdict>([
        this.provider.evaluate(req),
        new Promise<GovernorJudgeVerdict>((_resolve, reject) => {
          timer = setTimeout(() => {
            reject(new Error(`judge_timeout_${this.timeoutMs}ms`));
          }, this.timeoutMs);
        }),
      ]);

      const elapsedMs = Math.max(0, this.nowMs() - startMs);
      const costUsd = Number.isFinite(verdict.costUsd) && verdict.costUsd > 0 ? verdict.costUsd : 0;
      state.spentCostUsd += costUsd;

      return {
        ...verdict,
        costUsd,
        latencyMs:
          Number.isFinite(verdict.latencyMs) && verdict.latencyMs > 0
            ? verdict.latencyMs
            : elapsedMs,
        modelId: verdict.modelId || this.provider.modelId,
      };
    } catch (err) {
      const elapsedMs = Math.max(0, this.nowMs() - startMs);
      const msg = err instanceof Error ? err.message : String(err);
      return this.abstain(`judge_error:${msg}`, elapsedMs);
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  }
}
