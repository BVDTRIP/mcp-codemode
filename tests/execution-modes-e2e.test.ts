import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createGatewayRuntime } from "../src/mcp-gateway/cli-runtime.ts";
import { writeBridgeSecret } from "../src/security/bridge-secret.ts";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("local mode executes inside local Miniflare workerd and reaches native CapWiki", async () => {
  const prevCapWikiMode = process.env.CODEMODE_CAPWIKI_MODE;
  process.env.CODEMODE_CAPWIKI_MODE = "native";
  const tmp = makeTempDir("cm-mode-local-");
  const rt = await createGatewayRuntime({
    dbPath: path.join(tmp, "registry.sqlite"),
    auditLogPath: path.join(tmp, "audit.jsonl"),
    autoImportGemini: false,
    autoImportCodex: false,
    executionMode: "local",
  });
  try {
    const host = await rt.getWorkerdHost();
    const res = await host.executeCode({
      code: "async () => { const r = await mcp.capability_wiki.list_skills({}); return { ok: r.ok, count: r.data?.total ?? r.data?.skills?.length ?? 0 }; }",
      timeoutMs: 15_000,
    });
    assert.equal(res.status, "COMPLETED");
    assert.equal((res.data as any)?.ok, true);
    assert.ok(((res.data as any)?.count ?? 0) >= 1);
  } finally {
    await rt.close();
    if (prevCapWikiMode === undefined) delete process.env.CODEMODE_CAPWIKI_MODE;
    else process.env.CODEMODE_CAPWIKI_MODE = prevCapWikiMode;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("cloud mode dispatches POST /execute-code with Bearer auth to remote Worker endpoint (not local Miniflare)", async () => {
  const tmp = makeTempDir("cm-mode-cloud-");
  const sharedToken = "c".repeat(64);
  let remoteHits = 0;
  let lastAuthHeader = "";

  const mockRemoteWorker = http.createServer(async (req, res) => {
    lastAuthHeader = req.headers.authorization ?? "";
    if (req.method === "GET" && req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, runtime: "cloudflare-workerd", executionMode: "cloud" }));
      return;
    }
    if (req.method === "POST" && req.url === "/execute-code") {
      if (req.headers.authorization !== `Bearer ${sharedToken}`) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Unauthorized" }));
        return;
      }
      remoteHits++;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ result: { executedOn: "remote-cloud-worker", value: 99 }, logs: ["cloud-log"] }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => mockRemoteWorker.listen(0, "127.0.0.1", () => resolve()));
  const workerPort = (mockRemoteWorker.address() as AddressInfo).port;
  const remoteWorkerUrl = `http://127.0.0.1:${workerPort}`;

  const rt = await createGatewayRuntime({
    dbPath: path.join(tmp, "registry.sqlite"),
    auditLogPath: path.join(tmp, "audit.jsonl"),
    autoImportGemini: false,
    autoImportCodex: false,
    executionMode: "cloud",
    remoteWorkerUrl,
    remoteWorkerToken: sharedToken,
  });

  try {
    const host = await rt.getWorkerdHost();
    const res = await host.executeCode({ code: "async () => 99", timeoutMs: 10_000 });
    assert.equal(res.status, "COMPLETED");
    assert.equal(remoteHits, 1, "cloud mode must dispatch to remote Worker URL");
    assert.equal(lastAuthHeader, `Bearer ${sharedToken}`);
    assert.deepEqual(res.data, { executedOn: "remote-cloud-worker", value: 99 });
  } finally {
    await rt.close();
    await new Promise<void>((resolve) => mockRemoteWorker.close(() => resolve()));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("hybrid mode authenticates Remote Worker <-> local Loopback Bridge using shared .codemode-bridge.secret", async () => {
  const tmp = makeTempDir("cm-mode-hybrid-");
  const sharedToken = "d".repeat(64);
  writeBridgeSecret(tmp, sharedToken);
  // repoRoot=tmp has no skills/: seed bundled skills so CapWiki indexes >= 1 skill (assertion stays strict)
  fs.cpSync(path.resolve(import.meta.dirname, "..", "skills"), path.join(tmp, "skills"), { recursive: true });

  // Pick a fixed local bridge port for the hybrid test
  const probe = http.createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", () => resolve()));
  const bridgePort = (probe.address() as AddressInfo).port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  const bridgeUrl = `http://127.0.0.1:${bridgePort}`;

  // Mock remote Cloudflare Worker that calls back into the host's loopback bridge using the SAME sharedToken
  const mockHybridWorker = http.createServer(async (req, res) => {
    if (req.method === "GET" && req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, runtime: "cloudflare-workerd", executionMode: "hybrid" }));
      return;
    }
    if (req.method === "POST" && req.url === "/execute-code") {
      if (req.headers.authorization !== `Bearer ${sharedToken}`) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Unauthorized" }));
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf-8")) as { executionId: string };

      // Call back to host loopback bridge /invoke with sharedToken
      const bridgeResp = await fetch(`${bridgeUrl}/invoke`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${sharedToken}`,
        },
        body: JSON.stringify({
          executionId: body.executionId,
          capabilityId: "capability-wiki__list_skills",
          arguments: {},
        }),
      });
      const bridgeJson = (await bridgeResp.json()) as {
        ok: boolean;
        envelope?: { data?: { total?: number; skills?: unknown[] } };
      };
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          result: {
            mode: "hybrid",
            bridgeHttpStatus: bridgeResp.status,
            bridgeOk: bridgeJson.ok,
            skillCount: bridgeJson.envelope?.data?.total ?? bridgeJson.envelope?.data?.skills?.length ?? 0,
          },
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => mockHybridWorker.listen(0, "127.0.0.1", () => resolve()));
  const workerPort = (mockHybridWorker.address() as AddressInfo).port;

  const rt = await createGatewayRuntime({
    repoRoot: tmp,
    dbPath: path.join(tmp, "registry.sqlite"),
    auditLogPath: path.join(tmp, "audit.jsonl"),
    autoImportGemini: false,
    autoImportCodex: false,
    executionMode: "hybrid",
    remoteWorkerUrl: `http://127.0.0.1:${workerPort}`,
    bridgePort,
  });

  try {
    const host = await rt.getWorkerdHost();
    const res = await host.executeCode({
      code: "async () => mcp.capability_wiki.list_skills({})",
      timeoutMs: 10_000,
    });
    assert.equal(res.status, "COMPLETED");
    assert.equal((res.data as any)?.mode, "hybrid");
    assert.equal((res.data as any)?.bridgeHttpStatus, 200);
    assert.equal((res.data as any)?.bridgeOk, true);
    assert.ok(((res.data as any)?.skillCount ?? 0) >= 1);
    assert.equal(res.invocationsCount, 1);
  } finally {
    await rt.close();
    await new Promise<void>((resolve) => mockHybridWorker.close(() => resolve()));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
