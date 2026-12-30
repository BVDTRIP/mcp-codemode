import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { McpRegistry } from "../src/registry/sqlite-registry.ts";
import { CapabilityDiscoveryEngine } from "../src/discovery/discovery-engine.ts";

test("CapabilityDiscoveryEngine ranks BM25 hits, surfaces colliding/similar tools, omits bulky schemas in search, and renders TS + raw schema in getDetails", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-disc-test-"));
  const reg = new McpRegistry(path.join(tmpDir, "reg.sqlite"));

  try {
    reg.upsertServer({
      serverId: "impeccable-video",
      transport: "stdio",
      command: "node",
      originSource: "test",
      state: "CONNECTED",
      toolCount: 2,
    });
    reg.upsertServer({
      serverId: "cloudflare",
      transport: "streamable-http",
      url: "https://mcp.cloudflare.com/mcp",
      originSource: "test",
      state: "COLD_ONLY",
      toolCount: 1,
    });
    reg.upsertServer({
      serverId: "soundcraft",
      transport: "stdio",
      command: "soundcraft.exe",
      originSource: "test",
      state: "COLD_ONLY",
      toolCount: 1,
    });

    reg.upsertCapabilities(
      "impeccable-video",
      [
        {
          name: "video_route_pipeline",
          description: "Route a 10-phase video production task to specialist skills and presets",
          inputSchema: {
            type: "object",
            properties: {
              phase: { type: "integer", description: "Phase 1..10" },
              mode: { type: "string", enum: ["hook-convert", "narrate-immerse"] },
            },
            required: ["phase"],
          },
        },
      ],
      "LIVE_MCP",
      { enrichment: { category: "video-production", tags: ["timeline", "router"], enabledInPilot: true } },
    );

    // Colliding tool name "execute" across cloudflare & soundcraft
    reg.upsertCapabilities(
      "cloudflare",
      [
        {
          name: "execute",
          description: "Execute Cloudflare API operation",
          inputSchema: {
            type: "object",
            properties: { code: { type: "string" } },
            required: ["code"],
          },
        },
      ],
      "CACHE_SNAPSHOT",
      { enrichment: { category: "cloud-and-data", enabledInPilot: false } },
    );
    reg.upsertCapabilities(
      "soundcraft",
      [
        {
          name: "execute",
          description: "Execute SoundCraft audio command",
          inputSchema: {
            type: "object",
            properties: { command: { type: "string" } },
            required: ["command"],
          },
        },
      ],
      "CACHE_SNAPSHOT",
      { enrichment: { category: "music-and-audio", enabledInPilot: false } },
    );

    const engine = new CapabilityDiscoveryEngine(reg, () => new Set(["impeccable-video"]));

    // 1. Search by task capability
    const res1 = await engine.search({ query: "route video production phase", includeCold: true });
    assert.ok(res1.results.length >= 1);
    assert.equal(res1.results[0].canonicalId, "impeccable-video__video_route_pipeline");
    assert.equal("inputSchema" in (res1.results[0] as any), false);
    assert.equal(res1.results[0].enabledInActiveProfile, true);

    // 2. Collision detection on "execute"
    const resCollide = await engine.search({ query: "execute", includeCold: true });
    const cfExec = resCollide.results.find((r) => r.canonicalId === "cloudflare__execute");
    assert.ok(cfExec);
    assert.deepEqual(cfExec.similarTools, ["soundcraft__execute"]);

    // 3. Zero hallucination on unknown capability
    const resEmpty = await engine.search({ query: "quantum_teleportation_hyperdrive_xyz", includeCold: true });
    assert.equal(resEmpty.results.length, 0);

    // 4. Selective detail retrieval with TypeScript signature & verbatim schema
    const details = await engine.getDetails({
      capabilityIds: ["impeccable-video__video_route_pipeline"],
      includeRawSchema: true,
      includeTypescript: true,
    });
    assert.equal(details.length, 1);
    assert.ok(details[0].inputSchema);
    assert.match(details[0].typescriptSignature ?? "", /mcp\.impeccable_video\.video_route_pipeline\(/);
    assert.match(details[0].typescriptSignature ?? "", /phase: number/);
    assert.match(details[0].typescriptSignature ?? "", /mode\?: "hook-convert" \| "narrate-immerse"/);

    // 5. Cached BM25 index invalidates immediately on registry mutation
    reg.upsertCapabilities(
      "impeccable-video",
      [
        {
          name: "video_route_pipeline",
          description: "Route a 10-phase video production task to specialist skills and presets",
          inputSchema: { type: "object", properties: { phase: { type: "integer" } }, required: ["phase"] },
        },
        {
          name: "video_qc_loudness_lufs",
          description: "Measure integrated LUFS loudness and true peak on rendered video audio",
          inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
        },
      ],
      "LIVE_MCP",
      { enrichment: { category: "video-production", enabledInPilot: true } },
    );
    const resAfterMutation = await engine.search({ query: "loudness lufs true peak", includeCold: true });
    assert.equal(resAfterMutation.results[0]?.canonicalId, "impeccable-video__video_qc_loudness_lufs");
  } finally {
    reg.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("CapabilityDiscoveryEngine splits camelCase tokens, tier-ranks live above cold, and defaults getDetails to TypeScript-first", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-disc-p2-"));
  const reg = new McpRegistry(path.join(tmpDir, "reg.sqlite"));

  try {
    reg.upsertServer({
      serverId: "live-srv",
      transport: "stdio",
      command: "node",
      originSource: "test",
      state: "CONNECTED",
      toolCount: 1,
    });
    reg.upsertServer({
      serverId: "cold-srv",
      transport: "stdio",
      command: "node",
      originSource: "test",
      state: "COLD_ONLY",
      toolCount: 1,
    });

    // Live tool has weaker text match ("render" once), cold tool has exact tool name match
    reg.upsertCapabilities(
      "live-srv",
      [
        {
          name: "exportTimeline",
          description: "Export and render project timeline",
          inputSchema: {
            type: "object",
            properties: { outPath: { type: "string" } },
            required: ["outPath"],
          },
        },
      ],
      "LIVE_MCP",
      { enrichment: { category: "video", enabledInPilot: true } },
    );
    reg.upsertCapabilities(
      "cold-srv",
      [
        {
          name: "render",
          description: "render render render timeline",
          inputSchema: { type: "object", properties: {} },
        },
      ],
      "CACHE_SNAPSHOT",
      { enrichment: { category: "video", enabledInPilot: false } },
    );

    const engine = new CapabilityDiscoveryEngine(reg, () => new Set(["live-srv"]));

    // 1. CamelCase tokenization: "timeline" matches "exportTimeline"
    const camelRes = await engine.search({ query: "export timeline", includeCold: true });
    assert.equal(camelRes.results[0]?.canonicalId, "live-srv__exportTimeline");

    // 2. Tiered ranking: live-srv ranks above cold-srv even when cold-srv has exact tool name "render"
    const tierRes = await engine.search({ query: "render", includeCold: true });
    assert.equal(tierRes.results.length, 2);
    assert.equal(tierRes.results[0]?.canonicalId, "live-srv__exportTimeline");
    assert.equal(tierRes.results[0]?.enabledInActiveProfile, true);
    assert.equal(tierRes.results[1]?.canonicalId, "cold-srv__render");
    assert.equal(tierRes.results[1]?.enabledInActiveProfile, false);

    // 3. TS-first default: includeRawSchema omitted -> no inputSchema, typescriptSignature included
    const defaultDetails = await engine.getDetails({
      capabilityIds: ["live-srv__exportTimeline"],
    });
    assert.equal(defaultDetails.length, 1);
    assert.ok(defaultDetails[0].typescriptSignature);
    assert.equal(defaultDetails[0].inputSchema, undefined);
  } finally {
    reg.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("CapabilityDiscoveryEngine populates ecosystemRouter for structured ecosystems and omits it for generic tools", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-disc-p4-"));
  const reg = new McpRegistry(path.join(tmpDir, "reg.sqlite"));

  try {
    reg.upsertServer({
      serverId: "impeccable-video",
      transport: "stdio",
      command: "node",
      originSource: "test",
      state: "CONNECTED",
      toolCount: 1,
    });
    reg.upsertServer({
      serverId: "generic-srv",
      transport: "stdio",
      command: "node",
      originSource: "test",
      state: "CONNECTED",
      toolCount: 1,
    });

    reg.upsertCapabilities(
      "impeccable-video",
      [{ name: "video_probe", description: "Probe video metadata", inputSchema: { type: "object", properties: {} } }],
      "LIVE_MCP",
      { enrichment: { category: "video-production", enabledInPilot: true } },
    );
    reg.upsertCapabilities(
      "generic-srv",
      [{ name: "ping", description: "Ping health endpoint", inputSchema: { type: "object", properties: {} } }],
      "LIVE_MCP",
      { enrichment: { category: "utility", enabledInPilot: true } },
    );

    const engine = new CapabilityDiscoveryEngine(reg, () => new Set(["impeccable-video", "generic-srv"]));
    const ecoRes = await engine.search({ query: "video_probe", includeCold: true });
    assert.equal(ecoRes.results[0]?.ecosystemRouter, "impeccable-video__video_route_pipeline");

    const genRes = await engine.search({ query: "ping", includeCold: true });
    assert.equal("ecosystemRouter" in (genRes.results[0] as object), false);
  } finally {
    reg.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
