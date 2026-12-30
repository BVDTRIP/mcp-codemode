import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const REPO_ROOT = path.resolve(
  path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")),
  "..",
);

test("Review Focus #5: repository passes tracked files, Git history, and release pack security audit", () => {
  const out = execFileSync(
    process.execPath,
    [path.join(REPO_ROOT, "scripts", "security-audit.mjs"), "--scan-history", "--check-pack", "--json"],
    { cwd: REPO_ROOT, encoding: "utf-8" },
  );
  const result = JSON.parse(out) as {
    ok: boolean;
    filesScanned: number;
    historyScanned: boolean;
    commitsScanned: number;
    packChecked: boolean;
    packFileCount: number;
    findings: Array<{ file: string; line?: number; rule: string; detail: string }>;
  };
  assert.equal(
    result.ok,
    true,
    `Security audit found issues:\n${result.findings.map((f) => `${f.file}:${f.line ?? 0} ${f.rule} ${f.detail}`).join("\n")}`,
  );
  assert.ok(result.filesScanned > 20);
  assert.equal(result.historyScanned, true);
  assert.ok(result.commitsScanned >= 1);
  assert.equal(result.packChecked, true);
  assert.ok(result.packFileCount > 10);
});

test("--scan-history catches a secret committed and later deleted in Git history", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cm-sec-hist-"));
  try {
    execFileSync("git", ["init"], { cwd: tmp, stdio: "pipe" });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: tmp, stdio: "pipe" });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: tmp, stdio: "pipe" });

    const leaked = ["sk-ant-", "api03-1234567890abcdefghij1234567890"].join("");
    fs.writeFileSync(path.join(tmp, "app.txt"), `KEY=${leaked}\n`, "utf-8");
    execFileSync("git", ["add", "app.txt"], { cwd: tmp, stdio: "pipe" });
    execFileSync("git", ["commit", "-m", "add secret"], { cwd: tmp, stdio: "pipe" });

    // Delete secret in subsequent commit
    fs.writeFileSync(path.join(tmp, "app.txt"), "KEY=clean\n", "utf-8");
    execFileSync("git", ["add", "app.txt"], { cwd: tmp, stdio: "pipe" });
    execFileSync("git", ["commit", "-m", "remove secret"], { cwd: tmp, stdio: "pipe" });

    let stdout = "";
    let exitCode = 0;
    try {
      stdout = execFileSync(
        process.execPath,
        [path.join(REPO_ROOT, "scripts", "security-audit.mjs"), "--repo-root", tmp, "--scan-history", "--json"],
        { cwd: REPO_ROOT, encoding: "utf-8" },
      );
    } catch (err: any) {
      exitCode = err.status ?? 1;
      stdout = String(err.stdout ?? "");
    }
    assert.equal(exitCode, 1, "audit must fail when secret exists in Git history");
    const parsed = JSON.parse(stdout) as { ok: boolean; findings: Array<{ rule: string }> };
    assert.equal(parsed.ok, false);
    assert.ok(parsed.findings.some((f) => f.rule === "history:anthropic-key"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test(".env.example documents required local, CapWiki, and optional Cloudflare variables", () => {
  const envExample = fs.readFileSync(path.join(REPO_ROOT, ".env.example"), "utf-8");
  for (const key of [
    "CODEMODE_EXECUTION_MODE",
    "MCP_CODEMODE_PROFILE",
    "CODEMODE_CAPWIKI_MODE",
    "CODEMODE_CAPWIKI_SKILL_DIRS",
    "CODEMODE_WORKERD_CPU_MS",
    "CODEMODE_DAEMON_PORT",
    "CLOUDFLARE_ACCOUNT_ID",
    "CLOUDFLARE_API_TOKEN",
  ]) {
    assert.ok(envExample.includes(key), `.env.example must document ${key}`);
  }
});
