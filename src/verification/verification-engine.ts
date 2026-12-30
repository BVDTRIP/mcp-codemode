import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { redactSecrets, redactText } from "../security/redactor.ts";
import type {
  AssertionResult,
  AssertionSpec,
  OperationStageTrace,
  VerificationPolicy,
  VerificationReport,
  VerificationStatus,
} from "../types.ts";

export function isP9Enabled(): boolean {
  const val = process.env.CODEMODE_ENABLE_P9;
  if (val === undefined) return true;
  const norm = val.trim().toLowerCase();
  return norm !== "false" && norm !== "0";
}

export interface VerifierHints {
  verifierId?: string;
  filePath?: string;
  expectedContent?: string;
  expectedSha256?: string;
  gitCwd?: string;
  expectedClean?: boolean;
  dbQuery?: string;
  dbExpectedCountGte?: number;
  apiUrl?: string;
  apiExpectedStatus?: number;
}

export interface VerificationContext {
  executionId: string;
  capabilityId?: string;
  serverId?: string;
  arguments?: Record<string, unknown>;
  toolResponse: {
    ok: boolean;
    data?: unknown;
    text?: string;
    isError?: boolean;
  };
  policy?: VerificationPolicy;
  assertions?: AssertionSpec[];
  stateChange?: {
    mutated?: boolean;
    target?: string;
    details?: unknown;
  };
  timeoutMs?: number;
  verifierHints?: VerifierHints;
}

export interface VerifierOutput {
  status: VerificationStatus;
  assertions?: AssertionResult[];
  evidence?: Record<string, unknown>;
  summary?: string;
}

export interface Verifier {
  id: string;
  canVerify(ctx: VerificationContext): boolean;
  verify(ctx: VerificationContext): Promise<VerifierOutput>;
}

const DEFAULT_TIMEOUT_MS = 5_000;
const MAX_FILE_READ_BYTES = 2 * 1024 * 1024;
const MAX_DB_VERIFY_ROWS = 1_000;
const MUTATING_SQL_PATTERN = /\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|REPLACE|TRUNCATE|ATTACH|DETACH|VACUUM|REINDEX|load_extension|randomblob|zeroblob|PRAGMA\s+\w+\s*=)\b/i;
const FORBIDDEN_PATH_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function isPrivateOrLoopbackHost(rawHostname: string): boolean {
  const host = rawHostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!host) return true;
  if (host === "localhost" || host === "0.0.0.0" || host === "::1" || host === "::") {
    return true;
  }
  if (host.endsWith(".localhost")) return true;
  const ipv4Match = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4Match) {
    const a = Number(ipv4Match[1]);
    const b = Number(ipv4Match[2]);
    if (a === 127 || a === 10 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
  }
  if (host.startsWith("fe80:") || host.startsWith("fc") || host.startsWith("fd")) {
    return true;
  }
  return false;
}

function isPathInsideRoots(resolvedPath: string, allowedRoots: string[]): boolean {
  const normalizedTarget = path.resolve(resolvedPath);
  for (const rawRoot of allowedRoots) {
    let resolvedRoot: string;
    try {
      resolvedRoot = fs.realpathSync(rawRoot);
    } catch {
      resolvedRoot = path.resolve(rawRoot);
    }
    const rel = path.relative(resolvedRoot, normalizedTarget);
    if (rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))) {
      return true;
    }
  }
  return false;
}

function sha256Buffer(buf: Buffer): string {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function isValidUtf8(buf: Buffer): boolean {
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(buf);
    return true;
  } catch {
    return false;
  }
}

function extractGoldfishTargetPaths(args?: Record<string, unknown>): string[] {
  if (!args || typeof args !== "object") return [];
  const seen = new Set<string>();
  const paths: string[] = [];
  const pushPath = (raw: unknown) => {
    if (typeof raw !== "string") return;
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    paths.push(trimmed);
  };

  if (Array.isArray(args.edits)) {
    for (const edit of args.edits) {
      if (edit && typeof edit === "object") {
        pushPath((edit as Record<string, unknown>).path);
      }
    }
  }
  pushPath(args.path);
  return paths;
}

