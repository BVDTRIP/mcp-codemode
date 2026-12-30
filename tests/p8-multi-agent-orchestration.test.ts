import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { McpRegistry } from "../src/registry/sqlite-registry.ts";
import { McpConnectionManager } from "../src/connection/connection-manager.ts";
import { PolicyEngine } from "../src/execution/policy-engine.ts";
import { ExecutionRouter } from "../src/execution/execution-router.ts";
import { ServerSemaphorePool } from "../src/execution/server-semaphore.ts";
import { AgentCoordinator, CoordinatorError } from "../src/orchestration/agent-coordinator.ts";
import { WorkflowDagEngine } from "../src/execution/workflow-dag-engine.ts";
import type { AgentContext } from "../src/types.ts";
import type { RawMcpTool } from "../src/connection/connection-manager.ts";

function makeTempDb(): { dir: string; registry: McpRegistry; cleanup: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codemode-p8-"));
  const registry = new McpRegistry(path.join(dir, "registry.sqlite"));
  return {
    dir,
    registry,
    cleanup: () => {
      registry.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function makePolicy(registry: McpRegistry): PolicyEngine {
  return new PolicyEngine(registry.db, {
    defaultAction: "allow",
    defaultRateLimitPerMin: 1000,
    serverPolicies: {},
    toolPatternPolicies: [],
    toolOverrides: {},
  });
}

function registerTool(
  registry: McpRegistry,
  serverId: string,
  toolName: string,
  opts: {
    riskClass?: "read_only" | "mutating" | "destructive" | "external_network";
    readOnlyHint?: boolean;
    idempotentHint?: boolean;
  } = {},
): void {
  const tool: RawMcpTool = {
    name: toolName,
    description: `${toolName} tool`,
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string" },
        query: { type: "string" },
        value: { type: "string" },
      },
    },
    annotations: {
      ...(opts.readOnlyHint !== undefined ? { readOnlyHint: opts.readOnlyHint } : {}),
      ...(opts.idempotentHint !== undefined ? { idempotentHint: opts.idempotentHint } : {}),
    },
  };
  registry.upsertServer({
    serverId,
    transport: "stdio",
    originSource: "test",
    state: "CONNECTED",
    toolCount: 1,
  });
  registry.upsertCapabilities(serverId, [tool], "LIVE_MCP", {
    enrichment: {
      riskClass: opts.riskClass ?? (opts.readOnlyHint ? "read_only" : "mutating"),
      policyAction: "allow",
      enabledInPilot: true,
    },
  });
}

test("P8: concurrent identical read_only calls from two agents in same scope deduplicate via singleflight; different scopes do not share", async () => {
  const { registry, cleanup } = makeTempDb();
  const prevP8 = process.env.CODEMODE_ENABLE_P8;
  process.env.CODEMODE_ENABLE_P8 = "true";
  try {
    registerTool(registry, "docs", "search_docs", { readOnlyHint: true, riskClass: "read_only" });

    let upstreamCalls = 0;
    const connMgr = {
      callTool: async (_serverId: string, _toolName: string, args: Record<string, unknown>) => {
        upstreamCalls += 1;
        const callNum = upstreamCalls;
        await new Promise((r) => setTimeout(r, 40));
        return {
          content: [{ type: "text", text: JSON.stringify({ callNum, query: args.query }) }],
        };
      },
    } as unknown as McpConnectionManager;

    const coordinator = new AgentCoordinator({ db: registry.db });
    const router = new ExecutionRouter({
      registry,
      connectionManager: connMgr,
      policyEngine: makePolicy(registry),
      getEnabledServers: () => new Set(["docs"]),
      activeProfileName: () => "test",
      agentCoordinator: coordinator,
    });

    const codexCtx: AgentContext = { agentId: "codex", sessionId: "sess-codex-1", projectId: "proj-a" };
    const agyCtx: AgentContext = { agentId: "antigravity", sessionId: "sess-agy-1", projectId: "proj-a" };
    const otherScopeCtx: AgentContext = { agentId: "antigravity", sessionId: "sess-agy-2", projectId: "proj-b" };

    const [r1, r2, r3] = await Promise.all([
      router.executeSingle({
        capabilityId: "docs__search_docs",
        arguments: { query: "sqlite wal" },
        agentContext: codexCtx,
      }),
      router.executeSingle({
        capabilityId: "docs__search_docs",
        arguments: { query: "sqlite wal" },
        agentContext: agyCtx,
      }),
      router.executeSingle({
        capabilityId: "docs__search_docs",
        arguments: { query: "sqlite wal" },
        agentContext: otherScopeCtx,
      }),
    ]);

    assert.equal(r1.status, "COMPLETED");
    assert.equal(r2.status, "COMPLETED");
    assert.equal(r3.status, "COMPLETED");
    // Same scope (proj-a) deduplicates to 1 call; different scope (proj-b) gets its own call.
    assert.equal(upstreamCalls, 2);
    assert.deepEqual(r1.data, r2.data);
    assert.notEqual((r1.data as { callNum: number }).callNum, (r3.data as { callNum: number }).callNum);
  } finally {
    if (prevP8 === undefined) delete process.env.CODEMODE_ENABLE_P8;
    else process.env.CODEMODE_ENABLE_P8 = prevP8;
    cleanup();
  }
});

test("P8: concurrent mutating calls are never deduplicated and serialize via write lock (wait) or throw WRITE_CONFLICT (fail_fast)", async () => {
  const { registry, cleanup } = makeTempDb();
  const prevP8 = process.env.CODEMODE_ENABLE_P8;
  process.env.CODEMODE_ENABLE_P8 = "true";
  try {
    registerTool(registry, "fs", "write_file", { readOnlyHint: false, riskClass: "mutating" });

    let active = 0;
    let maxActive = 0;
    let upstreamCalls = 0;
    const connMgr = {
      callTool: async () => {
        upstreamCalls += 1;
        active += 1;
        if (active > maxActive) maxActive = active;
        await new Promise((r) => setTimeout(r, 35));
        active -= 1;
        return { content: [{ type: "text", text: JSON.stringify({ call: upstreamCalls }) }] };
      },
    } as unknown as McpConnectionManager;

    const coordinator = new AgentCoordinator({ db: registry.db });
    const router = new ExecutionRouter({
      registry,
      connectionManager: connMgr,
      policyEngine: makePolicy(registry),
      getEnabledServers: () => new Set(["fs"]),
      activeProfileName: () => "test",
      agentCoordinator: coordinator,
    });

    const [r1, r2] = await Promise.all([
      router.executeSingle({
        capabilityId: "fs__write_file",
        arguments: { path: "src/index.ts", value: "v1" },
        agentContext: { agentId: "codex", sessionId: "s-m1", projectId: "proj-a" },
      }),
      router.executeSingle({
        capabilityId: "fs__write_file",
        arguments: { path: "src/index.ts", value: "v1" },
        agentContext: { agentId: "antigravity", sessionId: "s-m2", projectId: "proj-a" },
      }),
    ]);

    assert.equal(r1.status, "COMPLETED");
    assert.equal(r2.status, "COMPLETED");
    assert.equal(upstreamCalls, 2);
    assert.equal(maxActive, 1, "mutating calls on same resource must not overlap");

    // Verify fail_fast throws WRITE_CONFLICT
    const resourceKey = coordinator.extractResourceKey("fs", "write_file", { path: "src/index.ts" });
    const release = await coordinator.acquireWriteLock(resourceKey, "codex", "s-m1", "fail_fast", 5000);
    try {
      await assert.rejects(
        () => coordinator.acquireWriteLock(resourceKey, "antigravity", "s-m2", "fail_fast"),
        (err: unknown) => err instanceof CoordinatorError && err.code === "WRITE_CONFLICT",
      );
    } finally {
      release();
    }
  } finally {
    if (prevP8 === undefined) delete process.env.CODEMODE_ENABLE_P8;
    else process.env.CODEMODE_ENABLE_P8 = prevP8;
    cleanup();
  }
});

test("P8: per-agent quota throttles noisy agent without starving others; semaphore respects priority then FIFO", async () => {
  const { registry, cleanup } = makeTempDb();
  const prevP8 = process.env.CODEMODE_ENABLE_P8;
  process.env.CODEMODE_ENABLE_P8 = "true";
  try {
    const coordinator = new AgentCoordinator({
      db: registry.db,
      quotaCapacity: 2,
      quotaRefillPerSec: 0.5,
    });

    assert.equal(coordinator.checkQuota("noisy").allowed, true);
    assert.equal(coordinator.checkQuota("noisy").allowed, true);
    const blocked = coordinator.checkQuota("noisy");
    assert.equal(blocked.allowed, false);
    assert.ok((blocked.retryAfterMs ?? 0) > 0);

    // Other agent is unaffected
    assert.equal(coordinator.checkQuota("quiet").allowed, true);

    // Router surfaces QUOTA_EXCEEDED
    registerTool(registry, "util", "ping", { readOnlyHint: true, riskClass: "read_only" });
    const connMgr = {
      callTool: async () => ({ content: [{ type: "text", text: "pong" }] }),
    } as unknown as McpConnectionManager;
    const router = new ExecutionRouter({
      registry,
      connectionManager: connMgr,
      policyEngine: makePolicy(registry),
      getEnabledServers: () => new Set(["util"]),
      activeProfileName: () => "test",
      agentCoordinator: coordinator,
    });
    const denied = await router.executeSingle({
      capabilityId: "util__ping",
      arguments: {},
      agentContext: { agentId: "noisy", sessionId: "s-noisy" },
    });
    assert.equal(denied.status, "DENIED");
    assert.equal(denied.error?.code, "QUOTA_EXCEEDED");

    // Priority semaphore ordering: higher priority jumps queue, FIFO within equal priority
    const sem = new ServerSemaphorePool({ defaultLimit: 1 });
    const order: string[] = [];
    const rel0 = await sem.acquire("srv", undefined, 0);

    const pLow1 = sem.acquire("srv", undefined, 0).then((r) => { order.push("low-1"); r(); });
    const pLow2 = sem.acquire("srv", undefined, 0).then((r) => { order.push("low-2"); r(); });
    const pHigh1 = sem.acquire("srv", undefined, 10).then((r) => { order.push("high-1"); r(); });
    const pHigh2 = sem.acquire("srv", undefined, 10).then((r) => { order.push("high-2"); r(); });
    const pMid = sem.acquire("srv", undefined, 5).then((r) => { order.push("mid-1"); r(); });

    rel0();
    await Promise.all([pLow1, pLow2, pHigh1, pHigh2, pMid]);
    assert.deepEqual(order, ["high-1", "high-2", "mid-1", "low-1", "low-2"]);
  } finally {
    if (prevP8 === undefined) delete process.env.CODEMODE_ENABLE_P8;
    else process.env.CODEMODE_ENABLE_P8 = prevP8;
    cleanup();
  }
});

test("P8: session ownership blocks cross-agent hijack with SESSION_OWNERSHIP_DENIED", () => {
  const { registry, cleanup } = makeTempDb();
  try {
    const coordinator = new AgentCoordinator({ db: registry.db });
    coordinator.registerSession({ agentId: "codex", sessionId: "sess-owner-1", projectId: "proj-a" });
    assert.doesNotThrow(() => coordinator.assertSessionOwnership("sess-owner-1", "codex"));
    assert.throws(
      () => coordinator.assertSessionOwnership("sess-owner-1", "antigravity"),
      (err: unknown) => err instanceof CoordinatorError && err.code === "SESSION_OWNERSHIP_DENIED",
    );
    assert.throws(
      () => coordinator.registerSession({ agentId: "antigravity", sessionId: "sess-owner-1" }),
      (err: unknown) => err instanceof CoordinatorError && err.code === "SESSION_OWNERSHIP_DENIED",
    );
  } finally {
    cleanup();
  }
});

test("P8: shared context respects TTL expiration and owner visibility", async () => {
  const { registry, cleanup } = makeTempDb();
  try {
    const coordinator = new AgentCoordinator({ db: registry.db });
    coordinator.setSharedContext("ns-a", "token-meta", { rev: 1 }, "codex", 60);

    assert.deepEqual(coordinator.getSharedContext("ns-a", "token-meta"), { rev: 1 });
    assert.deepEqual(coordinator.getSharedContext("ns-a", "token-meta", "codex"), { rev: 1 });
    assert.equal(coordinator.getSharedContext("ns-a", "token-meta", "antigravity"), undefined);
    assert.throws(
      () => coordinator.setSharedContext("ns-a", "token-meta", { rev: 2 }, "antigravity", 1000),
      (err: unknown) => err instanceof CoordinatorError && err.code === "SESSION_OWNERSHIP_DENIED",
    );

    await new Promise((r) => setTimeout(r, 85));
    assert.equal(coordinator.getSharedContext("ns-a", "token-meta"), undefined);
  } finally {
    cleanup();
  }
});

test("P8 regression: executionId ownership blocks cross-agent resume and DAG cancel checks agentId", async () => {
  const { registry, cleanup } = makeTempDb();
  const prevP8 = process.env.CODEMODE_ENABLE_P8;
  const prevP6 = process.env.CODEMODE_ENABLE_P6;
  process.env.CODEMODE_ENABLE_P8 = "true";
  process.env.CODEMODE_ENABLE_P6 = "true";
  try {
    registerTool(registry, "docs", "read_item", { readOnlyHint: true, riskClass: "read_only" });
    const connMgr = {
      callTool: async () => ({ content: [{ type: "text", text: JSON.stringify({ ok: true }) }] }),
    } as unknown as McpConnectionManager;
    const coordinator = new AgentCoordinator({ db: registry.db });
    const policy = makePolicy(registry);
    const router = new ExecutionRouter({
      registry,
      connectionManager: connMgr,
      policyEngine: policy,
      getEnabledServers: () => new Set(["docs"]),
      activeProfileName: () => "test",
      agentCoordinator: coordinator,
    });

    // Execute workflow owned by codex with explicit executionId
    const wfId = "wf_owner_test_1";
    const ok = await router.executeWorkflow({
      executionId: wfId,
      steps: [{ id: "s1", capabilityId: "docs__read_item", arguments: { query: "a" } }],
      agentContext: { agentId: "codex", sessionId: "sess-codex-wf", projectId: "proj-a" },
    });
    assert.equal(ok.status, "COMPLETED");

    // Cross-agent resume on same executionId must be denied
    const hijacked = await router.executeWorkflow({
      executionId: wfId,
      steps: [{ id: "s1", capabilityId: "docs__read_item", arguments: { query: "a" } }],
      agentContext: { agentId: "antigravity", sessionId: "sess-agy-wf", projectId: "proj-a" },
    });
    assert.equal(hijacked.status, "DENIED");
    assert.equal(hijacked.error?.code, "SESSION_OWNERSHIP_DENIED");

    // DAG cancel checks ownership when agentId is provided
    const dag = new WorkflowDagEngine({
      registry,
      policyEngine: policy,
      router,
      getEnabledServers: () => new Set(["docs"]),
      agentCoordinator: coordinator,
    });
    assert.throws(
      () => dag.cancel(wfId, "antigravity"),
      (err: unknown) => err instanceof CoordinatorError && err.code === "SESSION_OWNERSHIP_DENIED",
    );
    assert.equal(dag.cancel(wfId, "codex"), false);
  } finally {
    if (prevP8 === undefined) delete process.env.CODEMODE_ENABLE_P8;
    else process.env.CODEMODE_ENABLE_P8 = prevP8;
    if (prevP6 === undefined) delete process.env.CODEMODE_ENABLE_P6;
    else process.env.CODEMODE_ENABLE_P6 = prevP6;
    cleanup();
  }
});

test("P8 regression: singleflight is skipped when caller provides AbortSignal", async () => {
  const { registry, cleanup } = makeTempDb();
  const prevP8 = process.env.CODEMODE_ENABLE_P8;
  process.env.CODEMODE_ENABLE_P8 = "true";
  try {
    registerTool(registry, "docs", "slow_read", { readOnlyHint: true, riskClass: "read_only" });
    let upstreamCalls = 0;
    const connMgr = {
      callTool: async (
        _serverId: string,
        _toolName: string,
        _args: Record<string, unknown>,
        _timeoutMs?: number,
        opts?: { signal?: AbortSignal },
      ) => {
        upstreamCalls += 1;
        const callNum = upstreamCalls;
        await new Promise((resolve, reject) => {
          const timer = setTimeout(resolve, 40);
          opts?.signal?.addEventListener("abort", () => {
            clearTimeout(timer);
            const err = new Error("aborted");
            err.name = "AbortError";
            reject(err);
          }, { once: true });
        });
        return { content: [{ type: "text", text: JSON.stringify({ callNum }) }] };
      },
    } as unknown as McpConnectionManager;

    const coordinator = new AgentCoordinator({ db: registry.db });
    const router = new ExecutionRouter({
      registry,
      connectionManager: connMgr,
      policyEngine: makePolicy(registry),
      getEnabledServers: () => new Set(["docs"]),
      activeProfileName: () => "test",
      agentCoordinator: coordinator,
    });

    const controller = new AbortController();
    const callA = router.invokeValidatedTool({
      capabilityId: "docs__slow_read",
      arguments: { query: "shared" },
      executionId: "exec_abort_a",
      signal: controller.signal,
      agentContext: { agentId: "codex", sessionId: "sess-a", projectId: "proj-a" },
    });
    const callB = router.invokeValidatedTool({
      capabilityId: "docs__slow_read",
      arguments: { query: "shared" },
      executionId: "exec_abort_b",
      agentContext: { agentId: "antigravity", sessionId: "sess-b", projectId: "proj-a" },
    });

    setTimeout(() => controller.abort(), 10);
    const [resA, resB] = await Promise.all([callA, callB]);

    assert.equal(upstreamCalls, 2, "call with AbortSignal must not share singleflight");
    assert.equal(resA.ok, false);
    assert.equal(resB.ok, true);
  } finally {
    if (prevP8 === undefined) delete process.env.CODEMODE_ENABLE_P8;
    else process.env.CODEMODE_ENABLE_P8 = prevP8;
    cleanup();
  }
});
