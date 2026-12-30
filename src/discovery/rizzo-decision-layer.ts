import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

export type SystemOneQueryFn = (args: unknown) => Promise<any>;

let cachedDefaultQueryFn: SystemOneQueryFn | null | undefined;

async function resolveDefaultQueryFn(): Promise<SystemOneQueryFn | null> {
  if (cachedDefaultQueryFn !== undefined) return cachedDefaultQueryFn;
  const customPath = process.env.CODEMODE_RIZZO_CLIENT_PATH?.trim();
  if (!customPath) {
    cachedDefaultQueryFn = null;
    return null;
  }
  const resolved = path.resolve(customPath);
  if (!fs.existsSync(resolved)) {
    cachedDefaultQueryFn = null;
    return null;
  }
  try {
    const mod = (await import(pathToFileURL(resolved).href)) as { querySystemOne?: SystemOneQueryFn };
    cachedDefaultQueryFn = typeof mod.querySystemOne === "function" ? mod.querySystemOne : null;
  } catch {
    cachedDefaultQueryFn = null;
  }
  return cachedDefaultQueryFn;
}

export const MAX_CANDIDATES_PER_STAGE = 20;
const MAX_DOMAINS = 20;

export interface CandidateCapability {
  id: string;
  kind: "skill" | "mcp_server" | "mcp_tool" | "plugin" | "agent" | "workflow";
  summary: string;
  domain: string;
  dependencies?: string[];
  enabledInActiveProfile: boolean;
  prerequisiteOk: boolean;
}

export interface DecisionThresholds {
  minConfidence?: number;
  activationThreshold?: number;
  allowAbstain?: boolean;
  maxUnavailableProbability?: number;
}

export interface DecisionContextInput {
  task: string;
  candidates: CandidateCapability[];
  priorOutcomes?: Array<{ capabilityId: string; outcome: "useful" | "not_useful" }>;
  thresholds?: DecisionThresholds;
  timeoutMs?: number;
  decisionLogPath?: string;
  queryFn?: SystemOneQueryFn;
}

export interface DecisionResult {
  decisionLogId: string;
  primaryDomain: string | null;
  strategy: "direct" | "workflow" | "delegate" | "discover_more";
  needMoreDiscovery: boolean;
  selectedSkills: string[];
  selectedServers: string[];
  selectedOther: string[];
  excludedCapabilities: string[];
  blockedByAvailability: Array<{ id: string; reason: string }>;
  escalateToLlm: boolean;
  escalationReasons: string[];
  calls: number;
  latencyMs: number;
  stateBytes: number;
}

function sanitizeId(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9_-]/g, "_");
  return /^[a-zA-Z0-9]/.test(cleaned) ? cleaned.slice(0, 60) : `c_${cleaned.slice(0, 58)}`;
}

function appendDecisionLog(logPath: string | undefined, entry: Record<string, unknown>): void {
  if (!logPath) return;
  try {
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    fs.appendFileSync(logPath, JSON.stringify(entry) + "\n", "utf8");
  } catch {
    // Logging must never block routing
  }
}