function resolveContainedGoldfishPath(
  rawPath: string,
  baseCwd?: string,
  allowedRoots?: string[],
): { ok: true; resolvedPath: string } | { ok: false; reason: string } {
  if (rawPath.includes("\0")) {
    return { ok: false, reason: "path contains null byte" };
  }
  if (baseCwd) {
    const normalizedBase = path.resolve(baseCwd);
    let realBase = normalizedBase;
    try {
      realBase = fs.realpathSync(normalizedBase);
    } catch {
      // Base directory may not exist; keep normalized path
    }
    const candidate = path.resolve(normalizedBase, rawPath);
    const rel = path.relative(normalizedBase, candidate);
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
      return { ok: false, reason: "path escape outside cwd" };
    }
    try {
      const realCandidate = fs.realpathSync(candidate);
      const realRel = path.relative(realBase, realCandidate);
      if (realRel.startsWith("..") || path.isAbsolute(realRel)) {
        return { ok: false, reason: "symlink path escape outside cwd" };
      }
      if (allowedRoots && allowedRoots.length > 0 && !isPathInsideRoots(realCandidate, allowedRoots)) {
        return { ok: false, reason: "path outside allowedRoots" };
      }
      return { ok: true, resolvedPath: realCandidate };
    } catch {
      if (allowedRoots && allowedRoots.length > 0 && !isPathInsideRoots(candidate, allowedRoots)) {
        return { ok: false, reason: "path outside allowedRoots" };
      }
      return { ok: true, resolvedPath: candidate };
    }
  }

  if (rawPath.split(/[\\/]+/).includes("..")) {
    return { ok: false, reason: "path escape '..' rejected without cwd" };
  }
  const candidate = path.resolve(rawPath);
  try {
    const realCandidate = fs.realpathSync(candidate);
    if (allowedRoots && allowedRoots.length > 0 && !isPathInsideRoots(realCandidate, allowedRoots)) {
      const reason = isPathInsideRoots(candidate, allowedRoots)
        ? "symlink path escape outside allowedRoots"
        : "path outside allowedRoots";
      return { ok: false, reason };
    }
    return { ok: true, resolvedPath: realCandidate };
  } catch {
    if (allowedRoots && allowedRoots.length > 0 && !isPathInsideRoots(candidate, allowedRoots)) {
      return { ok: false, reason: "path outside allowedRoots" };
    }
    return { ok: true, resolvedPath: candidate };
  }
}

