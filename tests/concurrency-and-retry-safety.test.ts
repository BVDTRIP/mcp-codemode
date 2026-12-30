import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ServerSemaphorePool } from "../src/execution/server-semaphore.ts";
import { McpConnectionManager } from "../src/connection/connection-manager.ts";
import { McpRegistry } from "../src/registry/sqlite-registry.ts";
import { PolicyEngine } from "../src/execution/policy-engine.ts";
import { ExecutionRouter } from "../src/execution/execution-router.ts";
import { startLoopbackBridge } from "../src/bridge/loopback-rpc-server.ts";
import { WorkerdCodeModeHost } from "../src/worker/workerd-host.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const MOCK_SERVER = path.join(__dirname, "fixtures", "mock-stdio-mcp.mjs");

function createTempMockServerScript(tmpDir: string, counterFile: string): string {
  const sdkServerUrl = pathToFileURL(
    path.join(REPO_ROOT, "node_modules/@modelcontextprotocol/sdk/dist/esm/server/index.js"),
  ).href;
  const sdkStdioUrl = pathToFileURL(
    path.join(REPO_ROOT, "node_modules/@modelcontextprotocol/sdk/dist/esm/server/stdio.js"),
  ).href;
  const sdkTypesUrl = pathToFileURL(
    path.join(REPO_ROOT, "node_modules/@modelcontextprotocol/sdk/dist/esm/types.js"),
  ).href;

  const scriptPath = path.join(tmpDir, "temp-concurrency-eof-mcp.mjs");
  const source = `
import fs from "node:fs";
import { Server } from ${JSON.stringify(sdkServerUrl)};
import { StdioServerTransport } from ${JSON.stringify(sdkStdioUrl)};
import { CallToolRequestSchema, ListToolsRequestSchema } from ${JSON.stringify(sdkTypesUrl)};

const COUNTER_FILE = ${JSON.stringify(counterFile)};

function bumpCounter(key) {
  let state = {};
  try {
    state = JSON.parse(fs.readFileSync(COUNTER_FILE, "utf-8"));
  } catch {}
  state[key] = (state[key] || 0) + 1;
  fs.writeFileSync(COUNTER_FILE, JSON.stringify(state), "utf-8");
  return state[key];
}

let inFlight = 0;
let maxInFlight = 0;

const server = new Server(
  { name: "temp-concurrency-eof-mcp", version: "1.0.0" },
  { capabilities: { tools: {} } },
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: "slow_work",
      description: "Tracks in-flight concurrency during delayed execution",
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "integer" },
          delayMs: { type: "integer" },
        },
        required: ["id"],
      },
      annotations: { readOnlyHint: true },
    },
    {
      name: "mutate_eof",
      description: "Non-idempotent tool that crashes with EOF on first call",
      inputSchema: {
        type: "object",
        properties: { payload: { type: "string" } },
      },
    },
    {
      name: "readonly_eof",
      description: "Read-only tool that crashes with EOF on first call and succeeds on retry",
      inputSchema: {
        type: "object",
        properties: { query: { type: "string" } },
      },
      annotations: { readOnlyHint: true },
    },
    {
      name: "idempotent_eof",
      description: "Idempotent tool that crashes with EOF on first call and succeeds on retry",
      inputSchema: {
        type: "object",
        properties: { key: { type: "string" } },
      },
      annotations: { idempotentHint: true },
    },
  ],
}));

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const { name, arguments: args = {} } = req.params;
  if (name === "slow_work") {
    inFlight++;
    if (inFlight > maxInFlight) maxInFlight = inFlight;
    const delayMs = Number(args.delayMs ?? 30);
    await new Promise((r) => setTimeout(r, delayMs));
    const observedMax = maxInFlight;
    const current = inFlight;
    inFlight--;
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify({ id: args.id, current, maxInFlight: observedMax }),
        },
      ],
    };
  }
  if (name === "mutate_eof" || name === "readonly_eof" || name === "idempotent_eof") {
    const attempt = bumpCounter(name);
    if (attempt === 1) {
      process.exit(1);
    }
    return {
      content: [{ type: "text", text: JSON.stringify({ tool: name, attempt }) }],
    };
  }
  return { isError: true, content: [{ type: "text", text: "Unknown tool" }] };
});

const transport = new StdioServerTransport();
await server.connect(transport);
`;
  fs.writeFileSync(scriptPath, source, "utf-8");
  return scriptPath;
}

