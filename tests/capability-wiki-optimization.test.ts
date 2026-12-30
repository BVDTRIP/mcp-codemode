import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { discoverGeminiServerConfigs } from "../src/registry/gemini-importer.ts";
import { createGatewayRuntime, REPO_ROOT } from "../src/mcp-gateway/cli-runtime.ts";

test("capability-wiki has explicit enrichment in servers.json and discovers even when disabled in mcp_config.json", () => {
  const serversCfg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "config", "servers.json"), "utf-8"));
  const enrich = serversCfg.serverEnrichments?.["capability-wiki"];
  assert.ok(enrich, "Expected serverEnrichments['capability-wiki'] in config/servers.json");
  assert.equal(enrich.category, "knowledge-and-docs");
  assert.equal(enrich.defaultPolicyAction, "allow");
  assert.ok(Array.isArray(enrich.tags) && enrich.tags.includes("cold-skills"));

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "capwiki-disabled-"));
  try {
    fs.mkdirSync(path.join(tmp, "config"), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, "config", "mcp_config.json"),
      JSON.stringify({
        mcpServers: {
          "capability-wiki": {
            command: "C:\\Python314\\python.exe",
            args: ["-B", "D:\\Agent Capability Wiki\\engine\\mcp_server.py"],
            cwd: "D:\\Agent Capability Wiki",
            disabled: true,
          },
        },
      }),
    );
    const discovered = discoverGeminiServerConfigs({ geminiDir: tmp, serverEnrichments: serversCfg.serverEnrichments });
    assert.ok(discovered.has("capability-wiki"), "Disabled capability-wiki must still be discovered by codemode");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("capability-wiki reuses live STDIO connection across repeated calls and allows read-only tools", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "capwiki-runtime-"));
  const runtime = await createGatewayRuntime({
    profileOverride: "codex-full",
    autoImportCodex: true,
    dbPath: path.join(tmpDir, "registry-codex.sqlite"),
    auditLogPath: path.join(tmpDir, "audit.jsonl"),
  });
  try {
    const r1 = await runtime.router.executeSingle({
      capabilityId: "capability-wiki__search_skills",
      arguments: { query: "ponytail", limit: 2, client: "codex" },
    });
    assert.equal(r1.status, "COMPLETED");
    const r2 = await runtime.router.executeSingle({
      capabilityId: "capability-wiki__read_skill",
      arguments: { identifier: "ponytail", client: "codex" },
    });
    assert.equal(r2.status, "COMPLETED");
    assert.ok(r2.durationMs < 1500, `Expected warm reused call < 1500ms, got ${r2.durationMs}ms`);
  } finally {
    await runtime.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
