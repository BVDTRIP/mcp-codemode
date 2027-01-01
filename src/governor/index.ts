import type { DatabaseSync } from "node:sqlite";
import {
  CapabilityPruner,
  PROTECTED_CORE_SERVERS,
  type CapabilityPrunerOptions,
} from "./capability-pruner.ts";
import { FactDistiller, type FactObservationInput } from "./fact-distiller.ts";
import { LoopGovernor, type LoopGovernorOptions } from "./loop-governor.ts";
import type { GovernorStatusSnapshot, GovernorThresholds } from "./types.ts";
import { resolveGovernorConfig } from "./config.ts";
import type { GovernorConfig, GovernorMode, GovernorObservationEvent, GuardAdvisory } from "./types.ts";
import { applyGovernorMigrations } from "./migrations.ts";
import { ExperienceEngine } from "./experience-engine.ts";
import { ContextOptimizer, type PayloadAnalysisInput } from "./context-optimizer.ts";
import { ResourceOptimizer } from "./resource-optimizer.ts";
import { ExecutionGuard } from "./execution-guard.ts";
import { GovernorAccounting } from "./accounting.ts";
import { ObservationIngestor } from "./host-adapters.ts";
import { BudgetedJudgeRunner, NoopGovernorJudge } from "./judge.ts";

export * from "./types.ts";
export * from "./config.ts";
export * from "./migrations.ts";
export * from "./judge.ts";
export * from "./experience-engine.ts";
export * from "./context-optimizer.ts";
export * from "./resource-optimizer.ts";
export * from "./execution-guard.ts";
export * from "./accounting.ts";
export * from "./host-adapters.ts";
export {
  CapabilityPruner,
  FactDistiller,
  LoopGovernor,
  PROTECTED_CORE_SERVERS,
};
export type { CapabilityPrunerOptions, FactObservationInput, LoopGovernorOptions };

export function isGovernorEnabled(): boolean {
  const gov = process.env.CODEMODE_GOVERNOR?.trim().toLowerCase();
  if (gov === "0" || gov === "false") return false;
  const disable = process.env.CODEMODE_DISABLE_GOVERNOR?.trim().toLowerCase();
  if (disable === "1" || disable === "true") return false;
  return true;
}

export interface ExecutionGovernorOptions {
  thresholds?: Partial<GovernorThresholds>;
  turnIdleMs?: number;
  maxFacts?: number;
  maxTokens?: number;
  minSessions?: number;
  minPrompts?: number;
  protectedServers?: string[];
  config?: Partial<GovernorConfig>;
}

export class ExecutionGovernor {
  readonly loop: LoopGovernor;
  readonly facts: FactDistiller;
  readonly pruner: CapabilityPruner;
  readonly config: GovernorConfig;
  readonly experience: ExperienceEngine;
  readonly optimizer: ResourceOptimizer;
  readonly guard: ExecutionGuard;
  readonly context: ContextOptimizer;
  readonly accounting: GovernorAccounting;
  readonly ingestor: ObservationIngestor;
  private readonly firedFacts = new Map<string, Set<string>>();
  readonly judge: BudgetedJudgeRunner;

  constructor(db: DatabaseSync, opts?: ExecutionGovernorOptions) {
    applyGovernorMigrations(db);
    this.config = resolveGovernorConfig(opts?.config);
    this.loop = new LoopGovernor(db, {
      ...opts?.thresholds,
      ...(opts?.turnIdleMs !== undefined ? { turnIdleMs: opts.turnIdleMs } : {}),
    });
    this.facts = new FactDistiller(db, {
      maxFacts: opts?.maxFacts,
      maxTokens: opts?.maxTokens,
    });
    this.pruner = new CapabilityPruner(db, {
      minSessions: opts?.minSessions,
      minPrompts: opts?.minPrompts,
      protectedServers: opts?.protectedServers,
    });
    this.experience = new ExperienceEngine(db, this.config.experience);
    this.optimizer = new ResourceOptimizer(db, this.config.resourceOptimizer);
    this.guard = new ExecutionGuard(db, {
      thresholds: { ...this.config.executionGuard.thresholds, ...opts?.thresholds },
      readLoopRepeatThreshold: this.config.executionGuard.readLoopRepeatThreshold,
      maxNudges: opts?.thresholds?.maxNudges ?? this.config.executionGuard.maxNudges,
      turnIdleMs: opts?.turnIdleMs,
    });
    this.context = new ContextOptimizer(this.config.contextOptimizer);
    this.accounting = new GovernorAccounting(db);
    this.ingestor = new ObservationIngestor(db);
    this.judge = new BudgetedJudgeRunner(undefined, this.config.judge);
  }

  isEnabled(): boolean {
    return this.getMode() !== "disabled";
  }

  getMode(): GovernorMode {
    return isGovernorEnabled() ? this.config.mode : "disabled";
  }

  isObserving(): boolean {
    return this.isEnabled();
  }

  isIntervening(): boolean {
    return this.getMode() === "active";
  }

