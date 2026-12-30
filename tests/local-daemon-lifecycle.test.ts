import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createGatewayRuntime } from "../src/mcp-gateway/cli-runtime.ts";
import {
  startLocalDaemon,
  readDaemonState,
  isDaemonAlive,
} from "../src/daemon/local-daemon.ts";
import { toSourceScopedServerId } from "../src/registry/identifiers.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const MOCK_STDIO_SCRIPT = path.join(REPO_ROOT, "tests", "fixtures", "mock-stdio-mcp.mjs");
const RUNTIME_FIXTURE = path.join(REPO_ROOT, "tests", "fixtures", "codex-runtime");

async function createMockDaemonRuntime(tmpDir: string) {
  const dbPath = path.join(tmpDir, "registry.sqlite");
  const auditLogPath = path.join(tmpDir, "audit.jsonl");
  const serversConfigPath = path.join(tmpDir, "servers.json");
  fs.writeFileSync(
    serversConfigPath,
    JSON.stringify({
      activeProfile: "test",
      profiles: {
        test: { enabledServers: ["mock_echo"] },
      },
      serverEnrichments: {},
      customServers: {},
    }),
    "utf-8",
  );

  const runtime = await createGatewayRuntime({
    dbPath,
    serversConfigPath,
    auditLogPath,
    profileOverride: "test",
    autoImportGemini: false,
    autoImportCodex: false,
    geminiDir: path.join(tmpDir, "missing-gemini"),
  });

  runtime.connectionManager.registerServer({
    serverId: "mock_echo",
    transport: "stdio",
    command: process.execPath,
    args: [MOCK_STDIO_SCRIPT],
    originSource: "test",
    timeoutMs: 10_000,
    idleTimeoutMs: 60_000,
  });
  await runtime.registry.refreshFromLive("mock_echo", runtime.connectionManager, {
    enabledInPilot: true,
    category: "test",
    riskClass: "read_only",
  });

  return { runtime, dbPath };
}

