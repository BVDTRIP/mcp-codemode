import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { hasRecognizableSecret, redactText } from "../security/redactor.ts";
import type { DistilledFact } from "./types.ts";

export interface FactObservationInput {
  projectId: string;
  sessionId: string;
  capabilityId: string;
  ok: boolean;
  errorText?: string;
  commandOrTarget?: string;
}

interface PendingCandidate {
  category: DistilledFact["category"];
  fingerprint: string;
  factText: string;
}

interface FactRow {
  id: string;
  project_id: string;
  category: DistilledFact["category"];
  fingerprint: string;
  fact_text: string;
  hits: number;
  confidence: number;
  updated_at: string;
}

const DEFAULT_MAX_FACTS = 4;
const DEFAULT_MAX_TOKENS = 150;
const CHARS_PER_TOKEN = 4;
const MAX_PENDING_SESSIONS = 256;
const MAX_INJECTED_SESSIONS = 512;
const MAX_FACT_TEXT_CHARS = 180;
const INITIAL_VERIFIED_CONFIDENCE = 0.85;
const CONFIDENCE_STEP = 0.05;
const MAX_CONFIDENCE = 0.99;

function makeSessionKey(projectId: string, sessionId: string): string {
  return `${projectId}::${sessionId}`;
}

function makeFactId(projectId: string, fingerprint: string): string {
  const hash = createHash("sha256")
    .update(`${projectId}::${fingerprint}`)
    .digest("hex")
    .slice(0, 12);
  return `fact_${hash}`;
}

