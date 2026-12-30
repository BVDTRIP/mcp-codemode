import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startLoopbackBridge, type LoopbackBridgeHandle } from "../src/bridge/loopback-rpc-server.ts";
import { WorkerdCodeModeHost } from "../src/worker/workerd-host.ts";
import { createGatewayRuntime, type GatewayRuntime } from "../src/mcp-gateway/cli-runtime.ts";

let tempRoot = "";
let tempWorkspace = "";
let runtime: GatewayRuntime | undefined;
let bridge: LoopbackBridgeHandle | undefined;

before(async () => {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "p0-warmup-batch-"));
  tempWorkspace = path.join(tempRoot, "workspace");
  fs.mkdirSync(tempWorkspace, { recursive: true });

  fs.writeFileSync(
    path.join(tempWorkspace, "package.json"),
    JSON.stringify({ name: "p0-batch-fixture", version: "1.0.0" }, null, 2) + "\n",
    "utf-8",
  );
  fs.writeFileSync(
    path.join(tempWorkspace, "sample.ts"),
    [
      "export function computeSum(a: number, b: number): number {",
      "  return a + b;",
      "}",
      "",
      "export class SampleService {",
      "  ping(): string { return 'pong'; }",
      "}",
      "",
    ].join("\n"),
    "utf-8",
  );

  runtime = await createGatewayRuntime({
    dbPath: path.join(tempRoot, "registry.sqlite"),
    auditLogPath: path.join(tempRoot, "audit.jsonl"),
    autoImportGemini: false,
    autoImportCodex: false,
    profileOverride: "pilot",
    includeNativeProviders: true,
  });

  bridge = await startLoopbackBridge({
    router: runtime.router,
    registry: runtime.registry,
    discovery: runtime.discovery,
  });
});

