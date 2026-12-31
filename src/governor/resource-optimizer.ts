import type { DatabaseSync } from "node:sqlite";
import { DEFAULT_GOVERNOR_CONFIG } from "./config.ts";
import type { BudgetedJudgeRunner } from "./judge.ts";
import { applyGovernorMigrations } from "./migrations.ts";
import type {
  CapabilityOptimizationProposal,
  GovernorResourceOptimizerConfig,
  RestrictionLevel,
} from "./types.ts";

export const CORE_PROTECTED_SERVERS: ReadonlySet<string> = new Set([
  "codemode",
  "fastsh",
  "codeops",
  "capability-wiki",
]);

const HIGH_SCHEMA_TOKEN_THRESHOLD = 200;
const ERRONEOUS_PRUNE_REASON = "erroneous_prune_reinvoked";

const TASK_QUERY_STOPWORDS = new Set([
  "the",
  "and",
  "for",
  "with",
  "from",
  "that",
  "this",
  "use",
  "using",
  "into",
  "check",
  "list",
  "get",
  "set",
  "run",
  "make",
  "fix",
  "add",
  "update",
]);

export type ResourceOptimizerOptions = Partial<GovernorResourceOptimizerConfig>;

export interface RecordUsageInput {
  projectId: string;
  sessionId: string;
  serverId: string;
  capabilityId?: string;
  ok?: boolean;
  bytesOut?: number;
  restoreRestrictions?: boolean;
}

export interface ResourceCandidate {
  serverId: string;
  capabilityId?: string;
  schemaTokensEst?: number;
  available?: boolean;
}

export interface ComputeProposalsInput {
  projectId: string;
  candidates: ResourceCandidate[];
  taskQuery?: string;
  ignoreKept?: boolean;
}

export interface RestrictionResult {
  applied: boolean;
  advisoryOnly: boolean;
  level: RestrictionLevel;
  reason: string;
}

export interface PrunedServerEntry {
  serverId: string;
  restrictionLevel: RestrictionLevel;
  reason: string;
  prunedAt: string;
}

export interface PrunedCapabilityEntry {
  serverId: string;
  capabilityId: string;
  restrictionLevel: RestrictionLevel;
  reason: string;
  prunedAt: string;
}

export interface ErroneousPruneEntry {
  targetKind: "server" | "capability";
  serverId: string;
  capabilityId?: string;
  reason: string;
  prunedAt: string;
  lastUsedAt?: string;
}

export interface ReAuditReport {
  projectId: string;
  prunedServers: PrunedServerEntry[];
  prunedCapabilities: PrunedCapabilityEntry[];
  keptServers: PrunedServerEntry[];
  keptCapabilities: PrunedCapabilityEntry[];
  erroneousPrunes: ErroneousPruneEntry[];
}

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((tok) => tok.length >= 3 && !TASK_QUERY_STOPWORDS.has(tok));
}

function matchesTaskQuery(taskQuery: string | undefined, serverId: string, capabilityId?: string): boolean {
  if (!taskQuery || !taskQuery.trim()) return false;
  const queryTokens = tokenize(taskQuery);
  if (queryTokens.length === 0) return false;

  const targetTokens = new Set<string>([
    ...tokenize(serverId),
    ...(capabilityId ? tokenize(capabilityId) : []),
  ]);
  if (targetTokens.size === 0) return false;

  for (const qTok of queryTokens) {
    if (targetTokens.has(qTok)) return true;
    if (qTok.length >= 4) {
      for (const tTok of targetTokens) {
        if (tTok.length >= 4 && (tTok.includes(qTok) || qTok.includes(tTok))) {
          return true;
        }
      }
    }
  }
  return false;
}

function isAdvisoryOnlyLevel(level: RestrictionLevel): boolean {
  return level === "disabled" || level === "auth_revoked";
}

export class ResourceOptimizer {
  private readonly db: DatabaseSync;
  private readonly minSessions: number;
  private readonly minPrompts: number;
  private readonly rareUseThreshold: number;
  private readonly protectedSet: Set<string>;

  constructor(db: DatabaseSync, options?: ResourceOptimizerOptions) {
    this.db = db;
    const defaults = DEFAULT_GOVERNOR_CONFIG.resourceOptimizer;
    this.minSessions = Math.max(0, options?.minSessions ?? defaults.minSessions);
    this.minPrompts = Math.max(0, options?.minPrompts ?? defaults.minPrompts);
    this.rareUseThreshold = Math.max(0, options?.rareUseThreshold ?? defaults.rareUseThreshold);

    this.protectedSet = new Set<string>();
    for (const srv of CORE_PROTECTED_SERVERS) {
      this.protectedSet.add(srv.trim().toLowerCase());
    }
    if (options?.protectedServers) {
      for (const srv of options.protectedServers) {
        const normalized = srv.trim().toLowerCase();
        if (normalized) {
          this.protectedSet.add(normalized);
        }
      }
    }

    applyGovernorMigrations(this.db);
  }

