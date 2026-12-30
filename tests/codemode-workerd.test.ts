import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { McpConnectionManager } from "../src/connection/connection-manager.ts";
import { McpRegistry } from "../src/registry/sqlite-registry.ts";
import { CapabilityDiscoveryEngine } from "../src/discovery/discovery-engine.ts";
import { PolicyEngine } from "../src/execution/policy-engine.ts";
import { ExecutionRouter } from "../src/execution/execution-router.ts";
import { startLoopbackBridge } from "../src/bridge/loopback-rpc-server.ts";
import { WorkerdCodeModeHost } from "../src/worker/workerd-host.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const MOCK_SERVER = path.join(__dirname, "fixtures", "mock-stdio-mcp.mjs");
const CLI_ENTRY = path.join(REPO_ROOT, "bin", "mcp-codemode.mjs");

test("Cloudflare workerd DynamicWorkerExecutor executes multi-tool Code Mode JS, blocks external fetch() via globalOutbound: null, and enforces inner schema/policy checks", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-workerd-test-"));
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

  try {
    await workerdHost.start();

    // 1. Multi-tool composition inside Cloudflare DynamicWorkerExecutor
    const composed = await workerdHost.executeCode({
      code: `async () => {
        console.log("starting multi-tool composition");
        const first = await mcp.mock_stdio.echo_json({ message: "alpha", count: 2 });
        const second = await mcp.mock_stdio.echo_json({
          message: first.data.echoed + "-beta",
          count: first.data.count + 3
        });
        return {
          finalMessage: second.data.echoed,
          totalCount: second.data.count,
          samePid: first.data.pid === second.data.pid
        };
      }`,
      timeoutMs: 15000,
    });

    assert.equal(composed.status, "COMPLETED");
    assert.equal(composed.invocationsCount, 2);
    assert.deepEqual(composed.data, {
      finalMessage: "alpha-beta",
      totalCount: 5,
      samePid: true,
    });
    assert.ok(composed.logs?.some((l) => l.includes("starting multi-tool composition")));

    // 2. Network isolation proof: external fetch() inside DynamicWorkerExecutor is blocked by globalOutbound: null
    const egressAttempt = await workerdHost.executeCode({
      code: `async () => {
        await fetch("https://example.com");
        return "escaped";
      }`,
      timeoutMs: 10000,
    });
    assert.equal(egressAttempt.status, "FAILED");
    assert.notEqual(egressAttempt.data, "escaped");

    // 3. Inner policy/validation enforcement inside sandboxed code
    const policyBlocked = await workerdHost.executeCode({
      code: `async () => {
        return await mcp.mock_stdio.delete_record({ id: "secret_row" });
      }`,
      timeoutMs: 10000,
    });
    assert.equal(policyBlocked.status, "PENDING_CONFIRMATION");
    assert.match(policyBlocked.error?.message ?? "", /CONFIRMATION_REQUIRED|requires human confirmation/i);
  } finally {
    await workerdHost.dispose();
    await bridge.close();
    await mgr.closeAll();
    reg.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("bin/mcp-codemode.mjs mcp exposes strictly the 4 Code Mode tools over STDIO", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-gw-stdio-"));
  const client = new Client({ name: "gateway-contract-test", version: "0.1.0" }, { capabilities: {} });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [CLI_ENTRY, "mcp", "--db", path.join(tmpDir, "gw.sqlite"), "--no-auto-import"],
  });

  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name).sort();
    assert.deepEqual(names, [
      "execute",
      "get_capability_details",
      "get_execution_status",
      "search_capabilities",
    ]);
  } finally {
    await client.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
