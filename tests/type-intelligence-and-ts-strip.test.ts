import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpConnectionManager } from "../src/connection/connection-manager.ts";
import { McpRegistry } from "../src/registry/sqlite-registry.ts";
import { renderTypeScriptSignature } from "../src/discovery/discovery-engine.ts";
import { PolicyEngine } from "../src/execution/policy-engine.ts";
import { ExecutionRouter } from "../src/execution/execution-router.ts";
import { startLoopbackBridge } from "../src/bridge/loopback-rpc-server.ts";
import { WorkerdCodeModeHost, stripTypeScriptForSandbox } from "../src/worker/workerd-host.ts";
import type { CapabilityRecord } from "../src/types.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MOCK_SERVER = path.join(__dirname, "fixtures", "mock-stdio-mcp.mjs");

function makeCap(overrides: {
  toolName: string;
  inputSchema: Record<string, unknown>;
  outputSchema?: Record<string, unknown> | null;
}): CapabilityRecord {
  return {
    original: {
      serverName: "test-srv",
      toolName: overrides.toolName,
      description: "Test tool",
      inputSchema: overrides.inputSchema,
      outputSchema: overrides.outputSchema ?? null,
      sourceType: "LIVE_MCP",
      rawSchemaSha256: "deadbeef",
    },
    enriched: {
      category: "testing",
      tags: [],
      riskClass: "read_only",
      authMode: "none",
      prerequisitePorts: [],
      envRequired: [],
      enabledInPilot: true,
      timeoutMs: 5000,
      rateLimitPerMin: 60,
    },
    derived: {
      canonicalId: `test-srv__${overrides.toolName}`,
      serverId: "test-srv",
      codeNamespace: "test_srv",
      codeMethod: overrides.toolName,
      summaryCompact: "Test tool",
      paramNames: [],
      requiredParams: [],
      schemaBytes: 0,
      estimatedTokens: 0,
      collisionGroup: null,
      updatedAt: new Date().toISOString(),
    },
  };
}

