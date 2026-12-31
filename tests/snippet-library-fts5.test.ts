import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createCodeModeMcpServer } from "../src/mcp-gateway/codemode-mcp-server.ts";
import { createGatewayRuntime } from "../src/mcp-gateway/cli-runtime.ts";
import { CapabilityDiscoveryEngine } from "../src/discovery/discovery-engine.ts";
import { McpRegistry } from "../src/registry/sqlite-registry.ts";
import { SnippetStore } from "../src/snippets/snippet-store.ts";
import type { ExecuteResponse } from "../src/types.ts";

async function fixture(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-snippets-"));
  const serversConfigPath = path.join(dir, "servers.json");
  fs.writeFileSync(serversConfigPath, JSON.stringify({ profiles: { pilot: { enabledServers: ["online", "offline"] } } }));
  const runtime = await createGatewayRuntime({
    dbPath: path.join(dir, "registry.sqlite"),
    auditLogPath: path.join(dir, "audit.jsonl"),
    serversConfigPath,
    geminiDir: dir,
    profileOverride: "pilot",
    autoImportGemini: false,
    autoImportCodex: false,
  });
  t.after(async () => {
    await runtime.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return runtime;
}

async function mcpFixture(
  t: TestContext,
  runtime: Awaited<ReturnType<typeof fixture>>,
  executeCode?: Awaited<ReturnType<typeof runtime.getWorkerdHost>>["executeCode"],
) {
  const getWorkerdHost = t.mock.fn(async () => {
    assert.ok(executeCode, "workerd must not start");
    return { executeCode };
  });
  const server = createCodeModeMcpServer({ discovery: runtime.discovery, router: runtime.router, getWorkerdHost });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "snippet-test", version: "1.0.0" });
  t.after(async () => {
    await client.close();
    await server.close();
  });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return { client, getWorkerdHost };
}

async function call<T>(client: Client, name: string, args: Record<string, unknown>): Promise<T> {
  const response = await client.callTool({ name, arguments: args });
  assert.ok(Array.isArray(response.content));
  const first = response.content[0];
  assert.equal(first?.type, "text");
  if (response.structuredContent) return response.structuredContent as T;
  return JSON.parse(first.text) as T;
}

const composition = `async () => {
  const left = await mcp.online.one({});
  const right = await mcp.online.two({});
  const items = [left, right];
  return items;
}`;

test("deduplicates trimmed code via SHA-256 and promotes auto metadata once", async (t) => {
  const { registry, snippetStore } = await fixture(t);
  assert.ok(snippetStore, "runtime exposes a snippet store");
  const code = composition;
  const first = snippetStore.save({ code, name: "generated", description: "initial data", source: "auto" });
  snippetStore.recordRun(first.id, false, 8);
  const second = snippetStore.save({ code: `\n  ${code} \n`, name: "curated", description: "updated data", source: "curated", tags: ["promoted"] });
  const duplicate = snippetStore.save({ code, name: "ignored", description: "ignored", source: "curated" });
  assert.equal(first.id, second.id);
  assert.deepEqual(duplicate, second);
  assert.deepEqual(snippetStore.list({ source: "curated", limit: 1 }), [second]);
  assert.deepEqual(snippetStore.list({ source: "auto" }), []);
  assert.equal(second.name, "curated");
  assert.equal(second.runs, 1);
  assert.equal(second.successes, 0);
  assert.equal(second.totalDurationMs, 8);
  assert.deepEqual(snippetStore.search("generated"), []);
  assert.equal(snippetStore.search("promoted")[0]?.id, second.id);
  assert.equal(registry.db.prepare("SELECT COUNT(*) AS n FROM snippets").get()?.n, 1);
  assert.equal(registry.db.prepare("SELECT code_hash FROM snippets").get()?.code_hash, createHash("sha256").update(code).digest("hex"));
});

test("FTS5 safely tokenizes punctuation and ranks heavily successful matches first", async (t) => {
  const { snippetStore } = await fixture(t);
  assert.ok(snippetStore, "runtime exposes a snippet store");
  const a = snippetStore.save({ code: "async () => 1", name: "sync", description: "synchronize files", source: "curated" });
  const b = snippetStore.save({ code: "async () => 2", name: "sync", description: "synchronize files", source: "curated" });
  for (let i = 0; i < 10; i++) snippetStore.recordRun(b.id, true, 5);
  const hits = snippetStore.search("sync");
  assert.deepEqual(hits.map((hit) => hit.id), [b.id, a.id]);
  assert.ok(hits[0].score > hits[1].score);
  assert.equal(snippetStore.search("sync", 1)[0]?.id, b.id);
  assert.equal(snippetStore.search("synchronized").length, 2);
  assert.doesNotThrow(() => snippetStore.search("multi-tool: (foo)"));
  assert.doesNotThrow(() => snippetStore.searchCapabilitiesFts("multi-tool: (foo)"));
  assert.deepEqual(snippetStore.search(`"():-`), []);
});

