#!/usr/bin/env node
/**
 * Automated Security & Hygiene Auditor for Code Mode GitHub Release Readiness.
 * Scans tracked/source files, optional Git history (--scan-history), and npm release pack (--check-pack)
 * for personal paths, secrets, high-entropy credentials, and forbidden artifacts.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const defaultRepoRoot = path.resolve(__dirname, "..");

const FORBIDDEN_PATTERNS = [
  { id: "personal-user-path-win", regex: /C:[\\/]+Users[\\/]+BVD\b/i, severity: "high" },
  { id: "personal-workspace-path", regex: /D:[\\/]+Workspace_Organizzato/i, severity: "high" },
  { id: "personal-rizzo-import", regex: /file:\/\/\/C:\/Users\/BVD/i, severity: "high" },
  { id: "github-pat", regex: /\bgh[pousr]_[A-Za-z0-9_]{20,}\b/, severity: "critical" },
  { id: "github-fine-grained-pat", regex: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/, severity: "critical" },
  { id: "openai-key", regex: /\bsk-[A-Za-z0-9]{24,}\b/, severity: "critical" },
  { id: "anthropic-key", regex: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/, severity: "critical" },
  { id: "google-api-key", regex: /\bAIza[0-9A-Za-z_-]{35}\b/, severity: "critical" },
  { id: "aws-access-key", regex: /\bAKIA[0-9A-Z]{16}\b/, severity: "critical" },
  { id: "slack-token", regex: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/, severity: "critical" },
  { id: "stripe-live-key", regex: /\bsk_live_[0-9A-Za-z]{20,}\b/, severity: "critical" },
  {
    id: "cloudflare-token-literal",
    regex: /CLOUDFLARE_API_TOKEN\s*[:=]\s*["']?[A-Za-z0-9_-]{32,}["']?/,
    severity: "critical",
  },
  { id: "private-key-header", regex: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/, severity: "critical" },
];

const FORBIDDEN_TRACKED_FILES = [
  /^\.env$/,
  /^\.codemode-bridge\.secret$/,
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

// Documented synthetic dummy test fixtures in initial commit d325608 (resolved on GitHub as used_in_tests and refactored in 30e0955)
const RESOLVED_HISTORY_TEST_ALLOWLIST = new Set([
  "d325608250876a5256d904bc8d782ba8d8f0745a:tests/runtime-limits-and-redaction.test.ts:google-api-key",
  "d325608250876a5256d904bc8d782ba8d8f0745a:tests/runtime-limits-and-redaction.test.ts:github-fine-grained-pat",
]);

function shannonEntropy(str) {
  const counts = new Map();
  for (const ch of str) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let entropy = 0;
  for (const c of counts.values()) {
    const p = c / str.length;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

const HIGH_ENTROPY_ASSIGNMENT =
  /\b(?:API_KEY|API_TOKEN|SECRET_KEY|BRIDGE_TOKEN|ACCESS_TOKEN|PRIVATE_TOKEN)\s*[:=]\s*["']([A-Za-z0-9+/=_-]{32,})["']/;

function scanLineForSecrets(line) {
  const hits = [];
  for (const rule of FORBIDDEN_PATTERNS) {
    if (rule.regex.test(line)) {
      hits.push({ rule: rule.id, severity: rule.severity, detail: `Matched forbidden pattern '${rule.id}'` });
    }
  }
  const entMatch = HIGH_ENTROPY_ASSIGNMENT.exec(line);
  if (entMatch && entMatch[1]) {
    const val = entMatch[1];
    const isRepeated = /^([a-zA-Z0-9])\1+$/.test(val);
    if (!isRepeated && shannonEntropy(val) >= 4.2) {
      hits.push({
        rule: "high-entropy-secret",
        severity: "high",
        detail: `High-entropy secret assignment detected (entropy=${shannonEntropy(val).toFixed(2)})`,
      });
    }
  }
  return hits;
}

function listFilesToScan(repoRoot) {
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

function scanGitHistory(repoRoot) {
  const findings = [];
  let commitsScanned = 0;
  try {
    const revOut = execFileSync("git", ["rev-list", "--all"], { cwd: repoRoot, encoding: "utf-8" });
    const commits = revOut.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    commitsScanned = commits.length;

    const logOut = execFileSync(
      "git",
      ["log", "--all", "-p", "--no-color", "--unified=0", "--format=COMMIT:%H"],
      { cwd: repoRoot, encoding: "utf-8", maxBuffer: 64 * 1024 * 1024 },
    );

    let currentCommit = "";
    let currentFile = "";
    for (const line of logOut.split(/\r?\n/)) {
      if (line.startsWith("COMMIT:")) {
        currentCommit = line.slice("COMMIT:".length).trim();
        currentFile = "";
        continue;
      }
      if (line.startsWith("+++ b/")) {
        currentFile = line.slice("+++ b/".length).trim();
        for (const forbidden of FORBIDDEN_TRACKED_FILES) {
          if (forbidden.test(currentFile)) {
            findings.push({
              file: `${currentFile}@${currentCommit.slice(0, 8)}`,
              rule: "forbidden-history-file",
              severity: "critical",
              detail: `Forbidden artifact '${currentFile}' appears in Git commit ${currentCommit.slice(0, 8)}.`,
            });
          }
        }
        continue;
      }
      if (!line.startsWith("+") || line.startsWith("+++")) continue;
      if (!currentFile || SELF_ALLOWLIST.has(currentFile)) continue;

      const addedContent = line.slice(1);
      for (const hit of scanLineForSecrets(addedContent)) {
        const allowKey = `${currentCommit}:${currentFile}:${hit.rule}`;
        if (RESOLVED_HISTORY_TEST_ALLOWLIST.has(allowKey)) continue;
        findings.push({
          file: `${currentFile}@${currentCommit.slice(0, 8)}`,
          rule: `history:${hit.rule}`,
          severity: hit.severity,
          detail: `${hit.detail} in commit ${currentCommit.slice(0, 8)}`,
        });
      }
    }
  } catch (err) {
    findings.push({
      file: ".git",
      rule: "history-scan-error",
      severity: "high",
      detail: `Failed to scan Git history: ${err instanceof Error ? err.message : String(err)}`,
    });
  }
  return { commitsScanned, findings };
}

function checkReleasePack(repoRoot) {
  const findings = [];
  let packFileCount = 0;
  try {
    const npmBin = process.platform === "win32" ? "npm.cmd" : "npm";
    const out = execFileSync(npmBin, ["pack", "--dry-run", "--json"], {
      cwd: repoRoot,
      encoding: "utf-8",
      shell: process.platform === "win32",
    });
    const parsed = JSON.parse(out);
    const files = Array.isArray(parsed) && parsed[0]?.files ? parsed[0].files : [];
    packFileCount = files.length;
    for (const f of files) {
      const rel = String(f.path ?? "").replace(/\\/g, "/");
      for (const forbidden of FORBIDDEN_TRACKED_FILES) {
        if (forbidden.test(rel)) {
          findings.push({
            file: rel,
            rule: "forbidden-pack-artifact",
            severity: "critical",
            detail: `Forbidden file '${rel}' would be included in npm release tarball.`,
          });
        }
      }
    }
  } catch (err) {
    findings.push({
      file: "package.json",
      rule: "pack-check-error",
      severity: "high",
      detail: `Failed to verify release pack: ${err instanceof Error ? err.message : String(err)}`,
    });
  }
  return { packFileCount, findings };
}

export function runSecurityAudit(opts = {}) {
  const repoRoot = opts.repoRoot ? path.resolve(opts.repoRoot) : defaultRepoRoot;
  const { mode, files } = listFilesToScan(repoRoot);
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
      const hits = scanLineForSecrets(lines[i]);
      for (const hit of hits) {
        findings.push({
          file: rel,
          line: i + 1,
          rule: hit.rule,
          severity: hit.severity,
          detail: hit.detail,
        });
      }
    }
  }

  let historyScanned = false;
  let commitsScanned = 0;
  if (opts.scanHistory) {
    historyScanned = true;
    const hist = scanGitHistory(repoRoot);
    commitsScanned = hist.commitsScanned;
    findings.push(...hist.findings);
  }

  let packChecked = false;
  let packFileCount = 0;
  if (opts.checkPack) {
    packChecked = true;
    const pack = checkReleasePack(repoRoot);
    packFileCount = pack.packFileCount;
    findings.push(...pack.findings);
  }

  return {
    ok: findings.length === 0,
    scanMode: mode,
    filesScanned: files.length,
    historyScanned,
    commitsScanned,
    packChecked,
    packFileCount,
    findings,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const cwdIdx = args.indexOf("--repo-root");
  const repoRootArg = cwdIdx >= 0 ? args[cwdIdx + 1] : undefined;
  const result = runSecurityAudit({
    repoRoot: repoRootArg,
    scanHistory: args.includes("--scan-history"),
    checkPack: args.includes("--check-pack"),
  });
  if (args.includes("--json")) {
    console.log(JSON.stringify(result, null, 2));
  } else if (result.ok) {
    console.log(
      `[security-audit] PASS (${result.filesScanned} files via ${result.scanMode}` +
        `${result.historyScanned ? `, ${result.commitsScanned} commits` : ""}` +
        `${result.packChecked ? `, ${result.packFileCount} pack files` : ""}, 0 findings).`,
    );
  } else {
    console.error(`[security-audit] FAIL (${result.findings.length} findings):`);
    for (const f of result.findings) {
      console.error(`  - [${f.severity}] ${f.file}${f.line ? `:${f.line}` : ""} (${f.rule}): ${f.detail}`);
    }
  }
  process.exit(result.ok ? 0 : 1);
}
