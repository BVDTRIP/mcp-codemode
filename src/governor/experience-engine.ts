import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { hasRecognizableSecret, redactText } from "../security/redactor.ts";
import { estimateTokens } from "./context-optimizer.ts";
import { applyGovernorMigrations } from "./migrations.ts";
import type {
  DistilledFact,
  ExperienceFact,
  FactDetector,
  FactLifecycleState,
  FactScope,
  GovernorExperienceConfig,
} from "./types.ts";

export interface ExperienceObservationInput {
  projectId: string;
  sessionId: string;
  capabilityId: string;
  ok: boolean;
  errorText?: string;
  target?: string;
  scope?: FactScope;
  capabilityRevision?: number;
  verificationStatus?: "verified" | "partial" | "failed" | "unverified";
}

export interface MatchContextualFactsInput {
  projectId: string;
  sessionId: string;
  capabilityId?: string;
  capabilityRevision?: number;
  target?: string;
  query?: string;
}

interface StagedCandidate {
  projectId: string;

  category: DistilledFact["category"];
  fingerprint: string;
  factText: string;
  detector: FactDetector;
  scope: FactScope;
  capabilityRevision?: number;
}

interface ExperienceFactRow {
  id: string;
  project_id: string;
  category: DistilledFact["category"];
  fingerprint: string;
  fact_text: string;
  hits: number;
  confidence: number;
  updated_at: string;
  scope: FactScope;
  state: FactLifecycleState;
  detector_json: string | null;
  confirmations: number;
  contradictions: number;
  capability_revision: number | null;
  version: number;
}

const DEFAULT_MAX_FACTS = 8;
const DEFAULT_MAX_TOKENS = 160;
const DEFAULT_MIN_CONFIRMATIONS = 2;
const DEFAULT_DECAY_GAMMA = 0.85;
const DEFAULT_CONTRADICTION_LAMBDA = 2.0;

const MAX_STAGED_CANDIDATES = 512;
const MAX_FACT_TEXT_CHARS = 180;
const INITIAL_CANDIDATE_CONFIDENCE = 0.65;
const INITIAL_ACTIVE_CONFIDENCE = 0.8;
const CONFIRMATION_CONFIDENCE_STEP = 0.1;
const MAX_CONFIDENCE = 0.99;
const DECAY_THRESHOLD = 0.35;
const INVALIDATE_CONFIDENCE_THRESHOLD = 0.25;
const GLOBAL_PROJECT_ID = "__global__";

