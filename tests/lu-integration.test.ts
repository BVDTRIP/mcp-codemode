import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { McpConnectionManager } from "../src/connection/connection-manager.ts";
import { CapabilityDiscoveryEngine, ECOSYSTEM_ROUTERS } from "../src/discovery/discovery-engine.ts";
import { orchestrateTurn } from "../src/discovery/orchestrate-turn.ts";
import { ExecutionRouter } from "../src/execution/execution-router.ts";
import { PolicyEngine, type PolicyConfig } from "../src/execution/policy-engine.ts";
import { startHttpCodeModeServer } from "../src/mcp-gateway/http-server.ts";
import type { GatewayRuntime } from "../src/mcp-gateway/cli-runtime.ts";
import { importLuEcosystem } from "../src/registry/lu-importer.ts";
import { McpRegistry } from "../src/registry/sqlite-registry.ts";

const TEST_POLICY: PolicyConfig = {
  defaultAction: "allow",
  defaultRateLimitPerMin: 90,
  serverPolicies: {},
  toolPatternPolicies: [],
  toolOverrides: {},
};

function makeTestRuntime(tmpDir: string, enabledServers = new Set<string>(["fastsh", "impeccable-video"])): {
  registry: McpRegistry;
  policyEngine: PolicyEngine;
  runtime: GatewayRuntime;
} {
  const registry = new McpRegistry(path.join(tmpDir, "registry-lu-test.sqlite"));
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
    activeProfileName: () => "lu-full",
  });
  const runtime: GatewayRuntime = {
    registry,
    connectionManager,
    policyEngine,
    discovery,
    router,
    getEnabledServers: () => enabledServers,
    getActiveProfile: () => "lu-full",
    getWorkerdHost: async () => {
      throw new Error("workerd not started in unit test");
    },
    refreshLiveServers: async () => ({}),
    close: async () => {
      await connectionManager.closeAll();
      registry.close();
    },
  };
  return { registry, policyEngine, runtime };
}

