import crypto from "node:crypto";
import type { McpRegistry } from "../registry/sqlite-registry.ts";
import { analyzeSandboxCodeDetailed } from "../security/ast-preflight.ts";
import type {
  CapabilityRecord,
  ExecutionPlan,
  ExecutionWave,
  OperationSafetyClass,
  PlannedOperation,
  PolicyAction,
  WorkflowStepInput,
} from "../types.ts";
import type { PolicyEngine } from "./policy-engine.ts";

export interface CapabilitySafetyClassification {
  safetyClass: OperationSafetyClass;
  riskWeight: number;
  policyAction: PolicyAction;
  reason: string;
}

const DEFAULT_MAX_PARALLEL_BATCH = 8;
const STEP_REF_RE = /\$steps\.([A-Za-z0-9_-]+)\.[A-Za-z0-9_.-]+/g;

export function isP5Enabled(): boolean {
  const raw = process.env.CODEMODE_ENABLE_P5?.trim().toLowerCase();
  return raw !== "false" && raw !== "0";
}

function isParallelSafe(safetyClass: OperationSafetyClass): boolean {
  return safetyClass === "read_only" || safetyClass === "idempotent";
}

function extractImplicitStepRefs(value: unknown, out: Set<string>): void {
  if (typeof value === "string") {
    STEP_REF_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = STEP_REF_RE.exec(value)) !== null) {
      out.add(match[1]);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) extractImplicitStepRefs(item, out);
    return;
  }
  if (value && typeof value === "object") {
    for (const v of Object.values(value as Record<string, unknown>)) {
      extractImplicitStepRefs(v, out);
    }
  }
}

function computeRiskScore(ops: PlannedOperation[]): number {
  if (ops.length === 0) return 0;
  let maxWeight = 0;
  let sumWeight = 0;
  for (const op of ops) {
    if (op.riskWeight > maxWeight) maxWeight = op.riskWeight;
    sumWeight += op.riskWeight;
  }
  const avgWeight = sumWeight / ops.length;
  const fanoutBonus = Math.min(10, Math.max(0, ops.length - 1) * 2);
  return Math.min(100, Math.round(maxWeight * 0.75 + avgWeight * 0.25 + fanoutBonus));
}