test("snippet prerequisites and unknown IDs fail before workerd starts", async (t) => {
  const runtime = await fixture(t);
  const { client, getWorkerdHost } = await mcpFixture(t, runtime);
  const notFound = await call<ExecuteResponse>(client, "execute", { mode: "code", snippet_id: "missing-id" });
  assert.equal(notFound.error?.code, "SNIPPET_NOT_FOUND");
  const prereq = t.mock.method(runtime.connectionManager, "checkPrerequisites", async (serverId: string) =>
    serverId === "offline" ? { ok: false, offlinePorts: [1025] } : { ok: true, offlinePorts: [] });
  for (const [serverId, details] of [
    ["disabled", { missingServers: ["disabled"], offlineServers: [] }],
    ["offline", { missingServers: [], offlineServers: ["offline"] }],
  ] as const) {
    const snippetCode = serverId === "disabled" ? 'async () => "disabled"' : 'async () => "offline"';
    const snippet = runtime.snippetStore.save({ name: serverId, description: "prerequisite test", code: snippetCode, requiredServers: [serverId], source: "curated" });
    const response = await call<ExecuteResponse>(client, "execute", { mode: "code", snippet_id: snippet.id });
    assert.equal(response.status, "FAILED");
    assert.equal(response.error?.code, "SNIPPET_PREREQUISITE_FAILED");
    assert.deepEqual(response.error?.details, details);
  }
  assert.deepEqual(prereq.mock.calls.map((entry) => entry.arguments), [["offline"]]);
  assert.equal(getWorkerdHost.mock.callCount(), 0);
});

test("MCP still lists 4 identical annotations and search returns matching snippets", async (t) => {
  const runtime = await fixture(t);
  const { client } = await mcpFixture(t, runtime);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((tool) => tool.name), ["search_capabilities", "get_capability_details", "execute", "get_execution_status"]);
  for (const tool of tools) {
    const execute = tool.name === "execute";
    assert.deepEqual(tool.annotations, { readOnlyHint: !execute, destructiveHint: false, idempotentHint: !execute, openWorldHint: execute });
  }
  assert.ok(Object.hasOwn(tools[2].inputSchema.properties ?? {}, "snippet_id"));
  assert.ok(Object.hasOwn(tools[2].inputSchema.properties ?? {}, "save_as_snippet"));
  const snippet = runtime.snippetStore.save({ name: "Sync files", description: "Merge folders", code: "async () => 1", source: "curated" });
  const search = await call<{ matchingSnippets?: { id: string; code?: string }[] }>(client, "search_capabilities", { query: "sync" });
  assert.equal(search.matchingSnippets?.[0]?.id, snippet.id);
  assert.equal(search.matchingSnippets?.[0]?.code, undefined);
  assert.equal((await call<typeof search>(client, "search_capabilities", { query: "nonexistent" })).matchingSnippets, undefined);
});

test("capability search adds porter-only matches after a same-count registry update", async (t) => {
  const { registry, discovery } = await fixture(t);
  registry.upsertServer({ serverId: "online", transport: "unknown", originSource: "test", state: "REGISTERED", toolCount: 1 });
  const setDescription = (description: string) => registry.upsertCapabilities("online", [
    { name: "merge", description, inputSchema: { type: "object" } },
  ], "LIVE_MCP");
  setDescription("merges data");
  assert.equal((await discovery.search({ query: "synchronized" })).returned, 0);
  setDescription("can synchronize data");
  const result = await discovery.search({ query: "synchronized" });
  assert.equal(result.results[0]?.canonicalId, "online__merge");
  assert.equal((await discovery.search({ query: "multi-tool: (foo)" })).returned, 0);
});

