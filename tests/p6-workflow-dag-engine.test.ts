import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpRegistry } from "../src/registry/sqlite-registry.ts";
import { McpConnectionManager } from "../src/connection/connection-manager.ts";
import { PolicyEngine, type PolicyConfig } from "../src/execution/policy-engine.ts";
import { ExecutionRouter } from "../src/execution/execution-router.ts";
import { WorkflowDagEngine } from "../src/execution/workflow-dag-engine.ts";
import type { WorkflowStepInput } from "../src/types.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MOCK_SERVER = path.join(__dirname, "fixtures", "mock-stdio-mcp.mjs");

const TEST_POLICY: PolicyConfig = {
  defaultAction: "allow",
  defaultRateLimitPerMin: 200,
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

async function createTestHarness(tmpDir: string) {
  const registry = new McpRegistry(path.join(tmpDir, "reg.sqlite"));
  const connectionManager = new McpConnectionManager();
  const policyEngine = new PolicyEngine(registry.db, TEST_POLICY);
  const enabled = new Set<string>(["mock-stdio"]);
  const router = new ExecutionRouter({
    registry,
    connectionManager,
    policyEngine,
    getEnabledServers: () => enabled,
    activeProfileName: () => "test",
    auditLogPath: path.join(tmpDir, "audit.jsonl"),
  });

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

  // Register synthetic test tools with explicit risk/annotation metadata
  registry.upsertCapabilities(
    "mock-stdio",
    [
      {
        name: "read_a",
        description: "Read-only tool A",
        inputSchema: {
          type: "object",
          properties: { key: { type: "string" } },
          required: ["key"],
        },
        annotations: { readOnlyHint: true, idempotentHint: true },
      },
      {
        name: "read_b",
        description: "Read-only tool B",
        inputSchema: {
          type: "object",
          properties: { key: { type: "string" } },
          required: ["key"],
        },
        annotations: { readOnlyHint: true, idempotentHint: true },
      },
      {
        name: "echo_json",
        description: "Echo JSON (read-only)",
        inputSchema: {
          type: "object",
          properties: { message: { type: "string" }, count: { type: "integer" } },
          required: ["message"],
        },
        annotations: { readOnlyHint: true },
      },
      {
        name: "mutate_op",
        description: "Non-idempotent mutating operation",
        inputSchema: {
          type: "object",
          properties: { value: { type: "string" } },
          required: ["value"],
        },
        annotations: { readOnlyHint: false, idempotentHint: false },
      },
      {
        name: "compensate_op",
        description: "Compensating action to undo mutate_op",
        inputSchema: {
          type: "object",
          properties: { target: { type: "string" } },
          required: ["target"],
        },
        annotations: { readOnlyHint: false, idempotentHint: true },
      },
      {
        name: "slow_op",
        description: "Slow read-only operation",
        inputSchema: {
          type: "object",
          properties: { delayMs: { type: "integer" } },
          required: ["delayMs"],
        },
        annotations: { readOnlyHint: true },
      },
      {
        name: "delete_record",
        description: "Destructive tool for confirmation testing",
        inputSchema: {
          type: "object",
          properties: { id: { type: "string" } },
          required: ["id"],
        },
        annotations: { destructiveHint: true, readOnlyHint: false },
      },
    ],
    "LIVE_MCP",
    {
      enrichment: { enabledInPilot: true, riskClass: "read_only" },
    },
  );

  // Mark mutate_op explicitly as mutating in enriched metadata
  const setRiskClass = (canonicalId: string, riskClass: "read_only" | "mutating" | "destructive") => {
    const row = registry.db
      .prepare("SELECT enriched_json FROM capabilities WHERE canonical_id = ?")
      .get(canonicalId) as { enriched_json: string };
    const enriched = JSON.parse(row.enriched_json);
    enriched.riskClass = riskClass;
    registry.db
      .prepare("UPDATE capabilities SET enriched_json = ? WHERE canonical_id = ?")
      .run(JSON.stringify(enriched), canonicalId);
  };
  setRiskClass("mock-stdio__mutate_op", "mutating");
  setRiskClass("mock-stdio__compensate_op", "mutating");
  setRiskClass("mock-stdio__delete_record", "destructive");

  const close = async () => {
    await connectionManager.closeAll();
    registry.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  };

  return { registry, connectionManager, policyEngine, router, close };
}

test("1. independent read_only nodes execute in parallel and downstream waits + interpolates both", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "p6-dag-par-"));
  const { connectionManager, router, close } = await createTestHarness(tmpDir);
  try {
    let activeParallel = 0;
    let maxParallel = 0;
    const events: string[] = [];

    connectionManager.callTool = async (_serverId, toolName, args = {}) => {
      if (toolName === "read_a" || toolName === "read_b") {
        activeParallel++;
        if (activeParallel > maxParallel) maxParallel = activeParallel;
        events.push(`start:${toolName}`);
        await new Promise((r) => setTimeout(r, 80));
        activeParallel--;
        events.push(`end:${toolName}`);
        return {
          content: [{ type: "text", text: JSON.stringify({ value: `${toolName}:${args.key}` }) }],
        };
      }
      events.push(`start:${toolName}`);
      return {
        content: [{ type: "text", text: JSON.stringify({ combined: args.message }) }],
      };
    };

    const steps: WorkflowStepInput[] = [
      { id: "s1", capabilityId: "mock-stdio__read_a", arguments: { key: "alpha" } },
      { id: "s2", capabilityId: "mock-stdio__read_b", arguments: { key: "beta" } },
      {
        id: "s3",
        capabilityId: "mock-stdio__echo_json",
        arguments: { message: "$steps.s1.data.value + $steps.s2.data.value" },
        dependsOn: ["s1", "s2"],
      },
    ];

    const res = await router.executeWorkflow({ steps });
    assert.equal(res.status, "COMPLETED");
    assert.equal(maxParallel, 2, "s1 and s2 must execute in parallel");
    assert.deepEqual(res.data, { combined: "read_a:alpha + read_b:beta" });
    const endA = events.indexOf("end:read_a");
    const endB = events.indexOf("end:read_b");
    const startS3 = events.indexOf("start:echo_json");
    assert.ok(startS3 > endA && startS3 > endB, "s3 must wait for both s1 and s2");
  } finally {
    await close();
  }
});

