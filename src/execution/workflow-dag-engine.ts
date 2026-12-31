import crypto from "node:crypto";
import {
  extractMcpContentBlocks,
  type McpContentBlock,
} from "../mcp-gateway/multimodal-extractor.ts";
import type { McpRegistry } from "../registry/sqlite-registry.ts";
import { redactSecrets } from "../security/redactor.ts";
import type {
  AgentContext,
  ExecuteResponse,
  OperationSafetyClass,
  WorkflowNodeState,
  WorkflowStepInput,
  WorkflowTemplate,
} from "../types.ts";
import { isP8Enabled, type AgentCoordinator } from "../orchestration/agent-coordinator.ts";
import { ExecutionPlanner } from "./execution-planner.ts";
import {
  boundCompletedSteps,
  boundExecutionPayload,
  computeContextReductionPct,
  DEFAULT_MAX_RESULT_BYTES,
  MAX_STORED_RAW_RESULT_BYTES,
  redactExecuteResponse,
  writeRedactedSpillArtifact,
  type ExecutionRouter,
  type WorkflowExecuteInput,
} from "./execution-router.ts";
import type { PolicyEngine } from "./policy-engine.ts";
import { validateToolArguments } from "./schema-validator.ts";

export const DEFAULT_IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;

export function isP6Enabled(): boolean {
  const raw = process.env.CODEMODE_ENABLE_P6?.trim().toLowerCase();
  return raw !== "false" && raw !== "0";
}

function isRetrySafe(safetyClass: OperationSafetyClass): boolean {
  return safetyClass === "read_only" || safetyClass === "idempotent";
}

function lookupPath(root: unknown, dotPath: string): unknown {
  let curr: any = root;
  for (const part of dotPath.split(".")) {
    if (curr === null || curr === undefined || typeof curr !== "object") return undefined;
    if (part === "__proto__" || part === "constructor" || part === "prototype") return undefined;
    if (!Object.prototype.hasOwnProperty.call(curr, part)) return undefined;
    curr = curr[part];
  }
  return curr;
}

function computeWorkflowRequestHash(req: {
  steps: WorkflowStepInput[];
  templateId?: string;
  templateParams?: Record<string, unknown>;
  allowedServers?: string[];
}): string {
  const payload = JSON.stringify({
    steps: req.steps,
    templateId: req.templateId ?? null,
    templateParams: req.templateParams ?? null,
    allowedServers: req.allowedServers ? [...req.allowedServers].sort() : null,
  });
  return crypto.createHash("sha256").update(payload, "utf8").digest("hex");
}

function resolveStepReferences(
  input: unknown,
  stepOutputs: Map<string, { data: unknown; text: string }>,
): unknown {
  if (typeof input === "string") {
    const exactMatch = /^\$steps\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_.-]+)$/.exec(input);
    if (exactMatch) {
      return lookupPath(stepOutputs.get(exactMatch[1]), exactMatch[2]);
    }
    return input.replace(/\$steps\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_.-]+)/g, (_m, stepId, propPath) => {
      const val = lookupPath(stepOutputs.get(stepId), propPath);
      return val === undefined || val === null
        ? ""
        : typeof val === "object"
          ? JSON.stringify(val)
          : String(val);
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

function resolveTemplatePlaceholders(
  input: unknown,
  params: Record<string, unknown>,
): unknown {
  if (typeof input === "string") {
    const exactMatch = /^\{\{([A-Za-z0-9_.-]+)\}\}$/.exec(input);
    if (exactMatch) {
      return lookupPath(params, exactMatch[1]);
    }
    return input.replace(/\{\{([A-Za-z0-9_.-]+)\}\}/g, (_m, key) => {
      const val = lookupPath(params, key);
      return val === undefined || val === null
        ? ""
        : typeof val === "object"
          ? JSON.stringify(val)
          : String(val);
    });
  }
  if (Array.isArray(input)) {
    return input.map((v) => resolveTemplatePlaceholders(v, params));
  }
  if (input && typeof input === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
      out[k] = resolveTemplatePlaceholders(v, params);
    }
    return out;
  }
  return input;
}

function jsonUtf8Bytes(value: unknown): number {
  const serialized = JSON.stringify(value ?? null) ?? "null";
  return Buffer.byteLength(serialized, "utf8");
}

