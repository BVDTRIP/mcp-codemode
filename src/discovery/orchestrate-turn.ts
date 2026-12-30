import type { GatewayRuntime } from "../mcp-gateway/cli-runtime.ts";
import { decideCapabilities, type CandidateCapability } from "./rizzo-decision-layer.ts";
import { ECOSYSTEM_ROUTERS } from "./discovery-engine.ts";
import type { AgentContext, CompactCapabilityHit } from "../types.ts";

export interface OrchestrateTurnInput {
  task: string;
  surface: "agent" | "code";
  requestId?: string;
  agentContext?: AgentContext;
  workspaceHints?: {
    hasSourceRepo?: boolean;
    hasBinaryArtifact?: boolean;
    hasVideoTimeline?: boolean;
    activeStack?: string;
  };
  recentErrors?: string[];
  maxSkills?: number;
  maxTools?: number;
  rizzoTimeoutMs?: number;
}

export interface OrchestrateDeps {
  runtime: GatewayRuntime;
  queryFn?: (args: unknown) => Promise<unknown>;
}

export interface OrchestrateTurnResult {
  skipped: boolean;
  skipReason?: string;
  primaryDomain: string | null;
  strategy: "direct" | "workflow" | "delegate" | "discover_more";
  shouldPlanFirst: boolean;
  shouldDelegate: boolean;
  ecosystemMandate: { id: string; routerTool?: string; instructionsPath?: string; rule: string } | null;
  selectedSkills: Array<{ name: string; canonicalId: string; provenance: string; reason: string }>;
  selectedMcpTools: Array<{ canonicalId: string; codeCall: string; summary: string; riskClass?: string }>;
  blockedCapabilities: Array<{ id: string; reason: string }>;
  rizzoUsed: boolean;
  escalatedToLlm: boolean;
  latencyMs: number;
}

const TRIVIAL_THRESHOLD = 12;
const CODE_SLASH_MARKERS = ["/", "\\", ".ts", ".js", ".py", ".rs", ".go", ".java", ".c", ".cpp", ".html", ".css", ".json", ".md"];
const TOOL_MARKERS = ["tool", "mcp", "capability", "execute", "run", "build", "deploy", "write", "delete", "create", "fix", "debug"];

interface WikiSkillHit {
  id: string;
  name: string;
  summary: string;
  provenance: string;
  domain: string;
}

function normalizeWikiHits(rawResults: unknown[]): WikiSkillHit[] {
  const out: WikiSkillHit[] = [];
  for (let i = 0; i < rawResults.length; i++) {
    const r = rawResults[i];
    if (!r || typeof r !== "object") continue;
    const rec = r as Record<string, unknown>;
    const name = typeof rec.name === "string" && rec.name ? rec.name : typeof rec.id === "string" ? rec.id : `skill-${i}`;
    const canonicalId = typeof rec.id === "string" && rec.id ? rec.id : `skill:${name}`;
    const summary = typeof rec.description === "string" ? rec.description : typeof rec.summary === "string" ? rec.summary : name;
    const provenance = typeof rec.source === "string" ? rec.source : typeof rec.provenance === "string" ? rec.provenance : "capability-wiki";
    const domain = typeof rec.domain === "string" ? rec.domain : "skills";
    out.push({ id: canonicalId, name, summary, provenance, domain });
  }
  return out;
}

