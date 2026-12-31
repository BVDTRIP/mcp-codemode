import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpConnectionManager } from "../src/connection/connection-manager.ts";
import { CapabilityDiscoveryEngine } from "../src/discovery/discovery-engine.ts";
import { ExecutionRouter } from "../src/execution/execution-router.ts";
import { PolicyEngine, type PolicyConfig } from "../src/execution/policy-engine.ts";
import type { GatewayRuntime } from "../src/mcp-gateway/cli-runtime.ts";
import { createCodeModeMcpServer } from "../src/mcp-gateway/codemode-mcp-server.ts";
import { startHttpCodeModeServer } from "../src/mcp-gateway/http-server.ts";
import {
  CODEMODE_INSPECTOR_MIME,
  CODEMODE_INSPECTOR_URI,
  renderInspectorHtml,
} from "../src/mcp-gateway/inspector-ui.ts";
import { McpRegistry } from "../src/registry/sqlite-registry.ts";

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
  const registry = new McpRegistry(path.join(tmpDir, "registry-p2-ui.sqlite"));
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
    activeProfileName: () => "test-ui-profile",
  });
  const runtime: GatewayRuntime = {
    registry,
    connectionManager,
    policyEngine,
    discovery,
    router,
    getEnabledServers: () => enabledServers,
    getActiveProfile: () => "test-ui-profile",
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

test("renderInspectorHtml emits zero-bundle modern HTML5/CSS3 with strict XSS safety", () => {
  assert.equal(CODEMODE_INSPECTOR_URI, "ui://codemode/inspector.html");
  assert.equal(CODEMODE_INSPECTOR_MIME, "text/html;profile=mcp-app");

  const html = renderInspectorHtml();
  assert.match(html, /^<!doctype html>/i);
  assert.ok(html.includes("<dialog"), "must use native <dialog>");
  assert.ok(html.includes("popover"), "must use Popover API");
  assert.ok(html.includes("@layer"), "must use CSS @layer");
  assert.ok(html.includes("@container"), "must use CSS @container");
  assert.ok(html.includes("light-dark("), "must use CSS light-dark()");
  assert.ok(html.includes("content-visibility: auto"), "must use content-visibility: auto");
  assert.ok(html.includes(":focus-visible"), "must include accessible focus-visible ring");
  assert.ok(html.includes("exec-filter"), "must include execution search filter");
  assert.ok(html.includes("dialog-copy"), "must include Copy JSON action in detail dialog");
  assert.ok(html.includes("PENDING_CONFIRMATION"), "must map PENDING_CONFIRMATION consistently");

  // Zero external CDN scripts or stylesheets
  assert.doesNotMatch(html, /<script[^>]+src\s*=\s*["']https?:/i);
  assert.doesNotMatch(html, /<link[^>]+href\s*=\s*["']https?:/i);

  // Zero innerHTML usage
  assert.doesNotMatch(html, /\binnerHTML\b/);

  // Malicious apiBaseUrl must be escaped safely (no raw tag/attribute injection)
  const evilBase = '"><script>alert(1)</script><img src=x onerror="alert(2)">';
  const escapedHtml = renderInspectorHtml({ apiBaseUrl: evilBase });
  assert.doesNotMatch(escapedHtml, /<script>alert\(1\)<\/script>/i);
  assert.doesNotMatch(escapedHtml, /<img src=x onerror=/i);
});

test("createCodeModeMcpServer exposes ui://codemode/inspector.html resource and tool _meta.ui.resourceUri", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "p2-mcp-app-"));
  const { runtime } = makeTestRuntime(tmpDir);
  try {
    const server = createCodeModeMcpServer({
      discovery: runtime.discovery,
      router: runtime.router,
      getWorkerdHost: runtime.getWorkerdHost,
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "inspector-test-client", version: "1.0.0" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      // resources/list
      const listed = await client.listResources();
      const inspectorRes = listed.resources.find((r) => r.uri === CODEMODE_INSPECTOR_URI);
      assert.ok(inspectorRes, "resources/list must include ui://codemode/inspector.html");
      assert.equal(inspectorRes.mimeType, CODEMODE_INSPECTOR_MIME);
      assert.deepEqual((inspectorRes as Record<string, unknown>)._meta, {
        ui: { prefersBorder: false },
      });

      // resources/read
      const read = await client.readResource({ uri: CODEMODE_INSPECTOR_URI });
      assert.equal(read.contents.length, 1);
      const first = read.contents[0] as { uri: string; mimeType?: string; text?: string };
      assert.equal(first.uri, CODEMODE_INSPECTOR_URI);
      assert.equal(first.mimeType, CODEMODE_INSPECTOR_MIME);
      assert.ok(typeof first.text === "string" && first.text.includes("<dialog"));

      // Unknown resource rejects cleanly
      await assert.rejects(
        () => client.readResource({ uri: "ui://codemode/does-not-exist.html" }),
      );

      // tools/list carries _meta.ui.resourceUri on get_execution_status
      const tools = await client.listTools();
      assert.equal(tools.tools.length, 4);
      const statusTool = tools.tools.find((t) => t.name === "get_execution_status") as
        | Record<string, any>
        | undefined;
      assert.ok(statusTool);
      assert.equal(statusTool._meta?.ui?.resourceUri, CODEMODE_INSPECTOR_URI);
    } finally {
      await client.close();
      await server.close();
    }
  } finally {
    await runtime.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("HTTP server serves GET /ui and Bearer-protected redacted GET /api/inspector-state", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "p2-http-ui-"));
  const { registry, runtime } = makeTestRuntime(tmpDir);
  try {
    // Seed an execution row containing a secret-like token in error_message to verify redaction
    const now = new Date().toISOString();
    registry.db
      .prepare(
        `INSERT INTO executions (
          execution_id, mode, status, target_summary, invocations_count, duration_ms,
          raw_result_bytes, returned_bytes, servers_touched_json, error_message, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        "exec-ui-1",
        "single",
        "FAILED",
        "fastsh__run",
        1,
        125,
        200,
        100,
        JSON.stringify(["fastsh"]),
        "Auth failed with Bearer superSecretUiToken123456 and ghp_" + "AbCdEfGhIjKlMnOpQrStUvWxYz123456",
        now,
        now,
      );

    // 1. Unauthenticated server (no authToken)
    const openSrv = await startHttpCodeModeServer(runtime, 0, "127.0.0.1");
    try {
      const base = `http://127.0.0.1:${openSrv.port}`;
      const uiRes = await fetch(`${base}/ui`);
      assert.equal(uiRes.status, 200);
      assert.equal(uiRes.headers.get("content-type"), "text/html; charset=utf-8");
      const uiHtml = await uiRes.text();
      assert.ok(uiHtml.includes("<dialog"));

      const stateRes = await fetch(`${base}/api/inspector-state`);
      assert.equal(stateRes.status, 200);
      const stateText = await stateRes.text();
      assert.doesNotMatch(stateText, /superSecretUiToken123456/);
      assert.doesNotMatch(stateText, new RegExp("ghp_" + "AbCdEfGhIjKlMnOpQrStUvWxYz123456"));
      const state = JSON.parse(stateText) as Record<string, any>;
      assert.equal(state.profile, "test-ui-profile");
      assert.equal(state.totalCapabilities, 1);
      assert.ok(Array.isArray(state.servers) && state.servers.length === 1);
      assert.ok(Array.isArray(state.recentExecutions) && state.recentExecutions.length === 1);
      assert.ok(state.cacheTtlIndicator && typeof state.cacheTtlIndicator.warnThresholdMs === "number");
    } finally {
      await openSrv.close();
    }

    // 2. Bearer-protected server (authToken configured)
    const secretToken = "agent-inspector-secret-token";
    const authSrv = await startHttpCodeModeServer(runtime, 0, "127.0.0.1", {
      authToken: secretToken,
    });
    try {
      const base = `http://127.0.0.1:${authSrv.port}`;

      // /ui still serves HTML shell
      const uiRes = await fetch(`${base}/ui`);
      assert.equal(uiRes.status, 200);
      await uiRes.text();

      // /api/inspector-state rejects missing or invalid Bearer token with 401
      const unauthRes = await fetch(`${base}/api/inspector-state`);
      assert.equal(unauthRes.status, 401);
      await unauthRes.text();

      const badAuthRes = await fetch(`${base}/api/inspector-state`, {
        headers: { authorization: "Bearer wrong-token" },
      });
      assert.equal(badAuthRes.status, 401);
      await badAuthRes.text();

      // Valid Bearer token succeeds with 200
      const okRes = await fetch(`${base}/api/inspector-state`, {
        headers: { authorization: `Bearer ${secretToken}` },
      });
      assert.equal(okRes.status, 200);
      const body = (await okRes.json()) as Record<string, any>;
      assert.equal(body.profile, "test-ui-profile");
      assert.equal(body.totalCapabilities, 1);
      assert.ok(Array.isArray(body.recentExecutions));
    } finally {
      await authSrv.close();
    }
  } finally {
    await runtime.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
