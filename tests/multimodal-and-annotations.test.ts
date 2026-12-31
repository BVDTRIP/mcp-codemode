import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpConnectionManager } from "../src/connection/connection-manager.ts";
import { CapabilityDiscoveryEngine } from "../src/discovery/discovery-engine.ts";
import { ExecutionRouter, redactExecuteResponse } from "../src/execution/execution-router.ts";
import { PolicyEngine } from "../src/execution/policy-engine.ts";
import {
  CODEMODE_EXPOSED_TOOLS,
  createCodeModeMcpServer,
} from "../src/mcp-gateway/codemode-mcp-server.ts";
import { extractMcpContentBlocks } from "../src/mcp-gateway/multimodal-extractor.ts";
import { McpRegistry } from "../src/registry/sqlite-registry.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

test("1. ToolAnnotations on 4 eager Code Mode tools (static export and ListTools handler)", async () => {
  assert.equal(CODEMODE_EXPOSED_TOOLS.length, 4);

  const byName = new Map(
    (CODEMODE_EXPOSED_TOOLS as ReadonlyArray<Record<string, any>>).map((t) => [t.name, t]),
  );

  for (const readOnlyTool of [
    "search_capabilities",
    "get_capability_details",
    "get_execution_status",
  ]) {
    const tool = byName.get(readOnlyTool);
    assert.ok(tool, `Expected eager tool '${readOnlyTool}'`);
    assert.deepEqual(tool.annotations, {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });
  }

  const execTool = byName.get("execute");
  assert.ok(execTool, "Expected eager tool 'execute'");
  assert.deepEqual(execTool.annotations, {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: true,
  });

  // Also verify via real MCP ListToolsRequestSchema over InMemoryTransport
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-p12-ann-"));
  const reg = new McpRegistry(path.join(tmpDir, "reg.sqlite"));
  const mgr = new McpConnectionManager();
  const policy = new PolicyEngine(reg.db, {
    defaultAction: "allow",
    defaultRateLimitPerMin: 100,
    serverPolicies: {},
    toolPatternPolicies: [],
    toolOverrides: {},
  });
  const router = new ExecutionRouter({
    registry: reg,
    connectionManager: mgr,
    policyEngine: policy,
    getEnabledServers: () => new Set<string>(),
    activeProfileName: () => "pilot",
    auditLogPath: path.join(tmpDir, "audit.jsonl"),
  });
  const discovery = new CapabilityDiscoveryEngine(reg, () => new Set<string>());
  const server = createCodeModeMcpServer({
    discovery,
    router,
    getWorkerdHost: async () => {
      throw new Error("workerd not used in ListTools test");
    },
  });

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-client", version: "1.0.0" });
  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const listed = await client.listTools();
    assert.equal(listed.tools.length, 4);
    const listedByName = new Map(listed.tools.map((t) => [t.name, t]));
    assert.equal(listedByName.get("search_capabilities")?.annotations?.readOnlyHint, true);
    assert.equal(listedByName.get("search_capabilities")?.annotations?.idempotentHint, true);
    assert.equal(listedByName.get("get_capability_details")?.annotations?.readOnlyHint, true);
    assert.equal(listedByName.get("get_execution_status")?.annotations?.readOnlyHint, true);
    assert.equal(listedByName.get("execute")?.annotations?.readOnlyHint, false);
    assert.equal(listedByName.get("execute")?.annotations?.openWorldHint, true);
  } finally {
    await client.close();
    await server.close();
    await mgr.closeAll();
    reg.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("2. extractMcpContentBlocks extracts image/audio/resource_link/resource, handles cycles, leaves plain objects untouched", () => {
  const b64Image = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
  const b64Audio = "UklGRiQAAABXQVZFZm10IBAAAAABAAEAESsAACJWAAACABAAZGF0YQAAAAA=";

  const nested = {
    summary: "rendered",
    content: [
      { type: "text", text: "hello" },
      { type: "image", data: b64Image, mimeType: "image/png" },
      { type: "audio", data: b64Audio, mimeType: "audio/wav" },
      { type: "resource_link", uri: "file:///tmp/out.png", name: "out.png" },
      {
        type: "resource",
        resource: { uri: "ui://app/widget", mimeType: "text/html", text: "<div>hi</div>" },
      },
    ],
  };

  const extracted = extractMcpContentBlocks(nested);
  assert.equal(extracted.blocks.length, 4);
  assert.deepEqual(extracted.blocks[0], { type: "image", data: b64Image, mimeType: "image/png" });
  assert.deepEqual(extracted.blocks[1], { type: "audio", data: b64Audio, mimeType: "audio/wav" });
  assert.deepEqual(extracted.blocks[2], {
    type: "resource_link",
    uri: "file:///tmp/out.png",
    name: "out.png",
  });
  assert.deepEqual(extracted.blocks[3], {
    type: "resource",
    resource: { uri: "ui://app/widget", mimeType: "text/html", text: "<div>hi</div>" },
  });

  const sanitized = extracted.sanitized as { summary: string; content: unknown[] };
  assert.equal(sanitized.summary, "rendered");
  assert.deepEqual(sanitized.content[0], { type: "text", text: "hello" });
  assert.equal(sanitized.content[1], "[image #1 extracted]");
  assert.equal(sanitized.content[2], "[audio #2 extracted]");
  assert.equal(sanitized.content[3], "[resource_link #3 extracted]");
  assert.equal(sanitized.content[4], "[resource #4 extracted]");

  // Cycle protection
  const cyclic: Record<string, unknown> = {
    label: "root",
    img: { type: "image", data: b64Image, mimeType: "image/png" },
  };
  cyclic.self = cyclic;
  const cyclicRes = extractMcpContentBlocks(cyclic);
  assert.equal(cyclicRes.blocks.length, 1);
  assert.equal((cyclicRes.sanitized as Record<string, unknown>).img, "[image #1 extracted]");
  assert.equal((cyclicRes.sanitized as Record<string, unknown>).self, "[Circular]");

  // Plain object untouched
  const plain = { ok: true, count: 42, items: ["a", "b"], nested: { type: "image" } }; // missing data/mimeType
  const plainRes = extractMcpContentBlocks(plain);
  assert.equal(plainRes.blocks.length, 0);
  assert.deepEqual(plainRes.sanitized, plain);
});

test("3. End-to-end multimodal passthrough (text + image + resource_link + truncation) through ExecutionRouter and codemode-mcp-server", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-p12-e2e-"));
  const reg = new McpRegistry(path.join(tmpDir, "reg.sqlite"));

  const b64Image = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
  const fakeSecret = "sk-proj-TestSecretToken1234567890abcdef";
  const longText = `ok secret=${fakeSecret} ${"x".repeat(40_000)}`;

  // Register a fake upstream server + capability in SQLite registry
  reg.upsertServer({
    serverId: "media-mock",
    transport: "stdio",
    command: process.execPath,
    args: ["-e", ""],
    originSource: "test",
    state: "CONNECTED",
    toolCount: 1,
  });
  reg.upsertCapabilities(
    "media-mock",
    [
      {
        name: "render_frame",
        description: "Returns large text plus image and resource_link",
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
      },
    ],
    "LIVE_MCP",
    { enrichment: { enabledInPilot: true } },
  );

  // Stub McpConnectionManager.callTool to return text + image + resource_link
  const fakeConnMgr = {
    callTool: async () => ({
      content: [
        { type: "text", text: longText },
        { type: "image", data: b64Image, mimeType: "image/png" },
        { type: "resource_link", uri: "file:///tmp/out.png", name: "out.png" },
      ],
    }),
    closeAll: async () => {},
  } as unknown as McpConnectionManager;

  const policy = new PolicyEngine(reg.db, {
    defaultAction: "allow",
    defaultRateLimitPerMin: 100,
    serverPolicies: {},
    toolPatternPolicies: [],
    toolOverrides: {},
  });

  const router = new ExecutionRouter({
    registry: reg,
    connectionManager: fakeConnMgr,
    policyEngine: policy,
    getEnabledServers: () => new Set(["media-mock"]),
    activeProfileName: () => "pilot",
    auditLogPath: path.join(tmpDir, "audit.jsonl"),
  });

  const discovery = new CapabilityDiscoveryEngine(reg, () => new Set(["media-mock"]));

  const server = createCodeModeMcpServer({
    discovery,
    router,
    getWorkerdHost: async () => {
      throw new Error("workerd not used in single mode test");
    },
  });

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-client", version: "1.0.0" });

  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    const callRes = await client.callTool({
      name: "execute",
      arguments: {
        mode: "single",
        capability_id: "media-mock__render_frame",
        arguments: {},
      },
    });

    assert.equal(callRes.isError, false);
    const content = callRes.content as Array<Record<string, unknown>>;
    assert.equal(content.length, 3, "Expected JSON text block + native image + native resource_link");

    // Block 0: JSON text envelope
    assert.equal(content[0].type, "text");
    const jsonText = String(content[0].text);
    assert.ok(
      !jsonText.includes(b64Image),
      "Raw base64 image data must NOT be duplicated in JSON text block",
    );
    assert.ok(
      !jsonText.includes(fakeSecret),
      "Secret redaction must still redact secrets in text blocks",
    );
    assert.ok(
      jsonText.includes("[image #1 extracted]"),
      "JSON text block must contain '[image #1 extracted]' placeholder",
    );
    const parsed = ((callRes.structuredContent as Record<string, unknown> | undefined) ?? JSON.parse(jsonText)) as Record<string, unknown>;
    assert.equal(parsed.status, "COMPLETED");
    assert.equal(parsed.truncated, true, "40KB text should be bounded/truncated cleanly");
    assert.equal(
      "contentBlocks" in parsed,
      false,
      "contentBlocks must be omitted from serialized JSON text to avoid media duplication",
    );
    assert.ok(
      Buffer.byteLength(jsonText, "utf8") < 40_000,
      "JSON text block should be cleanly bounded below 40KB",
    );

    // Block 1: Native image block preserved intact
    assert.deepEqual(content[1], {
      type: "image",
      data: b64Image,
      mimeType: "image/png",
    });

    // Block 2: Native resource_link block preserved intact
    assert.deepEqual(content[2], {
      type: "resource_link",
      uri: "file:///tmp/out.png",
      name: "out.png",
    });

    // Also verify workflow mode preserves multimodal blocks end-to-end
    const wfCallRes = await client.callTool({
      name: "execute",
      arguments: {
        mode: "workflow",
        steps: [
          {
            id: "s1",
            capabilityId: "media-mock__render_frame",
            arguments: {},
          },
        ],
      },
    });
    assert.equal(wfCallRes.isError, false);
    const wfContent = wfCallRes.content as Array<Record<string, unknown>>;
    assert.equal(wfContent.length, 3, "Workflow mode must also preserve native multimodal blocks");
    assert.deepEqual(wfContent[1], {
      type: "image",
      data: b64Image,
      mimeType: "image/png",
    });
    assert.deepEqual(wfContent[2], {
      type: "resource_link",
      uri: "file:///tmp/out.png",
      name: "out.png",
    });
  } finally {
    await client.close();
    await server.close();
    reg.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("4. MCP Apps passthroughRecommended config in config/servers.json", () => {
  const serversPath = path.join(REPO_ROOT, "config", "servers.json");
  const raw = fs.readFileSync(serversPath, "utf-8");
  const parsed = JSON.parse(raw) as {
    profiles: Record<string, { enabledServers: string[] }>;
    serverEnrichments: Record<string, { passthroughRecommended?: boolean }>;
  };

  assert.ok(parsed.serverEnrichments, "serverEnrichments must exist in config/servers.json");

  const allConfiguredIds = new Set<string>();
  for (const profile of Object.values(parsed.profiles ?? {})) {
    for (const id of profile.enabledServers ?? []) {
      allConfiguredIds.add(id);
    }
  }
  for (const id of Object.keys(parsed.serverEnrichments ?? {})) {
    allConfiguredIds.add(id);
  }

  const candidateMcpApps = ["capability-wiki", "music-vault-notebook", "bvd-9router-chat"];
  const presentMcpApps = candidateMcpApps.filter((id) => allConfiguredIds.has(id));
  assert.ok(presentMcpApps.length >= 2, "Expected capability-wiki and music-vault-notebook in config/servers.json");

  for (const id of presentMcpApps) {
    assert.equal(
      parsed.serverEnrichments[id]?.passthroughRecommended,
      true,
      `Expected serverEnrichments['${id}'].passthroughRecommended === true`,
    );
  }
});

test("5. redactExecuteResponse redacts secrets in resource_link/resource text & URIs while preserving binary image/audio/blob fields intact", () => {
  const b64Image = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
  const b64Audio = "UklGRiQAAABXQVZFZm10IBAAAAABAAEAESsAACJWAAACABAAZGF0YQAAAAA=";
  const b64Blob = "JVBERi0xLjQKJeLjz9MK";
  const secretToken = "" + "";

  const redacted = redactExecuteResponse({
    executionId: "exec_red_mm",
    status: "COMPLETED",
    mode: "single",
    invocationsCount: 1,
    durationMs: 5,
    serversTouched: ["media-mock"],
    rawResultBytes: 100,
    returnedBytes: 50,
    contentBlocks: [
      { type: "image", data: b64Image, mimeType: "image/png" },
      { type: "audio", data: b64Audio, mimeType: "audio/wav" },
      {
        type: "resource_link",
        uri: "https://user:secretpass@example.com/file",
        name: "secret-link",
        description: `Auth Bearer ${secretToken}`,
      },
      {
        type: "resource",
        resource: {
          uri: "https://alice:hunter2@internal.local/doc",
          mimeType: "text/plain",
          text: `Bearer ${secretToken}`,
          blob: b64Blob,
        },
      },
    ],
  });

  assert.ok(redacted.contentBlocks && redacted.contentBlocks.length === 4);
  const [img, aud, link, res] = redacted.contentBlocks;

  // Binary media preserved untouched
  assert.deepEqual(img, { type: "image", data: b64Image, mimeType: "image/png" });
  assert.deepEqual(aud, { type: "audio", data: b64Audio, mimeType: "audio/wav" });

  // resource_link URI and description redacted
  assert.equal(link.type, "resource_link");
  assert.equal(link.uri.includes("secretpass"), false);
  assert.equal(link.uri, "https://[REDACTED]@example.com/file");
  assert.equal(link.description?.includes(secretToken), false);
  assert.equal(link.description, "Auth Bearer [REDACTED]");

  // resource URI and text redacted, blob preserved untouched
  assert.equal(res.type, "resource");
  assert.equal(res.resource.uri.includes("hunter2"), false);
  assert.equal(res.resource.uri, "https://[REDACTED]@internal.local/doc");
  assert.equal(res.resource.text?.includes(secretToken), false);
  assert.equal(res.resource.text, "Bearer [REDACTED]");
  assert.equal(res.resource.blob, b64Blob);
});