export function createGoldfishPostWriteVerifier(options?: { allowedRoots?: string[] }): Verifier {
  return {
    id: "goldfish-post-write-verifier",
    canVerify(ctx) {
      return (
        (ctx.policy === "goldfish" || ctx.verifierHints?.verifierId === "goldfish-post-write-verifier") &&
        ctx.toolResponse.ok === true &&
        ctx.toolResponse.isError !== true
      );
    },
    async verify(ctx) {
      if (ctx.toolResponse.ok !== true || ctx.toolResponse.isError === true) {
        return {
          status: "failed",
          assertions: [
            {
              path: "toolResponse.ok",
              op: "equals",
              expected: true,
              actual: ctx.toolResponse.ok,
              passed: false,
              message: "Underlying tool call failed; Goldfish post-write checks skipped",
            },
          ],
          evidence: {
            skipped: true,
            reason: "underlying tool call failed",
            gitChecked: false,
          },
          summary: "Goldfish post-write verification skipped because underlying tool call failed",
        };
      }

      const rawCwd =
        typeof ctx.arguments?.cwd === "string" && ctx.arguments.cwd.trim().length > 0
          ? ctx.arguments.cwd.trim()
          : undefined;
      const baseCwd = rawCwd ? path.resolve(rawCwd) : undefined;
      const targetPaths = extractGoldfishTargetPaths(ctx.arguments);

      const fileEvidence: Array<Record<string, unknown>> = [];
      const assertions: AssertionResult[] = [];
      let hasPathEscape = false;

      for (const rawPath of targetPaths) {
        const contained = resolveContainedGoldfishPath(rawPath, baseCwd, options?.allowedRoots);
        if (!contained.ok) {
          hasPathEscape = true;
          fileEvidence.push({
            path: rawPath,
            exists: false,
            passed: false,
            reason: contained.reason,
          });
          assertions.push({
            path: rawPath,
            op: "exists",
            expected: true,
            actual: false,
            passed: false,
            message: `Rejected path escape for '${rawPath}': ${contained.reason}`,
          });
          continue;
        }

        let stat: fs.Stats;
        try {
          stat = fs.statSync(contained.resolvedPath);
        } catch {
          fileEvidence.push({
            path: rawPath,
            exists: false,
            passed: false,
            reason: "file does not exist",
          });
          assertions.push({
            path: rawPath,
            op: "exists",
            expected: true,
            actual: false,
            passed: false,
            message: `Target file does not exist on disk: ${rawPath}`,
          });
          continue;
        }

        if (!stat.isFile()) {
          fileEvidence.push({
            path: rawPath,
            exists: true,
            isFile: false,
            passed: false,
            reason: "not a regular file",
          });
          assertions.push({
            path: rawPath,
            op: "exists",
            expected: true,
            actual: false,
            passed: false,
            message: `Target path is not a regular file: ${rawPath}`,
          });
          continue;
        }

        if (stat.size === 0) {
          fileEvidence.push({
            path: rawPath,
            exists: true,
            nonEmpty: false,
            bytes: 0,
            sha256: sha256Buffer(Buffer.alloc(0)),
            utf8Valid: true,
            passed: false,
            reason: "file is empty",
          });
          assertions.push({
            path: rawPath,
            op: "notEmpty",
            expected: true,
            actual: 0,
            passed: false,
            message: `Target file is empty (0 bytes): ${rawPath}`,
          });
          continue;
        }

        if (stat.size > MAX_FILE_READ_BYTES) {
          fileEvidence.push({
            path: rawPath,
            exists: true,
            nonEmpty: true,
            bytes: stat.size,
            utf8Valid: null,
            truncated: true,
            passed: true,
          });
          assertions.push({
            path: rawPath,
            op: "exists",
            expected: true,
            actual: true,
            passed: true,
          });
          continue;
        }

        const buf = fs.readFileSync(contained.resolvedPath);
        const sha256 = sha256Buffer(buf);
        const utf8Valid = isValidUtf8(buf);
        if (!utf8Valid) {
          fileEvidence.push({
            path: rawPath,
            exists: true,
            nonEmpty: true,
            bytes: buf.length,
            sha256,
            utf8Valid: false,
            passed: false,
            reason: "invalid UTF-8",
          });
          assertions.push({
            path: rawPath,
            op: "notEmpty",
            expected: "valid UTF-8",
            actual: "invalid UTF-8",
            passed: false,
            message: `Target file is not valid UTF-8: ${rawPath}`,
          });
          continue;
        }

        fileEvidence.push({
          path: rawPath,
          exists: true,
          nonEmpty: true,
          bytes: buf.length,
          sha256,
          utf8Valid: true,
          passed: true,
        });
        assertions.push({
          path: rawPath,
          op: "exists",
          expected: true,
          actual: true,
          passed: true,
        });
      }

      let gitChecked = false;
      let gitStatus: string | undefined;
      let gitStatusLines: string[] | undefined;
      let gitClean: boolean | undefined;
      let gitError: string | undefined;

      if (!hasPathEscape && baseCwd && fs.existsSync(path.join(baseCwd, ".git"))) {
        gitChecked = true;
        const gitTimeout = Math.min(ctx.timeoutMs ?? DEFAULT_TIMEOUT_MS, 5_000);
        try {
          const rawGit = execFileSync("git", ["-c", "core.fsmonitor=false", "status", "--short"], {
            cwd: baseCwd,
            timeout: gitTimeout,
            encoding: "utf-8",
            env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
            stdio: ["ignore", "pipe", "pipe"],
          }).trimEnd();
          gitStatus = redactText(rawGit);
          gitStatusLines = gitStatus ? gitStatus.split(/\r?\n/) : [];
          gitClean = gitStatusLines.length === 0;
        } catch (err) {
          gitError = redactText(err instanceof Error ? err.message : String(err));
        }
      }

      const passedFiles = fileEvidence.filter((f) => f.passed === true).length;
      let status: VerificationStatus;
      let summary: string;

      if (hasPathEscape) {
        status = "failed";
        summary = "Goldfish post-write verification rejected path escape";
      } else if (targetPaths.length === 0) {
        if (gitChecked) {
          status = gitError ? "failed" : "verified";
          summary = gitError
            ? `Goldfish git status probe failed: ${gitError}`
            : "Goldfish read-only git status probe succeeded";
        } else {
          status = "unverified";
          summary = "Goldfish verification found no mutated paths to check";
        }
      } else if (passedFiles === targetPaths.length) {
        status = gitError ? "partial" : "verified";
        summary = gitError
          ? `Goldfish verified ${passedFiles}/${targetPaths.length} files, but git status probe failed`
          : `Goldfish verified ${passedFiles}/${targetPaths.length} mutated file(s)`;
      } else if (passedFiles === 0) {
        status = "failed";
        summary = `Goldfish post-write verification failed for all ${targetPaths.length} target file(s)`;
      } else {
        status = "partial";
        summary = `Goldfish verified ${passedFiles}/${targetPaths.length} mutated file(s)`;
      }

      return {
        status,
        assertions,
        evidence: {
          cwd: baseCwd ?? null,
          files: fileEvidence,
          gitChecked,
          ...(gitStatus !== undefined ? { gitStatus } : {}),
          ...(gitStatusLines !== undefined ? { gitStatusLines } : {}),
          ...(gitClean !== undefined ? { gitClean } : {}),
          ...(gitError !== undefined ? { gitError } : {}),
        },
        summary,
      };
    },
  };
}

