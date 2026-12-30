import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpConnectionManager, buildChildEnvironment } from "../src/connection/connection-manager.ts";
import { McpRegistry } from "../src/registry/sqlite-registry.ts";
import { PolicyEngine } from "../src/execution/policy-engine.ts";
import { ExecutionRouter } from "../src/execution/execution-router.ts";
import { startLoopbackBridge } from "../src/bridge/loopback-rpc-server.ts";
import { WorkerdCodeModeHost } from "../src/worker/workerd-host.ts";
import { redactSecrets } from "../src/security/redactor.ts";
import { discoverGeminiServerConfigs } from "../src/registry/gemini-importer.ts";
import { importLuEcosystem } from "../src/registry/lu-importer.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MOCK_SERVER = path.join(__dirname, "fixtures", "mock-stdio-mcp.mjs");

async function createWorkerdFixture() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-limits-test-"));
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
  const workerdHost = new WorkerdCodeModeHost({
    bridgeUrl: bridge.url,
    bridgeBearerToken: bridge.bearerToken,
    bridge,
  });

  return {
    tmpDir,
    reg,
    mgr,
    router,
    bridge,
    workerdHost,
    async cleanup() {
      await workerdHost.dispose();
      await bridge.close();
      await mgr.closeAll();
      reg.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

test("(a) WorkerdCodeModeHost terminates synchronous infinite loop within <= 5000ms and recovers for subsequent calls", async () => {
  const fx = await createWorkerdFixture();
  try {
    await fx.workerdHost.start();

    const started = Date.now();
    const hungGuard = new Promise<never>((_, reject) => {
      const t = setTimeout(() => reject(new Error("TEST_GUARD_HUNG_OVER_6000MS")), 6000);
      t.unref?.();
    });

    const loopRes = await Promise.race([
      fx.workerdHost.executeCode({
        code: "async () => { while (true) {} }",
        timeoutMs: 1500,
        cpuMs: 500,
      } as any),
      hungGuard,
    ]);
    const elapsed = Date.now() - started;

    assert.equal(loopRes.status, "FAILED");
    assert.ok(loopRes.error?.message, "expected error message on infinite loop");
    assert.ok(elapsed <= 5000, `expected termination <= 5000ms, took ${elapsed}ms`);

    const followUp = await fx.workerdHost.executeCode({
      code: "async () => 42",
      timeoutMs: 5000,
    });
    assert.equal(followUp.status, "COMPLETED");
    assert.equal(followUp.data, 42);

    // Default-option while(true){} (no explicit timeoutMs/cpuMs) must also terminate within <= 5500ms
    const defaultStart = Date.now();
    const defaultLoopRes = await Promise.race([
      fx.workerdHost.executeCode({
        code: "async () => { while (true) {} }",
      }),
      new Promise<never>((_, reject) => {
        const t = setTimeout(() => reject(new Error("DEFAULT_LOOP_HUNG_OVER_6000MS")), 6000);
        t.unref?.();
      }),
    ]);
    const defaultElapsed = Date.now() - defaultStart;
    assert.equal(defaultLoopRes.status, "FAILED");
    assert.equal(defaultLoopRes.error?.code, "CODEMODE_TIMEOUT");
    assert.ok(defaultElapsed <= 5500, `expected default infinite loop termination <= 5500ms, took ${defaultElapsed}ms`);

    // Env-var override CODEMODE_WORKERD_CPU_MS should shorten default CPU budget
    const prevCpuEnv = process.env.CODEMODE_WORKERD_CPU_MS;
    process.env.CODEMODE_WORKERD_CPU_MS = "800";
    try {
      const envStart = Date.now();
      const envLoopRes = await fx.workerdHost.executeCode({
        code: "async () => { while (true) {} }",
      });
      const envElapsed = Date.now() - envStart;
      assert.equal(envLoopRes.status, "FAILED");
      assert.equal(envLoopRes.error?.code, "CODEMODE_TIMEOUT");
      assert.ok(envElapsed <= 2500, `expected env-overridden CPU limit <= 2500ms, took ${envElapsed}ms`);
    } finally {
      if (prevCpuEnv === undefined) delete process.env.CODEMODE_WORKERD_CPU_MS;
      else process.env.CODEMODE_WORKERD_CPU_MS = prevCpuEnv;
    }
  } finally {
    await fx.cleanup();
  }
});

test("(b) WorkerdCodeModeHost bounds console.log output to <= 24_000 chars (+ truncation marker) and handles unserializable thrown values", async () => {
  const fx = await createWorkerdFixture();
  try {
    await fx.workerdHost.start();

    const bigLogRes = await fx.workerdHost.executeCode({
      code: `async () => {
        console.log("A".repeat(50_000));
        console.log("B".repeat(10_000));
        return "done";
      }`,
      timeoutMs: 10_000,
    });
    assert.equal(bigLogRes.status, "COMPLETED");
    assert.equal(bigLogRes.data, "done");
    assert.ok(Array.isArray(bigLogRes.logs) && bigLogRes.logs.length > 0);
    const totalLogChars = bigLogRes.logs.join("\n").length;
    assert.ok(totalLogChars <= 24_200, `expected bounded logs <= 24_200 chars, got ${totalLogChars}`);
    assert.match(bigLogRes.logs.join("\n"), /truncated/i);

    const nullProtoRes = await fx.workerdHost.executeCode({
      code: `async () => {
        console.log("before-null-proto-throw");
        throw Object.create(null);
      }`,
      timeoutMs: 10_000,
    });
    assert.equal(nullProtoRes.status, "FAILED");
    assert.ok(nullProtoRes.error?.message, "expected clean error message for Object.create(null)");
    assert.ok(
      nullProtoRes.logs?.some((l) => l.includes("before-null-proto-throw")),
      "expected logs to be preserved when throwing Object.create(null)",
    );

    const symbolThrowRes = await fx.workerdHost.executeCode({
      code: `async () => {
        console.log("before-symbol-throw");
        throw Symbol("boom");
      }`,
      timeoutMs: 10_000,
    });
    assert.equal(symbolThrowRes.status, "FAILED");
    assert.match(symbolThrowRes.error?.message ?? "", /Symbol\(boom\)/);
    assert.ok(
      symbolThrowRes.logs?.some((l) => l.includes("before-symbol-throw")),
      "expected logs to be preserved when throwing Symbol()",
    );
  } finally {
    await fx.cleanup();
  }
});

test("(c) redactSecrets redacts GitHub fine-grained PAT, Google API key, AWS key, JWT, PEM key, URL credentials, and arrays under sensitive keys", () => {
  const ghPat = ["github_pat_", "11ABCDEFG0123456789_xyz9876543210"].join("");
  const googleKey = ["AIza", "SyD-1234567890", "abcdefghijklmnopqrstu"].join("");
  const googleKeyEndingHyphen = ["AIza", "SyD-1234567890", "abcdefghijklmnopqrst-"].join("");
  const awsKey = ["AKIA", "IOSFODNN7EXAMPLE"].join("");
  const jwt = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkpvaG4ifQ.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c";
  const jwtEndingHyphen = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkpvaG4ifQ.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5-";
  const pem = "-----BEGIN " + "RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAnFakeKeyBody12345\n-----END RSA PRIVATE KEY-----";
  const urlCreds = "https://alice:super_secret_pw@api.example.com/v1/items";

  const payload = {
    ghPat,
    googleKey,
    googleKeyEndingHyphen,
    awsKey,
    jwt,
    jwtEndingHyphen,
    pem,
    urlCreds,
    apiKeys: ["secret-val-123", "another-secret-456"],
    tokens: ["tok-abc-999"],
    secrets: ["sec-xyz-888"],
  };

  const redacted = redactSecrets(payload) as Record<string, any>;
  const serialized = JSON.stringify(redacted);

  assert.doesNotMatch(serialized, new RegExp(ghPat));
  assert.doesNotMatch(serialized, new RegExp(googleKey));
  assert.doesNotMatch(serialized, /AIzaSyD-1234567890abcdefghijklmnopqrst-/);
  assert.equal(redacted.googleKeyEndingHyphen, `[REDACTED len=${googleKeyEndingHyphen.length}]`);
  assert.doesNotMatch(serialized, new RegExp(awsKey));
  assert.doesNotMatch(serialized, /SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c/);
  assert.doesNotMatch(serialized, /SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5-/);
  assert.equal(redacted.jwtEndingHyphen, `[REDACTED len=${jwtEndingHyphen.length}]`);
  assert.doesNotMatch(serialized, /MIIEowIBAAKCAQEAnFakeKeyBody12345/);
  assert.doesNotMatch(serialized, /super_secret_pw/);
  assert.doesNotMatch(serialized, /secret-val-123/);
  assert.doesNotMatch(serialized, /another-secret-456/);
  assert.doesNotMatch(serialized, /tok-abc-999/);
  assert.doesNotMatch(serialized, /sec-xyz-888/);
  assert.match(redacted.urlCreds, /^https:\/\/\[REDACTED\]@api\.example\.com\/v1\/items$/);
});

test("(d) Live ExecuteResponse in single and code modes redacts secrets in data, logs, error.message, and SQLite target_summary/error_message", async () => {
  const fx = await createWorkerdFixture();
  try {
    await fx.workerdHost.start();
    const ghPat = ["github_pat_", "11LIVELEAK0123456789_abcdef123456"].join("");
    const awsKey = ["AKIA", "LIVELEAK7EXAMPLE"].join("");

    // Single mode: secret returned in data
    const singleRes = await fx.router.executeSingle({
      capabilityId: "mock-stdio__echo_json",
      arguments: { message: `leak ${ghPat} and ${awsKey}`, count: 1 },
    });
    assert.equal(singleRes.status, "COMPLETED");
    const singleJson = JSON.stringify(singleRes);
    assert.doesNotMatch(singleJson, new RegExp(ghPat));
    assert.doesNotMatch(singleJson, new RegExp(awsKey));

    // Code mode: secret in data, logs, and codeSummary (stored in target_summary)
    const codeOk = await fx.workerdHost.executeCode({
      code: `async () => {
        console.log("token=${ghPat}");
        return { key: "${awsKey}", apiKeys: ["live-secret-999"] };
      }`,
      timeoutMs: 10_000,
    });
    assert.equal(codeOk.status, "COMPLETED");
    const codeOkJson = JSON.stringify(codeOk);
    assert.doesNotMatch(codeOkJson, new RegExp(ghPat));
    assert.doesNotMatch(codeOkJson, new RegExp(awsKey));
    assert.doesNotMatch(codeOkJson, /live-secret-999/);

    // Code mode: truncated result via maxResultBytes must still redact key-based secrets before truncation
    const codeTruncated = await fx.workerdHost.executeCode({
      code: `async () => {
        return { password: "plain-secret-value", padding: "x".repeat(5000) };
      }`,
      timeoutMs: 10_000,
      maxResultBytes: 512,
    });
    assert.equal(codeTruncated.status, "COMPLETED");
    assert.equal((codeTruncated.data as any)?._truncated, true);
    assert.doesNotMatch(JSON.stringify(codeTruncated), /plain-secret-value/);

    // Code mode: secret in thrown error.message
    const codeErr = await fx.workerdHost.executeCode({
      code: `async () => {
        console.log("errlog ${awsKey}");
        throw new Error("boom ${ghPat}");
      }`,
      timeoutMs: 10_000,
    });
    assert.equal(codeErr.status, "FAILED");
    const codeErrJson = JSON.stringify(codeErr);
    assert.doesNotMatch(codeErrJson, new RegExp(ghPat));
    assert.doesNotMatch(codeErrJson, new RegExp(awsKey));

    // Check SQLite executions table target_summary & error_message are redacted
    const rows = fx.reg.db
      .prepare("SELECT target_summary, error_message FROM executions")
      .all() as Array<{ target_summary: string; error_message: string | null }>;
    const allDbText = JSON.stringify(rows);
    assert.doesNotMatch(allDbText, new RegExp(ghPat));
    assert.doesNotMatch(allDbText, new RegExp(awsKey));
  } finally {
    await fx.cleanup();
  }
});

test("(e) gemini-importer and lu-importer emit an explicit non-empty inheritEnv allowlist and do not leak arbitrary host env secrets", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-env-allowlist-"));
  try {
    // 1. Gemini importer
    const geminiDir = path.join(tmpDir, ".gemini");
    const cfgDir = path.join(geminiDir, "config");
    const pluginDir = path.join(cfgDir, "plugins", "demo-plugin");
    fs.mkdirSync(pluginDir, { recursive: true });

    fs.writeFileSync(
      path.join(cfgDir, "mcp_config.json"),
      JSON.stringify({
        mcpServers: {
          "main-stdio": { command: "node", args: ["server.js"] },
        },
      }),
    );
    fs.writeFileSync(
      path.join(pluginDir, "mcp_config.json"),
      JSON.stringify({
        mcpServers: {
          "plugin-stdio": { command: "node", args: ["plugin.js"] },
        },
      }),
    );

    const discovered = discoverGeminiServerConfigs({ geminiDir });
    const mainCfg = discovered.get("main-stdio")?.config;
    const pluginCfg = discovered.get("plugin-stdio")?.config;
    assert.ok(mainCfg && Array.isArray(mainCfg.inheritEnv) && mainCfg.inheritEnv.length > 0, "main-stdio must have explicit non-empty inheritEnv");
    assert.ok(pluginCfg && Array.isArray(pluginCfg.inheritEnv) && pluginCfg.inheritEnv.length > 0, "plugin-stdio must have explicit non-empty inheritEnv");

    const fakeHostEnv: NodeJS.ProcessEnv = {
      PATH: "C:\\Windows\\System32",
      SystemRoot: "C:\\Windows",
      SUPER_SECRET_HOST_TOKEN: "do-not-leak-me",
    };
    const childEnv = buildChildEnvironment(mainCfg, fakeHostEnv);
    assert.equal(childEnv.SUPER_SECRET_HOST_TOKEN, undefined);
    assert.equal(childEnv.PATH, "C:\\Windows\\System32");

    // 2. LU importer
    const backupPath = path.join(tmpDir, "store_backup.json");
    fs.writeFileSync(
      backupPath,
      JSON.stringify({
        "locally-uncensored-mcp-servers": JSON.stringify({
          state: {
            servers: [
              { id: "lu-1", name: "fastsh", transport: "stdio", command: "node", args: ["x.js"], enabled: true },
            ],
          },
        }),
      }),
    );
    const reg = new McpRegistry(path.join(tmpDir, "lu.sqlite"));
    try {
      const luRes = importLuEcosystem({ registry: reg, storeBackupPath: backupPath });
      assert.equal(luRes.serverConfigs.length, 1);
      const luCfg = luRes.serverConfigs[0];
      assert.ok(Array.isArray(luCfg.inheritEnv) && luCfg.inheritEnv.length > 0, "lu server must have explicit non-empty inheritEnv");
      const luChildEnv = buildChildEnvironment(luCfg, fakeHostEnv);
      assert.equal(luChildEnv.SUPER_SECRET_HOST_TOKEN, undefined);
    } finally {
      reg.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