test("2. per-node durable checkpoint skips completed mutating s1 on resume after s2 failure", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "p6-dag-ckpt-"));
  const { connectionManager, router, close } = await createTestHarness(tmpDir);
  try {
    const counts = new Map<string, number>();
    let failSecond = true;

    connectionManager.callTool = async (_serverId, toolName, args = {}) => {
      counts.set(toolName, (counts.get(toolName) ?? 0) + 1);
      if (toolName === "mutate_op") {
        return { content: [{ type: "text", text: JSON.stringify({ saved: args.value }) }] };
      }
      if (toolName === "echo_json" && failSecond) {
        return { isError: true, content: [{ type: "text", text: "transient failure on s2" }] };
      }
      return { content: [{ type: "text", text: JSON.stringify({ echoed: args.message }) }] };
    };

    const steps: WorkflowStepInput[] = [
      { id: "s1", capabilityId: "mock-stdio__mutate_op", arguments: { value: "tx-1" } },
      {
        id: "s2",
        capabilityId: "mock-stdio__echo_json",
        arguments: { message: "$steps.s1.data.saved" },
        dependsOn: ["s1"],
      },
    ];

    const run1 = await router.executeWorkflow({ steps });
    assert.equal(run1.status, "FAILED");
    assert.equal(counts.get("mutate_op"), 1);
    assert.equal(counts.get("echo_json"), 1);

    // Resume with the same executionId once s2 recovers
    failSecond = false;
    const run2 = await router.executeWorkflow({ executionId: run1.executionId, steps });
    assert.equal(run2.status, "COMPLETED");
    assert.equal(counts.get("mutate_op"), 1, "completed mutating s1 must NOT re-execute on resume");
    assert.equal(counts.get("echo_json"), 2, "failed s2 must execute on resume");
    assert.deepEqual(run2.data, { echoed: "tx-1" });
  } finally {
    await close();
  }
});

