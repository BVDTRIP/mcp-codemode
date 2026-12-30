import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { runApplyEdits } from "../src/native/codeops/apply-edits.ts";
import {
  compactFailureOutput,
  runChecks,
  stripAnsi,
} from "../src/native/codeops/run-checks.ts";
import { runWorkspaceSnapshot } from "../src/native/codeops/workspace-snapshot.ts";

const tempDirs: string[] = [];

function makeTempWorkspace(prefix = "codeops-t4-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup errors on Windows
    }
  }
});

describe("codeops apply_edits", () => {
  it("applies multi-file atomic edits and returns +-2 unified diff when diff: true", async () => {
    const dir = makeTempWorkspace();
    const fileA = path.join(dir, "a.ts");
    const fileB = path.join(dir, "b.ts");
    fs.writeFileSync(
      fileA,
      ["line1", "line2", "const x = 1;", "line4", "line5", "line6"].join("\n") + "\n",
      "utf8",
    );
    fs.writeFileSync(
      fileB,
      ["alpha", "beta", "gamma", "delta"].join("\r\n") + "\r\n",
      "utf8",
    );

    const res = await runApplyEdits({
      cwd: dir,
      diff: true,
      edits: [
        {
          path: "a.ts",
          hunks: [{ target: "const x = 1;", replacement: "const x = 42;" }],
        },
        {
          path: "b.ts",
          hunks: [{ target: "beta", replacement: "BETA" }],
        },
      ],
    });

    assert.equal(res.isError, false);
    assert.equal(
      fs.readFileSync(fileA, "utf8"),
      ["line1", "line2", "const x = 42;", "line4", "line5", "line6"].join("\n") + "\n",
    );
    // CRLF preserved on b.ts
    assert.equal(
      fs.readFileSync(fileB, "utf8"),
      ["alpha", "BETA", "gamma", "delta"].join("\r\n") + "\r\n",
    );
    // Unified diff with +-2 context lines
    assert.match(res.text, /--- a\/a\.ts/);
    assert.match(res.text, /\+\+\+ b\/a\.ts/);
    assert.match(res.text, /-const x = 1;/);
    assert.match(res.text, /\+const x = 42;/);
    assert.match(res.text, / line1/);
    assert.match(res.text, / line5/);
    assert.doesNotMatch(res.text, / line6/);
  });

  it("performs atomic rollback when bestEffort is false and second file fails", async () => {
    const dir = makeTempWorkspace();
    const fileA = path.join(dir, "a.txt");
    const fileB = path.join(dir, "b.txt");
    fs.writeFileSync(fileA, "hello world\n", "utf8");
    fs.writeFileSync(fileB, "foo bar\n", "utf8");

    const res = await runApplyEdits({
      cwd: dir,
      edits: [
        { path: "a.txt", hunks: [{ target: "hello", replacement: "hi" }] },
        { path: "b.txt", hunks: [{ target: "MISSING_TEXT", replacement: "baz" }] },
      ],
    });

    assert.equal(res.isError, true);
    assert.equal(fs.readFileSync(fileA, "utf8"), "hello world\n");
    assert.equal(fs.readFileSync(fileB, "utf8"), "foo bar\n");
  });

  it("writes valid files and reports failed ones when bestEffort is true", async () => {
    const dir = makeTempWorkspace();
    const fileA = path.join(dir, "a.txt");
    const fileB = path.join(dir, "b.txt");
    fs.writeFileSync(fileA, "hello world\n", "utf8");
    fs.writeFileSync(fileB, "foo bar\n", "utf8");

    const res = await runApplyEdits({
      cwd: dir,
      bestEffort: true,
      edits: [
        { path: "a.txt", hunks: [{ target: "hello", replacement: "hi" }] },
        { path: "b.txt", hunks: [{ target: "MISSING_TEXT", replacement: "baz" }] },
      ],
    });

    assert.equal(res.isError, true);
    assert.equal(fs.readFileSync(fileA, "utf8"), "hi world\n");
    assert.equal(fs.readFileSync(fileB, "utf8"), "foo bar\n");
    assert.match(res.text, /a\.txt/);
    assert.match(res.text, /b\.txt/);
  });

  it("auto-recovers unique-block drift when startLine/endLine is off by 15 lines", async () => {
    const dir = makeTempWorkspace();
    const file = path.join(dir, "drift.ts");
    const lines = Array.from({ length: 40 }, (_, i) => `const line_${i + 1} = ${i + 1};`);
    lines[24] = "const uniqueTarget = 'old';"; // line 25 (1-based)
    fs.writeFileSync(file, lines.join("\n") + "\n", "utf8");

    const res = await runApplyEdits({
      cwd: dir,
      edits: [
        {
          path: "drift.ts",
          hunks: [
            {
              target: "const uniqueTarget = 'old';",
              replacement: "const uniqueTarget = 'new';",
              startLine: 10,
              endLine: 12,
            },
          ],
        },
      ],
    });

    assert.equal(res.isError, false);
    assert.match(fs.readFileSync(file, "utf8"), /const uniqueTarget = 'new';/);
    assert.match(res.text, /recover/i);
    assert.match(res.text, /\+15/);
  });

  it("fails on duplicate target without bounds with line numbers, and replaces all when replaceAll: true", async () => {
    const dir = makeTempWorkspace();
    const file = path.join(dir, "dup.txt");
    fs.writeFileSync(file, "dup\nmiddle\ndup\nend\ndup\n", "utf8");

    const failRes = await runApplyEdits({
      cwd: dir,
      edits: [{ path: "dup.txt", hunks: [{ target: "dup", replacement: "ONE" }] }],
    });
    assert.equal(failRes.isError, true);
    assert.match(failRes.text, /1.*3.*5/);
    assert.equal(fs.readFileSync(file, "utf8"), "dup\nmiddle\ndup\nend\ndup\n");

    const okRes = await runApplyEdits({
      cwd: dir,
      edits: [
        {
          path: "dup.txt",
          hunks: [{ target: "dup", replacement: "ONE", replaceAll: true }],
        },
      ],
    });
    assert.equal(okRes.isError, false);
    assert.equal(fs.readFileSync(file, "utf8"), "ONE\nmiddle\nONE\nend\nONE\n");
  });

  it("enforces create/overwrite rules and rejects create + hunks", async () => {
    const dir = makeTempWorkspace();
    const existing = path.join(dir, "exists.txt");
    fs.writeFileSync(existing, "initial\n", "utf8");

    const rejectExists = await runApplyEdits({
      cwd: dir,
      edits: [{ path: "exists.txt", create: "new\n", overwrite: false }],
    });
    assert.equal(rejectExists.isError, true);
    assert.equal(fs.readFileSync(existing, "utf8"), "initial\n");

    const overwriteOk = await runApplyEdits({
      cwd: dir,
      edits: [{ path: "exists.txt", create: "replaced\n", overwrite: true }],
    });
    assert.equal(overwriteOk.isError, false);
    assert.equal(fs.readFileSync(existing, "utf8"), "replaced\n");

    const rejectBoth = await runApplyEdits({
      cwd: dir,
      edits: [
        {
          path: "both.txt",
          create: "abc",
          hunks: [{ target: "a", replacement: "b" }],
        },
      ],
    });
    assert.equal(rejectBoth.isError, true);
  });

  it("validates and returns diff without modifying disk when dryRun: true", async () => {
    const dir = makeTempWorkspace();
    const file = path.join(dir, "dry.txt");
    fs.writeFileSync(file, "before\n", "utf8");

    const res = await runApplyEdits({
      cwd: dir,
      dryRun: true,
      diff: true,
      edits: [{ path: "dry.txt", hunks: [{ target: "before", replacement: "after" }] }],
    });

    assert.equal(res.isError, false);
    assert.equal(fs.readFileSync(file, "utf8"), "before\n");
    assert.match(res.text, /-before/);
    assert.match(res.text, /\+after/);
  });

  it("rejects boundary escape before any write", async () => {
    const dir = makeTempWorkspace();
    const inside = path.join(dir, "inside.txt");
    fs.writeFileSync(inside, "safe\n", "utf8");

    const res = await runApplyEdits({
      cwd: dir,
      edits: [
        { path: "inside.txt", hunks: [{ target: "safe", replacement: "changed" }] },
        { path: "../escape.txt", create: "pwned" },
      ],
    });

    assert.equal(res.isError, true);
    assert.match(res.text, /outside workspace boundary/i);
    assert.equal(fs.readFileSync(inside, "utf8"), "safe\n");
  });

  it("rejects duplicate file entries and overlapping hunks", async () => {
    const dir = makeTempWorkspace();
    const file = path.join(dir, "overlap.txt");
    fs.writeFileSync(file, "abcdef\n", "utf8");

    const dupEntry = await runApplyEdits({
      cwd: dir,
      edits: [
        { path: "overlap.txt", hunks: [{ target: "ab", replacement: "AB" }] },
        { path: "./overlap.txt", hunks: [{ target: "ef", replacement: "EF" }] },
      ],
    });
    assert.equal(dupEntry.isError, true);
    assert.match(dupEntry.text, /duplicate/i);

    const overlap = await runApplyEdits({
      cwd: dir,
      edits: [
        {
          path: "overlap.txt",
          hunks: [
            { target: "abcd", replacement: "1234" },
            { target: "cdef", replacement: "5678" },
          ],
        },
      ],
    });
    assert.equal(overlap.isError, true);
    assert.match(overlap.text, /overlap/i);
  });

  it("executes inline verify command and reports output and exit code", async () => {
    const dir = makeTempWorkspace();
    const res = await runApplyEdits({
      cwd: dir,
      edits: [{ path: "created.txt", create: "ok\n" }],
      verify: 'node -e "console.log(\'verified_ok\')"',
    });

    assert.equal(res.isError, false);
    assert.match(res.text, /verified_ok/);
    assert.match(res.text, /exit 0|PASS/i);
  });
});

