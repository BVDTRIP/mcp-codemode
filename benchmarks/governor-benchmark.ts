import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { DatabaseSync } from "node:sqlite";

import { CapabilityDiscoveryEngine } from "../src/discovery/discovery-engine.ts";
import { McpRegistry } from "../src/registry/sqlite-registry.ts";

import {
  CapabilityPruner,
  ExecutionGovernor,
  FactDistiller,
  LoopGovernor,
  estimateTokens,
  type GovernorObservationEvent,
} from "../src/governor/index.ts";

const projectId = "benchmark";
const variants = ["baseline_no_governor", "governor_v1", "adaptive_governor_v2"] as const;
type Variant = (typeof variants)[number];
type Call = Pick<GovernorObservationEvent, "ok" | "isEdit" | "target" | "errorText" | "argsHash">
  & { capabilityId: string; payload: string };
interface Turn {
  sessionId: string;
  calls: Call[];
  stuck?: true;
}
const inventory = Array.from({ length: 12 }, (_, i) => {
  const serverId = `fixture${i}`;
  const capabilityId = `${serverId}__inspect`;
  const schema = JSON.stringify({
    name: capabilityId,
    description: "Read only fixture review and summary. ".repeat(12),
    inputSchema: { type: "object", properties: { path: { type: "string" } } },
  });
  return { serverId, capabilityId, schemaTokensEst: estimateTokens(schema).tokens };
});
const inspect = (index: number) => inventory[index]!.capabilityId;
const productive = (count: number, servers: number): Call[] => Array.from({ length: count }, (_, i) => ({
  capabilityId: inspect(i % servers),
  ok: true,
  argsHash: `input-${i}`,
  payload: JSON.stringify({ path: `src/fixture-${i}.ts`, checks: ["compiled", "unit tests passed"] }),
}));
function retries(count: number, isEdit: boolean): Call[] {
  const errorText = isEdit ? "SyntaxError: unexpected token" : "command not found: bench_read";
  return Array.from({ length: count }, () => ({
    capabilityId: isEdit ? "codeops__edit_file" : "fastsh__run",
    ok: false,
    isEdit,
    target: isEdit ? "src/fixture.ts" : "bench_read",
    argsHash: "identical-retry",
    errorText,
    payload: JSON.stringify({ error: errorText }),
  }));
}
function multiSession(): Turn[] {
  // Two confirmations across sessions for one fact. Separate failures are followed by unrelated successes.
  const linked = { capabilityId: inspect(4), target: "bench_missing" };
  const unrelated = { capabilityId: inspect(5), target: "bench_unrelated" };
  const failure = (call: typeof linked): Call => ({
    ...call,
    ok: false,
    errorText: `command not found: ${call.target}`,
    payload: `command not found: ${call.target}`,
  });
  const repeat = { capabilityId: inspect(0), ok: true, payload: JSON.stringify({ checks: "verified entry for source file; ".repeat(90) }) };
  return Array.from({ length: 32 }, (_, i) => ({
    sessionId: `session-${Math.floor(i / 4)}`,
    calls: [
      ...productive(4, 4),
      ...(i % 4 === 0 && i < 8 ? [failure(linked), { ...linked, ok: true, payload: "recovery on the same target" }] : []),
      failure(unrelated),
      { capabilityId: inspect(0), target: "different-target", ok: true, payload: "unrelated operation succeeded" },
      repeat,
    ],
  }));
}
const workloads: Record<string, Turn[]> = {
  simple_productive_turn: [{ sessionId: "s0", calls: productive(8, 3) }],
  complex_productive_turn: [{ sessionId: "s0", calls: productive(28, 6) }],
  edit_churn_failure_loop: [{ sessionId: "s0", calls: retries(26, true), stuck: true }],
  read_retry_shell_loop: [{ sessionId: "s0", calls: retries(12, false), stuck: true }],
  multi_session_discovery_and_experience: multiSession(),
};

