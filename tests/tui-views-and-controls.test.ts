import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const views = ["workspace", "capabilities", "routing", "executions", "trace", "context", "servers", "diagnostics", "audit"] as const;

test("interactive TUI fails before opening a database when redirected", () => {
  const result = spawnSync(process.execPath, ["bin/mcp-codemode.mjs", "tui"], { encoding: "utf8", timeout: 10_000 });
  assert.equal(result.status, 2, result.stderr);
  assert.equal(JSON.parse(result.stderr).error.code, "TUI_REQUIRES_TTY");
});

test("deterministic ANSI-free snapshots cover all nine views using SQLite", async () => {
  const dir = mkdtempSync(join(tmpdir(), "codemode-tui-"));
  try {
    const { createGatewayRuntime } = await import("../src/mcp-gateway/cli-runtime.ts");
    const { createTuiSource } = await import("../src/tui/views.ts");
    const { captureSnapshot } = await import("../src/tui/app.ts");
    const db = join(dir, "registry.sqlite");
    const runtime = await createGatewayRuntime({ dbPath: db, autoImportGemini: false, autoImportCodex: false });
    try {
      const source = createTuiSource(runtime);
      for (const view of views) {
        const snapshot = await captureSnapshot(source, view, 100, 25);
        assert.match(snapshot, new RegExp(view.toUpperCase()));
        assert.doesNotMatch(snapshot, /\x1b/);
      }
    } finally { await runtime.close(); }
    const result = spawnSync(process.execPath, ["bin/mcp-codemode.mjs", "tui", "--snapshot", "--view", "trace", "--db", db], { encoding: "utf8", timeout: 10_000 });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /TRACE/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("renderer clips wide graphemes, sanitizes controls and diffs unchanged frames", async () => {
  const { ScreenBuffer, layoutFor, clipText } = await import("../src/tui/screen-buffer.ts");
  assert.equal(clipText("A界B", 3), "A界");
  assert.equal(clipText("A\x1b]52;c;payload\x07B\u202e", 10), "AB");
  assert.deepEqual([140, 100, 76].map(layoutFor), ["wide", "split", "stacked"]);
  const frame = new ScreenBuffer(20, 2);
  frame.setLine(0, "hello");
  assert.match(frame.diff(), /hello/);
  assert.equal(frame.diff(frame), "");
  const next = new ScreenBuffer(20, 2);
  next.setLine(1, "world");
  assert.match(next.diff(frame), /\x1b\[1;1H\x1b\[2K/);
  assert.match(next.diff(frame), /world/);
});

test("keyboard handles split Windows VT sequences without treating arrows as quit", async () => {
  const { createKeyParser } = await import("../src/tui/keymap.ts");
  const parse = createKeyParser();
  assert.deepEqual(parse("\x1b["), []);
  assert.deepEqual(parse("A\x1b[6~q\x03"), ["up", "pageDown", "q", "ctrlC"]);
});