  observeToolInvocation(event: GovernorObservationEvent): {
    advisory?: GuardAdvisory;
    contextAdvisory?: string;
    contextualFacts?: string;
  } {
    const mode = this.getMode();
    if (mode === "disabled") return {};
    const started = performance.now();
    try {
      const result = this.ingestor.ingest(event);
      if (!result.accepted) return {};
      event = result.event;
    } catch {}
    if (this.config.resourceOptimizer.enabled) try {
      this.optimizer.recordUsage({
        projectId: event.projectId,
        sessionId: event.sessionId,
        serverId: event.serverId ?? (event.capabilityId?.split("__")[0] ?? ""),
        capabilityId: event.capabilityId,
        ok: event.ok,
        bytesOut: event.bytesOut,
        restoreRestrictions: mode === "active",
      });
    } catch {}
    if (this.config.experience.enabled) try {
      this.experience.observe({
        projectId: event.projectId,
        sessionId: event.sessionId,
        capabilityId: event.capabilityId ?? "unknown",
        ok: event.ok,
        errorText: event.errorText,
        target: event.target,
      });
    } catch {}
    let advisory: GuardAdvisory | undefined;
    if (this.config.executionGuard.enabled) try {
      advisory = this.guard.recordInvocation({
        projectId: event.projectId,
        sessionId: event.sessionId,
        turnId: event.turnId,
        capabilityId: event.capabilityId ?? "unknown",
        ok: event.ok,
        isEdit: event.isEdit,
        target: event.target,
        errorText: event.errorText,
        argsHash: event.argsHash,
        agentId: event.agentId,
        verificationStatus: event.verificationStatus,
      });
    } catch {}
    if (this.config.accounting.enabled) try {
      this.accounting.recordEvent({
        projectId: event.projectId,
        sessionId: event.sessionId,
        eventKind: "tool_invocation",
        addedLatencyMs: performance.now() - started,
      });
    } catch {}

    if (mode === "observe_only") {
      return {};
    }

    const result: { advisory?: GuardAdvisory; contextAdvisory?: string; contextualFacts?: string } = {};
    if (advisory) result.advisory = advisory;
    return result;
  }

  retrieveContextualFacts(input: Parameters<ExperienceEngine["matchContextualFacts"]>[0]): string | undefined {
    if (!this.isIntervening() || !this.config.experience.enabled || !input.query) return undefined;
    const key = JSON.stringify([input.projectId, input.sessionId]);
    const fired = this.firedFacts.get(key) ?? new Set<string>();
    const matches = this.experience.matchContextualFacts(input)
      .filter((fact) => fact.confirmations >= this.config.experience.minConfirmations && !fired.has(fact.id));
    if (!matches.length) return undefined;
    this.firedFacts.delete(key);
    this.firedFacts.set(key, fired);
    if (this.firedFacts.size > 512) this.firedFacts.delete(this.firedFacts.keys().next().value!);
    for (const fact of matches) {
      fired.add(fact.id);
      if (fired.size > 64) fired.delete(fired.keys().next().value!);
    }
    const text = matches.map((fact) => `- ${fact.factText}`).join("\n");
    if (this.config.accounting.enabled) {
      try {
        this.accounting.recordEvent({ projectId: input.projectId, sessionId: input.sessionId,
          eventKind: "context_fact", overheadTokens: this.context.estimateTokens(text).tokens });
      } catch { /* Accounting must not block context delivery. */ }
    }
    return text;
  }

  observeReturnedPayload(input: PayloadAnalysisInput): string | undefined {
    const mode = this.getMode();
    if (mode === "disabled" || !this.config.contextOptimizer.enabled) return undefined;
    const started = performance.now();
    try {
      const analysis = this.context.analyzePayload(input);
      const advisory = mode === "active" ? analysis.advisory : undefined;
      if (this.config.accounting.enabled) {
        try {
          this.accounting.recordEvent({
            projectId: input.projectId,
            sessionId: input.sessionId,
            eventKind: "returned_payload",
            baselineTokens: analysis.tokenEstimate.tokens,
            finalTokens: analysis.tokenEstimate.tokens,
            overheadTokens: advisory ? this.context.estimateTokens(advisory).tokens : 0,
            tokenMethod: analysis.tokenEstimate.method,
            addedLatencyMs: performance.now() - started,
          });
        } catch { /* Accounting must not block delivery. */ }
      }
      return advisory;
    } catch {
      return undefined;
    }
  }

  getStatus(projectId: string, enabledServers: string[]) {
    const mode = this.getMode();
    const base: GovernorStatusSnapshot = {
      enabled: mode !== "disabled",
      projectId,
      envelope: this.guard.getEnvelope(projectId),
      activeFacts: this.experience.listFacts(projectId).filter((fact) => fact.confirmations >= this.config.experience.minConfirmations).length,
      prunedServers: Array.from(this.pruner.getPrunedServers(projectId)).sort(),
      pruneProposals: this.pruner.computeProposals(projectId, enabledServers),
      recentLoopEvents: this.loop.getRecentLoopEventCount(projectId),
    };
    return {
      ...base,
      mode,
      accounting: this.accounting.getSummary(projectId),
      visibility: this.ingestor.getHostVisibilityReport(projectId),
      excludedCapabilities: Array.from(this.optimizer.getExcludedCapabilities(projectId)).sort(),
    };
  }

  flush(): void {
    this.loop.flushActiveTurns();
    this.guard.flushActiveTurns();
  }
}
