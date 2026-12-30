import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createCapWikiProvider, CAPWIKI_SERVER_ID } from "../src/native/capwiki/index.ts";
import { createGatewayRuntime } from "../src/mcp-gateway/cli-runtime.ts";

const REPO_ROOT = path.resolve(
  path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")),
  "..",
);

test("Native CapWiki provider indexes bundled skills, searches multi-domain, and loads SKILL.md", async () => {
  const provider = createCapWikiProvider({ repoRoot: REPO_ROOT });
  assert.equal(provider.serverId, CAPWIKI_SERVER_ID);
  assert.ok(provider.store.listAll().length >= 3, "bundled starter skills must be indexed");

  const searchTool = provider.tools.find((t) => t.name === "search_skills")!;
  const searchRes = await searchTool.handler(
    {
      scope: "plan",
      queries: [
        { context: "Cloudflare setup", query: "cloudflare wrangler", limit: 3 },
        { context: "Security audit", query: "security secrets", limit: 3 },
      ],
    },
    { timeoutMs: 5000 },
  );
  const searchData = searchRes.structuredContent as { ok: boolean; items: Array<{ canonicalId: string }> };
  assert.equal(searchData.ok, true);
  assert.ok(searchData.items.some((i) => i.canonicalId === "skill::cloudflare-workers-setup"));
  assert.ok(searchData.items.some((i) => i.canonicalId === "skill::mcp-security-hardening"));

  const loadTool = provider.tools.find((t) => t.name === "load_skill")!;
  const loadedRes = await loadTool.handler(
    { identifier: "skill::codemode-orchestration", resolve_dependencies: true },
    { timeoutMs: 5000 },
  );
  const loadedData = loadedRes.structuredContent as { ok: boolean; state: string; content: string };
  assert.equal(loadedData.ok, true);
  assert.equal(loadedData.state, "loaded");
  assert.ok(loadedData.content.includes("Code Mode Orchestration Skill"));

  const planTool = provider.tools.find((t) => t.name === "plan_skill_discovery")!;
  const planRes = await planTool.handler(
    { request: "deploy cloudflare worker safely", stack: "wrangler", auto_load_top: 1 },
    { timeoutMs: 5000 },
  );
  const planData = planRes.structuredContent as { ok: boolean; loaded: Array<{ name: string }> };
  assert.equal(planData.ok, true);
  assert.equal(planData.loaded.length, 1);
});

test("Native CapWiki <-> Code Mode workerd bridge communicates end-to-end", async () => {
  const prevCapWikiMode = process.env.CODEMODE_CAPWIKI_MODE;
  process.env.CODEMODE_CAPWIKI_MODE = "native";
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "codemode-capwiki-e2e-"));
  try {
    const runtime = await createGatewayRuntime({
      dbPath: path.join(tmpDir, "registry.sqlite"),
      auditLogPath: path.join(tmpDir, "audit.jsonl"),
      serversConfigPath: path.join(REPO_ROOT, "config", "servers.example.json"),
      policiesConfigPath: path.join(REPO_ROOT, "config", "policies.json"),
      profileOverride: "core",
      autoImportGemini: false,
      autoImportCodex: false,
    });
    try {
      const hits = await runtime.discovery.search({ query: "search_skills", limit: 5 });
      assert.ok(
        hits.results.some((r) => r.canonicalId === "capability-wiki__search_skills"),
        "capability-wiki__search_skills must be indexed in SQLite registry",
      );

      const host = await runtime.getWorkerdHost();
      const execRes = await host.executeCode({
        code: `async () => {
          const s = await mcp.capability_wiki.search_skills({ query: "workerd orchestration" });
          const id = s.data.items[0].canonicalId;
          const loaded = await mcp.capability_wiki.load_skill({ identifier: id });
          return { count: s.data.items.length, id, state: loaded.data.state, hasHeading: loaded.data.content.includes("# ") };
        }`,
        timeoutMs: 15_000,
      });
      assert.equal(execRes.status, "COMPLETED", execRes.error?.message);
      const data = execRes.data as { count: number; id: string; state: string; hasHeading: boolean };
      assert.ok(data.count >= 1);
      assert.equal(data.state, "loaded");
      assert.equal(data.hasHeading, true);
    } finally {
      await runtime.close();
    }
  } finally {
    if (prevCapWikiMode === undefined) delete process.env.CODEMODE_CAPWIKI_MODE;
    else process.env.CODEMODE_CAPWIKI_MODE = prevCapWikiMode;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