function combineSignals(signals: Array<AbortSignal | undefined>): {
  signal: AbortSignal;
  cleanup: () => void;
} {
  const controller = new AbortController();
  const listeners: Array<[AbortSignal, () => void]> = [];
  for (const sig of signals) {
    if (!sig) continue;
    if (sig.aborted) {
      controller.abort(sig.reason);
      return { signal: controller.signal, cleanup: () => {} };
    }
    const onAbort = () => controller.abort(sig.reason);
    sig.addEventListener("abort", onAbort, { once: true });
    listeners.push([sig, onAbort]);
  }
  return {
    signal: controller.signal,
    cleanup: () => {
      for (const [sig, fn] of listeners) {
        sig.removeEventListener("abort", fn);
      }
    },
  };
}

function shouldRetryError(message: string, code: string, retryOn?: string[]): boolean {
  if (code === "CONFIRMATION_REQUIRED" || code === "POLICY_DENIED" || code === "SCHEMA_VALIDATION_FAILED") {
    return false;
  }
  if (code === "SERVER_NOT_ENABLED_IN_PROFILE" || code === "SERVER_NOT_IN_RUN_SCOPE" || code === "MODE_NOT_ALLOWED") {
    return false;
  }
  if (code === "APPROVAL_PAYLOAD_MISMATCH" || code === "CAPABILITY_NOT_FOUND") {
    return false;
  }
  if (retryOn && retryOn.length > 0) {
    const hay = `${code} ${message}`;
    return retryOn.some((pat) => hay.includes(pat));
  }
  return true;
}

function collectTransitiveDependents(
  rootId: string,
  adjacency: Map<string, string[]>,
): Set<string> {
  const visited = new Set<string>();
  const stack = [...(adjacency.get(rootId) ?? [])];
  while (stack.length > 0) {
    const curr = stack.pop()!;
    if (visited.has(curr)) continue;
    visited.add(curr);
    for (const next of adjacency.get(curr) ?? []) {
      if (!visited.has(next)) stack.push(next);
    }
  }
  return visited;
}

export class WorkflowDagEngine {
  private readonly registry: McpRegistry;
  private readonly policy: PolicyEngine;
  private readonly router: ExecutionRouter;
  private readonly planner: ExecutionPlanner;
  private readonly agentCoordinator?: AgentCoordinator;
  private readonly activeControllers = new Map<string, AbortController>();

  constructor(deps: {
    registry: McpRegistry;
    policyEngine: PolicyEngine;
    router: ExecutionRouter;
    getEnabledServers?: () => Set<string>;
    agentCoordinator?: AgentCoordinator;
  }) {
    this.registry = deps.registry;
    this.policy = deps.policyEngine;
    this.router = deps.router;
    this.planner = new ExecutionPlanner(this.registry, this.policy, deps.getEnabledServers);
    this.agentCoordinator = deps.agentCoordinator;
  }

  cancel(executionId: string, agentId?: string): boolean {
    if (isP8Enabled() && this.agentCoordinator && agentId !== undefined) {
      this.agentCoordinator.assertSessionOwnership(executionId, agentId);
    }
    const controller = this.activeControllers.get(executionId);
    if (!controller) return false;
    controller.abort(new Error(`Workflow '${executionId}' cancelled by caller`));
    return true;
  }

  saveTemplate(
    input: Omit<WorkflowTemplate, "version" | "createdAt" | "updatedAt">,
  ): WorkflowTemplate {
    return this.registry.saveWorkflowTemplate(input);
  }

  getTemplate(templateId: string): WorkflowTemplate | null {
    return this.registry.getWorkflowTemplate(templateId);
  }

  instantiateTemplate(
    templateId: string,
    params: Record<string, unknown>,
  ): WorkflowStepInput[] {
    const tpl = this.registry.getWorkflowTemplate(templateId);
    if (!tpl) {
      throw new Error(`TEMPLATE_NOT_FOUND: Workflow template '${templateId}' does not exist`);
    }
    if (tpl.parametersSchema) {
      const validation = validateToolArguments(
        tpl.parametersSchema,
        params,
        `template:${tpl.templateId}:v${tpl.version}`,
      );
      if (!validation.valid) {
        throw new Error(
          `TEMPLATE_PARAMS_INVALID: Parameters failed schema validation: ${validation.errors.join("; ")}`,
        );
      }
    }
    return tpl.steps.map((s) => ({
      ...s,
      arguments: resolveTemplatePlaceholders(s.arguments ?? {}, params) as Record<string, unknown>,
      ...(s.compensate
        ? {
            compensate: {
              capabilityId: s.compensate.capabilityId,
              arguments: resolveTemplatePlaceholders(
                s.compensate.arguments ?? {},
                params,
              ) as Record<string, unknown>,
            },
          }
        : {}),
    }));
  }

