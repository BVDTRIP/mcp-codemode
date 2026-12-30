import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  DEFAULT_SPILL_MAX_BYTES,
  DEFAULT_SPILL_MAX_FILES,
  DEFAULT_SPILL_TTL_MS,
  rotateSpillDirectory,
  writePrivateSpillArtifact,
} from "../src/execution/spill-manager.ts";

test("exports expected default spill limits", () => {
  assert.equal(DEFAULT_SPILL_MAX_BYTES, 2 * 1024 * 1024);
  assert.equal(DEFAULT_SPILL_MAX_FILES, 40);
  assert.equal(DEFAULT_SPILL_TTL_MS, 24 * 60 * 60 * 1000);
});

test("writePrivateSpillArtifact redacts secrets and caps oversized payloads", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codemode-spill-mgr-"));
  const spillDir = path.join(root, "spills");
  try {
    const res = writePrivateSpillArtifact(
      "code_abc123",
      {
        apiKey: "" + "",
        body: "x".repeat(5000),
      },
      { spillDir, maxBytes: 1024 },
    );
    assert.ok(res);
    assert.equal(res.capped, true);
    assert.ok(res.writtenBytes <= 1024 + 256);
    const written = fs.readFileSync(res.spillPath, "utf-8");
    assert.equal(written.includes("" + ""), false);
    assert.ok(written.includes("spill capped"));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("rotateSpillDirectory evicts expired files and enforces maxFiles without deleting keepFileName or foreign files", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codemode-spill-rot-"));
  const spillDir = path.join(root, "spills");
  fs.mkdirSync(spillDir, { recursive: true });
  try {
    const now = Date.now();
    const oldTs = now - 48 * 60 * 60 * 1000;
    const files = [
      { name: "spill-1000-code_1.json", mtimeMs: oldTs },
      { name: "spill-2000-code_2.json", mtimeMs: now - 5000 },
      { name: "spill-3000-code_3.json", mtimeMs: now - 4000 },
      { name: "spill-4000-code_4.json", mtimeMs: now - 3000 },
      { name: "spill-5000-code_5.json", mtimeMs: now - 2000 },
      { name: "notes.txt", mtimeMs: oldTs },
    ];
    for (const f of files) {
      const fp = path.join(spillDir, f.name);
      fs.writeFileSync(fp, "{}", "utf-8");
      const sec = f.mtimeMs / 1000;
      fs.utimesSync(fp, sec, sec);
    }

    const removed = rotateSpillDirectory(spillDir, "spill-5000-code_5.json", {
      nowMs: now,
      maxFiles: 2,
      ttlMs: 24 * 60 * 60 * 1000,
    });

    assert.equal(removed, 3);
    const remaining = fs.readdirSync(spillDir).sort();
    assert.deepEqual(remaining, [
      "notes.txt",
      "spill-4000-code_4.json",
      "spill-5000-code_5.json",
    ]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("writePrivateSpillArtifact rejects symlinked spill directory escaping parent", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codemode-spill-sym-"));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "codemode-spill-outside-"));
  const spillDir = path.join(root, "spills");
  try {
    try {
      fs.symlinkSync(outside, spillDir, "junction");
    } catch {
      // Skip if platform disallows symlink/junction creation
      return;
    }
    const res = writePrivateSpillArtifact("code_escape", { ok: true }, { spillDir });
    assert.equal(res, undefined);
    assert.equal(fs.readdirSync(outside).length, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});
