import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ListRootsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import {
  createNamespaceProxy,
  suggestClosestMethods,
} from "../src/execution/method-suggester.ts";
import {
  createCodeModeMcpServer,
  parseFileUriToLocalPath,
} from "../src/mcp-gateway/codemode-mcp-server.ts";
import { createCodeOpsProvider } from "../src/native/codeops/index.ts";

describe("P0: method-suggester", () => {
  it("ranks batch_search first for 'search'", () => {
    const res = suggestClosestMethods("search", [
      "batch_search",
      "quick_outline",
      "read_slices",
      "apply_edits",
    ]);
    assert.equal(res[0], "batch_search");
    assert.equal(res.length, 3);
  });

  it("ranks run_checks first for 'run_check'", () => {
    const res = suggestClosestMethods("run_check", [
      "run_checks",
      "read_slices",
      "batch_search",
    ]);
    assert.equal(res[0], "run_checks");
    assert.equal(res.length, 3);
  });

  it("ranks run first for 'runs' and respects custom limit", () => {
    const res = suggestClosestMethods("runs", ["run", "run_batch", "session", "fetch"], 2);
    assert.equal(res[0], "run");
    assert.equal(res.length, 2);
  });

  it("throws descriptive Unknown method error from namespace Proxy and ignores then/toJSON/symbols", () => {
    const proxy = createNamespaceProxy("codeops", {
      batch_search: async () => ({ ok: true }),
      quick_outline: async () => ({ ok: true }),
      read_slices: async () => ({ ok: true }),
      apply_edits: async () => ({ ok: true }),
    });

    assert.equal((proxy as any).then, undefined);
    assert.equal((proxy as any).toJSON, undefined);
    assert.equal((proxy as any).inspect, undefined);
    assert.equal((proxy as any)[Symbol.toStringTag], undefined);

    assert.throws(
      () => {
        // Accessing an unknown method on the proxy must throw immediately
        void (proxy as any).search;
      },
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(
          err.message,
          /Unknown method mcp\.codeops\.search\. Did you mean: mcp\.codeops\.batch_search\(\.\.\.\)/,
        );
        return true;
      },
    );
  });
});

describe("P0: parseFileUriToLocalPath", () => {
  it("decodes percent-encoded Windows file:/// URIs", () => {
    assert.equal(
      parseFileUriToLocalPath("file:///C:/Users/dev/my%20repo", "win32"),
      "C:\\Users\\dev\\my repo",
    );
  });

  it("decodes POSIX file:/// URIs", () => {
    assert.equal(
      parseFileUriToLocalPath("file:///home/bvd/my%20repo", "linux"),
      "/home/bvd/my repo",
    );
  });

  it("rejects non-file schemes and invalid URIs", () => {
    assert.equal(parseFileUriToLocalPath("https://example.com"), undefined);
    assert.equal(parseFileUriToLocalPath("http://localhost:3000/repo"), undefined);
    assert.equal(parseFileUriToLocalPath("not-a-uri"), undefined);
    assert.equal(parseFileUriToLocalPath(""), undefined);
  });
});

describe("P0: codeops getDefaultCwd & MCP roots/list integration", () => {
  let tmpDir: string;
  let overrideDir: string;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "codemode-p0-default-"));
    overrideDir = fs.mkdtempSync(path.join(os.tmpdir(), "codemode-p0-override-"));
    fs.writeFileSync(path.join(tmpDir, "alpha.ts"), "export const ALPHA_TOKEN = 1;\n", "utf-8");
    fs.writeFileSync(path.join(overrideDir, "beta.ts"), "export const BETA_TOKEN = 2;\n", "utf-8");
  });

  after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(overrideDir, { recursive: true, force: true });
  });

  it("uses getDefaultCwd when args.cwd is omitted and allows explicit args.cwd override", async () => {
    const provider = createCodeOpsProvider({
      getDefaultCwd: () => tmpDir,
    });
    const snapshotTool = provider.tools.find((t) => t.name === "workspace_snapshot");
    const searchTool = provider.tools.find((t) => t.name === "batch_search");
    assert.ok(snapshotTool);
    assert.ok(searchTool);

    const snapRes = await snapshotTool.handler({}, { timeoutMs: 10_000 });
    const snapText = snapRes.content.map((c) => ("text" in c ? c.text : "")).join("\n");
    assert.match(snapText, /alpha\.ts/);

    const defaultSearchRes = await searchTool.handler(
      { queries: [{ type: "text", pattern: "ALPHA_TOKEN" }] },
      { timeoutMs: 10_000 },
    );
    const defaultSearchText = defaultSearchRes.content.map((c) => ("text" in c ? c.text : "")).join("\n");
    assert.match(defaultSearchText, /alpha\.ts/);

    const overrideSearchRes = await searchTool.handler(
      { cwd: overrideDir, queries: [{ type: "text", pattern: "BETA_TOKEN" }] },
      { timeoutMs: 10_000 },
    );
    const overrideSearchText = overrideSearchRes.content.map((c) => ("text" in c ? c.text : "")).join("\n");
    assert.match(overrideSearchText, /beta\.ts/);
  });

  it("populates workspace root from MCP client roots/list and skips missing file:// URIs", async () => {
    const observedRoots: Array<string | undefined> = [];
    const server = createCodeModeMcpServer({
      discovery: {} as any,
      router: {} as any,
      getWorkerdHost: async () => {
        throw new Error("not used");
      },
      onWorkspaceRootChanged: (rootPath) => {
        observedRoots.push(rootPath);
      },
    });

    const client = new Client(
      { name: "test-roots-client", version: "1.0.0" },
      { capabilities: { roots: { listChanged: true } } },
    );

    const missingPath = path.join(tmpDir, "does-not-exist-dir");
    client.setRequestHandler(ListRootsRequestSchema, async () => ({
      roots: [
        { uri: pathToFileURL(missingPath).href, name: "missing" },
        { uri: pathToFileURL(tmpDir).href, name: "workspace" },
      ],
    }));

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);

    for (let i = 0; i < 20 && observedRoots.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 25));
    }

    assert.equal(observedRoots.length >= 1, true);
    assert.equal(path.resolve(observedRoots[0]!), path.resolve(tmpDir));

    await client.close();
    await server.close();
  });

  it("safely ignores non-file:// URIs or failing roots/list responses without crashing", async () => {
    const observedRoots: Array<string | undefined> = [];
    const server = createCodeModeMcpServer({
      discovery: {} as any,
      router: {} as any,
      getWorkerdHost: async () => {
        throw new Error("not used");
      },
      onWorkspaceRootChanged: (rootPath) => {
        observedRoots.push(rootPath);
      },
    });

    const client = new Client(
      { name: "test-bad-roots-client", version: "1.0.0" },
      { capabilities: { roots: {} } },
    );

    client.setRequestHandler(ListRootsRequestSchema, async () => ({
      roots: [{ uri: "https://example.com/not-local", name: "remote" }],
    }));

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);

    await new Promise((r) => setTimeout(r, 80));
    assert.equal(observedRoots.every((r) => r === undefined), true);

    await client.close();
    await server.close();
  });
});
