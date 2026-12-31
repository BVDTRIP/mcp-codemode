import { checkTcpPrerequisite } from "../connection/windows-spawn.ts";
import { isP7Enabled, type OperationalMemory } from "../memory/operational-memory.ts";
import { isP10Enabled, type AdaptivePerformanceEngine } from "../performance/adaptive-engine.ts";
import type { McpRegistry } from "../registry/sqlite-registry.ts";
import type { SnippetHit, SnippetStore } from "../snippets/snippet-store.ts";
import type { AgentTraceStore } from "../observability/trace-store.ts";
import type { ExecutionGovernor } from "../governor/index.ts";
import type {
  CapabilityDetailRecord,
  CapabilityRecord,
  CompactCapabilityHit,
  PolicyAction,
  SearchQuery,
} from "../types.ts";

export const ECOSYSTEM_ROUTERS: Record<string, string> = {
  "impeccable-video": "impeccable-video__video_route_pipeline",
  "rea": "rea-craft",
  "rea-craft": "rea-craft",
  "music-vault-notebook": "bvd-music-rhymeforge",
  "rhymeforge": "bvd-music-rhymeforge",
  "rhymeforge-engine": "bvd-music-rhymeforge",
  "soundcraft": "soundcraft",
};

function tokenize(text: string): string[] {
  return text
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 2);
}

const MAX_REF_DEPTH = 4;

function resolveLocalRef(root: Record<string, unknown>, ref: string): unknown {
  if (!ref.startsWith("#/")) return undefined;
  const segments = ref
    .slice(2)
    .split("/")
    .map((seg) => {
      let decoded = seg;
      try {
        decoded = decodeURIComponent(seg);
      } catch {
        decoded = seg;
      }
      return decoded.replace(/~1/g, "/").replace(/~0/g, "~");
    });
  let curr: unknown = root;
  for (const seg of segments) {
    if (!curr || typeof curr !== "object" || !Object.hasOwn(curr, seg)) {
      return undefined;
    }
    curr = (curr as Record<string, unknown>)[seg];
  }
  return curr;
}

function applyNullable(tsType: string, nullable: boolean): string {
  if (!nullable) return tsType;
  if (tsType === "null" || tsType.split(" | ").includes("null")) return tsType;
  const wrapped = tsType.includes(" & ") && !tsType.startsWith("(") ? `(${tsType})` : tsType;
  return `${wrapped} | null`;
}

function dedupeTypes(types: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const t of types) {
    if (!seen.has(t)) {
      seen.add(t);
      out.push(t);
    }
  }
  return out;
}