test("3. per-node timeoutMs, selective retry (read_only only, never non-idempotent mutating), and cancel()", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "p6-dag-retry-"));
  const { registry, connectionManager, policyEngine, router, close } = await createTestHarness(tmpDir);
  try {
    // (a) Per-node timeoutMs aborts slow node
    connectionManager.callTool = async (_serverId, _toolName, args = {}, _timeoutMs, opts) => {
      const delay = Number(args.delayMs ?? 500);
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, delay);
        opts?.signal?.addEventListener("abort", () => {
          clearTimeout(timer);
          reject(new Error("ABORTED_BY_SIGNAL"));
        });
      });
      return { content: [{ type: "text", text: JSON.stringify({ delayed: delay }) }] };
    };

    const timeoutRes = await router.executeWorkflow({
      steps: [
        {
          id: "slow",
          capabilityId: "mock-stdio__slow_op",
          arguments: { delayMs: 500 },
          timeoutMs: 60,
        },
      ],
    });
    assert.equal(timeoutRes.status, "FAILED");
    assert.match(timeoutRes.error?.message ?? "", /timed out|timeout|abort/i);

    // (b) Selective retry: read_only retries and succeeds on attempt 2; non-idempotent mutating does NOT auto-retry
    let readAttempts = 0;
    let mutateAttempts = 0;
    connectionManager.callTool = async (_serverId, toolName, args) => {
      if (toolName === "read_a") {
        readAttempts++;
        if (readAttempts === 1) {
          throw new Error("ECONNRESET transient error");
        }
        return { content: [{ type: "text", text: JSON.stringify({ ok: true, attempt: readAttempts }) }] };
      }
      if (toolName === "mutate_op") {
        mutateAttempts++;
        throw new Error("ECONNRESET ambiguous write failure");
      }
      return { content: [{ type: "text", text: JSON.stringify({ ok: args }) }] };
    };

    const retryReadRes = await router.executeWorkflow({
      steps: [
        {
          id: "r1",
          capabilityId: "mock-stdio__read_a",
          arguments: { key: "k" },
          retry: { maxAttempts: 3, backoffMs: 5 },
        },
      ],
    });
    assert.equal(retryReadRes.status, "COMPLETED");
    assert.equal(readAttempts, 2, "read_only node must retry on transient failure");

    const retryMutateRes = await router.executeWorkflow({
      steps: [
        {
          id: "m1",
          capabilityId: "mock-stdio__mutate_op",
          arguments: { value: "v" },
          retry: { maxAttempts: 3, backoffMs: 5 },
        },
      ],
    });
    assert.equal(retryMutateRes.status, "FAILED");
    assert.equal(mutateAttempts, 1, "non-idempotent mutating node must NOT be auto-retried");

    // (c) cancel(executionId) aborts pending nodes cleanly
    const dag = new WorkflowDagEngine({ registry, policyEngine, router });
    const execId = "wf_cancel_test_01";
    connectionManager.callTool = async (_serverId, toolName, _args, _timeoutMs, opts) => {
      if (toolName === "slow_op") {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, 600);
          opts?.signal?.addEventListener("abort", () => {
            clearTimeout(timer);
            reject(new Error("CANCELLED"));
          });
        });
      }
      return { content: [{ type: "text", text: JSON.stringify({ done: toolName }) }] };
    };

    const runPromise = dag.execute({
      executionId: execId,
      steps: [
        { id: "c1", capabilityId: "mock-stdio__slow_op", arguments: { delayMs: 600 } },
        { id: "c2", capabilityId: "mock-stdio__read_a", arguments: { key: "after" }, dependsOn: ["c1"] },
      ],
    });
    await new Promise((r) => setTimeout(r, 40));
    const cancelled = dag.cancel(execId);
    assert.equal(cancelled, true);
    const cancelRes = await runPromise;
    assert.equal(cancelRes.status, "FAILED");
    assert.ok(cancelRes.partialWorkflow?.skippedSteps.includes("c2"));
  } finally {
    await close();
  }
});

