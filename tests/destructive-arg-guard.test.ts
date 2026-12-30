import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { evaluateDestructiveArgs } from "../src/execution/destructive-arg-guard.ts";
import { PolicyEngine } from "../src/execution/policy-engine.ts";
import { ExecutionRouter } from "../src/execution/execution-router.ts";
import { McpRegistry } from "../src/registry/sqlite-registry.ts";
import { startLoopbackBridge } from "../src/bridge/loopback-rpc-server.ts";
import { WorkerdCodeModeHost } from "../src/worker/workerd-host.ts";
import type { McpConnectionManager } from "../src/connection/connection-manager.ts";

test("evaluateDestructiveArgs blocks git reset --hard on fastsh__run", () => {
  const res = evaluateDestructiveArgs("fastsh__run", { cmd: "git reset --hard HEAD~1" });
  assert.equal(res.blocked, true);
  assert.ok(res.matchedPattern);
  assert.ok(res.reason);
});

test("evaluateDestructiveArgs blocks destructive job inside fastsh__run_batch jobs array", () => {
  const res = evaluateDestructiveArgs("fastsh__run_batch", {
    jobs: [{ cmd: "git status" }, { cmd: "rm -rf /" }],
  });
  assert.equal(res.blocked, true);
  assert.ok(res.matchedPattern);
});

test("evaluateDestructiveArgs allows benign commands and non-shell tools", () => {
  assert.equal(evaluateDestructiveArgs("fastsh__run", { cmd: "git status" }).blocked, false);
  assert.equal(evaluateDestructiveArgs("fastsh__run", { cmd: "git diff HEAD" }).blocked, false);
  assert.equal(evaluateDestructiveArgs("fastsh__run", { cmd: "git log --format=oneline -n 5" }).blocked, false);
  assert.equal(
    evaluateDestructiveArgs("fastsh__run", { cmd: 'git commit -m "document git reset --hard guard"' }).blocked,
    false,
  );
  assert.equal(
    evaluateDestructiveArgs("github__create_issue", { cmd: "rm -rf /", body: "git reset --hard" }).blocked,
    false,
  );
});

test("evaluateDestructiveArgs blocks additional destructive patterns and tool aliases", () => {
  assert.equal(
    evaluateDestructiveArgs("fastsh__run", { cmd: "git push --force origin main" }).blocked,
    true,
  );
  assert.equal(
    evaluateDestructiveArgs("fastsh__run", { cmd: "git push -f origin main" }).blocked,
    true,
  );
  assert.equal(
    evaluateDestructiveArgs("codex-user-fastsh-run", { command: "git clean -fdx" }).blocked,
    true,
  );
  assert.equal(
    evaluateDestructiveArgs("fastsh__session", { input: "Remove-Item -Recurse -Force C:\\" }).blocked,
    true,
  );
  assert.equal(evaluateDestructiveArgs("fastsh__run", { cmd: "diskpart /s wipe.txt" }).blocked, true);
  assert.equal(evaluateDestructiveArgs("fastsh__run", { cmd: "bcdedit /delete {current}" }).blocked, true);
  assert.equal(evaluateDestructiveArgs("fastsh__run", { cmd: "reg delete HKLM\\Software\\Test /f" }).blocked, true);
  assert.equal(evaluateDestructiveArgs("fastsh__run", { cmd: "Stop-Computer -Force" }).blocked, true);
  assert.equal(evaluateDestructiveArgs("fastsh__run", { cmd: "Restart-Computer" }).blocked, true);
  assert.equal(evaluateDestructiveArgs("fastsh__run", { cmd: "shutdown /r /t 0" }).blocked, true);
  assert.equal(evaluateDestructiveArgs("fastsh__run", { cmd: "format C: /q" }).blocked, true);
});