  private persistCheckpoint(params: {
    executionId: string;
    completedSteps: Array<{ id: string; capabilityId: string; ok: boolean; data: unknown }>;
    stepOutputs: Map<string, { data: unknown; text: string }>;
    serversTouched: Set<string>;
    rawResultsByStep: Record<string, unknown>;
    invocationsCount: number;
    rawResultBytes: number;
    nodeStates: Record<string, WorkflowNodeState>;
    status: string;
    idempotencyKey?: string;
    templateParams?: Record<string, unknown>;
  }): void {
    const boundedRawResultsByStep = boundExecutionPayload(
      redactSecrets(params.rawResultsByStep),
      MAX_STORED_RAW_RESULT_BYTES,
    ).value as Record<string, unknown>;

    this.registry.saveWorkflowCheckpoint({
      executionId: params.executionId,
      completedSteps: params.completedSteps,
      stepOutputs: Object.fromEntries(params.stepOutputs.entries()),
      serversTouched: Array.from(params.serversTouched),
      rawResultsByStep: boundedRawResultsByStep,
      invocationsCount: params.invocationsCount,
      rawResultBytes: params.rawResultBytes,
      updatedAt: new Date().toISOString(),
      nodeStates: params.nodeStates,
      status: params.status,
      idempotencyKey: params.idempotencyKey,
      params: params.templateParams,
    });
  }

  private async runNodeWithRetry(params: {
    step: WorkflowStepInput;
    resolvedArgs: Record<string, unknown>;
    safetyClass: OperationSafetyClass;
    executionId: string;
    approvalToken?: string;
    allowedServers?: string[];
    defaultTimeoutMs?: number;
    workflowSignal: AbortSignal;
    agentContext?: AgentContext;
    governorContext?: Parameters<ExecutionRouter["invokeValidatedTool"]>[0]["governorContext"];
  }) {
    const canRetry = isRetrySafe(params.safetyClass);
    const maxAttempts = canRetry
      ? Math.max(1, params.step.retry?.maxAttempts ?? 1)
      : 1;
    const backoffMs = Math.max(0, params.step.retry?.backoffMs ?? 0);
    const retryOn = params.step.retry?.retryOn;
    const effectiveTimeout = params.step.timeoutMs ?? params.defaultTimeoutMs;

    let lastOutcome: Awaited<ReturnType<ExecutionRouter["invokeValidatedTool"]>> | null = null;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (params.workflowSignal.aborted) {
        return {
          ok: false as const,
          status: "FAILED" as const,
          code: "WORKFLOW_CANCELLED",
          message:
            params.workflowSignal.reason instanceof Error
              ? params.workflowSignal.reason.message
              : `Workflow '${params.executionId}' cancelled`,
        };
      }

      const timeoutController = new AbortController();
      let timedOut = false;
      let clampedTimeout: number | undefined;
      if (effectiveTimeout && Number.isFinite(effectiveTimeout) && effectiveTimeout > 0) {
        clampedTimeout = Math.trunc(effectiveTimeout);
        if (clampedTimeout < 1) clampedTimeout = 1;
        if (clampedTimeout > 300_000) clampedTimeout = 300_000;
      }
      const timer = clampedTimeout
        ? setTimeout(() => {
            timedOut = true;
            timeoutController.abort(new Error(`Node '${params.step.id}' timed out after ${clampedTimeout}ms`));
          }, clampedTimeout)
        : undefined;

      const { signal, cleanup } = combineSignals([params.workflowSignal, timeoutController.signal]);
      try {
        const outcome = await this.router.invokeValidatedTool({
          capabilityId: params.step.capabilityId,
          arguments: params.resolvedArgs,
          timeoutMs: effectiveTimeout,
          executionId: params.executionId,
          stepId: params.step.id,
          approvalToken: params.approvalToken,
          allowedServers: params.allowedServers,
          mode: "workflow",
          signal,
          agentContext: params.agentContext,
          governorContext: params.governorContext,
        });

        if (timedOut) {
          lastOutcome = {
            ok: false,
            status: "FAILED",
            code: "NODE_TIMEOUT",
            message: `Node '${params.step.id}' timed out after ${effectiveTimeout}ms`,
          };
        } else if (params.workflowSignal.aborted && (!outcome.ok || !outcome.unwrapped.ok)) {
          return {
            ok: false as const,
            status: "FAILED" as const,
            code: "WORKFLOW_CANCELLED",
            message:
              params.workflowSignal.reason instanceof Error
                ? params.workflowSignal.reason.message
                : `Workflow '${params.executionId}' cancelled`,
          };
        } else {
          lastOutcome = outcome;
        }
      } finally {
        if (timer) clearTimeout(timer);
        cleanup();
      }

      const succeeded = lastOutcome.ok && lastOutcome.unwrapped.ok;
      if (succeeded) return lastOutcome;

      const errCode = !lastOutcome.ok ? lastOutcome.code : "UPSTREAM_TOOL_IS_ERROR";
      const errMsg = !lastOutcome.ok
        ? lastOutcome.message
        : lastOutcome.unwrapped.text || "Upstream tool error";

      if (
        attempt >= maxAttempts ||
        !canRetry ||
        !shouldRetryError(errMsg, errCode, retryOn)
      ) {
        return lastOutcome;
      }

      if (backoffMs > 0) {
        await new Promise((r) => setTimeout(r, backoffMs * attempt));
      }
    }

