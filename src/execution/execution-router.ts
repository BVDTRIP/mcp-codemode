import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { McpConnectionManager } from "../connection/connection-manager.ts";
import {
  extractMcpContentBlocks,
  redactMcpContentBlocks,
  type McpContentBlock,
} from "../mcp-gateway/multimodal-extractor.ts";
import { isP7Enabled, type OperationalMemory } from "../memory/operational-memory.ts";
import type { McpRegistry } from "../registry/sqlite-registry.ts";
import { redactSecrets, redactText } from "../security/redactor.ts";
import { checkRequiredServers, shouldAutoSaveSnippet, type SnippetStore } from "../snippets/snippet-store.ts";
import {
  AgentCoordinator,
  computeArgsHash,
  computeScopeHash,
  CoordinatorError,
  isP8Enabled,
} from "../orchestration/agent-coordinator.ts";
import type {
  AgentContext,
  ExecuteResponse,
  ExecutionPlan,
  ExecutionStatusRecord,
  SaveAsSnippetInput,
  VerificationOptions,
  VerificationReport,
  WorkflowStepInput,
} from "../types.ts";
import { isP9Enabled, VerificationEngine } from "../verification/verification-engine.ts";
import { isP10Enabled, type AdaptivePerformanceEngine } from "../performance/adaptive-engine.ts";
import type { WorkerdCodeModeHost } from "../worker/workerd-host.ts";
import { ExecutionPlanner } from "./execution-planner.ts";
import type { PolicyEngine } from "./policy-engine.ts";
import { validateToolArguments } from "./schema-validator.ts";
import { isP6Enabled, WorkflowDagEngine } from "./workflow-dag-engine.ts";
import { writePrivateSpillArtifact } from "./spill-manager.ts";
import {
  computeWaterFillBudgets,
  resolveDefaultMaxResultBytes,
} from "./payload-budget.ts";
import { hashArgumentsForTrace, type AgentTraceStore } from "../observability/trace-store.ts";
import type { ExecutionGovernor, LoopAdvisory } from "../governor/index.ts";

export interface GovernorInvocationContext {
  projectId?: string;
  sessionId?: string;
  agentId?: string;
  onAdvisory?: (advisory: LoopAdvisory) => void;
  onFacts?: (facts: string) => void;
}

export interface GovernorResponseAttachment {
  advisory?: LoopAdvisory;
  projectFacts?: string;
  contextAdvisory?: string;
}

export type GovernedExecuteResponse = ExecuteResponse & {
  governor?: GovernorResponseAttachment;
};

export interface UnwrappedMcpCall {
  ok: boolean;
  data: unknown;
  text: string;
  raw: {
    content: Array<Record<string, unknown>>;
    structuredContent?: unknown;
    isError?: boolean;
  };
}

export interface SingleExecuteInput {
  capabilityId: string;
  arguments?: Record<string, unknown>;
  timeoutMs?: number;
  maxResultBytes?: number;
  allowedServers?: string[];
  executionId?: string;
  requestId?: string;
  approvalToken?: string;
  parentExecutionId?: string;
  agentContext?: AgentContext;
  projectId?: string;
  sessionId?: string;
  verify?: VerificationOptions;
}

  export interface WorkflowExecuteInput {
  steps: WorkflowStepInput[];
  timeoutMs?: number;
  maxResultBytes?: number;
  allowedServers?: string[];
  executionId?: string;
  requestId?: string;
  approvalToken?: string;
  idempotencyKey?: string;
  idempotencyTtlMs?: number;
  templateId?: string;
  templateParams?: Record<string, unknown>;
  signal?: AbortSignal;
  agentContext?: AgentContext;
  projectId?: string;
  sessionId?: string;
}

export function unwrapCallToolResult(raw: {
  content: Array<Record<string, unknown>>;
  structuredContent?: unknown;
  isError?: boolean;
}): UnwrappedMcpCall {
  const textParts: string[] = [];
  const nonTextBlocks: Array<Record<string, unknown>> = [];
  for (const block of raw.content ?? []) {
    if (block && block.type === "text" && typeof block.text === "string") {
      textParts.push(block.text);
    } else if (block && typeof block === "object") {
      nonTextBlocks.push(block);
    }
  }
  const text = textParts.join("\n");
  let data: unknown = raw.structuredContent;
  if (nonTextBlocks.length > 0) {
    if (data === undefined) {
      data = raw.content;
    } else if (isPlainObject(data)) {
      data = { ...data, content: nonTextBlocks };
    } else {
      data = { result: data, content: nonTextBlocks };
    }
  } else if (data === undefined) {
    const trimmed = text.trim();
    if ((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]"))) {
      try {
        data = JSON.parse(trimmed);
      } catch {
        data = text;
      }
    } else {
      data = text || raw.content;
    }
  }
  return {
    ok: !raw.isError,
    data,
    text,
    raw,
  };
}

export const DEFAULT_MAX_RESULT_BYTES = resolveDefaultMaxResultBytes(32_768);

export const CACHE_TTL_WARN_MS = 55_000;

export function buildCacheTtlWarning(durationMs: number): string | undefined {
  if (!Number.isFinite(durationMs) || durationMs < CACHE_TTL_WARN_MS) {
    return undefined;
  }
  const sec = (durationMs / 1000).toFixed(1);
  return `Execution took ${sec}s (approaching/exceeding Antigravity 60s Prompt Cache TTL); split heavy calls or lower timeout to preserve cache hits.`;
}

export function computeContextReductionPct(
  rawResultBytes: number,
  returnedBytes: number,
): number {
  if (!Number.isFinite(rawResultBytes) || rawResultBytes <= 0) return 0;
  const safeReturned = Number.isFinite(returnedBytes) && returnedBytes > 0 ? returnedBytes : 0;
  if (safeReturned >= rawResultBytes) return 0;
  return Math.max(
    0,
    Math.round(((rawResultBytes - safeReturned) / rawResultBytes) * 10_000) / 100,
  );
}

export function writeRedactedSpillArtifact(executionId: string, payload: unknown): string | undefined {
  return writePrivateSpillArtifact(executionId, payload)?.spillPath;
}

