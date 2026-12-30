import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpRegistry } from "../src/registry/sqlite-registry.ts";
import { McpConnectionManager } from "../src/connection/connection-manager.ts";
import { PolicyEngine, type PolicyConfig } from "../src/execution/policy-engine.ts";
import { ExecutionRouter, MAX_STORED_RAW_RESULT_BYTES } from "../src/execution/execution-router.ts";
import { CapabilityDiscoveryEngine } from "../src/discovery/discovery-engine.ts";
import { startHttpCodeModeServer } from "../src/mcp-gateway/http-server.ts";
import type { GatewayRuntime } from "../src/mcp-gateway/cli-runtime.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MOCK_SERVER = path.join(__dirname, "fixtures", "mock-stdio-mcp.mjs");

const TEST_POLICY: PolicyConfig = {
  defaultAction: "allow",
  defaultRateLimitPerMin: 100,
  serverPolicies: {},
  toolPatternPolicies: [
    {
      pattern: "(^|_)delete(_|$)",
      action: "require_confirmation",
      reason: "Destructive tool requires human confirmation",
    },
  ],
  toolOverrides: {},
};

function makeMinimalRuntime(tmpDir: string, policyConfig: PolicyConfig = TEST_POLICY): {
  registry: McpRegistry;
  connectionManager: McpConnectionManager;
  policyEngine: PolicyEngine;
  router: ExecutionRouter;
  runtime: GatewayRuntime;
} {
  const registry = new McpRegistry(path.join(tmpDir, "reg.sqlite"));
  const connectionManager = new McpConnectionManager();
  const policyEngine = new PolicyEngine(registry.db, policyConfig);
  const enabled = new Set<string>(["mock-stdio"]);
  const router = new ExecutionRouter({
    registry,
    connectionManager,
    policyEngine,
    getEnabledServers: () => enabled,
    activeProfileName: () => "test",
    auditLogPath: path.join(tmpDir, "audit.jsonl"),
  });
  const discovery = new CapabilityDiscoveryEngine(
    registry,
    () => enabled,
    (cap) => policyEngine.evaluate(cap).action,
  );
  const runtime: GatewayRuntime = {
    registry,
    connectionManager,
    policyEngine,
    discovery,
    router,
    getEnabledServers: () => enabled,
    getActiveProfile: () => "test",
    getWorkerdHost: async () => {
      throw new Error("workerd not used in this test");
    },
    refreshLiveServers: async () => ({}),
    close: async () => {
      await connectionManager.closeAll();
      registry.close();
    },
  };
  return { registry, connectionManager, policyEngine, router, runtime };
}