function renderSchemaNode(schema: unknown, root: Record<string, unknown>, refDepth: number): string {
  if (schema === true) return "unknown";
  if (schema === false) return "never";
  if (!schema || typeof schema !== "object") return "unknown";

  const s = schema as Record<string, unknown>;
  const isNullable = s.nullable === true;

  if (typeof s.$ref === "string") {
    if (refDepth >= MAX_REF_DEPTH) {
      return applyNullable("unknown", isNullable);
    }
    const target = resolveLocalRef(root, s.$ref);
    if (target === undefined) {
      return applyNullable("unknown", isNullable);
    }
    return applyNullable(renderSchemaNode(target, root, refDepth + 1), isNullable);
  }

  if ("const" in s) {
    return applyNullable(JSON.stringify(s.const), isNullable);
  }

  if (Array.isArray(s.enum) && s.enum.length > 0) {
    const union = dedupeTypes(s.enum.map((v) => JSON.stringify(v))).join(" | ");
    return applyNullable(union, isNullable);
  }

  const unionBranches = Array.isArray(s.anyOf)
    ? s.anyOf
    : Array.isArray(s.oneOf)
      ? s.oneOf
      : null;
  if (unionBranches && unionBranches.length > 0) {
    const rendered = dedupeTypes(
      unionBranches.map((branch) => {
        const t = renderSchemaNode(branch, root, refDepth);
        return t.includes(" & ") ? `(${t})` : t;
      }),
    );
    return applyNullable(rendered.join(" | "), isNullable);
  }

  if (Array.isArray(s.allOf) && s.allOf.length > 0) {
    const rendered = dedupeTypes(
      s.allOf.map((branch) => {
        const t = renderSchemaNode(branch, root, refDepth);
        return t.includes(" | ") ? `(${t})` : t;
      }),
    );
    return applyNullable(rendered.join(" & "), isNullable);
  }

  if (Array.isArray(s.type) && s.type.length > 0) {
    const rendered = dedupeTypes(
      s.type.map((singleType) => {
        const clone: Record<string, unknown> = { ...s, type: singleType };
        delete clone.nullable;
        return renderSchemaNode(clone, root, refDepth);
      }),
    );
    return applyNullable(rendered.join(" | "), isNullable);
  }

  let t = typeof s.type === "string" ? s.type : undefined;
  if (!t) {
    if (s.properties !== undefined || s.additionalProperties !== undefined) {
      t = "object";
    } else if (s.items !== undefined || s.prefixItems !== undefined) {
      t = "array";
    }
  }

  if (t === "null") return "null";
  if (t === "string") return applyNullable("string", isNullable);
  if (t === "integer" || t === "number") return applyNullable("number", isNullable);
  if (t === "boolean") return applyNullable("boolean", isNullable);

  if (t === "array") {
    if (Array.isArray(s.prefixItems)) {
      const tupleParts = s.prefixItems.map((item) => renderSchemaNode(item, root, refDepth));
      if (s.items && typeof s.items === "object") {
        tupleParts.push(`...Array<${renderSchemaNode(s.items, root, refDepth)}>`);
      }
      return applyNullable(`[${tupleParts.join(", ")}]`, isNullable);
    }
    if (Array.isArray(s.items)) {
      const tupleParts = s.items.map((item) => renderSchemaNode(item, root, refDepth));
      return applyNullable(`[${tupleParts.join(", ")}]`, isNullable);
    }
    const itemType = s.items !== undefined ? renderSchemaNode(s.items, root, refDepth) : "unknown";
    return applyNullable(`Array<${itemType}>`, isNullable);
  }

  if (t === "object") {
    const props =
      s.properties && typeof s.properties === "object"
        ? (s.properties as Record<string, unknown>)
        : undefined;
    const entries = props ? Object.entries(props) : [];
    const addl = s.additionalProperties;

    if (entries.length === 0) {
      if (addl === false) {
        return applyNullable("{}", isNullable);
      }
      if (addl && typeof addl === "object") {
        return applyNullable(`Record<string, ${renderSchemaNode(addl, root, refDepth)}>`, isNullable);
      }
      return applyNullable("Record<string, unknown>", isNullable);
    }

    const req = new Set<string>(Array.isArray(s.required) ? (s.required as string[]) : []);
    const fields = entries.map(([k, v]) => {
      const safeKey = /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(k) ? k : JSON.stringify(k);
      return `${safeKey}${req.has(k) ? "" : "?"}: ${renderSchemaNode(v, root, refDepth)}`;
    });
    const objType = `{ ${fields.join("; ")} }`;
    if (addl && typeof addl === "object") {
      return applyNullable(`${objType} & Record<string, ${renderSchemaNode(addl, root, refDepth)}>`, isNullable);
    }
    return applyNullable(objType, isNullable);
  }

  return applyNullable("unknown", isNullable);
}

export function jsonSchemaToTs(schema: unknown): string {
  if (!schema || typeof schema !== "object") {
    return schema === false ? "never" : "unknown";
  }
  return renderSchemaNode(schema, schema as Record<string, unknown>, 0);
}

