import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import {
  READ_ONLY_GIT_SUBCOMMANDS,
  runBatchSearch,
  validateReadOnlyGitCommand,
} from "../src/native/codeops/batch-search.ts";
import { runQuickOutline, runReadSlices } from "../src/native/codeops/read-slices.ts";

let tempRoot = "";
let spillDir = "";

function writeWorkspaceFile(relPath: string, content: string): void {
  const fullPath = path.join(tempRoot, relPath);
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, content, "utf8");
}

function initGitRepo(dir: string): boolean {
  try {
    execFileSync("git", ["init"], { cwd: dir, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "test@example.com"], {
      cwd: dir,
      stdio: "ignore",
    });
    execFileSync("git", ["config", "user.name", "Test User"], {
      cwd: dir,
      stdio: "ignore",
    });
    execFileSync("git", ["add", "src/app.ts"], { cwd: dir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "initial commit"], {
      cwd: dir,
      stdio: "ignore",
    });
    return true;
  } catch {
    return false;
  }
}

let gitAvailable = false;

before(() => {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "codeops-search-slices-"));
  spillDir = fs.mkdtempSync(path.join(os.tmpdir(), "codeops-spill-test-"));

  writeWorkspaceFile(".gitignore", "ignored/\n*.secret.txt\n");
  writeWorkspaceFile("ignored/hidden.ts", "export const SECRET_TOKEN = 'ignored-value';\n");
  writeWorkspaceFile("notes.secret.txt", "SECRET_TOKEN in ignored file\n");

  writeWorkspaceFile(
    "package-lock.json",
    JSON.stringify(
      {
        name: "fixture",
        lockfileVersion: 3,
        packages: { "": { name: "fixture", description: "UNIQUE_GREET_NEEDLE" } },
      },
      null,
      2,
    ),
  );

  writeWorkspaceFile(
    "src/app.ts",
    [
      'import { formatName } from "./utils.ts";',
      "",
      "export class Greeter {",
      "  private prefix: string;",
      "",
      "  constructor(prefix: string) {",
      "    this.prefix = prefix;",
      "  }",
      "",
      "  greet(name: string): string {",
      "    const clean = formatName(name);",
      "    return `${this.prefix}, ${clean}! UNIQUE_GREET_NEEDLE`;",
      "  }",
      "}",
      "",
      "export function helperFn(value: number): number {",
      "  return value * 2;",
      "}",
      "",
    ].join("\n"),
  );

  writeWorkspaceFile(
    "src/utils.ts",
    [
      "export function formatName(raw: string): string {",
      "  return raw.trim().toUpperCase();",
      "}",
      "",
      "export const DEFAULT_PREFIX = 'Hello';",
      "",
    ].join("\n"),
  );

  writeWorkspaceFile(
    "src/consumer.ts",
    [
      'import { Greeter, helperFn } from "./app.ts";',
      "",
      "export function runGreeting(name: string): string {",
      "  const g = new Greeter('Hi');",
      "  const n = helperFn(21);",
      "  return `${g.greet(name)} (${n})`;",
      "}",
      "",
    ].join("\n"),
  );

  writeWorkspaceFile(
    "tests/app.test.ts",
    [
      'import { Greeter, helperFn } from "../src/app.ts";',
      "",
      "export function testGreeter(): boolean {",
      "  const g = new Greeter('Hey');",
      "  return g.greet('world').includes('WORLD') && helperFn(2) === 4;",
      "}",
      "",
    ].join("\n"),
  );

  writeWorkspaceFile(
    "scripts/worker.py",
    [
      "class JobRunner:",
      "    def run_job(self, job_id: str) -> str:",
      '        return f"running:{job_id}:UNIQUE_GREET_NEEDLE"',
      "",
      "def standalone_task(x: int) -> int:",
      "    return x + 1",
      "",
    ].join("\n"),
  );

  // Large file to trigger water-fill truncation and spill behavior
  const largeLines: string[] = [];
  for (let i = 1; i <= 250; i++) {
    largeLines.push(
      `export const BIG_ITEM_${i} = "LARGE_OUTPUT_MARKER_${i}_${"x".repeat(60)}";`,
    );
  }
  writeWorkspaceFile("src/large.ts", largeLines.join("\n") + "\n");

  gitAvailable = initGitRepo(tempRoot);
});

