import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { hasRecognizableSecret, redactText } from "../security/redactor.ts";
import type { SnippetInput, SnippetRecord, SnippetStore } from "../snippets/snippet-store.ts";
import type {
  MemoryKind,
  MemoryScope,
  MemoryTrustState,
  ToolKnowledgeSummary,
  TrustEvidence,
  WorkflowStepInput,
} from "../types.ts";

export function isP7Enabled(): boolean {
  const val = process.env.CODEMODE_ENABLE_P7;
  if (val === undefined) return true;
  const norm = val.trim().toLowerCase();
  return norm !== "false" && norm !== "0";
}

const DEFAULT_SCOPE: MemoryScope = { scopeType: "global", scopeId: "global" };

const TRUST_RANK: Record<MemoryTrustState, number> = {
  deprecated: 0,
  observed: 1,
  candidate: 2,
  validated: 3,
};

const VALID_TRANSITIONS: Record<MemoryTrustState, ReadonlySet<MemoryTrustState>> = {
  observed: new Set(["candidate", "validated", "deprecated"]),
  candidate: new Set(["validated", "deprecated"]),
  validated: new Set(["deprecated"]),
  deprecated: new Set(["observed"]),
};

function normalizeScope(scope?: MemoryScope): MemoryScope {
  if (!scope) return DEFAULT_SCOPE;
  if (scope.scopeType === "global") return DEFAULT_SCOPE;
  const scopeId = scope.scopeId.trim();
  if (!scopeId) {
    throw new Error(`Invalid scopeId for scopeType '${scope.scopeType}'.`);
  }
  return { scopeType: scope.scopeType, scopeId };
}

function matchExpression(query: string): string {
  const tokens = query.replace(/([a-z])([A-Z])/g, "$1 $2").match(/[\p{L}\p{N}\p{M}]+/gu) ?? [];
  return [...new Set(tokens)].map((token) => `"${token}"${token.length >= 4 ? "*" : ""}`).join(" OR ");
}

function hasVerificationEvidence(evidence: TrustEvidence): boolean {
  return (
    (typeof evidence.verifiedExecutions === "number" && evidence.verifiedExecutions >= 1) &&
    evidence.lastVerificationStatus === "verified"
  );
}

export interface SnippetMemoryRecord extends SnippetRecord {
  trustState: MemoryTrustState;
  scopeType: MemoryScope["scopeType"];
  scopeId: string;
  capabilityRevision: number | null;
  schemaHashes: Record<string, string> | null;
  version: number;
}

export interface WorkflowMemoryInput {
  name: string;
  description: string;
  steps: WorkflowStepInput[];
  tags?: string[];
}

export interface WorkflowMemoryRecord extends WorkflowMemoryInput {
  id: string;
  tags: string[];
  trustState: MemoryTrustState;
  scopeType: MemoryScope["scopeType"];
  scopeId: string;
  capabilityRevision: number | null;
  schemaHashes: Record<string, string> | null;
  version: number;
  runs: number;
  successes: number;
  createdAt: string;
  updatedAt: string;
}

export interface ToolKnowledgeInput {
  runs?: number;
  successes?: number;
  failures?: number;
  notes?: string;
  recentCause?: string;
}

export interface FailureMemoryInput {
  canonicalId: string;
  errorCode: string;
  errorMessage: string;
  cause?: string;
  tags?: string[];
}

export interface MemorySearchHit {
  kind: MemoryKind;
  id: string;
  name: string;
  summary: string;
  trustState: MemoryTrustState;
  scopeType: MemoryScope["scopeType"];
  scopeId: string;
  score: number;
  reliabilityRate?: number;
  canonicalId?: string;
}

export interface MemorySearchOptions {
  scope?: MemoryScope;
  kinds?: MemoryKind[];
  minTrustState?: MemoryTrustState;
  limit?: number;
}

export interface PreflightAdvisory {
  canonicalId: string;
  kind: "failure_pattern" | "low_reliability" | "schema_drift";
  message: string;
  reliabilityRate?: number;
  recentCause?: string;
}

export interface SchemaDriftReport {
  driftedSnippets: Array<{ id: string; name: string; changedCapabilities: string[] }>;
  driftedWorkflows: Array<{ id: string; name: string; changedCapabilities: string[] }>;
}

