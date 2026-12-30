import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  normalizeWindowsCommand,
  checkTcpPrerequisite,
} from "../src/connection/windows-spawn.ts";
import { McpConnectionManager } from "../src/connection/connection-manager.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MOCK_SERVER = path.join(__dirname, "fixtures", "mock-stdio-mcp.mjs");

test("normalizeWindowsCommand strips \\\\?\\ prefix, interpolates ${PLUGIN_ROOT}, and wraps .cmd safely", () => {
  const ext = normalizeWindowsCommand(
    "\\\\?\\C:\\Program Files\\Craft Anything\\craft-anything-cli.exe",
    ["mcp", "${PLUGIN_ROOT}/server.mjs"],
    "C:\\Plugins\\demo",
  );
  assert.equal(ext.command, "C:\\Program Files\\Craft Anything\\craft-anything-cli.exe");
  assert.deepEqual(ext.args, ["mcp", "C:\\Plugins\\demo/server.mjs"]);

  if (process.platform === "win32") {
    const cmdShim = normalizeWindowsCommand("npx.cmd", ["-y", "pkg@1.0.0"]);
    assert.equal(cmdShim.command, "npx.cmd");
    assert.deepEqual(cmdShim.args, ["-y", "pkg@1.0.0"]);
  }
});

test("McpConnectionManager connects lazily, introspects tools/resources/prompts, enforces timeouts, and fast-fails offline TCP prerequisites", async () => {
  const mgr = new McpConnectionManager();
  try {
    mgr.registerServer({
      serverId: "mock-stdio",
      transport: "stdio",
      command: process.execPath,
      args: [MOCK_SERVER],
      originSource: "unit-test",
      timeoutMs: 5000,
    });

    mgr.registerServer({
      serverId: "offline-prereq",
      transport: "stdio",
      command: process.execPath,
      args: [MOCK_SERVER],
      prerequisitePorts: [59997],
      originSource: "unit-test",
    });

    // Lazy: not connected before first call
    assert.equal(mgr.isConnected("mock-stdio"), false);

    // Offline TCP prerequisite fails fast without spawning
    const tcpOk = await checkTcpPrerequisite("127.0.0.1", 59997, 200);
    assert.equal(tcpOk, false);
    const offlineHealth = await mgr.healthCheck("offline-prereq");
    assert.equal(offlineHealth.state, "PREREQUISITE_OFFLINE");
    assert.equal(mgr.isConnected("offline-prereq"), false);

    // Live STDIO introspection
    const info = await mgr.introspect("mock-stdio");
    assert.equal(mgr.isConnected("mock-stdio"), true);
    assert.equal(info.serverName, "mock-stdio-mcp");
    assert.equal(info.tools.length, 3);
    assert.equal(info.resources.length, 1);
    assert.equal(info.prompts.length, 1);

    // Live tool invocation
    const callRes = await mgr.callTool("mock-stdio", "echo_json", {
      message: "hello-bridge",
      count: 2,
    });
    assert.equal(Boolean(callRes.isError), false);
    const parsed = JSON.parse((callRes.content[0] as { text: string }).text);
    assert.equal(parsed.echoed, "hello-bridge");
    assert.equal(parsed.count, 2);

    // Timeout enforcement
    await assert.rejects(
      () => mgr.callTool("mock-stdio", "slow_op", { delayMs: 1200 }, 150),
      /timed out/i,
    );
  } finally {
    await mgr.closeAll();
    assert.equal(mgr.isConnected("mock-stdio"), false);
  }
});
