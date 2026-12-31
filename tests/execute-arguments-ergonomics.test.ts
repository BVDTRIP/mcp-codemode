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
import {
  CODEMODE_EXPOSED_TOOLS,
  createCodeModeMcpServer,
  resolveCodeArgument,
} from "../src/mcp-gateway/codemode-mcp-server.ts";
import { McpRegistry } from "../src/registry/sqlite-registry.ts";

const TEST_POLICY: PolicyConfig = {
  defaultAction: "allow",
  defaultRateLimitPerMin: 90,
  serverPolicies: {},
  toolPatternPolicies: [],
  toolOverrides: {},
};

test("resolveCodeArgument joins code_lines with newlines and stays backward compatible with code", () => {
  const fromLines = resolveCodeArgument({
    code_lines: [
      "async function() {",
      "  const x = 1;",
      "  return x + 1;",
      "}",
    ],
  });
  assert.deepEqual(fromLines, {
    ok: true,
    code: "async function() {\n  const x = 1;\n  return x + 1;\n}",
  });

  const fromStr = resolveCodeArgument({ code: "async () => 42" });
  assert.deepEqual(fromStr, { ok: true, code: "async () => 42" });

  const neither = resolveCodeArgument({});
  assert.deepEqual(neither, { ok: true, code: undefined });
});

test("resolveCodeArgument rejects conflicting code + code_lines, empty arrays, and non-string items", () => {
  const both = resolveCodeArgument({ code: "async () => 1", code_lines: ["async () => 2"] });
  assert.equal(both.ok, false);
  if (!both.ok) assert.match(both.error, /code_lines/i);

  const empty = resolveCodeArgument({ code_lines: [] });
  assert.equal(empty.ok, false);

  const nonStrings = resolveCodeArgument({ code_lines: ["ok", 123 as unknown as string] });
  assert.equal(nonStrings.ok, false);
});

test("execute schema exposes code_lines and label without altering tool count", () => {
  assert.equal(CODEMODE_EXPOSED_TOOLS.length, 4);
  const execTool = (CODEMODE_EXPOSED_TOOLS as ReadonlyArray<Record<string, any>>).find(
    (t) => t.name === "execute",
  );
  assert.ok(execTool, "execute tool must exist");
  assert.equal(execTool.inputSchema.properties.code_lines?.type, "array");
  assert.equal(execTool.inputSchema.properties.code_lines?.items?.type, "string");
  assert.equal(execTool.inputSchema.properties.label?.type, "string");
});

test("execute(mode='plan') accepts code_lines and rejects invalid code_lines cleanly", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "codemode-codelines-"));
  const enabledServers = new Set<string>(["fastsh"]);
  const registry = new McpRegistry(path.join(tmpDir, "reg.sqlite"));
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
    [{ name: "run", description: "Run shell", inputSchema: { type: "object", properties: { cmd: { type: "string" } } } }],
    "CACHE_SNAPSHOT",
  );
  const connectionManager = new McpConnectionManager();
  const policyEngine = new PolicyEngine(registry.db, TEST_POLICY);
  const discovery = new CapabilityDiscoveryEngine(registry, () => enabledServers, (c) => policyEngine.evaluate(c).action);
  const router = new ExecutionRouter({
    registry,
    connectionManager,
    policyEngine,
    getEnabledServers: () => enabledServers,
    activeProfileName: () => "test",
  });
  const server = createCodeModeMcpServer({
    discovery,
    router,
    getWorkerdHost: async () => {
      throw new Error("not needed in plan test");
    },
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "codelines-client", version: "1.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  try {
    const planRes = await client.callTool({
      name: "execute",
      arguments: {
        mode: "plan",
        label: "Check git status",
        code_lines: [
          "async function() {",
          "  return await mcp.fastsh.run({ cmd: 'git status' });",
          "}",
        ],
      },
    });
    assert.notEqual(planRes.isError, true);
    const sc = planRes.structuredContent as Record<string, unknown>;
    assert.equal(sc.valid, true);
    assert.equal(sc.mode, "code");

    const badRes = await client.callTool({
      name: "execute",
      arguments: {
        mode: "code",
        code: "async () => 1",
        code_lines: ["async () => 2"],
      },
    });
    assert.equal(badRes.isError, true);
  } finally {
    await client.close();
    await server.close();
    await connectionManager.closeAll();
    registry.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