export function renderTypeScriptSignature(cap: CapabilityRecord): string {
  const argType = jsonSchemaToTs(cap.original.inputSchema);
  const outputType = cap.original.outputSchema ? jsonSchemaToTs(cap.original.outputSchema) : "unknown";
  const callPath = `mcp.${cap.derived.codeNamespace}.${cap.derived.codeMethod}`;
  return `declare function ${callPath}(args: ${argType}): Promise<{ ok: boolean; data: ${outputType} }>;`;
}

interface IndexedCapabilityDoc {
  cap: CapabilityRecord;
  tf: Map<string, number>;
  len: number;
  lowerTool: string;
  lowerId: string;
  lowerServer: string;
  lowerCategory: string;
  collisions: string[];
}

export class CapabilityDiscoveryEngine {
  private portCache = new Map<number, { ok: boolean; checkedAt: number }>();
  private cachedCorpusVersion = -1;
  private cachedFtsRevision = -1;
  private cachedCorpus: IndexedCapabilityDoc[] = [];

  constructor(
    private readonly registry: McpRegistry,
    private readonly getEnabledServers: () => Set<string>,
    private readonly resolvePolicy?: (cap: CapabilityRecord) => PolicyAction,
    private readonly snippetStore?: SnippetStore,
    private readonly operationalMemory?: OperationalMemory,
    private readonly adaptiveEngine?: AdaptivePerformanceEngine,
    private readonly traceStore?: AgentTraceStore,
    private readonly governor?: ExecutionGovernor,
  ) {}

  private getOrBuildCorpus(): IndexedCapabilityDoc[] {
    const ver = this.registry.getCapabilityRevision();
    this.cachedFtsRevision = ver;
    if (this.cachedCorpusVersion === ver) {
      return this.cachedCorpus;
    }
    const allCaps = this.registry.listCapabilities({ includeCold: true });
    this.snippetStore?.syncCapabilitiesFts(allCaps, ver);
    const byToolName = new Map<string, string[]>();
    for (const c of allCaps) {
      let arr = byToolName.get(c.original.toolName);
      if (!arr) {
        arr = [];
        byToolName.set(c.original.toolName, arr);
      }
      arr.push(c.derived.canonicalId);
    }

    this.cachedCorpus = allCaps.map((cap) => {
      const nameTokens = tokenize(cap.original.toolName);
      const srvTokens = tokenize(cap.derived.serverId);
      const catTokens = tokenize(`${cap.enriched.category} ${cap.enriched.tags.join(" ")}`);
      const paramTokens = tokenize(cap.derived.paramNames.join(" "));
      const descTokens = tokenize(cap.original.description);

      const weightedBag = [
        ...nameTokens, ...nameTokens, ...nameTokens, ...nameTokens,
        ...srvTokens, ...srvTokens,
        ...catTokens, ...catTokens,
        ...paramTokens,
        ...descTokens,
      ];
      const tf = new Map<string, number>();
      for (const tok of weightedBag) {
        tf.set(tok, (tf.get(tok) ?? 0) + 1);
      }
      const siblings = (byToolName.get(cap.original.toolName) ?? []).filter(
        (id) => id !== cap.derived.canonicalId,
      );
      return {
        cap,
        tf,
        len: Math.max(1, weightedBag.length),
        lowerTool: cap.original.toolName.toLowerCase(),
        lowerId: cap.derived.canonicalId.toLowerCase(),
        lowerServer: cap.derived.serverId.toLowerCase(),
        lowerCategory: cap.enriched.category.toLowerCase(),
        collisions: siblings,
      };
    });
    this.cachedCorpusVersion = ver;
    return this.cachedCorpus;
  }

  private async checkPortsCached(ports: number[]): Promise<boolean> {
    if (!ports || ports.length === 0) return true;
    const now = Date.now();
    for (const port of ports) {
      const cached = this.portCache.get(port);
      if (cached && now - cached.checkedAt < 5_000) {
        if (!cached.ok) return false;
        continue;
      }
      const ok = await checkTcpPrerequisite("127.0.0.1", port, 200);
      this.portCache.set(port, { ok, checkedAt: now });
      if (!ok) return false;
    }
    return true;
  }