test("4. failure propagation skips dependents and runs compensating action via invokeValidatedTool()", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "p6-dag-comp-"));
  const { registry, connectionManager, router, close } = await createTestHarness(tmpDir);
  try {
    const called: Array<{ tool: string; args: Record<string, unknown> }> = [];
    connectionManager.callTool = async (_serverId, toolName, args = {}) => {
      called.push({ tool: toolName, args });
      if (toolName === "mutate_op") {
        return { content: [{ type: "text", text: JSON.stringify({ txId: "TX-42" }) }] };
      }
      if (toolName === "echo_json") {
        return { isError: true, content: [{ type: "text", text: "downstream failure" }] };
      }
      if (toolName === "compensate_op") {
        return { content: [{ type: "text", text: JSON.stringify({ reverted: args.target }) }] };
      }
      return { content: [{ type: "text", text: "{}" }] };
    };

    const res = await router.executeWorkflow({
      steps: [
        {
          id: "s1",
          capabilityId: "mock-stdio__mutate_op",
          arguments: { value: "create-order" },
          compensate: {
            capabilityId: "mock-stdio__compensate_op",
            arguments: { target: "$steps.s1.data.txId" },
          },
        },
        {
          id: "s2",
          capabilityId: "mock-stdio__echo_json",
          arguments: { message: "$steps.s1.data.txId" },
          dependsOn: ["s1"],
        },
        {
          id: "s3",
          capabilityId: "mock-stdio__read_a",
          arguments: { key: "final" },
          dependsOn: ["s2"],
        },
      ],
    });

    assert.equal(res.status, "FAILED");
    assert.deepEqual(res.partialWorkflow?.skippedSteps, ["s3"]);
    assert.equal(res.compensatedSteps?.length, 1);
    assert.equal(res.compensatedSteps?.[0].id, "s1");
    assert.equal(res.compensatedSteps?.[0].ok, true);
    const compCall = called.find((c) => c.tool === "compensate_op");
    assert.ok(compCall, "compensating action must be invoked");
    assert.deepEqual(compCall.args, { target: "TX-42" });

    const row = registry.db
      .prepare("SELECT node_states_json FROM workflow_checkpoints WHERE execution_id = ?")
      .get(res.executionId) as { node_states_json: string } | undefined;
    assert.ok(row, "checkpoint row must record node states");
    const nodeStates = JSON.parse(row.node_states_json) as Record<string, string>;
    assert.equal(nodeStates.s1, "COMPENSATED");
    assert.equal(nodeStates.s2, "FAILED");
    assert.equal(nodeStates.s3, "SKIPPED");

    // Resuming a compensated executionId must fail fast without re-running s1 or s2
    const callsBeforeResume = called.length;
    const resumeAttempt = await router.executeWorkflow({
      executionId: res.executionId,
      steps: [
        {
          id: "s1",
          capabilityId: "mock-stdio__mutate_op",
          arguments: { value: "create-order" },
          compensate: {
            capabilityId: "mock-stdio__compensate_op",
            arguments: { target: "$steps.s1.data.txId" },
          },
        },
        {
          id: "s2",
          capabilityId: "mock-stdio__echo_json",
          arguments: { message: "$steps.s1.data.txId" },
          dependsOn: ["s1"],
        },
        {
          id: "s3",
          capabilityId: "mock-stdio__read_a",
          arguments: { key: "final" },
          dependsOn: ["s2"],
        },
      ],
    });
    assert.equal(resumeAttempt.status, "FAILED");
    assert.equal(resumeAttempt.error?.code, "WORKFLOW_ALREADY_COMPENSATED");
    assert.equal(called.length, callsBeforeResume, "must not invoke any tool when resuming compensated workflow");
  } finally {
    await close();
  }
});