    return lastOutcome!;
  }

  async execute(
    req: WorkflowExecuteInput,
    governorContext?: Parameters<ExecutionRouter["invokeValidatedTool"]>[0]["governorContext"],
  ): Promise<ExecuteResponse> {
    const started = Date.now();
    const resolvedParentId = req.executionId
      ? (this.policy.resolvePendingParentExecutionId(req.executionId) ?? req.executionId)
      : undefined;
    const executionId =
      resolvedParentId ?? `wf_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const nowIso = new Date().toISOString();
    const effectiveMaxBytes = req.maxResultBytes ?? DEFAULT_MAX_RESULT_BYTES;

    // 1. Idempotency replay check (before invoking any upstream tool)
    const requestHash = req.idempotencyKey
      ? computeWorkflowRequestHash({
          steps: req.steps ?? [],
          templateId: req.templateId,
          templateParams: req.templateParams,
          allowedServers: req.allowedServers,
        })
      : undefined;

    if (req.idempotencyKey && !req.executionId) {
      const existing = this.registry.getIdempotencyRecord(req.idempotencyKey);
      if (existing) {
        if (existing.requestHash && existing.requestHash !== requestHash) {
          return redactExecuteResponse({
            executionId,
            status: "FAILED",
            mode: "workflow",
            invocationsCount: 0,
            durationMs: Date.now() - started,
            serversTouched: [],
            rawResultBytes: 0,
            returnedBytes: 0,
            contextReductionPct: 0,
            error: {
              code: "IDEMPOTENCY_KEY_MISMATCH",
              message: `Idempotency key '${req.idempotencyKey}' was already used with a different workflow payload.`,
            },
          });
        }
        const cached = JSON.parse(existing.responseJson) as ExecuteResponse;
        return redactExecuteResponse({
          ...cached,
          idempotentReplay: true,
          deliveryGuarantee: existing.deliveryGuarantee,
        });
      }
    }

    // 2. Resolve template if templateId provided
    let steps = req.steps ?? [];
    if (req.templateId) {
      try {
        steps = this.instantiateTemplate(req.templateId, req.templateParams ?? {});
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const durationMs = Date.now() - started;
        return redactExecuteResponse({
          executionId,
          status: "FAILED",
          mode: "workflow",
          invocationsCount: 0,
          durationMs,
          serversTouched: [],
          rawResultBytes: 0,
          returnedBytes: 0,
          contextReductionPct: 0,
          error: { code: "TEMPLATE_ERROR", message },
        });
      }
    }

    // 3. Plan DAG waves via ExecutionPlanner (single source of truth)
    const plan = this.planner.planWorkflow(steps, {
      allowedServers: req.allowedServers,
    });
    if (!plan.valid) {
      const nonPolicyErrors = (plan.errors ?? []).filter(
        (e) => !e.startsWith("POLICY_DENIED:") && !e.startsWith("SERVER_NOT_IN_RUN_SCOPE:") && !e.startsWith("CAPABILITY_NOT_FOUND:"),
      );
      if (nonPolicyErrors.length > 0) {
        const durationMs = Date.now() - started;
        const message = nonPolicyErrors.join("; ");
        this.router.recordExecutionState({
          executionId,
          mode: "workflow",
          status: "FAILED",
          targetSummary: `workflow(${steps.length} steps)`,
          invocationsCount: 0,
          durationMs,
          rawResultBytes: 0,
          returnedBytes: 0,
          serversTouched: [],
          createdAt: nowIso,
          updatedAt: new Date().toISOString(),
          errorCode: "DEPENDENCY_ORDER_ERROR",
          errorMessage: message,
          ...(req.agentContext?.agentId ? { agentId: req.agentContext.agentId } : {}),
          ...(req.agentContext?.sessionId ? { sessionId: req.agentContext.sessionId } : {}),
          ...(req.agentContext?.projectId ? { projectId: req.agentContext.projectId } : {}),
          ...((req.requestId ?? req.agentContext?.requestId) ? { requestId: req.requestId ?? req.agentContext?.requestId } : {}),
        });
        return redactExecuteResponse({
          executionId,
          status: "FAILED",
          mode: "workflow",
          invocationsCount: 0,
          durationMs,
          serversTouched: [],
          rawResultBytes: 0,
          returnedBytes: 0,
          contextReductionPct: 0,
          error: { code: "DEPENDENCY_ORDER_ERROR", message, details: plan.errors },
        });
      }
    }

    const stepMap = new Map<string, WorkflowStepInput>(steps.map((s) => [s.id, s]));
    const opById = new Map(
      plan.waves.flatMap((w) => w.steps).map((op) => [op.id, op]),
    );
    const dependentsMap = new Map<string, string[]>();
    for (const s of steps) dependentsMap.set(s.id, []);
    for (const edge of plan.dependencyEdges) {
      dependentsMap.get(edge.from)?.push(edge.to);
    }

    // Determine honest delivery guarantee (never claim exactly-once)
    const allOps = Array.from(opById.values());
    const deliveryGuarantee: "at_most_once" | "at_least_once_idempotent" =
      allOps.length > 0 && allOps.every((op) => isRetrySafe(op.safetyClass))
        ? "at_least_once_idempotent"
        : "at_most_once";

    // 4. Restore checkpoint if resuming
    const checkpoint = req.executionId ? this.registry.getWorkflowCheckpoint(executionId) : null;
    if (checkpoint?.nodeStates) {
      const compensatedIds = Object.entries(checkpoint.nodeStates)
        .filter(([, state]) => state === "COMPENSATED")
        .map(([id]) => id);
      if (compensatedIds.length > 0) {
        return redactExecuteResponse({
          executionId,
          status: "FAILED",
          mode: "workflow",
          invocationsCount: checkpoint.invocationsCount,
          durationMs: Date.now() - started,
          serversTouched: checkpoint.serversTouched,
          rawResultBytes: checkpoint.rawResultBytes,
          returnedBytes: 0,
          contextReductionPct: 0,
          error: {
            code: "WORKFLOW_ALREADY_COMPENSATED",
            message: `Workflow '${executionId}' cannot be resumed because node(s) [${compensatedIds.join(", ")}] were already compensated. Start a new executionId instead.`,
          },
        });
      }
    }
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

    const nodeStates: Record<string, WorkflowNodeState> = checkpoint?.nodeStates
      ? { ...checkpoint.nodeStates }
      : {};
    for (const s of steps) {
      if (completedStepIds.has(s.id)) {
        nodeStates[s.id] = "COMPLETED";
      } else if (!nodeStates[s.id] || nodeStates[s.id] === "FAILED" || nodeStates[s.id] === "RUNNING") {
        nodeStates[s.id] = "PENDING";
      }
    }

    // Register abort controller for cancel(executionId)
    const workflowController = new AbortController();
    this.activeControllers.set(executionId, workflowController);
    const { signal: workflowSignal, cleanup: cleanupWorkflowSignal } = combineSignals([
      workflowController.signal,
      req.signal,
    ]);

    const skippedStepIds = new Set<string>();
    const compensatedSteps: Array<{ id: string; capabilityId: string; ok: boolean; error?: string }> = [];
    let abortFailure:
      | {
          status: "FAILED" | "DENIED" | "PENDING_CONFIRMATION";
          code: string;
          message: string;
          failedStep: { id: string; capabilityId: string; error: string };
        }
      | undefined;

    try {
      for (const wave of plan.waves) {
        if (abortFailure) {
          for (const op of wave.steps) {
            if (!completedStepIds.has(op.id)) {
              nodeStates[op.id] = "SKIPPED";
              skippedStepIds.add(op.id);
            }
          }
          continue;
        }

        if (workflowSignal.aborted) {
          for (const op of wave.steps) {
            if (!completedStepIds.has(op.id)) {
              nodeStates[op.id] = "SKIPPED";
              skippedStepIds.add(op.id);
            }
          }
          abortFailure = {
            status: "FAILED",
            code: "WORKFLOW_CANCELLED",
            message:
              workflowSignal.reason instanceof Error
                ? workflowSignal.reason.message
                : `Workflow '${executionId}' cancelled`,
            failedStep: {
              id: wave.steps[0]?.id ?? "",
              capabilityId: wave.steps[0]?.capabilityId ?? "",
              error: `Workflow '${executionId}' cancelled`,
            },
          };
          continue;
        }

        const pendingOps = wave.steps.filter(
          (op) => !completedStepIds.has(op.id) && !skippedStepIds.has(op.id),
        );
        if (pendingOps.length === 0) continue;

        const runOne = async (opId: string) => {
          const step = stepMap.get(opId)!;
          const op = opById.get(opId);
          const safetyClass: OperationSafetyClass = op?.safetyClass ?? "mutating";
          const resolvedArgs = resolveStepReferences(step.arguments ?? {}, stepOutputs) as Record<
            string,
            unknown
          >;

          nodeStates[opId] = "RUNNING";
          const outcome = await this.runNodeWithRetry({
            step,
            resolvedArgs,
            safetyClass,
            executionId,
            approvalToken: remainingApprovalToken,
            allowedServers: req.allowedServers,
            defaultTimeoutMs: req.timeoutMs,
            workflowSignal,
            agentContext: req.agentContext,
            governorContext: governorContext ?? req,
          });

          this.router.writeAudit({
            executionId,
            stepId: step.id,
            mode: "workflow-step",
            capabilityId: step.capabilityId,
            arguments: resolvedArgs,
            ok: outcome.ok,
          });

          return { step, outcome };
        };

        const results =
          wave.parallel && pendingOps.length > 1
            ? await Promise.all(pendingOps.map((op) => runOne(op.id)))
            : [];

        if (!(wave.parallel && pendingOps.length > 1)) {
          for (const op of pendingOps) {
            if (abortFailure) {
              nodeStates[op.id] = "SKIPPED";
              skippedStepIds.add(op.id);
              continue;
            }
            results.push(await runOne(op.id));
            const last = results[results.length - 1];
            if (!last.outcome.ok || !last.outcome.unwrapped.ok) {
              const mode = last.step.onFailure ?? "abort";
              if (mode === "abort") {
                const idx = pendingOps.indexOf(op);
                for (const rest of pendingOps.slice(idx + 1)) {
                  nodeStates[rest.id] = "SKIPPED";
                  skippedStepIds.add(rest.id);
                }
                break;
              }
            }
          }
        }

        for (const { step, outcome } of results) {
          if (outcome.ok && outcome.unwrapped.ok) {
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
            nodeStates[step.id] = "COMPLETED";

            // Durable per-node checkpoint immediately after each node completes
            this.persistCheckpoint({
              executionId,
              completedSteps,
              stepOutputs,
              serversTouched,
              rawResultsByStep,
              invocationsCount,
              rawResultBytes,
              nodeStates,
              status: "RUNNING",
              idempotencyKey: req.idempotencyKey,
              templateParams: req.templateParams,
            });
          } else {
            const errCode = !outcome.ok ? outcome.code : "UPSTREAM_TOOL_IS_ERROR";
            const errMsg = !outcome.ok
              ? outcome.message
              : outcome.unwrapped.text || "Upstream tool error";
            const failStatus = !outcome.ok ? outcome.status : "FAILED";

            nodeStates[step.id] = failStatus === "PENDING_CONFIRMATION" ? "PENDING" : "FAILED";

            if (failStatus === "PENDING_CONFIRMATION") {
              abortFailure = {
                status: "PENDING_CONFIRMATION",
                code: errCode,
                message: errMsg,
                failedStep: { id: step.id, capabilityId: step.capabilityId, error: errMsg },
              };
              continue;
            }

            const onFailure = step.onFailure ?? "abort";
            if (onFailure === "skip_dependents") {
              for (const depId of collectTransitiveDependents(step.id, dependentsMap)) {
                if (!completedStepIds.has(depId)) {
                  nodeStates[depId] = "SKIPPED";
                  skippedStepIds.add(depId);
                }
              }
            } else if (onFailure === "abort" && !abortFailure) {
              for (const depId of collectTransitiveDependents(step.id, dependentsMap)) {
                if (!completedStepIds.has(depId)) {
                  nodeStates[depId] = "SKIPPED";
                  skippedStepIds.add(depId);
                }
              }
              abortFailure = {
                status: failStatus,
                code: errCode,
                message: errMsg,
                failedStep: { id: step.id, capabilityId: step.capabilityId, error: errMsg },
              };
            }
          }
        }
      }

      // 5. Handle failure / pause / cancellation
      if (abortFailure) {
        // Run compensating actions in reverse completion order (NOT on PENDING_CONFIRMATION)
        if (abortFailure.status !== "PENDING_CONFIRMATION") {
          for (const done of [...completedSteps].reverse()) {
            const step = stepMap.get(done.id);
            if (!step?.compensate) continue;
            const compArgs = resolveStepReferences(
              step.compensate.arguments ?? {},
              stepOutputs,
            ) as Record<string, unknown>;
            const compOutcome = await this.router.invokeValidatedTool({
              capabilityId: step.compensate.capabilityId,
              arguments: compArgs,
              timeoutMs: req.timeoutMs,
              executionId,
              stepId: `${step.id}:compensate`,
              allowedServers: req.allowedServers,
              mode: "workflow",
              agentContext: req.agentContext,
              governorContext: governorContext ?? req,
            });
            const compOk = compOutcome.ok && compOutcome.unwrapped.ok;
            const compErr = !compOutcome.ok
              ? compOutcome.message
              : !compOutcome.unwrapped.ok
                ? compOutcome.unwrapped.text || "Compensating action failed"
                : undefined;
            compensatedSteps.push({
              id: done.id,
              capabilityId: step.compensate.capabilityId,
              ok: compOk,
              ...(compErr ? { error: compErr } : {}),
            });
            if (compOk) {
              nodeStates[done.id] = "COMPENSATED";
            }
          }
        }

        this.persistCheckpoint({
          executionId,
          completedSteps,
          stepOutputs,
          serversTouched,
          rawResultsByStep,
          invocationsCount,
          rawResultBytes,
          nodeStates,
          status: abortFailure.status,
          idempotencyKey: req.idempotencyKey,
          templateParams: req.templateParams,
        });

        const durationMs = Date.now() - started;
        const skippedList = steps
          .map((s) => s.id)
          .filter((id) => skippedStepIds.has(id) && id !== abortFailure!.failedStep.id);
        const boundedFail = boundCompletedSteps(completedSteps, effectiveMaxBytes);
        const boundedStepsArr = boundedFail.steps;
        const failSpillPath = boundedFail.truncated
          ? writeRedactedSpillArtifact(executionId, { completedSteps })
          : undefined;

        this.router.recordExecutionState({
          executionId,
          mode: "workflow",
          status: abortFailure.status,
          targetSummary: `workflow(${steps.length} steps)`,
          invocationsCount,
          durationMs,
          rawResultBytes,
          returnedBytes: boundedFail.returnedBytes,
          serversTouched: Array.from(serversTouched),
          createdAt: nowIso,
          updatedAt: new Date().toISOString(),
          errorCode: abortFailure.code,
          errorMessage: abortFailure.message,
          rawResult: rawResultsByStep,
          ...(req.agentContext?.agentId ? { agentId: req.agentContext.agentId } : {}),
          ...(req.agentContext?.sessionId ? { sessionId: req.agentContext.sessionId } : {}),
          ...(req.agentContext?.projectId ? { projectId: req.agentContext.projectId } : {}),
          ...((req.requestId ?? req.agentContext?.requestId) ? { requestId: req.requestId ?? req.agentContext?.requestId } : {}),
        });

        return redactExecuteResponse({
          executionId,
          status: abortFailure.status,
          mode: "workflow",
          invocationsCount,
          durationMs,
          serversTouched: Array.from(serversTouched),
          rawResultBytes,
          returnedBytes: boundedFail.returnedBytes,
          contextReductionPct: computeContextReductionPct(
            rawResultBytes,
            boundedFail.returnedBytes,
          ),
          deliveryGuarantee,
          ...(compensatedSteps.length > 0 ? { compensatedSteps } : {}),
          ...(boundedFail.truncated
            ? { truncated: true, originalBytes: boundedFail.originalBytes }
            : {}),
          ...(failSpillPath ? { spillPath: failSpillPath } : {}),
          error: { code: abortFailure.code, message: abortFailure.message },
          partialWorkflow: {
            completedSteps: boundedStepsArr,
            failedStep: abortFailure.failedStep,
            skippedSteps: skippedList,
          },
        });
      }

      // 6. All waves succeeded — clear checkpoint, finalize response, store idempotency record
      this.registry.deleteWorkflowCheckpoint(executionId);

      const durationMs = Date.now() - started;
      const workflowBlocks: McpContentBlock[] = [];
      const sanitizedSteps = completedSteps.map((s) => {
        const ext = extractMcpContentBlocks(s.data, workflowBlocks);
        return { ...s, data: ext.sanitized };
      });
      const finalOutput =
        sanitizedSteps.length > 0 ? sanitizedSteps[sanitizedSteps.length - 1].data : null;
      const redactedFinal = redactSecrets(finalOutput);
      const redactedSteps = sanitizedSteps.map((s) => ({
        ...s,
        data: redactSecrets(s.data),
      }));
      const fullCombinedBytes = jsonUtf8Bytes({
        data: redactedFinal,
        partialWorkflow: { completedSteps: redactedSteps, skippedSteps: Array.from(skippedStepIds) },
      });

      let boundedData: unknown = redactedFinal;
      let boundedStepsList = redactedSteps;
      let anyTruncated = false;
      let returnedBytes = fullCombinedBytes;

      if (fullCombinedBytes > effectiveMaxBytes) {
        anyTruncated = true;
        const skippedList = Array.from(skippedStepIds);
        const envelopeOverhead =
          jsonUtf8Bytes({
            data: null,
            partialWorkflow: { completedSteps: [], skippedSteps: skippedList },
          }) - 6;
        const contentBudget = Math.max(16, effectiveMaxBytes - envelopeOverhead);
        const dataBudget = Math.max(16, Math.floor(contentBudget * 0.6));
        const boundedD = boundExecutionPayload(redactedFinal, dataBudget);
        const stepsBudget = Math.max(2, contentBudget - boundedD.returnedBytes);
        const boundedS = boundCompletedSteps(sanitizedSteps, stepsBudget);
        boundedData = boundedD.value;
        boundedStepsList = boundedS.steps;
        returnedBytes = jsonUtf8Bytes({
          data: boundedData,
          partialWorkflow: {
            completedSteps: boundedStepsList,
            skippedSteps: skippedList,
          },
        });
      }

      const wfSpillPath = anyTruncated
        ? writeRedactedSpillArtifact(executionId, {
            data: redactedFinal,
            partialWorkflow: {
              completedSteps: redactedSteps,
              skippedSteps: Array.from(skippedStepIds),
            },
          })
        : undefined;

      this.router.recordExecutionState({
        executionId,
        mode: "workflow",
        status: "COMPLETED",
        targetSummary: `workflow(${steps.length} steps)`,
        invocationsCount,
        durationMs,
        rawResultBytes,
        returnedBytes,
        serversTouched: Array.from(serversTouched),
        createdAt: nowIso,
        updatedAt: new Date().toISOString(),
        resultPreview: boundedData,
        rawResult: rawResultsByStep,
        ...(req.agentContext?.agentId ? { agentId: req.agentContext.agentId } : {}),
        ...(req.agentContext?.sessionId ? { sessionId: req.agentContext.sessionId } : {}),
        ...(req.agentContext?.projectId ? { projectId: req.agentContext.projectId } : {}),
        ...((req.requestId ?? req.agentContext?.requestId) ? { requestId: req.requestId ?? req.agentContext?.requestId } : {}),
      });

      const contextReductionPct = computeContextReductionPct(rawResultBytes, returnedBytes);

      this.router.writeAudit({
        executionId,
        mode: "workflow",
        status: "COMPLETED",
        invocationsCount,
        serversTouched: Array.from(serversTouched),
        rawResultBytes,
        returnedBytes,
        contextReductionPct,
        durationMs,
        deliveryGuarantee,
      });

      const response = redactExecuteResponse({
        executionId,
        status: "COMPLETED",
        mode: "workflow",
        invocationsCount,
        durationMs,
        serversTouched: Array.from(serversTouched),
        rawResultBytes,
        returnedBytes,
        contextReductionPct,
        deliveryGuarantee,
        ...(anyTruncated ? { truncated: true, originalBytes: fullCombinedBytes } : {}),
        ...(wfSpillPath ? { spillPath: wfSpillPath } : {}),
        data: boundedData,
        ...(workflowBlocks.length > 0 ? { contentBlocks: workflowBlocks } : {}),
        partialWorkflow: {
          completedSteps: boundedStepsList,
          skippedSteps: Array.from(skippedStepIds),
        },
      });

      if (req.idempotencyKey) {
        const ttlMs = req.idempotencyTtlMs ?? DEFAULT_IDEMPOTENCY_TTL_MS;
        const createdAt = new Date().toISOString();
        const expiresAt = new Date(Date.now() + Math.max(1000, ttlMs)).toISOString();
        this.registry.saveIdempotencyRecord({
          idempotencyKey: req.idempotencyKey,
          executionId,
          responseJson: JSON.stringify(response),
          deliveryGuarantee,
          requestHash,
          createdAt,
          expiresAt,
        });
      }

      return response;
    } finally {
      cleanupWorkflowSignal();
      this.activeControllers.delete(executionId);
    }
  }
}
