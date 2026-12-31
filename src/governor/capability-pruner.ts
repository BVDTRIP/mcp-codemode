import type { DatabaseSync } from "node:sqlite";
import type { PruneProposal, ServerUsageRecord } from "./types.ts";

export const PROTECTED_CORE_SERVERS = new Set([
  "codemode",
  "fastsh",
  "codeops",
  "capability-wiki",
]);

export interface CapabilityPrunerOptions {
  minSessions?: number;
  minPrompts?: number;
  protectedServers?: string[];
}

export class CapabilityPruner {
  private readonly db: DatabaseSync;
  private readonly minSessions: number;
  private readonly minPrompts: number;
  private readonly protectedSet: Set<string>;
  private readonly activePruneFilter: string;

  constructor(db: DatabaseSync, opts?: CapabilityPrunerOptions) {
    this.db = db;
    this.minSessions = opts?.minSessions ?? 5;
    this.minPrompts = opts?.minPrompts ?? 10;
    this.protectedSet = new Set<string>();
    for (const srv of PROTECTED_CORE_SERVERS) {
      this.protectedSet.add(srv.trim().toLowerCase());
    }
    if (opts?.protectedServers) {
      for (const srv of opts.protectedServers) {
        const normalized = srv.trim().toLowerCase();
        if (normalized) {
          this.protectedSet.add(normalized);
        }
      }
    }
    this.ensureSchema();
    // The standalone v1 pruner can run without the v2 keep-override column.
    const columns = db.prepare("PRAGMA table_info(governor_pruned_servers)").all();
    this.activePruneFilter = columns.some((column) => column.name === "kept") ? " AND kept = 0" : "";
  }

  ensureSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS governor_server_usage (
        project_id TEXT NOT NULL,
        server_id TEXT NOT NULL,
        uses INTEGER NOT NULL DEFAULT 0,
        last_used_at TEXT NOT NULL,
        PRIMARY KEY(project_id, server_id)
      );

      CREATE TABLE IF NOT EXISTS governor_project_activity (
        project_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        prompts INTEGER NOT NULL DEFAULT 1,
        updated_at TEXT NOT NULL,
        PRIMARY KEY(project_id, session_id)
      );

      CREATE TABLE IF NOT EXISTS governor_pruned_servers (
        project_id TEXT NOT NULL,
        server_id TEXT NOT NULL,
        reason TEXT NOT NULL,
        pruned_at TEXT NOT NULL,
        PRIMARY KEY(project_id, server_id)
      );
    `);
  }

  isProtected(serverId: string): boolean {
    return this.protectedSet.has(serverId.trim().toLowerCase());
  }

  recordServerUse(
    projectId: string,
    sessionId: string,
    serverId: string,
    _capabilityId?: string
  ): void {
    const now = new Date().toISOString();

    this.db
      .prepare(
        `INSERT INTO governor_server_usage (project_id, server_id, uses, last_used_at)
         VALUES (?, ?, 1, ?)
         ON CONFLICT(project_id, server_id) DO UPDATE SET
           uses = uses + 1,
           last_used_at = excluded.last_used_at`
      )
      .run(projectId, serverId, now);

    this.db
      .prepare(
        `INSERT OR IGNORE INTO governor_project_activity (project_id, session_id, prompts, updated_at)
         VALUES (?, ?, 1, ?)`
      )
      .run(projectId, sessionId, now);

    this.db
      .prepare(
        `DELETE FROM governor_pruned_servers
         WHERE project_id = ? AND server_id = ?${this.activePruneFilter}`
      )
      .run(projectId, serverId);
  }

  recordSessionPrompt(projectId: string, sessionId: string): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO governor_project_activity (project_id, session_id, prompts, updated_at)
         VALUES (?, ?, 1, ?)
         ON CONFLICT(project_id, session_id) DO UPDATE SET
           prompts = prompts + 1,
           updated_at = excluded.updated_at`
      )
      .run(projectId, sessionId, now);
  }

  computeProposals(
    projectId: string,
    enabledServers: string[]
  ): PruneProposal[] {
    const activity = this.db
      .prepare(
        `SELECT COUNT(DISTINCT session_id) AS sessions_observed,
                COALESCE(SUM(prompts), 0) AS prompts_observed
         FROM governor_project_activity
         WHERE project_id = ?`
      )
      .get(projectId) as
      | { sessions_observed: number; prompts_observed: number }
      | undefined;

    const sessionsObserved = Number(activity?.sessions_observed ?? 0);
    const promptsObserved = Number(activity?.prompts_observed ?? 0);

    if (
      sessionsObserved < this.minSessions ||
      promptsObserved < this.minPrompts
    ) {
      return [];
    }

    const pruned = this.getPrunedServers(projectId);
    const usageStmt = this.db.prepare(
      `SELECT uses FROM governor_server_usage
       WHERE project_id = ? AND server_id = ?`
    );

    const proposals: PruneProposal[] = [];
    const seen = new Set<string>();

    for (const serverId of enabledServers) {
      if (seen.has(serverId)) continue;
      seen.add(serverId);

      if (this.isProtected(serverId) || pruned.has(serverId)) {
        continue;
      }

      const row = usageStmt.get(projectId, serverId) as
        | { uses: number }
        | undefined;
      const uses = Number(row?.uses ?? 0);

      if (uses === 0) {
        proposals.push({
          projectId,
          serverId,
          reason: `Zero uses across ${sessionsObserved} sessions / ${promptsObserved} prompts`,
          sessionsObserved,
          promptsObserved,
          uses: 0,
        });
      }
    }

    return proposals;
  }

  pruneServer(projectId: string, serverId: string, reason?: string): boolean {
    if (this.isProtected(serverId)) {
      return false;
    }

    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT OR REPLACE INTO governor_pruned_servers (project_id, server_id, reason, pruned_at)
         VALUES (?, ?, ?, ?)`
      )
      .run(projectId, serverId, reason ?? "manual", now);

    return true;
  }

  unpruneServer(projectId: string, serverId: string): boolean {
    const result = this.db
      .prepare(
        `DELETE FROM governor_pruned_servers
         WHERE project_id = ? AND server_id = ?`
      )
      .run(projectId, serverId);

    return Number(result.changes) > 0;
  }

  getPrunedServers(projectId: string): Set<string> {
    const rows = this.db
      .prepare(
        `SELECT server_id FROM governor_pruned_servers
         WHERE project_id = ?${this.activePruneFilter}`
      )
      .all(projectId) as Array<{ server_id: string }>;

    const result = new Set<string>();
    for (const row of rows) {
      result.add(row.server_id);
    }
    return result;
  }

  getUsage(projectId: string): ServerUsageRecord[] {
    const rows = this.db
      .prepare(
        `SELECT project_id, server_id, uses, last_used_at
         FROM governor_server_usage
         WHERE project_id = ?
         ORDER BY uses DESC`
      )
      .all(projectId) as Array<{
      project_id: string;
      server_id: string;
      uses: number;
      last_used_at: string;
    }>;

    return rows.map((row) => ({
      projectId: row.project_id,
      serverId: row.server_id,
      uses: Number(row.uses),
      lastUsedAt: row.last_used_at,
    }));
  }
}