test("1. Ephemeral port startup, state file creation, /health 200, and /api/exec 401 auth enforcement", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "codemode-daemon-auth-"));
  const statePath = path.join(tmpDir, "daemon.json");
  const { runtime, dbPath } = await createMockDaemonRuntime(tmpDir);
  const daemon = await startLocalDaemon({
    port: 0,
    statePath,
    runtime,
    dbPath,
    idleTtlMs: 0,
  });

  try {
    assert.ok(daemon.port > 0, "Daemon should bind an ephemeral port");
    assert.equal(daemon.host, "127.0.0.1");
    assert.ok(fs.existsSync(statePath), "State file should exist");

    const state = readDaemonState(statePath);
    assert.ok(state, "State file should parse cleanly");
    assert.equal(state.pid, process.pid);
    assert.equal(state.port, daemon.port);
    assert.equal(state.profile, "test");
    assert.equal(state.dbPath, dbPath);
    assert.match(state.token, /^[0-9a-f]{64}$/);
    assert.equal(await isDaemonAlive(state), true);

    // /health returns 200 without auth and never leaks token
    const healthRes = await fetch(`http://127.0.0.1:${daemon.port}/health`);
    assert.equal(healthRes.status, 200);
    const healthText = await healthRes.text();
    assert.ok(!healthText.includes(state.token), "/health must never leak auth token");
    const healthJson = JSON.parse(healthText);
    assert.equal(healthJson.ok, true);
    assert.equal(healthJson.pid, process.pid);
    assert.equal(healthJson.profile, "test");
    assert.equal(typeof healthJson.warmServers, "number");

    // Unauthenticated /api/exec -> 401
    const noAuthRes = await fetch(`http://127.0.0.1:${daemon.port}/api/exec`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ capabilityId: "mock_echo__echo_json", arguments: { message: "hi" } }),
    });
    assert.equal(noAuthRes.status, 401);

    // Wrong token /api/exec -> 401
    const wrongAuthRes = await fetch(`http://127.0.0.1:${daemon.port}/api/exec`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer " + "0".repeat(64),
      },
      body: JSON.stringify({ capabilityId: "mock_echo__echo_json", arguments: { message: "hi" } }),
    });
    assert.equal(wrongAuthRes.status, 401);
  } finally {
    await daemon.close();
    await runtime.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("2. Warm STDIO PID reuse across sequential POST /api/exec requests", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "codemode-daemon-pid-"));
  const statePath = path.join(tmpDir, "daemon.json");
  const { runtime, dbPath } = await createMockDaemonRuntime(tmpDir);
  const daemon = await startLocalDaemon({
    port: 0,
    statePath,
    runtime,
    dbPath,
    idleTtlMs: 0,
  });

  try {
    const headers = {
      "content-type": "application/json",
      authorization: `Bearer ${daemon.token}`,
    };

    const res1 = await fetch(`http://127.0.0.1:${daemon.port}/api/exec`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        capabilityId: "mock_echo__echo_json",
        arguments: { message: "call-1", count: 1 },
      }),
    });
    assert.equal(res1.status, 200);
    const body1 = (await res1.json()) as { status: string; data: { echoed: string; pid: number } };
    assert.equal(body1.status, "COMPLETED");
    assert.equal(body1.data.echoed, "call-1");
    assert.equal(typeof body1.data.pid, "number");

    const res2 = await fetch(`http://127.0.0.1:${daemon.port}/api/exec`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        capabilityId: "mock_echo__echo_json",
        arguments: { message: "call-2", count: 2 },
      }),
    });
    assert.equal(res2.status, 200);
    const body2 = (await res2.json()) as { status: string; data: { echoed: string; pid: number } };
    assert.equal(body2.status, "COMPLETED");
    assert.equal(body2.data.echoed, "call-2");
    assert.equal(body2.data.pid, body1.data.pid, "Warm STDIO child PID must be reused across requests");

    // Verify /health reports >= 1 warm server
    const healthRes = await fetch(`http://127.0.0.1:${daemon.port}/health`);
    const healthJson = (await healthRes.json()) as { warmServers: number };
    assert.ok(healthJson.warmServers >= 1);
  } finally {
    await daemon.close();
    await runtime.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("3. Skip redundant Codex TOML re-import when mtime is unchanged, still callable, and re-import on touch", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "codemode-codex-mtime-"));
  const dbPath = path.join(tmpDir, "registry.sqlite");
  const codexDir = path.join(tmpDir, "codex");
  const tmpToml = path.join(codexDir, "config.toml");
  const parityManifestPath = path.join(RUNTIME_FIXTURE, "parity.json");
  const serversConfigPath = path.join(RUNTIME_FIXTURE, "servers.json");
  fs.mkdirSync(codexDir, { recursive: true });

  const escapedNode = process.execPath.replace(/\\/g, "\\\\");
  const escapedScript = MOCK_STDIO_SCRIPT.replace(/\\/g, "\\\\");
  fs.writeFileSync(
    tmpToml,
    [
      "[mcp_servers.mock-codex-echo]",
      `command = "${escapedNode}"`,
      `args = ["${escapedScript}"]`,
      "",
    ].join("\n"),
    "utf-8",
  );

  const serverId = toSourceScopedServerId("codex", "user", "mock-codex-echo");

  try {
    // 1st call: fresh DB -> runs importCodexEcosystem
    const rt1 = await createGatewayRuntime({
      dbPath,
      serversConfigPath,
      profileOverride: "test",
      autoImportGemini: false,
      autoImportCodex: true,
      geminiDir: path.join(tmpDir, "missing-gemini"),
      codexDir,
      codexConfigPath: tmpToml,
      codexParityManifestPath: parityManifestPath,
    });
    try {
      assert.ok(rt1.codexImportSummary, "1st call should run importCodexEcosystem");
      assert.equal(rt1.codexImportSkipped, false);
      assert.equal(rt1.codexImportSummary.importedCount, 1);
      assert.ok(rt1.connectionManager.getConfig(serverId), "Server should be registered in connectionManager");
    } finally {
      await rt1.close();
    }

    // 2nd call: unchanged mtime -> skips importCodexEcosystem, still registered & callable!
    const rt2 = await createGatewayRuntime({
      dbPath,
      serversConfigPath,
      profileOverride: "test",
      autoImportGemini: false,
      autoImportCodex: true,
      geminiDir: path.join(tmpDir, "missing-gemini"),
      codexDir,
      codexConfigPath: tmpToml,
      codexParityManifestPath: parityManifestPath,
    });
    try {
      assert.equal(rt2.codexImportSummary, undefined, "2nd call should skip importCodexEcosystem");
      assert.equal(rt2.codexImportSkipped, true);
      assert.ok(rt2.connectionManager.getConfig(serverId), "Server must still be registered in connectionManager on skipped import");

      // Verify server is actually callable via connectionManager
      const callRes = await rt2.connectionManager.callTool(serverId, "echo_json", {
        message: "warm-skip-call",
      });
      const textBlock = callRes.content.find((c) => c.type === "text") as { text?: string } | undefined;
      assert.ok(textBlock?.text);
      const parsed = JSON.parse(textBlock.text) as { echoed: string };
      assert.equal(parsed.echoed, "warm-skip-call");
    } finally {
      await rt2.close();
    }

    // Touch tmpToml (advance mtime by +5s) -> triggers re-import
    const nowSec = Date.now() / 1000 + 5;
    fs.utimesSync(tmpToml, nowSec, nowSec);

    const rt3 = await createGatewayRuntime({
      dbPath,
      serversConfigPath,
      profileOverride: "test",
      autoImportGemini: false,
      autoImportCodex: true,
      geminiDir: path.join(tmpDir, "missing-gemini"),
      codexDir,
      codexConfigPath: tmpToml,
      codexParityManifestPath: parityManifestPath,
    });
    try {
      assert.ok(rt3.codexImportSummary, "3rd call after touching config.toml must re-import");
      assert.equal(rt3.codexImportSkipped, false);
      assert.equal(rt3.codexImportSummary.importedCount, 1);
    } finally {
      await rt3.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("4. Graceful shutdown via POST /api/shutdown closes server and cleans up statePath", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "codemode-daemon-shutdown-"));
  const statePath = path.join(tmpDir, "daemon.json");
  const { runtime, dbPath } = await createMockDaemonRuntime(tmpDir);
  const daemon = await startLocalDaemon({
    port: 0,
    statePath,
    runtime,
    dbPath,
    idleTtlMs: 0,
    closeRuntimeOnShutdown: true,
  });

  try {
    assert.ok(fs.existsSync(statePath));
    const shutdownRes = await fetch(`http://127.0.0.1:${daemon.port}/api/shutdown`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${daemon.token}`,
      },
      body: JSON.stringify({}),
    });
    assert.equal(shutdownRes.status, 200);
    const body = (await shutdownRes.json()) as { ok: boolean; shuttingDown: boolean };
    assert.equal(body.ok, true);
    assert.equal(body.shuttingDown, true);

    await daemon.closed;
    assert.equal(fs.existsSync(statePath), false, "statePath must be removed after shutdown");
    assert.equal(await isDaemonAlive({ pid: process.pid, port: daemon.port, token: daemon.token, profile: "test", dbPath, startedAt: "" }, 300), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("5. CODEMODE_DAEMON_PORT env var takes precedence when opts.port is undefined", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "codemode-daemon-envport-"));
  const statePath = path.join(tmpDir, "daemon.json");
  const { runtime, dbPath } = await createMockDaemonRuntime(tmpDir);
  const prevEnvPort = process.env.CODEMODE_DAEMON_PORT;
  process.env.CODEMODE_DAEMON_PORT = "0";

  let daemon: Awaited<ReturnType<typeof startLocalDaemon>> | undefined;
  try {
    daemon = await startLocalDaemon({
      port: undefined,
      statePath,
      runtime,
      dbPath,
      idleTtlMs: 0,
    });
    assert.ok(daemon.port > 0, "Should bind ephemeral port from CODEMODE_DAEMON_PORT=0");
    assert.notEqual(daemon.port, 4319, "Should not fall back to default 4319 when CODEMODE_DAEMON_PORT=0");
  } finally {
    if (prevEnvPort === undefined) {
      delete process.env.CODEMODE_DAEMON_PORT;
    } else {
      process.env.CODEMODE_DAEMON_PORT = prevEnvPort;
    }
    if (daemon) await daemon.close();
    await runtime.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("6. daemon start CLI rejects invalid --port and --idle-ttl-ms with exit code 1", () => {
  const entryTs = path.join(REPO_ROOT, "src", "mcp-gateway", "entry.ts");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "codemode-daemon-cli-flags-"));
  const statePath = path.join(tmpDir, "daemon.json");

  const runCli = (extraArgs: string[]) =>
    spawnSync(process.execPath, ["--import", "tsx", entryTs, "daemon", "start", "--state-path", statePath, ...extraArgs], {
      cwd: REPO_ROOT,
      encoding: "utf-8",
      windowsHide: true,
    });

  try {
    for (const badPort of ["abc", "-1", "70000", "3.14", ""]) {
      const res = runCli(["--port", badPort]);
      assert.equal(res.status, 1, `Expected exit 1 for --port '${badPort}'`);
      assert.match(res.stderr, /Invalid --port/i, `Expected clear error for --port '${badPort}'`);
    }

    for (const badTtl of ["abc", "-5", "Infinity", ""]) {
      const res = runCli(["--port", "0", "--idle-ttl-ms", badTtl]);
      assert.equal(res.status, 1, `Expected exit 1 for --idle-ttl-ms '${badTtl}'`);
      assert.match(res.stderr, /Invalid --idle-ttl-ms/i, `Expected clear error for --idle-ttl-ms '${badTtl}'`);
    }

    assert.equal(fs.existsSync(statePath), false, "Invalid flags must not create statePath");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("7. /mcp error handling keeps daemon alive and responds cleanly", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "codemode-daemon-mcp-err-"));
  const statePath = path.join(tmpDir, "daemon.json");
  const { runtime, dbPath } = await createMockDaemonRuntime(tmpDir);
  const daemon = await startLocalDaemon({
    port: 0,
    statePath,
    runtime,
    dbPath,
    idleTtlMs: 0,
  });

  try {
    const mcpRes = await fetch(`http://127.0.0.1:${daemon.port}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${daemon.token}`,
      },
      body: "{not-valid-json",
    });
    assert.ok(mcpRes.status >= 400 && mcpRes.status < 600, `Expected 4xx/5xx from malformed /mcp request, got ${mcpRes.status}`);

    const healthRes = await fetch(`http://127.0.0.1:${daemon.port}/health`);
    assert.equal(healthRes.status, 200, "Daemon must stay healthy after /mcp error");
  } finally {
    await daemon.close();
    await runtime.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