  async search(params: SearchQuery): Promise<{
    totalIndexed: number;
    returned: number;
    results: CompactCapabilityHit[];
    matchingSnippets?: SnippetHit[];
  }> {
    const searchStarted = Date.now();
    const enabledSet = this.getEnabledServers();
    const includeCold = (params.includeCold ?? true) && !params.onlyEnabledProfile;
    const corpus = this.getOrBuildCorpus();

    let prunedServers: Set<string> | undefined;
    let prunedCapabilities: Set<string> | undefined;
    if (this.governor) {
      try {
        const projectId = params.projectId ?? "default";
        const mode = this.governor.getMode();
        if (mode !== "disabled" && this.governor.config.resourceOptimizer.enabled) {
          this.governor.pruner.recordSessionPrompt(projectId, params.sessionId ?? "default");
          if (mode === "active" && !params.serverId) {
            prunedServers = this.governor.optimizer.getExcludedServers(projectId, "discovery_exclude");
            prunedCapabilities = this.governor.optimizer.getExcludedCapabilities(projectId, "discovery_exclude");
          }
        }
      } catch {
        prunedServers = undefined;
        prunedCapabilities = undefined;
      }
    }

    const scoped = corpus.filter((d) => {
      if (params.serverId && d.cap.derived.serverId !== params.serverId) return false;
      if (!params.serverId && prunedServers?.has(d.cap.derived.serverId)) return false;
      if (!params.serverId && prunedCapabilities?.has(d.cap.derived.canonicalId)) return false;
      if (!includeCold && !enabledSet.has(d.cap.derived.serverId)) return false;
      return true;
    });

    const catFilter = params.category?.toLowerCase();
    const docs = catFilter ? scoped.filter((d) => d.lowerCategory === catFilter) : scoped;

    const queryStr = (params.query ?? "").trim();
    const queryTokens = tokenize(queryStr);
    const ftsScores = this.snippetStore?.searchCapabilitiesFts(queryStr, undefined, this.cachedFtsRevision);
    const matchingSnippets = this.snippetStore?.search(queryStr, 5, ({ requiredServers }) =>
      requiredServers.every((id) => enabledSet.has(id)) &&
      (!params.serverId || requiredServers.includes(params.serverId)));
    const limit = Math.min(Math.max(params.limit ?? 8, 1), 25);

    const N = Math.max(1, docs.length);
    const avgDl = docs.reduce((acc, d) => acc + d.len, 0) / N;
    const df = new Map<string, number>();
    for (const qTok of queryTokens) {
      let count = 0;
      for (const d of docs) {
        if (d.tf.has(qTok)) count++;
      }
      df.set(qTok, count);
    }

    const k1 = 1.2;
    const b = 0.75;
    const lowerQ = queryStr.toLowerCase();
    const scored: Array<{ doc: IndexedCapabilityDoc; score: number }> = [];

    for (const d of docs) {
      if (queryTokens.length === 0 && !ftsScores?.size) {
        const baseScore = enabledSet.has(d.cap.derived.serverId) ? 2.0 : 1.0;
        scored.push({ doc: d, score: baseScore });
        continue;
      }

      // Preserve exact-match/BM25 ranking, while admitting matches on a stem alone.
      let score = Math.min(1, ftsScores?.get(d.cap.derived.canonicalId) ?? 0);
      if (d.lowerTool === lowerQ || d.lowerId === lowerQ) {
        score += 15;
      } else if (d.lowerTool.includes(lowerQ)) {
        score += 6;
      }

      for (const qTok of queryTokens) {
        const freq = d.tf.get(qTok) ?? 0;
        if (freq > 0) {
          const docFreq = df.get(qTok) ?? 0;
          const idf = Math.log(1 + (N - docFreq + 0.5) / (docFreq + 0.5));
          const num = freq * (k1 + 1);
          const den = freq + k1 * (1 - b + b * (d.len / avgDl));
          score += idf * (num / den);
        } else if (d.lowerTool.includes(qTok) || d.lowerServer.includes(qTok)) {
          score += 0.9;
        }
      }

      if (score > 0) {
        if (enabledSet.has(d.cap.derived.serverId)) {
          score *= 1.15;
        }
        scored.push({ doc: d, score: Number(score.toFixed(4)) });
      }
    }

    const portsByServer = new Map<string, Set<number>>();
    for (const { doc } of scored) {
      const sid = doc.cap.derived.serverId;
      let portSet = portsByServer.get(sid);
      if (!portSet) {
        portSet = new Set<number>();
        portsByServer.set(sid, portSet);
      }
      for (const p of doc.cap.enriched.prerequisitePorts) {
        portSet.add(p);
      }
    }

    const serverPrereqOk = new Map<string, boolean>();
    await Promise.all(
      Array.from(portsByServer.entries()).map(async ([sid, portSet]) => {
        const ok = await this.checkPortsCached(Array.from(portSet));
        serverPrereqOk.set(sid, ok);
      }),
    );

    const rankTier = (serverId: string): number => {
      const enabled = enabledSet.has(serverId);
      const prereqOk = serverPrereqOk.get(serverId) ?? true;
      return enabled && prereqOk ? 3 : enabled ? 2 : prereqOk ? 1 : 0;
    };

    scored.sort(
      (a, b2) =>
        rankTier(b2.doc.cap.derived.serverId) - rankTier(a.doc.cap.derived.serverId) ||
        b2.score - a.score ||
        a.doc.cap.derived.canonicalId.localeCompare(b2.doc.cap.derived.canonicalId),
    );
    const top = scored.slice(0, limit);

    const results: CompactCapabilityHit[] = top.map(({ doc, score }) => {
      const { cap } = doc;
      const prereqOk = serverPrereqOk.get(cap.derived.serverId) ?? true;
      const ecosystemRouter = ECOSYSTEM_ROUTERS[cap.derived.serverId];
      return {
        canonicalId: cap.derived.canonicalId,
        serverId: cap.derived.serverId,
        toolName: cap.original.toolName,
        codeCall: `mcp.${cap.derived.codeNamespace}.${cap.derived.codeMethod}`,
        summary: cap.derived.summaryCompact,
        category: cap.enriched.category,
        requiredParams: cap.derived.requiredParams,
        optionalParamCount: Math.max(0, cap.derived.paramNames.length - cap.derived.requiredParams.length),
        sourceType: cap.original.sourceType,
        ...(cap.original.sourceClient ? { sourceClient: cap.original.sourceClient } : {}),
        ...(cap.original.pluginId ? { pluginId: cap.original.pluginId } : {}),
        ...(cap.original.sourceServerId ? { sourceServerId: cap.original.sourceServerId } : {}),
        enabledInActiveProfile: enabledSet.has(cap.derived.serverId),
        prerequisiteOk: prereqOk,
        schemaTokensEst: cap.derived.estimatedTokens,
        score,
        similarTools: doc.collisions.slice(0, 6),
        ...(ecosystemRouter ? { ecosystemRouter } : {}),
      };
    });

    const matchingMemories =
      params.includeMemory && this.operationalMemory && isP7Enabled() && params.query?.trim()
        ? this.operationalMemory.searchMemory(params.query.trim(), {
            limit: 5,
            scope: params.projectId
              ? { scopeType: "project", scopeId: params.projectId }
              : params.agentId
                ? { scopeType: "agent", scopeId: params.agentId }
                : undefined,
          })
        : undefined;

    if (this.traceStore && (params.requestId || params.agentId || params.query)) {
      this.traceStore.recordEvent({
        requestId: params.requestId,
        agentId: params.agentId,
        sessionId: params.sessionId,
        projectId: params.projectId,
        phase: "capability_discovery",
        state: "completed",
        summary: `Discovered ${results.length}/${scoped.length} capabilities for '${queryStr || "*"}'`,
        durationMs: Date.now() - searchStarted,
        payload: {
          query: queryStr,
          category: params.category ?? null,
          serverId: params.serverId ?? null,
          includeCold,
          totalIndexed: scoped.length,
          returned: results.length,
          topCapabilities: results.slice(0, 6).map((r) => ({
            canonicalId: r.canonicalId,
            score: r.score,
            enabled: r.enabledInActiveProfile,
            prerequisiteOk: r.prerequisiteOk,
          })),
        },
      });
    }

    return {
      totalIndexed: scoped.length,
      returned: results.length,
      results,
      ...(matchingSnippets?.length ? { matchingSnippets } : {}),
      ...(matchingMemories?.length ? { matchingMemories } : {}),
    };
  }

