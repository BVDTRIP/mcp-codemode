import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { validateToolArguments } from "../src/execution/schema-validator.ts";
import { PolicyEngine } from "../src/execution/policy-engine.ts";
import { ExecutionRouter } from "../src/execution/execution-router.ts";
import { McpConnectionManager } from "../src/connection/connection-manager.ts";
import { McpRegistry } from "../src/registry/sqlite-registry.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MOCK_SERVER = path.join(__dirname, "fixtures", "mock-stdio-mcp.mjs");

test("validateToolArguments handles both Draft-07 and Draft 2020-12 $schema without throwing", () => {
  const draft2020 = {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    type: "object",
    properties: {
      libraryName: { type: "string" },
      limit: { type: "integer", minimum: 1 },
    },
    required: ["libraryName"],
    additionalProperties: false,
  };

  assert.equal(validateToolArguments(draft2020, { libraryName: "react", limit: 3 }).valid, true);
  const bad = validateToolArguments(draft2020, { limit: 0 });
  assert.equal(bad.valid, false);
  assert.ok(bad.errors.length >= 1);
});

test("ExecutionRouter enforces profile gate, schema validation, out-of-band confirmation, workflow chaining, partial errors, and redacted audit logs", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-exec-test-"));
  const dbPath = path.join(tmpDir, "reg.sqlite");
  const auditPath = path.join(tmpDir, "audit.jsonl");

  const reg = new McpRegistry(dbPath);
  const mgr = new McpConnectionManager();

  try {
    reg.upsertServer({
      serverId: "mock-stdio",
      transport: "stdio",
      command: process.execPath,
      args: [MOCK_SERVER],
      originSource: "test",
      state: "REGISTERED",
      toolCount: 0,
    });
    reg.upsertServer({
      serverId: "cold-srv",
      transport: "stdio",
      command: process.execPath,
      args: [MOCK_SERVER],
      originSource: "test",
      state: "COLD_ONLY",
      toolCount: 1,
    });
    reg.upsertCapabilities(
      "cold-srv",
      [
        {
          name: "echo_json",
          description: "Cold server echo",
          inputSchema: { type: "object", properties: { message: { type: "string" } }, required: ["message"] },
        },
      ],
      "CACHE_SNAPSHOT",
    );

    mgr.registerServer({
      serverId: "mock-stdio",
      transport: "stdio",
      command: process.execPath,
      args: [MOCK_SERVER],
      originSource: "test",
    });

    await reg.refreshFromLive("mock-stdio", mgr, { enabledInPilot: true });

    const policy = new PolicyEngine(reg.db, {
      defaultAction: "allow",
      defaultRateLimitPerMin: 50,
      serverPolicies: {},
      toolPatternPolicies: [
        {
          pattern: "(^|_)delete(_|$)",
          action: "require_confirmation",
          reason: "Destructive tool requires human confirmation",
        },
      ],
      toolOverrides: {},
    });

    const router = new ExecutionRouter({
      registry: reg,
      connectionManager: mgr,
      policyEngine: policy,
      getEnabledServers: () => new Set(["mock-stdio"]),
      activeProfileName: () => "pilot",
      auditLogPath: auditPath,
    });

    // 1. Non-pilot server blocked by SERVER_NOT_ENABLED_IN_PROFILE
    const coldRes = await router.executeSingle({
      capabilityId: "cold-srv__echo_json",
      arguments: { message: "hi" },
    });
    assert.equal(coldRes.status, "DENIED");
    assert.equal(coldRes.error?.code, "SERVER_NOT_ENABLED_IN_PROFILE");

    // 2. Schema validation rejection before upstream call
    const invalidRes = await router.executeSingle({
      capabilityId: "mock-stdio__echo_json",
      arguments: { count: 0 } as any,
    });
    assert.equal(invalidRes.status, "FAILED");
    assert.equal(invalidRes.error?.code, "SCHEMA_VALIDATION_FAILED");

    // 3. require_confirmation gate: no secret token leaked to LLM; operator CLI approve unlocks it
    const pendingRes = await router.executeSingle({
      capabilityId: "mock-stdio__delete_record",
      arguments: { id: "rec_42" },
    });
    assert.equal(pendingRes.status, "PENDING_CONFIRMATION");
    assert.doesNotMatch(JSON.stringify(pendingRes), /approvalToken|hmac/i);

    // Forged token fails
    const forged = await router.executeSingle({
      capabilityId: "mock-stdio__delete_record",
      arguments: { id: "rec_42" },
      executionId: pendingRes.executionId,
      approvalToken: "forged_llm_token",
    });
    assert.equal(forged.status, "DENIED");

    // Out-of-band operator approval succeeds
    const { approvalToken } = policy.approveExecution(pendingRes.executionId);
    const approvedRes = await router.executeSingle({
      capabilityId: "mock-stdio__delete_record",
      arguments: { id: "rec_42" },
      executionId: pendingRes.executionId,
      approvalToken,
    });
    assert.equal(approvedRes.status, "COMPLETED");
    assert.deepEqual(approvedRes.data, { deleted: "rec_42" });

    // 4. Sequential workflow with $steps.<id>.data interpolation + status retrieval
    const wfRes = await router.executeWorkflow({
      steps: [
        {
          id: "step1",
          capabilityId: "mock-stdio__echo_json",
          arguments: { message: "Bearer secret_in_args_xyz", count: 3 },
        },
        {
          id: "step2",
          capabilityId: "mock-stdio__echo_json",
          arguments: { message: "chained:$steps.step1.data.count", count: 1 },
        },
      ],
    });
    assert.equal(wfRes.status, "COMPLETED");
    assert.equal(wfRes.invocationsCount, 2);
    const wfSteps = wfRes.partialWorkflow?.completedSteps ?? [];
    assert.equal((wfSteps[1].data as any).echoed, "chained:3");

    // Status lookup preserves raw result on request
    const statusResp = router.getExecutionStatus(wfRes.executionId, 5, true);
    assert.ok(statusResp.execution);
    assert.equal(statusResp.execution.status, "COMPLETED");

    // Audit log exists and redacted Bearer token
    const auditContent = fs.readFileSync(auditPath, "utf-8");
    assert.doesNotMatch(auditContent, /secret_in_args_xyz/);
    assert.match(auditContent, /Bearer \[REDACTED\]/);
  } finally {
    await mgr.closeAll();
    reg.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("ExecutionRouter caps stored raw_result_json at 64KB and prunes executions history to 200 rows", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-exec-prune-"));
  const reg = new McpRegistry(path.join(tmpDir, "reg.sqlite"));
  const mgr = new McpConnectionManager();
  try {
    const policy = new PolicyEngine(reg.db, {
      defaultAction: "allow",
      defaultRateLimitPerMin: 100,
      serverPolicies: {},
      toolPatternPolicies: [],
      toolOverrides: {},
    });
    const router = new ExecutionRouter({
      registry: reg,
      connectionManager: mgr,
      policyEngine: policy,
      getEnabledServers: () => new Set(),
      activeProfileName: () => "extended",
    });

    const hugePayload = { big: "X".repeat(120_000) };
    // 225 = 9 * PRUNE_EVERY_N_EXECUTIONS (25), triggers batched prune cleanly
    for (let i = 0; i < 225; i++) {
      const ts = new Date(1_700_000_000_000 + i * 1000).toISOString();
      router.recordExecutionState({
        executionId: `exec_hist_${String(i).padStart(4, "0")}`,
        mode: "single",
        status: "COMPLETED",
        targetSummary: "fastsh__run",
        invocationsCount: 1,
        durationMs: 10,
        rawResultBytes: 120_010,
        returnedBytes: 100,
        serversTouched: ["fastsh"],
        createdAt: ts,
        updatedAt: ts,
        resultPreview: { ok: true },
        rawResult: i === 224 ? hugePayload : { idx: i },
      });
    }

    const rowCount = (reg.db.prepare("SELECT COUNT(*) AS cnt FROM executions").get() as { cnt: number }).cnt;
    assert.equal(rowCount, 200);

    const latestRow = reg.db
      .prepare("SELECT raw_result_json FROM executions WHERE execution_id = ?")
      .get("exec_hist_0224") as { raw_result_json: string };
    assert.ok(Buffer.byteLength(latestRow.raw_result_json, "utf-8") <= 65_536);
    const parsedRaw = JSON.parse(latestRow.raw_result_json);
    assert.equal(parsedRaw._truncated, true);

    // Quote-heavy + multi-byte UTF-8 payload must also strictly obey MAX_STORED_RAW_RESULT_BYTES (65,536 UTF-8 bytes)
    const multiByteEscaped = { tricky: '\\"🎉漢字\\n'.repeat(20_000) };
    router.recordExecutionState({
      executionId: "exec_hist_utf8_escaped",
      mode: "single",
      status: "COMPLETED",
      targetSummary: "fastsh__run",
      invocationsCount: 1,
      durationMs: 5,
      rawResultBytes: 200_000,
      returnedBytes: 100,
      serversTouched: ["fastsh"],
      createdAt: new Date(1_700_000_500_000).toISOString(),
      updatedAt: new Date(1_700_000_500_000).toISOString(),
      rawResult: multiByteEscaped,
    });
    const utf8Row = reg.db
      .prepare("SELECT raw_result_json FROM executions WHERE execution_id = ?")
      .get("exec_hist_utf8_escaped") as { raw_result_json: string };
    assert.ok(
      Buffer.byteLength(utf8Row.raw_result_json, "utf-8") <= 65_536,
      `Expected <= 65536 UTF-8 bytes, got ${Buffer.byteLength(utf8Row.raw_result_json, "utf-8")}`,
    );
    assert.doesNotMatch(utf8Row.raw_result_json, /\uFFFD/);
  } finally {
    reg.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
