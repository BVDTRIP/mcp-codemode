import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { McpConnectionManager } from "../src/connection/connection-manager.ts";
import { McpRegistry } from "../src/registry/sqlite-registry.ts";
import { CapabilityDiscoveryEngine } from "../src/discovery/discovery-engine.ts";
import {
  registerNativeProviderIntoRegistry,
  toServerConnectionConfig,
  type NativeMcpProvider,
} from "../src/native/native-provider.ts";

function makeSampleProvider(): NativeMcpProvider {
  return {
    serverId: "codeops-test",
    displayName: "CodeOps Test Native",
    description: "In-process test suite for native MCP provider",
    version: "1.2.3",
    defaultCategory: "code-analysis",
    defaultRiskClass: "read_only",
    tools: [
      {
        name: "echo_structured",
        description: "Echo message with structured payload",
        inputSchema: {
          type: "object",
          properties: {
            message: { type: "string", description: "Message to echo" },
            uppercase: { type: "boolean" },
          },
          required: ["message"],
        },
        tags: ["echo", "diagnostic"],
        handler: async (args) => {
          const raw = String(args.message ?? "");
          const text = args.uppercase ? raw.toUpperCase() : raw;
          return {
            content: [{ type: "text", text }],
            structuredContent: { echoed: text, length: text.length },
          };
        },
      },
      {
        name: "slow_op",
        description: "Waits until delay expires or signal aborts",
        inputSchema: {
          type: "object",
          properties: {
            delayMs: { type: "number" },
          },
          required: ["delayMs"],
        },
        riskClass: "mutating",
        category: "code-mutation",
        handler: (args, ctx) =>
          new Promise((resolve, reject) => {
            const delayMs = Number(args.delayMs ?? 500);
            if (ctx.signal?.aborted) {
              const err = new Error("aborted");
              err.name = "AbortError";
              reject(err);
              return;
            }
            const timer = setTimeout(() => {
              resolve({
                content: [{ type: "text", text: "finished" }],
                structuredContent: { done: true, timeoutMs: ctx.timeoutMs },
              });
            }, delayMs);
            timer.unref?.();
            ctx.signal?.addEventListener(
              "abort",
              () => {
                clearTimeout(timer);
                const err = new Error("aborted");
                err.name = "AbortError";
                reject(err);
              },
              { once: true },
            );
          }),
      },
      {
        name: "hidden_tool",
        description: "Tool used to verify allow/block list filtering",
        inputSchema: {
          type: "object",
          properties: {},
        },
        handler: () => ({
          content: [{ type: "text", text: "secret" }],
        }),
      },
    ],
  };
}

test("toServerConnectionConfig produces in-process config with native defaults", () => {
  const provider = makeSampleProvider();
  const cfg = toServerConnectionConfig(provider);
  assert.equal(cfg.serverId, "codeops-test");
  assert.equal(cfg.displayName, "CodeOps Test Native");
  assert.equal(cfg.transport, "in-process");
  assert.equal(cfg.originSource, "codemode-native");
  assert.equal(cfg.verificationClass, "VERIFIED_WORKING");
  assert.equal(cfg.authMode, "none");
  assert.equal(cfg.defaultCategory, "code-analysis");
  assert.equal(cfg.defaultRiskClass, "read_only");
});

test("registerNativeProvider wires isConnected, healthCheck, and introspect with zero spawn", async () => {
  const manager = new McpConnectionManager();
  const provider = makeSampleProvider();

  assert.equal(manager.isConnected(provider.serverId), false);
  manager.registerNativeProvider(provider);

  assert.equal(manager.isConnected(provider.serverId), true);
  assert.ok(manager.listRegisteredIds().includes(provider.serverId));

  const health = await manager.healthCheck(provider.serverId);
  assert.deepEqual(health, {
    serverId: "codeops-test",
    state: "CONNECTED",
    prerequisiteOk: true,
    offlinePorts: [],
  });

  const info = await manager.introspect(provider.serverId);
  assert.equal(info.serverId, "codeops-test");
  assert.equal(info.serverName, "CodeOps Test Native");
  assert.equal(info.serverVersion, "1.2.3");
  assert.deepEqual(info.resources, []);
  assert.deepEqual(info.prompts, []);
  assert.deepEqual(
    info.tools.map((t) => t.name),
    ["echo_structured", "slow_op", "hidden_tool"],
  );
});

