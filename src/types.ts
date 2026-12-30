import type { McpContentBlock } from "./mcp-gateway/multimodal-extractor.ts";
import type { SnippetSource } from "./snippets/snippet-store.ts";

export type TransportKind = "stdio" | "streamable-http" | "in-process" | "unknown";

export type VerificationClass =
  | "VERIFIED_WORKING"
  | "PRESENT_UNVERIFIED"
  | "CONFIGURED_UNREACHABLE"
  | "ADAPTER_ONLY"
  | "MISSING_INFO";

export type RiskClass = "read_only" | "mutating" | "destructive" | "external_network";

export type PolicyAction = "allow" | "require_confirmation" | "deny";

export type AgentContext = {
  agentId: string;
  sessionId: string;
  projectId?: string;
  priority?: number;
  requestId?: string;
};

export type MemoryTrustState = "observed" | "candidate" | "validated" | "deprecated";

export type MemoryScope = {
  scopeType: "global" | "project" | "agent";
  scopeId: string;
};

export type MemoryKind = "snippet" | "workflow" | "tool_knowledge" | "failure";

export type TrustEvidence = {
  verifiedExecutions?: number;
  lastVerificationStatus?: "verified" | "unverified" | "failed" | "partial";
  operatorApproved?: boolean;
  reason?: string;
};

export type VerificationStatus = "verified" | "unverified" | "failed" | "partial";

export type AssertionOp = "equals" | "contains" | "notEmpty" | "countGte" | "exists";

export interface AssertionSpec {
  path: string;
  op: AssertionOp;
  expected?: unknown;
}

export interface AssertionResult {
  path: string;
  op: AssertionOp;
  expected?: unknown;
  actual?: unknown;
  passed: boolean;
  message?: string;
}

export type VerificationPolicy = "none" | "auto" | "strict" | "goldfish";

export interface VerificationOptions {
  policy?: VerificationPolicy;
  assertions?: AssertionSpec[];
}

export interface OperationStageTrace {
  requested: Record<string, unknown>;
  dispatched: Record<string, unknown>;
  toolResponse: Record<string, unknown>;
  stateChange: Record<string, unknown>;
  verifiedOutcome: {
    status: VerificationStatus;
    summary: string;
    checkedAt: string;
    verifierId?: string;
    [key: string]: unknown;
  };
}

export interface VerificationReport {
  verificationStatus: VerificationStatus;
  stages: OperationStageTrace;
  assertions: AssertionResult[];
  evidence: Record<string, unknown>;
  checkedAt: string;
  verifierId?: string;
}

export interface ToolKnowledgeSummary {
  reliabilityRate: number;
  runs: number;
  successes: number;
  failures: number;
  recentCauses: string[];
  notes: string[];
}

export type OperationSafetyClass =
  | "read_only"
  | "idempotent"
  | "mutating"
  | "destructive"
  | "approval_required";

export interface PlannedOperation {
  id: string;
  capabilityId: string;
  serverId?: string;
  safetyClass: OperationSafetyClass;
  riskWeight: number;
  policyAction: PolicyAction;
  reason: string;
  dependsOn: string[];
}

export interface ExecutionWave {
  waveIndex: number;
  parallel: boolean;
  steps: PlannedOperation[];
}

export interface ExecutionPlan {
  planId: string;
  valid: boolean;
  mode: "single" | "workflow" | "code";
  riskScore: number;
  requiresApproval: boolean;
  waves: ExecutionWave[];
  dependencyEdges: Array<{ from: string; to: string }>;
  warnings: string[];
  recoveryHints: string[];
  errors?: string[];
}

export interface ServerConnectionConfig {
  serverId: string;
  displayName?: string;
  description?: string;
  transport: TransportKind;
  command?: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  inheritEnv?: string[];
  url?: string;
  headers?: Record<string, string>;
  allowedTools?: string[];
  blockedTools?: string[];
  pluginRoot?: string;
  timeoutMs?: number;
  startupTimeoutMs?: number;
  toolTimeoutMs?: number;
  maxConcurrent?: number;
  defaultCategory?: string;
  defaultRiskClass?: RiskClass;
  defaultPolicyAction?: PolicyAction;
  sourceClient?: string;
  sourceFile?: string;
  pluginId?: string;
  sourceServerId?: string;
  idleTimeoutMs?: number;
  prerequisitePorts?: number[];
  passthroughRecommended?: boolean;
  disabled?: boolean;
  originSource: string;
  verificationClass?: VerificationClass;
  authMode?: string;
}

