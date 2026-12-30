import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  CapabilityRecord,
  EnrichedCapabilityMetadata,
  OriginalCapabilityMetadata,
  ServerRecord,
  WorkflowNodeState,
  WorkflowStepInput,
  WorkflowTemplate,
} from "../types.ts";
import type {
  McpConnectionManager,
  RawMcpTool,
} from "../connection/connection-manager.ts";
import { redactSecrets } from "../security/redactor.ts";
import {
  compactSummary,
  estimateTokensFromBytes,
  sha256Json,
  toCanonicalId,
  toCodeIdentifier,
} from "./identifiers.ts";

export interface RefreshDiff {
  serverId: string;
  added: number;
  updated: number;
  unchanged: number;
  removed: number;
}

export interface NamespaceManifestMethod {
  codeMethod: string;
  canonicalId: string;
}

export interface NamespaceManifest {
  namespace: string;
  methods: NamespaceManifestMethod[];
}

export interface EnrichmentSeed {
  category?: string;
  tags?: string[];
  riskClass?: EnrichedCapabilityMetadata["riskClass"];
  authMode?: string;
  prerequisitePorts?: number[];
  envRequired?: string[];
  enabledInPilot?: boolean;
  timeoutMs?: number;
  rateLimitPerMin?: number;
  policyAction?: EnrichedCapabilityMetadata["policyAction"];
  allowedModes?: EnrichedCapabilityMetadata["allowedModes"];
  passthroughRecommended?: boolean;
  notes?: string;
}

export const DEFAULT_WORKFLOW_CHECKPOINT_TTL_MS = 24 * 60 * 60 * 1000;

export interface WorkflowCheckpoint {
  executionId: string;
  completedSteps: Array<{ id: string; capabilityId: string; ok: boolean; data: unknown }>;
  stepOutputs: Record<string, { data: unknown; text: string }>;
  serversTouched: string[];
  rawResultsByStep: Record<string, unknown>;
  invocationsCount: number;
  rawResultBytes: number;
  updatedAt: string;
  nodeStates?: Record<string, WorkflowNodeState>;
  status?: string;
  idempotencyKey?: string;
  params?: Record<string, unknown>;
}

export interface IdempotencyRecord {
  idempotencyKey: string;
  executionId: string;
  responseJson: string;
  deliveryGuarantee: "at_most_once" | "at_least_once_idempotent";
  requestHash?: string;
  createdAt: string;
  expiresAt: string;
}

export interface HmacSecretOptions {
  hmacSecret?: string;
  keyFilePath?: string;
}

export function getDefaultHmacKeyFilePath(): string {
  if (process.platform === "win32") {
    const base = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
    return path.join(base, "mcp-codemode", "hmac.key");
  }
  const base = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
  return path.join(base, "mcp-codemode", "hmac.key");
}

/**
 * Resolves the approval HMAC secret strictly out-of-band (never stored in SQLite).
 * Precedence: explicit option -> CODEMODE_HMAC_SECRET env -> per-user 0o600 key file.
 */
export function resolveOutOfBandHmacSecret(options?: HmacSecretOptions): string {
  const explicit = options?.hmacSecret?.trim();
  if (explicit) return explicit;

  const envSecret = process.env.CODEMODE_HMAC_SECRET?.trim();
  if (envSecret) return envSecret;

  const keyPath = path.resolve(options?.keyFilePath ?? getDefaultHmacKeyFilePath());
  try {
    const existing = fs.readFileSync(keyPath, "utf-8").trim();
    if (existing) return existing;
  } catch (err: any) {
    if (err?.code !== "ENOENT") {
      throw err;
    }
  }

  fs.mkdirSync(path.dirname(keyPath), { recursive: true, mode: 0o700 });
  const generated = crypto.randomBytes(32).toString("hex");
  try {
    fs.writeFileSync(keyPath, `${generated}\n`, { encoding: "utf-8", mode: 0o600, flag: "wx" });
    return generated;
  } catch (err: any) {
    if (err?.code === "EEXIST") {
      const raced = fs.readFileSync(keyPath, "utf-8").trim();
      if (raced) return raced;
    }
    throw err;
  }
}

export class McpRegistry {
  readonly db: DatabaseSync;
  private serverNamespaces = new Map<string, string>();
  private usedServerNamespaces = new Set<string>();
  private mutationVersion = 1;
  private manifestCache: {
    version: number;
    manifests: NamespaceManifest[];
    entries: ReadonlyArray<{ serverId: string; manifest: NamespaceManifest }>;
  } | null = null;

  getMutationVersion(): number {
    return this.mutationVersion;
  }

  getCapabilityRevision(): number {
    return (this.db.prepare("SELECT revision FROM capability_revision WHERE id = 1").get() as { revision: number }).revision;
  }