test("(a) http-server started without operatorToken rejects POST /approve with HTTP 403", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "p02-no-op-"));
  const prevEnv = process.env.CODEMODE_OPERATOR_TOKEN;
  delete process.env.CODEMODE_OPERATOR_TOKEN;
  const { policyEngine, runtime } = makeMinimalRuntime(tmpDir);

  try {
    policyEngine.registerPendingApproval("exec-no-op", "mock-stdio__delete_record", { id: "1" });
    const srv = await startHttpCodeModeServer(runtime, 0, "127.0.0.1", {});
    const baseUrl = `http://127.0.0.1:${srv.port}`;

    try {
      const res = await fetch(`${baseUrl}/approve`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ executionId: "exec-no-op" }),
      });
      assert.equal(res.status, 403);
      const body = (await res.json()) as { error: string };
      assert.equal(body.error, "OPERATOR_TOKEN_NOT_CONFIGURED");
    } finally {
      await srv.close();
    }
  } finally {
    if (prevEnv !== undefined) process.env.CODEMODE_OPERATOR_TOKEN = prevEnv;
    await runtime.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("(b) http-server enforces Origin CSRF check and timing-safe operatorToken on POST /approve", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "p02-auth-origin-"));
  const { policyEngine, runtime } = makeMinimalRuntime(tmpDir);

  try {
    policyEngine.registerPendingApproval("exec-csrf-1", "mock-stdio__delete_record", { id: "1" });
    const srv = await startHttpCodeModeServer(runtime, 0, "127.0.0.1", {
      authToken: "agent-secret-token",
      operatorToken: "operator-secret-token",
    });
    const baseUrl = `http://127.0.0.1:${srv.port}`;

    try {
      // Cross-origin request must be rejected with 403 FORBIDDEN_ORIGIN even with valid token
      const evilOrigin = await fetch(`${baseUrl}/approve`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          Origin: "https://evil.example",
          Authorization: "Bearer operator-secret-token",
        },
        body: JSON.stringify({ executionId: "exec-csrf-1" }),
      });
      assert.equal(evilOrigin.status, 403);
      const evilBody = (await evilOrigin.json()) as { error: string };
      assert.equal(evilBody.error, "FORBIDDEN_ORIGIN");

      // Wrong token with no Origin -> 401
      const wrongTok = await fetch(`${baseUrl}/approve`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          Authorization: "Bearer wrong-token",
        },
        body: JSON.stringify({ executionId: "exec-csrf-1" }),
      });
      assert.ok(wrongTok.status === 401 || wrongTok.status === 403);

      // Valid token with no Origin -> 200
      const okRes = await fetch(`${baseUrl}/approve`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          Authorization: "Bearer operator-secret-token",
        },
        body: JSON.stringify({ executionId: "exec-csrf-1" }),
      });
      assert.equal(okRes.status, 200);
      const okBody = (await okRes.json()) as { executionId: string; approvalToken: string };
      assert.equal(okBody.executionId, "exec-csrf-1");
      assert.ok(typeof okBody.approvalToken === "string" && okBody.approvalToken.length > 0);

      // Valid token with strict loopback Origin http://127.0.0.1:<port> -> 200
      policyEngine.registerPendingApproval("exec-csrf-2", "mock-stdio__delete_record", { id: "2" });
      const okLoopbackOrigin = await fetch(`${baseUrl}/approve`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          Origin: `http://127.0.0.1:${srv.port}`,
          Authorization: "Bearer operator-secret-token",
        },
        body: JSON.stringify({ executionId: "exec-csrf-2" }),
      });
      assert.equal(okLoopbackOrigin.status, 200);
    } finally {
      await srv.close();
    }
  } finally {
    await runtime.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("(c) HMAC secret is NOT written in plaintext into policy_secrets in SQLite", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "p02-hmac-oob-"));
  const dbPath = path.join(tmpDir, "fresh.sqlite");
  const prevSecret = process.env.CODEMODE_HMAC_SECRET;
  const testSecret = "super_secret_oob_hmac_value_for_p02_test";
  process.env.CODEMODE_HMAC_SECRET = testSecret;

  const reg = new McpRegistry(dbPath);
  try {
    const policy = new PolicyEngine(reg.db, TEST_POLICY);
    policy.registerPendingApproval("exec-oob-1", "mock-stdio__delete_record", { id: "9" });
    const approved = policy.approveExecution("exec-oob-1");
    assert.ok(approved.approvalToken.length > 0);

    // policy_secrets table must not contain the plaintext HMAC secret (and ideally not exist)
    const tableExists = reg.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'policy_secrets'")
      .get() as { name: string } | undefined;
    if (tableExists) {
      const rows = reg.db.prepare("SELECT * FROM policy_secrets").all();
      assert.equal(rows.length, 0, "policy_secrets table must have 0 rows");
    }

    // Raw SQLite file bytes must NOT contain the plaintext secret
    const rawDbBytes = fs.readFileSync(dbPath);
    assert.equal(rawDbBytes.includes(Buffer.from(testSecret, "utf-8")), false);

    // Key-file fallback (when CODEMODE_HMAC_SECRET is unset) also stays out-of-band
    delete process.env.CODEMODE_HMAC_SECRET;
    const keyFilePath = path.join(tmpDir, "oob-keys", "hmac.key");
    const dbPath2 = path.join(tmpDir, "fresh-keyfile.sqlite");
    const reg2 = new McpRegistry(dbPath2);
    try {
      const p1 = new PolicyEngine(reg2.db, TEST_POLICY, { keyFilePath });
      const p2 = new PolicyEngine(reg2.db, TEST_POLICY, { keyFilePath });
      assert.ok(fs.existsSync(keyFilePath), "out-of-band key file must be created");
      const keyContents = fs.readFileSync(keyFilePath, "utf-8").trim();
      assert.ok(keyContents.length >= 32);

      p1.registerPendingApproval("exec-keyfile-1", "mock-stdio__delete_record", { id: "10" });
      const { approvalToken } = p1.approveExecution("exec-keyfile-1");
      assert.deepEqual(
        p2.verifyAndConsumeApproval("exec-keyfile-1", "mock-stdio__delete_record", { id: "10" }, approvalToken),
        { ok: true },
      );

      const rawDb2Bytes = fs.readFileSync(dbPath2);
      assert.equal(rawDb2Bytes.includes(Buffer.from(keyContents, "utf-8")), false);
    } finally {
      reg2.close();
    }
  } finally {
    reg.close();
    if (prevSecret === undefined) {
      delete process.env.CODEMODE_HMAC_SECRET;
    } else {
      process.env.CODEMODE_HMAC_SECRET = prevSecret;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("(d) 2-step workflow (allow -> require_confirmation) pauses at step 2, resumes via approval, and does NOT re-execute step 1", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "p02-wf-resume-1-"));
  const { registry, connectionManager, policyEngine, router, runtime } = makeMinimalRuntime(tmpDir);

  try {
    registry.upsertServer({
      serverId: "mock-stdio",
      transport: "stdio",
      command: process.execPath,
      args: [MOCK_SERVER],
      originSource: "test",
      state: "REGISTERED",
      toolCount: 0,
    });
    connectionManager.registerServer({
      serverId: "mock-stdio",
      transport: "stdio",
      command: process.execPath,
      args: [MOCK_SERVER],
      originSource: "test",
    });
    await registry.refreshFromLive("mock-stdio", connectionManager, { enabledInPilot: true });

    // Spy on upstream callTool invocations
    const callCounts = new Map<string, number>();
    const origCallTool = connectionManager.callTool.bind(connectionManager);
    connectionManager.callTool = async (serverId, toolName, args, timeoutMs) => {
      callCounts.set(toolName, (callCounts.get(toolName) ?? 0) + 1);
      return origCallTool(serverId, toolName, args, timeoutMs);
    };

    const steps = [
      {
        id: "step1",
        capabilityId: "mock-stdio__echo_json",
        arguments: { message: "rec_77", count: 1 },
      },
      {
        id: "step2",
        capabilityId: "mock-stdio__delete_record",
        arguments: { id: "$steps.step1.data.echoed" },
        dependsOn: ["step1"],
      },
    ];

    // 1. First run executes step1 and pauses at step2
    const paused = await router.executeWorkflow({ steps });
    assert.equal(paused.status, "PENDING_CONFIRMATION");
    assert.equal(callCounts.get("echo_json"), 1);
    assert.equal(callCounts.get("delete_record") ?? 0, 0);

    // 2. Operator approves
    const { approvalToken } = policyEngine.approveExecution(paused.executionId);
    assert.ok(approvalToken.length > 0);

    // 3. Resume workflow with executionId + approvalToken
    const resumed = await router.executeWorkflow({
      steps,
      executionId: paused.executionId,
      approvalToken,
    });
    assert.equal(resumed.status, "COMPLETED");
    assert.deepEqual(resumed.data, { deleted: "rec_77" });
    // CRITICAL: step 1 must NOT have been re-executed!
    assert.equal(callCounts.get("echo_json"), 1, "step 1 upstream invocation count must be 1");
    assert.equal(callCounts.get("delete_record"), 1, "step 2 upstream invocation count must be 1");
  } finally {
    await runtime.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("(e) 2-step workflow where BOTH steps require confirmation pauses twice without ON CONFLICT collision and completes", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "p02-wf-resume-2-"));
  const { registry, connectionManager, policyEngine, router, runtime } = makeMinimalRuntime(tmpDir);

  try {
    registry.upsertServer({
      serverId: "mock-stdio",
      transport: "stdio",
      command: process.execPath,
      args: [MOCK_SERVER],
      originSource: "test",
      state: "REGISTERED",
      toolCount: 0,
    });
    connectionManager.registerServer({
      serverId: "mock-stdio",
      transport: "stdio",
      command: process.execPath,
      args: [MOCK_SERVER],
      originSource: "test",
    });
    await registry.refreshFromLive("mock-stdio", connectionManager, { enabledInPilot: true });

    const callCounts = new Map<string, number>();
    const origCallTool = connectionManager.callTool.bind(connectionManager);
    connectionManager.callTool = async (serverId, toolName, args, timeoutMs) => {
      const key = `${toolName}:${String((args as Record<string, unknown>)?.id ?? "")}`;
      callCounts.set(key, (callCounts.get(key) ?? 0) + 1);
      return origCallTool(serverId, toolName, args, timeoutMs);
    };

    const steps = [
      {
        id: "del1",
        capabilityId: "mock-stdio__delete_record",
        arguments: { id: "item_a" },
      },
      {
        id: "del2",
        capabilityId: "mock-stdio__delete_record",
        arguments: { id: "item_b" },
        dependsOn: ["del1"],
      },
    ];

    // 1. Pauses at step 1
    const pause1 = await router.executeWorkflow({ steps });
    assert.equal(pause1.status, "PENDING_CONFIRMATION");
    assert.equal(callCounts.get("delete_record:item_a") ?? 0, 0);

    // 2. Approve step 1 and resume -> executes step 1, pauses at step 2
    const approval1 = policyEngine.approveExecution(pause1.executionId);
    const pause2 = await router.executeWorkflow({
      steps,
      executionId: pause1.executionId,
      approvalToken: approval1.approvalToken,
    });
    assert.equal(pause2.status, "PENDING_CONFIRMATION");
    assert.equal(pause2.executionId, pause1.executionId);
    assert.equal(callCounts.get("delete_record:item_a"), 1);
    assert.equal(callCounts.get("delete_record:item_b") ?? 0, 0);

    // 3. Approve step 2 (must NOT hit ON CONFLICT collision) and resume -> completes
    const approval2 = policyEngine.approveExecution(pause2.executionId);
    const done = await router.executeWorkflow({
      steps,
      executionId: pause2.executionId,
      approvalToken: approval2.approvalToken,
    });
    assert.equal(done.status, "COMPLETED");
    assert.deepEqual(done.data, { deleted: "item_b" });
    assert.equal(callCounts.get("delete_record:item_a"), 1, "step 1 must only execute once");
    assert.equal(callCounts.get("delete_record:item_b"), 1, "step 2 must only execute once");
    assert.equal(done.partialWorkflow?.completedSteps.length, 2);
  } finally {
    await runtime.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("(f) workflow_checkpoints redacts secrets and bounds raw_results_json, and prunes stale rows", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "p02-wf-ckpt-redact-"));
  const { registry, connectionManager, router, runtime } = makeMinimalRuntime(tmpDir);

  try {
    registry.upsertServer({
      serverId: "mock-stdio",
      transport: "stdio",
      command: process.execPath,
      args: [MOCK_SERVER],
      originSource: "test",
      state: "REGISTERED",
      toolCount: 0,
    });
    connectionManager.registerServer({
      serverId: "mock-stdio",
      transport: "stdio",
      command: process.execPath,
      args: [MOCK_SERVER],
      originSource: "test",
    });
    await registry.refreshFromLive("mock-stdio", connectionManager, { enabledInPilot: true });

    const secretToken = "" + "";
    const steps = [
      {
        id: "step1",
        capabilityId: "mock-stdio__echo_json",
        arguments: { message: `Bearer ${secretToken} ${"a".repeat(80_000)}`, count: 1 },
      },
      {
        id: "step2",
        capabilityId: "mock-stdio__delete_record",
        arguments: { id: "rec_secret" },
        dependsOn: ["step1"],
      },
    ];

    const paused = await router.executeWorkflow({ steps });
    assert.equal(paused.status, "PENDING_CONFIRMATION");

    const row = registry.db
      .prepare("SELECT raw_results_json FROM workflow_checkpoints WHERE execution_id = ?")
      .get(paused.executionId) as { raw_results_json: string } | undefined;
    assert.ok(row, "Expected workflow checkpoint row in SQLite");
    assert.equal(
      row.raw_results_json.includes(secretToken),
      false,
      "Secret in paused workflow step 1 raw result must be redacted in workflow_checkpoints.raw_results_json",
    );
    assert.ok(
      Buffer.byteLength(row.raw_results_json, "utf8") <= MAX_STORED_RAW_RESULT_BYTES,
      "workflow_checkpoints.raw_results_json must be bounded by MAX_STORED_RAW_RESULT_BYTES",
    );

    // Insert an abandoned stale checkpoint older than 24h and verify pruning
    const staleIso = new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString();
    registry.db
      .prepare(
        `INSERT INTO workflow_checkpoints (
          execution_id, completed_steps_json, step_outputs_json,
          servers_touched_json, raw_results_json, invocations_count,
          raw_result_bytes, updated_at
        ) VALUES (?, '[]', '{}', '[]', '{}', 0, 0, ?)`,
      )
      .run("wf_abandoned_stale", staleIso);

    const pruned = registry.pruneStaleWorkflowCheckpoints();
    assert.equal(pruned, 1, "Expected 1 stale workflow checkpoint to be pruned");
    assert.equal(registry.getWorkflowCheckpoint("wf_abandoned_stale"), null);
    assert.ok(
      registry.getWorkflowCheckpoint(paused.executionId),
      "Fresh workflow checkpoint must remain intact after pruning",
    );
  } finally {
    await runtime.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
