import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { redactSecrets } from "../src/security/redactor.ts";
import { toCodeIdentifier } from "../src/registry/identifiers.ts";
import { McpConnectionManager } from "../src/connection/connection-manager.ts";
import { McpRegistry } from "../src/registry/sqlite-registry.ts";
import { PolicyEngine } from "../src/execution/policy-engine.ts";
import { ExecutionRouter } from "../src/execution/execution-router.ts";
import { validateToolArguments } from "../src/execution/schema-validator.ts";
import {
  applyHostContextIsolation,
  restoreHostContextIsolation,
} from "../src/isolation/host-isolation-manager.ts";
import { startLoopbackBridge } from "../src/bridge/loopback-rpc-server.ts";
import { WorkerdCodeModeHost } from "../src/worker/workerd-host.ts";
import { startHttpCodeModeServer } from "../src/mcp-gateway/http-server.ts";
import { createGatewayRuntime } from "../src/mcp-gateway/cli-runtime.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MOCK_SERVER = path.join(__dirname, "fixtures", "mock-stdio-mcp.mjs");

test("Regression #1 (Critical): real Windows .cmd shim spawns via McpConnectionManager with spaces and special chars safely", async (t) => {
  if (process.platform !== "win32") {
    t.skip("Windows-only .cmd shim test");
    return;
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-cmd-shim-"));
  const dirWithSpace = path.join(tmpDir, "dir with spaces");
  fs.mkdirSync(dirWithSpace, { recursive: true });
  const cmdFile = path.join(dirWithSpace, "launch-mock.cmd");
  fs.writeFileSync(
    cmdFile,
    `@echo off\r\n"${process.execPath}" "${MOCK_SERVER}" %*\r\n`,
    "utf-8",
  );

  const mgr = new McpConnectionManager();
  try {
    mgr.registerServer({
      serverId: "cmd-shim-srv",
      transport: "stdio",
      command: cmdFile,
      args: ["--flag-with-space", "hello world & %PATH%"],
      originSource: "regression-test",
    });
    const res = await mgr.callTool("cmd-shim-srv", "echo_json", {
      message: "spawned-via-cmd-shim",
      count: 4,
    });
    const parsed = JSON.parse((res.content[0] as { text: string }).text);
    assert.equal(parsed.echoed, "spawned-via-cmd-shim");
    assert.equal(parsed.count, 4);
  } finally {
    await mgr.closeAll();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Regression #2 (Critical): require_confirmation binds approval HMAC to exact canonical arguments and blocks parameter substitution or re-approval", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-param-bind-"));
  const reg = new McpRegistry(path.join(tmpDir, "reg.sqlite"));
  const mgr = new McpConnectionManager();

  try {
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
      defaultRateLimitPerMin: 60,
      serverPolicies: {},
      toolPatternPolicies: [{ pattern: "delete", action: "require_confirmation", reason: "confirm" }],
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

    // Request deletion of safe_temp
    const pending = await router.executeSingle({
      capabilityId: "mock-stdio__delete_record",
      arguments: { id: "safe_temp" },
    });
    assert.equal(pending.status, "PENDING_CONFIRMATION");

    // Operator approves safe_temp
    const approved = policy.approveExecution(pending.executionId);
    assert.equal(approved.canonicalId, "mock-stdio__delete_record");
    assert.deepEqual(approved.redactedArguments, { id: "safe_temp" });

    // Re-approving an already approved/non-PENDING execution must throw
    assert.throws(() => policy.approveExecution(pending.executionId), /not in PENDING state/i);

    // Parameter substitution attack: LLM tries to use valid token with { id: "prod_db" } -> MUST BE DENIED
    const tampered = await router.executeSingle({
      capabilityId: "mock-stdio__delete_record",
      arguments: { id: "prod_db" },
      executionId: pending.executionId,
      approvalToken: approved.approvalToken,
    });
    assert.equal(tampered.status, "DENIED");
    assert.equal(tampered.error?.code, "APPROVAL_PAYLOAD_MISMATCH");

    // Exact original arguments succeed and consume the approval
    const honest = await router.executeSingle({
      capabilityId: "mock-stdio__delete_record",
      arguments: { id: "safe_temp" },
      executionId: pending.executionId,
      approvalToken: approved.approvalToken,
    });
    assert.equal(honest.status, "COMPLETED");
  } finally {
    await mgr.closeAll();
    reg.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Regression #3 (Critical): host-isolation-manager refuses malformed JSON without wiping, writes manifest before mutations, and verifies backup SHA-256 before restore", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-iso-safe-"));
  const geminiDir = path.join(tmpDir, ".gemini");
  const cfgDir = path.join(geminiDir, "config");
  const stateDir = path.join(tmpDir, "state");
  fs.mkdirSync(cfgDir, { recursive: true });

  const brokenContent = "{ // invalid json with comment\n  \"mcpServers\": {}\n}";
  const mcpPath = path.join(cfgDir, "mcp_config.json");
  fs.writeFileSync(mcpPath, brokenContent, "utf-8");

  assert.throws(
    () =>
      applyHostContextIsolation({
        geminiDir,
        stateDir,
        gatewayRepoRoot: "C:\\repo",
      }),
    /Failed to parse JSON/i,
  );
  // Original file must remain 100% untouched!
  assert.equal(fs.readFileSync(mcpPath, "utf-8"), brokenContent);

  // Valid apply, then corrupt backup file -> restore must detect SHA-256 mismatch BEFORE overwriting targetPath!
  fs.writeFileSync(mcpPath, JSON.stringify({ mcpServers: { s1: { command: "node" } } }), "utf-8");
  applyHostContextIsolation({ geminiDir, stateDir, gatewayRepoRoot: "C:\\repo" });
  const targetAfterApply = fs.readFileSync(mcpPath, "utf-8");

  const bakFile = path.join(stateDir, "backups", "global_mcp_config.bak.json");
  fs.writeFileSync(bakFile, "CORRUPTED_BACKUP", "utf-8");

  assert.throws(
    () => restoreHostContextIsolation({ geminiDir, stateDir }),
    /SHA-256 mismatch/i,
  );
  // Target file was NOT overwritten with CORRUPTED_BACKUP, and manifest is still preserved!
  assert.equal(fs.readFileSync(mcpPath, "utf-8"), targetAfterApply);
  assert.equal(fs.existsSync(path.join(stateDir, "isolation-backup-manifest.json")), true);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("Regression #4 (Important): redactor preserves path/pattern/patch, identifiers cover all 17 @cloudflare/codemode reserved words, Ajv fails closed on broken schema, registry survives tool reorder, and Code Mode logs inner calls + McpToolExecutionError + serve HTTP MCP", async () => {
  // 1. Redactor preserves path, filePath, pattern, patch
  const obj = {
    path: "C:\\Users\\dev\\file.txt",
    filePath: "/a/b/c",
    pattern: "^foo$",
    patch: "diff",
    gh_pat: "secret_pat_123456",
    personal_access_token: "secret_tok_999",
  };
  const red = redactSecrets(obj) as Record<string, string>;
  assert.equal(red.path, "C:\\Users\\dev\\file.txt");
  assert.equal(red.filePath, "/a/b/c");
  assert.equal(red.pattern, "^foo$");
  assert.equal(red.patch, "diff");
  assert.match(red.gh_pat, /^\[REDACTED/);
  assert.match(red.personal_access_token, /^\[REDACTED/);

  // 2. All 17 extra reserved words from @cloudflare/codemode are prefixed so sanitizeToolName never mutates them
  const extraReserved = [
    "abstract", "boolean", "byte", "char", "double", "final", "float", "goto",
    "int", "long", "native", "short", "synchronized", "throws", "transient",
    "undefined", "volatile",
  ];
  for (const word of extraReserved) {
    const id = toCodeIdentifier(word);
    assert.equal(id, `fn_${word}`);
  }

  // 3. Ajv fails closed on uncompilable broken $ref schema instead of silently allowing invalid input
  const brokenRefSchema = {
    type: "object",
    properties: { x: { $ref: "https://nonexistent.invalid/schema.json#/defs/X" } },
  };
  const vRes = validateToolArguments(brokenRefSchema, { x: 123 });
  assert.equal(vRes.valid, false);
  assert.match(vRes.errors[0] ?? "", /Schema compilation failed/i);

  // 4. Registry tool reorder + Code Mode inner audit log + McpToolExecutionError + HTTP `serve`
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-reg-audit-"));
  const auditFile = path.join(tmpDir, "audit.jsonl");
  const reg = new McpRegistry(path.join(tmpDir, "reg.sqlite"));
  const mgr = new McpConnectionManager();

  try {
    reg.upsertServer({
      serverId: "mock-stdio",
      transport: "stdio",
      command: process.execPath,
      args: [MOCK_SERVER],
      originSource: "test",
      state: "REGISTERED",
      toolCount: 0,
    });
    // Upsert colliding tool names in order A, B then refresh in reversed order B, A -> must NOT throw UNIQUE constraint
    reg.upsertCapabilities(
      "mock-stdio",
      [
        { name: "query-docs", inputSchema: { type: "object" } },
        { name: "query_docs", inputSchema: { type: "object" } },
      ],
      "CACHE_SNAPSHOT",
    );
    reg.upsertCapabilities(
      "mock-stdio",
      [
        { name: "query_docs", inputSchema: { type: "object" } },
        { name: "query-docs", inputSchema: { type: "object" } },
      ],
      "CACHE_SNAPSHOT",
    );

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
      toolPatternPolicies: [{ pattern: "delete", action: "require_confirmation", reason: "confirm" }],
      toolOverrides: {},
    });
    const router = new ExecutionRouter({
      registry: reg,
      connectionManager: mgr,
      policyEngine: policy,
      getEnabledServers: () => new Set(["mock-stdio"]),
      activeProfileName: () => "pilot",
      auditLogPath: auditFile,
    });
    const bridge = await startLoopbackBridge({ router, registry: reg });
    const workerd = new WorkerdCodeModeHost({
      bridgeUrl: bridge.url,
      bridgeBearerToken: bridge.bearerToken,
      bridge,
    });

    try {
      const codeRun = await workerd.executeCode({
        code: `async () => {
          const okCall = await mcp.mock_stdio.echo_json({ message: "Bearer inner_secret_token_77", count: 1 });
          let caughtName = "";
          let caughtCid = "";
          try {
            await mcp.mock_stdio.delete_record({ id: "x" });
          } catch (e) {
            caughtName = e.name;
            caughtCid = e.canonicalId;
          }
          return { echoed: okCall.data.echoed, caughtName, caughtCid };
        }`,
      });
      assert.equal(codeRun.status, "COMPLETED");
      assert.equal((codeRun.data as any).caughtName, "McpToolExecutionError");
      assert.equal((codeRun.data as any).caughtCid, "mock-stdio__delete_record");

      // Audit log MUST contain inner Code Mode tool calls with redacted Bearer token!
      const auditLines = fs.readFileSync(auditFile, "utf-8").trim().split("\n");
      assert.ok(auditLines.length >= 2);
      assert.doesNotMatch(auditLines.join("\n"), /inner_secret_token_77/);
      assert.match(auditLines.join("\n"), /mock-stdio__echo_json/);

      // Streamable HTTP `serve` endpoint exposes strictly 4 tools over HTTP
      const runtime = await createGatewayRuntime({
        dbPath: path.join(tmpDir, "http.sqlite"),
        autoImportGemini: false,
      });
      const httpHandle = await startHttpCodeModeServer(runtime, 0);
      const httpClient = new Client({ name: "http-test", version: "0.1.0" }, { capabilities: {} });
      try {
        await httpClient.connect(new StreamableHTTPClientTransport(new URL(httpHandle.url)));
        const listed = await httpClient.listTools();
        assert.equal(listed.tools.length, 4);
      } finally {
        await httpClient.close();
        await httpHandle.close();
        await runtime.close();
      }
    } finally {
      await workerd.dispose();
      await bridge.close();
    }
  } finally {
    await mgr.closeAll();
    reg.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
