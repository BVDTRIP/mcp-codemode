export interface GovernorThresholds {
  minTurns: number;
  editChurn: number;
  distinctEditFiles: number;
  errorOutputs: number;
  stagnation: number;
  envelopeMargin: number;
  envelopePct: number;
  envelopeMinSamples: number;
  backstopMult: number;
  maxNudges: number;
}

export const DEFAULT_GOVERNOR_THRESHOLDS: Readonly<GovernorThresholds> = Object.freeze({
  minTurns: 20,
  editChurn: 4,
  distinctEditFiles: 3,
  errorOutputs: 6,
  stagnation: 0.2,
  envelopeMargin: 1.25,
  envelopePct: 90,
  envelopeMinSamples: 5,
  backstopMult: 2.5,
  maxNudges: 1,
});

export interface GovernorTurnEvent {
  projectId: string;
  sessionId: string;
  turnId?: string;
  capabilityId: string;
  ok: boolean;
  isEdit?: boolean;
  target?: string;
  errorSignature?: string;
}

export interface LoopAdvisory {
  kind: "nudge" | "still_stuck";
  reason: string;
  message: string;
  toolCalls: number;
  errorCount: number;
  stagnationRatio: number;
  envelope: number | null;
}

export interface ProjectEnvelopeStats {
  projectId: string;
  sampleCount: number;
  p90: number | null;
  effectiveThreshold: number;
}

export interface DistilledFact {
  id: string;
  projectId: string;
  category:
    | "missing_binary"
    | "shell_syntax"
    | "venv_or_path"
    | "permission_or_hook"
    | "tool_schema_mismatch";
  fingerprint: string;
  factText: string;
  hits: number;
  confidence: number;
  updatedAt: string;
}

export interface ServerUsageRecord {
  projectId: string;
  serverId: string;
  uses: number;
  lastUsedAt: string;
}

export interface PruneProposal {
  projectId: string;
  serverId: string;
  reason: string;
  sessionsObserved: number;
  promptsObserved: number;
  uses: number;
}

export interface GovernorStatusSnapshot {
  enabled: boolean;
  projectId: string;
  envelope: ProjectEnvelopeStats;
  activeFacts: number;
  prunedServers: string[];
  pruneProposals: PruneProposal[];
  recentLoopEvents: number;
}
