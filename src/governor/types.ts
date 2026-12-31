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

export type GovernorMode = "active" | "observe_only" | "disabled";

export interface GovernorExperienceConfig {
  enabled: boolean;
  maxFacts: number;
  maxTokens: number;
  minConfirmations: number;
  decayGamma: number;
  contradictionLambda: number;
}

export interface GovernorResourceOptimizerConfig {
  enabled: boolean;
  minSessions: number;
  minPrompts: number;
  rareUseThreshold: number;
  protectedServers: string[];
}

export interface GovernorExecutionGuardConfig {
  enabled: boolean;
  thresholds: GovernorThresholds;
  readLoopRepeatThreshold: number;
  maxNudges: number;
}

export interface GovernorContextOptimizerConfig {
  enabled: boolean;
  largePayloadTokens: number;
  duplicateWindowSize: number;
}

export interface GovernorAccountingConfig {
  enabled: boolean;
}

export interface GovernorJudgeConfig {
  enabled: boolean;
  maxCostUsdPerSession: number;
  minIntervalCalls: number;
}

export interface GovernorConfig {
  mode: GovernorMode;
  experience: GovernorExperienceConfig;
  resourceOptimizer: GovernorResourceOptimizerConfig;
  executionGuard: GovernorExecutionGuardConfig;
  contextOptimizer: GovernorContextOptimizerConfig;
  accounting: GovernorAccountingConfig;
  judge: GovernorJudgeConfig;
}

export type FactScope = "global" | "project" | "session";

export type FactLifecycleState =
  | "candidate"
  | "verified"
  | "active"
  | "decayed"
  | "invalidated";

export interface FactDetector {
  kind: "regex" | "capability_error" | "target_pattern";
  pattern: string;
  capabilityPrefix?: string;
}

export interface ExperienceFact extends DistilledFact {
  scope: FactScope;
  state: FactLifecycleState;
  detector?: FactDetector;
  confirmations: number;
  contradictions: number;
  capabilityRevision?: number;
  version: number;
}

export type RestrictionLevel =
  | "discovery_exclude"
  | "context_exclude"
  | "disabled"
  | "auth_revoked";

export interface CapabilityOptimizationProposal {
  projectId: string;
  serverId: string;
  capabilityId?: string;
  targetKind: "server" | "capability";
  recommendedLevel: RestrictionLevel;
  reason: string;
  sessionsObserved: number;
  promptsObserved: number;
  uses: number;
  estimatedSchemaTokensSaved: number;
}

export interface TokenEstimate {
  bytes: number;
  chars: number;
  tokens: number;
  method: "tokenizer" | "heuristic_cl100k_approx";
  isEstimate: boolean;
}

export interface ContextAnalysisResult {
  tokenEstimate: TokenEstimate;
  isDuplicatePayload: boolean;
  duplicateOfHash?: string;
  isOversized: boolean;
  advisory?: string;
}

export interface AccountingEventInput {
  projectId: string;
  sessionId: string;
  eventKind: string;
  baselineTokens?: number;
  finalTokens?: number;
  grossSavedTokens?: number;
  overheadTokens?: number;
  netSavedTokens?: number;
  judgeCostUsd?: number;
  distillationCostUsd?: number;
  addedLatencyMs?: number;
  callsAvoided?: number;
  errorsAvoided?: number;
  tokenMethod?: "tokenizer" | "heuristic_cl100k_approx";
}

export interface AccountingSummary {
  baselineTokens: number;
  finalTokens: number;
  grossSavedTokens: number;
  overheadTokens: number;
  netSavedTokens: number;
  judgeCostUsd: number;
  distillationCostUsd: number;
  addedLatencyMs: number;
  callsAvoided: number;
  errorsAvoided: number;
  eventCount: number;
  tokenMethod: "tokenizer" | "heuristic_cl100k_approx";
}

export type HostId =
  | "codemode"
  | "antigravity"
  | "codex"
  | "claude-code"
  | "opencode"
  | "generic";

export type ObservationMode = "full" | "partial";

export interface GovernorObservationEvent {
  eventId: string;
  hostId: HostId;
  observationMode: ObservationMode;
  projectId: string;
  sessionId: string;
  agentId?: string;
  taskId?: string;
  turnId?: string;
  executionMode: "single" | "workflow" | "code" | "external_hook";
  invocationId?: string;
  capabilityId?: string;
  serverId?: string;
  argsHash?: string;
  ok: boolean;
  isEdit?: boolean;
  target?: string;
  bytesIn?: number;
  bytesOut?: number;
  durationMs?: number;
  errorText?: string;
  verificationStatus?: "verified" | "partial" | "failed" | "unverified";
  timestampMs?: number;
}

export interface GovernorJudgeRequest {
  projectId: string;
  sessionId: string;
  kind: string;
  summary: string;
  context?: Record<string, unknown>;
}

export interface GovernorJudgeVerdict {
  verdict: "proceed" | "nudge" | "prune" | "keep" | "abstain";
  confidence: number;
  reason: string;
  promptTokens: number;
  completionTokens: number;
  costUsd: number;
  latencyMs: number;
  modelId: string;
}

export interface GuardAdvisory extends LoopAdvisory {
  rung: "nudge" | "judge_redirect" | "still_stuck";
  loopType: "edit_churn" | "read_retry" | "error_spiral";
  recoveryVerified?: boolean;
}