describe("codeops run_checks", () => {
  it("strips ANSI escape codes and compacts noisy failure output", () => {
    const ansi = "\x1b[31mError:\x1b[0m failed at foo.ts:12";
    assert.equal(stripAnsi(ansi), "Error: failed at foo.ts:12");

    const noisy = [
      "FAIL tests/demo.test.ts",
      "AssertionError: expected 1 to equal 2",
      ...Array.from({ length: 40 }, (_, i) => `    at internal (node:internal/modules/cjs/loader:${i}:10)`),
      "Summary: 1 failed, 0 passed",
    ].join("\n");
    const compacted = compactFailureOutput(noisy, 500);
    assert.ok(Buffer.byteLength(compacted, "utf8") <= 500);
    assert.match(compacted, /AssertionError/);
    assert.match(compacted, /Summary: 1 failed/);
  });

  it("runs 3 concurrent commands (2 pass, 1 fail) in compact mode with isError: true", async () => {
    const dir = makeTempWorkspace();
    const res = await runChecks({
      cwd: dir,
      concurrency: 3,
      outputMode: "compact",
      commands: [
        { name: "pass-1", command: 'node -e "console.log(\'quiet_pass_1\')"' },
        { name: "fail-1", command: 'node -e "console.error(\'boom_error\'); process.exit(2)"' },
        { name: "pass-2", command: 'node -e "console.log(\'quiet_pass_2\')"' },
      ],
    });

    assert.equal(res.isError, true);
    assert.match(res.text, /PASS \[pass-1\]/);
    assert.match(res.text, /PASS \[pass-2\]/);
    assert.doesNotMatch(res.text, /quiet_pass_1/);
    assert.match(res.text, /FAIL \[fail-1\]/);
    assert.match(res.text, /boom_error/);
  });

  it("skips remaining queued commands when failFast: true and concurrency: 1", async () => {
    const dir = makeTempWorkspace();
    const res = await runChecks({
      cwd: dir,
      concurrency: 1,
      failFast: true,
      commands: [
        { name: "first-fail", command: 'node -e "process.exit(1)"' },
        { name: "second-skip", command: 'node -e "console.log(\'should_not_run\')"' },
        { name: "third-skip", command: 'node -e "console.log(\'should_not_run_either\')"' },
      ],
    });

    assert.equal(res.isError, true);
    assert.match(res.text, /FAIL \[first-fail\]/);
    assert.match(res.text, /SKIPPED \[second-skip\] \(not run\)/);
    assert.match(res.text, /SKIPPED \[third-skip\] \(not run\)/);
    assert.doesNotMatch(res.text, /should_not_run/);
  });
});

describe("codeops workspace_snapshot", () => {
  it("returns top-level entries, package.json scripts, and detects oversized >24KB AGENTS.md", async () => {
    const dir = makeTempWorkspace();
    fs.mkdirSync(path.join(dir, "src"));
    fs.mkdirSync(path.join(dir, "node_modules"));
    fs.writeFileSync(
      path.join(dir, "package.json"),
      JSON.stringify({
        name: "demo-pkg",
        scripts: { build: "tsc", test: "node --test" },
      }),
      "utf8",
    );
    fs.writeFileSync(path.join(dir, "AGENTS.md"), "x".repeat(25_000), "utf8");

    const res = await runWorkspaceSnapshot({ cwd: dir });

    assert.equal(res.isError, false);
    assert.ok(Buffer.byteLength(res.text, "utf8") <= 2400);
    assert.match(res.text, /src\//);
    assert.doesNotMatch(res.text, /node_modules/);
    assert.match(res.text, /demo-pkg/);
    assert.match(res.text, /build/);
    assert.match(res.text, /test/);
    assert.match(res.text, /AGENTS\.md/);
    assert.match(res.text, /oversized|warning|warn/i);
  });
});