function getValueByPath(root: unknown, dotPath: string): { found: boolean; value: unknown } {
  const normalized = dotPath.trim();
  if (!normalized || normalized === "$") {
    return { found: root !== undefined, value: root };
  }
  const parts = normalized.replace(/^\$\.?/, "").split(".").filter(Boolean);
  let current: unknown = root;
  for (const part of parts) {
    if (current === null || current === undefined) {
      return { found: false, value: undefined };
    }
    const arrayMatch = part.match(/^([^\[\]]+)?\[(\d+)\]$/);
    if (arrayMatch) {
      const [, key, idxStr] = arrayMatch;
      if (key) {
        if (FORBIDDEN_PATH_KEYS.has(key)) {
          return { found: false, value: undefined };
        }
        if (typeof current !== "object" || !Object.hasOwn(current, key)) {
          return { found: false, value: undefined };
        }
        current = (current as Record<string, unknown>)[key];
      }
      const idx = Number(idxStr);
      if (!Array.isArray(current) || idx < 0 || idx >= current.length) {
        return { found: false, value: undefined };
      }
      current = current[idx];
      continue;
    }
    if (FORBIDDEN_PATH_KEYS.has(part)) {
      return { found: false, value: undefined };
    }
    if (typeof current !== "object" || !Object.hasOwn(current, part)) {
      return { found: false, value: undefined };
    }
    current = (current as Record<string, unknown>)[part];
  }
  return { found: true, value: current };
}

function evaluateAssertion(data: unknown, spec: AssertionSpec): AssertionResult {
  const { found, value } = getValueByPath(data, spec.path);
  let passed = false;
  let message: string | undefined;

  switch (spec.op) {
    case "exists": {
      passed = found && value !== undefined && value !== null;
      if (!passed) message = `Expected path '${spec.path}' to exist`;
      break;
    }
    case "notEmpty": {
      if (typeof value === "string") passed = value.trim().length > 0;
      else if (Array.isArray(value)) passed = value.length > 0;
      else if (value && typeof value === "object") passed = Object.keys(value as Record<string, unknown>).length > 0;
      else passed = found && value !== null && value !== undefined;
      if (!passed) message = `Expected path '${spec.path}' to be non-empty`;
      break;
    }
    case "equals": {
      passed = Object.is(value, spec.expected) || JSON.stringify(value) === JSON.stringify(spec.expected);
      if (!passed) message = `Expected '${spec.path}' to equal ${JSON.stringify(spec.expected)}, got ${JSON.stringify(value)}`;
      break;
    }
    case "contains": {
      if (typeof value === "string" && typeof spec.expected === "string") {
        passed = value.includes(spec.expected);
      } else if (Array.isArray(value)) {
        passed = value.some((item) => JSON.stringify(item) === JSON.stringify(spec.expected));
      } else {
        passed = false;
      }
      if (!passed) message = `Expected '${spec.path}' to contain ${JSON.stringify(spec.expected)}`;
      break;
    }
    case "countGte": {
      const target = typeof spec.expected === "number" ? spec.expected : 1;
      const count = Array.isArray(value)
        ? value.length
        : typeof value === "string"
          ? value.length
          : value && typeof value === "object"
            ? Object.keys(value as Record<string, unknown>).length
            : typeof value === "number"
              ? value
              : -1;
      passed = count >= target;
      if (!passed) message = `Expected count at '${spec.path}' (${count}) >= ${target}`;
      break;
    }
  }

  return {
    path: spec.path,
    op: spec.op,
    ...(spec.expected !== undefined ? { expected: spec.expected } : {}),
    actual: value,
    passed,
    ...(message ? { message } : {}),
  };
}

function summarizeLineDiff(expected: string, actual: string): string {
  const expLines = expected.split(/\r?\n/);
  const actLines = actual.split(/\r?\n/);
  const maxLines = Math.max(expLines.length, actLines.length);
  const diffs: string[] = [];
  for (let i = 0; i < maxLines && diffs.length < 10; i++) {
    if (expLines[i] !== actLines[i]) {
      diffs.push(`L${i + 1}: expected=${JSON.stringify(expLines[i] ?? null)} actual=${JSON.stringify(actLines[i] ?? null)}`);
    }
  }
  return diffs.join("; ") || "content differs";
}