function safeSliceCodeUnits(str: string, end: number): string {
  let cut = Math.max(0, Math.min(end, str.length));
  if (cut > 0 && cut < str.length) {
    const prevCode = str.charCodeAt(cut - 1);
    if (prevCode >= 0xd800 && prevCode <= 0xdbff) {
      cut--;
    }
  }
  return str.slice(0, cut);
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function jsonUtf8Bytes(value: unknown): number {
  const serialized = JSON.stringify(value ?? null) ?? "null";
  return Buffer.byteLength(serialized, "utf8");
}

const TRUNCATION_MARKER = "--- TRUNCATED ---";
const MIN_STRUCTURAL_SLOT_BYTES = 128;

function isShrinkable(v: unknown): boolean {
  return typeof v === "string" || (typeof v === "object" && v !== null);
}

function floorBytes(value: unknown, maxBytes: number): number {
  const full = jsonUtf8Bytes(value);
  return isShrinkable(value)
    ? Math.min(full, MIN_STRUCTURAL_SLOT_BYTES, Math.max(2, Math.floor(maxBytes / 2)))
    : full;
}

function allocateUtf8Budget(values: unknown[], available: number): number[] {
  return computeWaterFillBudgets(values.map(jsonUtf8Bytes), available);
}

function shrinkStringUtf8(str: string, maxBytes: number): string {
  if (jsonUtf8Bytes(str) <= maxBytes) return str;
  const origBytes = Buffer.byteLength(str, "utf8");
  const fullSuffix = ` ${TRUNCATION_MARKER} ${origBytes} bytes`;
  const suffix =
    jsonUtf8Bytes(fullSuffix) <= maxBytes
      ? fullSuffix
      : jsonUtf8Bytes(TRUNCATION_MARKER) <= maxBytes
        ? TRUNCATION_MARKER
        : "";

  if (!suffix) {
    return TRUNCATION_MARKER.slice(0, Math.max(0, maxBytes - 2));
  }

  let lo = 0;
  let hi = Math.min(str.length, maxBytes);
  let best = suffix;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const cand = safeSliceCodeUnits(str, mid) + suffix;
    if (jsonUtf8Bytes(cand) <= maxBytes) {
      best = cand;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best;
}

function shrinkArrayUtf8(items: unknown[], maxBytes: number): unknown[] {
  const marker = (dropped: number) => `${TRUNCATION_MARKER} ${dropped} more items`;
  const floors = items.map((item) => floorBytes(item, maxBytes));
  const skeleton = (count: number) => 2 + Math.max(0, count - 1);
  let keep = items.length;

  if (floors.reduce((n, f) => n + f, 0) + skeleton(keep) > maxBytes) {
    const tail = jsonUtf8Bytes(marker(items.length)) + 1;
    let used = skeleton(0) + tail;
    keep = 0;
    while (keep < items.length && used + floors[keep] + 1 <= maxBytes) {
      used += floors[keep] + 1;
      keep++;
    }
  }

  const kept = items.slice(0, keep);
  const dropped = items.length - keep;
  const tail = dropped > 0 ? jsonUtf8Bytes(marker(dropped)) + (keep > 0 ? 1 : 0) : 0;
  const allocation = allocateUtf8Budget(kept, maxBytes - skeleton(keep) - tail);
  const out = kept.map((item, i) => shrinkValueUtf8(item, allocation[i]));
  if (dropped > 0 && jsonUtf8Bytes([...out, marker(dropped)]) <= maxBytes) {
    out.push(marker(dropped));
  }
  return out;
}

function shrinkObjectUtf8(
  obj: Record<string, unknown>,
  maxBytes: number,
  markTruncatedRoot: boolean,
): Record<string, unknown> {
  const baseEntries: Array<[string, unknown]> = markTruncatedRoot
    ? [["_truncated", true], ...Object.entries(obj).filter(([k]) => k !== "_truncated")]
    : Object.entries(obj);

  let markerKey = TRUNCATION_MARKER;
  while (markerKey in obj) markerKey += " ";

  const keyCost = (key: string) => jsonUtf8Bytes(key) + 1;
  const floors = baseEntries.map(([k, v]) => keyCost(k) + floorBytes(v, maxBytes));
  const floorOf = (bytes: number) =>
    Math.min(bytes, MIN_STRUCTURAL_SLOT_BYTES, Math.max(2, Math.floor(maxBytes / 2)));

  // Never drop _truncated when markTruncatedRoot is true; drop largest values first
  const droppableIndices = baseEntries
    .map((_, i) => i)
    .filter((i) => !(markTruncatedRoot && baseEntries[i][0] === "_truncated"))
    .sort((a, b) => jsonUtf8Bytes(baseEntries[b][1]) - jsonUtf8Bytes(baseEntries[a][1]));

  const dropped = new Set<number>();
  let present = baseEntries.length;
  let floorsSum = floors.reduce((n, f) => n + f, 0);
  let namesBytes = 0;

  const noteBytesEst = () =>
    Buffer.byteLength(`${dropped.size} keys omitted: `, "utf8") +
    namesBytes +
    2 * Math.max(0, dropped.size - 1);

  const cost = () => {
    const marker = dropped.size > 0 ? keyCost(markerKey) + floorOf(noteBytesEst() + 2) : 0;
    const count = present + (dropped.size > 0 ? 1 : 0);
    return 2 + Math.max(0, count - 1) + floorsSum + marker;
  };

  for (const i of droppableIndices) {
    if (cost() <= maxBytes) break;
    dropped.add(i);
    present--;
    floorsSum -= floors[i];
    namesBytes += Buffer.byteLength(baseEntries[i][0], "utf8");
  }

  const kept = baseEntries.filter((_, i) => !dropped.has(i));
  const omitted = [...dropped].sort((a, b) => a - b).map((i) => baseEntries[i][0]);
  const note = `${omitted.length} keys omitted: ${omitted.join(", ")}`;

  if (cost() > maxBytes) {
    const minimal: Record<string, unknown> = markTruncatedRoot ? { _truncated: true } : {};
    const room = maxBytes - jsonUtf8Bytes(minimal) - keyCost(markerKey) - (markTruncatedRoot ? 1 : 0);
    if (room >= 4) {
      minimal[markerKey] = shrinkStringUtf8(note, room);
    }
    return minimal;
  }

  const all: Array<[string, unknown]> = [...kept];
  if (omitted.length > 0) all.push([markerKey, note]);
  const fixed = 2 + Math.max(0, all.length - 1) + all.reduce((n, [k]) => n + keyCost(k), 0);
  const allocation = allocateUtf8Budget(
    all.map(([, v]) => v),
    maxBytes - fixed,
  );
  const out: Record<string, unknown> = {};
  all.forEach(([k, v], i) => {
    out[k] = shrinkValueUtf8(v, allocation[i]);
  });
  return out;
}

function shrinkValueUtf8(value: unknown, maxBytes: number, markTruncatedRoot = false): unknown {
  if (!markTruncatedRoot && jsonUtf8Bytes(value) <= maxBytes) return value;
  if (typeof value === "string") return shrinkStringUtf8(value, maxBytes);
  if (Array.isArray(value)) return shrinkArrayUtf8(value, maxBytes);
  if (isPlainObject(value)) return shrinkObjectUtf8(value, maxBytes, markTruncatedRoot);
  return value;
}

export function boundExecutionPayload<T>(
  value: T,
  maxBytes?: number,
): { value: T; truncated: boolean; originalBytes: number; returnedBytes: number } {
  const limit = maxBytes !== undefined && maxBytes > 0 ? Math.floor(maxBytes) : DEFAULT_MAX_RESULT_BYTES;
  const serialized = JSON.stringify(value ?? null) ?? "null";
  const originalBytes = Buffer.byteLength(serialized, "utf8");
  if (originalBytes <= limit) {
    return { value, truncated: false, originalBytes, returnedBytes: originalBytes };
  }

  // Structural UTF-8-aware JSON truncation (largest values cut first, valid JSON preserved)
  try {
    const parsed = JSON.parse(serialized);
    const shrunk = shrinkValueUtf8(parsed, limit, isPlainObject(parsed));
    const shrunkBytes = jsonUtf8Bytes(shrunk);
    if (shrunkBytes <= limit) {
      return {
        value: shrunk as T,
        truncated: true,
        originalBytes,
        returnedBytes: shrunkBytes,
      };
    }
  } catch {
    // Fall through to binary-searched fallback
  }

  // Guaranteed UTF-8-safe fallback for very small budgets
  if (typeof value === "string") {
    const bestStr = shrinkStringUtf8(value, limit);
    return {
      value: bestStr as T,
      truncated: true,
      originalBytes,
      returnedBytes: jsonUtf8Bytes(bestStr),
    };
  }

  const buildEnvelope = (previewLen: number) => {
    const truncatedObj = {
      _truncated: true,
      originalBytes,
      maxBytes: limit,
      preview: safeSliceCodeUnits(serialized, previewLen),
    };
    return {
      truncatedObj,
      bytes: jsonUtf8Bytes(truncatedObj),
    };
  };

  let lo = 0;
  let hi = Math.min(serialized.length, limit);
  let best = buildEnvelope(0);
  if (best.bytes > limit) {
    const minimal = { _truncated: true };
    const minimalBytes = jsonUtf8Bytes(minimal);
    if (minimalBytes <= limit) {
      return {
        value: minimal as T,
        truncated: true,
        originalBytes,
        returnedBytes: minimalBytes,
      };
    }
    return {
      value: null as T,
      truncated: true,
      originalBytes,
      returnedBytes: 4,
    };
  }

  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const cand = buildEnvelope(mid);
    if (cand.bytes <= limit) {
      best = cand;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }

  return {
    value: best.truncatedObj as T,
    truncated: true,
    originalBytes,
    returnedBytes: best.bytes,
  };
}

export function boundCompletedSteps(
  steps: Array<{ id: string; capabilityId: string; ok: boolean; data: unknown }>,
  maxBytes: number,
): {
  steps: Array<{ id: string; capabilityId: string; ok: boolean; data: unknown }>;
  truncated: boolean;
  originalBytes: number;
  returnedBytes: number;
} {
  const limit = Math.max(0, Math.floor(maxBytes));
  const redactedSteps = steps.map((s) => ({
    ...s,
    data: redactSecrets(s.data),
  }));
  const originalBytes = jsonUtf8Bytes(redactedSteps);
  if (redactedSteps.length === 0) {
    return {
      steps: [],
      truncated: false,
      originalBytes,
      returnedBytes: 2,
    };
  }
  if (originalBytes <= limit) {
    return {
      steps: redactedSteps,
      truncated: false,
      originalBytes,
      returnedBytes: originalBytes,
    };
  }
  if (limit < 2) {
    return {
      steps: [],
      truncated: true,
      originalBytes,
      returnedBytes: 2,
    };
  }

  const skeletonOverhead = jsonUtf8Bytes(
    redactedSteps.map((s) => ({ id: s.id, capabilityId: s.capabilityId, ok: s.ok, data: null })),
  );
  if (skeletonOverhead < limit) {
    const availableForData = limit - skeletonOverhead;
    const perStepBudget = Math.max(16, Math.floor(availableForData / redactedSteps.length));
    const bounded = redactedSteps.map((s) => ({
      ...s,
      data: boundExecutionPayload(s.data, perStepBudget).value,
    }));
    const boundedBytes = jsonUtf8Bytes(bounded);
    if (boundedBytes <= limit) {
      return {
        steps: bounded,
        truncated: true,
        originalBytes,
        returnedBytes: boundedBytes,
      };
    }
  }

  const compacted = redactedSteps.map((s) => ({
    ...s,
    data: { _truncated: true },
  }));
  const compactedBytes = jsonUtf8Bytes(compacted);
  if (compactedBytes <= limit) {
    return {
      steps: compacted,
      truncated: true,
      originalBytes,
      returnedBytes: compactedBytes,
    };
  }

  // Drop excess steps so the returned array strictly fits within `limit` UTF-8 bytes
  const kept: Array<{ id: string; capabilityId: string; ok: boolean; data: unknown }> = [];
  for (let i = 0; i < compacted.length; i++) {
    const omittedAfter = compacted.length - (i + 1);
    const sentinel =
      omittedAfter > 0
        ? {
            id: "__truncated__",
            capabilityId: "",
            ok: true,
            data: { _truncated: true, omittedSteps: omittedAfter },
          }
        : null;
    const candidate = sentinel ? [...kept, compacted[i], sentinel] : [...kept, compacted[i]];
    if (jsonUtf8Bytes(candidate) <= limit) {
      kept.push(compacted[i]);
    } else {
      break;
    }
  }

  const omittedSteps = compacted.length - kept.length;
  if (omittedSteps > 0) {
    const sentinel = {
      id: "__truncated__",
      capabilityId: "",
      ok: true,
      data: { _truncated: true, omittedSteps },
    };
    const withSentinel = [...kept, sentinel];
    const withSentinelBytes = jsonUtf8Bytes(withSentinel);
    if (withSentinelBytes <= limit) {
      return {
        steps: withSentinel,
        truncated: true,
        originalBytes,
        returnedBytes: withSentinelBytes,
      };
    }
  }

  const keptBytes = jsonUtf8Bytes(kept);
  if (keptBytes <= limit) {
    return {
      steps: kept,
      truncated: true,
      originalBytes,
      returnedBytes: keptBytes,
    };
  }

  return {
    steps: [],
    truncated: true,
    originalBytes,
    returnedBytes: 2,
  };
}

function resolveStepReferences(
  input: unknown,
  stepOutputs: Map<string, { data: unknown; text: string }>,
): unknown {
  if (typeof input === "string") {
    // Full exact replacement if entire string is "$steps.<id>.<path>"
    const exactMatch = /^\$steps\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_.-]+)$/.exec(input);
    if (exactMatch) {
      return lookupPath(stepOutputs.get(exactMatch[1]), exactMatch[2]);
    }
    // Inline string interpolation
    return input.replace(/\$steps\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_.-]+)/g, (_m, stepId, propPath) => {
      const val = lookupPath(stepOutputs.get(stepId), propPath);
      return val === undefined || val === null ? "" : typeof val === "object" ? JSON.stringify(val) : String(val);
    });
  }
  if (Array.isArray(input)) {
    return input.map((v) => resolveStepReferences(v, stepOutputs));
  }
  if (input && typeof input === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
      out[k] = resolveStepReferences(v, stepOutputs);
    }
    return out;
  }
  return input;
}

function lookupPath(root: unknown, dotPath: string): unknown {
  let curr: any = root;
  for (const part of dotPath.split(".")) {
    if (curr === null || curr === undefined) return undefined;
    curr = curr[part];
  }
  return curr;
}

export const MAX_STORED_RAW_RESULT_BYTES = 65_536;
export const MAX_EXECUTION_HISTORY_ROWS = 200;
export const PRUNE_EVERY_N_EXECUTIONS = 25;