test("callTool executes in-process handler and returns content + structuredContent", async () => {
  const manager = new McpConnectionManager();
  const provider = makeSampleProvider();
  manager.registerNativeProvider(provider);

  const res = await manager.callTool("codeops-test", "echo_structured", {
    message: "hello native",
    uppercase: true,
  });

  assert.deepEqual(res.content, [{ type: "text", text: "HELLO NATIVE" }]);
  assert.deepEqual(res.structuredContent, { echoed: "HELLO NATIVE", length: 12 });
  assert.equal(res.isError, undefined);
});

test("callTool enforces allowedTools, blockedTools, unknown tool, timeout, and AbortSignal", async () => {
  const manager = new McpConnectionManager();
  const provider = makeSampleProvider();
  manager.registerNativeProvider(provider);

  // Unknown tool error
  await assert.rejects(
    manager.callTool("codeops-test", "does_not_exist", {}),
    /does_not_exist/,
  );

  // Timeout enforcement
  await assert.rejects(
    manager.callTool("codeops-test", "slow_op", { delayMs: 500 }, 40),
    /timed out after 40ms/,
  );

  // AbortSignal enforcement
  const ac = new AbortController();
  const pending = manager.callTool("codeops-test", "slow_op", { delayMs: 500 }, 5000, {
    signal: ac.signal,
  });
  setTimeout(() => ac.abort(new Error("user cancelled")), 25);
  await assert.rejects(pending, (err: any) => err?.name === "AbortError");

  // allowedTools / blockedTools enforcement on both introspect and callTool
  manager.registerServer({
    ...toServerConnectionConfig(provider),
    allowedTools: ["echo_structured", "hidden_tool"],
    blockedTools: ["hidden_tool"],
  });

  const filtered = await manager.introspect("codeops-test");
  assert.deepEqual(
    filtered.tools.map((t) => t.name),
    ["echo_structured"],
  );

  await assert.rejects(
    manager.callTool("codeops-test", "slow_op", { delayMs: 1 }),
    /not in the allowed-tools list/,
  );
  await assert.rejects(
    manager.callTool("codeops-test", "hidden_tool", {}),
    /is blocked/,
  );
});

test("registerNativeProviderIntoRegistry persists server + capabilities and is discoverable", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-native-reg-test-"));
  const reg = new McpRegistry(path.join(tmpDir, "reg.sqlite"));

  try {
    const provider = makeSampleProvider();
    const summary = registerNativeProviderIntoRegistry(reg, provider);

    assert.deepEqual(summary, { serverId: "codeops-test", toolCount: 3 });

    const servers = reg.listServers();
    const srv = servers.find((s) => s.serverId === "codeops-test");
    assert.ok(srv);
    assert.equal(srv.transport, "in-process");
    assert.equal(srv.state, "CONNECTED");
    assert.equal(srv.toolCount, 3);
    assert.equal(srv.originSource, "codemode-native");
    assert.ok(srv.lastIntrospectedAt);

    const echoCap = reg.getCapability("codeops-test__echo_structured");
    assert.ok(echoCap);
    assert.equal(echoCap.original.sourceType, "LIVE_MCP");
    assert.ok(echoCap.original.rawSchemaSha256.length === 64);
    assert.equal(echoCap.derived.canonicalId, "codeops-test__echo_structured");
    assert.equal(echoCap.derived.codeNamespace, "codeops_test");
    assert.equal(echoCap.derived.codeMethod, "echo_structured");
    assert.deepEqual(echoCap.derived.paramNames, ["message", "uppercase"]);
    assert.deepEqual(echoCap.derived.requiredParams, ["message"]);
    assert.ok(echoCap.derived.schemaBytes > 0);
    assert.ok(echoCap.derived.estimatedTokens > 0);
    assert.equal(echoCap.enriched.enabledInPilot, true);
    assert.equal(echoCap.enriched.category, "code-analysis");
    assert.equal(echoCap.enriched.riskClass, "read_only");
    assert.deepEqual(echoCap.enriched.tags, ["echo", "diagnostic"]);

    const slowCap = reg.getCapability("codeops-test__slow_op");
    assert.ok(slowCap);
    assert.equal(slowCap.enriched.category, "code-mutation");
    assert.equal(slowCap.enriched.riskClass, "mutating");

    const engine = new CapabilityDiscoveryEngine(reg, () => new Set(["codeops-test"]));
    const searchRes = await engine.search({
      query: "echo message structured payload",
      includeCold: true,
    });
    const hit = searchRes.results.find((r) => r.canonicalId === "codeops-test__echo_structured");
    assert.ok(hit);
    assert.equal(hit.enabledInActiveProfile, true);
    assert.equal(hit.sourceType, "LIVE_MCP");
  } finally {
    reg.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
