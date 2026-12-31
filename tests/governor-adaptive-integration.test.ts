import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { startLoopbackBridge } from "../src/bridge/loopback-rpc-server.ts";
import { McpConnectionManager } from "../src/connection/connection-manager.ts";
import { ExecutionRouter } from "../src/execution/execution-router.ts";
import { PolicyEngine } from "../src/execution/policy-engine.ts";
import { ExecutionGovernor, type GovernorMode, type GovernorObservationEvent } from "../src/governor/index.ts";
import { registerNativeProviderIntoRegistry, type NativeMcpProvider } from "../src/native/native-provider.ts";
import { McpRegistry } from "../src/registry/sqlite-registry.ts";
import { WorkerdCodeModeHost } from "../src/worker/workerd-host.ts";

const scope = { projectId: "adaptive-project", sessionId: "adaptive-session" };
const provider: NativeMcpProvider = {
  serverId: "adaptive",
  displayName: "Adaptive test",
  description: "Test the governor against repeat calls",
  version: "1.0.0",
  defaultCategory: "test",
  tools: [{
    name: "echo",
    description: "Echo a message",
    inputSchema: { type: "object", properties: { message: { type: "string" } } },
    handler: (args) => {
      if (args.message === "throw") throw new Error("Test upstream failure");
      return { content: [{ type: "text", text: String(args.message ?? "ok") }] };
    },
  }],
};
const capabilityId = "adaptive__echo";

function setup(t: TestContext, mode: GovernorMode = "active") {
  const registry = new McpRegistry(":memory:");
  const connectionManager = new McpConnectionManager();
  t.after(async () => { await connectionManager.closeAll(); registry.close(); });
  connectionManager.registerNativeProvider(provider);
  registerNativeProviderIntoRegistry(registry, provider, { enabledInPilot: true });
  const governor = new ExecutionGovernor(registry.db, { config: { mode } });
  const router = new ExecutionRouter({
    registry,
    connectionManager,
    policyEngine: new PolicyEngine(registry.db, {
      defaultAction: "allow", defaultRateLimitPerMin: 100, serverPolicies: {},
      toolPatternPolicies: [], toolOverrides: {},
    }),
    getEnabledServers: () => new Set([provider.serverId]),
    activeProfileName: () => "test",
    governor,
  });
  const assertObservations = (executionId: string, executionMode: "single" | "workflow" | "code", count: number) => {
    const events = governor.ingestor.getObservedEvents(scope.projectId);
    assert.equal(events.length, count);
    assert.equal(new Set(events.map((e) => e.eventId)).size, count);
    assert.ok(events.every((e) => e.taskId === executionId && e.executionMode === executionMode && e.sessionId === scope.sessionId));
    assert.ok(events.every((e) => e.turnId === undefined && e.observationMode === "partial"));
    assert.equal(governor.ingestor.getObservedEvents("default").length, 0);
    const ledger = registry.db.prepare("SELECT COUNT(*) AS count FROM governor_accounting_ledger WHERE project_id = ? AND event_kind = ?")
      .get(scope.projectId, "tool_invocation");
    assert.equal(ledger?.count, count);
    const usage = registry.db.prepare("SELECT uses FROM governor_server_usage WHERE project_id = ? AND server_id = ?")
      .get(scope.projectId, provider.serverId);
    assert.equal(usage?.uses, count);
  };
  return { registry, governor, router, assertObservations };
}

for (const dag of [true, false]) {
  test(`workflow (DAG=${dag}) groups each invocation and exposes the adaptive guard advisory`, async (t) => {
    const original = process.env.CODEMODE_ENABLE_P6;
    process.env.CODEMODE_ENABLE_P6 = dag ? "1" : "0";
    t.after(() => {
      if (original === undefined) delete process.env.CODEMODE_ENABLE_P6;
      else process.env.CODEMODE_ENABLE_P6 = original;
    });
    const { router, assertObservations } = setup(t);
    const result = await router.executeWorkflow({
      ...scope,
      steps: ["first", "second", "third", "fourth"].map((id) => ({ id, capabilityId, arguments: { message: "repeat" } })),
    });
    assert.equal(result.status, "COMPLETED");
    assert.equal(result.governor?.advisory?.kind, "nudge");
    assert.match(result.governor?.advisory?.reason ?? "", /^read_retry/);
    assertObservations(result.executionId, "workflow", 4);
  });
}