after(() => {
  if (tempRoot && fs.existsSync(tempRoot)) {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
  if (spillDir && fs.existsSync(spillDir)) {
    fs.rmSync(spillDir, { recursive: true, force: true });
  }
});

describe("validateReadOnlyGitCommand", () => {
  it("allows safe read-only git subcommands", () => {
    assert.ok(READ_ONLY_GIT_SUBCOMMANDS.has("status"));
    assert.ok(READ_ONLY_GIT_SUBCOMMANDS.has("log"));
    assert.ok(READ_ONLY_GIT_SUBCOMMANDS.has("diff"));

    const ok1 = validateReadOnlyGitCommand("status --short");
    assert.equal(ok1.ok, true);
    if (ok1.ok) assert.deepEqual(ok1.args, ["status", "--short"]);

    const ok2 = validateReadOnlyGitCommand("log -n 5 --oneline");
    assert.equal(ok2.ok, true);

    const ok3 = validateReadOnlyGitCommand("config --get user.name");
    assert.equal(ok3.ok, true);
  });

  it("rejects mutating commands, destructive flags, and shell injection", () => {
    const cases = [
      "push origin main",
      "reset --hard HEAD~1",
      "clean -fd",
      "branch -D feature",
      "branch -d feature",
      "branch new-branch",
      "tag -d v1.0",
      "checkout main",
      "commit -m nope",
      "config user.name evil",
      "-c core.sshCommand=evil status",
      "status; echo pwn",
      "status | cat",
      "status && rm -rf .",
      "log $(whoami)",
      "status > out.txt",
      "grep -O evil pattern",
      "grep --open-files-in-pager=evil pattern",
      "diff --no-index a.txt b.txt",
    ];
    for (const cmd of cases) {
      const res = validateReadOnlyGitCommand(cmd);
      assert.equal(res.ok, false, `Expected rejection for: ${cmd}`);
    }
  });
});

describe("runBatchSearch", () => {
  it("supports text search, skips lockfiles and gitignored files, and supports outputModes", async () => {
    const res = await runBatchSearch({
      cwd: tempRoot,
      queries: [
        { type: "text", pattern: "UNIQUE_GREET_NEEDLE" },
        {
          type: "text",
          pattern: "UNIQUE_GREET_NEEDLE",
          outputMode: "files_with_matches",
        },
        { type: "text", pattern: "UNIQUE_GREET_NEEDLE", outputMode: "count" },
        { type: "text", pattern: "SECRET_TOKEN" },
      ],
    });

    assert.equal(res.isError, false);
    assert.match(res.text, /src\/app\.ts/);
    assert.match(res.text, /scripts\/worker\.py/);
    assert.doesNotMatch(res.text, /package-lock\.json/);
    assert.doesNotMatch(res.text, /ignored\/hidden\.ts/);
    assert.doesNotMatch(res.text, /notes\.secret\.txt/);
    assert.match(res.text, /src\/app\.ts:\s*1/);
  });

  it("supports regex search with enclosing symbol annotations", async () => {
    const res = await runBatchSearch({
      cwd: tempRoot,
      queries: [
        {
          type: "regex",
          pattern: "UNIQUE_GREET_\\w+",
          enclosing: true,
        },
      ],
    });

    assert.equal(res.isError, false);
    assert.match(res.text, /Greeter\.greet/);
    assert.match(res.text, /JobRunner\.run_job/);
  });

  it("supports symbol definition-first search", async () => {
    const res = await runBatchSearch({
      cwd: tempRoot,
      queries: [{ type: "symbol", pattern: "helperFn" }],
    });

    assert.equal(res.isError, false);
    const defIdx = res.text.indexOf("### Definitions");
    const refIdx = res.text.indexOf("### References");
    assert.ok(defIdx >= 0, "Expected Definitions section");
    assert.ok(refIdx > defIdx, "Expected Definitions before References");
    assert.match(res.text, /src\/app\.ts:L16-L18/);
    assert.match(res.text, /src\/consumer\.ts/);
  });

  it("supports related search finding importers and matching test files", async () => {
    const res = await runBatchSearch({
      cwd: tempRoot,
      queries: [{ type: "related", pattern: "src/app.ts" }],
    });

    assert.equal(res.isError, false);
    assert.match(res.text, /tests\/app\.test\.ts/);
    assert.match(res.text, /src\/consumer\.ts/);
  });

  it("supports glob and fuzzy searches", async () => {
    const res = await runBatchSearch({
      cwd: tempRoot,
      queries: [
        { type: "glob", pattern: "src/*.ts", sortBy: "path" },
        { type: "fuzzy", pattern: "wrkpy" },
      ],
    });

    assert.equal(res.isError, false);
    const appPos = res.text.indexOf("src/app.ts");
    const consumerPos = res.text.indexOf("src/consumer.ts");
    assert.ok(appPos >= 0 && consumerPos > appPos, "Expected path-sorted glob output");
    assert.match(res.text, /scripts\/worker\.py/);
  });

  it("supports safe read-only git queries and rejects unsafe ones", async () => {
    const queries = [
      { type: "git" as const, pattern: "push origin main" },
      { type: "git" as const, pattern: "reset --hard" },
      { type: "git" as const, pattern: "branch -D dev" },
      { type: "git" as const, pattern: "status; echo pwn" },
    ];
    if (gitAvailable) {
      queries.unshift({ type: "git" as const, pattern: "status --short" });
    }

    const res = await runBatchSearch({ cwd: tempRoot, queries });
    assert.match(res.text, /Rejected/i);
    if (gitAvailable) {
      assert.match(res.text, /## Query 1 \[git\] status --short/);
      assert.doesNotMatch(
        res.text.split("## Query 2")[0],
        /Rejected/i,
      );
    }
  });

  it("applies water-fill byte budget truncation and writes a spill artifact", async () => {
    const res = await runBatchSearch(
      {
        cwd: tempRoot,
        maxChars: 900,
        queries: [
          { type: "text", pattern: "LARGE_OUTPUT_MARKER_", maxResults: 200 },
          { type: "text", pattern: "UNIQUE_GREET_NEEDLE" },
        ],
      },
      { spillDir },
    );

    assert.equal(res.isError, false);
    assert.ok(
      Buffer.byteLength(res.text, "utf8") <= 900,
      `Expected <= 900 bytes, got ${Buffer.byteLength(res.text, "utf8")}`,
    );
    assert.match(res.text, /TRUNCATED/);
    assert.match(res.text, /\[Full output saved: .+\]/);
    // Small query should be preserved intact by water-fill
    assert.match(res.text, /src\/app\.ts/);

    const match = res.text.match(/\[Full output saved: (.+)\]/);
    assert.ok(match && fs.existsSync(match[1]), "Expected spill file to exist on disk");
  });
});

describe("runQuickOutline", () => {
  it("extracts outline and skeleton modes", async () => {
    const outlineRes = await runQuickOutline({
      cwd: tempRoot,
      paths: ["src/app.ts", "scripts/worker.py"],
      mode: "outline",
    });
    assert.equal(outlineRes.isError, false);
    assert.match(outlineRes.text, /## Outline: src\/app\.ts/);
    assert.match(outlineRes.text, /Greeter/);
    assert.match(outlineRes.text, /helperFn/);
    assert.match(outlineRes.text, /JobRunner/);

    const skeletonRes = await runQuickOutline({
      cwd: tempRoot,
      paths: ["src/app.ts"],
      mode: "skeleton",
    });
    assert.equal(skeletonRes.isError, false);
    assert.match(skeletonRes.text, /## Skeleton: src\/app\.ts/);
  });
});

describe("runReadSlices", () => {
  it("extracts symbols, lineRanges, and slices", async () => {
    const res = await runReadSlices({
      cwd: tempRoot,
      symbols: ["src/app.ts::Greeter.greet,helperFn"],
      lineRanges: ["src/app.ts:1-5"],
      slices: [{ path: "src/utils.ts", ranges: [[1, 3]] }],
    });

    assert.equal(res.isError, false);
    assert.match(res.text, /## Symbol: src\/app\.ts::Greeter\.greet/);
    assert.match(res.text, /L10:.*greet\(name: string\)/);
    assert.match(res.text, /## Symbol: src\/app\.ts::helperFn/);
    assert.match(res.text, /L16:.*export function helperFn/);
    assert.match(res.text, /L1: import \{ formatName \}/);
    assert.match(res.text, /L1: export function formatName/);
  });

  it("rejects boundary escape paths", async () => {
    const res = await runReadSlices({
      cwd: tempRoot,
      lineRanges: ["../../etc/passwd:1-5"],
    });
    assert.equal(res.isError, true);
    assert.match(res.text, /boundary|escapes/i);
  });

  it("truncates large slices with water-fill budget and writes spill file", async () => {
    const res = await runReadSlices(
      {
        cwd: tempRoot,
        maxChars: 800,
        slices: [
          { path: "src/large.ts", ranges: [[1, 200]] },
          { path: "src/utils.ts", ranges: [[1, 5]] },
        ],
      },
      { spillDir },
    );

    assert.equal(res.isError, false);
    assert.ok(
      Buffer.byteLength(res.text, "utf8") <= 800,
      `Expected <= 800 bytes, got ${Buffer.byteLength(res.text, "utf8")}`,
    );
    assert.match(res.text, /TRUNCATED/);
    assert.match(res.text, /\[Full output saved: .+\]/);
    assert.match(res.text, /formatName/);
  });
});
