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
  ExecutionRouter,
  computeContextReductionPct,
} from "../src/execution/execution-router.ts";
import { startLoopbackBridge } from "../src/bridge/loopback-rpc-server.ts";
import { WorkerdCodeModeHost } from "../src/worker/workerd-host.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MOCK_SERVER = path.join(__dirname, "fixtures", "mock-stdio-mcp.mjs");

async function createFixture(workerdOpts?: {
  rssLimitMb?: number;
  maxExecutionsBeforeRecycle?: number;
  getRssBytes?: () => number;
}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-p41-test-"));
  const auditLogPath = path.join(tmpDir, "audit.jsonl");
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
    toolPatternPolicies: [],
    toolOverrides: {},
  });

  const router = new ExecutionRouter({
    registry: reg,
    connectionManager: mgr,
    policyEngine: policy,
    getEnabledServers: () => new Set(["mock-stdio"]),
    activeProfileName: () => "pilot",
    auditLogPath,
  });

  const bridge = await startLoopbackBridge({ router, registry: reg });
  const workerdHost = new WorkerdCodeModeHost({
    bridgeUrl: bridge.url,
    bridgeBearerToken: bridge.bearerToken,
    bridge,
    ...workerdOpts,
  });

  return {
    tmpDir,
    auditLogPath,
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

test("(a) computeContextReductionPct and ExecuteResponse report accurate reduction telemetry", async () => {
  assert.ok(computeContextReductionPct(93_989, 415) >= 99);
  assert.equal(computeContextReductionPct(93_989, 415), 99.56);
  assert.equal(computeContextReductionPct(0, 0), 0);
  assert.equal(computeContextReductionPct(100, 150), 0);
  assert.equal(computeContextReductionPct(100, 100), 0);

  const fx = await createFixture();
  try {
    const singleRes = await fx.router.executeSingle({
      capabilityId: "mock-stdio__echo_json",
      arguments: { message: "hello" },
    });
    assert.equal(singleRes.status, "COMPLETED");
    assert.equal(typeof singleRes.contextReductionPct, "number");
    assert.equal(
      singleRes.contextReductionPct,
      computeContextReductionPct(singleRes.rawResultBytes, singleRes.returnedBytes),
    );

    const codeRes = await fx.workerdHost.executeCode({
      code: `async () => {
        const res = await mcp.mock_stdio.echo_json({ message: "X".repeat(5000) });
        return { len: JSON.stringify(res).length };
      }`,
      timeoutMs: 10_000,
    });
    assert.equal(codeRes.status, "COMPLETED");
    assert.equal(typeof codeRes.contextReductionPct, "number");
    assert.ok(
      (codeRes.contextReductionPct ?? 0) >= 90,
      `expected >= 90% reduction, got ${codeRes.contextReductionPct}`,
    );

    const auditLines = fs
      .readFileSync(fx.auditLogPath, "utf-8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    const codeAudit = auditLines.find((e) => e.mode === "code");
    assert.ok(codeAudit, "expected code entry in audit.jsonl");
    assert.equal(typeof codeAudit.contextReductionPct, "number");
    assert.equal(codeAudit.contextReductionPct, codeRes.contextReductionPct);
  } finally {
    await fx.cleanup();
  }
});

test("(b) WorkerdCodeModeHost.recycleIfNeeded disposes and recreates isolate on execution and RSS thresholds", async () => {
  let fakeRssBytes = 64 * 1024 * 1024;
  const fx = await createFixture({
    rssLimitMb: 256,
    maxExecutionsBeforeRecycle: 2,
    getRssBytes: () => fakeRssBytes,
  });
  try {
    await fx.workerdHost.start();
    assert.equal(fx.workerdHost.getExecutionCountSinceBoot(), 0);
    assert.equal(fx.workerdHost.getRecycleCount(), 0);

    const r1 = await fx.workerdHost.executeCode({ code: "async () => 1", timeoutMs: 10_000 });
    assert.equal(r1.status, "COMPLETED");
    assert.equal(r1.data, 1);
    assert.equal(fx.workerdHost.getExecutionCountSinceBoot(), 1);
    assert.equal(fx.workerdHost.getRecycleCount(), 0);

    const recycledEarly = await fx.workerdHost.recycleIfNeeded();
    assert.equal(recycledEarly, false);

    // 2nd execution hits maxExecutionsBeforeRecycle=2 and auto-recycles cleanly
    const r2 = await fx.workerdHost.executeCode({ code: "async () => 2", timeoutMs: 10_000 });
    assert.equal(r2.status, "COMPLETED");
    assert.equal(r2.data, 2);
    assert.equal(fx.workerdHost.getRecycleCount(), 1);
    assert.equal(fx.workerdHost.getExecutionCountSinceBoot(), 0);

    // RSS threshold triggers explicit recycleIfNeeded()
    fakeRssBytes = 300 * 1024 * 1024;
    const recycledRss = await fx.workerdHost.recycleIfNeeded();
    assert.equal(recycledRss, true);
    assert.equal(fx.workerdHost.getRecycleCount(), 2);

    // Next execution succeeds after recycle
    fakeRssBytes = 64 * 1024 * 1024;
    const r3 = await fx.workerdHost.executeCode({ code: "async () => 3", timeoutMs: 10_000 });
    assert.equal(r3.status, "COMPLETED");
    assert.equal(r3.data, 3);
  } finally {
    await fx.cleanup();
  }
});

test("(c) benchmarks/full-10-scenario-benchmark.ts runs cleanly in smoke mode without mutating prod data/logs", async () => {
  const repoRoot = path.resolve(__dirname, "..");
  const prodDataDir = path.join(repoRoot, "data");
  const prodAudit = path.join(repoRoot, "logs", "audit.jsonl");

  const snap = (p: string) => {
    if (!fs.existsSync(p)) return null;
    const st = fs.statSync(p);
    return `${st.size}:${st.mtimeMs}`;
  };
  const beforeAudit = snap(prodAudit);
  const beforeData = fs.existsSync(prodDataDir)
    ? fs
        .readdirSync(prodDataDir)
        .filter((f) => f.startsWith("registry"))
        .sort()
        .map((f) => [f, snap(path.join(prodDataDir, f))])
    : [];

  const { runFull10ScenarioBenchmark } = await import("../benchmarks/full-10-scenario-benchmark.ts");
  const report = await runFull10ScenarioBenchmark({ smoke: true });

  assert.equal(report.scenarios.length, 10);
  assert.ok(report.scaleSweep.length >= 3);
  for (const s of report.scenarios) {
    assert.equal(typeof s.latencyMs, "number");
    assert.equal(typeof s.contextReductionPct, "number");
  }

  assert.equal(snap(prodAudit), beforeAudit, "production audit.jsonl must not be mutated");
  const afterData = fs.existsSync(prodDataDir)
    ? fs
        .readdirSync(prodDataDir)
        .filter((f) => f.startsWith("registry"))
        .sort()
        .map((f) => [f, snap(path.join(prodDataDir, f))])
    : [];
  assert.deepEqual(afterData, beforeData, "production registry*.sqlite must not be mutated");
});

test("(d) dispose() guards against resurrection, env '0' disables RSS watchdog, and concurrent recycleIfNeeded() defers during in-flight executeCode()", async () => {
  const prevRssEnv = process.env.CODEMODE_WORKERD_RSS_LIMIT_MB;
  process.env.CODEMODE_WORKERD_RSS_LIMIT_MB = "0";
  const fx = await createFixture({
    getRssBytes: () => 2048 * 1024 * 1024,
  });
  try {
    await fx.workerdHost.start();

    // (b) Explicit CODEMODE_WORKERD_RSS_LIMIT_MB="0" disables RSS trigger
    const recycledWhenDisabled = await fx.workerdHost.recycleIfNeeded();
    assert.equal(recycledWhenDisabled, false);
    assert.equal(fx.workerdHost.getRecycleCount(), 0);

    // (c) Concurrent recycleIfNeeded() during in-flight executeCode() does not fail or dispose mid-flight
    const execPromise = fx.workerdHost.executeCode({
      code: `async () => {
        await mcp.mock_stdio.slow_op({ delayMs: 250 });
        return "in-flight-ok";
      }`,
      timeoutMs: 10_000,
    });
    await new Promise((r) => setTimeout(r, 40));
    const concurrentRecycle = await fx.workerdHost.recycleIfNeeded({ rssLimitMb: 1 });
    assert.equal(concurrentRecycle, false);
    const execRes = await execPromise;
    assert.equal(execRes.status, "COMPLETED");
    assert.equal(execRes.data, "in-flight-ok");

    // (a) dispose() while/after recycle does not resurrect Miniflare
    const recycleRace = fx.workerdHost.recycleIfNeeded({ rssLimitMb: 1 });
    const disposeRace = fx.workerdHost.dispose();
    await Promise.all([recycleRace, disposeRace]);
    assert.equal(fx.workerdHost.isDisposed(), true);
    const afterDispose = await fx.workerdHost.recycleIfNeeded({ rssLimitMb: 1 });
    assert.equal(afterDispose, false);
    await assert.rejects(() => fx.workerdHost.start(), /disposed/i);
  } finally {
    if (prevRssEnv === undefined) delete process.env.CODEMODE_WORKERD_RSS_LIMIT_MB;
    else process.env.CODEMODE_WORKERD_RSS_LIMIT_MB = prevRssEnv;
    await fx.cleanup();
  }
});
