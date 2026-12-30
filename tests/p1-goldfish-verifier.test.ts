import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { McpRegistry } from "../src/registry/sqlite-registry.ts";
import {
  VerificationEngine,
  createGoldfishPostWriteVerifier,
} from "../src/verification/verification-engine.ts";
import { CODEMODE_EXPOSED_TOOLS } from "../src/mcp-gateway/codemode-mcp-server.ts";

function createTestEnv(t: test.TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-p1-goldfish-"));
  const workDir = path.join(dir, "workspace");
  fs.mkdirSync(workDir, { recursive: true });
  const registry = new McpRegistry(path.join(dir, "registry.sqlite"));
  const verificationEngine = new VerificationEngine(registry.db);
  t.after(() => {
    registry.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, workDir, registry, verificationEngine };
}

test("goldfish verifier verifies existing edited file with SHA-256, byte size, and UTF-8 validity", async (t) => {
  const { workDir, verificationEngine } = createTestEnv(t);
  const content = "export const answer = 42;\n";
  const filePath = path.join(workDir, "a.ts");
  fs.writeFileSync(filePath, content, "utf-8");
  const expectedSha256 = crypto.createHash("sha256").update(content, "utf-8").digest("hex");

  const report = await verificationEngine.verify({
    executionId: "exec_goldfish_ok_1",
    policy: "goldfish",
    capabilityId: "codeops__apply_edits",
    serverId: "codeops",
    arguments: {
      cwd: workDir,
      edits: [{ path: "a.ts", hunks: [{ target: "1", replacement: "42" }] }],
    },
    toolResponse: { ok: true, data: { applied: true } },
  });

  assert.equal(report.verificationStatus, "verified");
  assert.equal(report.verifierId, "goldfish-post-write-verifier");
  assert.equal(report.stages.verifiedOutcome.status, "verified");

  const files = report.evidence.files as Array<Record<string, unknown>>;
  assert.ok(Array.isArray(files));
  assert.equal(files.length, 1);
  assert.equal(files[0].path, "a.ts");
  assert.equal(files[0].exists, true);
  assert.equal(files[0].nonEmpty, true);
  assert.equal(files[0].utf8Valid, true);
  assert.equal(files[0].bytes, Buffer.byteLength(content, "utf-8"));
  assert.equal(files[0].sha256, expectedSha256);
  assert.equal(report.evidence.gitChecked, false);

  const stored = verificationEngine.getVerificationRecord("exec_goldfish_ok_1");
  assert.ok(stored);
  assert.equal(stored.verificationStatus, "verified");
});

test("goldfish verifier supports arguments.path and runs read-only git status --short when .git exists", async (t) => {
  const { workDir, verificationEngine } = createTestEnv(t);
  execFileSync("git", ["init"], { cwd: workDir, stdio: "ignore" });
  const content = "hello goldfish git repo\n";
  fs.writeFileSync(path.join(workDir, "notes.txt"), content, "utf-8");

  const report = await verificationEngine.verify({
    executionId: "exec_goldfish_git_1",
    policy: "goldfish",
    capabilityId: "fs__write_file",
    serverId: "fs",
    arguments: {
      cwd: workDir,
      path: "notes.txt",
    },
    toolResponse: { ok: true },
  });

  assert.equal(report.verificationStatus, "verified");
  assert.equal(report.evidence.gitChecked, true);
  assert.equal(report.evidence.gitClean, false);
  const gitStatus = String(report.evidence.gitStatus ?? "");
  assert.match(gitStatus, /\?\?\s+notes\.txt/);
});

test("goldfish verifier returns failed with assertion message when target file is missing on disk", async (t) => {
  const { workDir, verificationEngine } = createTestEnv(t);

  const report = await verificationEngine.verify({
    executionId: "exec_goldfish_missing_1",
    policy: "goldfish",
    capabilityId: "codeops__apply_edits",
    serverId: "codeops",
    arguments: {
      cwd: workDir,
      edits: [{ path: "missing.ts" }],
    },
    toolResponse: { ok: true },
  });

  assert.equal(report.verificationStatus, "failed");
  assert.ok(report.assertions.length >= 1);
  assert.equal(report.assertions[0].passed, false);
  assert.match(String(report.assertions[0].message ?? ""), /does not exist|missing/i);
});

test("goldfish verifier fails on empty file and invalid UTF-8 file", async (t) => {
  const { workDir, verificationEngine } = createTestEnv(t);
  fs.writeFileSync(path.join(workDir, "empty.ts"), "");
  fs.writeFileSync(path.join(workDir, "bad-utf8.bin"), Buffer.from([0xff, 0xfe, 0xfd]));

  const emptyReport = await verificationEngine.verify({
    executionId: "exec_goldfish_empty_1",
    policy: "goldfish",
    capabilityId: "fs__write_file",
    arguments: { cwd: workDir, path: "empty.ts" },
    toolResponse: { ok: true },
  });
  assert.equal(emptyReport.verificationStatus, "failed");
  assert.ok(emptyReport.assertions.some((a) => !a.passed && /empty/i.test(a.message ?? "")));

  const utf8Report = await verificationEngine.verify({
    executionId: "exec_goldfish_utf8_1",
    policy: "goldfish",
    capabilityId: "fs__write_file",
    arguments: { cwd: workDir, path: "bad-utf8.bin" },
    toolResponse: { ok: true },
  });
  assert.equal(utf8Report.verificationStatus, "failed");
  assert.ok(utf8Report.assertions.some((a) => !a.passed && /utf-8/i.test(a.message ?? "")));
});

test("goldfish verifier skips checks and returns failed without spawning git when toolResponse failed", async (t) => {
  const { workDir, verificationEngine } = createTestEnv(t);
  execFileSync("git", ["init"], { cwd: workDir, stdio: "ignore" });
  fs.writeFileSync(path.join(workDir, "a.ts"), "export const x = 1;\n", "utf-8");

  const ctx = {
    executionId: "exec_goldfish_tool_err_1",
    policy: "goldfish" as const,
    capabilityId: "codeops__apply_edits",
    serverId: "codeops",
    arguments: { cwd: workDir, edits: [{ path: "a.ts" }] },
    toolResponse: { ok: false, isError: true, text: "Edit failed" },
  };

  const verifier = createGoldfishPostWriteVerifier();
  assert.equal(verifier.canVerify(ctx), false);

  const report = await verificationEngine.verify(ctx);
  assert.equal(report.verificationStatus, "failed");
  assert.equal(report.evidence.skipped, true);
  assert.equal(report.evidence.gitChecked, false);
});

test("goldfish verifier rejects path escape (../outside.txt) cleanly without reading outside file", async (t) => {
  const { dir, workDir, verificationEngine } = createTestEnv(t);
  fs.writeFileSync(path.join(dir, "outside.txt"), "top secret outside workspace\n", "utf-8");

  const report = await verificationEngine.verify({
    executionId: "exec_goldfish_escape_1",
    policy: "goldfish",
    capabilityId: "codeops__apply_edits",
    serverId: "codeops",
    arguments: {
      cwd: workDir,
      edits: [{ path: "../outside.txt" }],
    },
    toolResponse: { ok: true },
  });

  assert.equal(report.verificationStatus, "failed");
  assert.equal(report.evidence.gitChecked, false);
  const files = report.evidence.files as Array<Record<string, unknown>>;
  assert.ok(Array.isArray(files));
  assert.equal(files[0].sha256, undefined);
  assert.ok(report.assertions.some((a) => !a.passed && /escape|outside/i.test(a.message ?? "")));
});

test("goldfish verifier returns partial when one file passes and another is missing", async (t) => {
  const { workDir, verificationEngine } = createTestEnv(t);
  fs.writeFileSync(path.join(workDir, "good.ts"), "export const ok = true;\n", "utf-8");

  const report = await verificationEngine.verify({
    executionId: "exec_goldfish_partial_1",
    policy: "goldfish",
    capabilityId: "codeops__apply_edits",
    arguments: {
      cwd: workDir,
      edits: [{ path: "good.ts" }, { path: "missing.ts" }],
    },
    toolResponse: { ok: true },
  });

  assert.equal(report.verificationStatus, "partial");
  const files = report.evidence.files as Array<Record<string, unknown>>;
  assert.equal(files.length, 2);
});

test("goldfish verifier rejects symlink/junction escape outside allowedRoots when cwd is omitted", async (t) => {
  const { dir, workDir, registry } = createTestEnv(t);
  const outsideDir = path.join(dir, "outside-secret");
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.writeFileSync(path.join(outsideDir, "secret.txt"), "top secret outside allowedRoots\n", "utf-8");

  const linkDir = path.join(workDir, "linked-outside");
  fs.symlinkSync(outsideDir, linkDir, process.platform === "win32" ? "junction" : "dir");

  const restrictedEngine = new VerificationEngine(registry.db, { allowedRoots: [workDir] });
  const report = await restrictedEngine.verify({
    executionId: "exec_goldfish_symlink_allowedroots_1",
    policy: "goldfish",
    capabilityId: "fs__write_file",
    serverId: "fs",
    arguments: {
      path: path.join(linkDir, "secret.txt"),
    },
    toolResponse: { ok: true },
  });

  assert.equal(report.verificationStatus, "failed");
  const files = report.evidence.files as Array<Record<string, unknown>>;
  assert.ok(Array.isArray(files));
  assert.equal(files[0].sha256, undefined);
  assert.ok(report.assertions.some((a) => !a.passed && /symlink|escape|outside/i.test(a.message ?? "")));
});

test("CODEMODE_EXPOSED_TOOLS execute schema exposes goldfish in verify.policy enum", () => {
  const executeTool = CODEMODE_EXPOSED_TOOLS.find((tool) => tool.name === "execute");
  assert.ok(executeTool);
  const verifyProp = (executeTool.inputSchema.properties as Record<string, unknown>).verify as {
    properties: { policy: { enum: string[] } };
  };
  assert.ok(verifyProp.properties.policy.enum.includes("goldfish"));
});