test("5. idempotencyKey replays cached result once without claiming exactly-once", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "p6-dag-idem-"));
  const { connectionManager, router, close } = await createTestHarness(tmpDir);
  try {
    let calls = 0;
    connectionManager.callTool = async (_serverId, toolName, args) => {
      calls++;
      return { content: [{ type: "text", text: JSON.stringify({ tool: toolName, args, call: calls }) }] };
    };

    const steps: WorkflowStepInput[] = [
      { id: "m1", capabilityId: "mock-stdio__mutate_op", arguments: { value: "once" } },
    ];

    const first = await router.executeWorkflow({
      steps,
      idempotencyKey: "idem-order-99",
    });
    assert.equal(first.status, "COMPLETED");
    assert.equal(calls, 1);
    assert.ok(
      first.deliveryGuarantee === "at_most_once" ||
        first.deliveryGuarantee === "at_least_once_idempotent",
      "must report accurate deliveryGuarantee and never claim exactly-once",
    );

    const second = await router.executeWorkflow({
      steps,
      idempotencyKey: "idem-order-99",
    });
    assert.equal(second.status, "COMPLETED");
    assert.equal(calls, 1, "second call with same idempotencyKey must not invoke upstream");
    assert.equal(second.idempotentReplay, true);
    assert.deepEqual(second.data, first.data);

    // Same idempotencyKey with a different payload must fail with IDEMPOTENCY_KEY_MISMATCH
    const mismatch = await router.executeWorkflow({
      steps: [{ id: "m1", capabilityId: "mock-stdio__mutate_op", arguments: { value: "different" } }],
      idempotencyKey: "idem-order-99",
    });
    assert.equal(mismatch.status, "FAILED");
    assert.equal(mismatch.error?.code, "IDEMPOTENCY_KEY_MISMATCH");
    assert.equal(calls, 1, "mismatched idempotencyKey must not invoke upstream");
  } finally {
    await close();
  }
});

test("6. parameterized workflow template saves, validates parametersSchema, and instantiates {{param}}", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "p6-dag-tpl-"));
  const { registry, connectionManager, policyEngine, router, close } = await createTestHarness(tmpDir);
  try {
    const dag = new WorkflowDagEngine({ registry, policyEngine, router });
    const tpl = dag.saveTemplate({
      templateId: "fetch-pair",
      name: "Fetch Pair",
      description: "Read two keys in parallel and combine",
      parametersSchema: {
        type: "object",
        properties: {
          firstKey: { type: "string" },
          secondKey: { type: "string" },
        },
        required: ["firstKey", "secondKey"],
        additionalProperties: false,
      },
      steps: [
        { id: "s1", capabilityId: "mock-stdio__read_a", arguments: { key: "{{firstKey}}" } },
        { id: "s2", capabilityId: "mock-stdio__read_b", arguments: { key: "{{secondKey}}" } },
        {
          id: "s3",
          capabilityId: "mock-stdio__echo_json",
          arguments: { message: "$steps.s1.data.v|$steps.s2.data.v" },
          dependsOn: ["s1", "s2"],
        },
      ],
    });
    assert.equal(tpl.version, 1);

    const fetched = dag.getTemplate("fetch-pair");
    assert.ok(fetched);
    assert.equal(fetched.templateId, "fetch-pair");

    assert.throws(
      () => dag.instantiateTemplate("fetch-pair", { firstKey: "only-one" }),
      /schema|required|secondKey/i,
    );

    const instantiated = dag.instantiateTemplate("fetch-pair", {
      firstKey: "k1",
      secondKey: "k2",
    });
    assert.equal(instantiated[0].arguments.key, "k1");
    assert.equal(instantiated[1].arguments.key, "k2");

    connectionManager.callTool = async (_serverId, toolName, args = {}) => {
      if (toolName === "read_a" || toolName === "read_b") {
        return { content: [{ type: "text", text: JSON.stringify({ v: args.key }) }] };
      }
      return { content: [{ type: "text", text: JSON.stringify({ out: args.message }) }] };
    };

    const res = await dag.execute({
      steps: [],
      templateId: "fetch-pair",
      templateParams: { firstKey: "hello", secondKey: "world" },
    });
    assert.equal(res.status, "COMPLETED");
    assert.deepEqual(res.data, { out: "hello|world" });
  } finally {
    await close();
  }
});