export interface ServerRecord extends ServerConnectionConfig {
  version?: string;
  protocolVersion?: string;
  state: "REGISTERED" | "CONNECTED" | "DEGRADED" | "PREREQUISITE_OFFLINE" | "COLD_ONLY";
  toolCount: number;
  resourcesJson?: string;
  promptsJson?: string;
  lastIntrospectedAt?: string;
  lastError?: string;
}

export interface OriginalCapabilityMetadata {
  serverName: string;
  serverVersion?: string;
  protocolVersion?: string;
  toolName: string;
  description: string;
  inputSchema: Record<string, unknown>;
  outputSchema?: Record<string, unknown> | null;
  annotations?: Record<string, unknown> | null;
  sourceType: "LIVE_MCP" | "CACHE_SNAPSHOT";
  rawSchemaSha256: string;
  sourceClient?: string;
  sourceFile?: string;
  pluginId?: string;
  sourceServerId?: string;
}

export interface EnrichedCapabilityMetadata {
  category: string;
  tags: string[];
  riskClass: RiskClass;
  authMode: string;
  prerequisitePorts: number[];
  envRequired: string[];
  enabledInPilot: boolean;
  timeoutMs: number;
  rateLimitPerMin: number;
  policyAction?: PolicyAction;
  allowedModes?: ("single" | "workflow" | "code")[];
  notes?: string;
}

export interface DerivedCapabilityMetadata {
  canonicalId: string;
  serverId: string;
  codeNamespace: string;
  codeMethod: string;
  summaryCompact: string;
  paramNames: string[];
  requiredParams: string[];
  schemaBytes: number;
  estimatedTokens: number;
  collisionGroup: string | null;
  updatedAt: string;
}

export interface CapabilityRecord {
  original: OriginalCapabilityMetadata;
  enriched: EnrichedCapabilityMetadata;
  derived: DerivedCapabilityMetadata;
}

export interface SearchQuery {
  query?: string;
  category?: string;
  serverId?: string;
  includeCold?: boolean;
  onlyEnabledProfile?: boolean;
  limit?: number;
  includeMemory?: boolean;
  agentId?: string;
  sessionId?: string;
  projectId?: string;
  requestId?: string;
}

export interface CompactCapabilityHit {
  canonicalId: string;
  serverId: string;
  toolName: string;
  codeCall: string;
  summary: string;
  category: string;
  requiredParams: string[];
  optionalParamCount: number;
  sourceType: "LIVE_MCP" | "CACHE_SNAPSHOT";
  sourceClient?: string;
  pluginId?: string;
  sourceServerId?: string;
  enabledInActiveProfile: boolean;
  prerequisiteOk: boolean;
  schemaTokensEst: number;
  score: number;
  similarTools: string[];
  ecosystemRouter?: string;
}

export interface CapabilityDetailRecord {
  canonicalId: string;
  serverId: string;
  toolName: string;
  codeCall: string;
  description: string;
  category: string;
  riskClass: RiskClass;
  policyAction: PolicyAction;
  enabledInActiveProfile: boolean;
  prerequisitePorts: number[];
  prerequisiteOk: boolean;
  sourceType: "LIVE_MCP" | "CACHE_SNAPSHOT";
  rawSchemaSha256: string;
  sourceClient?: string;
  sourceFile?: string;
  pluginId?: string;
  sourceServerId?: string;
  typescriptSignature?: string;
  inputSchema?: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  annotations?: Record<string, unknown>;
  toolKnowledge?: ToolKnowledgeSummary;
  latencyStats?: {
    count: number;
    p95Ms: number;
    avgMs: number;
    errorRate: number;
  };
}

export type WorkflowNodeState =
  | "PENDING"
  | "RUNNING"
  | "COMPLETED"
  | "FAILED"
  | "SKIPPED"
  | "COMPENSATED"
  | "CANCELLED";