function createAssertionVerifier(): Verifier {
  return {
    id: "assertion-verifier",
    canVerify(ctx) {
      return Array.isArray(ctx.assertions) && ctx.assertions.length > 0;
    },
    async verify(ctx) {
      const specs = ctx.assertions ?? [];
      if (specs.length === 0) {
        return { status: "unverified", assertions: [], evidence: {}, summary: "No assertions provided" };
      }
      const results = specs.map((spec) => evaluateAssertion(ctx.toolResponse.data, spec));
      const passedCount = results.filter((r) => r.passed).length;
      const status: VerificationStatus =
        passedCount === results.length
          ? "verified"
          : passedCount === 0
            ? "failed"
            : "partial";
      return {
        status,
        assertions: results,
        evidence: {
          passed: passedCount,
          failed: results.length - passedCount,
          total: results.length,
        },
        summary: `Assertions: ${passedCount}/${results.length} passed`,
      };
    },
  };
}

function createFileVerifier(options?: { allowedRoots?: string[] }): Verifier {
  return {
    id: "file-verifier",
    canVerify(ctx) {
      if (ctx.verifierHints?.verifierId === "file-verifier") return true;
      return Boolean(
        ctx.verifierHints?.filePath &&
          (ctx.verifierHints.expectedContent !== undefined || ctx.verifierHints.expectedSha256 !== undefined),
      );
    },
    async verify(ctx) {
      const filePath = ctx.verifierHints?.filePath;
      if (!filePath || typeof filePath !== "string") {
        return { status: "unverified", evidence: { reason: "missing filePath hint" }, summary: "No file path to verify" };
      }
      let resolvedPath: string;
      try {
        resolvedPath = fs.realpathSync(filePath);
      } catch {
        return {
          status: "failed",
          evidence: { path: filePath, exists: false },
          summary: `File does not exist: ${filePath}`,
        };
      }
      if (options?.allowedRoots && options.allowedRoots.length > 0 && !isPathInsideRoots(resolvedPath, options.allowedRoots)) {
        return {
          status: "failed",
          evidence: { path: filePath, reason: "path outside allowedRoots" },
          summary: "File verification target is outside allowed roots",
        };
      }
      const stat = fs.statSync(resolvedPath);
      if (!stat.isFile()) {
        return {
          status: "failed",
          evidence: { path: filePath, reason: "not a regular file" },
          summary: "File verification target is not a regular file",
        };
      }
      if (stat.size > MAX_FILE_READ_BYTES) {
        return {
          status: "unverified",
          evidence: { path: filePath, size: stat.size, reason: "exceeds max read bytes" },
          summary: "File exceeds verification read limit",
        };
      }
      const buf = fs.readFileSync(resolvedPath);
      const actualSha256 = sha256Buffer(buf);
      const expectedSha256 =
        ctx.verifierHints?.expectedSha256 ??
        (ctx.verifierHints?.expectedContent !== undefined
          ? sha256Buffer(Buffer.from(ctx.verifierHints.expectedContent, "utf-8"))
          : undefined);

      if (expectedSha256) {
        if (actualSha256 === expectedSha256) {
          return {
            status: "verified",
            evidence: { path: filePath, size: stat.size, sha256: actualSha256 },
            summary: "File read-back matched expected sha256",
          };
        }
        const actualText = buf.toString("utf-8");
        const diff =
          ctx.verifierHints?.expectedContent !== undefined
            ? summarizeLineDiff(ctx.verifierHints.expectedContent, actualText)
            : `sha256 mismatch: expected=${expectedSha256} actual=${actualSha256}`;
        return {
          status: "failed",
          evidence: {
            path: filePath,
            size: stat.size,
            expectedSha256,
            actualSha256,
            diff,
          },
          summary: "File read-back mismatch",
        };
      }

      return {
        status: "verified",
        evidence: { path: filePath, size: stat.size, sha256: actualSha256, exists: true },
        summary: "File exists and read-back succeeded",
      };
    },
  };
}