// v1's three original components, independently instantiated in an unmigrated database.
// This adapter replays the component calls, not the historical daemon/host wrapper.
function legacy(db: DatabaseSync) {
  return { loop: new LoopGovernor(db), facts: new FactDistiller(db), pruner: new CapabilityPruner(db) };
}
function replay(variant: Variant, turns: Turn[]) {
  const db = variant === "baseline_no_governor" ? undefined : new DatabaseSync(":memory:");
  try {
    const v1 = variant === "governor_v1" ? legacy(db!) : undefined;
    const v2 = variant === "adaptive_governor_v2"
      ? new ExecutionGovernor(db!, { config: { mode: "active", judge: { enabled: false, maxCostUsdPerSession: 0, minIntervalCalls: 5 } } })
      : undefined;
    const result = {
      callsReplayed: 0,
      payloadBytesReplayed: 0,
      estimatedPayloadTokens: 0,
      estimatedRuntimeTextTokens: 0,
      loopSignals: 0,
      signaledStuckTurns: 0,
      signaledNonStuckTurns: 0,
      duplicatePayloadSignals: 0,
      firstSignalAtCall: null as number | null,
      potentialUnnecessaryRetryCalls: 0,
      estimatedPotentialRetryPayloadTokens: 0,
      activeFactCount: 0,
      activeLinkedFact: false,
      activeUnrelatedFact: false,
      proposedRestrictions: 0,
    };
    const addRuntimeText = (text?: string) => {
      if (text) result.estimatedRuntimeTextTokens += estimateTokens(text).tokens;
    };
    // Keep result aggregation identical across variants. Time replay, not process startup or fixture generation.
    const start = performance.now();
    turns.forEach(({ sessionId, calls, stuck }, turnIndex) => {
      const turnId = `turn-${turnIndex}`;
      let firstSignal = -1;
      v1?.pruner.recordSessionPrompt(projectId, sessionId);
      v2?.optimizer.recordSessionPrompt(projectId, sessionId);
      calls.forEach(({ payload, ...call }, i) => {
        const serverId = call.capabilityId.split("__")[0]!;
        let advisory: string | undefined;
        result.callsReplayed++;
        const bytesOut = Buffer.byteLength(payload);
        result.payloadBytesReplayed += bytesOut;
        result.estimatedPayloadTokens += estimateTokens(payload).tokens;
        if (v1) {
          v1.pruner.recordServerUse(projectId, sessionId, serverId, call.capabilityId);
          v1.facts.observeInvocation({ projectId, sessionId, ...call, commandOrTarget: call.target });
          advisory = v1.loop.recordInvocation({ projectId, sessionId, turnId, ...call, errorSignature: call.errorText })?.message;
          addRuntimeText(v1.facts.consumeSessionInjection(projectId, sessionId));
        }
        if (v2) {
          advisory = v2.observeToolInvocation({
            ...call, projectId, sessionId, turnId, serverId,
            eventId: `${turnId}-${i}`, hostId: "generic", observationMode: "full", agentId: "benchmark",
            executionMode: "single", bytesOut,
          }).advisory?.message;
          const context = v2.context.analyzePayload({ projectId, sessionId, capabilityId: call.capabilityId, payloadText: payload });
          if (context.isDuplicatePayload) result.duplicatePayloadSignals++;
          addRuntimeText(context.advisory);
        }
        if (advisory) {
          result.loopSignals++;
          addRuntimeText(advisory);
          if (firstSignal === -1) firstSignal = i;
        }
      });
      if (firstSignal !== -1) {
        result.firstSignalAtCall ??= firstSignal + 1;
        if (stuck) {
          result.signaledStuckTurns++;
          // Counterfactual upper bound: a caller follows the first signal immediately.
          // Only the explicitly labeled identical failing retry fixtures are eligible.
          const tail = calls.slice(firstSignal + 1);
          result.potentialUnnecessaryRetryCalls += tail.length;
          result.estimatedPotentialRetryPayloadTokens += tail.reduce((sum, { payload }) => sum + estimateTokens(payload).tokens, 0);
        } else {
          result.signaledNonStuckTurns++;
        }
      }
      v1?.loop.completeTurn(projectId, sessionId, !stuck, turnId);
      v2?.guard.completeTurn(projectId, sessionId, !stuck, turnId, "benchmark");
    });
    const facts = v1?.facts.getProjectFacts(projectId) ?? v2?.experience.listFacts(projectId) ?? [];
    result.activeFactCount = facts.length;
    result.activeLinkedFact = facts.some(({ factText }) => factText.includes("bench_missing"));
    result.activeUnrelatedFact = facts.some(({ factText }) => factText.includes("bench_unrelated"));
    const legacyProposals = v1?.pruner.computeProposals(projectId, inventory.map(({ serverId }) => serverId)) ?? [];
    const adaptiveProposals = v2?.optimizer.computeProposals({ projectId, candidates: inventory }) ?? [];
    result.proposedRestrictions = legacyProposals.length + adaptiveProposals.length;
    return { result, replayMs: performance.now() - start };
  } finally {
    db?.close();
  }
}

const iterations = 5;
const results = Object.entries(workloads).flatMap(([workload, turns]) => {
  // Warm up each variant, then rotate order between measured passes.
  const expected = variants.map((variant) => replay(variant, turns).result);
  for (const result of expected) {
    assert.equal(result.callsReplayed, expected[0]!.callsReplayed);
    assert.equal(result.payloadBytesReplayed, expected[0]!.payloadBytesReplayed);
    assert.equal(result.estimatedPayloadTokens, expected[0]!.estimatedPayloadTokens);
  }
  const times = variants.map(() => [] as number[]);
  for (let it = 0; it < iterations; it++) {
    for (let offset = 0; offset < variants.length; offset++) {
      const index = (it + offset) % variants.length;
      const run = replay(variants[index]!, turns);
      assert.deepEqual(run.result, expected[index], `${workload}/${variants[index]} must replay deterministically`);
      times[index]!.push(run.replayMs);
    }
  }
  return variants.map((variant, i) => ({
    workload, variant, ...expected[i]!,
    medianReplayMs: Number(times[i]!.sort((a, b) => a - b)[Math.floor(iterations / 2)]!.toFixed(3)),
  }));
});