test("execute saves qualifying successes, bypasses the guard for curated code, and tracks reuse", async (t) => {
  const runtime = await fixture(t);
  const executeCode = t.mock.fn<Awaited<ReturnType<typeof runtime.getWorkerdHost>>["executeCode"]>(async ({ code }) => ({
    executionId: "code_fixture", status: code.includes("throw") ? "FAILED" : "COMPLETED", mode: "code",
    invocationsCount: 2, durationMs: 9, serversTouched: ["online"], rawResultBytes: 2, returnedBytes: 2, data: [],
  }));
  const { client, getWorkerdHost } = await mcpFixture(t, runtime, executeCode);
  const save = (code: string, source?: "curated" | "auto") => call<ExecuteResponse>(client, "execute", {
    mode: "code", code, save_as_snippet: { name: "synchronize", description: "sample", tags: ["files"], source },
  });
  assert.equal((await save("async () => 1", "auto")).savedSnippetId, undefined);
  assert.equal((await save(composition.replace("online.two", "online.one"), "auto")).savedSnippetId, undefined);
  assert.equal((await save(composition.replace("return items", "throw items"), "curated")).savedSnippetId, undefined);
  assert.ok((await save("async () => 1", "curated")).savedSnippetId);
  const { savedSnippetId } = await save(composition);
  assert.ok(savedSnippetId);
  assert.deepEqual(runtime.snippetStore.get(savedSnippetId)?.requiredServers, ["online"]);
  const response = await call<ExecuteResponse>(client, "execute", { mode: "code", snippet_id: savedSnippetId, code: "async () => 'ignored'" });
  assert.equal(response.status, "COMPLETED");
  assert.equal(getWorkerdHost.mock.callCount(), 6);
  assert.equal(executeCode.mock.calls.at(-1)?.arguments[0].code, composition);
  const record = runtime.snippetStore.get(savedSnippetId);
  assert.equal(record?.runs, 1);
  assert.equal(record?.successes, 1);
  assert.equal(record?.totalDurationMs, 9);
});

const completed = {
  executionId: "code_review_fixture", status: "COMPLETED", mode: "code",
  invocationsCount: 1, durationMs: 4, serversTouched: ["online"], rawResultBytes: 2, returnedBytes: 2, data: "ok",
} as const satisfies Omit<ExecuteResponse, "serversTouched"> & { serversTouched: readonly string[] };
const syntheticCredential = ["fixture", "credential", "placeholder"].join("-");

test("snippet persistence refuses recognizable and configured synthetic credential text", async (t) => {
  const runtime = await fixture(t);
  runtime.connectionManager.registerServer({ serverId: "online", transport: "unknown", originSource: "fixture", env: { API_KEY: syntheticCredential } });
  const executed = t.mock.fn(async () => ({ ...completed, serversTouched: ["online"] }));
  const { client } = await mcpFixture(t, runtime, executed);
  const authorizationPlaceholder = ["Bearer", ["synthetic", "example"].join("-")].join(" ");
  const authSnippet = 'async () => "' + authorizationPlaceholder + '"';
  const credSnippet = 'async () => "' + syntheticCredential + '"';
  assert.throws(() => runtime.snippetStore.save({ code: authSnippet, name: "synthetic", description: "fixture", source: "curated" }));
  for (const [code, tags] of [[credSnippet, []], ["async () => 1", [syntheticCredential]]] as const) {
    const response = await call<ExecuteResponse>(client, "execute", {
      mode: "code", code, save_as_snippet: { name: "synthetic", description: "fixture", tags, source: "curated" },
    });
    assert.equal(response.status, "COMPLETED");
    assert.equal(response.savedSnippetId, undefined);
    assert.ok(response.warnings?.length);
    assert.ok(!JSON.stringify(response).includes(syntheticCredential));
  }
  assert.equal(executed.mock.callCount(), 2);
  assert.equal(runtime.registry.db.prepare("SELECT COUNT(*) AS n FROM snippets").get()?.n, 0);
  assert.equal(runtime.registry.db.prepare("SELECT COUNT(*) AS n FROM snippets_fts").get()?.n, 0);
});

test("post-execution persistence failure keeps original result and never replays", async (t) => {
  const runtime = await fixture(t);
  const executed = t.mock.fn(async () => ({ ...completed, serversTouched: ["online"] }));
  const { client } = await mcpFixture(t, runtime, executed);
  const snippet = runtime.snippetStore.save({ code: "async () => 1", name: "repeat", description: "fixture", source: "curated" });
  const storageFailure = () => { throw new Error(syntheticCredential); };
  t.mock.method(runtime.snippetStore, "recordRun", storageFailure);
  const response = await call<ExecuteResponse>(client, "execute", { mode: "code", snippet_id: snippet.id });
  assert.equal(response.status, "COMPLETED");
  assert.equal(response.executionId, completed.executionId);
  assert.equal(response.data, completed.data);
  assert.ok(response.warnings?.length);
  t.mock.method(runtime.snippetStore, "save", storageFailure);
  const save = await call<ExecuteResponse>(client, "execute", {
    mode: "code", code: snippet.code, save_as_snippet: { name: "repeat", description: "fixture", source: "curated" },
  });
  assert.equal(save.status, "COMPLETED");
  assert.equal(save.savedSnippetId, undefined);
  assert.ok(save.warnings?.length);
  assert.ok(!JSON.stringify([response, save]).includes(syntheticCredential));
  assert.equal(executed.mock.callCount(), 2);
});