  constructor(dbPath: string) {
    fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.initSchema();
    this.reloadNamespaces();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS servers (
        server_id TEXT PRIMARY KEY,
        code_namespace TEXT NOT NULL UNIQUE,
        display_name TEXT,
        description TEXT,
        transport TEXT NOT NULL,
        command TEXT,
        args_json TEXT,
        cwd TEXT,
        env_redacted_json TEXT,
        url TEXT,
        headers_redacted_json TEXT,
        plugin_root TEXT,
        timeout_ms INTEGER,
        prerequisite_ports_json TEXT,
        disabled INTEGER NOT NULL DEFAULT 0,
        origin_source TEXT NOT NULL,
        verification_class TEXT,
        auth_mode TEXT,
        version TEXT,
        protocol_version TEXT,
        state TEXT NOT NULL,
        tool_count INTEGER NOT NULL DEFAULT 0,
        resources_json TEXT,
        prompts_json TEXT,
        last_introspected_at TEXT,
        last_error TEXT
      );

      CREATE TABLE IF NOT EXISTS capabilities (
        canonical_id TEXT PRIMARY KEY,
        server_id TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        code_namespace TEXT NOT NULL,
        code_method TEXT NOT NULL,
        original_json TEXT NOT NULL,
        enriched_json TEXT NOT NULL,
        derived_json TEXT NOT NULL,
        raw_schema_sha256 TEXT NOT NULL,
        source_type TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(server_id, tool_name),
        UNIQUE(code_namespace, code_method)
      );

      CREATE INDEX IF NOT EXISTS idx_cap_server ON capabilities(server_id);
      CREATE INDEX IF NOT EXISTS idx_cap_tool_name ON capabilities(tool_name);

      CREATE TABLE IF NOT EXISTS capability_revision (
        id INTEGER PRIMARY KEY CHECK(id = 1), revision INTEGER NOT NULL
      );
      INSERT OR IGNORE INTO capability_revision VALUES (1, 0);
      CREATE TRIGGER IF NOT EXISTS capability_revision_insert AFTER INSERT ON capabilities BEGIN
        UPDATE capability_revision SET revision = revision + 1 WHERE id = 1;
      END;
      CREATE TRIGGER IF NOT EXISTS capability_revision_update AFTER UPDATE ON capabilities BEGIN
        UPDATE capability_revision SET revision = revision + 1 WHERE id = 1;
      END;
      CREATE TRIGGER IF NOT EXISTS capability_revision_delete AFTER DELETE ON capabilities BEGIN
        UPDATE capability_revision SET revision = revision + 1 WHERE id = 1;
      END;

      CREATE TABLE IF NOT EXISTS workflow_checkpoints (
        execution_id TEXT PRIMARY KEY,
        completed_steps_json TEXT NOT NULL,
        step_outputs_json TEXT NOT NULL,
        servers_touched_json TEXT NOT NULL,
        raw_results_json TEXT NOT NULL,
        invocations_count INTEGER NOT NULL DEFAULT 0,
        raw_result_bytes INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS workflow_templates (
        template_id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT NOT NULL,
        version INTEGER NOT NULL DEFAULT 1,
        parameters_schema_json TEXT,
        steps_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS idempotency_keys (
        idempotency_key TEXT PRIMARY KEY,
        execution_id TEXT NOT NULL,
        response_json TEXT NOT NULL,
        delivery_guarantee TEXT NOT NULL,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS verification_records (
        execution_id TEXT PRIMARY KEY,
        verification_status TEXT NOT NULL,
        verifier_id TEXT,
        stages_json TEXT NOT NULL,
        assertions_json TEXT NOT NULL,
        evidence_json TEXT NOT NULL,
        checked_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS perf_metrics (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        canonical_id TEXT NOT NULL,
        duration_ms REAL NOT NULL,
        ok INTEGER NOT NULL,
        bytes INTEGER NOT NULL DEFAULT 0,
        recorded_at_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_perf_metrics_cap_time ON perf_metrics(canonical_id, recorded_at_ms DESC);

      CREATE TABLE IF NOT EXISTS adaptive_states (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        target_canonical_id TEXT,
        baseline_p95_ms REAL NOT NULL,
        current_p95_ms REAL NOT NULL,
        trigger_text TEXT NOT NULL,
        expected_improvement_pct REAL NOT NULL,
        regression_threshold_pct REAL NOT NULL,
        status TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);

    this.ensureWorkflowCheckpointColumns();
    this.ensureIdempotencyKeyColumns();
    this.ensureExecutionVerificationColumn();
  }

  private ensureExecutionVerificationColumn(): void {
    const tbl = this.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'executions'")
      .get() as { name: string } | undefined;
    if (!tbl) return;
    const cols = this.db
      .prepare("PRAGMA table_info(executions)")
      .all() as Array<{ name: string }>;
    const existing = new Set(cols.map((c) => c.name));
    if (!existing.has("verification_status")) {
      this.db.exec("ALTER TABLE executions ADD COLUMN verification_status TEXT;");
    }
  }

  private ensureIdempotencyKeyColumns(): void {
    const cols = this.db
      .prepare("PRAGMA table_info(idempotency_keys)")
      .all() as Array<{ name: string }>;
    const existing = new Set(cols.map((c) => c.name));
    if (!existing.has("request_hash")) {
      this.db.exec("ALTER TABLE idempotency_keys ADD COLUMN request_hash TEXT;");
    }
  }

  private ensureWorkflowCheckpointColumns(): void {
    const cols = this.db
      .prepare("PRAGMA table_info(workflow_checkpoints)")
      .all() as Array<{ name: string }>;
    const existing = new Set(cols.map((c) => c.name));
    const additions: Array<[string, string]> = [
      ["node_states_json", "TEXT"],
      ["status", "TEXT DEFAULT 'RUNNING'"],
      ["idempotency_key", "TEXT"],
      ["params_json", "TEXT"],
    ];
    for (const [col, def] of additions) {
      if (!existing.has(col)) {
        this.db.exec(`ALTER TABLE workflow_checkpoints ADD COLUMN ${col} ${def};`);
      }
    }
  }

  saveWorkflowCheckpoint(checkpoint: WorkflowCheckpoint): void {
    this.db
      .prepare(
        `INSERT INTO workflow_checkpoints (
           execution_id, completed_steps_json, step_outputs_json,
           servers_touched_json, raw_results_json, invocations_count,
           raw_result_bytes, updated_at, node_states_json, status,
           idempotency_key, params_json
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(execution_id) DO UPDATE SET
           completed_steps_json = excluded.completed_steps_json,
           step_outputs_json = excluded.step_outputs_json,
           servers_touched_json = excluded.servers_touched_json,
           raw_results_json = excluded.raw_results_json,
           invocations_count = excluded.invocations_count,
           raw_result_bytes = excluded.raw_result_bytes,
           updated_at = excluded.updated_at,
           node_states_json = excluded.node_states_json,
           status = excluded.status,
           idempotency_key = excluded.idempotency_key,
           params_json = excluded.params_json`,
      )
      .run(
        checkpoint.executionId,
        JSON.stringify(checkpoint.completedSteps),
        JSON.stringify(checkpoint.stepOutputs),
        JSON.stringify(checkpoint.serversTouched),
        JSON.stringify(checkpoint.rawResultsByStep),
        checkpoint.invocationsCount,
        checkpoint.rawResultBytes,
        checkpoint.updatedAt,
        checkpoint.nodeStates ? JSON.stringify(checkpoint.nodeStates) : null,
        checkpoint.status ?? "RUNNING",
        checkpoint.idempotencyKey ?? null,
        checkpoint.params ? JSON.stringify(checkpoint.params) : null,
      );
    this.pruneStaleWorkflowCheckpoints();
  }

  pruneStaleWorkflowCheckpoints(maxAgeMs = DEFAULT_WORKFLOW_CHECKPOINT_TTL_MS): number {
    const cutoffIso = new Date(Date.now() - Math.max(0, maxAgeMs)).toISOString();
    const res = this.db
      .prepare("DELETE FROM workflow_checkpoints WHERE updated_at < ?")
      .run(cutoffIso);
    return Number(res.changes ?? 0);
  }

  getWorkflowCheckpoint(executionId: string): WorkflowCheckpoint | null {
    const row = this.db
      .prepare(
        `SELECT execution_id, completed_steps_json, step_outputs_json,
                servers_touched_json, raw_results_json, invocations_count,
                raw_result_bytes, updated_at, node_states_json, status,
                idempotency_key, params_json
         FROM workflow_checkpoints
         WHERE execution_id = ?`,
      )
      .get(executionId) as
      | {
          execution_id: string;
          completed_steps_json: string;
          step_outputs_json: string;
          servers_touched_json: string;
          raw_results_json: string;
          invocations_count: number;
          raw_result_bytes: number;
          updated_at: string;
          node_states_json: string | null;
          status: string | null;
          idempotency_key: string | null;
          params_json: string | null;
        }
      | undefined;
    if (!row) return null;
    return {
      executionId: row.execution_id,
      completedSteps: JSON.parse(row.completed_steps_json),
      stepOutputs: JSON.parse(row.step_outputs_json),
      serversTouched: JSON.parse(row.servers_touched_json),
      rawResultsByStep: JSON.parse(row.raw_results_json),
      invocationsCount: row.invocations_count,
      rawResultBytes: row.raw_result_bytes,
      updatedAt: row.updated_at,
      ...(row.node_states_json ? { nodeStates: JSON.parse(row.node_states_json) } : {}),
      ...(row.status ? { status: row.status } : {}),
      ...(row.idempotency_key ? { idempotencyKey: row.idempotency_key } : {}),
      ...(row.params_json ? { params: JSON.parse(row.params_json) } : {}),
    };
  }

  deleteWorkflowCheckpoint(executionId: string): void {
    this.db.prepare("DELETE FROM workflow_checkpoints WHERE execution_id = ?").run(executionId);
  }

  saveWorkflowTemplate(
    input: Omit<WorkflowTemplate, "version" | "createdAt" | "updatedAt">,
  ): WorkflowTemplate {
    const now = new Date().toISOString();
    const existing = this.db
      .prepare("SELECT version, created_at FROM workflow_templates WHERE template_id = ?")
      .get(input.templateId) as { version: number; created_at: string } | undefined;
    const version = existing ? existing.version + 1 : 1;
    const createdAt = existing ? existing.created_at : now;

    this.db
      .prepare(
        `INSERT INTO workflow_templates (
           template_id, name, description, version, parameters_schema_json,
           steps_json, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(template_id) DO UPDATE SET
           name = excluded.name,
           description = excluded.description,
           version = excluded.version,
           parameters_schema_json = excluded.parameters_schema_json,
           steps_json = excluded.steps_json,
           updated_at = excluded.updated_at`,
      )
      .run(
        input.templateId,
        input.name,
        input.description,
        version,
        input.parametersSchema ? JSON.stringify(input.parametersSchema) : null,
        JSON.stringify(input.steps),
        createdAt,
        now,
      );

    return {
      templateId: input.templateId,
      name: input.name,
      description: input.description,
      version,
      ...(input.parametersSchema ? { parametersSchema: input.parametersSchema } : {}),
      steps: input.steps,
      createdAt,
      updatedAt: now,
    };
  }

  getWorkflowTemplate(templateId: string): WorkflowTemplate | null {
    const row = this.db
      .prepare(
        `SELECT template_id, name, description, version, parameters_schema_json,
                steps_json, created_at, updated_at
         FROM workflow_templates
         WHERE template_id = ?`,
      )
      .get(templateId) as
      | {
          template_id: string;
          name: string;
          description: string;
          version: number;
          parameters_schema_json: string | null;
          steps_json: string;
          created_at: string;
          updated_at: string;
        }
      | undefined;
    if (!row) return null;
    return {
      templateId: row.template_id,
      name: row.name,
      description: row.description,
      version: row.version,
      ...(row.parameters_schema_json
        ? { parametersSchema: JSON.parse(row.parameters_schema_json) as Record<string, unknown> }
        : {}),
      steps: JSON.parse(row.steps_json) as WorkflowStepInput[],
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  getIdempotencyRecord(idempotencyKey: string): IdempotencyRecord | null {
    const nowIso = new Date().toISOString();
    const row = this.db
      .prepare(
        `SELECT idempotency_key, execution_id, response_json, delivery_guarantee,
                request_hash, created_at, expires_at
         FROM idempotency_keys
         WHERE idempotency_key = ? AND expires_at > ?`,
      )
      .get(idempotencyKey, nowIso) as
      | {
          idempotency_key: string;
          execution_id: string;
          response_json: string;
          delivery_guarantee: "at_most_once" | "at_least_once_idempotent";
          request_hash: string | null;
          created_at: string;
          expires_at: string;
        }
      | undefined;
    if (!row) return null;
    return {
      idempotencyKey: row.idempotency_key,
      executionId: row.execution_id,
      responseJson: row.response_json,
      deliveryGuarantee: row.delivery_guarantee,
      ...(row.request_hash ? { requestHash: row.request_hash } : {}),
      createdAt: row.created_at,
      expiresAt: row.expires_at,
    };
  }

  saveIdempotencyRecord(record: IdempotencyRecord): void {
    this.db
      .prepare(
        `INSERT INTO idempotency_keys (
           idempotency_key, execution_id, response_json, delivery_guarantee,
           request_hash, created_at, expires_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(idempotency_key) DO UPDATE SET
           execution_id = excluded.execution_id,
           response_json = excluded.response_json,
           delivery_guarantee = excluded.delivery_guarantee,
           request_hash = excluded.request_hash,
           created_at = excluded.created_at,
           expires_at = excluded.expires_at`,
      )
      .run(
        record.idempotencyKey,
        record.executionId,
        record.responseJson,
        record.deliveryGuarantee,
        record.requestHash ?? null,
        record.createdAt,
        record.expiresAt,
      );
    this.pruneExpiredIdempotencyKeys();
  }

  pruneExpiredIdempotencyKeys(): number {
    const nowIso = new Date().toISOString();
    const res = this.db
      .prepare("DELETE FROM idempotency_keys WHERE expires_at <= ?")
      .run(nowIso);
    return Number(res.changes ?? 0);
  }

  private reloadNamespaces(): void {
    const rows = this.db
      .prepare("SELECT server_id, code_namespace FROM servers ORDER BY server_id")
      .all() as Array<{ server_id: string; code_namespace: string }>;
    for (const r of rows) {
      this.serverNamespaces.set(r.server_id, r.code_namespace);
      this.usedServerNamespaces.add(r.code_namespace);
    }
  }

  getOrAssignNamespace(serverId: string): string {
    const existing = this.serverNamespaces.get(serverId);
    if (existing) return existing;
    const dbRow = this.db
      .prepare("SELECT code_namespace FROM servers WHERE server_id = ?")
      .get(serverId) as { code_namespace: string } | undefined;
    if (dbRow) {
      this.serverNamespaces.set(serverId, dbRow.code_namespace);
      this.usedServerNamespaces.add(dbRow.code_namespace);
      return dbRow.code_namespace;
    }
    // Reload latest namespaces from SQLite WAL in case a concurrent session inserted one
    this.reloadNamespaces();
    const ns = toCodeIdentifier(serverId, this.usedServerNamespaces, "s_");
    this.serverNamespaces.set(serverId, ns);
    return ns;
  }

  deleteServer(serverId: string): number {
    const exists = this.db
      .prepare("SELECT 1 FROM servers WHERE server_id = ? UNION SELECT 1 FROM capabilities WHERE server_id = ? LIMIT 1")
      .get(serverId, serverId);
    if (!exists) {
      return 0;
    }

    const existingNs = this.serverNamespaces.get(serverId);
    this.db.exec("BEGIN IMMEDIATE;");
    try {
      const capDel = this.db.prepare("DELETE FROM capabilities WHERE server_id = ?").run(serverId);
      const srvDel = this.db.prepare("DELETE FROM servers WHERE server_id = ?").run(serverId);
      if (Number(capDel.changes ?? 0) > 0) {
        this.recomputeCollisionGroups();
      }
      this.db.exec("COMMIT;");
      if (existingNs) {
        this.serverNamespaces.delete(serverId);
        this.usedServerNamespaces.delete(existingNs);
      }
      if (Number(capDel.changes ?? 0) > 0 || Number(srvDel.changes ?? 0) > 0) {
        this.mutationVersion++;
      }
      return Number(capDel.changes ?? 0);
    } catch (err) {
      this.db.exec("ROLLBACK;");
      throw err;
    }
  }

  upsertServer(server: ServerRecord): string {
    const ns = this.getOrAssignNamespace(server.serverId);
    const stmt = this.db.prepare(`
      INSERT INTO servers (
        server_id, code_namespace, display_name, description, transport,
        command, args_json, cwd, env_redacted_json, url, headers_redacted_json,
        plugin_root, timeout_ms, prerequisite_ports_json, disabled, origin_source,
        verification_class, auth_mode, version, protocol_version, state, tool_count,
        resources_json, prompts_json, last_introspected_at, last_error
      ) VALUES (
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?
      )
      ON CONFLICT(server_id) DO UPDATE SET
        display_name = COALESCE(excluded.display_name, servers.display_name),
        description = COALESCE(excluded.description, servers.description),
        transport = excluded.transport,
        command = excluded.command,
        args_json = excluded.args_json,
        cwd = excluded.cwd,
        env_redacted_json = excluded.env_redacted_json,
        url = excluded.url,
        headers_redacted_json = excluded.headers_redacted_json,
        plugin_root = excluded.plugin_root,
        timeout_ms = COALESCE(excluded.timeout_ms, servers.timeout_ms),
        prerequisite_ports_json = COALESCE(excluded.prerequisite_ports_json, servers.prerequisite_ports_json),
        disabled = excluded.disabled,
        origin_source = excluded.origin_source,
        verification_class = COALESCE(excluded.verification_class, servers.verification_class),
        auth_mode = COALESCE(excluded.auth_mode, servers.auth_mode),
        version = COALESCE(excluded.version, servers.version),
        protocol_version = COALESCE(excluded.protocol_version, servers.protocol_version),
        state = excluded.state,
        tool_count = CASE WHEN excluded.tool_count > 0 THEN excluded.tool_count ELSE servers.tool_count END,
        resources_json = COALESCE(excluded.resources_json, servers.resources_json),
        prompts_json = COALESCE(excluded.prompts_json, servers.prompts_json),
        last_introspected_at = COALESCE(excluded.last_introspected_at, servers.last_introspected_at),
        last_error = excluded.last_error
    `);

    stmt.run(
      server.serverId,
      ns,
      server.displayName ?? null,
      server.description ?? null,
      server.transport,
      server.command ?? null,
      server.args ? JSON.stringify(server.args) : null,
      server.cwd ?? null,
      server.env ? JSON.stringify(redactSecrets(server.env)) : null,
      server.url ?? null,
      server.headers ? JSON.stringify(redactSecrets(server.headers)) : null,
      server.pluginRoot ?? null,
      server.timeoutMs ?? null,
      server.prerequisitePorts ? JSON.stringify(server.prerequisitePorts) : null,
      server.disabled ? 1 : 0,
      server.originSource,
      server.verificationClass ?? null,
      server.authMode ?? null,
      server.version ?? null,
      server.protocolVersion ?? null,
      server.state,
      server.toolCount ?? 0,
      server.resourcesJson ?? null,
      server.promptsJson ?? null,
      server.lastIntrospectedAt ?? null,
      server.lastError ?? null,
    );

    this.mutationVersion++;
    return ns;
  }


  upsertCapabilities(
    serverId: string,
    tools: RawMcpTool[],
    sourceType: "LIVE_MCP" | "CACHE_SNAPSHOT",
    meta?: {
      serverName?: string;
      serverVersion?: string;
      resources?: Array<Record<string, unknown>>;
      prompts?: Array<Record<string, unknown>>;
      enrichment?: EnrichmentSeed;
      sourceClient?: string;
      sourceFile?: string;
      pluginId?: string;
      sourceServerId?: string;
    },
  ): RefreshDiff {
    const ns = this.getOrAssignNamespace(serverId);
    const existingRows = this.db
      .prepare("SELECT canonical_id, tool_name, code_method, raw_schema_sha256, enriched_json, original_json FROM capabilities WHERE server_id = ?")
      .all(serverId) as Array<{
      canonical_id: string;
      tool_name: string;
      code_method: string;
      raw_schema_sha256: string;
      enriched_json: string;
      original_json: string;
    }>;
    const existingByTool = new Map(existingRows.map((r) => [r.tool_name, r]));

    const incomingNames = new Set(tools.map((t) => t.name));
    const usedMethods = new Set<string>();
    const preassignedMethods = new Map<string, string>();
    // Preserve stable code_method identifiers for retained tools across arbitrary tool-list reordering
    for (const prev of existingRows) {
      if (incomingNames.has(prev.tool_name)) {
        preassignedMethods.set(prev.tool_name, prev.code_method);
        usedMethods.add(prev.code_method);
      }
    }
    const now = new Date().toISOString();
    let added = 0;
    let updated = 0;
    let unchanged = 0;
    let removed = 0;

    const seenTools = new Set<string>();
    const upsertStmt = this.db.prepare(`
      INSERT INTO capabilities (
        canonical_id, server_id, tool_name, code_namespace, code_method,
        original_json, enriched_json, derived_json, raw_schema_sha256,
        source_type, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(canonical_id) DO UPDATE SET
        code_namespace = excluded.code_namespace,
        code_method = excluded.code_method,
        original_json = excluded.original_json,
        enriched_json = excluded.enriched_json,
        derived_json = excluded.derived_json,
        raw_schema_sha256 = excluded.raw_schema_sha256,
        source_type = excluded.source_type,
        updated_at = excluded.updated_at
    `);

    const seed = meta?.enrichment ?? {};
    this.db.exec("BEGIN IMMEDIATE;");
    try {
      // Delete removed tools FIRST so freed code_method slots never collide with newly added tools
      const delStmt = this.db.prepare("DELETE FROM capabilities WHERE canonical_id = ?");
      for (const prev of existingRows) {
        if (!incomingNames.has(prev.tool_name)) {
          delStmt.run(prev.canonical_id);
          removed++;
        }
      }

      for (const tool of tools) {
        seenTools.add(tool.name);
        const canonicalId = toCanonicalId(serverId, tool.name);
        const codeMethod =
          preassignedMethods.get(tool.name) ?? toCodeIdentifier(tool.name, usedMethods, "fn_");
        const inputSchema = tool.inputSchema ?? { type: "object", properties: {} };
        const rawPayload = {
          name: tool.name,
          description: tool.description ?? "",
          inputSchema,
          outputSchema: tool.outputSchema ?? null,
        };
        const rawSha = sha256Json(rawPayload);
        const schemaBytes = Buffer.byteLength(JSON.stringify(rawPayload), "utf-8");

        const prev = existingByTool.get(tool.name);
        let prevEnriched: Partial<EnrichedCapabilityMetadata> = {};
        let prevOriginal: Partial<OriginalCapabilityMetadata> = {};
        if (prev) {
          try {
            prevEnriched = JSON.parse(prev.enriched_json);
          } catch {
            prevEnriched = {};
          }
          try {
            prevOriginal = JSON.parse(prev.original_json);
          } catch {
            prevOriginal = {};
          }
        }

        const original: OriginalCapabilityMetadata = {
          serverName: meta?.serverName ?? prevOriginal.serverName ?? serverId,
          serverVersion: meta?.serverVersion ?? prevOriginal.serverVersion,
          toolName: tool.name,
          description: tool.description ?? "",
          inputSchema,
          outputSchema: tool.outputSchema ?? null,
          annotations: tool.annotations ?? null,
          sourceType,
          rawSchemaSha256: rawSha,
          ...(meta?.sourceClient ?? prevOriginal.sourceClient
            ? { sourceClient: meta?.sourceClient ?? prevOriginal.sourceClient }
            : {}),
          ...(meta?.sourceFile ?? prevOriginal.sourceFile
            ? { sourceFile: meta?.sourceFile ?? prevOriginal.sourceFile }
            : {}),
          ...(meta?.pluginId ?? prevOriginal.pluginId
            ? { pluginId: meta?.pluginId ?? prevOriginal.pluginId }
            : {}),
          ...(meta?.sourceServerId ?? prevOriginal.sourceServerId
            ? { sourceServerId: meta?.sourceServerId ?? prevOriginal.sourceServerId }
            : {}),
        };

        const enriched: EnrichedCapabilityMetadata = {
          category: seed.category ?? prevEnriched.category ?? "general",
          tags: seed.tags ?? prevEnriched.tags ?? [],
          riskClass: seed.riskClass ?? prevEnriched.riskClass ?? "read_only",
          authMode: seed.authMode ?? prevEnriched.authMode ?? "none",
          prerequisitePorts: seed.prerequisitePorts ?? prevEnriched.prerequisitePorts ?? [],
          envRequired: seed.envRequired ?? prevEnriched.envRequired ?? [],
          enabledInPilot: seed.enabledInPilot ?? prevEnriched.enabledInPilot ?? false,
          timeoutMs: seed.timeoutMs ?? prevEnriched.timeoutMs ?? 30_000,
          rateLimitPerMin: seed.rateLimitPerMin ?? prevEnriched.rateLimitPerMin ?? 90,
          ...(seed.policyAction ?? prevEnriched.policyAction
            ? { policyAction: seed.policyAction ?? prevEnriched.policyAction }
            : {}),
          ...(seed.allowedModes ?? prevEnriched.allowedModes
            ? { allowedModes: seed.allowedModes ?? prevEnriched.allowedModes }
            : {}),
          ...(seed.notes || prevEnriched.notes ? { notes: seed.notes ?? prevEnriched.notes } : {}),
        };

        const propsObj = (inputSchema.properties ?? {}) as Record<string, unknown>;
        const paramNames = Object.keys(propsObj);
        const requiredParams = Array.isArray(inputSchema.required)
          ? (inputSchema.required as string[])
          : [];

        const derived = {
          canonicalId,
          serverId,
          codeNamespace: ns,
          codeMethod,
          summaryCompact: compactSummary(tool.description, tool.name),
          paramNames,
          requiredParams,
          schemaBytes,
          estimatedTokens: estimateTokensFromBytes(schemaBytes),
          collisionGroup: null as string | null,
          updatedAt: now,
        };

        if (!prev) {
          added++;
        } else if (prev.raw_schema_sha256 !== rawSha) {
          updated++;
        } else {
          unchanged++;
        }

        upsertStmt.run(
          canonicalId,
          serverId,
          tool.name,
          ns,
          codeMethod,
          JSON.stringify(original),
          JSON.stringify(enriched),
          JSON.stringify(derived),
          rawSha,
          sourceType,
          now,
        );
      }

      this.db
        .prepare(
          `UPDATE servers SET
             tool_count = ?,
             version = COALESCE(?, version),
             resources_json = COALESCE(?, resources_json),
             prompts_json = COALESCE(?, prompts_json),
             state = CASE WHEN ? = 'LIVE_MCP' THEN 'CONNECTED' ELSE state END,
             last_introspected_at = ?
           WHERE server_id = ?`,
        )
        .run(
          tools.length,
          meta?.serverVersion ?? null,
          meta?.resources ? JSON.stringify(meta.resources) : null,
          meta?.prompts ? JSON.stringify(meta.prompts) : null,
          sourceType,
          now,
          serverId,
        );

      this.recomputeCollisionGroups();
      this.db.exec("COMMIT;");
      this.mutationVersion++;
      return { serverId, added, updated, unchanged, removed };
    } catch (err) {
      this.db.exec("ROLLBACK;");
      throw err;
    }
  }

  private recomputeCollisionGroups(): void {
    const collidingNames = this.db
      .prepare("SELECT tool_name FROM capabilities GROUP BY tool_name HAVING COUNT(*) > 1")
      .all() as Array<{ tool_name: string }>;
    const collidingSet = new Set(collidingNames.map((r) => r.tool_name));

    const allRows = this.db
      .prepare("SELECT canonical_id, tool_name, derived_json FROM capabilities")
      .all() as Array<{ canonical_id: string; tool_name: string; derived_json: string }>;

    const upd = this.db.prepare("UPDATE capabilities SET derived_json = ? WHERE canonical_id = ?");
    for (const row of allRows) {
      const derived = JSON.parse(row.derived_json);
      const nextGroup = collidingSet.has(row.tool_name) ? `tool_name:${row.tool_name}` : null;
      if (derived.collisionGroup !== nextGroup) {
        derived.collisionGroup = nextGroup;
        upd.run(JSON.stringify(derived), row.canonical_id);
      }
    }
  }

  async refreshFromLive(
    serverId: string,
    connMgr: McpConnectionManager,
    enrichment?: EnrichmentSeed,
  ): Promise<RefreshDiff> {
    const info = await connMgr.introspect(serverId);
    const config = connMgr.getConfig(serverId);
    const effectiveEnrichment = {
      ...(config?.defaultCategory ? { category: config.defaultCategory } : {}),
      ...(config?.defaultRiskClass ? { riskClass: config.defaultRiskClass } : {}),
      ...(config?.defaultPolicyAction ? { policyAction: config.defaultPolicyAction } : {}),
      ...(config?.toolTimeoutMs !== undefined ? { timeoutMs: config.toolTimeoutMs } : {}),
      ...enrichment,
    };
    return this.upsertCapabilities(serverId, info.tools, "LIVE_MCP", {
      serverName: config?.displayName ?? info.serverName,
      serverVersion: info.serverVersion,
      resources: info.resources,
      prompts: info.prompts,
      sourceClient: config?.sourceClient,
      sourceFile: config?.sourceFile,
      pluginId: config?.pluginId,
      sourceServerId: config?.sourceServerId,
      enrichment: effectiveEnrichment,
    });
  }

  getCapability(idOrCodeCall: string): CapabilityRecord | null {
    let row = this.db
      .prepare("SELECT original_json, enriched_json, derived_json FROM capabilities WHERE canonical_id = ?")
      .get(idOrCodeCall) as
      | { original_json: string; enriched_json: string; derived_json: string }
      | undefined;

    if (!row) {
      const cleaned = idOrCodeCall.replace(/^mcp\./, "");
      const dot = cleaned.indexOf(".");
      if (dot > 0) {
        const ns = cleaned.slice(0, dot);
        const method = cleaned.slice(dot + 1);
        row = this.db
          .prepare(
            "SELECT original_json, enriched_json, derived_json FROM capabilities WHERE code_namespace = ? AND code_method = ?",
          )
          .get(ns, method) as
          | { original_json: string; enriched_json: string; derived_json: string }
          | undefined;
      }
    }

    if (!row) return null;
    return {
      original: JSON.parse(row.original_json),
      enriched: JSON.parse(row.enriched_json),
      derived: JSON.parse(row.derived_json),
    };
  }

  listCapabilities(filter?: {
    serverId?: string;
    includeCold?: boolean;
    enabledServers?: Set<string>;
  }): CapabilityRecord[] {
    let sql = "SELECT server_id, original_json, enriched_json, derived_json FROM capabilities";
    const params: string[] = [];
    if (filter?.serverId) {
      sql += " WHERE server_id = ?";
      params.push(filter.serverId);
    }
    sql += " ORDER BY server_id, tool_name";

    const rows = this.db.prepare(sql).all(...params) as Array<{
      server_id: string;
      original_json: string;
      enriched_json: string;
      derived_json: string;
    }>;

    const out: CapabilityRecord[] = [];
    for (const r of rows) {
      const rec: CapabilityRecord = {
        original: JSON.parse(r.original_json),
        enriched: JSON.parse(r.enriched_json),
        derived: JSON.parse(r.derived_json),
      };
      if (filter?.includeCold === false && filter.enabledServers) {
        if (!filter.enabledServers.has(r.server_id)) continue;
      }
      out.push(rec);
    }
    return out;
  }

  getNamespaceManifests(filter?: { enabledServers?: ReadonlySet<string> }): NamespaceManifest[] {
    if (!this.manifestCache || this.manifestCache.version !== this.mutationVersion) {
      const rows = this.db
        .prepare(
          `SELECT server_id, code_namespace, code_method, canonical_id
           FROM capabilities
           ORDER BY server_id, tool_name`,
        )
        .all() as Array<{
        server_id: string;
        code_namespace: string;
        code_method: string;
        canonical_id: string;
      }>;

      const byNs = new Map<string, { serverId: string; methods: NamespaceManifestMethod[] }>();
      for (const r of rows) {
        let bucket = byNs.get(r.code_namespace);
        if (!bucket) {
          bucket = { serverId: r.server_id, methods: [] };
          byNs.set(r.code_namespace, bucket);
        }
        bucket.methods.push(
          Object.freeze({
            codeMethod: r.code_method,
            canonicalId: r.canonical_id,
          }),
        );
      }

      const manifests: NamespaceManifest[] = [];
      const entries: Array<{ serverId: string; manifest: NamespaceManifest }> = [];
      for (const [namespace, bucket] of byNs.entries()) {
        const manifest: NamespaceManifest = Object.freeze({
          namespace,
          methods: Object.freeze(bucket.methods) as NamespaceManifestMethod[],
        });
        manifests.push(manifest);
        entries.push({ serverId: bucket.serverId, manifest });
      }

      this.manifestCache = {
        version: this.mutationVersion,
        manifests: Object.freeze(manifests) as NamespaceManifest[],
        entries: Object.freeze(entries),
      };
    }

    if (filter?.enabledServers) {
      const enabled = filter.enabledServers;
      const filtered: NamespaceManifest[] = [];
      for (const entry of this.manifestCache.entries) {
        if (enabled.has(entry.serverId)) {
          filtered.push(entry.manifest);
        }
      }
      return Object.freeze(filtered) as NamespaceManifest[];
    }

    return this.manifestCache.manifests;
  }

  getSiblingCollisions(toolName: string, excludeCanonicalId: string): string[] {
    const rows = this.db
      .prepare("SELECT canonical_id FROM capabilities WHERE tool_name = ? AND canonical_id != ? ORDER BY canonical_id")
      .all(toolName, excludeCanonicalId) as Array<{ canonical_id: string }>;
    return rows.map((r) => r.canonical_id);
  }

  listServers(): ServerRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM servers ORDER BY server_id")
      .all() as Array<Record<string, any>>;
    return rows.map((r) => ({
      serverId: r.server_id,
      displayName: r.display_name ?? undefined,
      description: r.description ?? undefined,
      transport: r.transport,
      command: r.command ?? undefined,
      args: r.args_json ? JSON.parse(r.args_json) : undefined,
      cwd: r.cwd ?? undefined,
      url: r.url ?? undefined,
      pluginRoot: r.plugin_root ?? undefined,
      timeoutMs: r.timeout_ms ?? undefined,
      prerequisitePorts: r.prerequisite_ports_json ? JSON.parse(r.prerequisite_ports_json) : undefined,
      disabled: Boolean(r.disabled),
      originSource: r.origin_source,
      verificationClass: r.verification_class ?? undefined,
      authMode: r.auth_mode ?? undefined,
      version: r.version ?? undefined,
      protocolVersion: r.protocol_version ?? undefined,
      state: r.state,
      toolCount: r.tool_count,
      resourcesJson: r.resources_json ?? undefined,
      promptsJson: r.prompts_json ?? undefined,
      lastIntrospectedAt: r.last_introspected_at ?? undefined,
      lastError: r.last_error ?? undefined,
    }));
  }

  close(): void {
    this.manifestCache = null;
    this.db.close();
  }
}
