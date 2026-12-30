import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpConnectionManager } from "../src/connection/connection-manager.ts";
import { McpRegistry } from "../src/registry/sqlite-registry.ts";
import { PolicyEngine } from "../src/execution/policy-engine.ts";
import {
  DEFAULT_MAX_RESULT_BYTES,
  ExecutionRouter,
  boundExecutionPayload,
} from "../src/execution/execution-router.ts";
import { startLoopbackBridge } from "../src/bridge/loopback-rpc-server.ts";
import {
  DEFAULT_MAX_RESULT_BYTES as HOST_DEFAULT_MAX_RESULT_BYTES,
  WorkerdCodeModeHost,
  boundExecutionPayload as hostBoundExecutionPayload,
} from "../src/worker/workerd-host.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MOCK_SERVER = path.join(__dirname, "fixtures", "mock-stdio-mcp.mjs");

async function createFixture() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-p04-test-"));
  const reg = new McpRegistry(path.join(tmpDir, "reg.sqlite"));
  const mgr = new McpConnectionManager();

  reg.upsertServer({
    serverId: "mock-stdio",
    transport: "stdio",
    command: process.execPath,
    args: [MOCK_SERVER],
    originSource: "test",
    state: "REGISTERED",
    toolCount: 0,
  });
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
    defaultRateLimitPerMin: 100,
    serverPolicies: {},
    toolPatternPolicies: [
      {
        pattern: "(^|_)delete(_|$)",
        action: "require_confirmation",
        reason: "Requires human confirmation",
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
    auditLogPath: path.join(tmpDir, "audit.jsonl"),
  });

  const bridge = await startLoopbackBridge({ router, registry: reg });
  const workerdHost = new WorkerdCodeModeHost({
    bridgeUrl: bridge.url,
    bridgeBearerToken: bridge.bearerToken,
    bridge,
  });

  return {
    tmpDir,
    reg,
    mgr,
    router,
    bridge,
    workerdHost,
    async cleanup() {
      await workerdHost.dispose();
      await bridge.close();
      await mgr.closeAll();
      reg.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  let pos = 0;
  while ((pos = haystack.indexOf(needle, pos)) !== -1) {
    count++;
    pos += needle.length;
  }
  return count;
}

test("1. No Triple-Envelope Bloat: mcp.<ns>.<tool>() and mcp.call() serialize { ok, data } once while preserving non-enumerable raw/text and includeRaw option", async () => {
  const fx = await createFixture();
  try {
    await fx.workerdHost.start();

    const nsRes = await fx.workerdHost.executeCode({
      code: `async () => {
        const r = await mcp.mock_stdio.echo_json({ message: "hello-unique-token", count: 1 });
        const serialized = JSON.stringify(r);
        const rWithRaw = await mcp.mock_stdio.echo_json(
          { message: "hello-raw-opt-token", count: 1 },
          { includeRaw: true },
        );
        const c = await mcp.call("mock-stdio__echo_json", { message: "hello-call-token", count: 1 });
        return {
          direct: r,
          serialized,
          enumerableKeys: Object.keys(r),
          hasNonEnumText: typeof r.text === "string" && r.text.includes("hello-unique-token"),
          hasNonEnumRaw: Boolean(r.raw && Array.isArray(r.raw.content)),
          withRawKeys: Object.keys(rWithRaw),
          callSerialized: JSON.stringify(c),
        };
      }`,
      timeoutMs: 15_000,
    });

    assert.equal(nsRes.status, "COMPLETED", `unexpected failure: ${nsRes.error?.message}`);
    const payload = nsRes.data as any;

    assert.equal(payload.direct.ok, true);
    assert.equal(payload.direct.data.echoed, "hello-unique-token");
    assert.equal(
      countOccurrences(payload.serialized, "hello-unique-token"),
      1,
      `expected token once in JSON.stringify(r), got: ${payload.serialized}`,
    );
    assert.deepEqual(payload.enumerableKeys.sort(), ["data", "ok"]);
    assert.equal(payload.hasNonEnumText, true);
    assert.equal(payload.hasNonEnumRaw, true);
    assert.ok(payload.withRawKeys.includes("raw"));
    assert.ok(payload.withRawKeys.includes("text"));
    assert.equal(
      countOccurrences(payload.callSerialized, "hello-call-token"),
      1,
      `expected token once in mcp.call() JSON, got: ${payload.callSerialized}`,
    );
    assert.equal(
      countOccurrences(JSON.stringify(payload.direct), "hello-unique-token"),
      1,
      "returned direct envelope must not re-introduce triple bloat across RPC",
    );
  } finally {
    await fx.cleanup();
  }
});

test("2. Default max_result_bytes (32 KB), structural UTF-8-aware boundExecutionPayload, and valid JSON output", async () => {
  assert.equal(DEFAULT_MAX_RESULT_BYTES, 32_768);
  assert.equal(HOST_DEFAULT_MAX_RESULT_BYTES, 32_768);
  assert.equal(typeof boundExecutionPayload, "function");
  assert.equal(typeof hostBoundExecutionPayload, "function");

  // Multi-byte UTF-8 unit check
  const utf8Big = {
    label: "multi-byte-test",
    items: Array.from({ length: 200 }, (_, i) => ({ idx: i, text: "🎉漢字🚀".repeat(80) })),
  };
  const utf8Bounded = boundExecutionPayload(utf8Big);
  assert.equal(utf8Bounded.truncated, true);
  assert.ok(utf8Bounded.originalBytes > DEFAULT_MAX_RESULT_BYTES);
  assert.ok(utf8Bounded.returnedBytes <= DEFAULT_MAX_RESULT_BYTES);
  const utf8Serialized = JSON.stringify(utf8Bounded.value);
  assert.equal(Buffer.byteLength(utf8Serialized, "utf8"), utf8Bounded.returnedBytes);
  assert.doesNotMatch(utf8Serialized, /\uFFFD/);
  assert.doesNotThrow(() => JSON.parse(utf8Serialized));

  // Live executeSingle & executeCode without explicit maxResultBytes on 100 KB payload
  const fx = await createFixture();
  try {
    await fx.workerdHost.start();
    const bigMessage = "A".repeat(100_000);

    const singleRes = await fx.router.executeSingle({
      capabilityId: "mock-stdio__echo_json",
      arguments: { message: bigMessage, count: 1 },
    });
    assert.equal(singleRes.status, "COMPLETED");
    assert.equal(singleRes.truncated, true);
    assert.ok((singleRes.originalBytes ?? 0) >= 100_000);
    assert.ok(singleRes.returnedBytes <= DEFAULT_MAX_RESULT_BYTES);
    const singleDataBytes = Buffer.byteLength(JSON.stringify(singleRes.data), "utf8");
    assert.equal(singleDataBytes, singleRes.returnedBytes);
    assert.doesNotThrow(() => JSON.parse(JSON.stringify(singleRes)));

    const codeRes = await fx.workerdHost.executeCode({
      code: `async () => ({ items: Array.from({ length: 50 }, (_, i) => ({ i, body: "漢字🎉".repeat(600) })) })`,
      timeoutMs: 15_000,
    });
    assert.equal(codeRes.status, "COMPLETED");
    assert.equal(codeRes.truncated, true);
    assert.ok((codeRes.originalBytes ?? 0) > DEFAULT_MAX_RESULT_BYTES);
    assert.ok(codeRes.returnedBytes <= DEFAULT_MAX_RESULT_BYTES);
    const codeDataBytes = Buffer.byteLength(JSON.stringify(codeRes.data), "utf8");
    assert.equal(codeDataBytes, codeRes.returnedBytes);
    assert.doesNotMatch(JSON.stringify(codeRes), /\uFFFD/);
    assert.doesNotThrow(() => JSON.parse(JSON.stringify(codeRes)));
  } finally {
    await fx.cleanup();
  }
});

test("3. S06 Workflow Leak Regression: max_result_bytes=500 bounds partialWorkflow.completedSteps on failure and confirmation pause", async () => {
  const fx = await createFixture();
  try {
    const hugeMsg = "W".repeat(55_000);

    // Case A: Step 1 returns >50 KB, Step 2 fails schema validation
    const failedWf = await fx.router.executeWorkflow({
      maxResultBytes: 500,
      steps: [
        {
          id: "step1",
          capabilityId: "mock-stdio__echo_json",
          arguments: { message: hugeMsg, count: 1 },
        },
        {
          id: "step2",
          capabilityId: "mock-stdio__echo_json",
          arguments: { count: 0 }, // missing required 'message' -> SCHEMA_VALIDATION_FAILED
        },
      ],
    });
    assert.equal(failedWf.status, "FAILED");
    const failedSerialized = JSON.stringify(failedWf);
    const failedBytes = Buffer.byteLength(failedSerialized, "utf8");
    assert.ok(
      failedBytes <= 2_048,
      `S06 leak on FAILED workflow: ExecuteResponse was ${failedBytes} bytes (expected <= 2048)`,
    );
    assert.equal(failedWf.truncated, true);
    assert.doesNotThrow(() => JSON.parse(failedSerialized));

    // Case B: Step 1 returns >50 KB, Step 2 pauses for PENDING_CONFIRMATION
    const pausedWf = await fx.router.executeWorkflow({
      maxResultBytes: 500,
      steps: [
        {
          id: "step1",
          capabilityId: "mock-stdio__echo_json",
          arguments: { message: hugeMsg, count: 1 },
        },
        {
          id: "step2",
          capabilityId: "mock-stdio__delete_record",
          arguments: { id: "rec_99" },
        },
      ],
    });
    assert.equal(pausedWf.status, "PENDING_CONFIRMATION");
    const pausedSerialized = JSON.stringify(pausedWf);
    const pausedBytes = Buffer.byteLength(pausedSerialized, "utf8");
    assert.ok(
      pausedBytes <= 2_048,
      `S06 leak on PENDING_CONFIRMATION workflow: ExecuteResponse was ${pausedBytes} bytes (expected <= 2048)`,
    );
    assert.equal(pausedWf.truncated, true);
    assert.doesNotThrow(() => JSON.parse(pausedSerialized));
  } finally {
    await fx.cleanup();
  }
});

test("4. Secret Redaction Before Truncation: oversized object with password never leaks secret", async () => {
  const fx = await createFixture();
  try {
    await fx.workerdHost.start();

    const codeRes = await fx.workerdHost.executeCode({
      code: `async () => ({ password: "super-secret-value", filler: "a".repeat(50_000) })`,
      timeoutMs: 15_000,
    });
    assert.equal(codeRes.status, "COMPLETED");
    assert.equal(codeRes.truncated, true);
    assert.ok(codeRes.returnedBytes <= DEFAULT_MAX_RESULT_BYTES);
    const codeJson = JSON.stringify(codeRes);
    assert.doesNotMatch(codeJson, /super-secret-value/);

    const singleRes = await fx.router.executeSingle({
      capabilityId: "mock-stdio__echo_json",
      arguments: {
        message: `Bearer super_secret_token_value ${"a".repeat(50_000)}`,
        count: 1,
      },
    });
    assert.equal(singleRes.status, "COMPLETED");
    assert.equal(singleRes.truncated, true);
    assert.ok(singleRes.returnedBytes <= DEFAULT_MAX_RESULT_BYTES);
    assert.doesNotMatch(JSON.stringify(singleRes), /super_secret_token_value/);
  } finally {
    await fx.cleanup();
  }
});

test("5. Workflow with 12+ completed steps and max_result_bytes=500 strictly bounds partialWorkflow.completedSteps <= 500 bytes", async () => {
  const fx = await createFixture();
  try {
    const steps = [
      ...Array.from({ length: 12 }, (_, idx) => ({
        id: `step_${idx + 1}`,
        capabilityId: "mock-stdio__echo_json",
        arguments: { message: `payload-${idx + 1}-${"M".repeat(200)}`, count: idx + 1 },
      })),
      {
        id: "step_13_fail",
        capabilityId: "mock-stdio__echo_json",
        arguments: { count: 0 }, // missing required 'message' -> SCHEMA_VALIDATION_FAILED
      },
    ];

    const res = await fx.router.executeWorkflow({
      maxResultBytes: 500,
      steps,
    });

    assert.equal(res.status, "FAILED");
    assert.equal(res.truncated, true);
    const completedStepsBytes = Buffer.byteLength(
      JSON.stringify(res.partialWorkflow?.completedSteps ?? []),
      "utf8",
    );
    assert.ok(
      completedStepsBytes <= 500,
      `expected completedSteps <= 500 bytes for 12 steps, got ${completedStepsBytes}`,
    );
    assert.equal(res.returnedBytes, completedStepsBytes);
    assert.ok(
      (res.partialWorkflow?.completedSteps?.length ?? 0) < 12,
      "expected excess completed steps to be dropped/summarized under tight byte budget",
    );
    assert.doesNotThrow(() => JSON.parse(JSON.stringify(res)));
  } finally {
    await fx.cleanup();
  }
});

test("6. COMPLETED multi-step workflow with max_result_bytes=600 shares budget across data + partialWorkflow and reports accurate returnedBytes", async () => {
  const fx = await createFixture();
  try {
    const res = await fx.router.executeWorkflow({
      maxResultBytes: 600,
      steps: [
        {
          id: "step1",
          capabilityId: "mock-stdio__echo_json",
          arguments: { message: "S1-" + "X".repeat(2_000), count: 1 },
        },
        {
          id: "step2",
          capabilityId: "mock-stdio__echo_json",
          arguments: { message: "S2-" + "Y".repeat(2_000), count: 2 },
        },
        {
          id: "step3",
          capabilityId: "mock-stdio__echo_json",
          arguments: { message: "S3-" + "Z".repeat(2_000), count: 3 },
        },
      ],
    });

    assert.equal(res.status, "COMPLETED");
    assert.equal(res.truncated, true);
    const combinedPayloadBytes = Buffer.byteLength(
      JSON.stringify({ data: res.data, partialWorkflow: res.partialWorkflow }),
      "utf8",
    );
    assert.ok(
      combinedPayloadBytes <= 600,
      `expected combined { data, partialWorkflow } <= 600 bytes, got ${combinedPayloadBytes}`,
    );
    assert.equal(res.returnedBytes, combinedPayloadBytes);
    assert.ok((res.originalBytes ?? 0) > 6_000);
    assert.doesNotThrow(() => JSON.parse(JSON.stringify(res)));
  } finally {
    await fx.cleanup();
  }
});
