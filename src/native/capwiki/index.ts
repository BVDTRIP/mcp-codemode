import type { NativeMcpProvider, NativeToolCallResult } from "../native-provider.ts";
import { NativeCapWikiStore } from "./skill-store.ts";

export const CAPWIKI_SERVER_ID = "capability-wiki";

export interface CapWikiProviderOptions {
  repoRoot: string;
  skillDirs?: string[];
}

function okJson(payload: unknown): NativeToolCallResult {
  return {
    content: [{ type: "text", text: JSON.stringify(payload) }],
    structuredContent: payload,
  };
}

function errJson(message: string): NativeToolCallResult {
  return {
    isError: true,
    content: [{ type: "text", text: JSON.stringify({ ok: false, error: message }) }],
    structuredContent: { ok: false, error: message },
  };
}

export function createCapWikiProvider(
  opts: CapWikiProviderOptions,
): NativeMcpProvider & { store: NativeCapWikiStore } {
  const store = new NativeCapWikiStore({
    repoRoot: opts.repoRoot,
    skillDirs: opts.skillDirs,
  });

  const provider: NativeMcpProvider & { store: NativeCapWikiStore } = {
    serverId: CAPWIKI_SERVER_ID,
    displayName: "Native Capability Wiki",
    description:
      "Built-in in-process skill discovery, planning gate, and SKILL.md loader natively integrated with Code Mode.",
    version: "1.0.0",
    defaultCategory: "knowledge-and-docs",
    defaultRiskClass: "read_only",
    store,
    tools: [
      {
        name: "search_skills",
        description:
          "Search indexed SKILL.md capabilities across core repo skills and configured local skill roots. Supports single query or multi-domain queries=[{context, query, limit?}].",
        category: "knowledge-and-docs",
        tags: ["skills", "capwiki", "discovery", "planning"],
        riskClass: "read_only",
        inputSchema: {
          type: "object",
          properties: {
            query: { type: "string", description: "Search keywords" },
            queries: {
              type: "array",
              description: "Multi-domain queries for planning mode",
              items: {
                type: "object",
                properties: {
                  context: { type: "string" },
                  query: { type: "string" },
                  limit: { type: "number" },
                },
                required: ["query"],
              },
            },
            limit: { type: "number", description: "Max results (default 8)" },
            scope: { type: "string", description: "Optional scope (e.g. plan)" },
          },
        },
        handler: async (args) => {
          const limit = typeof args.limit === "number" && args.limit > 0 ? args.limit : 8;
          const multi = Array.isArray(args.queries)
            ? (args.queries as Array<{ context?: string; query?: string; limit?: number }>)
            : null;

          const dedup = new Map<string, ReturnType<NativeCapWikiStore["search"]>[number] & { matchedContext?: string }>();
          if (multi && multi.length > 0) {
            for (const q of multi) {
              const hits = store.search(String(q.query ?? ""), q.limit ?? limit);
              for (const h of hits) {
                const prev = dedup.get(h.canonicalId);
                if (!prev || h.score > prev.score) {
                  dedup.set(h.canonicalId, { ...h, matchedContext: q.context });
                }
              }
            }
          } else {
            const hits = store.search(String(args.query ?? ""), limit);
            for (const h of hits) dedup.set(h.canonicalId, h);
          }

          const items = Array.from(dedup.values())
            .sort((a, b) => b.score - a.score)
            .slice(0, limit)
            .map((s) => ({
              canonicalId: s.canonicalId,
              name: s.name,
              description: s.description,
              provenance: s.provenance,
              state: "candidate",
              tags: s.tags,
              score: s.score,
              ...(s.matchedContext ? { matchedContext: s.matchedContext } : {}),
            }));

          return okJson({
            ok: true,
            backend: "codemode-native-capwiki",
            totalIndexed: store.listAll().length,
            skillDirs: store.getSkillDirs(),
            items,
          });
        },
      },
      {
        name: "load_skill",
        description:
          "Load the full SKILL.md instructions by canonical_id or skill name, optionally resolving declared dependencies.",
        category: "knowledge-and-docs",
        tags: ["skills", "capwiki", "load"],
        riskClass: "read_only",
        inputSchema: {
          type: "object",
          properties: {
            identifier: { type: "string", description: "Skill name or canonical ID (skill::<name>)" },
            resolve_dependencies: { type: "boolean", description: "Include declared dependency metadata" },
          },
          required: ["identifier"],
        },
        handler: async (args) => {
          const identifier = String(args.identifier ?? "").trim();
          const loaded = store.readSkillContent(identifier);
          if (!loaded) {
            return errJson(`Skill '${identifier}' not found in native CapWiki index.`);
          }
          const deps =
            args.resolve_dependencies === true
              ? loaded.skill.dependencies.map((depId) => {
                  const dep = store.resolve(depId);
                  return dep
                    ? { canonicalId: dep.canonicalId, name: dep.name, found: true }
                    : { canonicalId: depId, found: false };
                })
              : [];

          return okJson({
            ok: true,
            state: "loaded",
            canonical_id: loaded.skill.canonicalId,
            name: loaded.skill.name,
            provenance: loaded.skill.provenance,
            bytes: loaded.skill.bytes,
            sha256: loaded.skill.sha256,
            dependencies: deps,
            content: loaded.content,
          });
        },
      },
      {
        name: "read_skill",
        description: "Safely read a SKILL.md by canonical_id or skill name (alias of load_skill).",
        category: "knowledge-and-docs",
        tags: ["skills", "capwiki", "read"],
        riskClass: "read_only",
        inputSchema: {
          type: "object",
          properties: {
            identifier: { type: "string", description: "Skill name or canonical ID" },
          },
          required: ["identifier"],
        },
        handler: async (args) => {
          const identifier = String(args.identifier ?? "").trim();
          const loaded = store.readSkillContent(identifier);
          if (!loaded) {
            return errJson(`Skill '${identifier}' not found in native CapWiki index.`);
          }
          return okJson({
            ok: true,
            state: "loaded",
            canonical_id: loaded.skill.canonicalId,
            name: loaded.skill.name,
            provenance: loaded.skill.provenance,
            content: loaded.content,
          });
        },
      },
      {
        name: "get_skill_metadata",
        description: "Retrieve compact skill metadata without loading full SKILL.md content.",
        category: "knowledge-and-docs",
        tags: ["skills", "capwiki", "metadata"],
        riskClass: "read_only",
        inputSchema: {
          type: "object",
          properties: {
            identifier: { type: "string", description: "Skill name or canonical ID" },
          },
          required: ["identifier"],
        },
        handler: async (args) => {
          const identifier = String(args.identifier ?? "").trim();
          const skill = store.resolve(identifier);
          if (!skill) {
            return errJson(`Skill '${identifier}' not found.`);
          }
          return okJson({
            ok: true,
            canonicalId: skill.canonicalId,
            name: skill.name,
            description: skill.description,
            provenance: skill.provenance,
            tags: skill.tags,
            triggers: skill.triggers,
            dependencies: skill.dependencies,
            bytes: skill.bytes,
            sha256: skill.sha256,
          });
        },
      },
      {
        name: "plan_skill_discovery",
        description:
          "Run the CapWiki planning gate: match skills for a request/stack and optionally auto-load top matches.",
        category: "knowledge-and-docs",
        tags: ["skills", "capwiki", "planning"],
        riskClass: "read_only",
        inputSchema: {
          type: "object",
          properties: {
            request: { type: "string", description: "Task request summary" },
            stack: { type: "string", description: "Optional tech stack hint" },
            auto_load_top: { type: "number", description: "Auto-load top N skills (default 2)" },
          },
          required: ["request"],
        },
        handler: async (args) => {
          const query = `${String(args.request ?? "")} ${String(args.stack ?? "")}`.trim();
          const candidates = store.search(query, 8);
          const autoLoadTop =
            typeof args.auto_load_top === "number" && args.auto_load_top >= 0
              ? Math.min(args.auto_load_top, 5)
              : 2;

          const loaded = candidates.slice(0, autoLoadTop).map((c) => {
            const read = store.readSkillContent(c.canonicalId);
            return {
              canonicalId: c.canonicalId,
              name: c.name,
              provenance: c.provenance,
              state: "loaded",
              content: read?.content ?? "",
            };
          });

          return okJson({
            ok: true,
            backend: "codemode-native-capwiki",
            totalIndexed: store.listAll().length,
            candidates: candidates.map((c) => ({
              canonicalId: c.canonicalId,
              name: c.name,
              description: c.description,
              provenance: c.provenance,
              score: c.score,
            })),
            loaded,
          });
        },
      },
      {
        name: "list_skills",
        description: "List all skills currently indexed by native CapWiki and optionally refresh the index.",
        category: "knowledge-and-docs",
        tags: ["skills", "capwiki", "list"],
        riskClass: "read_only",
        inputSchema: {
          type: "object",
          properties: {
            refresh: { type: "boolean", description: "Re-scan configured skill directories before listing" },
          },
        },
        handler: async (args) => {
          if (args.refresh === true) {
            store.reindex();
          }
          return okJson({
            ok: true,
            skillDirs: store.getSkillDirs(),
            totalIndexed: store.listAll().length,
            skills: store.listAll().map((s) => ({
              canonicalId: s.canonicalId,
              name: s.name,
              description: s.description,
              provenance: s.provenance,
              tags: s.tags,
            })),
          });
        },
      },
    ],
  };

  return provider;
}
