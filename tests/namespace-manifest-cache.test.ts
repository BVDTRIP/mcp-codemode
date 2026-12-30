import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { McpRegistry } from "../src/registry/sqlite-registry.ts";

function makeTempRegistry(): { reg: McpRegistry; cleanup: () => void } {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-manifest-cache-"));
  const dbPath = path.join(tmpDir, "registry.sqlite");
  const reg = new McpRegistry(dbPath);
  return {
    reg,
    cleanup: () => {
      reg.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

function seedBulkServers(reg: McpRegistry, serverCount: number, toolsPerServer: number): void {
  const bigSchemaProps: Record<string, { type: string; description: string }> = {};
  for (let p = 0; p < 12; p++) {
    bigSchemaProps[`param_${p}`] = {
      type: "string",
      description: `Detailed parameter description #${p} `.repeat(8),
    };
  }

  for (let s = 0; s < serverCount; s++) {
    const serverId = `srv-${String(s).padStart(2, "0")}`;
    reg.upsertServer({
      serverId,
      transport: "stdio",
      command: "node",
      args: ["mock.js"],
      originSource: "unit-test",
      state: "REGISTERED",
      toolCount: toolsPerServer,
      disabled: false,
    });

    const tools = [];
    for (let t = 0; t < toolsPerServer; t++) {
      tools.push({
        name: `tool-${String(t).padStart(2, "0")}`,
        description: `Mock tool ${t} on ${serverId}`,
        inputSchema: {
          type: "object",
          properties: bigSchemaProps,
          required: ["param_0"],
        },
      });
    }
    reg.upsertCapabilities(serverId, tools, "CACHE_SNAPSHOT");
  }
}

test("getNamespaceManifests warm hit is O(1) (< 2 ms), frozen, and structurally matches cold call", () => {
  const { reg, cleanup } = makeTempRegistry();
  try {
    seedBulkServers(reg, 24, 10); // 240 capabilities across 24 servers

    const first = reg.getNamespaceManifests();
    assert.equal(first.length, 24);
    const totalMethods = first.reduce((acc, ns) => acc + ns.methods.length, 0);
    assert.equal(totalMethods, 240);

    const t0 = performance.now();
    const second = reg.getNamespaceManifests();
    const elapsedMs = performance.now() - t0;

    assert.ok(
      elapsedMs < 2,
      `Expected warm getNamespaceManifests() to finish in < 2 ms, took ${elapsedMs.toFixed(3)} ms`,
    );
    assert.deepEqual(second, first);
    assert.equal(second, first, "Warm cache hit should return the same cached array reference");
    assert.equal(Object.isFrozen(second), true, "Cached manifest array must be frozen");
    assert.equal(Object.isFrozen(second[0]), true, "Cached manifest entry must be frozen");
    assert.equal(Object.isFrozen(second[0].methods), true, "Cached methods array must be frozen");

    // Verify exact parity with listCapabilities({ includeCold: true })
    const caps = reg.listCapabilities({ includeCold: true });
    const byNs = new Map<string, Array<{ codeMethod: string; canonicalId: string }>>();
    for (const c of caps) {
      let arr = byNs.get(c.derived.codeNamespace);
      if (!arr) {
        arr = [];
        byNs.set(c.derived.codeNamespace, arr);
      }
      arr.push({
        codeMethod: c.derived.codeMethod,
        canonicalId: c.derived.canonicalId,
      });
    }
    const expected = Array.from(byNs.entries()).map(([namespace, methods]) => ({
      namespace,
      methods,
    }));
    assert.deepEqual(second, expected);
  } finally {
    cleanup();
  }
});

test("getNamespaceManifests invalidates immediately on upsertCapabilities (add and remove)", () => {
  const { reg, cleanup } = makeTempRegistry();
  try {
    reg.upsertServer({
      serverId: "alpha",
      transport: "stdio",
      command: "node",
      args: ["alpha.js"],
      originSource: "unit-test",
      state: "REGISTERED",
      toolCount: 1,
    });
    reg.upsertCapabilities("alpha", [{ name: "ping", inputSchema: { type: "object" } }], "LIVE_MCP");

    const before = reg.getNamespaceManifests();
    assert.equal(before.length, 1);
    assert.deepEqual(
      before[0].methods.map((m) => m.codeMethod),
      ["ping"],
    );

    // Add a new capability to alpha
    reg.upsertCapabilities(
      "alpha",
      [
        { name: "ping", inputSchema: { type: "object" } },
        { name: "pong-extra", inputSchema: { type: "object" } },
      ],
      "LIVE_MCP",
    );

    const afterAdd = reg.getNamespaceManifests();
    assert.notEqual(afterAdd, before, "Cache reference must refresh after upsertCapabilities");
    assert.deepEqual(
      afterAdd[0].methods.map((m) => m.codeMethod),
      ["ping", "pong_extra"],
    );
    assert.equal(afterAdd[0].methods[1].canonicalId, "alpha__pong-extra");

    // Remove ping via upsertCapabilities
    reg.upsertCapabilities(
      "alpha",
      [{ name: "pong-extra", inputSchema: { type: "object" } }],
      "LIVE_MCP",
    );

    const afterRemove = reg.getNamespaceManifests();
    assert.notEqual(afterRemove, afterAdd);
    assert.deepEqual(
      afterRemove[0].methods.map((m) => m.codeMethod),
      ["pong_extra"],
    );
  } finally {
    cleanup();
  }
});

test("getNamespaceManifests invalidates on server mutation/delete and reflects active profile enabledServers", () => {
  const { reg, cleanup } = makeTempRegistry();
  try {
    for (const id of ["srv-a", "srv-b", "srv-c"]) {
      reg.upsertServer({
        serverId: id,
        transport: "stdio",
        command: "node",
        args: [`${id}.js`],
        originSource: "unit-test",
        state: "REGISTERED",
        toolCount: 1,
        disabled: false,
      });
      reg.upsertCapabilities(id, [{ name: "run", inputSchema: { type: "object" } }], "LIVE_MCP");
    }

    const warmAll = reg.getNamespaceManifests();
    assert.deepEqual(
      warmAll.map((n) => n.namespace),
      ["srv_a", "srv_b", "srv_c"],
    );

    // Profile filtering via enabledServers reflects profile switches immediately without stale data
    const profile1 = reg.getNamespaceManifests({ enabledServers: new Set(["srv-a", "srv-b"]) });
    assert.deepEqual(
      profile1.map((n) => n.namespace),
      ["srv_a", "srv_b"],
    );

    const profile2 = reg.getNamespaceManifests({ enabledServers: new Set(["srv-c"]) });
    assert.deepEqual(
      profile2.map((n) => n.namespace),
      ["srv_c"],
    );

    // Toggling server state via upsertServer bumps mutationVersion and invalidates cached manifests
    reg.upsertServer({
      serverId: "srv-b",
      transport: "stdio",
      command: "node",
      args: ["srv-b.js"],
      originSource: "unit-test",
      state: "COLD_ONLY",
      toolCount: 1,
      disabled: true,
    });
    const afterToggle = reg.getNamespaceManifests();
    assert.notEqual(afterToggle, warmAll, "upsertServer must invalidate cached manifest reference");

    // Deleting a server removes its namespace immediately
    reg.deleteServer("srv-b");
    const afterDelete = reg.getNamespaceManifests();
    assert.notEqual(afterDelete, afterToggle);
    assert.deepEqual(
      afterDelete.map((n) => n.namespace),
      ["srv_a", "srv_c"],
    );
  } finally {
    cleanup();
  }
});
