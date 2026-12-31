import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function cli(...args: string[]) {
  const dir = mkdtempSync(join(tmpdir(), "codemode-cli-readability-"));
  try {
    const result = spawnSync(process.execPath, ["bin/mcp-codemode.mjs", ...args, "--db", join(dir, "registry.sqlite"), "--no-auto-import"], {
      encoding: "utf8", timeout: 15_000,
      env: { ...process.env, CODEMODE_CLI_FORMAT: "", MCP_CODEMODE_AUTO_IMPORT_LU: "false", NO_COLOR: "1" },
    });
    assert.ifError(result.error);
    return result;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("status defaults to readable output in a pipe and supports --json", () => {
  const pretty = cli("status");
  assert.equal(pretty.status, 0, pretty.stderr);
  assert.match(pretty.stdout, /^Gateway Status/m);
  assert.doesNotMatch(pretty.stdout, /\x1b/);
  const json = cli("status", "--json");
  assert.equal(json.status, 0, json.stderr);
  assert.ok(Array.isArray(JSON.parse(json.stdout).enabledServers));
});

for (const command of ["code", "exec"]) {
  test(`${command} reports invalid input on stderr and preserves --json`, () => {
    const args = command === "exec" ? [command, "demo__run", "{"] : [command];
    const pretty = cli(...args);
    assert.equal(pretty.status, 1);
    assert.equal(pretty.stdout, "");
    assert.match(pretty.stderr, /FAILED/);
    assert.doesNotMatch(pretty.stderr, /^\{/);
    const json = cli(...args, "--json");
    assert.equal(json.status, 1);
    assert.equal(json.stdout, "");
    assert.equal(JSON.parse(json.stderr).status, "FAILED");
  });
}
