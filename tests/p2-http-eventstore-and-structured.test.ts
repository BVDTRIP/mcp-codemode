import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { McpConnectionManager } from "../src/connection/connection-manager.ts";
import { CapabilityDiscoveryEngine } from "../src/discovery/discovery-engine.ts";
import { ExecutionRouter } from "../src/execution/execution-router.ts";
import { PolicyEngine, type PolicyConfig } from "../src/execution/policy-engine.ts";
import type { GatewayRuntime } from "../src/mcp-gateway/cli-runtime.ts";
import {
  createCodeModeMcpServer,
  formatExecuteCallToolResult,
} from "../src/mcp-gateway/codemode-mcp-server.ts";
import { startHttpCodeModeServer } from "../src/mcp-gateway/http-server.ts";
import { SqliteEventStore } from "../src/mcp-gateway/sqlite-event-store.ts";
import { McpRegistry } from "../src/registry/sqlite-registry.ts";
import type { ExecuteResponse } from "../src/types.ts";

const TEST_POLICY: PolicyConfig = {
  defaultAction: "allow",
  defaultRateLimitPerMin: 90,
  serverPolicies: {},
  toolPatternPolicies: [],
  toolOverrides: {},
};

function makeTestRuntime(tmpDir: string): {
  registry: McpRegistry;
  runtime: GatewayRuntime;
} {
  const enabledServers = new Set<string>(["fastsh"]);
  const registry = new McpRegistry(path.join(tmpDir, "registry-p2-test.sqlite"));
  registry.upsertServer({
    serverId: "fastsh",
    transport: "stdio",
    command: "echo",
    args: [],
    originSource: "test",
    state: "REGISTERED",
    toolCount: 0,
  });
  registry.upsertCapabilities(
    "fastsh",
    [
      {
        name: "run",
        description: "Run a shell command",
        inputSchema: {
          type: "object",
          properties: { cmd: { type: "string" } },
          required: ["cmd"],
        },
      },
    ],
    "CACHE_SNAPSHOT",
  );

  const connectionManager = new McpConnectionManager();
  const policyEngine = new PolicyEngine(registry.db, TEST_POLICY);
  const discovery = new CapabilityDiscoveryEngine(
    registry,
    () => enabledServers,
    (cap) => policyEngine.evaluate(cap).action,
  );
  const router = new ExecutionRouter({
    registry,
    connectionManager,
    policyEngine,
    getEnabledServers: () => enabledServers,
    activeProfileName: () => "test-profile",
  });
  const runtime: GatewayRuntime = {
    registry,
    connectionManager,
    policyEngine,
    discovery,
    router,
    getEnabledServers: () => enabledServers,
    getActiveProfile: () => "test-profile",
    getWorkerdHost: async () => {
      throw new Error("workerd not started in unit test");
    },
    refreshLiveServers: async () => ({}),
    close: async () => {
      await connectionManager.closeAll();
      registry.close();
    },
  };
  return { registry, runtime };
}

test("SqliteEventStore replays strictly after lastEventId for matching streamId in order", async () => {
  const store = new SqliteEventStore(":memory:");
  try {
    const m1: JSONRPCMessage = { jsonrpc: "2.0", method: "notifications/message", params: { seq: 1 } };
    const m2: JSONRPCMessage = { jsonrpc: "2.0", method: "notifications/message", params: { seq: 2 } };
    const mOther: JSONRPCMessage = { jsonrpc: "2.0", method: "notifications/message", params: { seq: 99 } };
    const m3: JSONRPCMessage = { jsonrpc: "2.0", method: "notifications/message", params: { seq: 3 } };

    const id1 = await store.storeEvent("stream-a", m1);
    const id2 = await store.storeEvent("stream-a", m2);
    await store.storeEvent("stream-b", mOther);
    const id3 = await store.storeEvent("stream-a", m3);

    assert.equal(await store.getStreamIdForEventId(id1), "stream-a");

    const replayed: Array<{ eventId: string; message: JSONRPCMessage }> = [];
    const returnedStreamId = await store.replayEventsAfter(id1, {
      send: async (eventId, message) => {
        replayed.push({ eventId, message });
      },
    });

    assert.equal(returnedStreamId, "stream-a");
    assert.equal(replayed.length, 2);
    assert.equal(replayed[0].eventId, id2);
    assert.deepEqual(replayed[0].message, m2);
    assert.equal(replayed[1].eventId, id3);
    assert.deepEqual(replayed[1].message, m3);
  } finally {
    store.close();
  }
});

