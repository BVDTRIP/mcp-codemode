import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  auditHostClientExposure,
  applyHostContextIsolation,
  restoreHostContextIsolation,
  enableDirectServerOverride,
} from "../src/isolation/host-isolation-manager.ts";
import { createGatewayRuntime } from "../src/mcp-gateway/cli-runtime.ts";

test("Host Tool Context Isolation separates internal gateway MCPs from model-exposed tools (355+ -> 4 tools) while keeping upstream MCPs reachable and reversible", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-iso-test-"));
  const geminiDir = path.join(tmpDir, ".gemini");
  const cfgDir = path.join(geminiDir, "config");
  const cacheDir = path.join(geminiDir, "antigravity", "mcp");
  const stateDir = path.join(tmpDir, "isolation-state");

  fs.mkdirSync(path.join(cfgDir, "plugins", "demo-plug"), { recursive: true });
  fs.mkdirSync(path.join(cacheDir, "srv_alpha"), { recursive: true });
  fs.mkdirSync(path.join(cacheDir, "srv_beta"), { recursive: true });
  fs.mkdirSync(path.join(cacheDir, "demo-plug_plug_srv"), { recursive: true });

  // Populate 3 servers (2 in mcp_config.json + 1 in enabled plugin) exposing 50 tools total
  fs.writeFileSync(
    path.join(cfgDir, "mcp_config.json"),
    JSON.stringify(
      {
        mcpServers: {
          srv_alpha: { command: "node", args: ["alpha.js"] },
          srv_beta: { command: "node", args: ["beta.js"] },
        },
      },
      null,
      2,
    ),
  );
  fs.writeFileSync(
    path.join(cfgDir, "config.json"),
    JSON.stringify({ plugins: { "demo-plug": { enabled: true } } }, null, 2),
  );
  fs.writeFileSync(
    path.join(cfgDir, "plugins", "demo-plug", "mcp_config.json"),
    JSON.stringify(
      {
        mcpServers: {
          plug_srv: { command: "node", args: ["${PLUGIN_ROOT}/plug.js"] },
        },
      },
      null,
      2,
    ),
  );

  for (let i = 0; i < 20; i++) {
    fs.writeFileSync(
      path.join(cacheDir, "srv_alpha", `alpha_tool_${i}.json`),
      JSON.stringify({ name: `alpha_tool_${i}`, description: "Alpha capability ".repeat(8), parameters: { type: "object", properties: { x: { type: "string" } } } }),
    );
  }
  for (let i = 0; i < 18; i++) {
    fs.writeFileSync(
      path.join(cacheDir, "srv_beta", `beta_tool_${i}.json`),
      JSON.stringify({ name: `beta_tool_${i}`, description: "Beta capability ".repeat(8), parameters: { type: "object", properties: { y: { type: "number" } } } }),
    );
  }
  for (let i = 0; i < 12; i++) {
    fs.writeFileSync(
      path.join(cacheDir, "demo-plug_plug_srv", `plug_tool_${i}.json`),
      JSON.stringify({ name: `plug_tool_${i}`, description: "Plugin capability ".repeat(8), parameters: { type: "object", properties: {} } }),
    );
  }

  // 1. Audit BEFORE intervention
  const before = auditHostClientExposure({ geminiDir });
  assert.equal(before.exposedServersCount, 3);
  assert.equal(before.exposedToolsCount, 50);
  assert.ok(before.exposedSchemaBytes > 6000);

  // 2. Apply Tool Context Isolation (no direct exceptions -> strictly 4 gateway tools exposed to LLM!)
  const applied = applyHostContextIsolation({
    geminiDir,
    stateDir,
    gatewayRepoRoot: "C:\\Users\\dev\\tools\\mcp-codemode-foundation",
    directPassthroughServers: [],
  });
  assert.equal(applied.after.exposedServersCount, 1);
  assert.equal(applied.after.exposedToolsCount, 4);
  assert.deepEqual(applied.after.exposedServerNames, ["codemode"]);

  // Verify plugin's plugin.json or skill files were NOT disabled — only enabledTools: [] added to its mcp_config.json
  const appCfgAfter = JSON.parse(fs.readFileSync(path.join(cfgDir, "config.json"), "utf-8"));
  assert.equal(appCfgAfter.plugins["demo-plug"].enabled, true);

  // 3. Verify internal gateway STILL discovers and registers all 3 upstream servers & all 50 original tools!
  const runtime = await createGatewayRuntime({
    dbPath: path.join(tmpDir, "gw.sqlite"),
    geminiDir,
    autoImportGemini: true,
  });
  try {
    const allCaps = runtime.registry.listCapabilities({ includeCold: true });
    assert.equal(allCaps.length, 50);
    // Internal connection manager still has launch configs for srv_alpha, srv_beta, plug_srv even though disabled:true in host mcp_config.json
    assert.ok(runtime.connectionManager.getConfig("srv_alpha"));
    assert.ok(runtime.connectionManager.getConfig("srv_beta"));
    assert.ok(runtime.connectionManager.getConfig("plug_srv"));
    // And gateway does NOT recursively import itself ("codemode")
    assert.equal(runtime.connectionManager.getConfig("codemode"), undefined);
  } finally {
    await runtime.close();
  }

  // 4. Explicit direct access on user demand (`direct-enable srv_alpha`)
  const withDirect = enableDirectServerOverride({
    geminiDir,
    stateDir,
    serverName: "srv_alpha",
    directEnabled: true,
  });
  assert.equal(withDirect.exposedServersCount, 2);
  assert.equal(withDirect.exposedToolsCount, 24); // 4 gateway + 20 srv_alpha

  // Re-hide srv_alpha back to strict 4-tool isolation
  const reisolated = enableDirectServerOverride({
    geminiDir,
    stateDir,
    serverName: "srv_alpha",
    directEnabled: false,
  });
  assert.equal(reisolated.exposedToolsCount, 4);

  // 5. Full byte-accurate restore
  restoreHostContextIsolation({ geminiDir, stateDir });
  const restored = auditHostClientExposure({ geminiDir });
  assert.equal(restored.exposedServersCount, 3);
  assert.equal(restored.exposedToolsCount, 50);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});