function createGitVerifier(): Verifier {
  return {
    id: "git-verifier",
    canVerify(ctx) {
      return ctx.verifierHints?.verifierId === "git-verifier" || Boolean(ctx.verifierHints?.gitCwd);
    },
    async verify(ctx) {
      const cwd = ctx.verifierHints?.gitCwd;
      if (!cwd) {
        return { status: "unverified", evidence: { reason: "missing gitCwd hint" }, summary: "No git cwd to verify" };
      }
      const timeout = Math.min(ctx.timeoutMs ?? DEFAULT_TIMEOUT_MS, 10_000);
      const output = execFileSync("git", ["-c", "core.fsmonitor=false", "status", "--porcelain"], {
        cwd,
        timeout,
        encoding: "utf-8",
        env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
        stdio: ["ignore", "pipe", "pipe"],
      }).trim();
      const isClean = output.length === 0;
      const expectClean = ctx.verifierHints?.expectedClean;
      if (expectClean !== undefined && isClean !== expectClean) {
        return {
          status: "failed",
          evidence: { cwd, clean: isClean, expectedClean: expectClean, statusLines: output ? output.split(/\r?\n/) : [] },
          summary: `Git working tree clean=${isClean}, expected=${expectClean}`,
        };
      }
      return {
        status: "verified",
        evidence: { cwd, clean: isClean, statusLines: output ? output.split(/\r?\n/) : [] },
        summary: "Read-only git status probe succeeded",
      };
    },
  };
}

function createDbVerifier(db: DatabaseSync): Verifier {
  return {
    id: "db-verifier",
    canVerify(ctx) {
      return ctx.verifierHints?.verifierId === "db-verifier" || Boolean(ctx.verifierHints?.dbQuery);
    },
    async verify(ctx) {
      const query = ctx.verifierHints?.dbQuery?.trim();
      if (!query) {
        return { status: "unverified", evidence: { reason: "missing dbQuery hint" }, summary: "No read-only DB query" };
      }
      if (query.includes(";")) {
        return {
          status: "failed",
          evidence: { reason: "db-verifier rejects semicolons / stacked SQL statements" },
          summary: "Rejected multi-statement DB verification query",
        };
      }
      if (!/^SELECT\b/i.test(query) || MUTATING_SQL_PATTERN.test(query)) {
        return {
          status: "failed",
          evidence: { reason: "db-verifier allows read-only SELECT queries only" },
          summary: "Rejected non-read-only DB verification query",
        };
      }
      const stmt = db.prepare(query);
      let rowCount = 0;
      let truncated = false;
      for (const _row of stmt.iterate()) {
        rowCount++;
        if (rowCount > MAX_DB_VERIFY_ROWS) {
          rowCount = MAX_DB_VERIFY_ROWS;
          truncated = true;
          break;
        }
      }
      const expectedMin = ctx.verifierHints?.dbExpectedCountGte;
      if (expectedMin !== undefined && rowCount < expectedMin) {
        return {
          status: "failed",
          evidence: { rowCount, expectedCountGte: expectedMin, truncated },
          summary: `DB query returned ${rowCount} rows, expected >= ${expectedMin}`,
        };
      }
      return {
        status: "verified",
        evidence: { rowCount, truncated },
        summary: `DB read-only probe returned ${rowCount}${truncated ? "+" : ""} rows`,
      };
    },
  };
}

function createApiVerifier(options?: { allowPrivateHosts?: boolean }): Verifier {
  return {
    id: "api-verifier",
    canVerify(ctx) {
      return ctx.verifierHints?.verifierId === "api-verifier" || Boolean(ctx.verifierHints?.apiUrl);
    },
    async verify(ctx) {
      const url = ctx.verifierHints?.apiUrl;
      if (!url) {
        return { status: "unverified", evidence: { reason: "missing apiUrl hint" }, summary: "No API URL to verify" };
      }
      let parsed: URL;
      try {
        parsed = new URL(url);
      } catch {
        return {
          status: "failed",
          evidence: { url, reason: "invalid URL" },
          summary: "API verification rejected invalid URL",
        };
      }
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        return {
          status: "failed",
          evidence: { url, protocol: parsed.protocol, reason: "only http/https protocols allowed" },
          summary: "API verification rejected disallowed protocol",
        };
      }
      if (!options?.allowPrivateHosts && isPrivateOrLoopbackHost(parsed.hostname)) {
        return {
          status: "failed",
          evidence: { url, hostname: parsed.hostname, reason: "private/loopback host blocked" },
          summary: "API verification rejected private or loopback host",
        };
      }
      const timeout = Math.min(ctx.timeoutMs ?? DEFAULT_TIMEOUT_MS, 10_000);
      const res = await fetch(parsed.toString(), {
        method: "GET",
        redirect: "error",
        signal: AbortSignal.timeout(timeout),
      });
      const expectedStatus = ctx.verifierHints?.apiExpectedStatus ?? 200;
      const ok = res.status === expectedStatus;
      return {
        status: ok ? "verified" : "failed",
        evidence: { url, httpStatus: res.status, expectedStatus },
        summary: ok ? `HTTP GET returned ${res.status}` : `HTTP GET returned ${res.status}, expected ${expectedStatus}`,
      };
    },
  };
}

