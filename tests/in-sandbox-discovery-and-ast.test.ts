import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpConnectionManager } from "../src/connection/connection-manager.ts";
import { CapabilityDiscoveryEngine } from "../src/discovery/discovery-engine.ts";
import { ExecutionRouter } from "../src/execution/execution-router.ts";
import { PolicyEngine } from "../src/execution/policy-engine.ts";
import { McpRegistry } from "../src/registry/sqlite-registry.ts";
import { startLoopbackBridge } from "../src/bridge/loopback-rpc-server.ts";
import { WorkerdCodeModeHost } from "../src/worker/workerd-host.ts";
import { analyzeSandboxCode } from "../src/security/ast-preflight.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MOCK_SERVER = path.join(__dirname, "fixtures", "mock-stdio-mcp.mjs");

test("AST preflight rejects obfuscation and dynamic mcp access fast", () => {
  const bad = [
    `async () => eval("1+1")`,
    `async () => new Function("return 1")()`,
    `async () => WebAssembly.compile(new Uint8Array())`,
    `async () => Reflect.construct(Object, [])`,
    `async () => { const dyn = "x"; return mcp[dyn](); }`,
    `async () => { const d = "x"; return mcp.fastsh[d](); }`,
    `async () => ({}).constructor.constructor("return 1")()`,
  ];
  for (const code of bad) {
    const t0 = performance.now();
    const r = analyzeSandboxCode(code);
    assert.ok(performance.now() - t0 < 15, `slow: ${code}`);
    assert.equal(r.ok, false, code);
    assert.ok(r.violations.length > 0, code);
  }
});

test("AST preflight passes benign code and extracts namespaces", () => {
  const r = analyzeSandboxCode(
    `async () => { const obj = { a: 1 }; const key = "a"; const x = obj[key]; return await mcp.fastsh.run({ cmd: "echo hi" }); }`,
  );
  assert.deepEqual(r, { ok: true, violations: [], referencedNamespaces: ["fastsh"] });
  const r2 = analyzeSandboxCode(`async () => { await mcp.discover("x"); await mcp.call("a__b"); return mcp.zeta.f(mcp.alpha.g); }`);
  assert.equal(r2.ok, true);
  assert.deepEqual(r2.referencedNamespaces, ["alpha", "zeta"]);
});

async function fixture() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-p32-test-"));
  const reg = new McpRegistry(path.join(tmpDir, "reg.sqlite"));
  const mgr = new McpConnectionManager();
  for (const serverId of ["mock-a", "mock-b"]) {
    const def = {
      serverId,
      transport: "stdio" as const,
      command: process.execPath,
      args: [MOCK_SERVER],
      originSource: "test",
    };
    reg.upsertServer({ ...def, state: "REGISTERED", toolCount: 0 });
    mgr.registerServer(def);
    await reg.refreshFromLive(serverId, mgr, { enabledInPilot: true });
  }
  const enabled = new Set(["mock-a", "mock-b"]);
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
    getEnabledServers: () => enabled,
    activeProfileName: () => "pilot",
    auditLogPath: path.join(tmpDir, "audit.jsonl"),
  });
  const discovery = new CapabilityDiscoveryEngine(reg, () => enabled);
  const bridge = await startLoopbackBridge({ router, registry: reg, discovery });
  const host = new WorkerdCodeModeHost({
    bridgeUrl: bridge.url,
    bridgeBearerToken: bridge.bearerToken,
    bridge,
  });
  await host.start();
  return {
    host,
    bridge,
    async close() {
      await host.dispose();
      await bridge.close();
      await mgr.closeAll?.();
      reg.db.close?.();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

test("workerd rejects eval via AST preflight; mcp.discover/describe work in sandbox and honor scope", async () => {
  const fx = await fixture();
  try {
    const rej = await fx.host.executeCode({ code: `async () => eval("1+1")`, timeoutMs: 15_000 });
    assert.equal(rej.status, "FAILED");
    assert.equal(rej.error?.code, "AST_PREFLIGHT_REJECTED");
    assert.equal(rej.invocationsCount, 0);

    const ok = await fx.host.executeCode({
      code: `async () => { const hits = await mcp.discover("echo"); const details = await mcp.describe([hits[0].canonicalId]); return { count: hits.length, first: hits[0].canonicalId, hasTs: Boolean(details[0].typescriptSignature) }; }`,
      timeoutMs: 15_000,
    });
    assert.equal(ok.status, "COMPLETED", JSON.stringify(ok.error));
    const data = ok.data as { count: number; first: string; hasTs: boolean };
    assert.ok(data.count >= 1);
    assert.match(data.first, /echo_json$/);
    assert.equal(data.hasTs, true);

    const scoped = await fx.host.executeCode({
      allowedServers: ["mock-a"],
      code: `async () => { const hits = await mcp.discover("echo", { limit: 50 }); const d = await mcp.describe(["mock-b__echo_json", "mock-a__echo_json"]); return { servers: [...new Set(hits.map(h => h.serverId))], described: d.map(x => x.canonicalId), hasSchema: d.some(x => "inputSchema" in x) }; }`,
      timeoutMs: 15_000,
    });
    assert.equal(scoped.status, "COMPLETED", JSON.stringify(scoped.error));
    const sd = scoped.data as { servers: string[]; described: string[]; hasSchema: boolean };
    assert.deepEqual(sd.servers, ["mock-a"]);
    assert.deepEqual(sd.described, ["mock-a__echo_json"]);
  } finally {
    await fx.close();
  }
});

test("AST preflight: trailing-source injection rejected, property names not false positives", () => {
  for (const code of [
    `async () => 1); eval("x"); (1`,
    `async () => 1); new Function("return 1")(); (1`,
    `async () => 1; eval("x")`,
  ]) {
    assert.equal(analyzeSandboxCode(code).ok, false, code);
  }
  const unparse = analyzeSandboxCode(`async () => {`);
  assert.equal(unparse.ok, false);
  assert.match(unparse.violations[0], /rejected by preflight/);
  for (const code of [
    `async () => ({ WebAssembly: 1, eval: 2 }).WebAssembly`,
    `async () => { const o = { a: 1 }; return o.WebAssembly; }`,
  ]) {
    assert.equal(analyzeSandboxCode(code).ok, true, code);
  }
});

test("bridge: all routes require bearer; discover/describe need executionId", async () => {
  const fx = await fixture();
  try {
    for (const p of ["/discover", "/describe"]) {
      const noAuth = await fetch(`${fx.bridge.url}${p}`, { method: "POST", body: "{}" });
      assert.equal(noAuth.status, 401);
      const bad = await fetch(`${fx.bridge.url}${p}`, {
        method: "POST",
        headers: { authorization: "Bearer nope" },
        body: "{}",
      });
      assert.equal(bad.status, 401);
      const noExec = await fetch(`${fx.bridge.url}${p}`, {
        method: "POST",
        headers: { authorization: `Bearer ${fx.bridge.bearerToken}`, "content-type": "application/json" },
        body: JSON.stringify({ query: "echo", canonicalIds: ["mock-a__echo_json"] }),
      });
      assert.equal(noExec.status, 400);
    }
  } finally {
    await fx.close();
  }
});