type SnippetExtRow = {
  id: string;
  name: string;
  description: string;
  code: string;
  code_hash: string;
  required_servers_json: string;
  tags_json: string;
  source: SnippetRecord["source"];
  runs: number;
  successes: number;
  total_duration_ms: number;
  created_at: string;
  updated_at: string;
  trust_state: MemoryTrustState;
  scope_type: MemoryScope["scopeType"];
  scope_id: string;
  capability_revision: number | null;
  schema_hashes_json: string | null;
  version: number;
};

type WorkflowRow = {
  id: string;
  name: string;
  description: string;
  steps_json: string;
  tags_json: string;
  trust_state: MemoryTrustState;
  scope_type: MemoryScope["scopeType"];
  scope_id: string;
  capability_revision: number | null;
  schema_hashes_json: string | null;
  version: number;
  runs: number;
  successes: number;
  created_at: string;
  updated_at: string;
};

type ToolKnowledgeRow = {
  id: string;
  canonical_id: string;
  scope_type: MemoryScope["scopeType"];
  scope_id: string;
  runs: number;
  successes: number;
  failures: number;
  recent_causes_json: string;
  notes_json: string;
  trust_state: MemoryTrustState;
  updated_at: string;
};

type FailureRow = {
  id: string;
  canonical_id: string;
  scope_type: MemoryScope["scopeType"];
  scope_id: string;
  error_code: string;
  error_message: string;
  cause: string;
  tags_json: string;
  occurrences: number;
  trust_state: MemoryTrustState;
  created_at: string;
  updated_at: string;
};

function parseJsonOr<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function mapSnippetRow(row: SnippetExtRow): SnippetMemoryRecord {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    code: row.code,
    codeHash: row.code_hash,
    requiredServers: parseJsonOr<string[]>(row.required_servers_json, []),
    tags: parseJsonOr<string[]>(row.tags_json, []),
    source: row.source,
    runs: row.runs,
    successes: row.successes,
    totalDurationMs: row.total_duration_ms,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    trustState: row.trust_state ?? "observed",
    scopeType: row.scope_type ?? "global",
    scopeId: row.scope_id ?? "global",
    capabilityRevision: row.capability_revision ?? null,
    schemaHashes: parseJsonOr<Record<string, string> | null>(row.schema_hashes_json, null),
    version: row.version ?? 1,
  };
}

