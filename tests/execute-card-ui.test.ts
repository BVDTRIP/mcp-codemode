import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpConnectionManager } from "../src/connection/connection-manager.ts";
import { CapabilityDiscoveryEngine } from "../src/discovery/discovery-engine.ts";
import { ExecutionRouter } from "../src/execution/execution-router.ts";
import { PolicyEngine, type PolicyConfig } from "../src/execution/policy-engine.ts";
import {
  CODEMODE_EXPOSED_TOOLS,
  createCodeModeMcpServer,
} from "../src/mcp-gateway/codemode-mcp-server.ts";
import {
  CODEMODE_EXECUTE_CARD_URI,
  renderExecuteCardHtml,
} from "../src/mcp-gateway/execute-card-ui.ts";
import { CODEMODE_INSPECTOR_MIME, CODEMODE_INSPECTOR_URI } from "../src/mcp-gateway/inspector-ui.ts";
import { McpRegistry } from "../src/registry/sqlite-registry.ts";

const TEST_POLICY: PolicyConfig = {
  defaultAction: "allow",
  defaultRateLimitPerMin: 90,
  serverPolicies: {},
  toolPatternPolicies: [],
  toolOverrides: {},
};

test("renderExecuteCardHtml produces zero-bundle MCP App HTML with SEP-1865 tool-input, tool-result, size-changed, and XSS-safe DOM", () => {
  const html = renderExecuteCardHtml();
  assert.match(html, /^<!doctype html>/i);
  assert.match(html, /ui\/initialize/);
  assert.match(html, /2026-01-26/);
  assert.match(html, /ui\/notifications\/initialized/);
  assert.match(html, /ui\/notifications\/tool-input/);
  assert.match(html, /ui\/notifications\/tool-result/);
  assert.match(html, /ui\/notifications\/size-changed/);
  assert.match(html, /--color-background-primary/);
  assert.match(html, /textContent/);
  assert.match(html, /copyApproveBtn/, "must provide 1-click Copy approve command button");
  assert.match(html, /expandOutputBtn/, "must provide Expand/Collapse toggle for long outputs");
  assert.match(html, /summary-label::before/, "must provide visible disclosure chevron on summary");
  assert.match(html, /:focus-visible/, "must include accessible focus-visible ring");
  assert.doesNotMatch(html, /\.innerHTML\s*=/, "Execute card must never use innerHTML for untrusted tool data");

  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch && scriptMatch[1], "Execute card must contain an inline <script>");
  assert.doesNotThrow(
    () => new Function(scriptMatch[1]),
    "Execute card inline <script> must be syntactically valid JavaScript",
  );
  assert.match(
    scriptMatch[1],
    /msg\.id\s*===\s*initReqId\s*&&\s*msg\.result[\s\S]*?ui\/notifications\/initialized/,
    "SEP-1865 handshake must send ui/notifications/initialized only after ui/initialize result",
  );
});

test("MCP gateway exposes execute._meta.ui and serves ui://codemode/execute-card.html alongside inspector.html", async () => {
  const execTool = (CODEMODE_EXPOSED_TOOLS as ReadonlyArray<Record<string, any>>).find(
    (t) => t.name === "execute",
  );
  assert.equal(execTool?._meta?.ui?.resourceUri, CODEMODE_EXECUTE_CARD_URI);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "codemode-execcard-"));
  const enabledServers = new Set<string>(["fastsh"]);
  const registry = new McpRegistry(path.join(tmpDir, "reg.sqlite"));
  const connectionManager = new McpConnectionManager();
  const policyEngine = new PolicyEngine(registry.db, TEST_POLICY);
  const discovery = new CapabilityDiscoveryEngine(registry, () => enabledServers, (c) => policyEngine.evaluate(c).action);
  const router = new ExecutionRouter({
    registry,
    connectionManager,
    policyEngine,
    getEnabledServers: () => enabledServers,
    activeProfileName: () => "test",
  });
  const server = createCodeModeMcpServer({
    discovery,
    router,
    getWorkerdHost: async () => {
      throw new Error("not needed");
    },
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "execcard-client", version: "1.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  try {
    const toolsRes = await client.listTools();
    const listedExec = toolsRes.tools.find((t) => t.name === "execute") as Record<string, any> | undefined;
    assert.equal(listedExec?._meta?.ui?.resourceUri, CODEMODE_EXECUTE_CARD_URI);

    const resourcesRes = await client.listResources();
    const uris = resourcesRes.resources.map((r) => r.uri);
    assert.ok(uris.includes(CODEMODE_INSPECTOR_URI), "inspector.html must remain registered");
    assert.ok(uris.includes(CODEMODE_EXECUTE_CARD_URI), "execute-card.html must be registered");

    const readRes = await client.readResource({ uri: CODEMODE_EXECUTE_CARD_URI });
    assert.equal(readRes.contents.length, 1);
    assert.equal(readRes.contents[0].mimeType, CODEMODE_INSPECTOR_MIME);
    assert.match(String((readRes.contents[0] as { text?: string }).text ?? ""), /ui\/notifications\/tool-input/);
  } finally {
    await client.close();
    await server.close();
    await connectionManager.closeAll();
    registry.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