  async getDetails(params: {
    capabilityIds: string[];
    includeRawSchema?: boolean;
    includeTypescript?: boolean;
    includeKnowledge?: boolean;
  }): Promise<CapabilityDetailRecord[]> {
    const searchStarted = Date.now();
    const enabledSet = this.getEnabledServers();
    const includeRaw = params.includeRawSchema ?? false;
    const includeTs = params.includeTypescript ?? true;
    const includeKnowledge = params.includeKnowledge ?? false;
    const out: CapabilityDetailRecord[] = [];

    for (const id of params.capabilityIds) {
      const cap = this.registry.getCapability(id);
      if (!cap) continue;
      const prereqOk = await this.checkPortsCached(cap.enriched.prerequisitePorts);
      const policyAction = this.resolvePolicy ? this.resolvePolicy(cap) : (cap.enriched.policyAction ?? "allow");
      const toolKnowledge =
        this.operationalMemory && isP7Enabled()
          ? this.operationalMemory.getToolKnowledge(cap.derived.canonicalId)
          : undefined;
      const latencyStats =
        includeKnowledge && this.adaptiveEngine && isP10Enabled()
          ? this.adaptiveEngine.getToolStats(cap.derived.canonicalId) ?? undefined
          : undefined;
      out.push({
        canonicalId: cap.derived.canonicalId,
        serverId: cap.derived.serverId,
        toolName: cap.original.toolName,
        codeCall: `mcp.${cap.derived.codeNamespace}.${cap.derived.codeMethod}`,
        description: cap.original.description,
        category: cap.enriched.category,
        riskClass: cap.enriched.riskClass,
        policyAction,
        enabledInActiveProfile: enabledSet.has(cap.derived.serverId),
        prerequisitePorts: cap.enriched.prerequisitePorts,
        prerequisiteOk: prereqOk,
        sourceType: cap.original.sourceType,
        rawSchemaSha256: cap.original.rawSchemaSha256,
        ...(cap.original.sourceClient ? { sourceClient: cap.original.sourceClient } : {}),
        ...(cap.original.sourceFile ? { sourceFile: cap.original.sourceFile } : {}),
        ...(cap.original.pluginId ? { pluginId: cap.original.pluginId } : {}),
        ...(cap.original.sourceServerId ? { sourceServerId: cap.original.sourceServerId } : {}),
        ...(includeTs ? { typescriptSignature: renderTypeScriptSignature(cap) } : {}),
        ...(includeRaw ? { inputSchema: cap.original.inputSchema } : {}),
        ...(cap.original.outputSchema ? { outputSchema: cap.original.outputSchema } : {}),
        ...(cap.original.annotations ? { annotations: cap.original.annotations } : {}),
        ...(toolKnowledge && (toolKnowledge.runs > 0 || toolKnowledge.notes.length > 0 || toolKnowledge.recentCauses.length > 0)
          ? { toolKnowledge }
          : {}),
        ...(latencyStats ? { latencyStats } : {}),
      });
    }
    return out;
  }
}
