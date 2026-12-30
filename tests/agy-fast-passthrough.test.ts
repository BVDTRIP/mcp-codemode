import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  applyHostContextIsolation,
  DEFAULT_DIRECT_PASSTHROUGH_PLUGINS,
} from "../src/isolation/host-isolation-manager.ts";
import { discoverGeminiServerConfigs } from "../src/registry/gemini-importer.ts";

function makeTempGeminiFixture(): { root: string; geminiDir: string; stateDir: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codemode-agy-fast-test-"));
  const geminiDir = path.join(root, ".gemini");
  const cfgDir = path.join(geminiDir, "config");
  const agyFastDir = path.join(cfgDir, "plugins", "agy-fast");
  const otherPluginDir = path.join(cfgDir, "plugins", "other-plugin");
  const stateDir = path.join(root, "state");

  fs.mkdirSync(agyFastDir, { recursive: true });
  fs.mkdirSync(otherPluginDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });

  fs.writeFileSync(
    path.join(cfgDir, "mcp_config.json"),
    JSON.stringify({
      mcpServers: {
        fastsh: { command: "fastsh", args: ["mcp"] },
      },
    }),
  );
  fs.writeFileSync(
    path.join(cfgDir, "config.json"),
    JSON.stringify({
      plugins: {
        "agy-fast": { enabled: true },
        "other-plugin": { enabled: true },
      },
    }),
  );
  fs.writeFileSync(
    path.join(agyFastDir, "mcp_config.json"),
    JSON.stringify({
      mcpServers: {
        fast: {
          command: "node",
          args: ["${PLUGIN_ROOT}/dist/mcp-server.mjs"],
          tools: {
            batch_search: { eager: true },
            apply_edits: { eager: true },
          },
        },
      },
    }),
  );
  fs.writeFileSync(
    path.join(otherPluginDir, "mcp_config.json"),
    JSON.stringify({
      mcpServers: {
        other: {
          command: "node",
          args: ["${PLUGIN_ROOT}/server.mjs"],
        },
      },
    }),
  );

  return { root, geminiDir, stateDir };
}

test("DEFAULT_DIRECT_PASSTHROUGH_PLUGINS includes agy-fast", () => {
  assert.ok(DEFAULT_DIRECT_PASSTHROUGH_PLUGINS.includes("agy-fast"));
});

test("applyHostContextIsolation preserves agy-fast direct passthrough while isolating other plugins", () => {
  const { root, geminiDir, stateDir } = makeTempGeminiFixture();
  try {
    applyHostContextIsolation({
      geminiDir,
      stateDir,
      gatewayRepoRoot: "C:\\Users\\dev\\tools\\mcp-codemode-foundation",
    });

    const agyFastMcp = JSON.parse(
      fs.readFileSync(
        path.join(geminiDir, "config", "plugins", "agy-fast", "mcp_config.json"),
        "utf-8",
      ),
    );
    const otherMcp = JSON.parse(
      fs.readFileSync(
        path.join(geminiDir, "config", "plugins", "other-plugin", "mcp_config.json"),
        "utf-8",
      ),
    );

    assert.equal(agyFastMcp.mcpServers.fast.enabledTools, undefined);
    assert.deepEqual(otherMcp.mcpServers.other.enabledTools, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("discoverGeminiServerConfigs excludes agy-fast by default so generic 'fast' is not duplicated", () => {
  const { root, geminiDir } = makeTempGeminiFixture();
  try {
    const discovered = discoverGeminiServerConfigs({ geminiDir });
    assert.equal(discovered.has("fast"), false);
    assert.equal(discovered.has("agy-fast-fast"), false);
    assert.equal(discovered.has("other"), true);
    assert.equal(discovered.has("fastsh"), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