export interface WorkflowRetryPolicy {
  maxAttempts: number;
  backoffMs?: number;
  retryOn?: string[];
}

export interface WorkflowCompensationAction {
  capabilityId: string;
  arguments: Record<string, unknown>;
}

export interface WorkflowStepInput {
  id: string;
  capabilityId: string;
  arguments: Record<string, unknown>;
  dependsOn?: string[];
  timeoutMs?: number;
  retry?: WorkflowRetryPolicy;
  compensate?: WorkflowCompensationAction;
  onFailure?: "abort" | "skip_dependents" | "continue";
  idempotencyKey?: string;
}

export interface WorkflowTemplate {
  templateId: string;
  name: string;
  description: string;
  version: number;
  parametersSchema?: Record<string, unknown>;
  steps: WorkflowStepInput[];
  createdAt: string;
  updatedAt: string;
}

export interface WorkerdExecutionLimits {
  cpuMs: number;
  subRequests: number;
  maxLogChars: number;
}

export interface SaveAsSnippetInput {
  name: string;
  description: string;
  tags?: string[];
  required_servers?: string[];
  source?: SnippetSource;
}

export interface ExecuteRequest {
  mode: "single" | "workflow" | "code";
  capabilityId?: string;
  arguments?: Record<string, unknown>;
  steps?: WorkflowStepInput[];
  code?: string;
  snippet_id?: string;
  save_as_snippet?: SaveAsSnippetInput;
  timeoutMs?: number;
  maxResultBytes?: number;
  allowedServers?: string[];
  executionId?: string;
  requestId?: string;
  approvalToken?: string;
  agentContext?: AgentContext;
  verify?: VerificationOptions;
}

export interface ExecuteResponse {
  executionId: string;
  status: "COMPLETED" | "FAILED" | "PENDING_CONFIRMATION" | "DENIED";
  mode: "single" | "workflow" | "code";
  invocationsCount: number;
  durationMs: number;
  serversTouched: string[];
  rawResultBytes: number;
  returnedBytes: number;
  contextReductionPct?: number;
  truncated?: boolean;
  originalBytes?: number;
  spillPath?: string;
  data?: unknown;
  savedSnippetId?: string;
  warnings?: string[];
  cacheTtlWarning?: string;
  contentBlocks?: McpContentBlock[];
  logs?: string[];
  error?: {
    code: string;
    message: string;
    details?: unknown;
  };
  idempotentReplay?: boolean;
  deliveryGuarantee?: "at_most_once" | "at_least_once_idempotent";
  verification?: VerificationReport;
  compensatedSteps?: Array<{ id: string; capabilityId: string; ok: boolean; error?: string }>;
  partialWorkflow?: {
    completedSteps: Array<{ id: string; capabilityId: string; ok: boolean; data: unknown }>;
    failedStep?: { id: string; capabilityId: string; error: string };
    skippedSteps: string[];
  };
}

export interface ExecutionStatusRecord {
  executionId: string;
  mode: "single" | "workflow" | "code";
  status: "RUNNING" | "COMPLETED" | "FAILED" | "PENDING_CONFIRMATION" | "APPROVED" | "DENIED";
  targetSummary: string;
  invocationsCount: number;
  durationMs: number;
  rawResultBytes: number;
  returnedBytes: number;
  serversTouched: string[];
  createdAt: string;
  updatedAt: string;
  errorCode?: string;
  errorMessage?: string;
  resultPreview?: unknown;
  rawResult?: unknown;
  verificationStatus?: VerificationStatus;
  agentId?: string;
  sessionId?: string;
  projectId?: string;
  requestId?: string;
}

export interface ProcessMemoryStats {
  hostRssMb: number;
  workerdRssMb: number | null;
  workerdPids: number[];
  sampledAt: string;
}

export interface AdaptiveOptimizationRecord {
  id: string;
  kind: "read_cache" | "batch_size" | "prefetch";
  baselineP95Ms: number;
  currentP95Ms: number;
  trigger: string;
  expectedImprovementPct: number;
  regressionThresholdPct: number;
  status: "active" | "rolled_back";
}