export async function decideCapabilities(input: DecisionContextInput): Promise<DecisionResult> {
  const startedAt = Date.now();
  const decisionLogId = `dec_${crypto.randomBytes(6).toString("hex")}`;
  const queryFn = input.queryFn ?? (await resolveDefaultQueryFn());
  if (!queryFn) {
    const fallbackResult: DecisionResult = {
      decisionLogId,
      primaryDomain: null,
      strategy: "discover_more",
      needMoreDiscovery: false,
      selectedSkills: [],
      selectedServers: [],
      selectedOther: [],
      excludedCapabilities: [],
      blockedByAvailability: [],
      escalateToLlm: true,
      escalationReasons: ["rizzo_client_not_configured"],
      calls: 0,
      latencyMs: Date.now() - startedAt,
      stateBytes: 0,
    };
    appendDecisionLog(input.decisionLogPath, {
      decisionLogId,
      task: input.task,
      escalateToLlm: true,
      escalationReasons: fallbackResult.escalationReasons,
      timestamp: new Date().toISOString(),
    });
    return fallbackResult;
  }
  const minConfidence = input.thresholds?.minConfidence ?? 0.55;
  const activationThreshold = input.thresholds?.activationThreshold ?? 0.6;
  const policy = {
    allow_abstain: input.thresholds?.allowAbstain ?? true,
    max_unavailable_probability: input.thresholds?.maxUnavailableProbability ?? 0.5,
    min_top_probability: minConfidence,
  };

  const candidates = input.candidates.slice(0, MAX_CANDIDATES_PER_STAGE);
  const domainMap = new Map<string, string[]>();
  for (const c of candidates) {
    const dom = sanitizeId(c.domain || "general");
    if (!domainMap.has(dom)) domainMap.set(dom, []);
    domainMap.get(dom)!.push(c.id);
  }

  const domainOptions = Array.from(domainMap.entries())
    .slice(0, MAX_DOMAINS)
    .map(([id, caps]) => ({
      id,
      description: `Domain '${id}' (${caps.slice(0, 4).join(", ")})`,
    }));

  if (domainOptions.length < 2) {
    domainOptions.push({ id: "other_escalate", description: "None of the listed domains; escalate to LLM" });
  } else if (domainOptions.length <= 25) {
    domainOptions.push({ id: "other_escalate", description: "Unclear or multi-domain; escalate to LLM" });
  }

  const sharedState = {
    task: input.task,
    candidates: candidates.map((c) => ({
      id: c.id,
      kind: c.kind,
      domain: c.domain,
      summary: c.summary.slice(0, 160),
      deps: c.dependencies?.slice(0, 4) ?? [],
      available: c.enabledInActiveProfile && c.prerequisiteOk,
    })),
    priorOutcomes: input.priorOutcomes?.slice(-5) ?? [],
  };
  const stateBytes = Buffer.byteLength(JSON.stringify(sharedState), "utf8");

  const escalationReasons: string[] = [];
  let calls = 0;

  // Stage 1: Domain + Strategy + Discovery check (1 shared KV-cache call)
  calls += 1;
  const stage1 = await queryFn({
    state: sharedState,
    mode: "shared",
    policy,
    timeoutMs: input.timeoutMs ?? 10_000,
    questions: {
      primary_domain: {
        type: "choice",
        instructions: "Which domain best matches the user task?",
        options: domainOptions,
      },
      strategy: {
        type: "choice",
        instructions: "Which execution strategy fits this task best?",
        options: [
          { id: "direct", description: "Direct single tool or skill execution" },
          { id: "workflow", description: "Structured multi-step pipeline or ecosystem router" },
          { id: "delegate", description: "Delegate to specialized subagent" },
          { id: "discover_more", description: "Need additional discovery before acting" },
        ],
      },
      need_more_discovery: {
        type: "boolean",
        instructions: "Are critical capabilities or context missing from the candidate list?",
      },
    },
  }) as any;

  if (!stage1.ok) {
    escalationReasons.push(`stage1:${stage1.escalatedReason ?? "failed"}`);
    const failedResult: DecisionResult = {
      decisionLogId,
      primaryDomain: null,
      strategy: "discover_more",
      needMoreDiscovery: true,
      selectedSkills: [],
      selectedServers: [],
      selectedOther: [],
      excludedCapabilities: [],
      blockedByAvailability: [],
      escalateToLlm: true,
      escalationReasons,
      calls,
      latencyMs: Date.now() - startedAt,
      stateBytes,
    };
    appendDecisionLog(input.decisionLogPath, { ts: new Date().toISOString(), task: input.task, ...failedResult });
    return failedResult;
  }

  const domAns = stage1.answers.primary_domain;
  const stratAns = stage1.answers.strategy;
  const discAns = stage1.answers.need_more_discovery;

  const primaryDomain: string | null = domAns?.status === "ok" ? (domAns.choice ?? null) : null;
  const strategy: DecisionResult["strategy"] =
    stratAns?.status === "ok" && stratAns.choice ? stratAns.choice : "direct";
  const needMoreDiscovery = discAns?.status === "ok" ? Boolean(discAns.value) : false;

  if (!domAns || domAns.status !== "ok" || !primaryDomain || primaryDomain === "other_escalate") {
    escalationReasons.push(`primary_domain:${domAns?.status ?? "missing"}`);
  } else if ((domAns?.uncertainty?.top_probability ?? 0) < minConfidence) {
    escalationReasons.push(`primary_domain:low_conf:${domAns?.uncertainty?.top_probability ?? 0}`);
  }

  const selectedSkills: string[] = [];
  const selectedServers: string[] = [];
  const selectedOther: string[] = [];
  const excludedCapabilities: string[] = [];
  const blockedByAvailability: Array<{ id: string; reason: string }> = [];

  // Stage 2: Batched per-candidate activation booleans in one shared-KV call
  if (escalationReasons.length === 0 && candidates.length > 0) {
    const stage2Questions: Record<string, any> = {};
    const qidToCandidate = new Map<string, CandidateCapability>();

    for (const c of candidates) {
      const qid = `act_${sanitizeId(c.id)}`;
      qidToCandidate.set(qid, c);
      stage2Questions[qid] = {
        type: "boolean",
        instructions: `Should capability '${c.id}' (${c.kind}: ${c.summary.slice(0, 120)}) be activated for this task?`,
        true_description: "Yes, directly needed for this task.",
        false_description: "No, irrelevant or redundant for this task.",
      };
    }

    calls += 1;
    const stage2 = await queryFn({
      state: sharedState,
      mode: "shared",
      policy: { ...policy, min_top_probability: activationThreshold },
      timeoutMs: input.timeoutMs ?? 10_000,
      questions: stage2Questions,
    }) as any;

    if (!stage2.ok) {
      escalationReasons.push(`stage2:${stage2.escalatedReason ?? "failed"}`);
    } else {
      for (const [qid, c] of qidToCandidate.entries()) {
        const ans = stage2.answers[qid];
        const pTrue = ans?.probability_true_given_available ?? 0;
        const shouldActivate = ans?.status === "ok" && ans.value === true && pTrue >= activationThreshold;

        if (!shouldActivate) {
          excludedCapabilities.push(c.id);
          continue;
        }
        // Hard availability & policy gate (selection != availability != authorization)
        if (!c.enabledInActiveProfile || !c.prerequisiteOk) {
          blockedByAvailability.push({
            id: c.id,
            reason: !c.enabledInActiveProfile ? "disabled_in_active_profile" : "prerequisite_not_met",
          });
          continue;
        }
        if (c.kind === "skill") selectedSkills.push(c.id);
        else if (c.kind === "mcp_server" || c.kind === "mcp_tool") selectedServers.push(c.id);
        else selectedOther.push(c.id);
      }
    }
  }

  const result: DecisionResult = {
    decisionLogId,
    primaryDomain,
    strategy,
    needMoreDiscovery,
    selectedSkills,
    selectedServers,
    selectedOther,
    excludedCapabilities,
    blockedByAvailability,
    escalateToLlm: escalationReasons.length > 0,
    escalationReasons,
    calls,
    latencyMs: Date.now() - startedAt,
    stateBytes,
  };

  appendDecisionLog(input.decisionLogPath, { ts: new Date().toISOString(), task: input.task, ...result });
  return result;
}