function mapWorkflowRow(row: WorkflowRow): WorkflowMemoryRecord {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    steps: parseJsonOr<WorkflowStepInput[]>(row.steps_json, []),
    tags: parseJsonOr<string[]>(row.tags_json, []),
    trustState: row.trust_state,
    scopeType: row.scope_type,
    scopeId: row.scope_id,
    capabilityRevision: row.capability_revision,
    schemaHashes: parseJsonOr<Record<string, string> | null>(row.schema_hashes_json, null),
    version: row.version,
    runs: row.runs,
    successes: row.successes,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class OperationalMemory {
  constructor(
    private readonly db: DatabaseSync,
    private readonly snippetStore: SnippetStore,
    private readonly getCapabilityRevision: () => number = () => 0,
    private readonly getKnownSecrets: () => string[] = () => [],
  ) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS workflow_memory (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT NOT NULL,
        steps_json TEXT NOT NULL,
        tags_json TEXT NOT NULL,
        trust_state TEXT NOT NULL DEFAULT 'observed',
        scope_type TEXT NOT NULL DEFAULT 'global',
        scope_id TEXT NOT NULL DEFAULT 'global',
        capability_revision INTEGER,
        schema_hashes_json TEXT,
        version INTEGER NOT NULL DEFAULT 1,
        runs INTEGER NOT NULL DEFAULT 0,
        successes INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE VIRTUAL TABLE IF NOT EXISTS workflow_memory_fts USING fts5(
        workflow_id UNINDEXED, name, description, tags, tokenize='porter unicode61'
      );

      CREATE TABLE IF NOT EXISTS tool_knowledge (
        id TEXT PRIMARY KEY,
        canonical_id TEXT NOT NULL,
        scope_type TEXT NOT NULL DEFAULT 'global',
        scope_id TEXT NOT NULL DEFAULT 'global',
        runs INTEGER NOT NULL DEFAULT 0,
        successes INTEGER NOT NULL DEFAULT 0,
        failures INTEGER NOT NULL DEFAULT 0,
        recent_causes_json TEXT NOT NULL DEFAULT '[]',
        notes_json TEXT NOT NULL DEFAULT '[]',
        trust_state TEXT NOT NULL DEFAULT 'observed',
        updated_at TEXT NOT NULL,
        UNIQUE(canonical_id, scope_type, scope_id)
      );

      CREATE TABLE IF NOT EXISTS failure_memory (
        id TEXT PRIMARY KEY,
        canonical_id TEXT NOT NULL,
        scope_type TEXT NOT NULL DEFAULT 'global',
        scope_id TEXT NOT NULL DEFAULT 'global',
        error_code TEXT NOT NULL,
        error_message TEXT NOT NULL,
        cause TEXT NOT NULL DEFAULT '',
        tags_json TEXT NOT NULL DEFAULT '[]',
        occurrences INTEGER NOT NULL DEFAULT 1,
        trust_state TEXT NOT NULL DEFAULT 'observed',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE VIRTUAL TABLE IF NOT EXISTS failure_memory_fts USING fts5(
        failure_id UNINDEXED, canonical_id, error_code, error_message, cause, tags, tokenize='porter unicode61'
      );
    `);
  }

  private atomic<T>(write: () => T): T {
    this.db.exec("SAVEPOINT operational_memory_write");
    try {
      const result = write();
      this.db.exec("RELEASE operational_memory_write");
      return result;
    } catch (err) {
      this.db.exec("ROLLBACK TO operational_memory_write; RELEASE operational_memory_write");
      throw err;
    }
  }

  private assertNoSecrets(values: unknown[]): void {
    const known = this.getKnownSecrets();
    for (const v of values) {
      const text = typeof v === "string" ? v : JSON.stringify(v ?? "");
      if (hasRecognizableSecret(text, known)) {
        throw new Error("Memory entry contains recognizable credentials and was not saved.");
      }
    }
  }

  private scopeVisible(rowScopeType: string, rowScopeId: string, target: MemoryScope): boolean {
    if (rowScopeType === "global" && rowScopeId === "global") return true;
    return rowScopeType === target.scopeType && rowScopeId === target.scopeId;
  }

  recordSnippet(
    input: SnippetInput,
    scope?: MemoryScope,
    capabilityRevision?: number,
    schemaHashes?: Record<string, string>,
  ): SnippetMemoryRecord {
    const sc = normalizeScope(scope);
    this.assertNoSecrets([input.name, input.description, input.code, input.tags ?? [], input.requiredServers ?? []]);
    const codeHash = createHash("sha256").update(input.code.trim()).digest("hex");
    const rev = capabilityRevision ?? this.getCapabilityRevision();
    const hashesJson = schemaHashes ? JSON.stringify(schemaHashes) : null;

    return this.atomic(() => {
      const existing = this.db
        .prepare("SELECT * FROM snippets WHERE code_hash = ?")
        .get(codeHash) as SnippetExtRow | undefined;

      if (existing) {
        const exScopeType = existing.scope_type ?? "global";
        const exScopeId = existing.scope_id ?? "global";
        if (exScopeType !== "global" && (exScopeType !== sc.scopeType || exScopeId !== sc.scopeId)) {
          throw new Error(
            `Snippet scope conflict: existing entry belongs to '${exScopeType}:${exScopeId}', cannot overwrite from '${sc.scopeType}:${sc.scopeId}'.`,
          );
        }
        // Preserve existing trust_state, scope_type, scope_id, version, capability_revision, and schema_hashes_json.
        const saved = this.snippetStore.save(input);
        return this.getSnippet(saved.id)!;
      }

      const saved = this.snippetStore.save(input);
      this.db
        .prepare(
          `UPDATE snippets
           SET trust_state = 'observed', scope_type = ?, scope_id = ?, capability_revision = ?, schema_hashes_json = ?, version = 1
           WHERE id = ?`,
        )
        .run(sc.scopeType, sc.scopeId, rev, hashesJson, saved.id);
      return this.getSnippet(saved.id)!;
    });
  }

  recordSnippetRun(id: string, ok: boolean, durationMs: number): void {
    this.snippetStore.recordRun(id, ok, durationMs);
  }

  recordWorkflowRun(id: string, ok: boolean): void {
    this.db
      .prepare(
        `UPDATE workflow_memory
         SET runs = runs + 1, successes = successes + ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(ok ? 1 : 0, new Date().toISOString(), id);
  }

  getSnippet(id: string): SnippetMemoryRecord | undefined {
    const row = this.db.prepare("SELECT * FROM snippets WHERE id = ?").get(id) as SnippetExtRow | undefined;
    return row ? mapSnippetRow(row) : undefined;
  }

  recordWorkflow(
    input: WorkflowMemoryInput,
    scope?: MemoryScope,
    capabilityRevision?: number,
    schemaHashes?: Record<string, string>,
  ): WorkflowMemoryRecord {
    const sc = normalizeScope(scope);
    this.assertNoSecrets([input.name, input.description, input.steps, input.tags ?? []]);
    const id = randomUUID();
    const now = new Date().toISOString();
    const tags = input.tags ?? [];
    const rev = capabilityRevision ?? this.getCapabilityRevision();
    const hashesJson = schemaHashes ? JSON.stringify(schemaHashes) : null;

    return this.atomic(() => {
      this.db
        .prepare(
          `INSERT INTO workflow_memory (
            id, name, description, steps_json, tags_json, trust_state,
            scope_type, scope_id, capability_revision, schema_hashes_json,
            version, runs, successes, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, 'observed', ?, ?, ?, ?, 1, 0, 0, ?, ?)`,
        )
        .run(
          id,
          input.name,
          input.description,
          JSON.stringify(input.steps),
          JSON.stringify(tags),
          sc.scopeType,
          sc.scopeId,
          rev,
          hashesJson,
          now,
          now,
        );
      this.db
        .prepare("INSERT INTO workflow_memory_fts(workflow_id, name, description, tags) VALUES (?, ?, ?, ?)")
        .run(id, input.name, input.description, tags.join(" "));
      return this.getWorkflow(id)!;
    });
  }

  getWorkflow(id: string): WorkflowMemoryRecord | undefined {
    const row = this.db.prepare("SELECT * FROM workflow_memory WHERE id = ?").get(id) as WorkflowRow | undefined;
    return row ? mapWorkflowRow(row) : undefined;
  }

  recordToolKnowledge(canonicalId: string, data: ToolKnowledgeInput, scope?: MemoryScope): ToolKnowledgeSummary {
    const sc = normalizeScope(scope);
    this.assertNoSecrets([canonicalId, data.notes ?? "", data.recentCause ?? ""]);
    const now = new Date().toISOString();
    const existing = this.db
      .prepare("SELECT * FROM tool_knowledge WHERE canonical_id = ? AND scope_type = ? AND scope_id = ?")
      .get(canonicalId, sc.scopeType, sc.scopeId) as ToolKnowledgeRow | undefined;

    const runs = (existing?.runs ?? 0) + (data.runs ?? 0);
    const successes = (existing?.successes ?? 0) + (data.successes ?? 0);
    const failures = (existing?.failures ?? 0) + (data.failures ?? 0);
    const recentCauses = parseJsonOr<string[]>(existing?.recent_causes_json, []);
    if (data.recentCause) {
      const next = [data.recentCause, ...recentCauses.filter((c) => c !== data.recentCause)].slice(0, 10);
      recentCauses.length = 0;
      recentCauses.push(...next);
    }
    const notes = parseJsonOr<string[]>(existing?.notes_json, []);
    if (data.notes && !notes.includes(data.notes)) {
      notes.push(data.notes);
    }

    if (existing) {
      this.db
        .prepare(
          `UPDATE tool_knowledge
           SET runs = ?, successes = ?, failures = ?, recent_causes_json = ?, notes_json = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(runs, successes, failures, JSON.stringify(recentCauses), JSON.stringify(notes), now, existing.id);
    } else {
      this.db
        .prepare(
          `INSERT INTO tool_knowledge (
            id, canonical_id, scope_type, scope_id, runs, successes, failures,
            recent_causes_json, notes_json, trust_state, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'observed', ?)`,
        )
        .run(
          randomUUID(),
          canonicalId,
          sc.scopeType,
          sc.scopeId,
          runs,
          successes,
          failures,
          JSON.stringify(recentCauses),
          JSON.stringify(notes),
          now,
        );
    }

    return {
      reliabilityRate: runs > 0 ? Number((successes / runs).toFixed(4)) : 1,
      runs,
      successes,
      failures,
      recentCauses,
      notes,
    };
  }

  getToolKnowledge(canonicalId: string, scope?: MemoryScope): ToolKnowledgeSummary {
    const sc = normalizeScope(scope);
    const rows = this.db
      .prepare("SELECT * FROM tool_knowledge WHERE canonical_id = ?")
      .all(canonicalId) as ToolKnowledgeRow[];

    let runs = 0;
    let successes = 0;
    let failures = 0;
    const causesSet = new Set<string>();
    const notesSet = new Set<string>();

    for (const row of rows) {
      if (!this.scopeVisible(row.scope_type, row.scope_id, sc)) continue;
      runs += row.runs;
      successes += row.successes;
      failures += row.failures;
      for (const c of parseJsonOr<string[]>(row.recent_causes_json, [])) causesSet.add(c);
      for (const n of parseJsonOr<string[]>(row.notes_json, [])) notesSet.add(n);
    }

    return {
      reliabilityRate: runs > 0 ? Number((successes / runs).toFixed(4)) : 1,
      runs,
      successes,
      failures,
      recentCauses: Array.from(causesSet).slice(0, 10),
      notes: Array.from(notesSet),
    };
  }

  recordFailure(input: FailureMemoryInput, scope?: MemoryScope): string {
    const sc = normalizeScope(scope);
    const cause = input.cause ?? input.errorCode;
    const tags = input.tags ?? [];
    this.assertNoSecrets([input.canonicalId, input.errorCode, input.errorMessage, cause, tags]);
    const now = new Date().toISOString();

    return this.atomic(() => {
      const existing = this.db
        .prepare(
          `SELECT * FROM failure_memory
           WHERE canonical_id = ? AND scope_type = ? AND scope_id = ? AND error_code = ? AND error_message = ?`,
        )
        .get(input.canonicalId, sc.scopeType, sc.scopeId, input.errorCode, input.errorMessage) as FailureRow | undefined;

      if (existing) {
        this.db
          .prepare("UPDATE failure_memory SET occurrences = occurrences + 1, updated_at = ? WHERE id = ?")
          .run(now, existing.id);
        return existing.id;
      }

      const id = randomUUID();
      this.db
        .prepare(
          `INSERT INTO failure_memory (
            id, canonical_id, scope_type, scope_id, error_code, error_message,
            cause, tags_json, occurrences, trust_state, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 'observed', ?, ?)`,
        )
        .run(
          id,
          input.canonicalId,
          sc.scopeType,
          sc.scopeId,
          input.errorCode,
          input.errorMessage,
          cause,
          JSON.stringify(tags),
          now,
          now,
        );
      this.db
        .prepare(
          `INSERT INTO failure_memory_fts(failure_id, canonical_id, error_code, error_message, cause, tags)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(id, input.canonicalId, input.errorCode, input.errorMessage, cause, tags.join(" "));
      return id;
    });
  }

  promoteTrustState(
    kind: MemoryKind,
    id: string,
    nextState: MemoryTrustState,
    evidence: TrustEvidence = {},
    scope?: MemoryScope,
  ): void {
    const table =
      kind === "snippet"
        ? "snippets"
        : kind === "workflow"
          ? "workflow_memory"
          : kind === "tool_knowledge"
            ? "tool_knowledge"
            : "failure_memory";

    const row = this.db
      .prepare(`SELECT * FROM ${table} WHERE id = ?`)
      .get(id) as { trust_state: MemoryTrustState; successes?: number; scope_type?: string; scope_id?: string } | undefined;
    if (!row) {
      throw new Error(`Memory entry '${kind}:${id}' not found.`);
    }

    if (scope) {
      const target = normalizeScope(scope);
      const rowScopeType = row.scope_type ?? "global";
      const rowScopeId = row.scope_id ?? "global";
      if (rowScopeType !== target.scopeType || rowScopeId !== target.scopeId) {
        throw new Error(
          `Scope violation: cannot mutate '${kind}:${id}' in scope '${rowScopeType}:${rowScopeId}' from '${target.scopeType}:${target.scopeId}'.`,
        );
      }
    }

    const current = row.trust_state ?? "observed";
    if (current === nextState) return;
    if (!VALID_TRANSITIONS[current].has(nextState)) {
      throw new Error(`Invalid trust state transition: ${current} -> ${nextState}`);
    }

    if (nextState === "candidate") {
      if ((kind === "snippet" || kind === "workflow") && (row.successes ?? 0) < 1) {
        throw new Error("Promotion to 'candidate' requires at least 1 successful run.");
      }
    }

    if (nextState === "validated") {
      if (!hasVerificationEvidence(evidence)) {
        throw new Error(
          "Promotion to 'validated' requires explicit verification evidence (verifiedExecutions >= 1 and lastVerificationStatus === 'verified').",
        );
      }
    }

    this.db
      .prepare(`UPDATE ${table} SET trust_state = ?, updated_at = ? WHERE id = ?`)
      .run(nextState, new Date().toISOString(), id);
  }

  searchMemory(query: string, opts: MemorySearchOptions = {}): MemorySearchHit[] {
    const match = matchExpression(query);
    if (!match) return [];
    const targetScope = normalizeScope(opts.scope);
    const kinds = new Set<MemoryKind>(opts.kinds ?? ["snippet", "workflow", "tool_knowledge", "failure"]);
    const minRank = opts.minTrustState ? TRUST_RANK[opts.minTrustState] : 0;
    const limit = opts.limit ?? 10;
    const hits: MemorySearchHit[] = [];

    if (kinds.has("snippet")) {
      const rows = this.db
        .prepare(
          `SELECT s.*, bm25(snippets_fts) AS relevance FROM snippets_fts
           JOIN snippets AS s ON s.id = snippets_fts.snippet_id
           WHERE snippets_fts MATCH ?`,
        )
        .all(match) as Array<SnippetExtRow & { relevance: number }>;
      for (const row of rows) {
        const ts = row.trust_state ?? "observed";
        if (!this.scopeVisible(row.scope_type ?? "global", row.scope_id ?? "global", targetScope)) continue;
        if (TRUST_RANK[ts] < minRank) continue;
        const rate = row.runs > 0 ? row.successes / row.runs : 0;
        const score = Math.max(0.01, -row.relevance) * (1 + 0.2 * Math.log(row.runs + 1) * rate);
        hits.push({
          kind: "snippet",
          id: row.id,
          name: row.name,
          summary: row.description,
          trustState: ts,
          scopeType: row.scope_type ?? "global",
          scopeId: row.scope_id ?? "global",
          score,
          reliabilityRate: row.runs > 0 ? Number(rate.toFixed(4)) : 1,
        });
      }
    }

    if (kinds.has("workflow")) {
      const rows = this.db
        .prepare(
          `SELECT w.*, bm25(workflow_memory_fts) AS relevance FROM workflow_memory_fts
           JOIN workflow_memory AS w ON w.id = workflow_memory_fts.workflow_id
           WHERE workflow_memory_fts MATCH ?`,
        )
        .all(match) as Array<WorkflowRow & { relevance: number }>;
      for (const row of rows) {
        if (!this.scopeVisible(row.scope_type, row.scope_id, targetScope)) continue;
        if (TRUST_RANK[row.trust_state] < minRank) continue;
        const rate = row.runs > 0 ? row.successes / row.runs : 0;
        const score = Math.max(0.01, -row.relevance) * (1 + 0.2 * Math.log(row.runs + 1) * rate);
        hits.push({
          kind: "workflow",
          id: row.id,
          name: row.name,
          summary: row.description,
          trustState: row.trust_state,
          scopeType: row.scope_type,
          scopeId: row.scope_id,
          score,
          reliabilityRate: row.runs > 0 ? Number(rate.toFixed(4)) : 1,
        });
      }
    }

    if (kinds.has("tool_knowledge")) {
      const queryTokens = (query.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase().match(/[\p{L}\p{N}\p{M}]+/gu) ?? []);
      if (queryTokens.length > 0) {
        const rows = this.db
          .prepare("SELECT * FROM tool_knowledge")
          .all() as ToolKnowledgeRow[];
        for (const row of rows) {
          if (!this.scopeVisible(row.scope_type, row.scope_id, targetScope)) continue;
          if (TRUST_RANK[row.trust_state] < minRank) continue;
          const causes = parseJsonOr<string[]>(row.recent_causes_json, []);
          const notes = parseJsonOr<string[]>(row.notes_json, []);
          const haystack = `${row.canonical_id} ${causes.join(" ")} ${notes.join(" ")}`.toLowerCase();
          let matched = 0;
          for (const tok of new Set(queryTokens)) {
            if (haystack.includes(tok)) matched++;
          }
          if (matched === 0) continue;
          const rate = row.runs > 0 ? row.successes / row.runs : 1;
          const score = matched * (1 + 0.2 * Math.log(row.runs + 1) * rate);
          const summaryParts: string[] = [];
          if (notes.length > 0) summaryParts.push(notes[0]);
          if (causes.length > 0) summaryParts.push(`recent: ${causes[0]}`);
          hits.push({
            kind: "tool_knowledge",
            id: row.id,
            name: row.canonical_id,
            summary: summaryParts.join(" | ") || `runs=${row.runs} reliability=${Number(rate.toFixed(4))}`,
            trustState: row.trust_state,
            scopeType: row.scope_type,
            scopeId: row.scope_id,
            score,
            reliabilityRate: Number(rate.toFixed(4)),
            canonicalId: row.canonical_id,
          });
        }
      }
    }

    if (kinds.has("failure")) {
      const rows = this.db
        .prepare(
          `SELECT f.*, bm25(failure_memory_fts) AS relevance FROM failure_memory_fts
           JOIN failure_memory AS f ON f.id = failure_memory_fts.failure_id
           WHERE failure_memory_fts MATCH ?`,
        )
        .all(match) as Array<FailureRow & { relevance: number }>;
      for (const row of rows) {
        if (!this.scopeVisible(row.scope_type, row.scope_id, targetScope)) continue;
        if (TRUST_RANK[row.trust_state] < minRank) continue;
        const score = Math.max(0.01, -row.relevance) * (1 + 0.1 * Math.log(row.occurrences + 1));
        hits.push({
          kind: "failure",
          id: row.id,
          name: `${row.canonical_id}:${row.error_code}`,
          summary: row.error_message,
          trustState: row.trust_state,
          scopeType: row.scope_type,
          scopeId: row.scope_id,
          score,
          canonicalId: row.canonical_id,
        });
      }
    }

    return hits.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id)).slice(0, limit);
  }

  invalidateStaleByCapabilityRevision(
    currentRevision: number,
    schemaHashesByCapId: Record<string, string>,
  ): number {
    let invalidated = 0;
    const now = new Date().toISOString();

    for (const table of ["snippets", "workflow_memory"] as const) {
      const rows = this.db
        .prepare(
          `SELECT id, capability_revision, schema_hashes_json FROM ${table}
           WHERE trust_state != 'deprecated' AND schema_hashes_json IS NOT NULL`,
        )
        .all() as Array<{ id: string; capability_revision: number | null; schema_hashes_json: string | null }>;

      for (const row of rows) {
        if (row.capability_revision !== null && row.capability_revision >= currentRevision) continue;
        const pinned = parseJsonOr<Record<string, string>>(row.schema_hashes_json, {});
        const changed = Object.entries(pinned).some(
          ([capId, oldHash]) => capId in schemaHashesByCapId && schemaHashesByCapId[capId] !== oldHash,
        );
        if (changed) {
          this.db
            .prepare(`UPDATE ${table} SET trust_state = 'deprecated', updated_at = ? WHERE id = ?`)
            .run(now, row.id);
          invalidated++;
        }
      }
    }

    return invalidated;
  }

  getPreflightAdvisories(
    canonicalIds: string[],
    opts?: { minRuns?: number; reliabilityThreshold?: number; scope?: MemoryScope },
  ): PreflightAdvisory[] {
    const minRuns = opts?.minRuns ?? 3;
    const reliabilityThreshold = opts?.reliabilityThreshold ?? 0.7;
    const sc = normalizeScope(opts?.scope);
    const knownSecrets = this.getKnownSecrets();
    const seen = new Set<string>();
    const advisories: PreflightAdvisory[] = [];

    for (const rawId of canonicalIds) {
      const canonicalId = rawId.trim();
      if (!canonicalId || seen.has(canonicalId)) continue;
      seen.add(canonicalId);

      const knowledge = this.getToolKnowledge(canonicalId, sc);
      const failureRows = (
        this.db
          .prepare(
            `SELECT * FROM failure_memory
             WHERE canonical_id = ? AND trust_state != 'deprecated'
             ORDER BY occurrences DESC, updated_at DESC`,
          )
          .all(canonicalId) as FailureRow[]
      ).filter((row) => this.scopeVisible(row.scope_type, row.scope_id, sc));

      const topFailure = failureRows[0];
      const totalFailureOccurrences = failureRows.reduce((sum, r) => sum + r.occurrences, 0);

      if (knowledge.runs >= minRuns && knowledge.reliabilityRate < reliabilityThreshold) {
        const rawCause = knowledge.recentCauses[0] ?? topFailure?.cause ?? undefined;
        const redactedCause = rawCause ? redactText(rawCause, knownSecrets) : undefined;
        const pct = Math.round(knowledge.reliabilityRate * 100);
        const lowRelMsg = redactText(
          `Tool '${canonicalId}' has low reliability (${pct}% over ${knowledge.runs} runs)${
            redactedCause ? `; recent cause: ${redactedCause}` : ""
          }`,
          knownSecrets,
        );
        advisories.push({
          canonicalId,
          kind: "low_reliability",
          message: lowRelMsg,
          reliabilityRate: knowledge.reliabilityRate,
          ...(redactedCause ? { recentCause: redactedCause } : {}),
        });

        if (topFailure || redactedCause) {
          const detail = topFailure
            ? redactText(
                `${topFailure.error_code}: ${topFailure.error_message}${
                  topFailure.cause ? ` (cause: ${topFailure.cause})` : ""
                }`,
                knownSecrets,
              )
            : redactedCause!;
          const patternCause = topFailure?.cause
            ? redactText(topFailure.cause, knownSecrets)
            : redactedCause;
          advisories.push({
            canonicalId,
            kind: "failure_pattern",
            message: redactText(`Known failure pattern for '${canonicalId}': ${detail}`, knownSecrets),
            reliabilityRate: knowledge.reliabilityRate,
            ...(patternCause ? { recentCause: patternCause } : {}),
          });
        }
      } else if (knowledge.runs === 0 && topFailure && totalFailureOccurrences >= minRuns) {
        const patternCause = topFailure.cause ? redactText(topFailure.cause, knownSecrets) : undefined;
        const detail = redactText(
          `${topFailure.error_code}: ${topFailure.error_message}${
            patternCause ? ` (cause: ${patternCause})` : ""
          }`,
          knownSecrets,
        );
        advisories.push({
          canonicalId,
          kind: "failure_pattern",
          message: redactText(`Known failure pattern for '${canonicalId}': ${detail}`, knownSecrets),
          ...(patternCause ? { recentCause: patternCause } : {}),
        });
      }
    }

    return advisories;
  }

  detectSchemaDrift(
    currentSchemaHashes: Record<string, string>,
    opts?: { autoDeprecate?: boolean },
  ): SchemaDriftReport {
    const autoDeprecate = opts?.autoDeprecate === true;
    const now = new Date().toISOString();
    const driftedSnippets: SchemaDriftReport["driftedSnippets"] = [];
    const driftedWorkflows: SchemaDriftReport["driftedWorkflows"] = [];

    const scanTable = (
      table: "snippets" | "workflow_memory",
      target: Array<{ id: string; name: string; changedCapabilities: string[] }>,
    ) => {
      const rows = this.db
        .prepare(
          `SELECT id, name, schema_hashes_json FROM ${table}
           WHERE trust_state != 'deprecated' AND schema_hashes_json IS NOT NULL`,
        )
        .all() as Array<{ id: string; name: string; schema_hashes_json: string | null }>;

      for (const row of rows) {
        const pinned = parseJsonOr<Record<string, string>>(row.schema_hashes_json, {});
        const changedCapabilities = Object.entries(pinned)
          .filter(
            ([capId, oldHash]) =>
              capId in currentSchemaHashes && currentSchemaHashes[capId] !== oldHash,
          )
          .map(([capId]) => capId);

        if (changedCapabilities.length > 0) {
          target.push({ id: row.id, name: row.name, changedCapabilities });
          if (autoDeprecate) {
            this.db
              .prepare(`UPDATE ${table} SET trust_state = 'deprecated', updated_at = ? WHERE id = ?`)
              .run(now, row.id);
          }
        }
      }
    };

    scanTable("snippets", driftedSnippets);
    scanTable("workflow_memory", driftedWorkflows);

    return { driftedSnippets, driftedWorkflows };
  }
}