export function redactExecuteResponse(resp: ExecuteResponse): ExecuteResponse {
  const redactedData = resp.data !== undefined ? redactSecrets(resp.data) : undefined;
  const redactedLogs = resp.logs ? resp.logs.map((line) => redactText(line)) : undefined;
  const redactedError = resp.error
    ? {
        code: resp.error.code,
        message: redactText(resp.error.message),
        ...(resp.error.details !== undefined ? { details: redactSecrets(resp.error.details) } : {}),
      }
    : undefined;
  const redactedPartialWorkflow = resp.partialWorkflow
    ? {
        completedSteps: resp.partialWorkflow.completedSteps.map((s) => ({
          ...s,
          data: redactSecrets(s.data),
        })),
        ...(resp.partialWorkflow.failedStep
          ? {
              failedStep: {
                ...resp.partialWorkflow.failedStep,
                error: redactText(resp.partialWorkflow.failedStep.error),
              },
            }
          : {}),
        skippedSteps: resp.partialWorkflow.skippedSteps,
      }
    : undefined;

  const redactedContentBlocks = resp.contentBlocks
    ? redactMcpContentBlocks(resp.contentBlocks)
    : undefined;
  const redactedWarnings = resp.warnings ? resp.warnings.map((w) => redactText(w)) : undefined;

  return {
    ...resp,
    ...(resp.data !== undefined ? { data: redactedData } : {}),
    ...(redactedContentBlocks !== undefined ? { contentBlocks: redactedContentBlocks } : {}),
    ...(redactedLogs !== undefined ? { logs: redactedLogs } : {}),
    ...(redactedWarnings !== undefined ? { warnings: redactedWarnings } : {}),
    ...(redactedError !== undefined ? { error: redactedError } : {}),
    ...(redactedPartialWorkflow !== undefined ? { partialWorkflow: redactedPartialWorkflow } : {}),
  };
}

export class ExecutionRouter {
  private readonly registry: McpRegistry;
  private readonly connMgr: McpConnectionManager;
  private readonly policy: PolicyEngine;
  private readonly getEnabledServers: () => Set<string>;
  private readonly activeProfileName: () => string;
  private readonly auditLogPath?: string;
  private readonly snippetStore?: SnippetStore;
  private readonly operationalMemory?: OperationalMemory;
  private readonly agentCoordinator?: AgentCoordinator;
  private readonly verificationEngine: VerificationEngine;
  private readonly adaptiveEngine?: AdaptivePerformanceEngine;
  private readonly traceStore?: AgentTraceStore;
  private readonly governor?: ExecutionGovernor;
  private readonly planner: ExecutionPlanner;
  private readonly dagEngine: WorkflowDagEngine;
  private recordedCount = 0;

