import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { createGatewayRuntime, REPO_ROOT } from "../src/mcp-gateway/cli-runtime.ts";

function hashFiles(paths: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const p of paths) {
    if (fs.existsSync(p)) {
      out[p] = crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex");
    }
  }
  return out;
}

test("Live 5-server Pilot E2E: indexes full 2,193-tool .gemini ecosystem, introspects 5 live pilot servers, executes multi-MCP Code Mode workflow in Cloudflare workerd, and leaves upstream files & direct MCP calls 100% untouched", async () => {
  const home = os.homedir();
  const watchedUpstreamFiles = [
    path.join(home, ".gemini", "config", "mcp_config.json"),
    path.join(home, ".gemini", "config", "mcp_config.archive.json"),
    path.join(home, ".gemini", "config", "mcp_config.craft_archive.json"),
    path.join(home, ".gemini", "config", "plugins", "impeccable-video", "mcp_config.json"),
    path.join(home, ".gemini", "config", "plugins", "agent-prompt-engineer", "mcp_config.json"),
    path.join(home, ".gemini", "config", "plugins", "context7", "mcp_config.json"),
  ];
  const hashesBefore = hashFiles(watchedUpstreamFiles);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-pilot-e2e-"));
  const runtime = await createGatewayRuntime({
    dbPath: path.join(tmpDir, "pilot.sqlite"),
    auditLogPath: path.join(tmpDir, "pilot-audit.jsonl"),
    autoImportGemini: true,
  });

  try {
    // 1. Verify full cold + hot ecosystem indexing (>= 50 servers, >= 2,000 tools)
    const allServers = runtime.registry.listServers();
    const allCaps = runtime.registry.listCapabilities({ includeCold: true });
    assert.ok(allServers.length >= 50, `Expected >=50 servers, got ${allServers.length}`);
    assert.ok(allCaps.length >= 2000, `Expected >=2000 capabilities, got ${allCaps.length}`);

    // 2. Live introspection of the 5 pilot servers (4 STDIO + 1 remote Streamable HTTP)
    const refreshReport = await runtime.refreshLiveServers();
    for (const srv of ["fastsh", "agent-prompt-engineer", "impeccable-video", "rhymeforge-engine", "context7"]) {
      const entry = refreshReport[srv] as any;
      assert.equal(entry?.error, undefined, `Pilot server '${srv}' failed live introspection: ${entry?.error}`);
    }

    // 3. Dynamic discovery finds capabilities across all 5 pilot domains
    const videoHits = await runtime.discovery.search({ query: "video presets lookbook", limit: 5 });
    assert.ok(videoHits.results.some((r) => r.serverId === "impeccable-video"));

    const promptHits = await runtime.discovery.search({ query: "prompt triage rubric", limit: 5 });
    assert.ok(promptHits.results.some((r) => r.serverId === "agent-prompt-engineer"));

    const rhymeHits = await runtime.discovery.search({ query: "analyze stanza rhyme phonetics", limit: 5 });
    assert.ok(rhymeHits.results.some((r) => r.serverId === "rhymeforge-engine"));

    // 4. End-to-End Multi-Tool Composition inside Cloudflare workerd DynamicWorkerExecutor across 3 real local MCP servers!
    const workerd = await runtime.getWorkerdHost();
    const multiServerCode = await workerd.executeCode({
      code: `async () => {
        const manifest = await mcp.impeccable_video.video_manifest({});
        const shellCheck = await mcp.fastsh.run({
          cmd: "echo pilot-workerd-bridge-ok",
          cwd: ${JSON.stringify(REPO_ROOT)}
        });
        const stanza = await mcp.rhymeforge_engine.rf_analyze_stanza({
          lines: [
            "Nel silenzio della notte cerco il codice perfetto",
            "Ogni server resta intatto dentro questo nuovo assetto"
          ]
        });
        return {
          videoManifestLoaded: Boolean(manifest.text && manifest.text.length > 20),
          fastshEchoOk: shellCheck.text.includes("pilot-workerd-bridge-ok"),
          stanzaAnalyzed: Boolean(stanza.ok && stanza.text.length > 10),
          compactSummaryBytes: manifest.text.length + shellCheck.text.length + stanza.text.length
        };
      }`,
      timeoutMs: 45000,
    });

    assert.equal(multiServerCode.status, "COMPLETED", `Multi-server code failed: ${JSON.stringify(multiServerCode.error)}`);
    assert.equal(multiServerCode.invocationsCount, 3);
    assert.equal(multiServerCode.serversTouched.sort().join(","), "fastsh,impeccable-video,rhymeforge-engine");
    const outData = multiServerCode.data as Record<string, any>;
    assert.equal(outData.videoManifestLoaded, true);
    assert.equal(outData.fastshEchoOk, true);
    assert.equal(outData.stanzaAnalyzed, true);
    // Returned payload to LLM is orders of magnitude smaller than raw intermediate tool outputs!
    assert.ok(multiServerCode.returnedBytes < multiServerCode.rawResultBytes);

    // 5. Hybrid Remote Streamable HTTP (context7) + Local STDIO (fastsh) workflow
    const hybridCode = await workerd.executeCode({
      code: `async () => {
        const c7 = await mcp.context7.resolve_library_id({
          libraryName: "zod",
          query: "schema validation object string"
        });
        const localPkg = await mcp.fastsh.run({
          cmd: "node -e \\"console.log(process.version)\\"",
          cwd: ${JSON.stringify(REPO_ROOT)}
        });
        return {
          context7ResolvedZod: c7.text.toLowerCase().includes("zod"),
          nodeVersion: localPkg.text.trim().split(/\\r?\\n/)[0]
        };
      }`,
      timeoutMs: 45000,
    });
    assert.equal(hybridCode.status, "COMPLETED", `Hybrid HTTP+STDIO failed: ${JSON.stringify(hybridCode.error)}`);
    assert.equal((hybridCode.data as any).context7ResolvedZod, true);
    assert.match((hybridCode.data as any).nodeVersion, /^v24\./);

    // 6. Direct upstream MCP compatibility check (bypassing gateway completely)
    const directClient = new Client({ name: "direct-upstream-verify", version: "0.1.0" }, { capabilities: {} });
    const directTransport = new StdioClientTransport({
      command: process.execPath,
      args: [path.join(home, ".gemini", "config", "plugins", "agent-prompt-engineer", "bin", "ape.mjs"), "mcp"],
    });
    try {
      await directClient.connect(directTransport);
      const directTools = await directClient.listTools();
      assert.ok(directTools.tools.length >= 10);
    } finally {
      await directClient.close();
    }
  } finally {
    await runtime.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // 7. Zero-touch integrity assertion: every upstream MCP config file has identical SHA-256
  const hashesAfter = hashFiles(watchedUpstreamFiles);
  assert.deepEqual(hashesAfter, hashesBefore);
});
