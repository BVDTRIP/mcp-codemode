import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpConnectionManager } from "../src/connection/connection-manager.ts";
import { CapabilityDiscoveryEngine } from "../src/discovery/discovery-engine.ts";
import {
  DEFAULT_MAX_RESULT_BYTES,
  ExecutionRouter,
} from "../src/execution/execution-router.ts";
import { PolicyEngine } from "../src/execution/policy-engine.ts";
import {
  CODEMODE_EXPOSED_TOOLS,
  createCodeModeMcpServer,
} from "../src/mcp-gateway/codemode-mcp-server.ts";
import { McpRegistry } from "../src/registry/sqlite-registry.ts";
import { startLoopbackBridge } from "../src/bridge/loopback-rpc-server.ts";
import { WorkerdCodeModeHost } from "../src/worker/workerd-host.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MOCK_SERVER = path.join(__dirname, "fixtures", "mock-stdio-mcp.mjs");

async function createMultiServerFixture() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-p22-test-"));
  const reg = new McpRegistry(path.join(tmpDir, "reg.sqlite"));
  const mgr = new McpConnectionManager();

  for (const serverId of ["mock-a", "mock-b"]) {
    reg.upsertServer({
      serverId,
      transport: "stdio",
      command: process.execPath,
      args: [MOCK_SERVER],
      originSource: "test",
      state: "REGISTERED",
      toolCount: 0,
    });
    mgr.registerServer({
      serverId,
      transport: "stdio",
      command: process.execPath,
      args: [MOCK_SERVER],
      originSource: "test",
    });
    await reg.refreshFromLive(serverId, mgr, { enabledInPilot: true });
  }

  const enabledServers = new Set(["mock-a", "mock-b"]);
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
    getEnabledServers: () => enabledServers,
    activeProfileName: () => "pilot",
    auditLogPath: path.join(tmpDir, "audit.jsonl"),
  });

  const discovery = new CapabilityDiscoveryEngine(reg, () => enabledServers);
  const bridge = await startLoopbackBridge({ router, registry: reg });
  const workerdHost = new WorkerdCodeModeHost({
    bridgeUrl: bridge.url,
    bridgeBearerToken: bridge.bearerToken,
    bridge,
  });

  const mcpServer = createCodeModeMcpServer({
    discovery,
    router,
    getWorkerdHost: async () => workerdHost,
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const mcpClient = new Client({ name: "p22-test-client", version: "1.0.0" });
  await Promise.all([mcpServer.connect(serverTransport), mcpClient.connect(clientTransport)]);

  return {
    tmpDir,
    reg,
    mgr,
    router,
    discovery,
    bridge,
    workerdHost,
    mcpServer,
    mcpClient,
    async cleanup() {
      await mcpClient.close();
      await mcpServer.close();
      await workerdHost.dispose();
      await bridge.close();
      await mgr.closeAll();
      reg.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

function parseToolJson(callResult: any): any {
  const first = callResult.content?.[0];
  assert.ok(first && first.type === "text", "Expected text content in MCP tool result");
  if (callResult.structuredContent) return callResult.structuredContent;
  return JSON.parse(first.text);
}

test("1. allowed_servers scoping in mode='code', 'single', and 'workflow' rejects out-of-scope servers with SERVER_NOT_IN_RUN_SCOPE", async () => {
  const fx = await createMultiServerFixture();
  try {
    // Schema exposes allowed_servers on execute without altering tool count/annotations
    assert.equal(CODEMODE_EXPOSED_TOOLS.length, 4);
    const execSchema = (CODEMODE_EXPOSED_TOOLS as ReadonlyArray<Record<string, any>>).find(
      (t) => t.name === "execute",
    );
    assert.ok(execSchema?.inputSchema?.properties?.allowed_servers, "execute must expose allowed_servers");

    // mode='single': mock-b blocked when allowed_servers=['mock-a']
    const singleDeniedRaw = await fx.mcpClient.callTool({
      name: "execute",
      arguments: {
        mode: "single",
        capability_id: "mock-b__echo_json",
        arguments: { message: "blocked", count: 1 },
        allowed_servers: ["mock-a"],
      },
    });
    const singleDenied = parseToolJson(singleDeniedRaw);
    assert.equal(singleDenied.status, "DENIED");
    assert.equal(singleDenied.error?.code, "SERVER_NOT_IN_RUN_SCOPE");

    // mode='single': mock-a succeeds when allowed_servers=['mock-a']
    const singleOkRaw = await fx.mcpClient.callTool({
      name: "execute",
      arguments: {
        mode: "single",
        capability_id: "mock-a__echo_json",
        arguments: { message: "allowed", count: 1 },
        allowed_servers: ["mock-a"],
      },
    });
    const singleOk = parseToolJson(singleOkRaw);
    assert.equal(singleOk.status, "COMPLETED");
    assert.equal(singleOk.data.echoed, "allowed");

    // mode='workflow': mock-b blocked when allowed_servers=['mock-a']
    const wfDeniedRaw = await fx.mcpClient.callTool({
      name: "execute",
      arguments: {
        mode: "workflow",
        allowed_servers: ["mock-a"],
        steps: [
          {
            id: "s1",
            capabilityId: "mock-b__echo_json",
            arguments: { message: "wf-blocked", count: 1 },
          },
        ],
      },
    });
    const wfDenied = parseToolJson(wfDeniedRaw);
    assert.equal(wfDenied.status, "DENIED");
    assert.equal(wfDenied.error?.code, "SERVER_NOT_IN_RUN_SCOPE");

    // mode='code': mcp.call('mock-b__echo_json', ...) blocked with SERVER_NOT_IN_RUN_SCOPE
    await fx.workerdHost.start();
    const codeDeniedRaw = await fx.mcpClient.callTool({
      name: "execute",
      arguments: {
        mode: "code",
        allowed_servers: ["mock-a"],
        code: `async () => await mcp.call("mock-b__echo_json", { message: "hi", count: 1 })`,
        timeout_ms: 15_000,
      },
    });
    const codeDenied = parseToolJson(codeDeniedRaw);
    assert.equal(codeDenied.status, "FAILED");
    assert.equal(codeDenied.error?.code, "SERVER_NOT_IN_RUN_SCOPE");
    assert.match(codeDenied.error?.message ?? "", /SERVER_NOT_IN_RUN_SCOPE/);

    // mode='code': mock-b namespace is also not mounted when allowed_servers=['mock-a'], while mock-a succeeds
    const codeOkRaw = await fx.mcpClient.callTool({
      name: "execute",
      arguments: {
        mode: "code",
        allowed_servers: ["mock-a"],
        code: `async () => {
          const r = await mcp.mock_a.echo_json({ message: "scoped-ok", count: 1 });
          return { echoed: r.data.echoed, hasMockB: "mock_b" in mcp };
        }`,
        timeout_ms: 15_000,
      },
    });
    const codeOk = parseToolJson(codeOkRaw);
    assert.equal(codeOk.status, "COMPLETED", `unexpected error: ${codeOk.error?.message}`);
    assert.equal(codeOk.data.echoed, "scoped-ok");
    assert.equal(codeOk.data.hasMockB, false);

    // Bridge-URL-only WorkerdCodeModeHost (without in-process bridge handle) still blocks mcp.call() out of scope
    const remoteOnlyHost = new WorkerdCodeModeHost({
      bridgeUrl: fx.bridge.url,
      bridgeBearerToken: fx.bridge.bearerToken,
    });
    try {
      await remoteOnlyHost.start();
      const remoteDenied = await remoteOnlyHost.executeCode({
        allowedServers: ["mock-a"],
        code: `async () => await mcp.call("mock-b__echo_json", { message: "remote-bypass", count: 1 })`,
        timeoutMs: 15_000,
      });
      assert.equal(remoteDenied.status, "FAILED");
      assert.equal(remoteDenied.error?.code, "SERVER_NOT_IN_RUN_SCOPE");
      assert.match(remoteDenied.error?.message ?? "", /SERVER_NOT_IN_RUN_SCOPE/);
    } finally {
      await remoteOnlyHost.dispose();
    }

    // Syntax error with allowedServers must not leak stale runAllowedServers entry
    const syntaxErrRes = await fx.workerdHost.executeCode({
      allowedServers: ["mock-a"],
      code: `async () => { const x: = ; }`,
      timeoutMs: 15_000,
    });
    assert.equal(syntaxErrRes.status, "FAILED");
    assert.equal(syntaxErrRes.error?.code, "CODEMODE_SYNTAX_ERROR");
  } finally {
    await fx.cleanup();
  }
});

test("2. allowedModes enforcement: capability with allowedModes=['single'] succeeds in single and rejects code with MODE_NOT_ALLOWED", async () => {
  const fx = await createMultiServerFixture();
  try {
    // Update mock-a__echo_json enriched metadata to restrict allowedModes to ["single"]
    const cap = fx.reg.getCapability("mock-a__echo_json");
    assert.ok(cap);
    const updatedEnriched = { ...cap.enriched, allowedModes: ["single"] };
    fx.reg.db
      .prepare("UPDATE capabilities SET enriched_json = ? WHERE canonical_id = ?")
      .run(JSON.stringify(updatedEnriched), "mock-a__echo_json");

    const singleRes = await fx.router.executeSingle({
      capabilityId: "mock-a__echo_json",
      arguments: { message: "single-ok", count: 1 },
    });
    assert.equal(singleRes.status, "COMPLETED");
    assert.equal((singleRes.data as any).echoed, "single-ok");

    const wfRes = await fx.router.executeWorkflow({
      steps: [
        {
          id: "s1",
          capabilityId: "mock-a__echo_json",
          arguments: { message: "wf-blocked", count: 1 },
        },
      ],
    });
    assert.equal(wfRes.status, "DENIED");
    assert.equal(wfRes.error?.code, "MODE_NOT_ALLOWED");

    await fx.workerdHost.start();
    const codeRes = await fx.workerdHost.executeCode({
      code: `async () => await mcp.mock_a.echo_json({ message: "code-blocked", count: 1 })`,
      timeoutMs: 15_000,
    });
    assert.equal(codeRes.status, "FAILED");
    assert.equal(codeRes.error?.code, "MODE_NOT_ALLOWED");
    assert.match(codeRes.error?.message ?? "", /MODE_NOT_ALLOWED/);
  } finally {
    await fx.cleanup();
  }
});

test("3. Spill-to-disk artifact on truncation writes valid redacted JSON to os.tmpdir()/codemode-spill/<id>.json", async () => {
  const fx = await createMultiServerFixture();
  const spillPathsToClean: string[] = [];
  try {
    await fx.workerdHost.start();

    // Case A: mode='code' returning >40 KB with a secret
    const codeRes = await fx.workerdHost.executeCode({
      code: `async () => ({ password: "spill-secret-123", data: "x".repeat(40_000) })`,
      timeoutMs: 15_000,
    });
    assert.equal(codeRes.status, "COMPLETED");
    assert.equal(codeRes.truncated, true);
    assert.ok(codeRes.spillPath, "Expected spillPath on truncated executeCode response");
    spillPathsToClean.push(codeRes.spillPath);
    assert.equal(
      path.dirname(codeRes.spillPath),
      path.join(os.tmpdir(), "codemode-spill"),
    );
    assert.ok(fs.existsSync(codeRes.spillPath), `Expected spill file to exist at ${codeRes.spillPath}`);

    const codeSpillRaw = fs.readFileSync(codeRes.spillPath, "utf-8");
    assert.doesNotMatch(codeSpillRaw, /spill-secret-123/, "Spill file must redact secrets before writing");
    const codeSpillParsed = JSON.parse(codeSpillRaw);
    assert.equal(codeSpillParsed.data.length, 40_000);
    assert.notEqual(codeSpillParsed.password, "spill-secret-123");

    // Case B: mode='single' returning >40 KB with a secret
    const singleRes = await fx.router.executeSingle({
      capabilityId: "mock-a__echo_json",
      arguments: {
        message: `Bearer spill-secret-single-456 ${"y".repeat(40_000)}`,
        count: 1,
      },
    });
    assert.equal(singleRes.status, "COMPLETED");
    assert.equal(singleRes.truncated, true);
    assert.ok(singleRes.spillPath, "Expected spillPath on truncated executeSingle response");
    spillPathsToClean.push(singleRes.spillPath);
    assert.ok(fs.existsSync(singleRes.spillPath));

    const singleSpillRaw = fs.readFileSync(singleRes.spillPath, "utf-8");
    assert.doesNotMatch(singleSpillRaw, /spill-secret-single-456/);
    assert.doesNotThrow(() => JSON.parse(singleSpillRaw));
  } finally {
    for (const p of spillPathsToClean) {
      fs.rmSync(p, { force: true });
    }
    await fx.cleanup();
  }
});

test("4. get_capability_details byte cap bounds large raw schema dumps to <= 32_768 bytes (default) and custom max_bytes", async () => {
  const fx = await createMultiServerFixture();
  try {
    // Register 10 capabilities with huge inputSchema (~10 KB each -> >100 KB total)
    const hugeProps: Record<string, unknown> = {};
    for (let p = 0; p < 40; p++) {
      hugeProps[`field_${p}`] = {
        type: "string",
        description: `Verbose parameter description ${p}: ${"D".repeat(200)}`,
      };
    }
    const hugeTools = Array.from({ length: 10 }, (_, idx) => ({
      name: `huge_tool_${idx}`,
      description: `Huge tool #${idx} ${"H".repeat(200)}`,
      inputSchema: {
        type: "object",
        properties: hugeProps,
        required: ["field_0"],
      },
    }));

    fx.reg.upsertServer({
      serverId: "huge-srv",
      transport: "stdio",
      originSource: "test",
      state: "CONNECTED",
      toolCount: hugeTools.length,
    });
    fx.reg.upsertCapabilities("huge-srv", hugeTools, "CACHE_SNAPSHOT", {
      enrichment: { enabledInPilot: true },
    });

    const ids = hugeTools.map((t) => `huge-srv__${t.name}`);

    // Default cap (32_768 bytes)
    const defaultRaw = await fx.mcpClient.callTool({
      name: "get_capability_details",
      arguments: {
        capability_ids: ids,
        include_raw_schema: true,
        include_typescript: true,
      },
    });
    const defaultText = (defaultRaw.content as any)[0].text as string;
    const defaultBytes = Buffer.byteLength(defaultText, "utf8");
    assert.ok(
      defaultBytes <= DEFAULT_MAX_RESULT_BYTES,
      `Expected get_capability_details default response <= ${DEFAULT_MAX_RESULT_BYTES} bytes, got ${defaultBytes}`,
    );
    const defaultParsed = (defaultRaw.structuredContent ?? JSON.parse(defaultText)) as Record<string, unknown>;
    assert.equal(defaultParsed._truncated, true);

    // Custom max_bytes cap (4_096 bytes)
    const customRaw = await fx.mcpClient.callTool({
      name: "get_capability_details",
      arguments: {
        capability_ids: ids,
        include_raw_schema: true,
        max_bytes: 4_096,
      },
    });
    const customText = (customRaw.content as any)[0].text as string;
    const customBytes = Buffer.byteLength(customText, "utf8");
    assert.ok(
      customBytes <= 4_096,
      `Expected get_capability_details custom max_bytes response <= 4096 bytes, got ${customBytes}`,
    );
    assert.ok(customRaw.structuredContent, "Expected structuredContent on bounded get_capability_details");
  } finally {
    await fx.cleanup();
  }
});
