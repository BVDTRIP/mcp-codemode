import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createGatewayRuntime, REPO_ROOT } from "../src/mcp-gateway/cli-runtime.ts";

test("Extended profile enables configured servers, connects wordcraft headlessly (17 tools), and introspects capability-wiki (10 tools)", async () => {
  const serversCfg = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, "config", "servers.json"), "utf-8"),
  ) as { activeProfile: string; profiles: Record<string, { enabledServers: string[] }> };
  const expectedExtendedServers = new Set(serversCfg.profiles.extended.enabledServers);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cm-wc-test-"));
  const runtime = await createGatewayRuntime({
    dbPath: path.join(tmpDir, "reg.sqlite"),
    auditLogPath: path.join(tmpDir, "audit.jsonl"),
    autoImportGemini: true,
  });
  try {
    const enabled = runtime.getEnabledServers();
    assert.equal(
      enabled.size,
      expectedExtendedServers.size,
      `Expected ${expectedExtendedServers.size} enabled servers from config/servers.json, got ${enabled.size}`,
    );
    assert.ok(enabled.size >= 41, `Expected >=41 enabled servers, got ${enabled.size}`);
    for (const id of [
      "wordcraft",
      "colab-mcp",
      "colab-remote",
      "computer_use",
      "chrome-devtools-mcp",
      "langfuse-local-readonly",
      "maglocal",
      "redis",
      "n8n",
    ]) {
      assert.equal(enabled.has(id), true, `Expected '${id}' in extended profile`);
    }
    const wc = await runtime.connectionManager.introspect("wordcraft");
    assert.ok(wc.tools.length >= 17, `Expected >=17 wordcraft tools, got ${wc.tools.length}`);
    const cw = await runtime.connectionManager.introspect("capability-wiki");
    assert.equal(cw.tools.length, 10);
    assert.ok(cw.tools.some((t) => t.name === "plan_skill_discovery"));
    assert.ok(cw.tools.some((t) => t.name === "search_plugins"));
  } finally {
    await runtime.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