test("SqliteEventStore prunes beyond maxEvents and expired ttlMs rows", async () => {
  let fakeNow = 1_000_000;
  const store = new SqliteEventStore(":memory:", {
    maxEvents: 3,
    ttlMs: 5_000,
    now: () => fakeNow,
  });
  try {
    const id1 = await store.storeEvent("s1", { jsonrpc: "2.0", method: "m1" });
    fakeNow += 1_000;
    const id2 = await store.storeEvent("s1", { jsonrpc: "2.0", method: "m2" });
    fakeNow += 1_000;
    const id3 = await store.storeEvent("s1", { jsonrpc: "2.0", method: "m3" });
    fakeNow += 1_000;
    const id4 = await store.storeEvent("s1", { jsonrpc: "2.0", method: "m4" });

    // maxEvents=3 should have pruned id1
    assert.equal(store.count(), 3);
    assert.equal(await store.getStreamIdForEventId(id1), undefined);
    assert.equal(await store.getStreamIdForEventId(id2), "s1");

    // Advance clock so id2 and id3 expire (>5000ms old) while id4 remains valid
    fakeNow += 4_500;
    const replayed: string[] = [];
    await store.replayEventsAfter(id2, {
      send: async (eid) => {
        replayed.push(eid);
      },
    });
    // id2 expired so replay returns no events
    assert.equal(replayed.length, 0);
    assert.equal(await store.getStreamIdForEventId(id3), undefined);
    assert.equal(await store.getStreamIdForEventId(id4), "s1");
    assert.equal(store.count(), 1);
  } finally {
    store.close();
  }
});