function newPlanId(): string {
  return `plan_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
}

export class ExecutionPlanner {
  constructor(
    private readonly registry: McpRegistry,
    private readonly policy: PolicyEngine,
    private readonly getEnabledServers?: () => Set<string>,
  ) {}

  classifyCapability(
    cap: CapabilityRecord,
    args?: Record<string, unknown>,
  ): CapabilitySafetyClassification {
    const decision = this.policy.evaluate(cap, args);
    const annotations = cap.original.annotations ?? {};
    const riskClass = cap.enriched.riskClass;

    if (decision.action === "deny") {
      return {
        safetyClass: "destructive",
        riskWeight: 100,
        policyAction: "deny",
        reason: decision.reason,
      };
    }

    if (decision.action === "require_confirmation") {
      return {
        safetyClass: "approval_required",
        riskWeight: 85,
        policyAction: "require_confirmation",
        reason: decision.reason,
      };
    }

    if (riskClass === "destructive" || annotations.destructiveHint === true) {
      return {
        safetyClass: "destructive",
        riskWeight: 80,
        policyAction: decision.action,
        reason: "Capability marked destructive",
      };
    }

    if (riskClass === "mutating") {
      return {
        safetyClass: "mutating",
        riskWeight: 50,
        policyAction: decision.action,
        reason: "Capability marked mutating",
      };
    }

    if (riskClass === "external_network") {
      return {
        safetyClass: "mutating",
        riskWeight: 55,
        policyAction: decision.action,
        reason: "External network capability",
      };
    }

    if (annotations.readOnlyHint === true) {
      return {
        safetyClass: "read_only",
        riskWeight: 10,
        policyAction: decision.action,
        reason: "Read-only capability (readOnlyHint=true)",
      };
    }

    if (annotations.idempotentHint === true) {
      return {
        safetyClass: "idempotent",
        riskWeight: 25,
        policyAction: decision.action,
        reason: "Idempotent capability (idempotentHint=true)",
      };
    }

    if (annotations.readOnlyHint === false) {
      return {
        safetyClass: "mutating",
        riskWeight: 50,
        policyAction: decision.action,
        reason: "Capability annotated readOnlyHint=false",
      };
    }

    return {
      safetyClass: "mutating",
      riskWeight: 50,
      policyAction: decision.action,
      reason: "Unannotated capability treated conservatively as mutating",
    };
  }

  planWorkflow(
    steps: WorkflowStepInput[],
    opts?: { allowedServers?: string[]; maxParallelBatch?: number },
  ): ExecutionPlan {
    const planId = newPlanId();
    const errors: string[] = [];
    const warnings: string[] = [];
    const recoveryHints: string[] = [];
    const dependencyEdges: Array<{ from: string; to: string }> = [];

    const stepMap = new Map<string, WorkflowStepInput>();
    const stepOrder = new Map<string, number>();
    for (let i = 0; i < steps.length; i++) {
      const s = steps[i];
      if (stepMap.has(s.id)) {
        errors.push(`DUPLICATE_STEP_ID: Duplicate workflow step id '${s.id}'`);
      } else {
        stepMap.set(s.id, s);
        stepOrder.set(s.id, i);
      }
    }

    // Build dependency graph (explicit dependsOn + implicit $steps.<id> references)
    const depsByStep = new Map<string, string[]>();
    const dependents = new Map<string, string[]>();
    const inDegree = new Map<string, number>();

    for (const s of steps) {
      inDegree.set(s.id, 0);
      dependents.set(s.id, []);
    }

    for (const s of steps) {
      const mergedDeps = new Set<string>(s.dependsOn ?? []);
      extractImplicitStepRefs(s.arguments, mergedDeps);
      const depList = [...mergedDeps];
      depsByStep.set(s.id, depList);

      for (const dep of depList) {
        if (dep === s.id) {
          errors.push(`CYCLE_DETECTED: Step '${s.id}' depends on itself`);
          continue;
        }
        if (!stepMap.has(dep)) {
          errors.push(`UNKNOWN_DEPENDENCY: Step '${s.id}' depends on unknown step '${dep}'`);
          continue;
        }
        dependencyEdges.push({ from: dep, to: s.id });
        dependents.get(dep)!.push(s.id);
        inDegree.set(s.id, (inDegree.get(s.id) ?? 0) + 1);
      }
    }

    if (errors.length > 0) {
      if (errors.some((e) => e.includes("UNKNOWN_DEPENDENCY"))) {
        recoveryHints.push("Ensure every dependsOn and $steps.<id> reference points to a declared step id.");
      }
      if (errors.some((e) => e.includes("CYCLE_DETECTED"))) {
        recoveryHints.push("Break circular dependencies between workflow steps so the graph is a DAG.");
      }
      return {
        planId,
        valid: false,
        mode: "workflow",
        riskScore: 0,
        requiresApproval: false,
        waves: [],
        dependencyEdges,
        warnings,
        recoveryHints,
        errors,
      };
    }

    // Kahn's topological sort grouped by independent levels
    const levels: string[][] = [];
    let ready = steps
      .map((s) => s.id)
      .filter((id) => (inDegree.get(id) ?? 0) === 0);
    let processed = 0;

    while (ready.length > 0) {
      levels.push(ready);
      processed += ready.length;
      const nextReady: string[] = [];
      for (const id of ready) {
        for (const nextId of dependents.get(id) ?? []) {
          const deg = (inDegree.get(nextId) ?? 0) - 1;
          inDegree.set(nextId, deg);
          if (deg === 0) {
            nextReady.push(nextId);
          }
        }
      }
      nextReady.sort((a, b) => (stepOrder.get(a) ?? 0) - (stepOrder.get(b) ?? 0));
      ready = nextReady;
    }

    if (processed < steps.length) {
      errors.push("CYCLE_DETECTED: Workflow dependency graph contains a cycle");
      recoveryHints.push("Break circular dependsOn references between workflow steps so the graph is a DAG.");
      return {
        planId,
        valid: false,
        mode: "workflow",
        riskScore: 0,
        requiresApproval: false,
        waves: [],
        dependencyEdges,
        warnings,
        recoveryHints,
        errors,
      };
    }

    // Classify every step
    const enabledSet = this.getEnabledServers?.();
    const plannedById = new Map<string, PlannedOperation>();
    const allOps: PlannedOperation[] = [];

    for (const s of steps) {
      const cap = this.registry.getCapability(s.capabilityId);
      const stepDeps = depsByStep.get(s.id) ?? [];
      if (!cap) {
        errors.push(`CAPABILITY_NOT_FOUND: Capability '${s.capabilityId}' does not exist in registry`);
        const op: PlannedOperation = {
          id: s.id,
          capabilityId: s.capabilityId,
          safetyClass: "mutating",
          riskWeight: 60,
          policyAction: "deny",
          reason: "Capability not found in registry",
          dependsOn: stepDeps,
        };
        plannedById.set(s.id, op);
        allOps.push(op);
        continue;
      }

      const serverId = cap.derived.serverId;
      if (opts?.allowedServers && opts.allowedServers.length > 0 && !opts.allowedServers.includes(serverId)) {
        errors.push(`SERVER_NOT_IN_RUN_SCOPE: Server '${serverId}' is not in allowedServers`);
      }
      if (enabledSet && !enabledSet.has(serverId)) {
        warnings.push(`Server '${serverId}' is not enabled in active profile.`);
      }

      const cls = this.classifyCapability(cap, s.arguments);
      if (cls.policyAction === "deny") {
        errors.push(`POLICY_DENIED: Capability '${cap.derived.canonicalId}' denied (${cls.reason})`);
      }

      const op: PlannedOperation = {
        id: s.id,
        capabilityId: cap.derived.canonicalId,
        serverId,
        safetyClass: cls.safetyClass,
        riskWeight: cls.riskWeight,
        policyAction: cls.policyAction,
        reason: cls.reason,
        dependsOn: stepDeps,
      };
      plannedById.set(s.id, op);
      allOps.push(op);
    }

    // Partition topological levels into safe execution waves
    const p5Enabled = isP5Enabled();
    const maxBatch = Math.max(1, opts?.maxParallelBatch ?? DEFAULT_MAX_PARALLEL_BATCH);
    const waves: ExecutionWave[] = [];
    let waveIndex = 0;

    if (!p5Enabled) {
      warnings.push("P5 execution intelligence disabled via CODEMODE_ENABLE_P5; using sequential fallback.");
      for (const level of levels) {
        for (const id of level) {
          const op = plannedById.get(id)!;
          waves.push({ waveIndex: waveIndex++, parallel: false, steps: [op] });
        }
      }
    } else {
      for (const level of levels) {
        const levelOps = level.map((id) => plannedById.get(id)!);
        const parallelSafeOps = levelOps.filter((op) => isParallelSafe(op.safetyClass));
        const serialOnlyOps = levelOps.filter((op) => !isParallelSafe(op.safetyClass));

        for (let i = 0; i < parallelSafeOps.length; i += maxBatch) {
          const chunk = parallelSafeOps.slice(i, i + maxBatch);
          waves.push({
            waveIndex: waveIndex++,
            parallel: chunk.length > 1,
            steps: chunk,
          });
        }

        // Mutation Safety: never auto-parallelize mutating, destructive, or approval_required ops
        for (const op of serialOnlyOps) {
          waves.push({
            waveIndex: waveIndex++,
            parallel: false,
            steps: [op],
          });
        }
      }
    }

    const requiresApproval = allOps.some(
      (op) => op.policyAction === "require_confirmation" || op.safetyClass === "approval_required",
    );
    const riskScore = computeRiskScore(allOps);

    if (requiresApproval) {
      recoveryHints.push("Approval required before execution; approve pending execution via CLI before retrying.");
    }
    if (allOps.some((op) => !isParallelSafe(op.safetyClass))) {
      recoveryHints.push("Mutating, destructive, or approval-gated steps are isolated into sequential waves.");
    }

    return {
      planId,
      valid: errors.length === 0,
      mode: "workflow",
      riskScore,
      requiresApproval,
      waves,
      dependencyEdges,
      warnings,
      recoveryHints,
      ...(errors.length > 0 ? { errors } : {}),
    };
  }

  planCode(jsCode: string, opts?: { allowedServers?: string[] }): ExecutionPlan {
    const planId = newPlanId();
    const errors: string[] = [];
    const warnings: string[] = [];
    const recoveryHints: string[] = [];

    const ast = analyzeSandboxCodeDetailed(jsCode);
    if (!ast.ok) {
      return {
        planId,
        valid: false,
        mode: "code",
        riskScore: 100,
        requiresApproval: false,
        waves: [],
        dependencyEdges: [],
        warnings,
        recoveryHints: [
          "Remove forbidden constructs (eval, Function, WebAssembly) and dynamic computed property access on mcp or its aliases.",
        ],
        errors: ast.violations,
      };
    }

    const enabledSet = this.getEnabledServers?.();
    const plannedOps: PlannedOperation[] = [];
    const waves: ExecutionWave[] = [];
    let waveIndex = 0;

    for (let i = 0; i < ast.referencedCalls.length; i++) {
      const call = ast.referencedCalls[i];
      const lookupKey = call.canonicalId ?? `${call.namespace}.${call.method}`;
      const cap = this.registry.getCapability(lookupKey);
      const stepId = `code_call_${i + 1}`;

      let op: PlannedOperation;
      if (!cap) {
        warnings.push(`Unresolved capability reference '${lookupKey}' in code preflight.`);
        op = {
          id: stepId,
          capabilityId: lookupKey,
          safetyClass: "mutating",
          riskWeight: 50,
          policyAction: "allow",
          reason: "Unresolved capability reference in static AST analysis",
          dependsOn: [],
        };
      } else {
        const serverId = cap.derived.serverId;
        if (opts?.allowedServers && opts.allowedServers.length > 0 && !opts.allowedServers.includes(serverId)) {
          errors.push(`SERVER_NOT_IN_RUN_SCOPE: Server '${serverId}' is not in allowedServers`);
        }
        if (enabledSet && !enabledSet.has(serverId)) {
          warnings.push(`Server '${serverId}' is not enabled in active profile.`);
        }
        const cls = this.classifyCapability(cap);
        if (cls.policyAction === "deny") {
          errors.push(`POLICY_DENIED: Capability '${cap.derived.canonicalId}' denied (${cls.reason})`);
        }
        op = {
          id: stepId,
          capabilityId: cap.derived.canonicalId,
          serverId,
          safetyClass: cls.safetyClass,
          riskWeight: cls.riskWeight,
          policyAction: cls.policyAction,
          reason: cls.reason,
          dependsOn: [],
        };
      }

      if (call.inPromiseAll && !isParallelSafe(op.safetyClass)) {
        warnings.push(
          `Mutating or approval-gated call '${op.capabilityId}' detected inside Promise.all; serialize side-effecting calls.`,
        );
      }

      plannedOps.push(op);
      waves.push({
        waveIndex: waveIndex++,
        parallel: call.inPromiseAll && isParallelSafe(op.safetyClass),
        steps: [op],
      });
    }

    const requiresApproval = plannedOps.some(
      (op) => op.policyAction === "require_confirmation" || op.safetyClass === "approval_required",
    );
    const riskScore = computeRiskScore(plannedOps);

    if (requiresApproval) {
      recoveryHints.push("Code references approval-gated capabilities; operator approval will be required.");
    }
    if (warnings.some((w) => w.includes("Promise.all"))) {
      recoveryHints.push("Move mutating or destructive calls out of Promise.all into sequential await statements.");
    }

    return {
      planId,
      valid: errors.length === 0,
      mode: "code",
      riskScore,
      requiresApproval,
      waves,
      dependencyEdges: [],
      warnings,
      recoveryHints,
      ...(errors.length > 0 ? { errors } : {}),
    };
  }
}