test("importLuEcosystem parses both map and Zustand store_backup.json formats, skips codemode & hasAuth", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lu-imp-"));
  const backupPath = path.join(tmpDir, "store_backup.json");

  try {
    const registry = new McpRegistry(path.join(tmpDir, "reg.sqlite"));
    try {
      // Real Zustand persist JSON-stringified format with stdio, unauth http, hasAuth http, and codemode self-entry
      fs.writeFileSync(
        backupPath,
        JSON.stringify({
          "locally-uncensored-mcp-servers": JSON.stringify({
            state: {
              servers: [
                { id: "cm-1", name: "codemode", transport: "stdio", command: "node", enabled: true },
                { id: "fs-1", name: "fastsh", transport: "stdio", command: "npx", args: ["fastsh"], enabled: true },
                { id: "local-http", name: "Local HTTP", transport: "http", url: "http://127.0.0.1:4444/mcp", enabled: true },
                { id: "ctx-1", name: "context7", transport: "http", url: "https://context7.example.com/mcp", hasAuth: true, enabled: true },
              ],
            },
            version: 0,
          }),
        }),
      );

      const enabled = new Set<string>();
      const res = importLuEcosystem({ registry, storeBackupPath: backupPath, enabledServers: enabled });
      assert.equal(res.imported, 2);
      assert.deepEqual(res.skippedAuth, ["ctx-1"]);
      assert.equal(res.serverConfigs.length, 2);
      for (const cfg of res.serverConfigs) {
        assert.ok(cfg.serverId.startsWith("lu-user-"), `expected lu-user- prefix, got ${cfg.serverId}`);
        assert.ok(!cfg.serverId.includes("__"), `unexpected '__' in ${cfg.serverId}`);
        assert.ok(enabled.has(cfg.serverId));
      }
      assert.equal(res.serverConfigs[1].transport, "streamable-http");
    } finally {
      registry.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("startHttpCodeModeServer enforces Bearer auth on /mcp and /orchestrate while keeping /health open", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lu-http-"));
  const { runtime } = makeTestRuntime(tmpDir);

  try {
    const srv = await startHttpCodeModeServer(runtime, 0, "127.0.0.1", {
      authToken: "agent-tok",
      operatorToken: "op-tok",
    });
    const baseUrl = `http://127.0.0.1:${srv.port}`;

    try {
      // /health unauthenticated -> 200
      const health = await fetch(`${baseUrl}/health`);
      assert.equal(health.status, 200);
      const healthBody = (await health.json()) as { ok: boolean; exposedTools: number; profile: string };
      assert.equal(healthBody.ok, true);
      assert.equal(healthBody.exposedTools, 4);
      assert.equal(healthBody.profile, "lu-full");

      // /mcp without token -> 401
      const mcpNoTok = await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      assert.equal(mcpNoTok.status, 401);

      // /orchestrate without token -> 401
      const orchNoTok = await fetch(`${baseUrl}/orchestrate`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ task: "ciao", surface: "agent" }),
      });
      assert.equal(orchNoTok.status, 401);

      // /orchestrate with agent token -> 200
      const orchOk = await fetch(`${baseUrl}/orchestrate`, {
        method: "POST",
        headers: { Authorization: "Bearer agent-tok", "content-type": "application/json" },
        body: JSON.stringify({ task: "ciao", surface: "agent" }),
      });
      assert.equal(orchOk.status, 200);
      const orchBody = (await orchOk.json()) as { skipped: boolean; skipReason: string };
      assert.equal(orchBody.skipped, true);
      assert.equal(orchBody.skipReason, "trivial_prompt");

      // /mcp with Bearer agent-tok -> valid MCP initialize + tools/list (4 tools)
      const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
        requestInit: {
          headers: { Authorization: "Bearer agent-tok" },
        },
      });
      const client = new Client({ name: "lu-test-client", version: "0.1.0" });
      await client.connect(transport);
      try {
        const listed = await client.listTools();
        const names = listed.tools.map((t) => t.name).sort();
        assert.deepEqual(names, [
          "execute",
          "get_capability_details",
          "get_execution_status",
          "search_capabilities",
        ]);
      } finally {
        await transport.close();
      }
    } finally {
      await srv.close();
    }
  } finally {
    await runtime.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("POST /approve rejects agent token with 403 and mints one-time approvalToken for operator token", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lu-approve-"));
  const { policyEngine, runtime } = makeTestRuntime(tmpDir);

  try {
    policyEngine.registerPendingApproval("exec-1", "fastsh__run", { cmd: "echo hi" });

    const srv = await startHttpCodeModeServer(runtime, 0, "127.0.0.1", {
      authToken: "agent-tok",
      operatorToken: "op-tok",
    });
    const baseUrl = `http://127.0.0.1:${srv.port}`;

    try {
      const approveNoTok = await fetch(`${baseUrl}/approve`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ executionId: "exec-1" }),
      });
      assert.equal(approveNoTok.status, 401);

      const approveAgent = await fetch(`${baseUrl}/approve`, {
        method: "POST",
        headers: { Authorization: "Bearer agent-tok", "content-type": "application/json" },
        body: JSON.stringify({ executionId: "exec-1" }),
      });
      assert.equal(approveAgent.status, 403);

      const approveOp = await fetch(`${baseUrl}/approve`, {
        method: "POST",
        headers: { Authorization: "Bearer op-tok", "content-type": "application/json" },
        body: JSON.stringify({ executionId: "exec-1" }),
      });
      assert.equal(approveOp.status, 200);
      const body = (await approveOp.json()) as { executionId: string; approvalToken: string };
      assert.equal(body.executionId, "exec-1");
      assert.ok(typeof body.approvalToken === "string" && body.approvalToken.length > 0);

      const verified = policyEngine.verifyAndConsumeApproval("exec-1", "fastsh__run", { cmd: "echo hi" }, body.approvalToken);
      assert.deepEqual(verified, { ok: true });
    } finally {
      await srv.close();
    }
  } finally {
    await runtime.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("orchestrateTurn skips trivial prompts, enforces impeccable-video Anti-Bypass, and fails open when Rizzo times out", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lu-orch-"));
  const { registry, runtime } = makeTestRuntime(tmpDir, new Set(["impeccable-video", "fastsh"]));

  try {
    registry.upsertServer({
      serverId: "impeccable-video",
      transport: "stdio",
      originSource: "test",
      state: "REGISTERED",
      toolCount: 1,
    });
    registry.upsertCapabilities(
      "impeccable-video",
      [
        {
          name: "video_route_pipeline",
          description: "Route video production, timeline assembly, and ffmpeg render pipelines",
          inputSchema: { type: "object", properties: { prompt: { type: "string" } }, required: ["prompt"] },
        },
      ],
      "CACHE_SNAPSHOT",
      { enrichment: { category: "video-production", enabledInPilot: true } },
    );

    const trivial = await orchestrateTurn({ task: "grazie!", surface: "agent" }, { runtime });
    assert.equal(trivial.skipped, true);
    assert.equal(trivial.skipReason, "trivial_prompt");

    const videoFailOpen = await orchestrateTurn(
      { task: "Create a cinema video production timeline and render with ffmpeg", surface: "agent" },
      {
        runtime,
        queryFn: async () => {
          throw new Error("Rizzo Flow timed out");
        },
      },
    );
    assert.equal(videoFailOpen.skipped, false);
    assert.equal(videoFailOpen.ecosystemMandate?.id, "impeccable-video");
    assert.equal(videoFailOpen.ecosystemMandate?.routerTool, "impeccable-video__video_route_pipeline");
    assert.equal(videoFailOpen.escalatedToLlm, true);
    assert.ok(videoFailOpen.selectedMcpTools.some((t) => t.canonicalId === "impeccable-video__video_route_pipeline"));
  } finally {
    await runtime.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("ECOSYSTEM_ROUTERS exports impeccable-video route", () => {
  assert.equal(ECOSYSTEM_ROUTERS["impeccable-video"], "impeccable-video__video_route_pipeline");
});
