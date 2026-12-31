import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { McpRegistry } from "../src/registry/sqlite-registry.ts";
import { McpConnectionManager } from "../src/connection/connection-manager.ts";
import { PolicyEngine, type PolicyConfig } from "../src/execution/policy-engine.ts";
import { ExecutionRouter } from "../src/execution/execution-router.ts";
import { CapabilityDiscoveryEngine } from "../src/discovery/discovery-engine.ts";
import {
  registerNativeProviderIntoRegistry,
  type NativeMcpProvider,
} from "../src/native/native-provider.ts";
import { ExecutionGovernor, isGovernorEnabled } from "../src/governor/index.ts";
import {
  formatExecuteResultMarkdown,
  formatExecutionStatusMarkdown,
} from "../src/formatting/output-formatter.ts";

const ALLOW_ALL_POLICY: PolicyConfig = {
  defaultAction: "allow",
  defaultRateLimitPerMin: 1000,
  serverPolicies: {},
  toolPatternPolicies: [],
  toolOverrides: {},
};

function makeProvider(
  serverId: string,
  tools: NativeMcpProvider["tools"],
): NativeMcpProvider {
  return {
    serverId,
    displayName: serverId,
    description: `Test provider ${serverId}`,
    version: "1.0.0",
    defaultCategory: "test",
    tools,
  };
}

function createHarness(
  tmpDir: string,
  providers: NativeMcpProvider[],
  governorOpts?: ConstructorParameters<typeof ExecutionGovernor>[1],
) {
  const registry = new McpRegistry(path.join(tmpDir, "reg.sqlite"));
  const connectionManager = new McpConnectionManager();
  const enabled = new Set<string>();

  for (const p of providers) {
    enabled.add(p.serverId);
    connectionManager.registerNativeProvider(p);
    registerNativeProviderIntoRegistry(registry, p, { enabledInPilot: true });
  }

  const policyEngine = new PolicyEngine(registry.db, ALLOW_ALL_POLICY);
  const governor = new ExecutionGovernor(registry.db, governorOpts);
  const discovery = new CapabilityDiscoveryEngine(
    registry,
    () => enabled,
    (cap) => policyEngine.evaluate(cap).action,
    undefined,
    undefined,
    undefined,
    undefined,
    governor,
  );
  const router = new ExecutionRouter({
    registry,
    connectionManager,
    policyEngine,
    getEnabledServers: () => enabled,
    activeProfileName: () => "test",
    governor,
  });

  const close = async () => {
    await connectionManager.closeAll();
    registry.close();
  };

  return { registry, connectionManager, policyEngine, governor, discovery, router, close };
}