test("SqliteEventStore redacts secret-like tokens before persisting to SQLite", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "p2-evt-redact-"));
  const dbPath = path.join(tmpDir, "events.sqlite");
  const store = new SqliteEventStore(dbPath);
  try {
    const fakeBearer = "Bearer superSecretTokenValue123456";
    const fakeGhPat = "" + "";
    const id1 = await store.storeEvent("s-sec", {
      jsonrpc: "2.0",
      method: "notifications/message",
      params: {
        authorization: fakeBearer,
        note: `leaked ${fakeGhPat} and ${fakeBearer}`,
      },
    });
    const id2 = await store.storeEvent("s-sec", {
      jsonrpc: "2.0",
      method: "notifications/message",
      params: {
        apiKey: "" + "",
        text: "Bearer anotherSecret987654",
      },
    });

    const replayed: JSONRPCMessage[] = [];
    await store.replayEventsAfter(id1, {
      send: async (_eid, msg) => {
        replayed.push(msg);
      },
    });

    assert.equal(replayed.length, 1);
    const serialized = JSON.stringify(replayed[0]);
    assert.doesNotMatch(serialized, new RegExp("sk-" + "1234567890abcdefghijklmnop"));
    assert.doesNotMatch(serialized, /anotherSecret987654/);
    assert.match(serialized, /REDACTED/);

    // Verify raw SQLite file bytes also do not contain secrets
    store.close();
    const rawBytes = fs.readFileSync(dbPath).toString("latin1");
    assert.doesNotMatch(rawBytes, /superSecretTokenValue123456/);
    assert.doesNotMatch(rawBytes, new RegExp("ghp_" + "AbCdEfGhIjKlMnOpQrStUvWxYz123456"));
    assert.doesNotMatch(rawBytes, new RegExp("sk-" + "1234567890abcdefghijklmnop"));
    assert.ok(id2.length > 0);
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("startHttpCodeModeServer statefulSessions=true issues Mcp-Session-Id and accepts subsequent requests; false stays stateless", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "p2-http-stateful-"));
  const { runtime } = makeTestRuntime(tmpDir);

  try {
    // 1. Stateful mode
    const eventStore = new SqliteEventStore(":memory:");
    const statefulSrv = await startHttpCodeModeServer(runtime, 0, "127.0.0.1", {
      statefulSessions: true,
      eventStore,
      sessionIdleTtlMs: 60_000,
    });
    try {
      const initRes = await fetch(statefulSrv.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: "test-stateful", version: "1.0.0" },
          },
        }),
      });
      assert.equal(initRes.status, 200);
      const sessionId = initRes.headers.get("mcp-session-id");
      assert.ok(sessionId && sessionId.length > 0, "expected mcp-session-id header on initialize");
      await initRes.text();

      // Subsequent request with Mcp-Session-Id succeeds
      const listRes = await fetch(statefulSrv.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-session-id": sessionId,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/list",
        }),
      });
      assert.equal(listRes.status, 200);
      const listBody = await listRes.text();
      assert.match(listBody, /search_capabilities/);

      // Stateless fallback when Mcp-Session-Id is absent on a non-initialize POST
      const statelessFallbackRes = await fetch(statefulSrv.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 4,
          method: "tools/list",
        }),
      });
      assert.equal(statelessFallbackRes.status, 200);
      assert.equal(statelessFallbackRes.headers.get("mcp-session-id"), null);
      const fallbackBody = await statelessFallbackRes.text();
      assert.match(fallbackBody, /search_capabilities/);

      // Unknown Mcp-Session-Id returns 404
      const badRes = await fetch(statefulSrv.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-session-id": "non-existent-session-id",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/list",
        }),
      });
      assert.equal(badRes.status, 404);
      await badRes.text();
    } finally {
      await statefulSrv.close();
      eventStore.close();
    }

    // 2. Stateless mode (statefulSessions: false)
    const statelessSrv = await startHttpCodeModeServer(runtime, 0, "127.0.0.1", {
      statefulSessions: false,
    });
    try {
      const initRes = await fetch(statelessSrv.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: "test-stateless", version: "1.0.0" },
          },
        }),
      });
      assert.equal(initRes.status, 200);
      assert.equal(initRes.headers.get("mcp-session-id"), null);
      await initRes.text();

      const transport = new StreamableHTTPClientTransport(new URL(statelessSrv.url));
      const client = new Client({ name: "stateless-client", version: "1.0.0" });
      await client.connect(transport);
      try {
        const tools = await client.listTools();
        assert.equal(tools.tools.length, 4);
      } finally {
        await transport.close();
      }
    } finally {
      await statelessSrv.close();
    }
  } finally {
    await runtime.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("formatExecuteCallToolResult and gateway handlers populate structuredContent alongside content[0].text", async () => {
  // 1. Direct formatExecuteCallToolResult test
  const sampleRes: ExecuteResponse = {
    executionId: "exec-1",
    mode: "single",
    status: "COMPLETED",
    durationMs: 12,
    invocationsCount: 1,
    serversTouched: ["fastsh"],
    rawResultBytes: 24,
    returnedBytes: 24,
    data: { ok: true, value: 42 },
  };
  const formatted = formatExecuteCallToolResult(sampleRes) as {
    isError: boolean;
    content: Array<{ type: string; text?: string }>;
    structuredContent?: Record<string, unknown>;
  };
  assert.equal(formatted.isError, false);
  assert.ok(formatted.structuredContent, "expected structuredContent on formatExecuteCallToolResult");
  assert.equal(formatted.structuredContent.executionId, "exec-1");
  assert.match(formatted.content[0].text ?? "", /\*\*COMPLETED\*\*/);

  // Explicit json mode preserves exact JSON parity in content[0].text
  const formattedJson = formatExecuteCallToolResult(sampleRes, { format: "json" }) as {
    isError: boolean;
    content: Array<{ type: string; text?: string }>;
    structuredContent?: Record<string, unknown>;
  };
  assert.deepEqual(JSON.parse(formattedJson.content[0].text ?? "{}"), formattedJson.structuredContent);

  // 2. End-to-end gateway handlers via InMemoryTransport
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "p2-structured-"));
  const { runtime } = makeTestRuntime(tmpDir);
  try {
    const server = createCodeModeMcpServer({
      discovery: runtime.discovery,
      router: runtime.router,
      getWorkerdHost: runtime.getWorkerdHost,
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "structured-test-client", version: "1.0.0" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      // search_capabilities
      const searchRes = await client.callTool({
        name: "search_capabilities",
        arguments: { query: "shell" },
      });
      assert.ok(searchRes.structuredContent, "search_capabilities must include structuredContent");
      assert.ok(Array.isArray((searchRes.structuredContent as Record<string, unknown>).results));
      assert.match((searchRes.content as Array<{ text: string }>)[0].text, /\*\*SEARCH\*\*/);

      // get_capability_details
      const detailsRes = await client.callTool({
        name: "get_capability_details",
        arguments: { capability_ids: ["fastsh__run"] },
      });
      assert.ok(detailsRes.structuredContent, "get_capability_details must include structuredContent");
      assert.equal((detailsRes.structuredContent as Record<string, unknown>).count, 1);
      assert.match((detailsRes.content as Array<{ text: string }>)[0].text, /fastsh__run/);

      // execute (plan mode)
      const planRes = await client.callTool({
        name: "execute",
        arguments: {
          mode: "plan",
          capability_id: "fastsh__run",
          arguments: { cmd: "git status" },
        },
      });
      assert.ok(planRes.structuredContent, "execute(plan) must include structuredContent");
      assert.equal((planRes.structuredContent as Record<string, unknown>).valid, true);
      assert.match((planRes.content as Array<{ text: string }>)[0].text, /\*\*PLAN VALID\*\*/);

      // get_execution_status
      const statusRes = await client.callTool({
        name: "get_execution_status",
        arguments: { include_recent: 5 },
      });
      assert.ok(statusRes.structuredContent, "get_execution_status must include structuredContent");
      assert.ok((statusRes.content as Array<{ text: string }>)[0].text.length > 0);

      // Verify CODEMODE_OUTPUT_FORMAT=json backward compatibility
      const prevFmt = process.env.CODEMODE_OUTPUT_FORMAT;
      process.env.CODEMODE_OUTPUT_FORMAT = "json";
      try {
        const searchJsonRes = await client.callTool({
          name: "search_capabilities",
          arguments: { query: "shell" },
        });
        assert.deepEqual(
          JSON.parse((searchJsonRes.content as Array<{ text: string }>)[0].text),
          searchJsonRes.structuredContent,
        );
      } finally {
        if (prevFmt === undefined) delete process.env.CODEMODE_OUTPUT_FORMAT;
        else process.env.CODEMODE_OUTPUT_FORMAT = prevFmt;
      }
    } finally {
      await client.close();
      await server.close();
    }
  } finally {
    await runtime.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