test("shared corpus stays fresh after a same-count write through a second SQLite connection", async (t) => {
  const { registry, discovery, snippetStore } = await fixture(t);
  const peer = new McpRegistry(registry.db.location()!);
  let peerClosed = false;
  const closePeer = () => { if (!peerClosed) peer.close(); peerClosed = true; };
  try {
  const peerDiscovery = new CapabilityDiscoveryEngine(peer, () => new Set(["online"]), undefined, new SnippetStore(peer.db));
  registry.upsertServer({ serverId: "online", transport: "unknown", originSource: "test", state: "REGISTERED", toolCount: 1 });
  function update(db: McpRegistry, description: string) {
    db.upsertCapabilities("online", [{ name: "merge", description, inputSchema: { type: "object" } }], "LIVE_MCP");
  }
  update(registry, "synchronize data");
  assert.equal((await discovery.search({ query: "synchronized" })).returned, 1);
  assert.equal((await peerDiscovery.search({ query: "synchronized" })).returned, 1);
  update(peer, "consolidates data");
  assert.equal((await discovery.search({ query: "synchronized" })).returned, 0);
  assert.equal((await peerDiscovery.search({ query: "consolidation" })).results[0]?.canonicalId, "online__merge");
  assert.equal((await discovery.search({ query: "consolidation" })).results[0]?.canonicalId, "online__merge");
  assert.equal(snippetStore.searchCapabilitiesFts("synchronized").size, 0);
  } finally {
    closePeer();
  }
});

test("snippet search scopes dependencies before top-K and saving cannot omit observed servers", async (t) => {
  const runtime = await fixture(t);
  for (let i = 0; i < 6; i++) {
    const saved = runtime.snippetStore.save({ code: `async () => ${i}`, name: "combine", description: "fixture", requiredServers: [i % 2 ? "disabled" : "offline"], source: "curated" });
    runtime.snippetStore.recordRun(saved.id, true, 1);
  }
  const matching = runtime.snippetStore.save({ code: "async () => 9", name: "combine", description: "fixture", requiredServers: ["online"], source: "curated" });
  const result = await runtime.discovery.search({ query: "combine", serverId: "online", limit: 1 });
  assert.deepEqual(result.matchingSnippets?.map(({ id }) => id), [matching.id]);
  const enabled = await runtime.discovery.search({ query: "combine", onlyEnabledProfile: true });
  assert.ok(enabled.matchingSnippets?.every(({ requiredServers }) => !requiredServers.includes("disabled")));
  const { client, getWorkerdHost } = await mcpFixture(t, runtime, async () => ({ ...completed, serversTouched: ["online"] }));
  const response = await call<ExecuteResponse>(client, "execute", {
    mode: "code", code: composition, save_as_snippet: { name: "joint", description: "fixture", source: "curated", required_servers: ["offline"] },
  });
  assert.ok(response.savedSnippetId);
  assert.deepEqual(new Set(runtime.snippetStore.get(response.savedSnippetId)?.requiredServers), new Set(["online", "offline"]));
  const blocked = await call<ExecuteResponse>(client, "execute", { mode: "code", snippet_id: response.savedSnippetId, allowed_servers: ["offline"] });
  assert.equal(blocked.error?.code, "SNIPPET_PREREQUISITE_FAILED");
  assert.equal(getWorkerdHost.mock.callCount(), 1);
});

test("snippet execution still enforces the inner capability mode policy", async (t) => {
  const runtime = await fixture(t);
  runtime.registry.upsertServer({ serverId: "online", transport: "unknown", originSource: "test", state: "REGISTERED", toolCount: 1 });
  runtime.registry.upsertCapabilities("online", [{ name: "one", description: "fixture", inputSchema: { type: "object" } }], "LIVE_MCP", {
    enrichment: { allowedModes: ["single"] },
  });
  const snippet = runtime.snippetStore.save({ code: "async () => await mcp.online.one({})", name: "policy", description: "fixture", requiredServers: ["online"], source: "curated" });
  const response = await runtime.router.executeCode({ snippetId: snippet.id, allowedServers: ["online"] }, runtime.getWorkerdHost);
  assert.equal(response.status, "FAILED");
  assert.match(response.error?.message ?? "", /MODE_NOT_ALLOWED|not allowed in code mode|not allowed in mode/i);
});