function sanitizeToken(raw: string, maxLen = 64): string | undefined {
  const trimmed = raw.trim().replace(/^['"`]+|['"`]+$/g, "");
  if (!trimmed || trimmed.length > maxLen) return undefined;
  if (/[\r\n\t]/.test(trimmed)) return undefined;
  if (hasRecognizableSecret(trimmed) || redactText(trimmed) !== trimmed) return undefined;
  if (trimmed.includes("[REDACTED")) return undefined;
  return trimmed;
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 3) return text.slice(0, Math.max(0, maxChars));
  return `${text.slice(0, maxChars - 3)}...`;
}

function extractCandidate(input: FactObservationInput): PendingCandidate | undefined {
  const errorText = input.errorText?.trim();
  if (!errorText) return undefined;

  // Reject any error text containing recognizable secrets before extraction.
  if (hasRecognizableSecret(errorText) || redactText(errorText) !== errorText) {
    return undefined;
  }

  // 1. shell_syntax
  if (/The token '&&' is not a valid statement separator/i.test(errorText)) {
    return {
      category: "shell_syntax",
      fingerprint: "shell_syntax:ps51_and_and",
      factText: "Windows PowerShell 5.1 does not support '&&'; use ';' instead",
    };
  }
  if (/The token '\|\|' is not a valid statement separator/i.test(errorText)) {
    return {
      category: "shell_syntax",
      fingerprint: "shell_syntax:ps51_or_or",
      factText: "Windows PowerShell 5.1 does not support '||'; check $LASTEXITCODE instead",
    };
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
      return {
        category: "missing_binary",
        fingerprint: `missing_binary:${bin.toLowerCase()}`,
        factText: `${bin} is not available in this environment`,
      };
    }
  }
  if (/No such file or directory/i.test(errorText) && input.commandOrTarget) {
    const cmdText = input.commandOrTarget.trim();
    if (!hasRecognizableSecret(cmdText) && redactText(cmdText) === cmdText) {
      const firstToken = cmdText.split(/\s+/)[0];
      const bin = firstToken ? sanitizeToken(firstToken, 64) : undefined;
      if (bin && /^[A-Za-z0-9._-]+$/.test(bin)) {
        return {
          category: "missing_binary",
          fingerprint: `missing_binary:${bin.toLowerCase()}`,
          factText: `${bin} is not available in this environment`,
        };
      }
    }
  }

  // 3. venv_or_path
  const pyModMatch = errorText.match(/ModuleNotFoundError:\s*No module named ['"]([^'"]+)['"]/i);
  if (pyModMatch?.[1]) {
    const mod = sanitizeToken(pyModMatch[1], 64);
    if (!mod) return undefined;
    return {
      category: "venv_or_path",
      fingerprint: `venv_or_path:py:${mod.toLowerCase()}`,
      factText: `Python module '${mod}' is missing in the active environment`,
    };
  }
  const nodeModMatch = errorText.match(/Cannot find module ['"]([^'"]+)['"]/i);
  if (nodeModMatch?.[1]) {
    const mod = sanitizeToken(nodeModMatch[1], 80);
    if (!mod) return undefined;
    return {
      category: "venv_or_path",
      fingerprint: `venv_or_path:node:${mod.toLowerCase()}`,
      factText: `Node module '${mod}' is missing or unresolved`,
    };
  }
  const enoentPathMatch = errorText.match(
    /ENOENT:\s*no such file or directory,\s*(?:open|stat|scandir|lstat)\s*['"]([^'"]+)['"]/i,
  );
  if (enoentPathMatch?.[1]) {
    const missingPath = sanitizeToken(enoentPathMatch[1], 96);
    if (!missingPath) return undefined;
    return {
      category: "venv_or_path",
      fingerprint: `venv_or_path:enoent:${missingPath.toLowerCase()}`,
      factText: `Expected path '${missingPath}' does not exist`,
    };
  }

  // 4. permission_or_hook
  const cap = sanitizeToken(input.capabilityId, 64) ?? "tool";
  if (/blocked by hook|hook blocked/i.test(errorText)) {
    return {
      category: "permission_or_hook",
      fingerprint: `permission_or_hook:hook:${cap.toLowerCase()}`,
      factText: `Operation on ${cap} is blocked by a configured hook`,
    };
  }
  if (/ExecutionPolicy|running scripts is disabled on this system/i.test(errorText)) {
    return {
      category: "permission_or_hook",
      fingerprint: "permission_or_hook:ps_execution_policy",
      factText: "PowerShell ExecutionPolicy restricts script execution",
    };
  }
  if (/\bEACCES\b|Access is denied/i.test(errorText)) {
    return {
      category: "permission_or_hook",
      fingerprint: `permission_or_hook:eacces:${cap.toLowerCase()}`,
      factText: `Permission denied when invoking ${cap}`,
    };
  }

  // 5. tool_schema_mismatch
  const unknownParamMatch = errorText.match(/Unknown parameter[:\s'"]+([A-Za-z0-9_.-]+)/i);
  if (unknownParamMatch?.[1]) {
    const param = sanitizeToken(unknownParamMatch[1], 64);
    if (!param) return undefined;
    return {
      category: "tool_schema_mismatch",
      fingerprint: `tool_schema_mismatch:${cap.toLowerCase()}:unknown:${param.toLowerCase()}`,
      factText: `${cap} rejects unknown parameter '${param}'`,
    };
  }
  const requiredPropMatch = errorText.match(/(?:must have )?required property ['"]([A-Za-z0-9_.-]+)['"]/i);
  if (requiredPropMatch?.[1]) {
    const param = sanitizeToken(requiredPropMatch[1], 64);
    if (!param) return undefined;
    return {
      category: "tool_schema_mismatch",
      fingerprint: `tool_schema_mismatch:${cap.toLowerCase()}:required:${param.toLowerCase()}`,
      factText: `${cap} requires parameter '${param}'`,
    };
  }
  if (/additionalProperties|must NOT have additional properties/i.test(errorText)) {
    return {
      category: "tool_schema_mismatch",
      fingerprint: `tool_schema_mismatch:${cap.toLowerCase()}:additional_properties`,
      factText: `${cap} rejects unexpected extra properties`,
    };
  }

  return undefined;
}

function isSafeToPersist(candidate: PendingCandidate): boolean {
  const fields = [candidate.factText, candidate.fingerprint];
  for (const field of fields) {
    if (!field.trim()) return false;
    if (hasRecognizableSecret(field)) return false;
    if (redactText(field) !== field) return false;
    if (field.includes("[REDACTED")) return false;
  }
  return true;
}

function rowToFact(row: FactRow): DistilledFact {
  return {
    id: row.id,
    projectId: row.project_id,
    category: row.category,
    fingerprint: row.fingerprint,
    factText: row.fact_text,
    hits: Number(row.hits),
    confidence: Number(row.confidence),
    updatedAt: row.updated_at,
  };
}

export class FactDistiller {
  private readonly db: DatabaseSync;
  private readonly maxFacts: number;
  private readonly maxTokens: number;
  private readonly pending = new Map<string, PendingCandidate>();
  private readonly injectedSessions = new Set<string>();

  constructor(db: DatabaseSync, opts?: { maxFacts?: number; maxTokens?: number }) {
    this.db = db;
    this.maxFacts = Math.max(1, opts?.maxFacts ?? DEFAULT_MAX_FACTS);
    this.maxTokens = Math.max(16, opts?.maxTokens ?? DEFAULT_MAX_TOKENS);
    this.ensureSchema();
  }

  private ensureSchema(): void {
    this.db.exec(`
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
    `);
  }

  observeInvocation(input: FactObservationInput): DistilledFact | undefined {
    const key = makeSessionKey(input.projectId, input.sessionId);

    if (!input.ok) {
      const candidate = extractCandidate(input);
      if (!candidate || !isSafeToPersist(candidate)) {
        return undefined;
      }
      candidate.factText = truncateText(candidate.factText, MAX_FACT_TEXT_CHARS);
      this.pending.delete(key);
      this.pending.set(key, candidate);
      if (this.pending.size > MAX_PENDING_SESSIONS) {
        const oldestKey = this.pending.keys().next().value;
        if (oldestKey !== undefined) {
          this.pending.delete(oldestKey);
        }
      }
      return undefined;
    }

    const candidate = this.pending.get(key);
    if (!candidate) {
      return undefined;
    }
    this.pending.delete(key);

    if (!isSafeToPersist(candidate)) {
      return undefined;
    }

    const id = makeFactId(input.projectId, candidate.fingerprint);
    const now = new Date().toISOString();

    this.db
      .prepare(
        `INSERT INTO governor_facts (
           id, project_id, category, fingerprint, fact_text, hits, confidence, updated_at
         )
         VALUES (?, ?, ?, ?, ?, 1, ?, ?)
         ON CONFLICT(project_id, fingerprint) DO UPDATE SET
           hits = hits + 1,
           confidence = MIN(?, confidence + ?),
           fact_text = excluded.fact_text,
           updated_at = excluded.updated_at`,
      )
      .run(
        id,
        input.projectId,
        candidate.category,
        candidate.fingerprint,
        candidate.factText,
        INITIAL_VERIFIED_CONFIDENCE,
        now,
        MAX_CONFIDENCE,
        CONFIDENCE_STEP,
      );

    const row = this.db
      .prepare(
        `SELECT id, project_id, category, fingerprint, fact_text, hits, confidence, updated_at
         FROM governor_facts
         WHERE project_id = ? AND fingerprint = ?`,
      )
      .get(input.projectId, candidate.fingerprint) as FactRow | undefined;

    return row ? rowToFact(row) : undefined;
  }

  getProjectFacts(projectId: string): DistilledFact[] {
    const rows = this.db
      .prepare(
        `SELECT id, project_id, category, fingerprint, fact_text, hits, confidence, updated_at
         FROM governor_facts
         WHERE project_id = ?
         ORDER BY confidence DESC, hits DESC, updated_at DESC
         LIMIT ?`,
      )
      .all(projectId, this.maxFacts) as unknown as FactRow[];

    return rows.map(rowToFact);
  }

  consumeSessionInjection(projectId: string, sessionId: string): string | undefined {
    const key = makeSessionKey(projectId, sessionId);
    if (this.injectedSessions.has(key)) {
      return undefined;
    }

    const facts = this.getProjectFacts(projectId);
    if (facts.length === 0) {
      return undefined;
    }

    const maxChars = this.maxTokens * CHARS_PER_TOKEN;
    const header = "Environment facts:";
    const lines: string[] = [header];
    let currentLen = header.length;

    for (const fact of facts) {
      const bullet = `- ${fact.factText}`;
      const nextLen = currentLen + 1 + bullet.length;
      if (nextLen <= maxChars) {
        lines.push(bullet);
        currentLen = nextLen;
      } else if (lines.length === 1) {
        const remaining = maxChars - currentLen - 3; // "\n- "
        if (remaining > 0) {
          lines.push(`- ${truncateText(fact.factText, remaining)}`);
        }
        break;
      } else {
        break;
      }
    }

    if (lines.length === 1) {
      return undefined;
    }

    this.injectedSessions.add(key);
    if (this.injectedSessions.size > MAX_INJECTED_SESSIONS) {
      const oldestKey = this.injectedSessions.values().next().value;
      if (oldestKey !== undefined) {
        this.injectedSessions.delete(oldestKey);
      }
    }

    return lines.join("\n");
  }

  pruneFacts(projectId: string, factId?: string): number {
    if (factId) {
      const res = this.db
        .prepare(`DELETE FROM governor_facts WHERE project_id = ? AND id = ?`)
        .run(projectId, factId);
      return Number(res.changes);
    }
    const res = this.db
      .prepare(`DELETE FROM governor_facts WHERE project_id = ?`)
      .run(projectId);
    return Number(res.changes);
  }
}