function extractServerId(capabilityId: string): string {
  const trimmed = capabilityId.trim();
  if (!trimmed) return "";
  const sepIdx = trimmed.search(/__|[.:]/);
  return sepIdx > 0 ? trimmed.slice(0, sepIdx) : trimmed;
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function makeFactId(projectId: string, fingerprint: string): string {
  const hash = createHash("sha256")
    .update(`${projectId}::${fingerprint}`)
    .digest("hex")
    .slice(0, 12);
  return `fact_${hash}`;
}

function makeStagedKey(input: ExperienceObservationInput): string | undefined {
  const { projectId, sessionId, capabilityId } = input;
  const target = input.target?.trim();
  if (!projectId.trim() || !sessionId.trim() || !capabilityId.trim() || capabilityId === "unknown" ||
      !target || target === capabilityId || /\[REDACTED/i.test(target) || hasRecognizableSecret(target)) {
    return undefined;
  }
  return JSON.stringify([projectId, sessionId, capabilityId, target]);
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 3) return text.slice(0, Math.max(0, maxChars));
  return `${text.slice(0, maxChars - 3)}...`;
}

function sanitizeToken(raw: string, maxLen = 64): string | undefined {
  const trimmed = raw.trim().replace(/^['"`]+|['"`]+$/g, "");
  if (!trimmed || trimmed.length > maxLen) return undefined;
  if (/[\r\n\t]/.test(trimmed)) return undefined;
  if (hasRecognizableSecret(trimmed) || redactText(trimmed) !== trimmed) return undefined;
  if (trimmed.includes("[REDACTED")) return undefined;
  return trimmed;
}

function redactForStorage(text: string): string {
  const redacted = redactText(text);
  if (hasRecognizableSecret(redacted)) {
    return "[REDACTED]";
  }
  return redacted;
}

function isSafeToPersist(candidate: StagedCandidate): boolean {
  const fields = [
    candidate.factText,
    candidate.fingerprint,
    candidate.detector.pattern,
    candidate.detector.capabilityPrefix ?? "",
  ];
  for (const field of fields) {
    if (!field) continue;
    if (hasRecognizableSecret(field)) return false;
    if (redactText(field) !== field) return false;
    if (field.includes("[REDACTED")) return false;
  }
  return candidate.factText.trim().length > 0 && candidate.fingerprint.trim().length > 0;
}

function extractCandidate(input: ExperienceObservationInput): StagedCandidate | undefined {
  const errorText = input.errorText?.trim();
  if (!errorText) return undefined;

  // Reject any error text containing recognizable secrets before extraction.
  if (hasRecognizableSecret(errorText) || redactText(errorText) !== errorText) {
    return undefined;
  }

  const serverId = extractServerId(input.capabilityId);
  const cap = sanitizeToken(input.capabilityId, 64) ?? "tool";
  const scope: FactScope = input.scope ?? "project";

  const build = (
    category: DistilledFact["category"],
    fingerprint: string,
    factText: string,
    detector: FactDetector,
  ): StagedCandidate => ({
    projectId: input.projectId,
    category,
    fingerprint: JSON.stringify([input.capabilityId, input.capabilityRevision ?? null, fingerprint]),
    factText: truncateText(factText, MAX_FACT_TEXT_CHARS),
    detector,
    scope,
    capabilityRevision: input.capabilityRevision,
  });

  // 1. shell_syntax
  if (/The token '&&' is not a valid statement separator/i.test(errorText)) {
    return build(
      "shell_syntax",
      "shell_syntax:ps51_and_and",
      "Windows PowerShell 5.1 does not support '&&'; use ';' instead",
      { kind: "regex", pattern: "&&", capabilityPrefix: serverId || undefined },
    );
  }
  if (/The token '\|\|' is not a valid statement separator/i.test(errorText)) {
    return build(
      "shell_syntax",
      "shell_syntax:ps51_or_or",
      "Windows PowerShell 5.1 does not support '||'; check $LASTEXITCODE instead",
      { kind: "regex", pattern: "\\|\\|", capabilityPrefix: serverId || undefined },
    );
  }

  // 2. missing_binary
  const missingBinPatterns: RegExp[] = [
    /'([^']+)' is not recognized as (?:the name of a cmdlet|an internal or external command)/i,
    /'([^']+)' is not recognized\b/i,
    /(?:^|\s)([A-Za-z0-9._-]+) is not recognized as (?:the name of a cmdlet|an internal or external command)/i,
    /([A-Za-z0-9._-]+):\s*command not found/i,
    /command not found:\s*([A-Za-z0-9._-]+)/i,
    /spawn\s+([A-Za-z0-9._-]+)\s+ENOENT/i,
    /exec:\s*"([^"]+)":\s*executable file not found/i,
  ];
  for (const pattern of missingBinPatterns) {
    const match = errorText.match(pattern);
    if (match?.[1]) {
      const bin = sanitizeToken(match[1], 64);
      if (!bin) return undefined;
      return build(
        "missing_binary",
        `missing_binary:${bin.toLowerCase()}`,
        `${bin} is not available in this environment`,
        {
          kind: "regex",
          pattern: `\\b${escapeRegExp(bin)}\\b`,
          capabilityPrefix: serverId || undefined,
        },
      );
    }
  }
  if (/No such file or directory/i.test(errorText) && input.target) {
    const cmdText = input.target.trim();
    if (!hasRecognizableSecret(cmdText) && redactText(cmdText) === cmdText) {
      const firstToken = cmdText.split(/\s+/)[0];
      const bin = firstToken ? sanitizeToken(firstToken, 64) : undefined;
      if (bin && /^[A-Za-z0-9._-]+$/.test(bin)) {
        return build(
          "missing_binary",
          `missing_binary:${bin.toLowerCase()}`,
          `${bin} is not available in this environment`,
          {
            kind: "regex",
            pattern: `\\b${escapeRegExp(bin)}\\b`,
            capabilityPrefix: serverId || undefined,
          },
        );
      }
    }
  }

  // 3. venv_or_path
  const pyModMatch = errorText.match(/ModuleNotFoundError:\s*No module named ['"]([^'"]+)['"]/i);
  if (pyModMatch?.[1]) {
    const mod = sanitizeToken(pyModMatch[1], 64);
    if (!mod) return undefined;
    return build(
      "venv_or_path",
      `venv_or_path:py:${mod.toLowerCase()}`,
      `Python module '${mod}' is missing in the active environment`,
      {
        kind: "regex",
        pattern: escapeRegExp(mod),
        capabilityPrefix: serverId || undefined,
      },
    );
  }
  const nodeModMatch = errorText.match(/Cannot find module ['"]([^'"]+)['"]/i);
  if (nodeModMatch?.[1]) {
    const mod = sanitizeToken(nodeModMatch[1], 80);
    if (!mod) return undefined;
    return build(
      "venv_or_path",
      `venv_or_path:node:${mod.toLowerCase()}`,
      `Node module '${mod}' is missing or unresolved`,
      {
        kind: "regex",
        pattern: escapeRegExp(mod),
        capabilityPrefix: serverId || undefined,
      },
    );
  }
  const enoentPathMatch = errorText.match(
    /ENOENT:\s*no such file or directory,\s*(?:open|stat|scandir|lstat)\s*['"]([^'"]+)['"]/i,
  );
  if (enoentPathMatch?.[1]) {
    const missingPath = sanitizeToken(enoentPathMatch[1], 96);
    if (!missingPath) return undefined;
    return build(
      "venv_or_path",
      `venv_or_path:enoent:${missingPath.toLowerCase()}`,
      `Expected path '${missingPath}' does not exist`,
      {
        kind: "target_pattern",
        pattern: escapeRegExp(missingPath),
        capabilityPrefix: serverId || undefined,
      },
    );
  }

  // 4. permission_or_hook
  if (/blocked by hook|hook blocked/i.test(errorText)) {
    return build(
      "permission_or_hook",
      `permission_or_hook:hook:${cap.toLowerCase()}`,
      `Operation on ${cap} is blocked by a configured hook`,
      {
        kind: "capability_error",
        pattern: "blocked by hook|hook blocked",
        capabilityPrefix: cap,
      },
    );
  }
  if (/ExecutionPolicy|running scripts is disabled on this system/i.test(errorText)) {
    return build(
      "permission_or_hook",
      "permission_or_hook:ps_execution_policy",
      "PowerShell ExecutionPolicy restricts script execution",
      {
        kind: "regex",
        pattern: "\\.ps1|ExecutionPolicy",
        capabilityPrefix: serverId || undefined,
      },
    );
  }
  if (/\bEACCES\b|Access is denied/i.test(errorText)) {
    return build(
      "permission_or_hook",
      `permission_or_hook:eacces:${cap.toLowerCase()}`,
      `Permission denied when invoking ${cap}`,
      {
        kind: "capability_error",
        pattern: "\\bEACCES\\b|Access is denied",
        capabilityPrefix: cap,
      },
    );
  }

  // 5. tool_schema_mismatch
  const unknownParamMatch = errorText.match(/Unknown parameter[:\s'"]+([A-Za-z0-9_.-]+)/i);
  if (unknownParamMatch?.[1]) {
    const param = sanitizeToken(unknownParamMatch[1], 64);
    if (!param) return undefined;
    return build(
      "tool_schema_mismatch",
      `tool_schema_mismatch:${cap.toLowerCase()}:unknown:${param.toLowerCase()}`,
      `${cap} rejects unknown parameter '${param}'`,
      {
        kind: "capability_error",
        pattern: escapeRegExp(param),
        capabilityPrefix: cap,
      },
    );
  }
  const requiredPropMatch = errorText.match(
    /(?:must have )?required property ['"]([A-Za-z0-9_.-]+)['"]/i,
  );
  if (requiredPropMatch?.[1]) {
    const param = sanitizeToken(requiredPropMatch[1], 64);
    if (!param) return undefined;
    return build(
      "tool_schema_mismatch",
      `tool_schema_mismatch:${cap.toLowerCase()}:required:${param.toLowerCase()}`,
      `${cap} requires parameter '${param}'`,
      {
        kind: "capability_error",
        pattern: escapeRegExp(param),
        capabilityPrefix: cap,
      },
    );
  }
  if (/additionalProperties|must NOT have additional properties/i.test(errorText)) {
    return build(
      "tool_schema_mismatch",
      `tool_schema_mismatch:${cap.toLowerCase()}:additional_properties`,
      `${cap} rejects unexpected extra properties`,
      {
        kind: "capability_error",
        pattern: "additionalProperties|must NOT have additional properties",
        capabilityPrefix: cap,
      },
    );
  }

  return undefined;
}

function parseDetector(raw: string | null): FactDetector | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as Partial<FactDetector>;
    if (
      (parsed.kind === "regex" ||
        parsed.kind === "capability_error" ||
        parsed.kind === "target_pattern") &&
      typeof parsed.pattern === "string"
    ) {
      return {
        kind: parsed.kind,
        pattern: parsed.pattern,
        ...(typeof parsed.capabilityPrefix === "string"
          ? { capabilityPrefix: parsed.capabilityPrefix }
          : {}),
      };
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function rowToExperienceFact(row: ExperienceFactRow): ExperienceFact {
  const detector = parseDetector(row.detector_json);
  return {
    id: row.id,
    projectId: row.project_id,
    category: row.category,
    fingerprint: row.fingerprint,
    factText: row.fact_text,
    hits: Number(row.hits),
    confidence: Number(row.confidence),
    updatedAt: row.updated_at,
    scope: row.scope,
    state: row.state,
    ...(detector ? { detector } : {}),
    confirmations: Number(row.confirmations),
    contradictions: Number(row.contradictions),
    ...(row.capability_revision !== null
      ? { capabilityRevision: Number(row.capability_revision) }
      : {}),
    version: Number(row.version),
  };
}

function detectorMatches(detector: FactDetector | undefined, input: MatchContextualFactsInput): boolean {
  if (!detector?.pattern || !input.capabilityId) return false;
  const prefix = detector.capabilityPrefix;
  if (prefix && input.capabilityId !== prefix && extractServerId(input.capabilityId) !== prefix) {
    return false;
  }
  const haystacks = detector.kind === "capability_error" ? [input.query] : [input.query, input.target];
  try {
    const pattern = new RegExp(detector.pattern, "i");
    return haystacks.some((text) => text !== undefined && pattern.test(text));
  } catch {
    return false;
  }
}

const SELECT_FACT_COLUMNS = `
  id, project_id, category, fingerprint, fact_text, hits, confidence, updated_at,
  scope, state, detector_json, confirmations, contradictions, capability_revision, version
`;

export class ExperienceEngine {
  private readonly db: DatabaseSync;
  private readonly maxFacts: number;
  private readonly maxTokens: number;
  private readonly minConfirmations: number;
  private readonly decayGamma: number;
  private readonly contradictionLambda: number;
  private readonly staged = new Map<string, StagedCandidate>();

  constructor(db: DatabaseSync, opts?: Partial<GovernorExperienceConfig>) {
    this.db = db;
    this.maxFacts = Math.max(1, opts?.maxFacts ?? DEFAULT_MAX_FACTS);
    this.maxTokens = Math.max(16, opts?.maxTokens ?? DEFAULT_MAX_TOKENS);
    this.minConfirmations = Math.max(
      1,
      opts?.minConfirmations ?? DEFAULT_MIN_CONFIRMATIONS,
    );
    this.decayGamma = opts?.decayGamma ?? DEFAULT_DECAY_GAMMA;
    this.contradictionLambda = opts?.contradictionLambda ?? DEFAULT_CONTRADICTION_LAMBDA;
    applyGovernorMigrations(this.db);
  }

  observe(input: ExperienceObservationInput): ExperienceFact | undefined {
    const key = makeStagedKey(input);
    if (!key) return undefined;

    if (!input.ok) {
      // A newer failure for the same operation supersedes any older explanation.
      this.staged.delete(key);
      const candidate = extractCandidate(input);
      if (!candidate || !isSafeToPersist(candidate)) return undefined;
      this.staged.set(key, candidate);
      if (this.staged.size > MAX_STAGED_CANDIDATES) {
        const oldestKey = this.staged.keys().next().value;
        if (oldestKey !== undefined) this.staged.delete(oldestKey);
      }
      return undefined;
    }

    const candidate = this.staged.get(key);
    if (!candidate || input.verificationStatus === "failed" ||
        candidate.capabilityRevision !== input.capabilityRevision) return undefined;
    this.staged.delete(key);
    return this.confirmCandidate(candidate, input);
  }

  private confirmCandidate(
    candidate: StagedCandidate,
    recovery: ExperienceObservationInput,
  ): ExperienceFact | undefined {
    const storageProjectId =
      candidate.scope === "global" ? GLOBAL_PROJECT_ID : candidate.projectId;
    const detectorJson = JSON.stringify(candidate.detector);
    const now = new Date().toISOString();
    const safeTarget = recovery.target ? redactForStorage(recovery.target) : null;

    const existing = this.db
      .prepare(
        `SELECT ${SELECT_FACT_COLUMNS}
         FROM governor_facts
         WHERE project_id = ? AND fingerprint = ?`,
      )
      .get(storageProjectId, candidate.fingerprint) as unknown as
      | ExperienceFactRow
      | undefined;

    if (!existing) {
      const id = makeFactId(storageProjectId, candidate.fingerprint);
      const initialState: FactLifecycleState =
        this.minConfirmations <= 1 ? "active" : "candidate";
      const initialConfidence =
        initialState === "active"
          ? INITIAL_ACTIVE_CONFIDENCE
          : INITIAL_CANDIDATE_CONFIDENCE;

      this.db
        .prepare(
          `INSERT INTO governor_facts (
             id, project_id, category, fingerprint, fact_text, hits, confidence, updated_at,
             scope, state, detector_json, confirmations, contradictions, capability_revision, version
           )
           VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, 1, 0, ?, 1)`,
        )
        .run(
          id,
          storageProjectId,
          candidate.category,
          candidate.fingerprint,
          candidate.factText,
          initialConfidence,
          now,
          candidate.scope,
          initialState,
          detectorJson,
          candidate.capabilityRevision ?? null,
        );

      this.db
        .prepare(
          `INSERT INTO governor_fact_evidence (
             fact_id, session_id, kind, capability_id, target, detail, created_at
           )
           VALUES (?, ?, 'confirmation', ?, ?, ?, ?)`,
        )
        .run(
          id,
          recovery.sessionId,
          recovery.capabilityId,
          safeTarget,
          `linked-v2:${candidate.category}`,
          now,
        );

      return this.getFact(id);
    }

    // Check whether this session already confirmed the fact
    const priorSessionConfirmation = this.db
      .prepare(
        `SELECT 1 FROM governor_fact_evidence
         WHERE fact_id = ? AND session_id = ? AND kind = 'confirmation' AND detail LIKE 'linked-v2:%'
         LIMIT 1`,
      )
      .get(existing.id, recovery.sessionId);

    const contentChanged =
      existing.fact_text !== candidate.factText || existing.detector_json !== detectorJson;
    const nextVersion = contentChanged ? Number(existing.version) + 1 : Number(existing.version);
    const nextRevision =
      candidate.capabilityRevision ?? existing.capability_revision ?? null;

    if (priorSessionConfirmation) {
      // Same-session repeat increments hits only (does NOT count as independent confirmation)
      this.db
        .prepare(
          `UPDATE governor_facts
           SET hits = hits + 1,
               fact_text = ?,
               detector_json = ?,
               capability_revision = ?,
               version = ?,
               updated_at = ?
           WHERE id = ?`,
        )
        .run(
          candidate.factText,
          detectorJson,
          nextRevision,
          nextVersion,
          now,
          existing.id,
        );

      return this.getFact(existing.id);
    }

    // Legacy confirmations did not require shared operation identity.
    const { count } = this.db.prepare(
      `SELECT COUNT(DISTINCT session_id) AS count FROM governor_fact_evidence
       WHERE fact_id = ? AND kind = 'confirmation' AND detail LIKE 'linked-v2:%'`,
    ).get(existing.id) as { count: number };
    const nextConfirmations = Number(count) + 1;
    const nextConfidence = Math.min(
      MAX_CONFIDENCE,
      Number((Number(existing.confidence) + CONFIRMATION_CONFIDENCE_STEP).toFixed(6)),
    );

    let nextState: FactLifecycleState = existing.state;
    if (existing.state !== "invalidated") {
      if (nextConfirmations >= this.minConfirmations) {
        nextState = "active";
      } else if (nextConfirmations > 1) {
        nextState = "verified";
      } else {
        nextState = "candidate";
      }
    }

    this.db
      .prepare(
        `UPDATE governor_facts
         SET hits = hits + 1,
             confirmations = ?,
             confidence = ?,
             state = ?,
             fact_text = ?,
             detector_json = ?,
             capability_revision = ?,
             version = ?,
             updated_at = ?
         WHERE id = ?`,
      )
      .run(
        nextConfirmations,
        nextConfidence,
        nextState,
        candidate.factText,
        detectorJson,
        nextRevision,
        nextVersion,
        now,
        existing.id,
      );

    this.db
      .prepare(
        `INSERT INTO governor_fact_evidence (
           fact_id, session_id, kind, capability_id, target, detail, created_at
         )
         VALUES (?, ?, 'confirmation', ?, ?, ?, ?)`,
      )
      .run(
        existing.id,
        recovery.sessionId,
        recovery.capabilityId,
        safeTarget,
        `linked-v2:${candidate.category}`,
        now,
      );

    return this.getFact(existing.id);
  }

  recordContradiction(
    factId: string,
    sessionId: string,
    detail: string,
    hard = false,
  ): ExperienceFact | undefined {
    const existing = this.db
      .prepare(`SELECT ${SELECT_FACT_COLUMNS} FROM governor_facts WHERE id = ?`)
      .get(factId) as unknown as ExperienceFactRow | undefined;

    if (!existing) {
      return undefined;
    }

    const now = new Date().toISOString();
    const safeDetail = redactForStorage(detail);

    this.db
      .prepare(
        `INSERT INTO governor_fact_evidence (
           fact_id, session_id, kind, capability_id, target, detail, created_at
         )
         VALUES (?, ?, 'contradiction', NULL, NULL, ?, ?)`,
      )
      .run(factId, sessionId, safeDetail, now);

    const nextContradictions = Number(existing.contradictions) + 1;
    const nextConfidence = Math.max(
      0,
      Number((Number(existing.confidence) - 0.15 * this.contradictionLambda).toFixed(6)),
    );
    const nextState: FactLifecycleState =
      hard || nextConfidence < INVALIDATE_CONFIDENCE_THRESHOLD
        ? "invalidated"
        : existing.state;

    this.db
      .prepare(
        `UPDATE governor_facts
         SET contradictions = ?,
             confidence = ?,
             state = ?,
             updated_at = ?
         WHERE id = ?`,
      )
      .run(nextContradictions, nextConfidence, nextState, now, factId);

    return this.getFact(factId);
  }

  applyDecay(
    projectId: string,
    nowMs = Date.now(),
  ): { updated: number; decayed: number } {
    const rows = this.db
      .prepare(
        `SELECT id, confidence, state
         FROM governor_facts
         WHERE project_id = ? AND state != 'invalidated'`,
      )
      .all(projectId) as unknown as Array<{
      id: string;
      confidence: number;
      state: FactLifecycleState;
    }>;

    const now = new Date(nowMs).toISOString();
    let updated = 0;
    let decayed = 0;

    const updateStmt = this.db.prepare(
      `UPDATE governor_facts
       SET confidence = ?, state = ?, updated_at = ?
       WHERE id = ?`,
    );

    for (const row of rows) {
      const nextConfidence = Number((Number(row.confidence) * this.decayGamma).toFixed(6));
      const nextState: FactLifecycleState =
        nextConfidence < DECAY_THRESHOLD ? "decayed" : row.state;
      updateStmt.run(nextConfidence, nextState, now, row.id);
      updated += 1;
      if (nextState === "decayed" && row.state !== "decayed") {
        decayed += 1;
      }
    }

    return { updated, decayed };
  }

  invalidateByRevision(projectId: string, currentCapabilityRevision: number): number {
    const now = new Date().toISOString();
    const res = this.db
      .prepare(
        `UPDATE governor_facts
         SET state = 'invalidated',
             updated_at = ?
         WHERE project_id = ?
           AND category = 'tool_schema_mismatch'
           AND capability_revision IS NOT NULL
           AND capability_revision < ?
           AND state != 'invalidated'`,
      )
      .run(now, projectId, currentCapabilityRevision);

    return Number(res.changes);
  }

  getFact(factId: string): ExperienceFact | undefined {
    const row = this.db
      .prepare(`SELECT ${SELECT_FACT_COLUMNS} FROM governor_facts WHERE id = ?`)
      .get(factId) as unknown as ExperienceFactRow | undefined;

    return row ? rowToExperienceFact(row) : undefined;
  }

  listFacts(
    projectId: string,
    opts?: { includeInactive?: boolean },
  ): ExperienceFact[] {
    const sql = opts?.includeInactive
      ? `SELECT ${SELECT_FACT_COLUMNS}
         FROM governor_facts
         WHERE project_id = ?
         ORDER BY confidence DESC, hits DESC, updated_at DESC`
      : `SELECT ${SELECT_FACT_COLUMNS}
         FROM governor_facts
         WHERE project_id = ? AND state = 'active'
         ORDER BY confidence DESC, hits DESC, updated_at DESC`;

    const rows = this.db.prepare(sql).all(projectId) as unknown as ExperienceFactRow[];
    return rows.map(rowToExperienceFact);
  }

  matchContextualFacts(input: MatchContextualFactsInput): ExperienceFact[] {
    const rows = this.db
      .prepare(
        `SELECT ${SELECT_FACT_COLUMNS}
         FROM governor_facts f
         WHERE f.state = 'active' AND f.capability_revision IS ?
           AND (
             SELECT COUNT(DISTINCT e.session_id) FROM governor_fact_evidence e
             WHERE e.fact_id = f.id AND e.capability_id = ? AND e.kind = 'confirmation' AND e.detail LIKE 'linked-v2:%'
           ) >= ?
           AND (
             f.scope = 'global'
             OR (f.scope = 'project' AND f.project_id = ?)
             OR (
               f.scope = 'session'
               AND f.project_id = ?
               AND EXISTS (
                 SELECT 1 FROM governor_fact_evidence e
                 WHERE e.fact_id = f.id AND e.session_id = ?
                    AND e.capability_id = ? AND e.kind = 'confirmation' AND e.detail LIKE 'linked-v2:%'
               )
             )
           )
         ORDER BY f.confidence DESC, f.hits DESC, f.updated_at DESC`,
      )
      .all(
        input.capabilityRevision ?? null, input.capabilityId ?? null, this.minConfirmations,
        input.projectId, input.projectId, input.sessionId, input.capabilityId ?? null,
      ) as unknown as ExperienceFactRow[];

    const selected: ExperienceFact[] = [];
    let usedTokens = 0;
    for (const row of rows) {
      if (selected.length >= this.maxFacts) break;
      const fact = rowToExperienceFact(row);
      if (!detectorMatches(fact.detector, input)) continue;
      const factTokens = estimateTokens(fact.factText).tokens;
      if (selected.length > 0 && usedTokens + factTokens > this.maxTokens) {
        continue;
      }
      selected.push(fact);
      usedTokens += factTokens;
    }

    return selected;
  }
}
