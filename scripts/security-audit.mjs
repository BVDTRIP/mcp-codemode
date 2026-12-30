#!/usr/bin/env node
/**
 * Automated Security & Hygiene Auditor for Code Mode GitHub Release Readiness.
 * Scans tracked/source files for personal paths, secret patterns, and forbidden artifacts.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

const FORBIDDEN_PATTERNS = [
  { id: "personal-user-path-win", regex: /C:[\\/]+Users[\\/]+BVD\b/i, severity: "high" },
  { id: "personal-workspace-path", regex: /D:[\\/]+Workspace_Organizzato/i, severity: "high" },
  { id: "personal-rizzo-import", regex: /file:\/\/\/C:\/Users\/BVD/i, severity: "high" },
  { id: "github-pat", regex: /\bgh[pousr]_[A-Za-z0-9_]{20,}\b/, severity: "critical" },
  { id: "openai-key", regex: /\bsk-[A-Za-z0-9]{24,}\b/, severity: "critical" },
  { id: "aws-access-key", regex: /\bAKIA[0-9A-Z]{16}\b/, severity: "critical" },
  { id: "private-key-header", regex: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/, severity: "critical" },
];

const FORBIDDEN_TRACKED_FILES = [
  /^\.env$/,
  /\.sqlite($|-wal|-shm)/i,
  /^backups\//i,
  /^data\//i,
  /^logs\//i,
  /^wrangler\.local\.jsonc$/i,
  /^config\/servers\.local\.json$/i,
  /^\.codemode-setup-state\.json$/i,
];

const SKIP_DIRS = new Set([".git", "node_modules", "dist", "data", "logs", ".codemode-backups"]);
const SELF_ALLOWLIST = new Set(["scripts/security-audit.mjs", "tests/security-hygiene.test.ts"]);

function listFilesToScan() {
  try {
    const out = execFileSync("git", ["ls-files"], { cwd: repoRoot, encoding: "utf-8" });
    const tracked = out
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (tracked.length > 0) return { mode: "git-tracked", files: tracked };
  } catch {
    // Fallback to filesystem walk when not yet a git repo
  }
  const files = [];
  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else {
        files.push(path.relative(repoRoot, full).replace(/\\/g, "/"));
      }
    }
  }
  walk(repoRoot);
  return { mode: "fs-walk", files };
}

export function runSecurityAudit() {
  const { mode, files } = listFilesToScan();
  const findings = [];

  for (const rel of files) {
    for (const forbidden of FORBIDDEN_TRACKED_FILES) {
      if (forbidden.test(rel)) {
        findings.push({
          file: rel,
          rule: "forbidden-tracked-file",
          severity: "critical",
          detail: `Forbidden local/secret artifact '${rel}' must not be tracked in Git.`,
        });
      }
    }

    if (SELF_ALLOWLIST.has(rel)) continue;
    const full = path.join(repoRoot, rel);
    if (!fs.existsSync(full)) continue;
    const stat = fs.statSync(full);
    if (stat.size > 2 * 1024 * 1024) continue;

    const content = fs.readFileSync(full, "utf-8");
    const lines = content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      for (const rule of FORBIDDEN_PATTERNS) {
        if (rule.regex.test(line)) {
          findings.push({
            file: rel,
            line: i + 1,
            rule: rule.id,
            severity: rule.severity,
            detail: `Matched forbidden pattern '${rule.id}'`,
          });
        }
      }
    }
  }

  return {
    ok: findings.length === 0,
    scanMode: mode,
    filesScanned: files.length,
    findings,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = runSecurityAudit();
  if (process.argv.includes("--json")) {
    console.log(JSON.stringify(result, null, 2));
  } else if (result.ok) {
    console.log(`[security-audit] PASS (${result.filesScanned} files scanned via ${result.scanMode}, 0 findings).`);
  } else {
    console.error(`[security-audit] FAIL (${result.findings.length} findings across ${result.filesScanned} files):`);
    for (const f of result.findings) {
      console.error(`  - [${f.severity}] ${f.file}${f.line ? `:${f.line}` : ""} (${f.rule}): ${f.detail}`);
    }
  }
  process.exit(result.ok ? 0 : 1);
}
