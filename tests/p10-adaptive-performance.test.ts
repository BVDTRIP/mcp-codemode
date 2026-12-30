import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpConnectionManager } from "../src/connection/connection-manager.ts";
import { McpRegistry } from "../src/registry/sqlite-registry.ts";
import { PolicyEngine } from "../src/execution/policy-engine.ts";
import { ExecutionRouter } from "../src/execution/execution-router.ts";
import { startLoopbackBridge } from "../src/bridge/loopback-rpc-server.ts";
import { WorkerdCodeModeHost } from "../src/worker/workerd-host.ts";
import {
  AdaptivePerformanceEngine,
  isP10Enabled,
} from "../src/performance/adaptive-engine.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MOCK_SERVER = path.join(__dirname, "fixtures", "mock-stdio-mcp.mjs");

async function createRouterFixture(opts?: {
  adaptiveEngine?: AdaptivePerformanceEngine;
  hostRssBytes?: number;
  getWorkerdRssBytes?: () => Promise<number | null>;
  rssLimitMb?: number;
}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-p10-test-"));
  const reg = new McpRegistry(path.join(tmpDir, "reg.sqlite"));
  const mgr = new McpConnectionManager();

  let callCount = 0;
  const origCallTool = mgr.callTool.bind(mgr);
  mgr.callTool = async (serverId, toolName, args, timeoutMs, callOpts) => {
    callCount += 1;
    return origCallTool(serverId, toolName, args, timeoutMs, callOpts);
  };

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

  // Mark echo_json as read_only (readOnlyHint=true) and delete_record as destructive
  const echoCap = reg.getCapability("mock-stdio__echo_json");
  assert.ok(echoCap);
  reg.db
    .prepare("UPDATE capabilities SET original_json = ?, enriched_json = ? WHERE canonical_id = ?")
    .run(
      JSON.stringify({
        ...echoCap.original,
        annotations: { ...(echoCap.original.annotations ?? {}), readOnlyHint: true },
      }),
      JSON.stringify({ ...echoCap.enriched, riskClass: "read_only" }),
      "mock-stdio__echo_json",
    );

  const delCap = reg.getCapability("mock-stdio__delete_record");
  assert.ok(delCap);
  reg.db
    .prepare("UPDATE capabilities SET enriched_json = ? WHERE canonical_id = ?")
    .run(
      JSON.stringify({ ...delCap.enriched, riskClass: "destructive" }),
      "mock-stdio__delete_record",
    );

  const policy = new PolicyEngine(reg.db, {
    defaultAction: "allow",
    defaultRateLimitPerMin: 100,
    serverPolicies: {},
    toolPatternPolicies: [],
    toolOverrides: {},
  });

  const adaptiveEngine = opts?.adaptiveEngine ?? new AdaptivePerformanceEngine(reg.db);

  const router = new ExecutionRouter({
    registry: reg,
    connectionManager: mgr,
    policyEngine: policy,
    getEnabledServers: () => new Set(["mock-stdio"]),
    activeProfileName: () => "pilot",
    adaptiveEngine,
  });

  const bridge = await startLoopbackBridge({ router, registry: reg });
  const workerdHost = new WorkerdCodeModeHost({
    bridgeUrl: bridge.url,
    bridgeBearerToken: bridge.bearerToken,
    bridge,
    rssLimitMb: opts?.rssLimitMb ?? 256,
    getRssBytes: () => opts?.hostRssBytes ?? 64 * 1024 * 1024,
    getWorkerdRssBytes: opts?.getWorkerdRssBytes,
  });

  return {
    tmpDir,
    reg,
    mgr,
    router,
    adaptiveEngine,
    bridge,
    workerdHost,
    getCallCount: () => callCount,
    async cleanup() {
      await workerdHost.dispose();
      await bridge.close();
      await mgr.closeAll();
      reg.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

test("WorkerdCodeModeHost tracks workerd child RSS separately and recycles when workerdRssMb exceeds limit", async () => {
  let fakeWorkerdBytes: number | null = 100 * 1024 * 1024;
  const fx = await createRouterFixture({
    hostRssBytes: 64 * 1024 * 1024, // below 256MB limit
    rssLimitMb: 256,
    getWorkerdRssBytes: async () => fakeWorkerdBytes,
  });
  try {
    await fx.workerdHost.start();

    const stats1 = await fx.workerdHost.getProcessMemoryStats();
    assert.equal(stats1.hostRssMb, 64);
    assert.equal(stats1.workerdRssMb, 100);
    assert.ok(Array.isArray(stats1.workerdPids));
    assert.ok(stats1.sampledAt.length > 0);

    // Below limit -> no recycle
    assert.equal(await fx.workerdHost.recycleIfNeeded(), false);
    assert.equal(fx.workerdHost.getRecycleCount(), 0);

    // Child workerd exceeds 256MB even while host RSS stays at 64MB -> triggers recycle
    fakeWorkerdBytes = 320 * 1024 * 1024;
    const stats2 = await fx.workerdHost.getProcessMemoryStats();
    assert.equal(stats2.hostRssMb, 64);
    assert.equal(stats2.workerdRssMb, 320);

    const recycled = await fx.workerdHost.recycleIfNeeded();
    assert.equal(recycled, true);
    assert.equal(fx.workerdHost.getRecycleCount(), 1);
  } finally {
    await fx.cleanup();
  }
});

test("Adaptive read cache returns hit on repeated read_only call and auto-invalidates on mutation for same serverId", async () => {
  const prevEnv = process.env.CODEMODE_ENABLE_P10;
  delete process.env.CODEMODE_ENABLE_P10;
  const fx = await createRouterFixture();
  try {
    assert.equal(isP10Enabled(), true);

    const r1 = await fx.router.executeSingle({
      capabilityId: "mock-stdio__echo_json",
      arguments: { message: "cached-value", count: 1 },
    });
    assert.equal(r1.status, "COMPLETED");
    assert.equal(fx.getCallCount(), 1);

    // Repeated read_only call hits adaptive cache -> upstream callCount stays 1
    const r2 = await fx.router.executeSingle({
      capabilityId: "mock-stdio__echo_json",
      arguments: { message: "cached-value", count: 1 },
    });
    assert.equal(r2.status, "COMPLETED");
    assert.equal(fx.getCallCount(), 1);
    assert.deepEqual(r2.data, r1.data);

    // Mutation targeting the same serverId auto-invalidates cached reads
    const del = await fx.router.executeSingle({
      capabilityId: "mock-stdio__delete_record",
      arguments: { id: "rec-1" },
    });
    assert.equal(del.status, "COMPLETED");
    assert.equal(fx.getCallCount(), 2);

    // Next read_only call misses cache and hits upstream
    const r3 = await fx.router.executeSingle({
      capabilityId: "mock-stdio__echo_json",
      arguments: { message: "cached-value", count: 1 },
    });
    assert.equal(r3.status, "COMPLETED");
    assert.equal(fx.getCallCount(), 3);
  } finally {
    if (prevEnv === undefined) delete process.env.CODEMODE_ENABLE_P10;
    else process.env.CODEMODE_ENABLE_P10 = prevEnv;
    await fx.cleanup();
  }
});

test("AdaptivePerformanceEngine.evaluateAndRollback() flips regressed active optimization to rolled_back", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-p10-rollback-"));
  const reg = new McpRegistry(path.join(tmpDir, "reg.sqlite"));
  try {
    const engine = new AdaptivePerformanceEngine(reg.db);

    // Record baseline and register active optimization targeting mock-stdio__slow_read
    engine.registerOptimization({
      id: "opt-read-cache-1",
      kind: "read_cache",
      targetCanonicalId: "mock-stdio__slow_read",
      baselineP95Ms: 100,
      trigger: "repeated read_only calls",
      expectedImprovementPct: 40,
      regressionThresholdPct: 20, // rollback if currentP95Ms > 120
    });

    // Healthy samples (avg/p95 <= 120) stay active
    for (let i = 0; i < 10; i++) {
      engine.recordToolSample("mock-stdio__slow_read", 80 + i, true, 128);
    }
    const before = engine.evaluateAndRollback();
    const optBefore = before.find((o) => o.id === "opt-read-cache-1");
    assert.ok(optBefore);
    assert.equal(optBefore.status, "active");

    // Regressed samples push P95 well above 120ms (100 * 1.2)
    for (let i = 0; i < 20; i++) {
      engine.recordToolSample("mock-stdio__slow_read", 250 + i, true, 128);
    }

    const stats = engine.getToolStats("mock-stdio__slow_read");
    assert.ok(stats);
    assert.ok(stats.p95Ms > 120);

    const after = engine.evaluateAndRollback();
    const optAfter = after.find((o) => o.id === "opt-read-cache-1");
    assert.ok(optAfter);
    assert.equal(optAfter.status, "rolled_back");
    assert.ok(optAfter.currentP95Ms > 120);
  } finally {
    reg.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("detectMemoryLeak() flags monotonic RSS growth slope and ignores flat or oscillating noise", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-p10-leak-"));
  const reg = new McpRegistry(path.join(tmpDir, "reg.sqlite"));
  try {
    const engine = new AdaptivePerformanceEngine(reg.db);

    const base = 1_700_000_000_000;
    // Monotonic leak: +5 MB per minute over 10 minutes
    const leakingSamples = Array.from({ length: 11 }, (_, i) => ({
      timestampMs: base + i * 60_000,
      rssMb: 100 + i * 5,
    }));
    const leakResult = engine.detectMemoryLeak(leakingSamples);
    assert.equal(leakResult.leaking, true);
    assert.ok(leakResult.slopeMbPerMin > 4.5 && leakResult.slopeMbPerMin < 5.5);

    // Oscillating / flat noise around 100 MB
    const noisySamples = Array.from({ length: 12 }, (_, i) => ({
      timestampMs: base + i * 60_000,
      rssMb: 100 + (i % 2 === 0 ? 2 : -2),
    }));
    const noiseResult = engine.detectMemoryLeak(noisySamples);
    assert.equal(noiseResult.leaking, false);
    assert.ok(Math.abs(noiseResult.slopeMbPerMin) < 1);
  } finally {
    reg.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("CODEMODE_ENABLE_P10=false disables adaptive cache cleanly", async () => {
  const prevEnv = process.env.CODEMODE_ENABLE_P10;
  process.env.CODEMODE_ENABLE_P10 = "false";
  const fx = await createRouterFixture();
  try {
    assert.equal(isP10Enabled(), false);

    const r1 = await fx.router.executeSingle({
      capabilityId: "mock-stdio__echo_json",
      arguments: { message: "no-cache", count: 1 },
    });
    assert.equal(r1.status, "COMPLETED");
    assert.equal(fx.getCallCount(), 1);

    const r2 = await fx.router.executeSingle({
      capabilityId: "mock-stdio__echo_json",
      arguments: { message: "no-cache", count: 1 },
    });
    assert.equal(r2.status, "COMPLETED");
    // Cache disabled -> upstream called again
    assert.equal(fx.getCallCount(), 2);
  } finally {
    if (prevEnv === undefined) delete process.env.CODEMODE_ENABLE_P10;
    else process.env.CODEMODE_ENABLE_P10 = prevEnv;
    await fx.cleanup();
  }
});

test("Stale read-after-invalidation race does not repopulate cache", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-p10-stale-race-"));
  const reg = new McpRegistry(path.join(tmpDir, "reg.sqlite"));
  try {
    const engine = new AdaptivePerformanceEngine(reg.db);
    const readGen = engine.getServerGeneration("srv-a");
    assert.equal(readGen, 0);

    // Concurrent mutation invalidates srv-a while read is in flight
    engine.invalidateServer("srv-a");
    assert.equal(engine.getServerGeneration("srv-a"), 1);

    // In-flight read completes and attempts to populate cache with old readGen
    engine.setCachedRead("k-stale", { v: "old" }, "srv-a", 30_000, readGen);
    assert.equal(engine.getCachedRead("k-stale"), undefined);

    // Fresh read with current generation caches normally
    engine.setCachedRead("k-fresh", { v: "new" }, "srv-a", 30_000, engine.getServerGeneration("srv-a"));
    assert.deepEqual(engine.getCachedRead("k-fresh"), { v: "new" });
  } finally {
    reg.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Cached read values are deep-cloned on store and return", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-p10-clone-"));
  const reg = new McpRegistry(path.join(tmpDir, "reg.sqlite"));
  try {
    const engine = new AdaptivePerformanceEngine(reg.db);
    const input = { nested: { count: 1 }, items: ["a"] };
    engine.setCachedRead("k-clone", input, "srv-a", 30_000);

    // Mutate original input after store
    input.nested.count = 999;
    input.items.push("b");

    const hit1 = engine.getCachedRead("k-clone") as { nested: { count: number }; items: string[] };
    assert.deepEqual(hit1, { nested: { count: 1 }, items: ["a"] });

    // Mutate returned hit
    hit1.nested.count = 42;
    hit1.items.push("mutated");

    const hit2 = engine.getCachedRead("k-clone") as { nested: { count: number }; items: string[] };
    assert.deepEqual(hit2, { nested: { count: 1 }, items: ["a"] });

    // Non-cloneable value is safely skipped without throwing
    engine.setCachedRead("k-fn", { fn: () => 1 }, "srv-a", 30_000);
    assert.equal(engine.getCachedRead("k-fn"), undefined);
  } finally {
    reg.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