async function probeCompactDiscovery() {
  const registry = new McpRegistry(":memory:");
  try {
    const serverIds = new Set(inventory.map(({ serverId }) => serverId));
    for (const serverId of serverIds) {
      registry.upsertServer({ serverId, transport: "stdio", originSource: "benchmark", state: "REGISTERED", toolCount: 1 });
      registry.upsertCapabilities(serverId, [{
        name: "inspect",
        description: "Inspect a benchmark fixture by source path.",
        inputSchema: { type: "object", properties: { path: { type: "string" } } },
      }], "LIVE_MCP");
    }
    const governor = new ExecutionGovernor(registry.db, { config: { mode: "active" } });
    const makeDiscovery = (active?: ExecutionGovernor) => new CapabilityDiscoveryEngine(
      registry, () => serverIds, undefined, undefined, undefined, undefined, undefined, active,
    );
    const query = { projectId, sessionId: "compact-probe", query: "inspect", limit: 12 };
    const compact = async (engine: CapabilityDiscoveryEngine, scope?: string) => {
      const output = await engine.search({ ...query, ...(scope ? { serverId: scope } : {}) });
      const serialized = JSON.stringify(output);
      return { returned: output.returned, bytes: Buffer.byteLength(serialized), estimatedTokens: estimateTokens(serialized).tokens };
    };
    const baseline = await compact(makeDiscovery());
    const adaptive = makeDiscovery(governor);
    const unchanged = await compact(adaptive);
    const { serverId, capabilityId } = inventory.at(-1)!;
    assert.equal(governor.optimizer.restrictCapability(projectId, serverId, capabilityId, "context_exclude").applied, true);
    const contextOnly = await compact(adaptive);
    assert.equal(governor.optimizer.restrictCapability(projectId, serverId, capabilityId, "discovery_exclude").applied, true);
    const discoveryExclude = await compact(adaptive);
    const scopedBaseline = await compact(makeDiscovery(), serverId);
    const explicitServer = await compact(adaptive, serverId);
    assert.equal(baseline.returned, inventory.length);
    assert.deepEqual(unchanged, baseline);
    assert.deepEqual(contextOnly, baseline);
    assert.equal(discoveryExclude.returned, baseline.returned - 1);
    assert.ok(discoveryExclude.bytes < baseline.bytes);
    assert.equal(explicitServer.returned, 1);
    assert.deepEqual(explicitServer, scopedBaseline);
    return { baseline, unchanged, contextOnly, discoveryExclude, explicitServer, scopedBaseline };
  } finally {
    registry.close();
  }
}

const compactDiscovery = await probeCompactDiscovery();
const row = (workload: string, variant: Variant) => results.find((result) => result.workload === workload && result.variant === variant)!;
assert.equal(row("edit_churn_failure_loop", "governor_v1").firstSignalAtCall, 20);
assert.equal(row("edit_churn_failure_loop", "adaptive_governor_v2").firstSignalAtCall, 4);
assert.equal(row("read_retry_shell_loop", "governor_v1").firstSignalAtCall, null);
assert.equal(row("read_retry_shell_loop", "adaptive_governor_v2").firstSignalAtCall, 4);
assert.ok(results.every(({ signaledNonStuckTurns }) => signaledNonStuckTurns === 0));
assert.equal(row("multi_session_discovery_and_experience", "governor_v1").activeUnrelatedFact, true);
assert.equal(row("multi_session_discovery_and_experience", "adaptive_governor_v2").activeLinkedFact, true);
assert.equal(row("multi_session_discovery_and_experience", "adaptive_governor_v2").activeUnrelatedFact, false);
if (process.argv.includes("--json")) {
  console.log(JSON.stringify({
    nodeVersion: process.version,
    iterations,
    modelUsage: { observed: false },
    tokenEconomizer: { status: "not_measured", reason: "No verified compatible runner for the shared replay fixture." },
    results,
    compactDiscovery,
  }, null, 2));
} else {
  console.table(results.map(({
    workload, variant, callsReplayed, loopSignals, firstSignalAtCall, medianReplayMs,
  }) => ({ workload, variant, callsReplayed, loopSignals, firstSignalAtCall, medianReplayMs })));
  console.log("Offline runtime replay; no model usage measured. Run with --json for estimates and counterfactuals.");
}