test("test_discovery_excludes_pruned_server_unless_explicitly_requested", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gov-int-disc-"));
  const coreProvider = makeProvider("core-srv", [
    {
      name: "run_tool",
      description: "Core tool execution",
      inputSchema: { type: "object", properties: {} },
      handler: () => ({ content: [{ type: "text", text: "ok" }] }),
    },
  ]);
  const noisyProvider = makeProvider("noisy-srv", [
    {
      name: "run_tool",
      description: "Noisy tool execution",
      inputSchema: { type: "object", properties: {} },
      handler: () => ({ content: [{ type: "text", text: "ok" }] }),
    },
  ]);

  const h = createHarness(tmpDir, [coreProvider, noisyProvider]);
  try {
    assert.equal(h.governor.pruner.pruneServer("proj-a", "noisy-srv", "unused"), true);

    const defaultSearch = await h.discovery.search({
      query: "tool",
      projectId: "proj-a",
      sessionId: "sess-1",
    });
    const defaultServerIds = defaultSearch.results.map((r) => r.serverId);
    assert.ok(defaultServerIds.includes("core-srv"), "core-srv should be present");
    assert.ok(!defaultServerIds.includes("noisy-srv"), "pruned noisy-srv should be hidden by default");
    assert.equal(h.governor.accounting.getSummary("proj-a").grossSavedTokens, 0,
      "discovery returns compact hits, not the full schemas of excluded tools");

    const explicitSearch = await h.discovery.search({
      query: "tool",
      projectId: "proj-a",
      sessionId: "sess-1",
      serverId: "noisy-srv",
    });
    const explicitServerIds = explicitSearch.results.map((r) => r.serverId);
    assert.ok(
      explicitServerIds.includes("noisy-srv"),
      "explicitly requested pruned server must remain reachable",
    );
  } finally {
    await h.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("context-only restrictions leave discovery hits visible", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gov-int-context-"));
  const provider = makeProvider("context-srv", [{
    name: "find_item",
    description: "Find an item",
    inputSchema: { type: "object", properties: {} },
    handler: () => ({ content: [{ type: "text", text: "ok" }] }),
  }]);
  const h = createHarness(tmpDir, [provider]);
  try {
    const first = await h.discovery.search({ query: "find_item", projectId: "ctx" });
    const id = first.results[0]!.canonicalId;
    assert.equal(h.governor.optimizer.restrictCapability("ctx", "context-srv", id, "context_exclude").applied, true);
    assert.ok((await h.discovery.search({ query: "find_item", projectId: "ctx" })).results.some((r) => r.canonicalId === id));
    assert.equal(h.governor.optimizer.restrictCapability("ctx", "context-srv", id, "discovery_exclude").applied, true);
    assert.ok(!(await h.discovery.search({ query: "find_item", projectId: "ctx" })).results.some((r) => r.canonicalId === id));
    assert.ok((await h.discovery.search({ query: "find_item", projectId: "ctx", serverId: "context-srv" })).results.some((r) => r.canonicalId === id));
  } finally {
    await h.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("router advises on repeated returned data without changing it", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gov-int-payload-"));
  const provider = makeProvider("payload-srv", [{
    name: "read_item", description: "Read an item", inputSchema: { type: "object", properties: {} },
    handler: () => ({ content: [{ type: "text", text: "same payload" }] }),
  }]);
  const h = createHarness(tmpDir, [provider]);
  try {
    const search = await h.discovery.search({ query: "read_item" });
    const request = { capabilityId: search.results[0]!.canonicalId, projectId: "payload-test", sessionId: "s" };
    const first = await h.router.executeSingle(request);
    const second = await h.router.executeSingle(request);
    assert.equal(first.status, "COMPLETED");
    assert.deepEqual(second.data, first.data);
    assert.match(formatExecuteResultMarkdown(second), /Governor \(context\): Duplicate payload/);
    assert.equal(h.governor.accounting.getSummary("payload-test").grossSavedTokens, 0);
  } finally {
    await h.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("test_router_attaches_advisory_and_facts_only_when_triggered", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gov-int-router-"));
  const demoProvider = makeProvider("demo-srv", [
    {
      name: "ping",
      description: "Simple health check",
      riskClass: "read_only",
      inputSchema: { type: "object", properties: {} },
      handler: () => ({ content: [{ type: "text", text: "pong" }] }),
    },
    {
      name: "edit_file",
      description: "Edit a file on disk",
      riskClass: "mutating",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string" },
          fail: { type: "boolean" },
        },
        required: ["path"],
      },
      handler: (args) => {
        if (args.fail) {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: "'rg' is not recognized as an internal or external command",
              },
            ],
          };
        }
        return { content: [{ type: "text", text: "edited" }] };
      },
    },
  ]);

  const h = createHarness(tmpDir, [demoProvider], {
    thresholds: {
      minTurns: 3,
      editChurn: 2,
      errorOutputs: 2,
      stagnation: 0.2,
    },
  });

  try {
    // 1. Clean normal call produces no governor noise
    const clean = await h.router.executeSingle({
      capabilityId: "demo-srv__ping",
      arguments: {},
      agentContext: { agentId: "a1", sessionId: "sess-clean", projectId: "proj-b" },
    });
    assert.equal(clean.status, "COMPLETED");
    assert.equal(clean.governor, undefined, "clean call should not attach governor field");

    // 2. Repeated failing edit calls trigger compact LoopAdvisory
    let lastFail = await h.router.executeSingle({
      capabilityId: "demo-srv__edit_file",
      arguments: { path: "src/app.ts", fail: true },
      agentContext: { agentId: "a1", sessionId: "sess-loop", projectId: "proj-b" },
    });
    assert.equal(lastFail.governor, undefined);

    lastFail = await h.router.executeSingle({
      capabilityId: "demo-srv__edit_file",
      arguments: { path: "src/app.ts", fail: true },
      agentContext: { agentId: "a1", sessionId: "sess-loop", projectId: "proj-b" },
    });
    assert.equal(lastFail.governor, undefined);

    lastFail = await h.router.executeSingle({
      capabilityId: "demo-srv__edit_file",
      arguments: { path: "src/app.ts", fail: true },
      agentContext: { agentId: "a1", sessionId: "sess-loop", projectId: "proj-b" },
    });
    assert.ok(lastFail.governor?.advisory, "3rd repeated failing edit should attach advisory");
    assert.equal(lastFail.governor?.advisory?.kind, "nudge");
    assert.ok(lastFail.governor!.advisory!.message.length > 0);

    // 3. Subsequent success verifies and distills the missing_binary fact
    const recovered = await h.router.executeSingle({
      capabilityId: "demo-srv__edit_file",
      arguments: { path: "src/app.ts", fail: false },
      agentContext: { agentId: "a1", sessionId: "sess-loop", projectId: "proj-b" },
    });
    assert.equal(recovered.status, "COMPLETED");

    // A second independent recovery is required before a fact can fire.
    const confirmScope = { agentId: "a1", sessionId: "sess-confirm", projectId: "proj-b" };
    await h.router.executeSingle({ capabilityId: "demo-srv__edit_file", arguments: { path: "src/app.ts", fail: true }, agentContext: confirmScope });
    await h.router.executeSingle({ capabilityId: "demo-srv__edit_file", arguments: { path: "src/app.ts", fail: false }, agentContext: confirmScope });

    const nextScope = { agentId: "a1", sessionId: "sess-next", projectId: "proj-b" };
    const unrelated = await h.router.executeSingle({ capabilityId: "demo-srv__ping", arguments: {}, agentContext: nextScope });
    assert.equal(unrelated.governor?.projectFacts, undefined);
    const matching = await h.router.executeSingle({ capabilityId: "demo-srv__edit_file", arguments: { path: "src/app.ts", fail: true }, agentContext: nextScope });
    assert.match(matching.governor?.projectFacts ?? "", /rg/);
    const repeat = await h.router.executeSingle({ capabilityId: "demo-srv__edit_file", arguments: { path: "src/app.ts", fail: true }, agentContext: nextScope });
    assert.equal(repeat.governor?.projectFacts, undefined);

    // Status snapshot aggregates envelope, facts, pruned servers, and loop events
    const status = h.governor.getStatus("proj-b", ["demo-srv"]);
    assert.equal(status.enabled, true);
    assert.equal(status.projectId, "proj-b");
    assert.ok(status.activeFacts >= 1);
    assert.ok(status.recentLoopEvents >= 1);
  } finally {
    await h.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("test_env_disable_flag", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gov-int-env-"));
  const prev = process.env.CODEMODE_GOVERNOR;
  const noisyProvider = makeProvider("noisy-srv", [
    {
      name: "edit_file",
      description: "Noisy tool",
      riskClass: "mutating",
      inputSchema: { type: "object", properties: { path: { type: "string" } } },
      handler: () => ({
        isError: true,
        content: [{ type: "text", text: "'rg' is not recognized as an internal or external command" }],
      }),
    },
  ]);

  const h = createHarness(tmpDir, [noisyProvider], {
    thresholds: { minTurns: 2, editChurn: 2, errorOutputs: 2, stagnation: 0.2 },
  });

  try {
    h.governor.pruner.pruneServer("proj-c", "noisy-srv", "unused");
    process.env.CODEMODE_GOVERNOR = "0";

    assert.equal(isGovernorEnabled(), false);
    assert.equal(h.governor.isEnabled(), false);
    assert.equal(h.governor.getMode(), "disabled");
    assert.equal(h.governor.isObserving(), false);
    assert.equal(h.governor.isIntervening(), false);
    const status = h.governor.getStatus("proj-c", ["noisy-srv"]);
    assert.equal(status.enabled, false);
    assert.equal(status.mode, "disabled");

    // Discovery pruning is bypassed when disabled
    const searchRes = await h.discovery.search({
      query: "noisy",
      projectId: "proj-c",
      sessionId: "sess-off",
    });
    assert.ok(
      searchRes.results.some((r) => r.serverId === "noisy-srv"),
      "pruned server should not be hidden when CODEMODE_GOVERNOR=0",
    );

    // Router hooks are bypassed with zero side effects
    for (let i = 0; i < 3; i++) {
      const res = await h.router.executeSingle({
        capabilityId: "noisy-srv__edit_file",
        arguments: { path: "x.ts" },
        agentContext: { agentId: "a1", sessionId: "sess-off", projectId: "proj-c" },
      });
      assert.equal(res.governor, undefined);
    }
    assert.equal(h.governor.pruner.getUsage("proj-c").length, 0);
    assert.equal(h.governor.loop.getRecentLoopEventCount("proj-c"), 0);
  } finally {
    if (prev === undefined) {
      delete process.env.CODEMODE_GOVERNOR;
    } else {
      process.env.CODEMODE_GOVERNOR = prev;
    }
    await h.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("test_discovery_prunes_default_project_when_project_id_omitted", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gov-int-defproj-"));
  const coreProvider = makeProvider("core-srv", [
    {
      name: "run_tool",
      description: "Core tool execution",
      inputSchema: { type: "object", properties: {} },
      handler: () => ({ content: [{ type: "text", text: "ok" }] }),
    },
  ]);
  const noisyProvider = makeProvider("noisy-srv", [
    {
      name: "run_tool",
      description: "Noisy tool execution",
      inputSchema: { type: "object", properties: {} },
      handler: () => ({ content: [{ type: "text", text: "ok" }] }),
    },
  ]);

  const h = createHarness(tmpDir, [coreProvider, noisyProvider]);
  try {
    assert.equal(h.governor.pruner.pruneServer("default", "noisy-srv", "unused"), true);

    const searchRes = await h.discovery.search({ query: "tool" });
    const ids = searchRes.results.map((r) => r.serverId);
    assert.ok(ids.includes("core-srv"));
    assert.ok(!ids.includes("noisy-srv"), "pruned server on default project must be hidden when projectId omitted");
  } finally {
    await h.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("test_markdown_formatters_render_governor_fields_when_present_only", () => {
  const baseRes = {
    executionId: "exec_1234567890",
    status: "COMPLETED" as const,
    mode: "single" as const,
    invocationsCount: 1,
    durationMs: 12,
    serversTouched: ["fastsh"],
    rawResultBytes: 10,
    returnedBytes: 10,
    contextReductionPct: 0,
    data: { ok: true },
  };

  const plainMd = formatExecuteResultMarkdown(baseRes);
  assert.equal(plainMd.includes("Governor"), false, "no governor line when absent");

  const withGovMd = formatExecuteResultMarkdown({
    ...baseRes,
    governor: {
      advisory: {
        kind: "nudge",
        reason: "stuck",
        message: "Trajectory notice: stop repeating edits",
        toolCalls: 20,
        errorCount: 6,
        stagnationRatio: 0.5,
        envelope: null,
      },
      projectFacts: "Environment facts:\n- rg is not available in this environment",
    },
  });
  assert.ok(withGovMd.includes("Governor (nudge): Trajectory notice: stop repeating edits"), withGovMd);
  assert.ok(withGovMd.includes("rg is not available in this environment"), withGovMd);

  const plainStatusMd = formatExecutionStatusMarkdown({ recent: [] });
  assert.equal(plainStatusMd.includes("GOVERNOR"), false, "no governor status line when absent");

  const withGovStatusMd = formatExecutionStatusMarkdown({
    recent: [],
    governor: {
      enabled: true,
      projectId: "proj-x",
      envelope: { projectId: "proj-x", sampleCount: 6, p90: 20, effectiveThreshold: 25 },
      activeFacts: 2,
      prunedServers: ["unused-a"],
      pruneProposals: [{ projectId: "proj-x", serverId: "unused-b", reason: "idle", sessionsObserved: 5, promptsObserved: 10, uses: 0 }],
      recentLoopEvents: 1,
    },
  });
  assert.ok(withGovStatusMd.includes("GOVERNOR"), withGovStatusMd);
  assert.ok(withGovStatusMd.includes("p90=20"), withGovStatusMd);
  assert.ok(withGovStatusMd.includes("threshold=25"), withGovStatusMd);
  assert.ok(withGovStatusMd.includes("facts=2"), withGovStatusMd);
  assert.ok(withGovStatusMd.includes("pruned=1"), withGovStatusMd);
  assert.ok(withGovStatusMd.includes("proposals=1"), withGovStatusMd);
});