test("renderTypeScriptSignature renders $defs/$ref, anyOf, oneOf, allOf, nullable/multi-type, and outputSchema without falling back to unknown", () => {
  const cap = makeCap({
    toolName: "rich_schema_tool",
    inputSchema: {
      type: "object",
      $defs: {
        Tag: {
          type: "object",
          properties: {
            label: { type: "string" },
            weight: { type: "number" },
          },
          required: ["label"],
        },
        BaseMeta: {
          type: "object",
          properties: { id: { type: "string" } },
          required: ["id"],
        },
        ExtraMeta: {
          type: "object",
          properties: { active: { type: "boolean" } },
          required: ["active"],
        },
      },
      properties: {
        tag: { $ref: "#/$defs/Tag" },
        nullableName: { type: ["string", "null"] },
        choiceAny: { anyOf: [{ type: "string" }, { type: "integer" }] },
        choiceOne: { oneOf: [{ const: "fast" }, { const: "accurate" }] },
        combined: { allOf: [{ $ref: "#/$defs/BaseMeta" }, { $ref: "#/$defs/ExtraMeta" }] },
        coords: { type: "array", prefixItems: [{ type: "number" }, { type: "number" }] },
        legacyNullable: { type: "boolean", nullable: true },
        extraMap: { type: "object", additionalProperties: { type: "string" } },
      },
      required: ["tag", "nullableName", "choiceAny", "choiceOne", "combined"],
    },
    outputSchema: {
      type: "object",
      properties: {
        okCount: { type: "integer" },
        items: { type: "array", items: { type: "string" } },
        note: { type: ["string", "null"] },
      },
      required: ["okCount", "items"],
    },
  });

  const sig = renderTypeScriptSignature(cap);

  assert.match(sig, /mcp\.test_srv\.rich_schema_tool\(/);
  assert.match(sig, /tag: \{ label: string; weight\?: number \}/);
  assert.match(sig, /nullableName: string \| null/);
  assert.match(sig, /choiceAny: string \| number/);
  assert.match(sig, /choiceOne: "fast" \| "accurate"/);
  assert.match(sig, /combined: \{ id: string \} & \{ active: boolean \}/);
  assert.match(sig, /coords\?: \[number, number\]/);
  assert.match(sig, /legacyNullable\?: boolean \| null/);
  assert.match(sig, /extraMap\?: Record<string, string>/);

  // None of the rich properties should degrade to unknown
  assert.doesNotMatch(sig, /tag: unknown/);
  assert.doesNotMatch(sig, /nullableName: unknown/);
  assert.doesNotMatch(sig, /choiceAny: unknown/);
  assert.doesNotMatch(sig, /choiceOne: unknown/);
  assert.doesNotMatch(sig, /combined: unknown/);

  // Output schema rendered into clean P0.4 { ok, data } envelope
  assert.match(
    sig,
    /Promise<\{ ok: boolean; data: \{ okCount: number; items: Array<string>; note\?: string \| null \} \}>/,
  );

  // Tool without outputSchema falls back to Promise<{ ok: boolean; data: unknown }>
  const noOutCap = makeCap({
    toolName: "no_output_tool",
    inputSchema: { type: "object", properties: { q: { type: "string" } }, required: ["q"] },
  });
  const noOutSig = renderTypeScriptSignature(noOutCap);
  assert.match(noOutSig, /Promise<\{ ok: boolean; data: unknown \}>;/);
});

test("renderTypeScriptSignature terminates circular $ref cleanly at depth cap 4 without stack overflow", () => {
  const cap = makeCap({
    toolName: "tree_walk",
    inputSchema: {
      type: "object",
      $defs: {
        Node: {
          type: "object",
          properties: {
            name: { type: "string" },
            children: {
              type: "array",
              items: { $ref: "#/$defs/Node" },
            },
          },
          required: ["name"],
        },
      },
      properties: {
        root: { $ref: "#/$defs/Node" },
      },
      required: ["root"],
    },
  });

  const sig = renderTypeScriptSignature(cap);
  assert.match(sig, /root: \{ name: string; children\?: Array</);
  // Beyond depth cap 4, recursive $ref degrades gracefully to unknown
  assert.match(sig, /Array<unknown>/);
  // Bounded size — did not explode
  assert.ok(sig.length < 2000, `Expected bounded signature length, got ${sig.length}`);
});

test("renderTypeScriptSignature safely handles malformed percent-encoded $ref and prototype keys", () => {
  const cap = makeCap({
    toolName: "malformed_refs",
    inputSchema: {
      type: "object",
      $defs: {},
      properties: {
        badEncoding: { $ref: "#/$defs/%E0%A4%A" },
        protoKey: { $ref: "#/constructor" },
      },
      required: ["badEncoding", "protoKey"],
    },
  });

  const sig = renderTypeScriptSignature(cap);
  assert.match(sig, /badEncoding: unknown/);
  assert.match(sig, /protoKey: unknown/);
});

test("stripTypeScriptForSandbox strips TypeScript types cleanly and preserves plain JS", async () => {
  const tsCode = `async () => { interface R { n: number } const r: R = { n: 42 }; return r.n; }`;
  const stripped = await stripTypeScriptForSandbox(tsCode);
  assert.equal(stripped.stripped, true);
  assert.doesNotMatch(stripped.js, /\binterface\b/);
  assert.doesNotMatch(stripped.js, /:\s*R\b/);
  assert.match(stripped.js, /42/);

  // Stripped JS must be valid executable JavaScript
  const fn = new Function(`return (${stripped.js});`)();
  assert.equal(await fn(), 42);

  const plainJs = `async () => { const x = 21 * 2; return x; }`;
  const plainRes = await stripTypeScriptForSandbox(plainJs);
  const plainFn = new Function(`return (${plainRes.js});`)();
  assert.equal(await plainFn(), 42);
});

test("WorkerdCodeModeHost executes TypeScript syntax end-to-end and returns structured error on malformed TS without poisoning subsequent runs", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-ts-strip-test-"));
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
  const host = new WorkerdCodeModeHost({
    bridgeUrl: bridge.url,
    bridgeBearerToken: bridge.bearerToken,
    bridge,
  });

  try {
    await host.start();

    // 1. End-to-end TypeScript execution inside workerd
    const tsExec = await host.executeCode({
      code: `async () => { interface R { n: number } const r: R = { n: 42 }; return r.n; }`,
      timeoutMs: 15_000,
    });
    assert.equal(tsExec.status, "COMPLETED");
    assert.equal(tsExec.data, 42);

    // 1b. Trailing line comment after TypeScript arrow function executes cleanly
    const tsTrailingComment = await host.executeCode({
      code: `async () => { const x: number = 42; return x; } // trailing comment`,
      timeoutMs: 15_000,
    });
    assert.equal(tsTrailingComment.status, "COMPLETED");
    assert.equal(tsTrailingComment.data, 42);

    // 2. Malformed TS returns clean structured error without throwing
    const badTs = await host.executeCode({
      code: `async () => { const broken: = ; return 1; }`,
      timeoutMs: 15_000,
    });
    assert.equal(badTs.status, "FAILED");
    assert.ok(badTs.error);
    assert.match(badTs.error.code, /^CODEMODE_(SYNTAX|RUNTIME)_ERROR$/);
    assert.ok(badTs.error.message.length > 0);

    // 3. Subsequent valid execution on the same host succeeds (no host poisoning)
    const followUp = await host.executeCode({
      code: `async () => { const res = await mcp.mock_stdio.echo_json({ message: "after-syntax-err", count: 1 }); return res.data.echoed; }`,
      timeoutMs: 15_000,
    });
    assert.equal(followUp.status, "COMPLETED");
    assert.equal(followUp.data, "after-syntax-err");
  } finally {
    await host.dispose();
    await bridge.close();
    await mgr.closeAll();
    reg.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
