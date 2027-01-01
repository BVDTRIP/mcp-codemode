import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { stripTypeScriptForSandbox } from "../src/worker/workerd-host.ts";
import { analyzeSandboxCode } from "../src/security/ast-preflight.ts";
import { McpRegistry } from "../src/registry/sqlite-registry.ts";
import { PolicyEngine } from "../src/execution/policy-engine.ts";
import { ExecutionRouter } from "../src/execution/execution-router.ts";
import { AgentCoordinator } from "../src/orchestration/agent-coordinator.ts";
import type { McpConnectionManager } from "../src/connection/connection-manager.ts";

function makeTempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cm-rel-"));
  const registry = new McpRegistry(path.join(dir, "registry.sqlite"));
  return {
    registry,
    cleanup: () => {
      registry.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("stripTypeScriptForSandbox accepts documented anonymous async function() syntax", async () => {
  const code = `async function() {\n  const x: number = 40 + 2;\n  return x;\n}`;
  const { js } = await stripTypeScriptForSandbox(code);
  const ast = analyzeSandboxCode(js);
  assert.equal(ast.ok, true, `expected AST preflight ok, got: ${ast.violations.join("; ")}`);
  const fn = new Function(`return (${js});`)();
  assert.equal(await fn(), 42);
});

test("fastsh__run concurrent calls do not serialize on a global fastsh:run write lock and honor args.timeout_ms", async () => {
  const { registry, cleanup } = makeTempDb();
  const prevP8 = process.env.CODEMODE_ENABLE_P8;
  process.env.CODEMODE_ENABLE_P8 = "true";
  try {
    registry.upsertServer({
      serverId: "fastsh",
      transport: "stdio",
      originSource: "test",
      state: "CONNECTED",
      toolCount: 1,
    });
    registry.upsertCapabilities(
      "fastsh",
      [
        {
          name: "run",
          description: "Run shell command",
          inputSchema: {
            type: "object",
            properties: { cmd: { type: "string" }, timeout_ms: { type: "number" } },
            required: ["cmd"],
          },
        },
      ],
      "LIVE_MCP",
      {
        enrichment: {
          category: "shell-and-files",
          riskClass: "mutating",
          policyAction: "allow",
          timeoutMs: 30000,
          enabledInPilot: true,
        },
      },
    );

    const coordinator = new AgentCoordinator({
      db: registry.db,
      defaultWriteLockWaitTimeoutMs: 120,
    });

    let active = 0;
    let maxActive = 0;
    let observedTimeoutMs = 0;
    const connMgr = {
      callTool: async (_s: string, _t: string, _a: Record<string, unknown>, timeoutMs?: number) => {
        observedTimeoutMs = timeoutMs ?? 0;
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise((r) => setTimeout(r, 200));
        active -= 1;
        return { content: [{ type: "text", text: "ok" }] };
      },
    } as unknown as McpConnectionManager;

    const policyEngine = new PolicyEngine(registry.db, {
      defaultAction: "allow",
      defaultRateLimitPerMin: 1000,
      serverPolicies: {},
      toolPatternPolicies: [],
      toolOverrides: {},
    });

    const router = new ExecutionRouter({
      registry,
      connectionManager: connMgr,
      policyEngine,
      getEnabledServers: () => new Set(["fastsh"]),
      activeProfileName: () => "test",
      agentCoordinator: coordinator,
    });

    const [r1, r2] = await Promise.all([
      router.executeSingle({
        capabilityId: "fastsh__run",
        arguments: { cmd: "echo 1", timeout_ms: 90000 },
        agentContext: { agentId: "a1", sessionId: "s1", projectId: "p1" },
      }),
      router.executeSingle({
        capabilityId: "fastsh__run",
        arguments: { cmd: "echo 2", timeout_ms: 90000 },
        agentContext: { agentId: "a2", sessionId: "s2", projectId: "p1" },
      }),
    ]);

    assert.equal(r1.status, "COMPLETED", `r1 failed: ${r1.error?.message}`);
    assert.equal(r2.status, "COMPLETED", `r2 failed: ${r2.error?.message}`);
    assert.equal(maxActive, 2, "concurrent fastsh__run calls must run in parallel without 10s lock contention");
    assert.ok(observedTimeoutMs >= 90000, `expected timeout >= 90000ms when args.timeout_ms=90000, got ${observedTimeoutMs}`);
  } finally {
    if (prevP8 === undefined) delete process.env.CODEMODE_ENABLE_P8;
    else process.env.CODEMODE_ENABLE_P8 = prevP8;
    cleanup();
  }
});
