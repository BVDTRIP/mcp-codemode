import test from "node:test";
import assert from "node:assert/strict";
import { buildChildEnvironment, filterToolsByConfig, McpConnectionManager } from "../src/connection/connection-manager.ts";

test("Codex child environment inherits only explicitly requested host variables", () => {
  const config = {
    serverId: "codex-fixture",
    transport: "stdio" as const,
    command: "node",
    originSource: "codex:test",
    inheritEnv: ["CODEX_HOME", "CODEX_TOKEN"],
    env: { MODE: "test", PLUGIN_PATH: "${PLUGIN_ROOT}" },
    pluginRoot: "C:/plugins/fixture",
  };
  const childEnv = buildChildEnvironment(config, {
    CODEX_HOME: "C:/Users/Test/.codex",
    CODEX_TOKEN: "fixture-secret",
    UNRELATED_SECRET: "must-not-leak",
  });

  assert.deepEqual(childEnv, {
    CODEX_HOME: "C:/Users/Test/.codex",
    CODEX_TOKEN: "fixture-secret",
    MODE: "test",
    PLUGIN_PATH: "C:/plugins/fixture",
  });
  assert.equal("UNRELATED_SECRET" in childEnv, false);
});

test("legacy configurations retain inherited process environment when no allowlist is supplied", () => {
  const config = { serverId: "legacy", transport: "stdio" as const, command: "node", originSource: "gemini:test" };
  assert.deepEqual(buildChildEnvironment(config, { PATH: "C:/bin", LEGACY: "present" }), {
    PATH: "C:/bin",
    LEGACY: "present",
  });
});

test("Codex enabled_tools allowlist and disabled_tools denylist are enforced together", () => {
  const tools = [
    { name: "read", description: "", inputSchema: { type: "object" } },
    { name: "write", description: "", inputSchema: { type: "object" } },
    { name: "delete", description: "", inputSchema: { type: "object" } },
  ];
  assert.deepEqual(
    filterToolsByConfig(tools, { allowedTools: ["read", "write"], blockedTools: ["write"] }).map((tool) => tool.name),
    ["read"],
  );
  assert.deepEqual(filterToolsByConfig(tools, { allowedTools: [] }), []);
  assert.deepEqual(filterToolsByConfig(tools, { blockedTools: ["delete"] }).map((tool) => tool.name), ["read", "write"]);
});


test("callTool rejects a tool excluded by the configured allowlist before connecting", async () => {
  const manager = new McpConnectionManager();
  manager.registerServer({
    serverId: "codex-filtered",
    transport: "stdio",
    command: "node",
    originSource: "codex:test",
    allowedTools: [],
  });
  await assert.rejects(manager.callTool("codex-filtered", "hidden_tool", {}), /not in the allowed-tools list/);
});