  isProtected(serverId: string): boolean {
    return this.protectedSet.has(serverId.trim().toLowerCase());
  }

  recordSessionPrompt(projectId: string, sessionId: string): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO governor_project_activity (project_id, session_id, prompts, updated_at)
         VALUES (?, ?, 1, ?)
         ON CONFLICT(project_id, session_id) DO UPDATE SET
           prompts = prompts + 1,
           updated_at = excluded.updated_at`,
      )
      .run(projectId, sessionId, now);
  }

  recordUsage(input: RecordUsageInput): void {
    const { projectId, sessionId, serverId, capabilityId } = input;
    const isError = input.ok === false ? 1 : 0;
    const bytesOut =
      typeof input.bytesOut === "number" && Number.isFinite(input.bytesOut) && input.bytesOut > 0
        ? Math.floor(input.bytesOut)
        : 0;
    const now = new Date().toISOString();

    this.db
      .prepare(
        `INSERT INTO governor_server_usage (project_id, server_id, uses, last_used_at)
         VALUES (?, ?, 1, ?)
         ON CONFLICT(project_id, server_id) DO UPDATE SET
           uses = uses + 1,
           last_used_at = excluded.last_used_at`,
      )
      .run(projectId, serverId, now);

    if (capabilityId) {
      this.db
        .prepare(
          `INSERT INTO governor_capability_usage (
             project_id, server_id, capability_id, uses, errors, total_bytes, last_used_at
           )
           VALUES (?, ?, ?, 1, ?, ?, ?)
           ON CONFLICT(project_id, capability_id) DO UPDATE SET
             uses = uses + 1,
             errors = errors + excluded.errors,
             total_bytes = total_bytes + excluded.total_bytes,
             last_used_at = excluded.last_used_at`,
        )
        .run(projectId, serverId, capabilityId, isError, bytesOut, now);
    }

    this.db
      .prepare(
        `INSERT OR IGNORE INTO governor_project_activity (project_id, session_id, prompts, updated_at)
         VALUES (?, ?, 1, ?)`,
      )
      .run(projectId, sessionId, now);

    if (input.restoreRestrictions === false || input.ok === false) return;

    // Auto-unprune server if it was actively pruned (kept = 0), marking it as erroneously pruned.
    this.db
      .prepare(
        `UPDATE governor_pruned_servers
         SET kept = 1, reason = ?
         WHERE project_id = ? AND server_id = ? AND kept = 0`,
      )
      .run(ERRONEOUS_PRUNE_REASON, projectId, serverId);

    if (capabilityId) {
      this.db
        .prepare(
          `UPDATE governor_pruned_capabilities
           SET kept = 1, reason = ?
           WHERE project_id = ? AND capability_id = ? AND kept = 0`,
        )
        .run(ERRONEOUS_PRUNE_REASON, projectId, capabilityId);
    }
  }

  computeProposals(input: ComputeProposalsInput): CapabilityOptimizationProposal[] {
    const { projectId, candidates, taskQuery, ignoreKept = false } = input;

    const activity = this.db
      .prepare(
        `SELECT COUNT(DISTINCT session_id) AS sessions_observed,
                COALESCE(SUM(prompts), 0) AS prompts_observed
         FROM governor_project_activity
         WHERE project_id = ?`,
      )
      .get(projectId) as
      | { sessions_observed: number; prompts_observed: number }
      | undefined;

    const sessionsObserved = Number(activity?.sessions_observed ?? 0);
    const promptsObserved = Number(activity?.prompts_observed ?? 0);
    const hasEvidence =
      sessionsObserved >= this.minSessions && promptsObserved >= this.minPrompts;

    const serverPruneRows = this.db
      .prepare(
        `SELECT server_id, kept FROM governor_pruned_servers WHERE project_id = ?`,
      )
      .all(projectId) as Array<{ server_id: string; kept: number }>;
    const serverPruneState = new Map<string, number>();
    for (const row of serverPruneRows) {
      serverPruneState.set(row.server_id, Number(row.kept));
    }

    const capPruneRows = this.db
      .prepare(
        `SELECT capability_id, kept FROM governor_pruned_capabilities WHERE project_id = ?`,
      )
      .all(projectId) as Array<{ capability_id: string; kept: number }>;
    const capPruneState = new Map<string, number>();
    for (const row of capPruneRows) {
      capPruneState.set(row.capability_id, Number(row.kept));
    }

    const serverUsageStmt = this.db.prepare(
      `SELECT uses FROM governor_server_usage WHERE project_id = ? AND server_id = ?`,
    );
    const capUsageStmt = this.db.prepare(
      `SELECT uses FROM governor_capability_usage WHERE project_id = ? AND capability_id = ?`,
    );

    const proposals: CapabilityOptimizationProposal[] = [];
    const seen = new Set<string>();

    for (const candidate of candidates) {
      const serverId = candidate.serverId;
      const capabilityId = candidate.capabilityId;
      const dedupeKey = `${serverId}::${capabilityId ?? ""}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);

      if (this.isProtected(serverId)) {
        continue;
      }

      const targetKind: "server" | "capability" = capabilityId ? "capability" : "server";
      const existingKept = capabilityId
        ? capPruneState.get(capabilityId)
        : serverPruneState.get(serverId);

      // Already actively pruned (kept === 0) -> skip
      if (existingKept === 0) continue;
      // Manually restored / kept (kept === 1) -> skip unless explicitly overridden
      if (existingKept === 1 && !ignoreKept) continue;

      const schemaTokensEst =
        typeof candidate.schemaTokensEst === "number" && Number.isFinite(candidate.schemaTokensEst)
          ? Math.max(0, Math.floor(candidate.schemaTokensEst))
          : 0;

      const usageRow = capabilityId
        ? (capUsageStmt.get(projectId, capabilityId) as { uses: number } | undefined)
        : (serverUsageStmt.get(projectId, serverId) as { uses: number } | undefined);
      const uses = Number(usageRow?.uses ?? 0);

      // Unavailable / down server -> immediate discovery_exclude recommendation
      if (candidate.available === false) {
        proposals.push({
          projectId,
          serverId,
          ...(capabilityId ? { capabilityId } : {}),
          targetKind,
          recommendedLevel: "discovery_exclude",
          reason: "server_unavailable",
          sessionsObserved,
          promptsObserved,
          uses,
          estimatedSchemaTokensSaved: schemaTokensEst,
        });
        continue;
      }

      // Evidence threshold gate for usage-based pruning
      if (!hasEvidence) {
        continue;
      }

      // Task-aware safeguard: spare tools strongly matching current taskQuery
      if (matchesTaskQuery(taskQuery, serverId, capabilityId)) {
        continue;
      }

      if (uses === 0) {
        proposals.push({
          projectId,
          serverId,
          ...(capabilityId ? { capabilityId } : {}),
          targetKind,
          recommendedLevel: "discovery_exclude",
          reason: `unused_across_${sessionsObserved}_sessions_${promptsObserved}_prompts`,
          sessionsObserved,
          promptsObserved,
          uses: 0,
          estimatedSchemaTokensSaved: schemaTokensEst,
        });
      } else if (
        uses <= this.rareUseThreshold &&
        schemaTokensEst >= HIGH_SCHEMA_TOKEN_THRESHOLD
      ) {
        proposals.push({
          projectId,
          serverId,
          ...(capabilityId ? { capabilityId } : {}),
          targetKind,
          recommendedLevel: "context_exclude",
          reason: `rarely_used_high_schema_cost(uses=${uses},tokens=${schemaTokensEst})`,
          sessionsObserved,
          promptsObserved,
          uses,
          estimatedSchemaTokensSaved: schemaTokensEst,
        });
      }
    }

    return proposals;
  }

  async evaluateWithJudge(
    proposals: CapabilityOptimizationProposal[],
    taskQuery: string | undefined,
    judgeRunner: BudgetedJudgeRunner,
    sessionId = "resource-optimizer",
  ): Promise<CapabilityOptimizationProposal[]> {
    const approved: CapabilityOptimizationProposal[] = [];

    for (const proposal of proposals) {
      try {
        const verdict = await judgeRunner.evaluate({
          projectId: proposal.projectId,
          sessionId,
          kind: "resource_optimization",
          summary: `Evaluate ${proposal.recommendedLevel} for ${proposal.capabilityId ?? proposal.serverId} (${proposal.reason})`,
          context: {
            proposal,
            taskQuery,
          },
        });

        // Fail open (keep) on abstain, keep, proceed, or any non-"prune" verdict.
        if (verdict.verdict === "prune") {
          approved.push(proposal);
        }
      } catch {
        // Fail open on unexpected error: do not prune.
      }
    }

    return approved;
  }

  restrictServer(
    projectId: string,
    serverId: string,
    level: RestrictionLevel = "discovery_exclude",
    reason?: string,
  ): RestrictionResult {
    if (this.isProtected(serverId)) {
      return {
        applied: false,
        advisoryOnly: false,
        level,
        reason: "protected_core_server",
      };
    }

    if (isAdvisoryOnlyLevel(level)) {
      return {
        applied: false,
        advisoryOnly: true,
        level,
        reason: reason ?? `advisory_only:${level}`,
      };
    }

    const now = new Date().toISOString();
    const resolvedReason = reason ?? "manual";
    this.db
      .prepare(
        `INSERT INTO governor_pruned_servers (
           project_id, server_id, reason, pruned_at, restriction_level, kept
         )
         VALUES (?, ?, ?, ?, ?, 0)
         ON CONFLICT(project_id, server_id) DO UPDATE SET
           reason = excluded.reason,
           pruned_at = excluded.pruned_at,
           restriction_level = excluded.restriction_level,
           kept = 0`,
      )
      .run(projectId, serverId, resolvedReason, now, level);

    return {
      applied: true,
      advisoryOnly: false,
      level,
      reason: resolvedReason,
    };
  }

  restrictCapability(
    projectId: string,
    serverId: string,
    capabilityId: string,
    level: RestrictionLevel = "discovery_exclude",
    reason?: string,
  ): RestrictionResult {
    if (this.isProtected(serverId)) {
      return {
        applied: false,
        advisoryOnly: false,
        level,
        reason: "protected_core_server",
      };
    }

    if (isAdvisoryOnlyLevel(level)) {
      return {
        applied: false,
        advisoryOnly: true,
        level,
        reason: reason ?? `advisory_only:${level}`,
      };
    }

    const now = new Date().toISOString();
    const resolvedReason = reason ?? "manual";
    this.db
      .prepare(
        `INSERT INTO governor_pruned_capabilities (
           project_id, capability_id, server_id, restriction_level, reason, kept, pruned_at
         )
         VALUES (?, ?, ?, ?, ?, 0, ?)
         ON CONFLICT(project_id, capability_id) DO UPDATE SET
           server_id = excluded.server_id,
           restriction_level = excluded.restriction_level,
           reason = excluded.reason,
           kept = 0,
           pruned_at = excluded.pruned_at`,
      )
      .run(projectId, capabilityId, serverId, level, resolvedReason, now);

    return {
      applied: true,
      advisoryOnly: false,
      level,
      reason: resolvedReason,
    };
  }

  restoreServer(projectId: string, serverId: string): boolean {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO governor_pruned_servers (
           project_id, server_id, reason, pruned_at, restriction_level, kept
         )
         VALUES (?, ?, 'user_restored', ?, 'discovery_exclude', 1)
         ON CONFLICT(project_id, server_id) DO UPDATE SET
           kept = 1,
           reason = 'user_restored',
           pruned_at = excluded.pruned_at`,
      )
      .run(projectId, serverId, now);
    return true;
  }

  restoreCapability(projectId: string, serverId: string, capabilityId: string): boolean {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO governor_pruned_capabilities (
           project_id, capability_id, server_id, restriction_level, reason, kept, pruned_at
         )
         VALUES (?, ?, ?, 'discovery_exclude', 'user_restored', 1, ?)
         ON CONFLICT(project_id, capability_id) DO UPDATE SET
           kept = 1,
           reason = 'user_restored',
           pruned_at = excluded.pruned_at`,
      )
      .run(projectId, capabilityId, serverId, now);
    return true;
  }

  clearKept(projectId: string, target: { serverId: string; capabilityId?: string }): boolean {
    if (target.capabilityId) {
      const res = this.db
        .prepare(
          `DELETE FROM governor_pruned_capabilities
           WHERE project_id = ? AND capability_id = ? AND kept = 1`,
        )
        .run(projectId, target.capabilityId);
      return Number(res.changes) > 0;
    }

    const res = this.db
      .prepare(
        `DELETE FROM governor_pruned_servers
         WHERE project_id = ? AND server_id = ? AND kept = 1`,
      )
      .run(projectId, target.serverId);
    return Number(res.changes) > 0;
  }

  reAudit(projectId: string): ReAuditReport {
    const serverRows = this.db
      .prepare(
        `SELECT p.server_id, p.restriction_level, p.reason, p.pruned_at, p.kept, u.last_used_at
         FROM governor_pruned_servers p
         LEFT JOIN governor_server_usage u
           ON u.project_id = p.project_id AND u.server_id = p.server_id
         WHERE p.project_id = ?`,
      )
      .all(projectId) as Array<{
      server_id: string;
      restriction_level: RestrictionLevel;
      reason: string;
      pruned_at: string;
      kept: number;
      last_used_at: string | null;
    }>;

    const capRows = this.db
      .prepare(
        `SELECT p.server_id, p.capability_id, p.restriction_level, p.reason, p.pruned_at, p.kept, u.last_used_at
         FROM governor_pruned_capabilities p
         LEFT JOIN governor_capability_usage u
           ON u.project_id = p.project_id AND u.capability_id = p.capability_id
         WHERE p.project_id = ?`,
      )
      .all(projectId) as Array<{
      server_id: string;
      capability_id: string;
      restriction_level: RestrictionLevel;
      reason: string;
      pruned_at: string;
      kept: number;
      last_used_at: string | null;
    }>;

    const prunedServers: PrunedServerEntry[] = [];
    const keptServers: PrunedServerEntry[] = [];
    const prunedCapabilities: PrunedCapabilityEntry[] = [];
    const keptCapabilities: PrunedCapabilityEntry[] = [];
    const erroneousPrunes: ErroneousPruneEntry[] = [];

    for (const row of serverRows) {
      const entry: PrunedServerEntry = {
        serverId: row.server_id,
        restrictionLevel: row.restriction_level,
        reason: row.reason,
        prunedAt: row.pruned_at,
      };
      if (Number(row.kept) === 0) {
        prunedServers.push(entry);
      } else {
        keptServers.push(entry);
      }
      if (
        row.reason === ERRONEOUS_PRUNE_REASON ||
        (Number(row.kept) === 0 && row.last_used_at !== null && row.last_used_at > row.pruned_at)
      ) {
        erroneousPrunes.push({
          targetKind: "server",
          serverId: row.server_id,
          reason: row.reason,
          prunedAt: row.pruned_at,
          ...(row.last_used_at ? { lastUsedAt: row.last_used_at } : {}),
        });
      }
    }

    for (const row of capRows) {
      const entry: PrunedCapabilityEntry = {
        serverId: row.server_id,
        capabilityId: row.capability_id,
        restrictionLevel: row.restriction_level,
        reason: row.reason,
        prunedAt: row.pruned_at,
      };
      if (Number(row.kept) === 0) {
        prunedCapabilities.push(entry);
      } else {
        keptCapabilities.push(entry);
      }
      if (
        row.reason === ERRONEOUS_PRUNE_REASON ||
        (Number(row.kept) === 0 && row.last_used_at !== null && row.last_used_at > row.pruned_at)
      ) {
        erroneousPrunes.push({
          targetKind: "capability",
          serverId: row.server_id,
          capabilityId: row.capability_id,
          reason: row.reason,
          prunedAt: row.pruned_at,
          ...(row.last_used_at ? { lastUsedAt: row.last_used_at } : {}),
        });
      }
    }

    return {
      projectId,
      prunedServers,
      prunedCapabilities,
      keptServers,
      keptCapabilities,
      erroneousPrunes,
    };
  }

  getExcludedServers(
    projectId: string,
    level?: "discovery_exclude" | "context_exclude",
  ): Set<string> {
    const rows = level
      ? (this.db
          .prepare(
            `SELECT server_id FROM governor_pruned_servers
             WHERE project_id = ? AND kept = 0 AND restriction_level = ?`,
          )
          .all(projectId, level) as Array<{ server_id: string }>)
      : (this.db
          .prepare(
            `SELECT server_id FROM governor_pruned_servers
             WHERE project_id = ? AND kept = 0`,
          )
          .all(projectId) as Array<{ server_id: string }>);

    const excluded = new Set<string>();
    for (const row of rows) {
      excluded.add(row.server_id);
    }
    return excluded;
  }

  getExcludedCapabilities(
    projectId: string,
    level?: "discovery_exclude" | "context_exclude",
  ): Set<string> {
    const rows = level
      ? (this.db
          .prepare(
            `SELECT capability_id FROM governor_pruned_capabilities
             WHERE project_id = ? AND kept = 0 AND restriction_level = ?`,
          )
          .all(projectId, level) as Array<{ capability_id: string }>)
      : (this.db
          .prepare(
            `SELECT capability_id FROM governor_pruned_capabilities
             WHERE project_id = ? AND kept = 0`,
          )
          .all(projectId) as Array<{ capability_id: string }>);

    const excluded = new Set<string>();
    for (const row of rows) {
      excluded.add(row.capability_id);
    }
    return excluded;
  }
}
