import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { CapabilityRecord } from "../types.ts";
import { hasRecognizableSecret } from "../security/redactor.ts";

export type SnippetSource = "curated" | "auto";

export interface SnippetInput {
  name: string;
  description: string;
  code: string;
  requiredServers?: string[];
  tags?: string[];
  source: SnippetSource;
}

export interface SnippetRecord extends SnippetInput {
  id: string;
  codeHash: string;
  requiredServers: string[];
  tags: string[];
  runs: number;
  successes: number;
  totalDurationMs: number;
  createdAt: string;
  updatedAt: string;
}

export type SnippetHit = Omit<SnippetRecord, "code" | "codeHash"> & { score: number };

type SnippetRow = {
  id: string;
  name: string;
  description: string;
  code: string;
  code_hash: string;
  required_servers_json: string;
  tags_json: string;
  source: SnippetSource;
  runs: number;
  successes: number;
  total_duration_ms: number;
  created_at: string;
  updated_at: string;
};

function fromRow(row: SnippetRow): SnippetRecord {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    code: row.code,
    codeHash: row.code_hash,
    requiredServers: JSON.parse(row.required_servers_json) as string[],
    tags: JSON.parse(row.tags_json) as string[],
    source: row.source,
    runs: row.runs,
    successes: row.successes,
    totalDurationMs: row.total_duration_ms,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function matchExpression(query: string): string {
  const tokens = query.replace(/([a-z])([A-Z])/g, "$1 $2").match(/[\p{L}\p{N}\p{M}]+/gu) ?? [];
  // Only literal tokens enter MATCH. Prefixes also cover common abbreviations such as sync.
  return [...new Set(tokens)].map((token) => `"${token}"${token.length >= 4 ? "*" : ""}`).join(" OR ");
}

export function shouldAutoSaveSnippet(code: string): boolean {
  if (code.split(/\r?\n/).filter((line) => line.trim()).length < 5) return false;
  const calls = code.matchAll(/\bmcp\s*\.\s*([\w$]+)\s*\.\s*([\w$]+)\s*\(/g);
  return new Set(Array.from(calls, ([, server, tool]) => `${server}.${tool}`)).size >= 2;
}

export function checkRequiredServers(
  snippet: SnippetRecord,
  enabledServers: ReadonlySet<string>,
  offlineServers?: ReadonlySet<string>,
): { ok: boolean; missingServers: string[]; offlineServers: string[] } {
  const missing = snippet.requiredServers.filter((id) => !enabledServers.has(id));
  const offline = snippet.requiredServers.filter((id) => enabledServers.has(id) && offlineServers?.has(id));
  return { ok: missing.length === 0 && offline.length === 0, missingServers: missing, offlineServers: offline };
}

export class SnippetStore {
  constructor(
    private readonly db: DatabaseSync,
    private readonly getKnownSecrets: () => string[] = () => [],
  ) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS snippets (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT NOT NULL,
        code TEXT NOT NULL,
        code_hash TEXT NOT NULL UNIQUE,
        required_servers_json TEXT NOT NULL,
        tags_json TEXT NOT NULL,
        source TEXT NOT NULL CHECK (source IN ('curated', 'auto')),
        runs INTEGER NOT NULL DEFAULT 0,
        successes INTEGER NOT NULL DEFAULT 0,
        total_duration_ms INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE VIRTUAL TABLE IF NOT EXISTS snippets_fts USING fts5(
        snippet_id UNINDEXED, name, description, tags, tokenize='porter unicode61'
      );
      CREATE VIRTUAL TABLE IF NOT EXISTS capabilities_fts USING fts5(
        canonical_id UNINDEXED, server_id, tool_name, description, category, tags, tokenize='porter unicode61'
      );
      CREATE TABLE IF NOT EXISTS capabilities_fts_revision (
        id INTEGER PRIMARY KEY CHECK(id = 1), revision INTEGER NOT NULL
      );
      INSERT OR IGNORE INTO capabilities_fts_revision VALUES (1, -1);
    `);

    const cols = new Set(
      (db.prepare("PRAGMA table_info(snippets)").all() as Array<{ name: string }>).map((c) => c.name),
    );
    const migrations: Array<[string, string]> = [
      ["trust_state", "ALTER TABLE snippets ADD COLUMN trust_state TEXT NOT NULL DEFAULT 'observed'"],
      ["scope_type", "ALTER TABLE snippets ADD COLUMN scope_type TEXT NOT NULL DEFAULT 'global'"],
      ["scope_id", "ALTER TABLE snippets ADD COLUMN scope_id TEXT NOT NULL DEFAULT 'global'"],
      ["capability_revision", "ALTER TABLE snippets ADD COLUMN capability_revision INTEGER"],
      ["schema_hashes_json", "ALTER TABLE snippets ADD COLUMN schema_hashes_json TEXT"],
      ["version", "ALTER TABLE snippets ADD COLUMN version INTEGER NOT NULL DEFAULT 1"],
    ];
    for (const [colName, ddl] of migrations) {
      if (!cols.has(colName)) {
        db.exec(ddl);
      }
    }
  }

  private atomic<T>(write: () => T): T {
    this.db.exec("SAVEPOINT snippet_store_write");
    try {
      const result = write();
      this.db.exec("RELEASE snippet_store_write");
      return result;
    } catch (err) {
      this.db.exec("ROLLBACK TO snippet_store_write; RELEASE snippet_store_write");
      throw err;
    }
  }

  save(input: SnippetInput): SnippetRecord {
    const code = input.code.trim();
    const knownSecrets = this.getKnownSecrets();
    if ([code, input.name, input.description, ...(input.tags ?? []), ...(input.requiredServers ?? [])]
      .some((value) => hasRecognizableSecret(value, knownSecrets))) {
      throw new Error("Snippet contains recognizable credentials and was not saved.");
    }
    const hash = createHash("sha256").update(code).digest("hex");
    const now = new Date().toISOString();
    return this.atomic(() => {
      const row = this.db.prepare(`
        INSERT INTO snippets (id, name, description, code, code_hash, required_servers_json, tags_json, source, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(code_hash) DO UPDATE SET
          name = excluded.name, description = excluded.description,
          required_servers_json = excluded.required_servers_json, tags_json = excluded.tags_json,
          source = excluded.source, updated_at = excluded.updated_at
        WHERE snippets.source = 'auto' AND excluded.source = 'curated'
        RETURNING *
      `).get(
        randomUUID(), input.name, input.description, code, hash,
        JSON.stringify([...new Set(input.requiredServers)]), JSON.stringify(input.tags ?? []), input.source, now, now,
      ) as SnippetRow | undefined;
      if (!row) {
        return fromRow(this.db.prepare("SELECT * FROM snippets WHERE code_hash = ?").get(hash) as SnippetRow);
      }
      const snippet = fromRow(row);
      this.db.prepare("DELETE FROM snippets_fts WHERE snippet_id = ?").run(snippet.id);
      this.db.prepare("INSERT INTO snippets_fts(snippet_id, name, description, tags) VALUES (?, ?, ?, ?)")
        .run(snippet.id, snippet.name, snippet.description, snippet.tags.join(" "));
      return snippet;
    });
  }

  get(id: string): SnippetRecord | undefined {
    const row = this.db.prepare("SELECT * FROM snippets WHERE id = ?").get(id) as SnippetRow | undefined;
    return row && fromRow(row);
  }

  search(query: string, limit = 5, inScope?: (hit: SnippetHit) => boolean): SnippetHit[] {
    const match = matchExpression(query);
    if (!match || limit <= 0) return [];
    const rows = this.db.prepare(`
      SELECT s.*, bm25(snippets_fts) AS relevance FROM snippets_fts
      JOIN snippets AS s ON s.id = snippets_fts.snippet_id
      WHERE snippets_fts MATCH ?
    `).all(match) as Array<SnippetRow & { relevance: number }>;
    return rows.map((row) => {
      const { code: _code, codeHash: _codeHash, ...hit } = fromRow(row);
      const successRate = hit.runs > 0 ? hit.successes / hit.runs : 0;
      const score = Math.max(0.01, -row.relevance) * (1 + 0.2 * Math.log(hit.runs + 1) * successRate);
      return { ...hit, score };
    }).filter((hit) => inScope?.(hit) ?? true)
      .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id)).slice(0, limit);
  }

  recordRun(id: string, ok: boolean, durationMs: number): void {
    this.db.prepare(`
      UPDATE snippets SET runs = runs + 1, successes = successes + ?,
        total_duration_ms = total_duration_ms + ?, updated_at = ? WHERE id = ?
    `).run(ok ? 1 : 0, durationMs, new Date().toISOString(), id);
  }

  list(opts: { source?: SnippetSource; limit?: number } = {}): SnippetRecord[] {
    const source = opts.source ?? null;
    const rows = this.db.prepare(`
      SELECT * FROM snippets WHERE (? IS NULL OR source = ?)
      ORDER BY updated_at DESC, rowid DESC LIMIT ?
    `).all(source, source, opts.limit ?? -1) as SnippetRow[];
    return rows.map(fromRow);
  }

  syncCapabilitiesFts(caps: readonly CapabilityRecord[], revision: number): void {
    const readIndexRevision = this.db.prepare("SELECT revision FROM capabilities_fts_revision WHERE id = 1");
    const indexIsCurrent = () => readIndexRevision.get()?.revision === revision;
    if (indexIsCurrent()) return;

    // Serialize the revision check and publication; never replace the index with a stale snapshot.
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const current = this.db.prepare("SELECT revision FROM capability_revision WHERE id = 1").get()?.revision;
      if (current === revision && !indexIsCurrent()) {
        this.db.exec("DELETE FROM capabilities_fts");
        const insert = this.db.prepare(`
          INSERT INTO capabilities_fts(canonical_id, server_id, tool_name, description, category, tags)
          VALUES (?, ?, ?, ?, ?, ?)
        `);
        for (const { original, derived, enriched } of caps) {
          insert.run(derived.canonicalId, derived.serverId, original.toolName.replace(/([a-z])([A-Z])/g, "$1 $2"),
            original.description, enriched.category, enriched.tags.join(" "));
        }
        this.db.prepare("UPDATE capabilities_fts_revision SET revision = ? WHERE id = 1").run(revision);
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  searchCapabilitiesFts(query: string, limit?: number, revision?: number): Map<string, number> {
    const match = matchExpression(query);
    if (!match || (limit !== undefined && limit <= 0)) return new Map();
    const rows = this.db.prepare(`
      SELECT canonical_id, bm25(capabilities_fts) AS relevance FROM capabilities_fts
      WHERE capabilities_fts MATCH ?
        AND (? IS NULL OR (SELECT revision FROM capabilities_fts_revision WHERE id = 1) = ?)
      ORDER BY relevance, canonical_id LIMIT ?
    `).all(match, revision ?? null, revision ?? null, limit ?? -1) as Array<{ canonical_id: string; relevance: number }>;
    return new Map(rows.map(({ canonical_id, relevance }) => [canonical_id, Math.max(0.01, -relevance)]));
  }
}
