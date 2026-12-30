import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { toCanonicalId, splitCanonicalId, toSourceScopedServerId } from "../src/registry/identifiers.ts";
import { McpRegistry } from "../src/registry/sqlite-registry.ts";
import type { McpConnectionManager } from "../src/connection/connection-manager.ts";
import { CapabilityDiscoveryEngine } from "../src/discovery/discovery-engine.ts";

const sharedTool = {
  name: "list_items",
  description: "List items from a source system",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
};

test("source-scoped server IDs are deterministic and safe for canonical ID splitting", () => {
  const codexId = toSourceScopedServerId("codex", "user", "shared_server");
  const geminiId = toSourceScopedServerId("gemini", "user", "shared_server");
  const pluginId = toSourceScopedServerId("codex", "plugin:music-vault", "shared_server");

  assert.equal(codexId, toSourceScopedServerId("codex", "user", "shared_server"));
  assert.notEqual(codexId, geminiId);
  assert.notEqual(codexId, pluginId);
  assert.ok(!codexId.includes("__"));
  assert.deepEqual(splitCanonicalId(toCanonicalId(codexId, "list_items")), {
    serverId: codexId,
    toolName: "list_items",
  });
});

test("registry keeps same-name capabilities from different clients distinct and preserves provenance on refresh", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "codemode-provenance-"));
  const registry = new McpRegistry(path.join(tmpDir, "registry.sqlite"));
  const codexServerId = toSourceScopedServerId("codex", "user", "shared_server");
  const geminiServerId = "shared_server";
  const codexCapabilityId = toCanonicalId(codexServerId, sharedTool.name);
  const geminiCapabilityId = toCanonicalId(geminiServerId, sharedTool.name);
  const codexSourceFile = "C:/Users/dev/.codex/config.toml";
  const geminiSourceFile = "C:/Users/dev/.gemini/config/mcp_config.json";

  try {
    registry.upsertServer({
      serverId: codexServerId,
      displayName: "shared_server",
      transport: "stdio",
      originSource: "codex:user-config",
      state: "COLD_ONLY",
      toolCount: 0,
    });
    registry.upsertServer({
      serverId: geminiServerId,
      displayName: "shared_server",
      transport: "stdio",
      originSource: "gemini:mcp_config.json",
      state: "COLD_ONLY",
      toolCount: 0,
    });

    registry.upsertCapabilities(codexServerId, [sharedTool], "CACHE_SNAPSHOT", {
      serverName: "shared_server",
      sourceClient: "codex",
      sourceFile: codexSourceFile,
      sourceServerId: "shared_server",
      pluginId: "shared-plugin@local",
    });
    registry.upsertCapabilities(geminiServerId, [sharedTool], "CACHE_SNAPSHOT", {
      serverName: "shared_server",
      sourceClient: "gemini",
      sourceFile: geminiSourceFile,
      sourceServerId: "shared_server",
    });

    const codex = registry.getCapability(codexCapabilityId);
    const gemini = registry.getCapability(geminiCapabilityId);
    assert.ok(codex);
    assert.ok(gemini);
    assert.equal(codex.original.sourceClient, "codex");
    assert.equal(codex.original.sourceFile, codexSourceFile);
    assert.equal(codex.original.pluginId, "shared-plugin@local");
    assert.equal(codex.original.sourceServerId, "shared_server");
    assert.equal(gemini.original.sourceClient, "gemini");
    assert.equal(gemini.original.sourceFile, geminiSourceFile);
    assert.notEqual(codex.derived.canonicalId, gemini.derived.canonicalId);
    assert.deepEqual(registry.getSiblingCollisions("list_items", codexCapabilityId), [geminiCapabilityId]);

    registry.upsertCapabilities(codexServerId, [{ ...sharedTool, description: "Updated description" }], "LIVE_MCP", {
      serverName: "shared_server",
    });
    const refreshed = registry.getCapability(codexCapabilityId);
    assert.ok(refreshed);
    assert.equal(refreshed.original.sourceClient, "codex");
    assert.equal(refreshed.original.sourceFile, codexSourceFile);
    assert.equal(refreshed.original.pluginId, "shared-plugin@local");
    assert.equal(refreshed.original.sourceServerId, "shared_server");

    const engine = new CapabilityDiscoveryEngine(registry, () => new Set([codexServerId, geminiServerId]));
    const search = await engine.search({ query: "list items", includeCold: true });
    const codexHit = search.results.find((item) => item.canonicalId === codexCapabilityId);
    assert.ok(codexHit);
    assert.equal(codexHit.sourceClient, "codex");
    assert.equal(codexHit.pluginId, "shared-plugin@local");

    const details = await engine.getDetails({
      capabilityIds: [codexCapabilityId],
      includeRawSchema: false,
      includeTypescript: false,
    });
    assert.equal(details[0]?.sourceClient, "codex");
    assert.equal(details[0]?.sourceFile, codexSourceFile);
    assert.equal(details[0]?.pluginId, "shared-plugin@local");
  } finally {
    registry.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});


test("live Codex refresh inherits source provenance, timeout and conservative policy defaults from its connection config", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "codemode-live-codex-provenance-"));
  const registry = new McpRegistry(path.join(tmpDir, "registry.sqlite"));
  const serverId = toSourceScopedServerId("codex", "user", "policy_fixture");
  const capabilityId = toCanonicalId(serverId, sharedTool.name);
  const sourceFile = "C:/Users/Test/.codex/config.toml";
  const fakeManager = {
    introspect: async () => ({
      serverName: "policy_fixture",
      serverVersion: "1.0.0",
      tools: [sharedTool],
      resources: [],
      prompts: [],
    }),
    getConfig: () => ({
      serverId,
      displayName: "policy_fixture",
      transport: "stdio",
      command: "node",
      originSource: "codex:user-config",
      sourceClient: "codex",
      sourceFile,
      sourceServerId: "policy_fixture",
      toolTimeoutMs: 660_000,
      defaultCategory: "codex-imported",
      defaultRiskClass: "mutating",
      defaultPolicyAction: "require_confirmation",
    }),
  } as unknown as McpConnectionManager;

  try {
    registry.upsertServer({
      serverId,
      displayName: "policy_fixture",
      transport: "stdio",
      command: "node",
      originSource: "codex:user-config",
      state: "COLD_ONLY",
      toolCount: 0,
    });
    await registry.refreshFromLive(serverId, fakeManager);
    const capability = registry.getCapability(capabilityId);
    assert.ok(capability);
    assert.equal(capability.original.sourceClient, "codex");
    assert.equal(capability.original.sourceFile, sourceFile);
    assert.equal(capability.original.sourceServerId, "policy_fixture");
    assert.equal(capability.enriched.timeoutMs, 660_000);
    assert.equal(capability.enriched.category, "codex-imported");
    assert.equal(capability.enriched.riskClass, "mutating");
    assert.equal(capability.enriched.policyAction, "require_confirmation");
  } finally {
    registry.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