test("repeated Workerd calls retain the host scope and group under the code execution", async (t) => {
  const { router, registry, governor, assertObservations } = setup(t);
  const bridge = await startLoopbackBridge({ router, registry });
  const host = new WorkerdCodeModeHost({ bridgeUrl: bridge.url, bridgeBearerToken: bridge.bearerToken, bridge });
  t.after(async () => { await host.dispose(); await bridge.close(); });
  const result = await router.executeCode({
    ...scope,
    agentContext: { agentId: "adaptive-agent", projectId: "agent-project", sessionId: "agent-session" },
    code: `async () => {
      const results = await Promise.all([
        mcp.adaptive.echo({ message: "repeat" }),
        mcp.adaptive.echo({ message: "repeat" }),
        mcp.adaptive.echo({ message: "repeat" }),
        mcp.adaptive.echo({ message: "repeat" }),
      ]);
      return results.every((r) => r.ok);
    }`,
  }, async () => host);
  assert.equal(result.status, "COMPLETED", result.error?.message);
  assert.equal(result.invocationsCount, 4);
  assert.equal(result.data, true);
  assert.match(result.governor?.advisory?.reason ?? "", /^read_retry/);
  assertObservations(result.executionId, "code", 4);
  assert.ok(governor.ingestor.getObservedEvents(scope.projectId).every((e) => e.agentId === "adaptive-agent"));
});

test("loopback batch groups successful and failed calls under the outer code execution", async (t) => {
  const { router, registry, governor, assertObservations } = setup(t);
  const bridge = await startLoopbackBridge({ router, registry });
  t.after(() => bridge.close());
  bridge.setRunGovernorContext?.("batch-parent", scope);
  const response = await fetch(`${bridge.url}/rpc/batch`, {
    method: "POST",
    headers: { authorization: `Bearer ${bridge.bearerToken}`, "content-type": "application/json" },
    body: JSON.stringify({
      executionId: "batch-parent",
      approvalExecutionId: "child-approval",
      calls: ["ok", "throw", "ok"].map((message) => ({ canonicalId: capabilityId, args: { message } })),
    }),
  });
  assert.equal(response.status, 200);
  const body = await response.json() as { results: Array<{ ok: boolean }> };
  assert.deepEqual(body.results.map((result) => result.ok), [true, false, true]);
  assertObservations("batch-parent", "code", 3);
  assert.equal(governor.ingestor.getObservedEvents(scope.projectId).filter((event) => !event.ok).length, 1);
});

test("observe-only records single invocations without attachments", async (t) => {
  const { governor, router, assertObservations } = setup(t, "observe_only");
  assert.equal(governor.optimizer.restrictCapability(scope.projectId, provider.serverId, capabilityId, "discovery_exclude").applied, true);
  const legacyInvocation = t.mock.method(governor.loop, "recordInvocation", () => { throw new Error("must not intervene"); });
  for (let i = 0; i < 4; i++) {
    const result = await router.executeSingle({ ...scope, capabilityId, parentExecutionId: "outer" });
    assert.equal(result.status, "COMPLETED");
    assert.equal(result.governor, undefined);
  }
  assert.equal(legacyInvocation.mock.callCount(), 0);
  assert.equal(governor.optimizer.getExcludedCapabilities(scope.projectId).has(capabilityId), true);
  assertObservations("outer", "single", 4);
});

test("duplicate deliveries do not increment adaptive counters", (t) => {
  const { governor, assertObservations } = setup(t);
  const event: GovernorObservationEvent = {
    eventId: "event", taskId: "parent", hostId: "codemode", observationMode: "partial",
    ...scope, executionMode: "single", capabilityId, serverId: provider.serverId, ok: true,
  };
  governor.observeToolInvocation(event);
  governor.observeToolInvocation(event);
  assertObservations("parent", "single", 1);
});

test("governor observer failures leave successful tool results intact", async (t) => {
  const { governor, router } = setup(t);
  t.mock.method(governor, "observeToolInvocation", () => { throw new Error("governor failed"); });
  const result = await router.executeSingle({ ...scope, capabilityId });
  assert.equal(result.status, "COMPLETED");
  assert.equal(result.data, "ok");
});
