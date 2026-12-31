import type { DatabaseSync } from "node:sqlite";
import {
  CapabilityPruner,
  PROTECTED_CORE_SERVERS,
  type CapabilityPrunerOptions,
} from "./capability-pruner.ts";
import { FactDistiller, type FactObservationInput } from "./fact-distiller.ts";
import { LoopGovernor, type LoopGovernorOptions } from "./loop-governor.ts";
import type { GovernorStatusSnapshot, GovernorThresholds } from "./types.ts";

export * from "./types.ts";
export {
  CapabilityPruner,
  FactDistiller,
  LoopGovernor,
  PROTECTED_CORE_SERVERS,
};
export type { CapabilityPrunerOptions, FactObservationInput, LoopGovernorOptions };

export function isGovernorEnabled(): boolean {
  const gov = process.env.CODEMODE_GOVERNOR?.trim().toLowerCase();
  if (gov === "0" || gov === "false") {
    return false;
  }
  const disable = process.env.CODEMODE_DISABLE_GOVERNOR?.trim().toLowerCase();
  if (disable === "1" || disable === "true") {
    return false;
  }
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
}

export class ExecutionGovernor {
  readonly loop: LoopGovernor;
  readonly facts: FactDistiller;
  readonly pruner: CapabilityPruner;

  constructor(db: DatabaseSync, opts?: ExecutionGovernorOptions) {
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
  }

  isEnabled(): boolean {
    return isGovernorEnabled();
  }

  getStatus(projectId: string, enabledServers: string[]): GovernorStatusSnapshot {
    return {
      enabled: isGovernorEnabled(),
      projectId,
      envelope: this.loop.getEnvelope(projectId),
      activeFacts: this.facts.getProjectFacts(projectId).length,
      prunedServers: Array.from(this.pruner.getPrunedServers(projectId)).sort(),
      pruneProposals: this.pruner.computeProposals(projectId, enabledServers),
      recentLoopEvents: this.loop.getRecentLoopEventCount(projectId),
    };
  }
}