  constructor(deps: {
    registry: McpRegistry;
    connectionManager: McpConnectionManager;
    policyEngine: PolicyEngine;
    getEnabledServers: () => Set<string>;
    activeProfileName: () => string;
    auditLogPath?: string;
    snippetStore?: SnippetStore;
    operationalMemory?: OperationalMemory;
    agentCoordinator?: AgentCoordinator;
    verificationEngine?: VerificationEngine;
    adaptiveEngine?: AdaptivePerformanceEngine;
    traceStore?: AgentTraceStore;
    governor?: ExecutionGovernor;
  }) {
    this.registry = deps.registry;
    this.connMgr = deps.connectionManager;
    this.policy = deps.policyEngine;
    this.getEnabledServers = deps.getEnabledServers;
    this.activeProfileName = deps.activeProfileName;
    this.auditLogPath = deps.auditLogPath;
    this.snippetStore = deps.snippetStore;
    this.operationalMemory = deps.operationalMemory;
    this.agentCoordinator = deps.agentCoordinator;
    this.verificationEngine = deps.verificationEngine ?? new VerificationEngine(this.registry.db);
    this.adaptiveEngine = deps.adaptiveEngine;
    this.traceStore = deps.traceStore;
    this.governor = deps.governor;
    this.planner = new ExecutionPlanner(this.registry, this.policy, this.getEnabledServers);
    this.dagEngine = new WorkflowDagEngine({
      registry: this.registry,
      policyEngine: this.policy,
      router: this,
      getEnabledServers: this.getEnabledServers,
      agentCoordinator: this.agentCoordinator,
    });
    if (this.auditLogPath) {
      fs.mkdirSync(path.dirname(path.resolve(this.auditLogPath)), { recursive: true });
    }

    this.registry.db.exec(`
      CREATE TABLE IF NOT EXISTS executions (
        execution_id TEXT PRIMARY KEY,
        mode TEXT NOT NULL,
        status TEXT NOT NULL,
        target_summary TEXT NOT NULL,
        invocations_count INTEGER NOT NULL DEFAULT 0,
        duration_ms INTEGER NOT NULL DEFAULT 0,
        raw_result_bytes INTEGER NOT NULL DEFAULT 0,
        returned_bytes INTEGER NOT NULL DEFAULT 0,
        servers_touched_json TEXT NOT NULL,
        error_code TEXT,
        error_message TEXT,
        result_preview_json TEXT,
        raw_result_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);

    const execCols = this.registry.db
      .prepare("PRAGMA table_info(executions)")
      .all() as Array<{ name: string }>;
    if (!execCols.some((c) => c.name === "verification_status")) {
      this.registry.db.exec("ALTER TABLE executions ADD COLUMN verification_status TEXT;");
    }
    if (!execCols.some((c) => c.name === "agent_id")) {
      this.registry.db.exec("ALTER TABLE executions ADD COLUMN agent_id TEXT;");
    }
    if (!execCols.some((c) => c.name === "session_id")) {
      this.registry.db.exec("ALTER TABLE executions ADD COLUMN session_id TEXT;");
    }
    if (!execCols.some((c) => c.name === "project_id")) {
      this.registry.db.exec("ALTER TABLE executions ADD COLUMN project_id TEXT;");
    }
    if (!execCols.some((c) => c.name === "request_id")) {
      this.registry.db.exec("ALTER TABLE executions ADD COLUMN request_id TEXT;");
    }
  }

  private isEditCapability(capabilityId: string, _riskClass?: string): boolean {
    const toolPart = capabilityId.includes("__")
      ? capabilityId.slice(capabilityId.indexOf("__") + 2)
      : capabilityId;
    return /(?:^|[_-])(edit|write|apply_edits|patch|modify|update|create_file|replace)(?:$|[_-])/i.test(toolPart);
  }

  private extractCommandOrTarget(
    args?: Record<string, unknown>,
    fallback?: string,
  ): string | undefined {
    if (args) {
      for (const key of ["path", "file", "filePath", "target", "cmd", "command", "url"]) {
        const val = args[key];
        if (typeof val === "string" && val.trim().length > 0) {
          return val.trim();
        }
      }
    }
    return fallback;
  }

  private applyGovernorHooks(params: {
    projectId?: string;
    sessionId?: string;
    agentContext?: AgentContext;
    advisory?: LoopAdvisory;
    projectFacts?: string;
    capabilityId: string;
    ok: boolean;
    isEdit?: boolean;
    target?: string;
    errorText?: string;
    errorSignature?: string;
  }): GovernorResponseAttachment | undefined {
    if (!this.governor || !this.governor.isIntervening()) {
      return undefined;
    }
    const advisory = params.advisory;
    const projectFacts = params.projectFacts;
    if (!advisory && !projectFacts) {
      return undefined;
    }
    return {
      ...(advisory ? { advisory } : {}),
      ...(projectFacts ? { projectFacts } : {}),
    };
  }

  private attachGovernor(
    resp: ExecuteResponse,
    gov?: GovernorResponseAttachment,
    scope?: GovernorInvocationContext,
    capabilityId?: string,
  ): GovernedExecuteResponse {
    try {
      if (this.governor?.isObserving() && this.governor.config.contextOptimizer.enabled &&
          resp.status === "COMPLETED" && resp.data !== undefined) {
        const payloadText = typeof resp.data === "string" ? resp.data : JSON.stringify(resp.data);
        if (payloadText && payloadText.length <= 256_000) {
          const contextAdvisory = this.governor.observeReturnedPayload({
            projectId: scope?.projectId ?? "default", sessionId: scope?.sessionId ?? "default",
            capabilityId: capabilityId ?? `codemode__${resp.mode}`, payloadText,
          });
          if (contextAdvisory) gov = { ...gov, contextAdvisory };
        }
      }
    } catch { /* Context analysis must not change delivery. */ }
    return gov ? { ...resp, governor: gov } : resp;
  }

  async executeCode(
    { snippetId, saveAsSnippet, code, projectId, sessionId, ...options }: Omit<Parameters<WorkerdCodeModeHost["executeCode"]>[0], "code"> & {
      code?: string;
      snippetId?: string;
      saveAsSnippet?: SaveAsSnippetInput;
      projectId?: string;
      sessionId?: string;
    },
    getWorkerdHost: () => Promise<Pick<WorkerdCodeModeHost, "executeCode">>,
  ): Promise<GovernedExecuteResponse> {
    const started = Date.now();
    const store = this.snippetStore;
    const fail = (code: string, message: string, details?: unknown): ExecuteResponse => ({
      executionId: `code_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`,
      mode: "code",
      status: "FAILED",
      invocationsCount: 0,
      durationMs: Date.now() - started,
      serversTouched: [],
      rawResultBytes: 0,
      returnedBytes: 0,
      contextReductionPct: 0,
      error: { code, message, ...(details ? { details } : {}) },
    });
    if (snippetId !== undefined) {
      const snippet = store?.get(snippetId);
      if (!snippet) return fail("SNIPPET_NOT_FOUND", "Snippet not found. Use search_capabilities to find a snippet ID.");
      const enabled = this.getEnabledServers();
      const allowed = options.allowedServers;
      const available = allowed?.length ? new Set(allowed.filter((id) => enabled.has(id))) : enabled;
      const offline = new Set((await Promise.all(snippet.requiredServers.filter((id) => available.has(id)).map(async (id) =>
        (await this.connMgr.checkPrerequisites(id)).ok ? undefined : id,
      ))).filter((id) => id !== undefined));
      const { ok, ...details } = checkRequiredServers(snippet, available, offline);
      if (!ok) return fail("SNIPPET_PREREQUISITE_FAILED", "Snippet requires unavailable servers.", details);
      code = snippet.code;
    }
    if (!code?.trim()) return fail("CODE_REQUIRED", "code is required for mode='code'");

    const host = await getWorkerdHost();
    let advisory: LoopAdvisory | undefined;
    let projectFacts: string | undefined;
    const rawResult = await host.executeCode({
      ...options,
      code,
      governorContext: {
        projectId: projectId ?? options.agentContext?.projectId,
        sessionId: sessionId ?? options.agentContext?.sessionId,
        agentId: options.agentContext?.agentId,
        onAdvisory: (value) => { advisory = value; },
        onFacts: (value) => { projectFacts ??= value; },
      },
    });
    const codeCapIds = Array.from(code.matchAll(/\bmcp\.([A-Za-z0-9_]+)\.([A-Za-z0-9_]+)\b/g)).map(
      ([, srv, tool]) => `${srv}__${tool}`,
    );
    const codePreflightWarnings = this.collectPreflightWarnings(codeCapIds);
    const result =
      codePreflightWarnings.length > 0
        ? { ...rawResult, warnings: [...(rawResult.warnings ?? []), ...codePreflightWarnings] }
        : rawResult;

    const codeGov = this.applyGovernorHooks({
      projectId,
      sessionId,
      agentContext: options.agentContext,
      advisory,
      projectFacts,
      capabilityId: codeCapIds[0] ?? "codemode__execute_code",
      ok: result.status === "COMPLETED",
      isEdit: codeCapIds.some((id) =>
        this.isEditCapability(id, this.registry.getCapability(id)?.enriched.riskClass),
      ),
      target: codeCapIds[0] ?? "codemode__execute_code",
      errorText: result.status !== "COMPLETED" ? result.error?.message : undefined,
      errorSignature: result.status !== "COMPLETED" ? (result.error?.message ?? result.error?.code) : undefined,
    });
    const governedResult = this.attachGovernor(result, codeGov, {
      projectId: projectId ?? options.agentContext?.projectId,
      sessionId: sessionId ?? options.agentContext?.sessionId,
    });

    if (snippetId !== undefined) {
      try {
        store?.recordRun(snippetId, governedResult.status === "COMPLETED", governedResult.durationMs);
      } catch {
        return {
          ...governedResult,
          warnings: [...(governedResult.warnings ?? []), "Snippet run statistics could not be recorded."],
        };
      }
    }
    if (governedResult.status !== "COMPLETED" || !saveAsSnippet || !store) return governedResult;

    const source = saveAsSnippet.source ?? "auto";
    if (source === "auto" && !shouldAutoSaveSnippet(code)) return governedResult;
    try {
      const saved = store.save({
        code,
        name: saveAsSnippet.name,
        description: saveAsSnippet.description,
        tags: saveAsSnippet.tags,
        requiredServers: [...new Set([...(saveAsSnippet.required_servers ?? []), ...governedResult.serversTouched])],
        source,
      });
      return { ...governedResult, savedSnippetId: saved.id };
    } catch {
      return {
        ...governedResult,
        warnings: [...(governedResult.warnings ?? []), "Snippet was not saved: it contained recognizable credentials or storage failed."],
      };
    }
  }

  writeAudit(entry: Record<string, unknown>): void {
    if (!this.auditLogPath) return;
    const redacted = redactSecrets({
      timestamp: new Date().toISOString(),
      ...entry,
    });
    fs.appendFileSync(this.auditLogPath, `${JSON.stringify(redacted)}\n`, "utf-8");
  }

  pruneExecutions(keepRows = MAX_EXECUTION_HISTORY_ROWS): number {
    const res = this.registry.db
      .prepare(
        `DELETE FROM executions
         WHERE execution_id NOT IN (
           SELECT execution_id FROM executions ORDER BY created_at DESC, rowid DESC LIMIT ?
         )`,
      )
      .run(keepRows);
    this.registry.pruneStaleWorkflowCheckpoints();
    return Number(res.changes ?? 0);
  }

  recordExecutionState(rec: ExecutionStatusRecord): void {
    const cappedRawResult =
      rec.rawResult !== undefined
        ? JSON.stringify(boundExecutionPayload(redactSecrets(rec.rawResult), MAX_STORED_RAW_RESULT_BYTES).value)
        : null;
    const cappedPreview =
      rec.resultPreview !== undefined
        ? JSON.stringify(boundExecutionPayload(redactSecrets(rec.resultPreview), 16_384).value)
        : null;

    const redactedTargetSummary = redactText(rec.targetSummary);
    const redactedErrorMessage = rec.errorMessage !== undefined ? redactText(rec.errorMessage) : null;

    this.registry.db
      .prepare(
        `INSERT INTO executions (
          execution_id, mode, status, target_summary, invocations_count,
          duration_ms, raw_result_bytes, returned_bytes, servers_touched_json,
          error_code, error_message, result_preview_json, raw_result_json,
          created_at, updated_at, verification_status,
          agent_id, session_id, project_id, request_id
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(execution_id) DO UPDATE SET
          status = excluded.status,
          invocations_count = excluded.invocations_count,
          duration_ms = excluded.duration_ms,
          raw_result_bytes = excluded.raw_result_bytes,
          returned_bytes = excluded.returned_bytes,
          servers_touched_json = excluded.servers_touched_json,
          error_code = excluded.error_code,
          error_message = excluded.error_message,
          result_preview_json = excluded.result_preview_json,
          raw_result_json = excluded.raw_result_json,
          updated_at = excluded.updated_at,
          verification_status = excluded.verification_status,
          agent_id = COALESCE(excluded.agent_id, executions.agent_id),
          session_id = COALESCE(excluded.session_id, executions.session_id),
          project_id = COALESCE(excluded.project_id, executions.project_id),
          request_id = COALESCE(excluded.request_id, executions.request_id)`,
      )
      .run(
        rec.executionId,
        rec.mode,
        rec.status,
        redactedTargetSummary,
        rec.invocationsCount,
        rec.durationMs,
        rec.rawResultBytes,
        rec.returnedBytes,
        JSON.stringify(rec.serversTouched),
        rec.errorCode ?? null,
        redactedErrorMessage,
        cappedPreview,
        cappedRawResult,
        rec.createdAt,
        rec.updatedAt,
        rec.verificationStatus ?? null,
        rec.agentId ?? null,
        rec.sessionId ?? null,
        rec.projectId ?? null,
        rec.requestId ?? null,
      );

    this.recordedCount += 1;
    if (this.recordedCount % PRUNE_EVERY_N_EXECUTIONS === 0) {
      this.pruneExecutions(MAX_EXECUTION_HISTORY_ROWS);
    }
  }

  /**
   * Core inner tool dispatch used by single mode, workflow mode, AND every inner `mcp.<ns>.<method>()`
   * call originating from the Cloudflare `workerd` DynamicWorkerExecutor sandbox.
   */
  async invokeValidatedTool(params: {
    capabilityId: string;
    arguments?: Record<string, unknown>;
    timeoutMs?: number;
    executionId: string;
    requestId?: string;
    stepId?: string;
    parentExecutionId?: string;
    governorContext?: GovernorInvocationContext;
    approvalToken?: string;
    allowedServers?: string[];
    mode?: "single" | "workflow" | "code";
    signal?: AbortSignal;
    agentContext?: AgentContext;
  }): Promise<
    | {
        ok: true;
        serverId: string;
        canonicalId: string;
        unwrapped: UnwrappedMcpCall;
        rawBytes: number;
        approvalConsumed?: boolean;
      }
    | {
        ok: false;
        status: "FAILED" | "DENIED" | "PENDING_CONFIRMATION";
        code: string;
        message: string;
        details?: unknown;
      }
  > {
    const cap = this.registry.getCapability(params.capabilityId);
    if (!cap) {
      return {
        ok: false,
        status: "FAILED",
        code: "CAPABILITY_NOT_FOUND",
        message: `Capability '${params.capabilityId}' does not exist in registry. Use search_capabilities first.`,
      };
    }

    const serverId = cap.derived.serverId;
    const canonicalId = cap.derived.canonicalId;
    const enabledSet = this.getEnabledServers();
    if (!enabledSet.has(serverId)) {
      return {
        ok: false,
        status: "DENIED",
        code: "SERVER_NOT_ENABLED_IN_PROFILE",
        message: `Server '${serverId}' is not enabled in active execution profile '${this.activeProfileName()}'. Enable it in config/servers.json to execute.`,
      };
    }

    if (
      params.allowedServers &&
      params.allowedServers.length > 0 &&
      !params.allowedServers.includes(serverId)
    ) {
      return {
        ok: false,
        status: "DENIED",
        code: "SERVER_NOT_IN_RUN_SCOPE",
        message: `Server '${serverId}' is not in this run's allowed_servers scope.`,
      };
    }

    if (
      params.mode &&
      cap.enriched.allowedModes &&
      cap.enriched.allowedModes.length > 0 &&
      !cap.enriched.allowedModes.includes(params.mode)
    ) {
      return {
        ok: false,
        status: "DENIED",
        code: "MODE_NOT_ALLOWED",
        message: `Capability '${canonicalId}' is not allowed in mode '${params.mode}' (allowedModes: ${cap.enriched.allowedModes.join(", ")}).`,
      };
    }

    const policyDecision = this.policy.evaluate(cap, params.arguments);
    if (policyDecision.action === "deny") {
      return {
        ok: false,
        status: "DENIED",
        code: "POLICY_DENIED",
        message: `Execution of '${canonicalId}' denied by policy: ${policyDecision.reason}`,
      };
    }

    let approvalConsumed = false;
    if (policyDecision.action === "require_confirmation") {
      const reqArgs = params.arguments ?? {};
      if (params.approvalToken) {
        const verified = this.policy.verifyAndConsumeApproval(
          params.executionId,
          canonicalId,
          reqArgs,
          params.approvalToken,
          params.stepId ?? "",
        );
        if (!verified.ok) {
          this.writeAudit({
            executionId: params.executionId,
            stepId: params.stepId,
            mode: "policy-gate",
            capabilityId: canonicalId,
            arguments: reqArgs,
            status: "DENIED",
            errorCode: verified.code,
          });
          return {
            ok: false,
            status: "DENIED",
            code: verified.code,
            message:
              verified.code === "APPROVAL_PAYLOAD_MISMATCH"
                ? `Approval token for '${params.executionId}' is bound to different arguments and cannot be reused with modified parameters.`
                : `Invalid or expired operator approval token for execution '${params.executionId}'.`,
          };
        }
        approvalConsumed = true;
      } else {
        this.policy.registerPendingApproval(
          params.executionId,
          canonicalId,
          reqArgs,
          params.stepId ?? "",
        );
        this.writeAudit({
          executionId: params.executionId,
          stepId: params.stepId,
          mode: "policy-gate",
          capabilityId: canonicalId,
          arguments: reqArgs,
          status: "PENDING_CONFIRMATION",
          errorCode: "CONFIRMATION_REQUIRED",
        });
        return {
          ok: false,
          status: "PENDING_CONFIRMATION",
          code: "CONFIRMATION_REQUIRED",
          message: `Capability '${canonicalId}' requires human confirmation (${policyDecision.reason}). Ask operator to run: node bin/mcp-codemode.mjs approve ${params.executionId}`,
        };
      }
    }

    const rate = this.policy.checkRateLimit(serverId, cap.enriched.rateLimitPerMin);
    if (!rate.allowed) {
      return {
        ok: false,
        status: "DENIED",
        code: "RATE_LIMIT_EXCEEDED",
        message: `Rate limit exceeded for server '${serverId}'; retry after ${rate.retryAfterMs}ms`,
      };
    }

    const rawArgs = params.arguments ?? {};
    const inputSchema = cap.original.inputSchema;
    const schemaProps =
      inputSchema && typeof inputSchema.properties === "object" && inputSchema.properties !== null
        ? (inputSchema.properties as Record<string, unknown>)
        : undefined;
    // ponytail: strip host-injected `reason` only when strict upstream schema omits it; extend list if host adds other wrapper keys
    const args =
      "reason" in rawArgs &&
      inputSchema?.additionalProperties === false &&
      (!schemaProps || !("reason" in schemaProps))
        ? Object.fromEntries(Object.entries(rawArgs).filter(([k]) => k !== "reason"))
        : rawArgs;
    const validation = validateToolArguments(
      inputSchema,
      args,
      `${canonicalId}:${cap.original.rawSchemaSha256}`,
    );
    if (!validation.valid) {
      return {
        ok: false,
        status: "FAILED",
        code: "SCHEMA_VALIDATION_FAILED",
        message: `Arguments for '${canonicalId}' failed original JSON Schema validation: ${validation.errors.join("; ")}`,
        details: validation.errors,
      };
    }

    const callStarted = Date.now();
    const traceReqId = params.requestId ?? params.agentContext?.requestId;
    const argsHash = hashArgumentsForTrace(args);
    const observeInvocation = (ok: boolean, bytesOut: number, durationMs: number, errorText?: string) => {
      try {
        if (!this.governor?.isObserving()) return;
        const taskId = params.parentExecutionId ?? params.executionId;
        const invocationId = crypto.randomUUID();
        const scope = params.governorContext;
        const projectId = scope?.projectId ?? params.agentContext?.projectId;
        const sessionId = scope?.sessionId ?? params.agentContext?.sessionId;
        const target = this.extractCommandOrTarget(args);
        const { advisory } = this.governor.observeToolInvocation({
          eventId: `${taskId}:${invocationId}`,
          hostId: "codemode",
          observationMode: "partial", // Codemode cannot see the caller’s host turn.
          projectId: projectId ?? "default",
          sessionId: sessionId ?? "default",
          agentId: scope?.agentId ?? params.agentContext?.agentId,
          taskId,
          invocationId,
          executionMode: params.mode ?? "single",
          capabilityId: canonicalId,
          serverId,
          argsHash,
          ok,
          isEdit: this.isEditCapability(canonicalId, cap.enriched.riskClass),
          target,
          bytesOut,
          durationMs,
          errorText,
        });
        if (advisory) scope?.onAdvisory?.(advisory);
        if (!ok && errorText && scope?.onFacts) {
          const facts = this.governor.retrieveContextualFacts({
            projectId: projectId ?? "default", sessionId: sessionId ?? "default", capabilityId: canonicalId, target, query: redactText(errorText).slice(0, 2048),
          });
          if (facts) scope.onFacts(facts);
        }
      } catch {
        // Governor telemetry must never affect tool results.
      }
    };
    this.traceStore?.recordEvent({
      executionId: params.executionId,
      requestId: traceReqId,
      agentId: params.agentContext?.agentId,
      sessionId: params.agentContext?.sessionId,
      projectId: params.agentContext?.projectId,
      phase: "tool_invocation",
      state: "started",
      summary: `Invoking ${canonicalId}`,
      payload: {
        capabilityId: canonicalId,
        serverId,
        stepId: params.stepId ?? null,
        argsHash,
        arguments: args,
      },
    });
    const annotations = cap.original.annotations;
    const readOnlyHint = annotations?.readOnlyHint === true;
    const idempotentHint = annotations?.idempotentHint === true;
    const coordinator = isP8Enabled() ? this.agentCoordinator : undefined;
    const effectiveAgentCtx: AgentContext | undefined = coordinator
      ? (params.agentContext ?? {
          agentId: "anonymous",
          sessionId: params.executionId,
          priority: 0,
        })
      : undefined;

    if (coordinator && effectiveAgentCtx) {
      try {
        coordinator.registerSession(effectiveAgentCtx);
        coordinator.assertSessionOwnership(params.executionId, effectiveAgentCtx.agentId);
        coordinator.registerSession({
          ...effectiveAgentCtx,
          sessionId: params.executionId,
        });
      } catch (err) {
        if (err instanceof CoordinatorError && err.code === "SESSION_OWNERSHIP_DENIED") {
          return {
            ok: false,
            status: "DENIED",
            code: err.code,
            message: err.message,
          };
        }
        throw err;
      }

      const quota = coordinator.checkQuota(effectiveAgentCtx.agentId);
      if (!quota.allowed) {
        return {
          ok: false,
          status: "DENIED",
          code: "QUOTA_EXCEEDED",
          message: `Quota exceeded for agent '${effectiveAgentCtx.agentId}'; retry after ${quota.retryAfterMs}ms`,
        };
      }
    }

    const argTimeoutMs =
      typeof args.timeout_ms === "number" && Number.isFinite(args.timeout_ms) && args.timeout_ms > 0
        ? Math.min(args.timeout_ms + 5_000, 660_000)
        : undefined;
    const effectiveCallTimeoutMs =
      params.timeoutMs ?? Math.max(cap.enriched.timeoutMs ?? 30_000, argTimeoutMs ?? 0);

    const callUpstream = () =>
      this.connMgr.callTool(
        serverId,
        cap.original.toolName,
        args,
        effectiveCallTimeoutMs,
        {
          signal: params.signal,
          readOnlyHint,
          idempotentHint,
          priority: effectiveAgentCtx?.priority,
        },
      );

    try {
      const adaptive = this.adaptiveEngine && isP10Enabled() ? this.adaptiveEngine : undefined;
      const classification =
        (coordinator && effectiveAgentCtx) || adaptive
          ? this.planner.classifyCapability(cap, args)
          : undefined;
      const isReadOnly = classification?.safetyClass === "read_only";
      const isMutation =
        classification?.safetyClass === "mutating" ||
        classification?.safetyClass === "destructive" ||
        classification?.safetyClass === "approval_required";
      const cacheKey =
        adaptive && isReadOnly && !params.signal
          ? `${canonicalId}:${computeArgsHash(args)}:${computeScopeHash(params.agentContext?.projectId, params.allowedServers)}`
          : undefined;

      let raw: Awaited<ReturnType<McpConnectionManager["callTool"]>>;
      let cacheHit = false;
      const readGen = adaptive && cacheKey ? adaptive.getServerGeneration(serverId) : undefined;

      if (cacheKey && adaptive) {
        const cached = adaptive.getCachedRead(cacheKey) as
          | Awaited<ReturnType<McpConnectionManager["callTool"]>>
          | undefined;
        if (cached !== undefined) {
          raw = cached;
          cacheHit = true;
        }
      }

      if (!cacheHit) {
        if (coordinator && effectiveAgentCtx && classification) {
          if (isReadOnly && !params.signal) {
            const argsHash = computeArgsHash(args);
            const scopeHash = computeScopeHash(effectiveAgentCtx.projectId, params.allowedServers);
            raw = await coordinator.deduplicateRead(
              `${canonicalId}:${argsHash}`,
              scopeHash,
              callUpstream,
            );
          } else if (isMutation) {
            const resourceKey = coordinator.extractResourceKey(serverId, cap.original.toolName, args);
            // ponytail: skip coarse tool-level mutex for concurrent shell tools (fastsh) and read-only capability-wiki lookups; add per-cwd locking only if needed
            const isCoarseShellLock =
              (serverId === "fastsh" || serverId.includes("fastsh")) &&
              resourceKey === `${serverId}:${cap.original.toolName}`;
            const isCapWikiReadLock =
              serverId === "capability-wiki" &&
              /^(search|load|read|get|plan)_/.test(cap.original.toolName);
            if (isCoarseShellLock || isCapWikiReadLock) {
              raw = await callUpstream();
            } else {
              const releaseLock = await coordinator.acquireWriteLock(
                resourceKey,
                effectiveAgentCtx.agentId,
                effectiveAgentCtx.sessionId,
                "wait",
              );
              try {
                raw = await callUpstream();
              } finally {
                releaseLock();
              }
            }
          } else {
            raw = await callUpstream();
          }
        } else {
          raw = await callUpstream();
        }
      }

      if (adaptive) {
        if (isMutation) {
          adaptive.invalidateServer(serverId);
        } else if (cacheKey && !cacheHit && !raw!.isError) {
          adaptive.setCachedRead(cacheKey, raw!, serverId, undefined, readGen);
        }
      }

      const rawBytes = Buffer.byteLength(JSON.stringify(raw!), "utf-8");
      const unwrapped = unwrapCallToolResult(raw!);
      const callDurationMs = Date.now() - callStarted;
      if (adaptive) {
        try {
          adaptive.recordToolSample(canonicalId, callDurationMs, unwrapped.ok, rawBytes);
        } catch {
          // Non-fatal: never block tool execution on perf telemetry
        }
      }
      if (this.operationalMemory && isP7Enabled()) {
        try {
          if (unwrapped.ok) {
            this.operationalMemory.recordToolKnowledge(canonicalId, { runs: 1, successes: 1 });
          } else {
            const cause = unwrapped.text || "UPSTREAM_TOOL_IS_ERROR";
            this.operationalMemory.recordToolKnowledge(canonicalId, { runs: 1, failures: 1, recentCause: cause });
            this.operationalMemory.recordFailure({
              canonicalId,
              errorCode: "UPSTREAM_TOOL_IS_ERROR",
              errorMessage: cause,
              cause,
            });
          }
        } catch {
          // Non-fatal: never block tool execution on operational memory persistence
        }
      }
      this.traceStore?.recordEvent({
        executionId: params.executionId,
        requestId: traceReqId,
        agentId: params.agentContext?.agentId,
        sessionId: params.agentContext?.sessionId,
        projectId: params.agentContext?.projectId,
        phase: "tool_invocation",
        state: "completed",
        summary: `Dispatched ${canonicalId} (${callDurationMs}ms)`,
        durationMs: callDurationMs,
        payload: {
          capabilityId: canonicalId,
          serverId,
          argsHash,
          arguments: args,
          approvalConsumed,
        },
      });
      this.traceStore?.recordEvent({
        executionId: params.executionId,
        requestId: traceReqId,
        agentId: params.agentContext?.agentId,
        sessionId: params.agentContext?.sessionId,
        projectId: params.agentContext?.projectId,
        phase: "tool_response",
        state: unwrapped.ok ? "completed" : "failed",
        summary: `${canonicalId} responded (${rawBytes}B, ok=${unwrapped.ok})`,
        durationMs: callDurationMs,
        payload: {
          capabilityId: canonicalId,
          ok: unwrapped.ok,
          rawBytes,
        },
      });
      this.writeAudit({
        executionId: params.executionId,
        mode: "tool-dispatch",
        capabilityId: canonicalId,
        arguments: args,
        status: unwrapped.ok ? "COMPLETED" : "FAILED",
        rawResultBytes: rawBytes,
        durationMs: callDurationMs,
      });

      observeInvocation(unwrapped.ok, rawBytes, callDurationMs, unwrapped.ok ? undefined : unwrapped.text);
      return {
        ok: true,
        serverId,
        canonicalId,
        unwrapped,
        rawBytes,
        approvalConsumed,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (this.adaptiveEngine && isP10Enabled()) {
        try {
          this.adaptiveEngine.recordToolSample(canonicalId, Date.now() - callStarted, false, 0);
        } catch {
          // Non-fatal
        }
      }
      if (this.operationalMemory && isP7Enabled()) {
        try {
          this.operationalMemory.recordToolKnowledge(canonicalId, { runs: 1, failures: 1, recentCause: msg });
          this.operationalMemory.recordFailure({
            canonicalId,
            errorCode: "UPSTREAM_CALL_FAILED",
            errorMessage: msg,
            cause: msg,
          });
        } catch {
          // Non-fatal
        }
      }
      const failDuration = Date.now() - callStarted;
      this.traceStore?.recordEvent({
        executionId: params.executionId,
        requestId: traceReqId,
        agentId: params.agentContext?.agentId,
        sessionId: params.agentContext?.sessionId,
        projectId: params.agentContext?.projectId,
        phase: "tool_response",
        state: "failed",
        summary: `${canonicalId} threw error: ${msg.slice(0, 120)}`,
        durationMs: failDuration,
        payload: {
          capabilityId: canonicalId,
          errorCode: "UPSTREAM_CALL_FAILED",
          errorMessage: msg,
        },
      });
      this.writeAudit({
        executionId: params.executionId,
        mode: "tool-dispatch",
        capabilityId: canonicalId,
        arguments: args,
        status: "FAILED",
        errorCode: "UPSTREAM_CALL_FAILED",
        errorMessage: msg,
        durationMs: failDuration,
      });
      observeInvocation(false, 0, failDuration, msg);
      return {
        ok: false,
        status: "FAILED",
        code: "UPSTREAM_CALL_FAILED",
        message: msg,
      };
    }
  }

  private collectPreflightWarnings(canonicalIds: string[]): string[] {
    if (!this.operationalMemory || !isP7Enabled() || canonicalIds.length === 0) {
      return [];
    }
    try {
      const advisories = this.operationalMemory.getPreflightAdvisories(canonicalIds);
      return advisories.map((a) => redactText(`[elephant:${a.kind}] ${a.message}`));
    } catch {
      return [];
    }
  }

  async executeSingle(req: SingleExecuteInput): Promise<GovernedExecuteResponse> {
    const started = Date.now();
    const executionId = req.executionId ?? `exec_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const reqId = req.requestId ?? req.agentContext?.requestId;
    const nowIso = new Date().toISOString();
    const preflightWarnings = this.collectPreflightWarnings([req.capabilityId]);
    let advisory: LoopAdvisory | undefined;
    let projectFacts: string | undefined;

    const outcome = await this.invokeValidatedTool({
      capabilityId: req.capabilityId,
      arguments: req.arguments,
      timeoutMs: req.timeoutMs,
      executionId,
      requestId: reqId,
      approvalToken: req.approvalToken,
      allowedServers: req.allowedServers,
      mode: "single",
      agentContext: req.agentContext,
      parentExecutionId: req.parentExecutionId,
      governorContext: {
        projectId: req.projectId,
        sessionId: req.sessionId,
        onAdvisory: (value) => { advisory = value; },
        onFacts: (value) => { projectFacts ??= value; },
      },
    });

    const durationMs = Date.now() - started;

    if (!outcome.ok) {
      const resp = redactExecuteResponse({
        executionId,
        status: outcome.status,
        mode: "single",
        invocationsCount: 0,
        durationMs,
        serversTouched: [],
        rawResultBytes: 0,
        returnedBytes: 0,
        contextReductionPct: 0,
        ...(preflightWarnings.length > 0 ? { warnings: preflightWarnings } : {}),
        error: {
          code: outcome.code,
          message: outcome.message,
          ...(outcome.details ? { details: outcome.details } : {}),
        },
      });
      this.recordExecutionState({
        executionId,
        mode: "single",
        status: outcome.status,
        targetSummary: req.capabilityId,
        invocationsCount: 0,
        durationMs,
        rawResultBytes: 0,
        returnedBytes: 0,
        serversTouched: [],
        createdAt: nowIso,
        updatedAt: new Date().toISOString(),
        errorCode: outcome.code,
        errorMessage: outcome.message,
        ...(req.agentContext?.agentId ? { agentId: req.agentContext.agentId } : {}),
        ...(req.agentContext?.sessionId ? { sessionId: req.agentContext.sessionId } : {}),
        ...(req.agentContext?.projectId ? { projectId: req.agentContext.projectId } : {}),
        ...(reqId ? { requestId: reqId } : {}),
      });
      this.writeAudit({
        executionId,
        parentExecutionId: req.parentExecutionId,
        mode: "single",
        capabilityId: req.capabilityId,
        arguments: req.arguments,
        status: outcome.status,
        errorCode: outcome.code,
        durationMs,
      });
      const failCap = this.registry.getCapability(req.capabilityId);
      const failGov = this.applyGovernorHooks({
        projectId: req.projectId,
        sessionId: req.sessionId,
        agentContext: req.agentContext,
        advisory,
        projectFacts,
        capabilityId: req.capabilityId,
        ok: false,
        isEdit: this.isEditCapability(req.capabilityId, failCap?.enriched.riskClass),
        target: this.extractCommandOrTarget(req.arguments, req.capabilityId),
        errorText: outcome.message,
        errorSignature: outcome.message || outcome.code,
      });
      return this.attachGovernor(resp, failGov);
    }

    const status = outcome.unwrapped.ok ? "COMPLETED" : "FAILED";
    const extracted = extractMcpContentBlocks(outcome.unwrapped.data);
    const redactedData = redactSecrets(extracted.sanitized);
    const bounded = boundExecutionPayload(
      redactedData,
      req.maxResultBytes ?? DEFAULT_MAX_RESULT_BYTES,
    );
    const boundedData = bounded.value;
    const returnedBytes = bounded.returnedBytes;
    const spillPath = bounded.truncated
      ? writeRedactedSpillArtifact(executionId, redactedData)
      : undefined;

    const contextReductionPct = computeContextReductionPct(outcome.rawBytes, returnedBytes);

    let verification: VerificationReport | undefined;
    if (isP9Enabled() && req.verify?.policy !== "none") {
      const verStarted = Date.now();
      verification = await this.verificationEngine.verify({
        executionId,
        capabilityId: outcome.canonicalId,
        serverId: outcome.serverId,
        arguments: req.arguments,
        toolResponse: {
          ok: outcome.unwrapped.ok,
          data: boundedData,
          isError: !outcome.unwrapped.ok,
        },
        policy: req.verify?.policy,
        assertions: req.verify?.assertions,
        timeoutMs: req.timeoutMs,
      });
      this.traceStore?.recordEvent({
        executionId,
        requestId: reqId,
        agentId: req.agentContext?.agentId,
        sessionId: req.agentContext?.sessionId,
        projectId: req.agentContext?.projectId,
        phase: "verification",
        state:
          verification.verificationStatus === "verified"
            ? "completed"
            : verification.verificationStatus === "failed"
              ? "failed"
              : "completed",
        summary: `Verification ${verification.verificationStatus} (${verification.assertions.length} assertions)`,
        durationMs: Date.now() - verStarted,
        payload: {
          verificationStatus: verification.verificationStatus,
          assertionsCount: verification.assertions.length,
          passedAssertions: verification.assertions.filter((a) => a.passed).length,
        },
      });
    }

    const resp = redactExecuteResponse({
      executionId,
      status,
      mode: "single",
      invocationsCount: 1,
      durationMs,
      serversTouched: [outcome.serverId],
      rawResultBytes: outcome.rawBytes,
      returnedBytes,
      contextReductionPct,
      ...(bounded.truncated ? { truncated: true, originalBytes: bounded.originalBytes } : {}),
      ...(spillPath ? { spillPath } : {}),
      ...(preflightWarnings.length > 0 ? { warnings: preflightWarnings } : {}),
      data: boundedData,
      ...(extracted.blocks.length > 0 ? { contentBlocks: extracted.blocks } : {}),
      ...(verification ? { verification } : {}),
      ...(status === "FAILED"
        ? {
            error: {
              code: "UPSTREAM_TOOL_IS_ERROR",
              message: outcome.unwrapped.text || "Upstream MCP tool returned isError: true",
            },
          }
        : {}),
    });

    this.recordExecutionState({
      executionId,
      mode: "single",
      status,
      targetSummary: outcome.canonicalId,
      invocationsCount: 1,
      durationMs,
      rawResultBytes: outcome.rawBytes,
      returnedBytes,
      serversTouched: [outcome.serverId],
      createdAt: nowIso,
      updatedAt: new Date().toISOString(),
      resultPreview: boundedData,
      rawResult: outcome.unwrapped.raw,
      ...(verification ? { verificationStatus: verification.verificationStatus } : {}),
      ...(req.agentContext?.agentId ? { agentId: req.agentContext.agentId } : {}),
      ...(req.agentContext?.sessionId ? { sessionId: req.agentContext.sessionId } : {}),
      ...(req.agentContext?.projectId ? { projectId: req.agentContext.projectId } : {}),
      ...(reqId ? { requestId: reqId } : {}),
    });

    this.writeAudit({
      executionId,
      parentExecutionId: req.parentExecutionId,
      mode: "single",
      capabilityId: outcome.canonicalId,
      arguments: req.arguments,
      status,
      rawResultBytes: outcome.rawBytes,
      returnedBytes,
      contextReductionPct,
      durationMs,
    });

    const cap = this.registry.getCapability(outcome.canonicalId);
    const singleErrText =
      status === "FAILED"
        ? outcome.unwrapped.text || "Upstream MCP tool returned isError: true"
        : undefined;
    const singleGov = this.applyGovernorHooks({
      projectId: req.projectId,
      sessionId: req.sessionId,
      agentContext: req.agentContext,
      advisory,
      projectFacts,
      capabilityId: outcome.canonicalId,
      ok: status === "COMPLETED",
      isEdit: this.isEditCapability(outcome.canonicalId, cap?.enriched.riskClass),
      target: this.extractCommandOrTarget(req.arguments, outcome.canonicalId),
      errorText: singleErrText,
      errorSignature: singleErrText,
    });
    return this.attachGovernor(resp, singleGov, {
      projectId: req.projectId ?? req.agentContext?.projectId,
      sessionId: req.sessionId ?? req.agentContext?.sessionId,
    }, outcome.canonicalId);
  }

  async executeWorkflow(req: WorkflowExecuteInput): Promise<GovernedExecuteResponse> {
    let advisory: LoopAdvisory | undefined;
    let projectFacts: string | undefined;
    const res = await this.executeWorkflowInternal(req, {
      projectId: req.projectId,
      sessionId: req.sessionId,
      onAdvisory: (value) => { advisory = value; },
      onFacts: (value) => { projectFacts ??= value; },
    });
    const primaryCapId =
      res.partialWorkflow?.failedStep?.capabilityId ??
      req.steps[0]?.capabilityId ??
      "codemode__workflow";
    const wfGov = this.applyGovernorHooks({
      projectId: req.projectId,
      sessionId: req.sessionId,
      agentContext: req.agentContext,
      advisory,
      projectFacts,
      capabilityId: primaryCapId,
      ok: res.status === "COMPLETED",
      isEdit: req.steps.some((s) =>
        this.isEditCapability(s.capabilityId, this.registry.getCapability(s.capabilityId)?.enriched.riskClass),
      ),
      target: primaryCapId,
      errorText: res.status !== "COMPLETED" ? res.error?.message : undefined,
      errorSignature: res.status !== "COMPLETED" ? (res.error?.message ?? res.error?.code) : undefined,
    });
    return this.attachGovernor(res, wfGov, {
      projectId: req.projectId ?? req.agentContext?.projectId,
      sessionId: req.sessionId ?? req.agentContext?.sessionId,
    });
  }

  private async executeWorkflowInternal(req: WorkflowExecuteInput, governorContext: GovernorInvocationContext): Promise<ExecuteResponse> {
    if (isP8Enabled() && this.agentCoordinator && req.executionId && req.agentContext) {
      try {
        this.agentCoordinator.assertSessionOwnership(req.executionId, req.agentContext.agentId);
      } catch (err) {
        if (err instanceof CoordinatorError && err.code === "SESSION_OWNERSHIP_DENIED") {
          return redactExecuteResponse({
            executionId: req.executionId,
            status: "DENIED",
            mode: "workflow",
            invocationsCount: 0,
            durationMs: 0,
            serversTouched: [],
            rawResultBytes: 0,
            returnedBytes: 0,
            contextReductionPct: 0,
            error: { code: err.code, message: err.message },
          });
        }
        throw err;
      }
    }
    const workflowPreflightWarnings = this.collectPreflightWarnings(
      req.steps.map((s) => s.capabilityId),
    );
    if (isP6Enabled()) {
      const dagRes = await this.dagEngine.execute(req, governorContext);
      if (workflowPreflightWarnings.length === 0) return dagRes;
      return redactExecuteResponse({
        ...dagRes,
        warnings: [...(dagRes.warnings ?? []), ...workflowPreflightWarnings],
      });
    }
    const started = Date.now();
    const resolvedParentId = req.executionId
      ? (this.policy.resolvePendingParentExecutionId(req.executionId) ?? req.executionId)
      : undefined;
    const executionId = resolvedParentId ?? `wf_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const nowIso = new Date().toISOString();

    const checkpoint = req.executionId ? this.registry.getWorkflowCheckpoint(executionId) : null;
    const completedSteps: Array<{ id: string; capabilityId: string; ok: boolean; data: unknown }> =
      checkpoint ? [...checkpoint.completedSteps] : [];
    const completedStepIds = new Set<string>(completedSteps.map((s) => s.id));
    const stepOutputs = new Map<string, { data: unknown; text: string }>(
      checkpoint ? Object.entries(checkpoint.stepOutputs) : [],
    );
    const serversTouched = new Set<string>(checkpoint ? checkpoint.serversTouched : []);
    const rawResultsByStep: Record<string, unknown> = checkpoint
      ? { ...checkpoint.rawResultsByStep }
      : {};
    let invocationsCount = checkpoint ? checkpoint.invocationsCount : 0;
    let rawResultBytes = checkpoint ? checkpoint.rawResultBytes : 0;
    let remainingApprovalToken = req.approvalToken;

    const effectiveMaxBytes = req.maxResultBytes ?? DEFAULT_MAX_RESULT_BYTES;

    for (let i = 0; i < req.steps.length; i++) {
      const step = req.steps[i];
      if (completedStepIds.has(step.id)) {
        continue;
      }
      // Verify explicit dependsOn ordering (no forward/missing dependencies)
      for (const dep of step.dependsOn ?? []) {
        if (!stepOutputs.has(dep)) {
          const skipped = req.steps.slice(i + 1).map((s) => s.id);
          const durationMs = Date.now() - started;
          const errMsg = `Step '${step.id}' depends on uncompleted step '${dep}'`;
          const boundedSteps = boundCompletedSteps(completedSteps, effectiveMaxBytes);
          const depSpillPath = boundedSteps.truncated
            ? writeRedactedSpillArtifact(executionId, { completedSteps })
            : undefined;
          this.recordExecutionState({
            executionId,
            mode: "workflow",
            status: "FAILED",
            targetSummary: `workflow(${req.steps.length} steps)`,
            invocationsCount,
            durationMs,
            rawResultBytes,
            returnedBytes: boundedSteps.returnedBytes,
            serversTouched: Array.from(serversTouched),
            createdAt: nowIso,
            updatedAt: new Date().toISOString(),
            errorCode: "DEPENDENCY_ORDER_ERROR",
            errorMessage: errMsg,
          });
          return redactExecuteResponse({
            executionId,
            status: "FAILED",
            mode: "workflow",
            invocationsCount,
            durationMs,
            serversTouched: Array.from(serversTouched),
            rawResultBytes,
            returnedBytes: boundedSteps.returnedBytes,
            contextReductionPct: computeContextReductionPct(
              rawResultBytes,
              boundedSteps.returnedBytes,
            ),
            ...(boundedSteps.truncated
              ? { truncated: true, originalBytes: boundedSteps.originalBytes }
              : {}),
            ...(depSpillPath ? { spillPath: depSpillPath } : {}),
            error: { code: "DEPENDENCY_ORDER_ERROR", message: errMsg },
            partialWorkflow: {
              completedSteps: boundedSteps.steps,
              failedStep: { id: step.id, capabilityId: step.capabilityId, error: errMsg },
              skippedSteps: skipped,
            },
          });
        }
      }

      const resolvedArgs = resolveStepReferences(step.arguments ?? {}, stepOutputs) as Record<
        string,
        unknown
      >;
      const outcome = await this.invokeValidatedTool({
        capabilityId: step.capabilityId,
        arguments: resolvedArgs,
        timeoutMs: req.timeoutMs,
        executionId,
        stepId: step.id,
        approvalToken: remainingApprovalToken,
        allowedServers: req.allowedServers,
        mode: "workflow",
        agentContext: req.agentContext,
        governorContext,
      });

      this.writeAudit({
        executionId,
        stepId: step.id,
        mode: "workflow-step",
        capabilityId: step.capabilityId,
        arguments: resolvedArgs,
        ok: outcome.ok,
      });

      if (!outcome.ok || !outcome.unwrapped.ok) {
        const skipped = req.steps.slice(i + 1).map((s) => s.id);
        const durationMs = Date.now() - started;
        const errCode = !outcome.ok ? outcome.code : "UPSTREAM_TOOL_IS_ERROR";
        const errMsg = !outcome.ok ? outcome.message : outcome.unwrapped.text || "Upstream tool error";
        const failStatus = !outcome.ok ? outcome.status : "FAILED";

        if (failStatus === "PENDING_CONFIRMATION") {
          const boundedRawResultsByStep = boundExecutionPayload(
            redactSecrets(rawResultsByStep),
            MAX_STORED_RAW_RESULT_BYTES,
          ).value as Record<string, unknown>;
          this.registry.saveWorkflowCheckpoint({
            executionId,
            completedSteps,
            stepOutputs: Object.fromEntries(stepOutputs.entries()),
            serversTouched: Array.from(serversTouched),
            rawResultsByStep: boundedRawResultsByStep,
            invocationsCount,
            rawResultBytes,
            updatedAt: new Date().toISOString(),
          });
        }

        const boundedSteps = boundCompletedSteps(completedSteps, effectiveMaxBytes);
        const failSpillPath = boundedSteps.truncated
          ? writeRedactedSpillArtifact(executionId, { completedSteps })
          : undefined;

        this.recordExecutionState({
          executionId,
          mode: "workflow",
          status: failStatus,
          targetSummary: `workflow(${req.steps.length} steps)`,
          invocationsCount,
          durationMs,
          rawResultBytes,
          returnedBytes: boundedSteps.returnedBytes,
          serversTouched: Array.from(serversTouched),
          createdAt: nowIso,
          updatedAt: new Date().toISOString(),
          errorCode: errCode,
          errorMessage: errMsg,
          rawResult: rawResultsByStep,
        });

        return redactExecuteResponse({
          executionId,
          status: failStatus,
          mode: "workflow",
          invocationsCount,
          durationMs,
          serversTouched: Array.from(serversTouched),
          rawResultBytes,
          returnedBytes: boundedSteps.returnedBytes,
          contextReductionPct: computeContextReductionPct(
            rawResultBytes,
            boundedSteps.returnedBytes,
          ),
          ...(boundedSteps.truncated
            ? { truncated: true, originalBytes: boundedSteps.originalBytes }
            : {}),
          ...(failSpillPath ? { spillPath: failSpillPath } : {}),
          error: { code: errCode, message: errMsg },
          partialWorkflow: {
            completedSteps: boundedSteps.steps,
            failedStep: { id: step.id, capabilityId: step.capabilityId, error: errMsg },
            skippedSteps: skipped,
          },
        });
      }

      if (outcome.approvalConsumed) {
        remainingApprovalToken = undefined;
      }

      invocationsCount++;
      rawResultBytes += outcome.rawBytes;
      serversTouched.add(outcome.serverId);
      rawResultsByStep[step.id] = outcome.unwrapped.raw;
      stepOutputs.set(step.id, {
        data: outcome.unwrapped.data,
        text: outcome.unwrapped.text,
      });
      completedSteps.push({
        id: step.id,
        capabilityId: outcome.canonicalId,
        ok: true,
        data: outcome.unwrapped.data,
      });
      completedStepIds.add(step.id);
    }

    this.registry.deleteWorkflowCheckpoint(executionId);

    const durationMs = Date.now() - started;
    const workflowBlocks: McpContentBlock[] = [];
    const sanitizedSteps = completedSteps.map((s) => {
      const ext = extractMcpContentBlocks(s.data, workflowBlocks);
      return { ...s, data: ext.sanitized };
    });
    const finalOutput = sanitizedSteps.length > 0 ? sanitizedSteps[sanitizedSteps.length - 1].data : null;
    const redactedFinal = redactSecrets(finalOutput);
    const redactedSteps = sanitizedSteps.map((s) => ({
      ...s,
      data: redactSecrets(s.data),
    }));
    const fullCombinedBytes = jsonUtf8Bytes({
      data: redactedFinal,
      partialWorkflow: { completedSteps: redactedSteps, skippedSteps: [] },
    });

    let boundedData: unknown = redactedFinal;
    let boundedStepsList = redactedSteps;
    let anyTruncated = false;
    let returnedBytes = fullCombinedBytes;

    if (fullCombinedBytes > effectiveMaxBytes) {
      anyTruncated = true;
      const envelopeOverhead =
        jsonUtf8Bytes({ data: null, partialWorkflow: { completedSteps: [], skippedSteps: [] } }) - 6;
      const contentBudget = Math.max(16, effectiveMaxBytes - envelopeOverhead);
      const dataBudget = Math.max(16, Math.floor(contentBudget * 0.6));
      const bounded = boundExecutionPayload(redactedFinal, dataBudget);
      const stepsBudget = Math.max(2, contentBudget - bounded.returnedBytes);
      const boundedSteps = boundCompletedSteps(sanitizedSteps, stepsBudget);
      boundedData = bounded.value;
      boundedStepsList = boundedSteps.steps;
      returnedBytes = jsonUtf8Bytes({
        data: boundedData,
        partialWorkflow: { completedSteps: boundedStepsList, skippedSteps: [] },
      });
    }

    const wfSpillPath = anyTruncated
      ? writeRedactedSpillArtifact(executionId, {
          data: redactedFinal,
          partialWorkflow: { completedSteps: redactedSteps, skippedSteps: [] },
        })
      : undefined;

    this.recordExecutionState({
      executionId,
      mode: "workflow",
      status: "COMPLETED",
      targetSummary: `workflow(${req.steps.length} steps)`,
      invocationsCount,
      durationMs,
      rawResultBytes,
      returnedBytes,
      serversTouched: Array.from(serversTouched),
      createdAt: nowIso,
      updatedAt: new Date().toISOString(),
      resultPreview: boundedData,
      rawResult: rawResultsByStep,
      agentId: req.agentContext?.agentId,
      sessionId: req.agentContext?.sessionId,
      projectId: req.agentContext?.projectId,
    });

    const contextReductionPct = computeContextReductionPct(rawResultBytes, returnedBytes);

    this.writeAudit({
      executionId,
      mode: "workflow",
      status: "COMPLETED",
      invocationsCount,
      serversTouched: Array.from(serversTouched),
      rawResultBytes,
      returnedBytes,
      contextReductionPct,
      durationMs,
    });

    return redactExecuteResponse({
      executionId,
      status: "COMPLETED",
      mode: "workflow",
      invocationsCount,
      durationMs,
      serversTouched: Array.from(serversTouched),
      rawResultBytes,
      returnedBytes,
      contextReductionPct,
      ...(anyTruncated ? { truncated: true, originalBytes: fullCombinedBytes } : {}),
      ...(wfSpillPath ? { spillPath: wfSpillPath } : {}),
      ...(workflowPreflightWarnings.length > 0 ? { warnings: workflowPreflightWarnings } : {}),
      data: boundedData,
      ...(workflowBlocks.length > 0 ? { contentBlocks: workflowBlocks } : {}),
      partialWorkflow: {
        completedSteps: boundedStepsList,
        skippedSteps: [],
      },
    });
  }

  planExecution(req: {
    mode: "single" | "workflow" | "code";
    capabilityId?: string;
    arguments?: Record<string, unknown>;
    steps?: WorkflowStepInput[];
    code?: string;
    allowedServers?: string[];
  }): ExecutionPlan {
    if (req.mode === "single") {
      if (!req.capabilityId) {
        return {
          planId: `plan_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`,
          valid: false,
          mode: "single",
          riskScore: 0,
          requiresApproval: false,
          waves: [],
          dependencyEdges: [],
          warnings: [],
          recoveryHints: ["Provide capabilityId when planning mode='single'."],
          errors: ["CAPABILITY_ID_REQUIRED: capabilityId is required for mode='single'"],
        };
      }
      const plan = this.planner.planWorkflow(
        [
          {
            id: "single",
            capabilityId: req.capabilityId,
            arguments: req.arguments ?? {},
          },
        ],
        { allowedServers: req.allowedServers },
      );
      const preflightWarnings = this.collectPreflightWarnings([req.capabilityId]);
      return {
        ...plan,
        mode: "single",
        warnings: [...plan.warnings, ...preflightWarnings],
      };
    }

    if (req.mode === "workflow") {
      const plan = this.planner.planWorkflow(req.steps ?? [], {
        allowedServers: req.allowedServers,
      });
      const capIds = [
        ...(req.steps ?? []).map((s) => s.capabilityId),
        ...plan.waves.flatMap((w) => w.steps.map((s) => s.capabilityId)),
      ];
      const preflightWarnings = this.collectPreflightWarnings(capIds);
      return preflightWarnings.length > 0
        ? { ...plan, warnings: [...plan.warnings, ...preflightWarnings] }
        : plan;
    }

    const plan = this.planner.planCode(req.code ?? "", {
      allowedServers: req.allowedServers,
    });
    const capIds = plan.waves.flatMap((w) => w.steps.map((s) => s.capabilityId));
    const preflightWarnings = this.collectPreflightWarnings(capIds);
    return preflightWarnings.length > 0
      ? { ...plan, warnings: [...plan.warnings, ...preflightWarnings] }
      : plan;
  }

  explainExecution(
    executionId: string,
    agentContext?: AgentContext,
  ): Record<string, unknown> | null {
    const row = this.registry.db
      .prepare("SELECT * FROM executions WHERE execution_id = ?")
      .get(executionId) as any;
    if (!row) return null;

    if (
      isP8Enabled() &&
      row.agent_id &&
      agentContext?.agentId &&
      row.agent_id !== agentContext.agentId
    ) {
      throw new CoordinatorError(
        "SESSION_OWNERSHIP_DENIED",
        `Execution '${executionId}' belongs to agent '${row.agent_id}', not '${agentContext.agentId}'.`,
      );
    }

    const verReport = this.verificationEngine.getVerificationRecord(executionId);
    const verificationStatus =
      verReport?.verificationStatus ??
      (row.verification_status as string | null) ??
      "unverified";
    const latencyStats =
      this.adaptiveEngine && isP10Enabled() && row.mode === "single"
        ? this.adaptiveEngine.getToolStats(row.target_summary) ?? undefined
        : undefined;

    return {
      executionId: row.execution_id,
      mode: row.mode,
      status: row.status,
      targetSummary: row.target_summary,
      durationMs: row.duration_ms,
      invocationsCount: row.invocations_count,
      rawResultBytes: row.raw_result_bytes,
      returnedBytes: row.returned_bytes,
      serversTouched: JSON.parse(row.servers_touched_json || "[]"),
      verificationStatus,
      stages: verReport?.stages ?? null,
      assertions: redactSecrets(verReport?.assertions ?? []),
      evidence: redactSecrets(verReport?.evidence ?? {}),
      provenance: {
        ...(row.agent_id ? { agentId: row.agent_id } : {}),
        ...(row.session_id ? { sessionId: row.session_id } : {}),
        ...(row.project_id ? { projectId: row.project_id } : {}),
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      },
      ...(latencyStats ? { latencyStats } : {}),
      ...(row.error_code ? { errorCode: row.error_code } : {}),
      ...(row.error_message ? { errorMessage: row.error_message } : {}),
    };
  }

  getExecutionStatus(
    executionId?: string,
    includeRecent = 10,
    includeRawResult = false,
    opts?: {
      includeExplain?: boolean;
      status?: string;
      mode?: string;
      agentId?: string;
    },
  ): {
    execution?: ExecutionStatusRecord | null;
    explain?: Record<string, unknown> | null;
    recent: ExecutionStatusRecord[];
  } {
    const mapRow = (r: any): ExecutionStatusRecord => ({
      executionId: r.execution_id,
      mode: r.mode,
      status: r.status,
      targetSummary: r.target_summary,
      invocationsCount: r.invocations_count,
      durationMs: r.duration_ms,
      rawResultBytes: r.raw_result_bytes,
      returnedBytes: r.returned_bytes,
      serversTouched: JSON.parse(r.servers_touched_json || "[]"),
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      ...(r.error_code ? { errorCode: r.error_code } : {}),
      ...(r.error_message ? { errorMessage: r.error_message } : {}),
      ...(r.result_preview_json ? { resultPreview: JSON.parse(r.result_preview_json) } : {}),
      ...(includeRawResult && r.raw_result_json ? { rawResult: JSON.parse(r.raw_result_json) } : {}),
      ...(r.verification_status ? { verificationStatus: r.verification_status } : {}),
      ...(r.agent_id ? { agentId: r.agent_id } : {}),
      ...(r.session_id ? { sessionId: r.session_id } : {}),
      ...(r.project_id ? { projectId: r.project_id } : {}),
    });

    let execution: ExecutionStatusRecord | null | undefined;
    if (executionId) {
      const row = this.registry.db
        .prepare("SELECT * FROM executions WHERE execution_id = ?")
        .get(executionId);
      execution = row ? mapRow(row) : null;
    }

    const where: string[] = [];
    const params: Array<string | number> = [];
    if (opts?.status) {
      where.push("status = ?");
      params.push(opts.status);
    }
    if (opts?.mode) {
      where.push("mode = ?");
      params.push(opts.mode);
    }
    if (opts?.agentId) {
      where.push("agent_id = ?");
      params.push(opts.agentId);
    }
    const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    const limit = Math.min(Math.max(includeRecent, 1), 50);
    const rows = this.registry.db
      .prepare(`SELECT * FROM executions ${whereSql} ORDER BY created_at DESC LIMIT ?`)
      .all(...params, limit);

    const explain =
      opts?.includeExplain && executionId
        ? this.explainExecution(
            executionId,
            opts.agentId ? { agentId: opts.agentId, sessionId: "" } : undefined,
          )
        : undefined;

    return {
      ...(executionId ? { execution } : {}),
      ...(opts?.includeExplain && executionId ? { explain } : {}),
      recent: rows.map(mapRow),
    };
  }
}
