import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { McpRegistry } from "../src/registry/sqlite-registry.ts";
import { SnippetStore } from "../src/snippets/snippet-store.ts";
import { OperationalMemory } from "../src/memory/operational-memory.ts";
import { PolicyEngine } from "../src/execution/policy-engine.ts";
import { ExecutionRouter } from "../src/execution/execution-router.ts";
import { VerificationEngine } from "../src/verification/verification-engine.ts";

function createTestEnv(t: test.TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-p9-verify-"));
  const registry = new McpRegistry(path.join(dir, "registry.sqlite"));
  const snippetStore = new SnippetStore(registry.db);
  const memory = new OperationalMemory(
    registry.db,
    snippetStore,
    () => registry.getCapabilityRevision(),
  );
  const verificationEngine = new VerificationEngine(registry.db);
  t.after(() => {
    registry.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, registry, snippetStore, memory, verificationEngine };
}

test("tool without registered verifier or assertions returns explicit unverified even when toolResponse.ok === true", async (t) => {
  const { verificationEngine } = createTestEnv(t);

  const report = await verificationEngine.verify({
    executionId: "exec_unverified_1",
    capabilityId: "demo__ping",
    serverId: "demo",
    arguments: { message: "hello" },
    toolResponse: { ok: true, data: { pong: true }, text: "pong" },
  });

  assert.equal(report.verificationStatus, "unverified");
  assert.equal(report.assertions.length, 0);
  assert.ok(report.checkedAt);
  assert.ok(report.stages.requested);
  assert.ok(report.stages.dispatched);
  assert.ok(report.stages.toolResponse);
  assert.ok(report.stages.stateChange);
  assert.equal(report.stages.verifiedOutcome.status, "unverified");

  const stored = verificationEngine.getVerificationRecord("exec_unverified_1");
  assert.ok(stored);
  assert.equal(stored.verificationStatus, "unverified");
});

test("file verifier reads back modified file and returns verified with sha256 on match, failed with diff on mismatch", async (t) => {
  const { dir, verificationEngine } = createTestEnv(t);
  const targetFile = path.join(dir, "output.txt");
  const expectedContent = "hello verified world\n";
  fs.writeFileSync(targetFile, expectedContent, "utf-8");
  const expectedSha256 = crypto.createHash("sha256").update(expectedContent, "utf-8").digest("hex");

  const passReport = await verificationEngine.verify({
    executionId: "exec_file_pass",
    capabilityId: "fs__write_file",
    serverId: "fs",
    arguments: { path: targetFile },
    toolResponse: { ok: true, data: { written: true } },
    verifierHints: {
      verifierId: "file-verifier",
      filePath: targetFile,
      expectedContent,
    },
  });

  assert.equal(passReport.verificationStatus, "verified");
  assert.equal(passReport.verifierId, "file-verifier");
  assert.equal(passReport.evidence.sha256, expectedSha256);
  assert.equal(passReport.evidence.path, targetFile);
  assert.equal(passReport.stages.verifiedOutcome.status, "verified");

  // Mutate file so it mismatches expectation
  fs.writeFileSync(targetFile, "unexpected drift content\n", "utf-8");
  const failReport = await verificationEngine.verify({
    executionId: "exec_file_fail",
    capabilityId: "fs__write_file",
    serverId: "fs",
    arguments: { path: targetFile },
    toolResponse: { ok: true, data: { written: true } },
    verifierHints: {
      verifierId: "file-verifier",
      filePath: targetFile,
      expectedContent,
    },
  });

  assert.equal(failReport.verificationStatus, "failed");
  assert.equal(failReport.verifierId, "file-verifier");
  assert.ok(failReport.evidence.diff);
  assert.equal(failReport.evidence.expectedSha256, expectedSha256);
  assert.notEqual(failReport.evidence.actualSha256, expectedSha256);
});

test("assertion verifier detects partial result and persists all 5 stages in verification_records", async (t) => {
  const { registry, verificationEngine } = createTestEnv(t);

  const report = await verificationEngine.verify({
    executionId: "exec_assert_partial",
    capabilityId: "api__list_items",
    serverId: "api",
    arguments: { query: "abc" },
    toolResponse: {
      ok: true,
      data: {
        status: "ok",
        token: "" + "",
        items: ["one"],
        summary: "done",
      },
    },
    assertions: [
      { path: "status", op: "equals", expected: "ok" },
      { path: "summary", op: "notEmpty" },
      { path: "items", op: "exists" },
      { path: "items", op: "countGte", expected: 3 },
      { path: "summary", op: "contains", expected: "never-present" },
    ],
  });

  assert.equal(report.verificationStatus, "partial");
  assert.equal(report.verifierId, "assertion-verifier");
  assert.equal(report.assertions.length, 5);
  assert.equal(report.assertions.filter((a) => a.passed).length, 3);
  assert.equal(report.assertions.filter((a) => !a.passed).length, 2);

  // Verify secret redaction in persisted record
  const rawRow = registry.db
    .prepare("SELECT * FROM verification_records WHERE execution_id = ?")
    .get("exec_assert_partial") as Record<string, unknown> | undefined;
  assert.ok(rawRow);
  assert.equal(rawRow.verification_status, "partial");
  const stagesStr = String(rawRow.stages_json);
  assert.ok(!stagesStr.includes("" + ""), "evidence/stages must redact secrets");

  const stored = verificationEngine.getVerificationRecord("exec_assert_partial");
  assert.ok(stored);
  assert.ok(stored.stages.requested);
  assert.ok(stored.stages.dispatched);
  assert.ok(stored.stages.toolResponse);
  assert.ok(stored.stages.stateChange);
  assert.ok(stored.stages.verifiedOutcome);
});

test("verified execution feeds evidence into OperationalMemory.promoteTrustState for candidate -> validated", async (t) => {
  const { memory, verificationEngine } = createTestEnv(t);

  const snip = memory.recordSnippet({
    name: "verified snippet",
    description: "snippet verified by P9 engine",
    code: "async () => { const a = await mcp.srv.read({}); return a; }",
    requiredServers: ["srv"],
    tags: ["verified"],
    source: "auto",
  });
  memory.recordSnippetRun(snip.id, true, 15);
  memory.promoteTrustState("snippet", snip.id, "candidate", { reason: "initial run" });
  assert.equal(memory.getSnippet(snip.id)?.trustState, "candidate");

  const report = await verificationEngine.verify({
    executionId: "exec_trust_feed",
    capabilityId: "srv__read",
    serverId: "srv",
    arguments: {},
    toolResponse: { ok: true, data: { rows: [1, 2] } },
    assertions: [{ path: "rows", op: "countGte", expected: 2 }],
  });
  assert.equal(report.verificationStatus, "verified");

  memory.promoteTrustState("snippet", snip.id, "validated", {
    verifiedExecutions: 1,
    lastVerificationStatus: report.verificationStatus,
    reason: `verified by ${report.verifierId ?? "engine"}`,
  });
  assert.equal(memory.getSnippet(snip.id)?.trustState, "validated");
});

test("CODEMODE_ENABLE_P9=false disables verification cleanly in ExecutionRouter", async (t) => {
  const { registry, memory, verificationEngine } = createTestEnv(t);
  registry.upsertServer({
    serverId: "mock",
    transport: "stdio",
    originSource: "test",
    state: "CONNECTED",
    toolCount: 1,
  });
  registry.upsertCapabilities(
    "mock",
    [
      {
        name: "echo",
        description: "echo input",
        inputSchema: { type: "object", properties: { msg: { type: "string" } } },
      },
    ],
    "LIVE_MCP",
  );

  const mockConnMgr = {
    callTool: async (_serverId: string, _toolName: string, args: Record<string, unknown>) => ({
      content: [{ type: "text", text: JSON.stringify({ echoed: args.msg ?? "ok" }) }],
      isError: false,
    }),
  } as any;

  const router = new ExecutionRouter({
    registry,
    connectionManager: mockConnMgr,
    policyEngine: new PolicyEngine(registry.db, {
      defaultAction: "allow",
      defaultRateLimitPerMin: 600,
      serverPolicies: {},
      toolPatternPolicies: [],
      toolOverrides: {},
    }),
    getEnabledServers: () => new Set(["mock"]),
    activeProfileName: () => "test",
    operationalMemory: memory,
    verificationEngine,
  });

  const prev = process.env.CODEMODE_ENABLE_P9;
  t.after(() => {
    if (prev === undefined) delete process.env.CODEMODE_ENABLE_P9;
    else process.env.CODEMODE_ENABLE_P9 = prev;
  });

  // Enabled by default
  delete process.env.CODEMODE_ENABLE_P9;
  const enabledResp = await router.executeSingle({
    capabilityId: "mock__echo",
    arguments: { msg: "hi" },
    verify: { assertions: [{ path: "echoed", op: "equals", expected: "hi" }] },
  });
  assert.equal(enabledResp.status, "COMPLETED");
  assert.ok(enabledResp.verification);
  assert.equal(enabledResp.verification.verificationStatus, "verified");

  // Disabled via env flag
  process.env.CODEMODE_ENABLE_P9 = "false";
  const disabledResp = await router.executeSingle({
    capabilityId: "mock__echo",
    arguments: { msg: "bye" },
    verify: { assertions: [{ path: "echoed", op: "equals", expected: "bye" }] },
  });
  assert.equal(disabledResp.status, "COMPLETED");
  assert.equal(disabledResp.verification, undefined);
});

test("api-verifier blocks SSRF targets (loopback, private, link-local, non-http)", async (t) => {
  const { verificationEngine } = createTestEnv(t);
  const blockedUrls = [
    "http://127.0.0.1:8080/health",
    "http://localhost/admin",
    "http://[::1]:3000/status",
    "http://169.254.169.254/latest/meta-data/",
    "http://10.0.0.1/internal",
    "http://172.16.0.5/internal",
    "http://192.168.1.1/router",
    "http://0.0.0.0:9000/",
    "file:///etc/passwd",
  ];
  for (const apiUrl of blockedUrls) {
    const report = await verificationEngine.verify({
      executionId: `exec_ssrf_${crypto.randomUUID().slice(0, 8)}`,
      toolResponse: { ok: true, data: {} },
      verifierHints: { verifierId: "api-verifier", apiUrl },
    });
    assert.equal(report.verificationStatus, "failed", `Expected SSRF block for ${apiUrl}`);
    assert.ok(report.evidence.reason);
  }
});

test("file-verifier rejects directories and paths outside allowedRoots", async (t) => {
  const { dir, registry } = createTestEnv(t);
  const rootDir = path.join(dir, "allowed");
  const outsideDir = path.join(dir, "outside");
  fs.mkdirSync(rootDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  const outsideFile = path.join(outsideDir, "secret.txt");
  fs.writeFileSync(outsideFile, "secret", "utf-8");

  const engine = new VerificationEngine(registry.db, { allowedRoots: [rootDir] });

  const outsideReport = await engine.verify({
    executionId: "exec_file_outside",
    toolResponse: { ok: true },
    verifierHints: { verifierId: "file-verifier", filePath: outsideFile },
  });
  assert.equal(outsideReport.verificationStatus, "failed");
  assert.match(String(outsideReport.evidence.reason), /allowedRoots/);

  const dirReport = await engine.verify({
    executionId: "exec_file_dir",
    toolResponse: { ok: true },
    verifierHints: { verifierId: "file-verifier", filePath: rootDir },
  });
  assert.equal(dirReport.verificationStatus, "failed");
  assert.match(String(dirReport.evidence.reason), /regular file/);
});

test("db-verifier rejects semicolons and dangerous SQL functions, and caps returned rows", async (t) => {
  const { registry, verificationEngine } = createTestEnv(t);
  registry.db.exec("CREATE TABLE p9_rows (id INTEGER PRIMARY KEY);");
  const insert = registry.db.prepare("INSERT INTO p9_rows (id) VALUES (?);");
  for (let i = 1; i <= 1050; i++) insert.run(i);

  const badQueries = [
    "SELECT 1; SELECT 2",
    "SELECT 1;",
    "SELECT load_extension('evil')",
    "SELECT randomblob(1000)",
    "SELECT zeroblob(1000)",
  ];
  for (const dbQuery of badQueries) {
    const report = await verificationEngine.verify({
      executionId: `exec_db_bad_${crypto.randomUUID().slice(0, 8)}`,
      toolResponse: { ok: true },
      verifierHints: { verifierId: "db-verifier", dbQuery },
    });
    assert.equal(report.verificationStatus, "failed", `Expected rejection for: ${dbQuery}`);
  }

  const capped = await verificationEngine.verify({
    executionId: "exec_db_capped",
    toolResponse: { ok: true },
    verifierHints: { verifierId: "db-verifier", dbQuery: "SELECT id FROM p9_rows" },
  });
  assert.equal(capped.verificationStatus, "verified");
  assert.equal(capped.evidence.rowCount, 1000);
  assert.equal(capped.evidence.truncated, true);
});

test("assertion-verifier rejects prototype-pollution keys in dot paths", async (t) => {
  const { verificationEngine } = createTestEnv(t);
  const report = await verificationEngine.verify({
    executionId: "exec_proto_guard",
    toolResponse: { ok: true, data: { safe: "yes" } },
    assertions: [
      { path: "__proto__.polluted", op: "exists" },
      { path: "constructor.prototype", op: "exists" },
      { path: "toString", op: "exists" },
    ],
  });
  assert.equal(report.verificationStatus, "failed");
  assert.ok(report.assertions.every((a) => !a.passed));
});