after(async () => {
  if (bridge) {
    await bridge.close();
    bridge = undefined;
  }
  if (runtime) {
    await runtime.close();
    runtime = undefined;
  }
  if (tempRoot && fs.existsSync(tempRoot)) {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

describe("POST /rpc/batch loopback endpoint", () => {
  it("executes 3 calls including 2 valid codeops calls and 1 invalid capability without aborting siblings", async () => {
    assert.ok(bridge);
    const resp = await fetch(`${bridge.url}/rpc/batch`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${bridge.bearerToken}`,
      },
      body: JSON.stringify({
        executionId: "batch_test_1",
        calls: [
          {
            canonicalId: "codeops__workspace_snapshot",
            args: { cwd: tempWorkspace },
          },
          {
            canonicalId: "codeops__quick_outline",
            args: { cwd: tempWorkspace, paths: ["sample.ts"] },
          },
          {
            canonicalId: "nonexistent__missing_tool",
            args: {},
          },
        ],
      }),
    });

    assert.equal(resp.status, 200);
    const payload = (await resp.json()) as {
      results: Array<{ index: number; ok: boolean; data?: unknown; text?: string; error?: string }>;
    };
    assert.ok(Array.isArray(payload.results));
    assert.equal(payload.results.length, 3);

    assert.equal(payload.results[0].index, 0);
    assert.equal(payload.results[0].ok, true);
    assert.match(String(payload.results[0].text ?? JSON.stringify(payload.results[0].data)), /p0-batch-fixture/);

    assert.equal(payload.results[1].index, 1);
    assert.equal(payload.results[1].ok, true);
    assert.match(String(payload.results[1].text ?? JSON.stringify(payload.results[1].data)), /computeSum/);

    assert.equal(payload.results[2].index, 2);
    assert.equal(payload.results[2].ok, false);
    assert.ok(typeof payload.results[2].error === "string" && payload.results[2].error.length > 0);
  });

  it("rejects unauthorized requests with 401", async () => {
    assert.ok(bridge);
    const noAuth = await fetch(`${bridge.url}/rpc/batch`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        executionId: "unauth_1",
        calls: [{ canonicalId: "codeops__workspace_snapshot", args: { cwd: tempWorkspace } }],
      }),
    });
    assert.equal(noAuth.status, 401);

    const wrongAuth = await fetch(`${bridge.url}/rpc/batch`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer wrong-token",
      },
      body: JSON.stringify({
        executionId: "unauth_2",
        calls: [{ canonicalId: "codeops__workspace_snapshot", args: { cwd: tempWorkspace } }],
      }),
    });
    assert.equal(wrongAuth.status, 401);
  });

  it("rejects batches >32 items with 400", async () => {
    assert.ok(bridge);
    const calls = Array.from({ length: 33 }, () => ({
      canonicalId: "codeops__workspace_snapshot",
      args: { cwd: tempWorkspace },
    }));
    const resp = await fetch(`${bridge.url}/rpc/batch`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${bridge.bearerToken}`,
      },
      body: JSON.stringify({ executionId: "too_many", calls }),
    });
    assert.equal(resp.status, 400);
  });

  it("rejects invalid payloads with 400", async () => {
    assert.ok(bridge);
    const headers = {
      "content-type": "application/json",
      authorization: `Bearer ${bridge.bearerToken}`,
    };

    const badJson = await fetch(`${bridge.url}/rpc/batch`, {
      method: "POST",
      headers,
      body: "{not-valid-json",
    });
    assert.equal(badJson.status, 400);

    const emptyCalls = await fetch(`${bridge.url}/rpc/batch`, {
      method: "POST",
      headers,
      body: JSON.stringify({ executionId: "empty", calls: [] }),
    });
    assert.equal(emptyCalls.status, 400);

    const missingCalls = await fetch(`${bridge.url}/rpc/batch`, {
      method: "POST",
      headers,
      body: JSON.stringify({ executionId: "missing" }),
    });
    assert.equal(missingCalls.status, 400);

    const nonArrayCalls = await fetch(`${bridge.url}/rpc/batch`, {
      method: "POST",
      headers,
      body: JSON.stringify({ executionId: "bad_type", calls: "not-an-array" }),
    });
    assert.equal(nonArrayCalls.status, 400);
  });
});

describe("WorkerdCodeModeHost background warmUp", () => {
  it("warmUp() is idempotent, isWarm() reflects warm state, and dispose() cleans up cleanly", async () => {
    assert.ok(bridge);
    const host = new WorkerdCodeModeHost({
      bridgeUrl: bridge.url,
      bridgeBearerToken: bridge.bearerToken,
      bridge,
    });

    try {
      assert.equal(host.isWarm(), false);

      // Idempotent non-blocking fire-and-forget calls
      const r1 = host.warmUp();
      const r2 = host.warmUp();
      assert.equal(r1, undefined);
      assert.equal(r2, undefined);

      // Wait for background warm-up to settle
      const deadline = Date.now() + 15_000;
      while (!host.isWarm() && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      assert.equal(host.isWarm(), true, "Expected host.isWarm() to become true after warmUp()");

      // Calling warmUp() again after warm is a no-op
      host.warmUp();
      assert.equal(host.isWarm(), true);
    } finally {
      await host.dispose();
    }

    assert.equal(host.isDisposed(), true);
    assert.equal(host.isWarm(), false);

    // Calling warmUp() after dispose() is a safe no-op
    host.warmUp();
    assert.equal(host.isWarm(), false);
  });

  it("dispose() cleanly cancels/awaits in-flight warmUp() without unhandled rejections", async () => {
    assert.ok(bridge);
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    const host = new WorkerdCodeModeHost({
      bridgeUrl: bridge.url,
      bridgeBearerToken: bridge.bearerToken,
      bridge,
    });

    try {
      host.warmUp();
      // Immediately dispose while warmUp() is in-flight
      await host.dispose();
      assert.equal(host.isDisposed(), true);
      assert.equal(host.isWarm(), false);
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.equal(unhandled.length, 0, `Unexpected unhandled rejections: ${String(unhandled)}`);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});

describe("GatewayRuntimeOptions.warmUpWorkerd", () => {
  it("supports non-blocking warmUpWorkerd option and clean close()", async () => {
    const subDir = fs.mkdtempSync(path.join(os.tmpdir(), "p0-gw-warmup-"));
    let gw: GatewayRuntime | undefined;
    try {
      gw = await createGatewayRuntime({
        dbPath: path.join(subDir, "registry.sqlite"),
        auditLogPath: path.join(subDir, "audit.jsonl"),
        autoImportGemini: false,
        autoImportCodex: false,
        profileOverride: "pilot",
        includeNativeProviders: true,
        warmUpWorkerd: true,
      });
      // Immediately close while warm-up may still be in-flight
      await gw.close();
      gw = undefined;
    } finally {
      if (gw) await gw.close();
      fs.rmSync(subDir, { recursive: true, force: true });
    }
  });
});