export class VerificationEngine {
  private readonly verifiers: Verifier[] = [];
  private readonly defaultTimeoutMs: number;

  constructor(
    private readonly db: DatabaseSync,
    options?: {
      timeoutMs?: number;
      allowedRoots?: string[];
      allowPrivateHosts?: boolean;
    },
  ) {
    this.defaultTimeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS verification_records (
        execution_id TEXT PRIMARY KEY,
        verification_status TEXT NOT NULL,
        verifier_id TEXT,
        stages_json TEXT NOT NULL,
        assertions_json TEXT NOT NULL,
        evidence_json TEXT NOT NULL,
        checked_at TEXT NOT NULL
      );
    `);

    this.registerVerifier(createAssertionVerifier());
    this.registerVerifier(createGoldfishPostWriteVerifier({ allowedRoots: options?.allowedRoots }));
    this.registerVerifier(createFileVerifier({ allowedRoots: options?.allowedRoots }));
    this.registerVerifier(createGitVerifier());
    this.registerVerifier(createDbVerifier(this.db));
    this.registerVerifier(createApiVerifier({ allowPrivateHosts: options?.allowPrivateHosts }));
  }

  registerVerifier(verifier: Verifier): void {
    const idx = this.verifiers.findIndex((v) => v.id === verifier.id);
    if (idx >= 0) {
      this.verifiers[idx] = verifier;
    } else {
      this.verifiers.push(verifier);
    }
  }

  private selectVerifier(ctx: VerificationContext): Verifier | undefined {
    const requestedId = ctx.verifierHints?.verifierId;
    if (requestedId) {
      return this.verifiers.find((v) => v.id === requestedId);
    }
    if (ctx.policy === "goldfish") {
      const goldfish = this.verifiers.find((v) => v.id === "goldfish-post-write-verifier");
      return goldfish && goldfish.canVerify(ctx) ? goldfish : undefined;
    }
    if (Array.isArray(ctx.assertions) && ctx.assertions.length > 0) {
      return this.verifiers.find((v) => v.id === "assertion-verifier");
    }
    return this.verifiers.find((v) => v.id !== "assertion-verifier" && v.canVerify(ctx));
  }

  async verify(ctx: VerificationContext): Promise<VerificationReport> {
    const checkedAt = new Date().toISOString();
    const policy = ctx.policy ?? "auto";

    const requested = redactSecrets({
      executionId: ctx.executionId,
      capabilityId: ctx.capabilityId ?? null,
      serverId: ctx.serverId ?? null,
      policy,
      hasAssertions: Boolean(ctx.assertions && ctx.assertions.length > 0),
    }) as Record<string, unknown>;

    const dispatched = redactSecrets({
      capabilityId: ctx.capabilityId ?? null,
      serverId: ctx.serverId ?? null,
      arguments: ctx.arguments ?? {},
    }) as Record<string, unknown>;

    const rawToolResponse = redactSecrets({
      ok: ctx.toolResponse.ok,
      isError: Boolean(ctx.toolResponse.isError),
      ...(ctx.toolResponse.data !== undefined ? { data: ctx.toolResponse.data } : {}),
      ...(ctx.toolResponse.text !== undefined ? { text: ctx.toolResponse.text } : {}),
    }) as Record<string, unknown>;
    const rawToolResponseJson = JSON.stringify(rawToolResponse);
    const toolResponse =
      Buffer.byteLength(rawToolResponseJson, "utf8") <= 1024
        ? rawToolResponse
        : {
            ok: ctx.toolResponse.ok,
            isError: Boolean(ctx.toolResponse.isError),
            _truncated: true,
            originalBytes: Buffer.byteLength(rawToolResponseJson, "utf8"),
          };

    const stateChange = redactSecrets({
      mutated: ctx.stateChange?.mutated ?? false,
      ...(ctx.stateChange?.target !== undefined ? { target: ctx.stateChange.target } : {}),
      ...(ctx.stateChange?.details !== undefined ? { details: ctx.stateChange.details } : {}),
    }) as Record<string, unknown>;

    let status: VerificationStatus = "unverified";
    let assertions: AssertionResult[] = [];
    let evidence: Record<string, unknown> = {};
    let verifierId: string | undefined;
    let summary = "No verifier or assertion executed; outcome remains unverified";

    if (!isP9Enabled() || policy === "none") {
      status = "unverified";
      summary = !isP9Enabled() ? "Verification disabled by CODEMODE_ENABLE_P9" : "Verification skipped by policy='none'";
      evidence = { reason: summary };
    } else if (policy === "goldfish" && (ctx.toolResponse.ok !== true || ctx.toolResponse.isError === true)) {
      status = "failed";
      verifierId = "goldfish-post-write-verifier";
      assertions = [
        {
          path: "toolResponse.ok",
          op: "equals",
          expected: true,
          actual: ctx.toolResponse.ok,
          passed: false,
          message: "Underlying tool call failed; Goldfish post-write checks skipped",
        },
      ];
      evidence = {
        skipped: true,
        reason: "underlying tool call failed",
        gitChecked: false,
      };
      summary = "Goldfish post-write verification skipped because underlying tool call failed";
    } else {
      const verifier = this.selectVerifier(ctx);
      if (verifier) {
        verifierId = verifier.id;
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const rawTimeout = ctx.timeoutMs ?? this.defaultTimeoutMs;
          let timeoutMs = Number.isFinite(rawTimeout) ? Math.trunc(rawTimeout) : 15_000;
          if (timeoutMs < 1) timeoutMs = 1;
          if (timeoutMs > 15_000) timeoutMs = 15_000;
          const result = await Promise.race([
            verifier.verify({ ...ctx, timeoutMs }),
            new Promise<VerifierOutput>((_, reject) => {
              timer = setTimeout(
                () => reject(new Error(`Verifier '${verifier.id}' timed out after ${timeoutMs}ms`)),
                timeoutMs,
              );
              timer.unref?.();
            }),
          ]);
          status = result.status;
          assertions = result.assertions ?? [];
          evidence = result.evidence ?? {};
          summary = result.summary ?? `Verifier '${verifier.id}' completed with status '${status}'`;
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          status = "unverified";
          evidence = { error: message };
          summary = `Verifier '${verifier.id}' failed to execute: ${message}`;
        } finally {
          if (timer !== undefined) clearTimeout(timer);
        }
      }
    }

    const redactedAssertions = redactSecrets(assertions) as AssertionResult[];
    const redactedEvidence = redactSecrets(evidence) as Record<string, unknown>;

    const stages: OperationStageTrace = {
      requested,
      dispatched,
      toolResponse,
      stateChange,
      verifiedOutcome: {
        status,
        summary,
        checkedAt,
        ...(verifierId ? { verifierId } : {}),
      },
    };

    const report: VerificationReport = {
      verificationStatus: status,
      stages,
      assertions: redactedAssertions,
      evidence: redactedEvidence,
      checkedAt,
      ...(verifierId ? { verifierId } : {}),
    };

    this.persistRecord(ctx.executionId, report);
    return report;
  }

  private persistRecord(executionId: string, report: VerificationReport): void {
    this.db
      .prepare(
        `INSERT INTO verification_records (
          execution_id, verification_status, verifier_id, stages_json,
          assertions_json, evidence_json, checked_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(execution_id) DO UPDATE SET
          verification_status = excluded.verification_status,
          verifier_id = excluded.verifier_id,
          stages_json = excluded.stages_json,
          assertions_json = excluded.assertions_json,
          evidence_json = excluded.evidence_json,
          checked_at = excluded.checked_at`,
      )
      .run(
        executionId,
        report.verificationStatus,
        report.verifierId ?? null,
        JSON.stringify(report.stages),
        JSON.stringify(report.assertions),
        JSON.stringify(report.evidence),
        report.checkedAt,
      );

    try {
      const tbl = this.db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'executions'")
        .get() as { name: string } | undefined;
      if (tbl) {
        this.db
          .prepare("UPDATE executions SET verification_status = ? WHERE execution_id = ?")
          .run(report.verificationStatus, executionId);
      }
    } catch {
      // Non-fatal if executions table doesn't exist yet or lacks column
    }
  }

  getVerificationRecord(executionId: string): VerificationReport | null {
    const row = this.db
      .prepare(
        `SELECT verification_status, verifier_id, stages_json, assertions_json, evidence_json, checked_at
         FROM verification_records
         WHERE execution_id = ?`,
      )
      .get(executionId) as
      | {
          verification_status: VerificationStatus;
          verifier_id: string | null;
          stages_json: string;
          assertions_json: string;
          evidence_json: string;
          checked_at: string;
        }
      | undefined;
    if (!row) return null;
    return {
      verificationStatus: row.verification_status,
      stages: JSON.parse(row.stages_json) as OperationStageTrace,
      assertions: JSON.parse(row.assertions_json) as AssertionResult[],
      evidence: JSON.parse(row.evidence_json) as Record<string, unknown>,
      checkedAt: row.checked_at,
      ...(row.verifier_id ? { verifierId: row.verifier_id } : {}),
    };
  }
}
