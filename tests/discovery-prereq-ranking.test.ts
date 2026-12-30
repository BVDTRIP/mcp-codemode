import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpRegistry } from "../src/registry/sqlite-registry.ts";
import { CapabilityDiscoveryEngine } from "../src/discovery/discovery-engine.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

async function allocateClosedPort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close(() => reject(new Error("Failed to resolve ephemeral port")));
        return;
      }
      const { port } = addr;
      srv.close((err) => {
        if (err) reject(err);
        else resolve(port);
      });
    });
  });
}

test("CapabilityDiscoveryEngine evaluates prerequisiteOk before top-K slice so available tools outrank down-port tools", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-disc-prereq-"));
  const reg = new McpRegistry(path.join(tmpDir, "reg.sqlite"));

  try {
    const downPort = await allocateClosedPort();

    reg.upsertServer({
      serverId: "down-port-srv",
      transport: "stdio",
      command: "node",
      originSource: "test",
      state: "PREREQUISITE_OFFLINE",
      prerequisitePorts: [downPort],
      toolCount: 8,
    });
    reg.upsertServer({
      serverId: "healthy-srv",
      transport: "stdio",
      command: "node",
      originSource: "test",
      state: "CONNECTED",
      prerequisitePorts: [],
      toolCount: 1,
    });

    // 8 high-BM25 tools on the down-port server matching "search_widget"
    const downTools = Array.from({ length: 8 }, (_, idx) => ({
      name: idx === 0 ? "search_widget" : `search_widget_v${idx}`,
      description: "search_widget exact search_widget high relevance widget search",
      inputSchema: { type: "object", properties: { q: { type: "string" } }, required: ["q"] },
    }));

    reg.upsertCapabilities("down-port-srv", downTools, "LIVE_MCP", {
      enrichment: {
        category: "widgets",
        tags: ["search_widget", "widget"],
        prerequisitePorts: [downPort],
        enabledInPilot: true,
      },
    });

    // 1 matching tool on the available server (lower BM25 score than the 8 down-port tools)
    reg.upsertCapabilities(
      "healthy-srv",
      [
        {
          name: "search_widget_fallback",
          description: "Fallback tool to search_widget when primary backend is down",
          inputSchema: { type: "object", properties: { q: { type: "string" } }, required: ["q"] },
        },
      ],
      "LIVE_MCP",
      {
        enrichment: {
          category: "widgets",
          tags: ["fallback"],
          prerequisitePorts: [],
          enabledInPilot: true,
        },
      },
    );

    const engine = new CapabilityDiscoveryEngine(
      reg,
      () => new Set(["down-port-srv", "healthy-srv"]),
    );

    const res = await engine.search({ query: "search_widget", limit: 5 });
    assert.equal(res.results.length, 5);
    assert.equal(res.results[0]?.canonicalId, "healthy-srv__search_widget_fallback");
    assert.equal(res.results[0]?.prerequisiteOk, true);
    for (const hit of res.results.slice(1)) {
      assert.equal(hit.serverId, "down-port-srv");
      assert.equal(hit.prerequisiteOk, false);
    }
  } finally {
    reg.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("CapabilityDetailRecord exposes annotations and outputSchema verbatim when present", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-disc-details-"));
  const reg = new McpRegistry(path.join(tmpDir, "reg.sqlite"));

  try {
    reg.upsertServer({
      serverId: "meta-srv",
      transport: "stdio",
      command: "node",
      originSource: "test",
      state: "CONNECTED",
      toolCount: 2,
    });

    const annotations = { readOnlyHint: true, idempotentHint: true };
    const outputSchema = {
      type: "object",
      properties: { count: { type: "number" } },
    };

    reg.upsertCapabilities(
      "meta-srv",
      [
        {
          name: "count_items",
          description: "Count items with annotations and outputSchema",
          inputSchema: { type: "object", properties: { filter: { type: "string" } } },
          outputSchema,
          annotations,
        },
        {
          name: "plain_tool",
          description: "Tool without annotations or outputSchema",
          inputSchema: { type: "object", properties: {} },
        },
      ],
      "LIVE_MCP",
      { enrichment: { category: "testing", enabledInPilot: true } },
    );

    const engine = new CapabilityDiscoveryEngine(reg, () => new Set(["meta-srv"]));
    const details = await engine.getDetails({
      capabilityIds: ["meta-srv__count_items", "meta-srv__plain_tool"],
    });

    assert.equal(details.length, 2);
    assert.deepEqual(details[0].annotations, annotations);
    assert.deepEqual(details[0].outputSchema, outputSchema);

    assert.equal(details[1].annotations, undefined);
    assert.equal(details[1].outputSchema, undefined);
  } finally {
    reg.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("config/servers.json profiles contain zero duplicate server IDs and align with baseline", () => {
  const serversConfig = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, "config", "servers.json"), "utf8"),
  ) as {
    activeProfile: string;
    profiles: Record<string, { enabledServers: string[] }>;
  };

  for (const [profileName, profile] of Object.entries(serversConfig.profiles)) {
    const list = profile.enabledServers;
    assert.equal(
      new Set(list).size,
      list.length,
      `Profile '${profileName}' contains duplicate server IDs`,
    );
  }

  const baseline = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, "config", "capability-parity-baseline.json"), "utf8"),
  ) as {
    codemode: {
      configuredProfileServerCount: number;
      codexAntigravityServerCount: number;
      codexGatewayProfileServerCount: number;
      profiles: Record<string, { serverCount: number; enabledServers: string[] }>;
    };
  };

  assert.equal(
    baseline.codemode.configuredProfileServerCount,
    serversConfig.profiles.extended.enabledServers.length,
  );
  assert.equal(
    baseline.codemode.profiles.extended.serverCount,
    serversConfig.profiles.extended.enabledServers.length,
  );
  assert.equal(
    baseline.codemode.codexAntigravityServerCount,
    serversConfig.profiles["codex-antigravity"].enabledServers.length,
  );
  assert.equal(
    baseline.codemode.codexGatewayProfileServerCount,
    serversConfig.profiles["codex-full"].enabledServers.length,
  );
});