test("ServerSemaphorePool enforces per-server defaults and caps 12 concurrent calls at maxConcurrent = 2", async () => {
  const pool = new ServerSemaphorePool();
  assert.equal(pool.getLimit("generic-stdio"), 4);
  pool.configureFromServerConfig({
    serverId: "http-srv",
    transport: "streamable-http",
  });
  assert.equal(pool.getLimit("http-srv"), 16);
  pool.configureFromServerConfig({
    serverId: "capability-wiki",
    transport: "stdio",
  });
  assert.equal(pool.getLimit("capability-wiki"), 1);
  pool.configureFromServerConfig({
    serverId: "capped-srv",
    transport: "stdio",
    maxConcurrent: 2,
  });
  assert.equal(pool.getLimit("capped-srv"), 2);

  let inFlight = 0;
  let maxObservedInFlight = 0;
  const results = await Promise.all(
    Array.from({ length: 12 }, async (_, idx) => {
      const release = await pool.acquire("capped-srv");
      try {
        inFlight++;
        if (inFlight > maxObservedInFlight) maxObservedInFlight = inFlight;
        await new Promise((r) => setTimeout(r, 15));
        return idx;
      } finally {
        inFlight--;
        release();
      }
    }),
  );

  assert.equal(results.length, 12);
  assert.equal(maxObservedInFlight, 2);

  // End-to-end through McpConnectionManager with maxConcurrent = 2
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-conc-cap-"));
  const counterFile = path.join(tmpDir, "counters.json");
  const scriptPath = createTempMockServerScript(tmpDir, counterFile);
  const mgr = new McpConnectionManager();
  try {
    mgr.registerServer({
      serverId: "capped-mcp",
      transport: "stdio",
      command: process.execPath,
      args: [scriptPath],
      maxConcurrent: 2,
      originSource: "test",
    });

    const callResults = await Promise.all(
      Array.from({ length: 12 }, (_, idx) =>
        mgr.callTool("capped-mcp", "slow_work", { id: idx, delayMs: 25 }, 10_000),
      ),
    );
    assert.equal(callResults.length, 12);
    const parsed = callResults.map((r) => JSON.parse(String(r.content[0].text)));
    const maxObserved = Math.max(...parsed.map((p) => Number(p.maxInFlight)));
    assert.ok(maxObserved <= 2, `Expected maxObservedInFlight <= 2, got ${maxObserved}`);
    assert.ok(maxObserved >= 1);
  } finally {
    await mgr.closeAll();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("AbortSignal cancels queued/waiting call immediately with AbortError without leaking semaphore permits", async () => {
  const pool = new ServerSemaphorePool();
  pool.configureServer("single-slot", 1);

  // Pre-aborted signal rejects immediately
  const preAborted = new AbortController();
  preAborted.abort();
  await assert.rejects(
    () => pool.acquire("single-slot", preAborted.signal),
    (err: unknown) => err instanceof Error && err.name === "AbortError",
  );

  // Hold the single permit
  const releaseFirst = await pool.acquire("single-slot");

  // Queue a second waiter and abort it while waiting
  const ac = new AbortController();
  const queuedPromise = pool.acquire("single-slot", ac.signal);
  ac.abort();

  await assert.rejects(
    () => queuedPromise,
    (err: unknown) => err instanceof Error && err.name === "AbortError",
  );

  // Release first permit and verify subsequent acquire succeeds (no leaked permit)
  releaseFirst();
  const releaseThird = await pool.acquire("single-slot");
  releaseThird();

  // End-to-end through McpConnectionManager.callTool with maxConcurrent = 1
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-abort-test-"));
  const counterFile = path.join(tmpDir, "counters.json");
  const scriptPath = createTempMockServerScript(tmpDir, counterFile);
  const mgr = new McpConnectionManager();
  try {
    mgr.registerServer({
      serverId: "abort-mcp",
      transport: "stdio",
      command: process.execPath,
      args: [scriptPath],
      maxConcurrent: 1,
      originSource: "test",
    });

    const firstCall = mgr.callTool("abort-mcp", "slow_work", { id: 1, delayMs: 120 }, 10_000);
    const queuedAc = new AbortController();
    const secondCall = mgr.callTool(
      "abort-mcp",
      "slow_work",
      { id: 2, delayMs: 10 },
      10_000,
      { signal: queuedAc.signal },
    );

    setTimeout(() => queuedAc.abort(), 15);

    await assert.rejects(
      () => secondCall,
      (err: unknown) => err instanceof Error && err.name === "AbortError",
    );

    const firstRes = await firstCall;
    assert.equal(JSON.parse(String(firstRes.content[0].text)).id, 1);

    // Subsequent call succeeds without permit leak
    const thirdRes = await mgr.callTool("abort-mcp", "slow_work", { id: 3, delayMs: 10 }, 10_000);
    assert.equal(JSON.parse(String(thirdRes.content[0].text)).id, 3);

    // Concurrent disconnects serialize cleanly
    await Promise.all([mgr.disconnect("abort-mcp"), mgr.disconnect("abort-mcp")]);
    assert.equal(mgr.isConnected("abort-mcp"), false);
  } finally {
    await mgr.closeAll();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("EOF auto-retry runs only for readOnlyHint/idempotentHint tools and never for non-idempotent tools", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-eof-retry-"));
  const counterFile = path.join(tmpDir, "counters.json");
  const scriptPath = createTempMockServerScript(tmpDir, counterFile);
  const reg = new McpRegistry(path.join(tmpDir, "reg.sqlite"));
  const mgr = new McpConnectionManager();

  try {
    reg.upsertServer({
      serverId: "eof-srv",
      transport: "stdio",
      command: process.execPath,
      args: [scriptPath],
      originSource: "test",
      state: "REGISTERED",
      toolCount: 0,
    });
    mgr.registerServer({
      serverId: "eof-srv",
      transport: "stdio",
      command: process.execPath,
      args: [scriptPath],
      originSource: "test",
    });

    await reg.refreshFromLive("eof-srv", mgr, { enabledInPilot: true });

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
      getEnabledServers: () => new Set(["eof-srv"]),
      activeProfileName: () => "pilot",
      auditLogPath: path.join(tmpDir, "audit.jsonl"),
    });

    // 1. Non-idempotent / unannotated tool: must NOT retry on EOF
    const mutateRes = await router.executeSingle({
      capabilityId: "eof-srv__mutate_eof",
      arguments: { payload: "once" },
    });
    assert.equal(mutateRes.status, "FAILED");
    const countsAfterMutate = JSON.parse(fs.readFileSync(counterFile, "utf-8"));
    assert.equal(countsAfterMutate.mutate_eof, 1);

    // 2. readOnlyHint: true tool: retries once on EOF and succeeds
    const readRes = await router.executeSingle({
      capabilityId: "eof-srv__readonly_eof",
      arguments: { query: "status" },
    });
    assert.equal(readRes.status, "COMPLETED");
    assert.deepEqual(readRes.data, { tool: "readonly_eof", attempt: 2 });
    const countsAfterRead = JSON.parse(fs.readFileSync(counterFile, "utf-8"));
    assert.equal(countsAfterRead.readonly_eof, 2);

    // 3. idempotentHint: true tool: retries once on EOF and succeeds
    const idempRes = await router.executeSingle({
      capabilityId: "eof-srv__idempotent_eof",
      arguments: { key: "k1" },
    });
    assert.equal(idempRes.status, "COMPLETED");
    assert.deepEqual(idempRes.data, { tool: "idempotent_eof", attempt: 2 });
    const countsAfterIdemp = JSON.parse(fs.readFileSync(counterFile, "utf-8"));
    assert.equal(countsAfterIdemp.idempotent_eof, 2);
  } finally {
    await mgr.closeAll();
    reg.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("mode='code' with throwOnError: false returns { ok: false, error } containing SCHEMA_VALIDATION_FAILED on router error", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-throw-on-err-"));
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
    auditLogPath: path.join(tmpDir, "audit.jsonl"),
  });

  const bridge = await startLoopbackBridge({ router, registry: reg });
  const workerdHost = new WorkerdCodeModeHost({
    bridgeUrl: bridge.url,
    bridgeBearerToken: bridge.bearerToken,
    bridge,
  });

  try {
    await workerdHost.start();
    const res = await workerdHost.executeCode({
      code: `async () => {
        return await mcp.mock_stdio.echo_json({ count: 0 }, { throwOnError: false });
      }`,
      timeoutMs: 15_000,
    });

    assert.equal(res.status, "COMPLETED");
    assert.equal((res.data as any)?.ok, false);
    assert.match(JSON.stringify(res.data), /SCHEMA_VALIDATION_FAILED/);
  } finally {
    await workerdHost.dispose();
    await bridge.close();
    await mgr.closeAll();
    reg.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
