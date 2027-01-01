import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { McpRegistry } from "../src/registry/sqlite-registry.ts";
import { PolicyEngine } from "../src/execution/policy-engine.ts";
import { ExecutionRouter } from "../src/execution/execution-router.ts";
import { ExecutionGovernor } from "../src/governor/index.ts";
import type { McpConnectionManager } from "../src/connection/connection-manager.ts";

function makeHarness(
  handler: (serverId: string, toolName: string, args: Record<string, unknown>) => { isError?: boolean; content: Array<{ type: "text"; text: string }> },
  governorOpts?: ConstructorParameters<typeof ExecutionGovernor>[1],
) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gov-sys-"));
  const registry = new McpRegistry(path.join(dir, "registry.sqlite"));
  const register = (serverId: string, toolName: string, riskClass: "read_only" | "mutating") => {
    registry.upsertServer({
      serverId,
      transport: "stdio",
      originSource: "test",
      state: "CONNECTED",
      toolCount: 1,
    });
    registry.upsertCapabilities(
      serverId,
      [
        {
          name: toolName,
          description: `${serverId} ${toolName}`,
          inputSchema: { type: "object", properties: { cmd: { type: "string" }, path: { type: "string" } } },
        },
      ],
      "LIVE_MCP",
      { enrichment: { riskClass, policyAction: "allow", enabledInPilot: true } },
    );
  };
  register("fastsh", "run", "mutating");
  register("codeops", "edit_file", "mutating");

  const governor = new ExecutionGovernor(registry.db, governorOpts);
  const policyEngine = new PolicyEngine(registry.db, {
    defaultAction: "allow",
    defaultRateLimitPerMin: 1000,
    serverPolicies: {},
    toolPatternPolicies: [],
    toolOverrides: {},
  });
  const connMgr = {
    callTool: async (s: string, t: string, a: Record<string, unknown>) => handler(s, t, a),
  } as unknown as McpConnectionManager;
  const router = new ExecutionRouter({
    registry,
    connectionManager: connMgr,
    policyEngine,
    getEnabledServers: () => new Set(["fastsh", "codeops"]),
    activeProfileName: () => "test",
    governor,
  });

  return {
    router,
    governor,
    cleanup: () => {
      registry.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("G1: fastsh__run with riskClass=mutating is not misclassified as edit_churn", async () => {
  const h = makeHarness(
    () => ({ isError: true, content: [{ type: "text", text: "exit 1: command failed" }] }),
    { thresholds: { minTurns: 3, editChurn: 2, errorOutputs: 2, stagnation: 0.2 } },
  );
  try {
    const advisories: string[] = [];
    for (let i = 0; i < 4; i++) {
      const res = await h.router.executeSingle({
        capabilityId: "fastsh__run",
        arguments: { cmd: `echo fail_${i}` },
        agentContext: { agentId: "a1", sessionId: "s-shell", projectId: "p-shell" },
      });
      if (res.governor?.advisory?.message) {
        advisories.push(res.governor.advisory.message);
      }
    }
    for (const msg of advisories) {
      assert.doesNotMatch(msg, /edit_churn|repeated edits/i, `shell command misclassified as edit: ${msg}`);
    }
  } finally {
    h.cleanup();
  }
});

test("G2: ExecutionGovernor applies opts.thresholds to v2 guard and never emits duplicate v1+v2 nudges", async () => {
  const h = makeHarness(
    () => ({ isError: true, content: [{ type: "text", text: "SyntaxError: bad edit" }] }),
    { thresholds: { minTurns: 3, editChurn: 2, errorOutputs: 2, stagnation: 0.2, maxNudges: 1 } },
  );
  try {
    const nudges: string[] = [];
    for (let i = 0; i < 6; i++) {
      const res = await h.router.executeSingle({
        capabilityId: "codeops__edit_file",
        arguments: { path: "src/app.ts" },
        agentContext: { agentId: "a1", sessionId: "s-dup", projectId: "p-dup" },
      });
      if (res.governor?.advisory?.kind === "nudge") {
        nudges.push(res.governor.advisory.message);
      }
    }
    assert.equal(nudges.length, 1, `expected exactly 1 nudge (maxNudges=1), got ${nudges.length}: ${JSON.stringify(nudges)}`);
    assert.match(nudges[0]!, /Execution guard nudge/, `expected v2 ExecutionGuard nudge, got: ${nudges[0]}`);
  } finally {
    h.cleanup();
  }
});

test("G3: returned payload accounting runs under default scope when projectId/sessionId omitted", async () => {
  const h = makeHarness(() => ({
    content: [{ type: "text", text: "hello world payload ".repeat(10) }],
  }));
  try {
    const res = await h.router.executeSingle({
      capabilityId: "fastsh__run",
      arguments: { cmd: "echo ok" },
    });
    assert.equal(res.status, "COMPLETED");
    const summary = h.governor.accounting.getSummary("default");
    assert.ok(summary.baselineTokens > 0, `expected baselineTokens > 0 for default scope, got ${summary.baselineTokens}`);
  } finally {
    h.cleanup();
  }
});
