import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Miniflare } from "miniflare";
import { resolveOrCreateBridgeSecret, readBridgeSecret } from "../src/security/bridge-secret.ts";
import { startLoopbackBridge } from "../src/bridge/loopback-rpc-server.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const WORKER_BUNDLE = path.join(REPO_ROOT, "dist", "codemode-worker.mjs");

test("resolveOrCreateBridgeSecret persists and reuses token idempotently", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cm-secret-"));
  try {
    const first = resolveOrCreateBridgeSecret(tmp);
    assert.equal(first.created, true);
    assert.equal(first.token.length, 64);
    assert.equal(fs.existsSync(first.secretPath), true);

    const second = resolveOrCreateBridgeSecret(tmp);
    assert.equal(second.created, false);
    assert.equal(second.token, first.token);
    assert.equal(readBridgeSecret(tmp), first.token);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("startLoopbackBridge uses provided shared bearerToken and serves authenticated /health", async () => {
  const shared = "a".repeat(64);
  const fakeRegistry = { getNamespaceManifests: () => [] } as any;
  const fakeRouter = {} as any;
  const bridge = await startLoopbackBridge({
    router: fakeRouter,
    registry: fakeRegistry,
    bearerToken: shared,
  });
  try {
    assert.equal(bridge.bearerToken, shared);
    const unauth = await fetch(`${bridge.url}/health`, {
      headers: { authorization: "Bearer wrong-token" },
    });
    assert.equal(unauth.status, 401);

    const ok = await fetch(`${bridge.url}/health`, {
      headers: { authorization: `Bearer ${shared}` },
    });
    assert.equal(ok.status, 200);
    const body = (await ok.json()) as { ok: boolean; bridge: string };
    assert.equal(body.ok, true);
    assert.equal(body.bridge, "loopback-rpc");
  } finally {
    await bridge.close();
  }
});

test("compiled codemode-worker enforces Bearer auth on POST /execute-code when REQUIRE_EXEC_AUTH=true", async () => {
  assert.equal(fs.existsSync(WORKER_BUNDLE), true, "dist/codemode-worker.mjs must be built");
  const secret = "b".repeat(64);
  const workerCode = fs.readFileSync(WORKER_BUNDLE, "utf-8");

  const mf = new Miniflare({
    host: "127.0.0.1",
    port: 0,
    logRequests: false,
    telemetry: { enabled: false },
    enableDevRegistry: false,
    workers: [
      {
        config: {
          name: "codemode-auth-test",
          compatibilityDate: "2025-06-01",
          compatibilityFlags: ["nodejs_compat"],
          manifest: {
            mainModule: "codemode-worker.mjs",
            modulesRoot: path.dirname(WORKER_BUNDLE),
            modules: {
              "codemode-worker.mjs": { type: "esm", contents: workerCode },
            },
          },
          env: {
            LOADER: { type: "worker-loader" },
            BRIDGE_URL: { type: "text", value: "https://bridge.example.dev" },
            BRIDGE_TOKEN: { type: "text", value: secret },
            REQUIRE_EXEC_AUTH: { type: "text", value: "true" },
            EXECUTION_MODE: { type: "text", value: "hybrid" },
          },
        },
      },
    ],
  } as any);

  try {
    const healthRes = await mf.dispatchFetch("http://localhost/health");
    assert.equal(healthRes.status, 200);
    const healthJson = (await healthRes.json()) as {
      ok: boolean;
      executionMode: string;
      authRequired: boolean;
    };
    assert.equal(healthJson.ok, true);
    assert.equal(healthJson.executionMode, "hybrid");
    assert.equal(healthJson.authRequired, true);

    const unauthRes = await mf.dispatchFetch("http://localhost/execute-code", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ executionId: "e1", code: "async () => 42", namespaces: [] }),
    });
    assert.equal(unauthRes.status, 401);

    const wrongRes = await mf.dispatchFetch("http://localhost/execute-code", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer wrong" },
      body: JSON.stringify({ executionId: "e1", code: "async () => 42", namespaces: [] }),
    });
    assert.equal(wrongRes.status, 401);

    const authRes = await mf.dispatchFetch("http://localhost/execute-code", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${secret}` },
      body: JSON.stringify({ executionId: "e2", code: "async () => 42", namespaces: [] }),
    });
    assert.equal(authRes.status, 200);
    const authJson = (await authRes.json()) as { result: number };
    assert.equal(authJson.result, 42);
  } finally {
    await mf.dispose();
  }
});