export async function orchestrateTurn(input: OrchestrateTurnInput, deps: OrchestrateDeps): Promise<OrchestrateTurnResult> {
  const startedAt = Date.now();

  // Step 1: Fast-path trivial check
  const trimmed = input.task.trim();
  const hasMarkers = CODE_SLASH_MARKERS.some((m) => trimmed.includes(m)) || TOOL_MARKERS.some((m) => trimmed.toLowerCase().includes(m));
  if (trimmed.length < TRIVIAL_THRESHOLD && !hasMarkers) {
    return {
      skipped: true,
      skipReason: "trivial_prompt",
      primaryDomain: null,
      strategy: "direct",
      shouldPlanFirst: false,
      shouldDelegate: false,
      ecosystemMandate: null,
      selectedSkills: [],
      selectedMcpTools: [],
      blockedCapabilities: [],
      rizzoUsed: false,
      escalatedToLlm: false,
      latencyMs: Date.now() - startedAt,
    };
  }

  const { runtime } = deps;
  const traceStore = runtime.traceStore;
  const reqId = input.requestId ?? input.agentContext?.requestId;
  const agentId = input.agentContext?.agentId;
  const sessionId = input.agentContext?.sessionId;
  const projectId = input.agentContext?.projectId;

  traceStore?.recordEvent({
    requestId: reqId,
    agentId,
    sessionId,
    projectId,
    phase: "request_received",
    state: "completed",
    summary: `Turn received on surface '${input.surface}': ${trimmed.slice(0, 120)}`,
    durationMs: 0,
    payload: {
      task: trimmed,
      surface: input.surface,
      workspaceHints: input.workspaceHints ?? null,
    },
  });

  const scopeKind = /multi.step|plan|pipeline|workflow|orchestrat/i.test(input.task) ? "plan" : "task";
  traceStore?.recordEvent({
    requestId: reqId,
    agentId,
    sessionId,
    projectId,
    phase: "request_interpretation",
    state: "completed",
    summary: `Interpreted scope='${scopeKind}' (hasMarkers=${hasMarkers})`,
    durationMs: Date.now() - startedAt,
    payload: {
      scope: scopeKind,
      hasMarkers,
      activeStack: input.workspaceHints?.activeStack ?? null,
    },
  });

  const enabledServers = runtime.getEnabledServers ? runtime.getEnabledServers() : new Set<string>();

  // Step 2: Parallel Dual-Gateway recall
  const wikiQueryPromise = (async () => {
    try {
      if (!runtime.router?.executeSingle) return [];
      const res = await runtime.router.executeSingle({
        capabilityId: "capability-wiki__search_skills",
        arguments: {
          query: input.task,
          scope: /multi.step|plan|pipeline|workflow|orchestrat/i.test(input.task) ? "plan" : "task",
          client: "locally-uncensored",
          context: input.workspaceHints?.activeStack,
          limit: input.maxSkills ?? 8,
        },
      });
      if (res.status === "COMPLETED" && typeof res.data === "object" && res.data !== null && "results" in res.data) {
        return normalizeWikiHits((res.data as { results?: unknown[] }).results ?? []);
      }
    } catch {
      // capability-wiki may be cold or disconnected — fall back to discovery only
    }
    return [] as WikiSkillHit[];
  })();

  const discoveryPromise = runtime.discovery
    ? runtime.discovery.search({
        query: input.task,
        includeCold: true,
        limit: input.maxTools ?? 12,
        requestId: reqId,
        agentId,
        sessionId,
        projectId,
      })
    : Promise.resolve({ totalIndexed: 0, returned: 0, results: [] as CompactCapabilityHit[] });

  const [wikiHits, discoveryRes] = await Promise.all([wikiQueryPromise, discoveryPromise]);

  // Step 3: Ecosystem Anti-Bypass (video timeline / explicit video task takes precedence over bare keyword hits)
  let ecosystemMandate: { id: string; routerTool?: string; instructionsPath?: string; rule: string } | null = null;
  const wantsVideo =
    Boolean(input.workspaceHints?.hasVideoTimeline) ||
    /\b(video|ffmpeg|timeline|cinema|render|storyboard|impeccable-video)\b/i.test(input.task);
  if (wantsVideo) {
    ecosystemMandate = {
      id: "impeccable-video",
      routerTool: ECOSYSTEM_ROUTERS["impeccable-video"],
      instructionsPath: undefined,
      rule: `Ecosystem impeccable-video must be routed through ${ECOSYSTEM_ROUTERS["impeccable-video"]}; do not use bare leaf skills/tools.`,
    };
  }

  if (!ecosystemMandate) {
    for (const hit of discoveryRes.results) {
      const router = hit.ecosystemRouter ?? ECOSYSTEM_ROUTERS[hit.serverId];
      if (!router) continue;
      if ((hit.serverId === "rea" || hit.serverId === "rea-craft") && input.workspaceHints?.hasSourceRepo && !input.workspaceHints?.hasBinaryArtifact) {
        continue;
      }
      ecosystemMandate = {
        id: hit.serverId,
        routerTool: router,
        instructionsPath: undefined,
        rule: `Ecosystem ${hit.serverId} must be routed through ${router}; do not use bare leaf skills/tools.`,
      };
      break;
    }
  }

  // Step 4: Rizzo Flow 2-stage shared-KV gate over merged skill + MCP candidates
  const skillCandidates: CandidateCapability[] = wikiHits.map((s) => ({
    id: `skill:${s.name}`,
    kind: "skill",
    summary: s.summary,
    domain: s.domain,
    enabledInActiveProfile: true,
    prerequisiteOk: true,
  }));

  const mcpCandidates: CandidateCapability[] = discoveryRes.results.map((hit) => ({
    id: hit.canonicalId,
    kind: "mcp_tool",
    summary: hit.summary,
    domain: hit.category,
    enabledInActiveProfile: hit.enabledInActiveProfile,
    prerequisiteOk: hit.prerequisiteOk,
  }));

  const candidates = [...skillCandidates, ...mcpCandidates];

  let rizzoUsed = false;
  let escalatedToLlm = true;
  let selectedSkills: Array<{ name: string; canonicalId: string; provenance: string; reason: string }> = [];
  let selectedMcpTools: Array<{ canonicalId: string; codeCall: string; summary: string; riskClass?: string }> = [];
  let blockedCapabilities: Array<{ id: string; reason: string }> = [];
  let strategy: "direct" | "workflow" | "delegate" | "discover_more" = ecosystemMandate ? "workflow" : "direct";
  let primaryDomain: string | null = ecosystemMandate ? ecosystemMandate.id : null;

  if (candidates.length > 0) {
    try {
      const decision = await decideCapabilities({
        task: input.task,
        candidates,
        timeoutMs: input.rizzoTimeoutMs ?? 1800,
        queryFn: deps.queryFn as Parameters<typeof decideCapabilities>[0]["queryFn"],
        decisionLogPath: undefined,
      });
      rizzoUsed = true;
      primaryDomain = decision.primaryDomain ?? primaryDomain;
      strategy = decision.strategy;
      blockedCapabilities = decision.blockedByAvailability;
      escalatedToLlm = decision.escalateToLlm;

      if (!decision.escalateToLlm) {
        const skillMap = new Map(wikiHits.map((s) => [`skill:${s.name}`, s]));
        for (const sid of decision.selectedSkills) {
          const hit = skillMap.get(sid) ?? wikiHits.find((s) => s.id === sid || s.name === sid);
          if (hit) {
            selectedSkills.push({
              name: hit.name,
              canonicalId: hit.id,
              provenance: hit.provenance,
              reason: "rizzo_selected",
            });
          }
        }
        for (const mid of decision.selectedServers) {
          const hit = discoveryRes.results.find((h) => h.canonicalId === mid || h.serverId === mid);
          if (hit) {
            selectedMcpTools.push({
              canonicalId: hit.canonicalId,
              codeCall: hit.codeCall,
              summary: hit.summary,
              riskClass: undefined,
            });
          }
        }
      }
    } catch {
      escalatedToLlm = true;
    }
  }

  // Fail-open: keep top-3 deterministic skills + top-5 enabled MCP tools on escalation/timeout
  if (escalatedToLlm || !rizzoUsed) {
    selectedSkills = wikiHits.slice(0, Math.min(input.maxSkills ?? 3, 3)).map((s) => ({
      name: s.name,
      canonicalId: s.id,
      provenance: s.provenance,
      reason: "deterministic_fallback",
    }));
    selectedMcpTools = discoveryRes.results
      .filter((h) => h.enabledInActiveProfile && h.prerequisiteOk)
      .slice(0, Math.min(input.maxTools ?? 5, 5))
      .map((h) => ({
        canonicalId: h.canonicalId,
        codeCall: h.codeCall,
        summary: h.summary,
        riskClass: undefined,
      }));
  }

  const totalLatencyMs = Date.now() - startedAt;
  traceStore?.recordEvent({
    requestId: reqId,
    agentId,
    sessionId,
    projectId,
    phase: "candidate_selection",
    state: "completed",
    summary: `Selected ${selectedMcpTools.length} MCP tools and ${selectedSkills.length} skills from ${candidates.length} candidates`,
    durationMs: totalLatencyMs,
    payload: {
      candidateCount: candidates.length,
      selectedTools: selectedMcpTools.map((t) => t.canonicalId),
      selectedSkills: selectedSkills.map((s) => s.canonicalId),
      blockedCount: blockedCapabilities.length,
      rizzoUsed,
      escalatedToLlm,
    },
  });

  traceStore?.recordEvent({
    requestId: reqId,
    agentId,
    sessionId,
    projectId,
    phase: "routing",
    state: "completed",
    summary: `Routed strategy='${strategy}' domain='${primaryDomain ?? "general"}'${ecosystemMandate ? ` mandate=${ecosystemMandate.routerTool}` : ""}`,
    durationMs: totalLatencyMs,
    payload: {
      task: trimmed,
      primaryDomain,
      strategy,
      ecosystemMandate,
      selectedTools: selectedMcpTools.map((t) => t.canonicalId),
      selectedSkills: selectedSkills.map((s) => s.canonicalId),
      blockedCapabilities,
      rizzoUsed,
      escalatedToLlm,
    },
  });

  return {
    skipped: false,
    primaryDomain,
    strategy,
    shouldPlanFirst: strategy === "workflow",
    shouldDelegate: strategy === "delegate",
    ecosystemMandate,
    selectedSkills,
    selectedMcpTools,
    blockedCapabilities,
    rizzoUsed,
    escalatedToLlm,
    latencyMs: totalLatencyMs,
  };
}
