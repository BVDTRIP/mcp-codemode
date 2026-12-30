import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

const REPO_ROOT = path.resolve(
  path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")),
  "..",
);

test("Review Focus #5: repository contains zero personal paths, secrets, or forbidden artifacts", () => {
  const out = execFileSync(process.execPath, [path.join(REPO_ROOT, "scripts", "security-audit.mjs"), "--json"], {
    cwd: REPO_ROOT,
    encoding: "utf-8",
  });
  const result = JSON.parse(out) as {
    ok: boolean;
    filesScanned: number;
    findings: Array<{ file: string; line?: number; rule: string; detail: string }>;
  };
  assert.equal(
    result.ok,
    true,
    `Security audit found issues:\n${result.findings.map((f) => `${f.file}:${f.line ?? 0} ${f.rule} ${f.detail}`).join("\n")}`,
  );
  assert.ok(result.filesScanned > 20);
});

test(".env.example documents required local, CapWiki, and optional Cloudflare variables", () => {
  const envExample = fs.readFileSync(path.join(REPO_ROOT, ".env.example"), "utf-8");
  for (const key of [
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