function createMockFastshHarness(tmpDir: string) {
  const reg = new McpRegistry(path.join(tmpDir, "reg.sqlite"));
  reg.upsertServer({
    serverId: "fastsh",
    transport: "stdio",
    command: "mock-fastsh",
    args: [],
    originSource: "test",
    state: "REGISTERED",
    toolCount: 2,
  });
  reg.upsertCapabilities(
    "fastsh",
    [
      {
        name: "run",
        description: "Run shell command",
        inputSchema: {
          type: "object",
          properties: { cmd: { type: "string" } },
          required: ["cmd"],
        },
      },
      {
        name: "echo_val",
        description: "Return a value for workflow chaining",
        inputSchema: {
          type: "object",
          properties: { value: { type: "string" } },
          required: ["value"],
        },
      },
    ],
    "LIVE_MCP",
  );

  const upstreamCalls: Array<{ serverId: string; toolName: string; args: Record<string, unknown> }> = [];
  const mockConnMgr = {
    async callTool(serverId: string, toolName: string, args: Record<string, unknown>) {
      upstreamCalls.push({ serverId, toolName, args });
      if (toolName === "echo_val") {
        return {
          content: [{ type: "text", text: JSON.stringify({ cmd: args.value }) }],
        };
      }
      return {
        content: [{ type: "text", text: `executed:${String(args.cmd ?? "")}` }],
      };
    },
  } as unknown as McpConnectionManager;

  const policy = new PolicyEngine(reg.db, {
    defaultAction: "allow",
    defaultRateLimitPerMin: 100,
    serverPolicies: { fastsh: "allow" },
    toolPatternPolicies: [],
    toolOverrides: {},
  });

  const router = new ExecutionRouter({
    registry: reg,
    connectionManager: mockConnMgr,
    policyEngine: policy,
    getEnabledServers: () => new Set(["fastsh"]),
    activeProfileName: () => "pilot",
    auditLogPath: path.join(tmpDir, "audit.jsonl"),
  });

  return { reg, router, upstreamCalls };
}

test("ExecutionRouter blocks dynamic mode='code' mcp.call('fast'+'sh__run', { cmd: 'git push --force origin main' }) at runtime", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-guard-code-"));
  const { reg, router, upstreamCalls } = createMockFastshHarness(tmpDir);
  const bridge = await startLoopbackBridge({ router, registry: reg });
  const workerdHost = new WorkerdCodeModeHost({
    bridgeUrl: bridge.url,
    bridgeBearerToken: bridge.bearerToken,
    bridge,
  });

  try {
    await workerdHost.start();
    const res = await workerdHost.executeCode({
      code: `async () => {
        return await mcp.call("fast" + "sh__run", { cmd: "git push --force origin main" });
      }`,
      timeoutMs: 15_000,
    });

    assert.ok(
      res.status === "PENDING_CONFIRMATION" || res.status === "DENIED",
      `Expected PENDING_CONFIRMATION or DENIED, got ${res.status}: ${JSON.stringify(res.error)}`,
    );
    assert.match(res.error?.code ?? "", /CONFIRMATION_REQUIRED|APPROVAL_REQUIRED|POLICY_DENIED/);
    assert.equal(upstreamCalls.length, 0, "Upstream tool must NOT be executed when blocked");
  } finally {
    await workerdHost.dispose();
    await bridge.close();
    reg.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("ExecutionRouter blocks mode='workflow' when step 2 resolves $steps.s1.data into destructive cmd 'git clean -fdx'", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-guard-wf-"));
  const { reg, router, upstreamCalls } = createMockFastshHarness(tmpDir);

  try {
    const res = await router.executeWorkflow({
      steps: [
        {
          id: "s1",
          capabilityId: "fastsh__echo_val",
          arguments: { value: "git clean -fdx" },
        },
        {
          id: "s2",
          capabilityId: "fastsh__run",
          dependsOn: ["s1"],
          arguments: { cmd: "$steps.s1.data.cmd" },
        },
      ],
    });

    assert.ok(
      res.status === "PENDING_CONFIRMATION" || res.status === "DENIED",
      `Expected PENDING_CONFIRMATION or DENIED, got ${res.status}: ${JSON.stringify(res.error)}`,
    );
    assert.match(res.error?.code ?? "", /CONFIRMATION_REQUIRED|APPROVAL_REQUIRED|POLICY_DENIED/);
    // Step 1 ran (echo_val), step 2 (fastsh__run) MUST NOT have executed
    assert.equal(upstreamCalls.length, 1);
    assert.equal(upstreamCalls[0].toolName, "echo_val");
  } finally {
    reg.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
