import type { DatabaseSync } from "node:sqlite";

export const GOVERNOR_SCHEMA_VERSION = 2;

function getExistingTables(db: DatabaseSync): Set<string> {
  const rows = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all() as Array<{ name: string }>;
  return new Set(rows.map((row) => row.name));
}

function getExistingColumns(db: DatabaseSync, table: string): Set<string> {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{
    name: string;
  }>;
  return new Set(rows.map((row) => row.name));
}

function ensureColumn(
  db: DatabaseSync,
  table: string,
  column: string,
  definition: string,
  appliedSteps: string[],
): void {
  const cols = getExistingColumns(db, table);
  if (!cols.has(column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    appliedSteps.push(`add_column:${table}.${column}`);
  }
}

export function applyGovernorMigrations(db: DatabaseSync): {
  version: number;
  appliedSteps: string[];
} {
  const appliedSteps: string[] = [];
  const existingTables = getExistingTables(db);

  // 1. Metadata table
  if (!existingTables.has("governor_schema_meta")) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS governor_schema_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
    appliedSteps.push("create_table:governor_schema_meta");
  }

  // 2. Ensure all v1 tables exist
  const v1TableDdl: Array<{ name: string; sql: string }> = [
    {
      name: "governor_turn_envelopes",
      sql: `
        CREATE TABLE IF NOT EXISTS governor_turn_envelopes (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          project_id TEXT NOT NULL,
          session_id TEXT NOT NULL,
          tool_calls INTEGER NOT NULL,
          resolved INTEGER NOT NULL,
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_governor_turn_envelopes_project
          ON governor_turn_envelopes (project_id, resolved);
      `,
    },
    {
      name: "governor_loop_events",
      sql: `
        CREATE TABLE IF NOT EXISTS governor_loop_events (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          project_id TEXT NOT NULL,
          session_id TEXT NOT NULL,
          kind TEXT NOT NULL,
          reason TEXT NOT NULL,
          tool_calls INTEGER NOT NULL,
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_governor_loop_events_project
          ON governor_loop_events (project_id);
      `,
    },
    {
      name: "governor_facts",
      sql: `
        CREATE TABLE IF NOT EXISTS governor_facts (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL,
          category TEXT NOT NULL,
          fingerprint TEXT NOT NULL,
          fact_text TEXT NOT NULL,
          hits INTEGER NOT NULL DEFAULT 1,
          confidence REAL NOT NULL DEFAULT 0.7,
          updated_at TEXT NOT NULL,
          UNIQUE(project_id, fingerprint)
        );
        CREATE INDEX IF NOT EXISTS idx_governor_facts_project_rank
          ON governor_facts (project_id, confidence DESC, hits DESC, updated_at DESC);
      `,
    },
    {
      name: "governor_server_usage",
      sql: `
        CREATE TABLE IF NOT EXISTS governor_server_usage (
          project_id TEXT NOT NULL,
          server_id TEXT NOT NULL,
          uses INTEGER NOT NULL DEFAULT 0,
          last_used_at TEXT NOT NULL,
          PRIMARY KEY(project_id, server_id)
        );
      `,
    },
    {
      name: "governor_project_activity",
      sql: `
        CREATE TABLE IF NOT EXISTS governor_project_activity (
          project_id TEXT NOT NULL,
          session_id TEXT NOT NULL,
          prompts INTEGER NOT NULL DEFAULT 1,
          updated_at TEXT NOT NULL,
          PRIMARY KEY(project_id, session_id)
        );
      `,
    },
    {
      name: "governor_pruned_servers",
      sql: `
        CREATE TABLE IF NOT EXISTS governor_pruned_servers (
          project_id TEXT NOT NULL,
          server_id TEXT NOT NULL,
          reason TEXT NOT NULL,
          pruned_at TEXT NOT NULL,
          PRIMARY KEY(project_id, server_id)
        );
      `,
    },
  ];

  for (const tbl of v1TableDdl) {
    if (!existingTables.has(tbl.name)) {
      db.exec(tbl.sql);
      appliedSteps.push(`create_table:${tbl.name}`);
    }
  }

  // 3. Safely add missing v2 columns to v1 tables
  ensureColumn(db, "governor_facts", "scope", "TEXT NOT NULL DEFAULT 'project'", appliedSteps);
  ensureColumn(db, "governor_facts", "state", "TEXT NOT NULL DEFAULT 'active'", appliedSteps);
  ensureColumn(db, "governor_facts", "detector_json", "TEXT", appliedSteps);
  ensureColumn(db, "governor_facts", "confirmations", "INTEGER NOT NULL DEFAULT 1", appliedSteps);
  ensureColumn(db, "governor_facts", "contradictions", "INTEGER NOT NULL DEFAULT 0", appliedSteps);
  ensureColumn(db, "governor_facts", "capability_revision", "INTEGER", appliedSteps);
  ensureColumn(db, "governor_facts", "version", "INTEGER NOT NULL DEFAULT 1", appliedSteps);

  ensureColumn(
    db,
    "governor_pruned_servers",
    "restriction_level",
    "TEXT NOT NULL DEFAULT 'discovery_exclude'",
    appliedSteps,
  );
  ensureColumn(
    db,
    "governor_pruned_servers",
    "kept",
    "INTEGER NOT NULL DEFAULT 0",
    appliedSteps,
  );

  // 4. Create v2 tables
  const v2TableDdl: Array<{ name: string; sql: string }> = [
    {
      name: "governor_fact_evidence",
      sql: `
        CREATE TABLE IF NOT EXISTS governor_fact_evidence (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          fact_id TEXT NOT NULL,
          session_id TEXT NOT NULL,
          kind TEXT NOT NULL,
          capability_id TEXT,
          target TEXT,
          detail TEXT,
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_governor_fact_evidence_fact
          ON governor_fact_evidence (fact_id, created_at DESC);
      `,
    },
    {
      name: "governor_capability_usage",
      sql: `
        CREATE TABLE IF NOT EXISTS governor_capability_usage (
          project_id TEXT NOT NULL,
          server_id TEXT NOT NULL,
          capability_id TEXT NOT NULL,
          uses INTEGER NOT NULL DEFAULT 0,
          errors INTEGER NOT NULL DEFAULT 0,
          total_bytes INTEGER NOT NULL DEFAULT 0,
          last_used_at TEXT NOT NULL,
          PRIMARY KEY(project_id, capability_id)
        );
        CREATE INDEX IF NOT EXISTS idx_governor_capability_usage_server
          ON governor_capability_usage (project_id, server_id);
      `,
    },
    {
      name: "governor_pruned_capabilities",
      sql: `
        CREATE TABLE IF NOT EXISTS governor_pruned_capabilities (
          project_id TEXT NOT NULL,
          capability_id TEXT NOT NULL,
          server_id TEXT NOT NULL,
          restriction_level TEXT NOT NULL DEFAULT 'discovery_exclude',
          reason TEXT NOT NULL,
          kept INTEGER NOT NULL DEFAULT 0,
          pruned_at TEXT NOT NULL,
          PRIMARY KEY(project_id, capability_id)
        );
      `,
    },
    {
      name: "governor_accounting_ledger",
      sql: `
        CREATE TABLE IF NOT EXISTS governor_accounting_ledger (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          project_id TEXT NOT NULL,
          session_id TEXT NOT NULL,
          event_kind TEXT NOT NULL,
          baseline_tokens INTEGER NOT NULL DEFAULT 0,
          final_tokens INTEGER NOT NULL DEFAULT 0,
          gross_saved_tokens INTEGER NOT NULL DEFAULT 0,
          overhead_tokens INTEGER NOT NULL DEFAULT 0,
          net_saved_tokens INTEGER NOT NULL DEFAULT 0,
          judge_cost_usd REAL NOT NULL DEFAULT 0,
          distillation_cost_usd REAL NOT NULL DEFAULT 0,
          added_latency_ms REAL NOT NULL DEFAULT 0,
          calls_avoided INTEGER NOT NULL DEFAULT 0,
          errors_avoided INTEGER NOT NULL DEFAULT 0,
          token_method TEXT NOT NULL DEFAULT 'heuristic_cl100k_approx',
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_governor_accounting_project_session
          ON governor_accounting_ledger (project_id, session_id);
      `,
    },
    {
      name: "governor_observed_events",
      sql: `
        CREATE TABLE IF NOT EXISTS governor_observed_events (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          event_id TEXT NOT NULL,
          host_id TEXT NOT NULL,
          observation_mode TEXT NOT NULL,
          project_id TEXT NOT NULL,
          session_id TEXT NOT NULL,
          agent_id TEXT,
          task_id TEXT,
          turn_id TEXT,
          execution_mode TEXT NOT NULL,
          capability_id TEXT,
          server_id TEXT,
          ok INTEGER NOT NULL,
          duration_ms REAL,
          bytes_out INTEGER,
          created_at TEXT NOT NULL,
          UNIQUE(event_id, host_id, project_id, session_id)
        );
        CREATE INDEX IF NOT EXISTS idx_governor_observed_events_session
          ON governor_observed_events (project_id, session_id, created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_governor_observed_events_dedup
          ON governor_observed_events (event_id, host_id, project_id, session_id);
      `,
    },
  ];

  for (const tbl of v2TableDdl) {
    if (!existingTables.has(tbl.name)) {
      db.exec(tbl.sql);
      appliedSteps.push(`create_table:${tbl.name}`);
    }
  }

  // 4b. Rebuild legacy governor_observed_events where event_id is the PK (global dedup bug)
  const obsCols = getExistingColumns(db, "governor_observed_events");
  if (obsCols.has("event_id") && !obsCols.has("id")) {
    const pkInfo = db
      .prepare("PRAGMA table_info(governor_observed_events)")
      .all() as Array<{ name: string; pk: number }>;
    const eventIdIsPk = pkInfo.some((col) => col.name === "event_id" && col.pk > 0);
    if (eventIdIsPk) {
      db.exec(`ALTER TABLE governor_observed_events RENAME TO governor_observed_events_legacy`);
      db.exec(`
        CREATE TABLE governor_observed_events (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          event_id TEXT NOT NULL,
          host_id TEXT NOT NULL,
          observation_mode TEXT NOT NULL,
          project_id TEXT NOT NULL,
          session_id TEXT NOT NULL,
          agent_id TEXT,
          task_id TEXT,
          turn_id TEXT,
          execution_mode TEXT NOT NULL,
          capability_id TEXT,
          server_id TEXT,
          ok INTEGER NOT NULL,
          duration_ms REAL,
          bytes_out INTEGER,
          created_at TEXT NOT NULL,
          UNIQUE(event_id, host_id, project_id, session_id)
        );
        CREATE INDEX IF NOT EXISTS idx_governor_observed_events_session
          ON governor_observed_events (project_id, session_id, created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_governor_observed_events_dedup
          ON governor_observed_events (event_id, host_id, project_id, session_id);
      `);
      db.prepare(
        `INSERT INTO governor_observed_events (
          event_id, host_id, observation_mode, project_id, session_id,
          agent_id, task_id, turn_id, execution_mode, capability_id,
          server_id, ok, duration_ms, bytes_out, created_at
        )
        SELECT event_id, host_id, observation_mode, project_id, session_id,
          agent_id, task_id, turn_id, execution_mode, capability_id,
          server_id, ok, duration_ms, bytes_out, created_at
        FROM governor_observed_events_legacy`,
      ).run();
      db.exec(`DROP TABLE governor_observed_events_legacy`);
      appliedSteps.push("rebuild_table:governor_observed_events");
    }
  }

  // 5. Record schema_version = '2'
  const currentMeta = db
    .prepare("SELECT value FROM governor_schema_meta WHERE key = 'schema_version'")
    .get() as { value: string } | undefined;

  if (currentMeta?.value !== String(GOVERNOR_SCHEMA_VERSION)) {
    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO governor_schema_meta (key, value, updated_at)
       VALUES ('schema_version', ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    ).run(String(GOVERNOR_SCHEMA_VERSION), now);
    appliedSteps.push(`set_schema_version:${GOVERNOR_SCHEMA_VERSION}`);
  }

  return {
    version: GOVERNOR_SCHEMA_VERSION,
    appliedSteps,
  };
}
