import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { LoopGovernor } from "../src/governor/loop-governor.ts";
import { DEFAULT_GOVERNOR_THRESHOLDS, type LoopAdvisory } from "../src/governor/types.ts";

function createDb(t: test.TestContext): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  return db;
}

test("test_productive_turn_never_nudges", (t) => {
  const db = createDb(t);
  const gov = new LoopGovernor(db);

  for (let i = 1; i <= 25; i++) {
    const advisory = gov.recordInvocation({
      projectId: "proj-prod",
      sessionId: "sess-1",
      capabilityId: `codeops__tool_${i}`,
      ok: true,
      isEdit: i % 5 === 0,
      target: `src/file_${i}.ts`,
    });
    assert.equal(advisory, undefined, `unexpected advisory on call ${i}`);
  }

  assert.equal(gov.getRecentLoopEventCount("proj-prod"), 0);
});

test("test_stuck_conjunction_emits_single_nudge", (t) => {
  const db = createDb(t);
  const gov = new LoopGovernor(db);

  const advisories: Array<{ call: number; advisory: LoopAdvisory }> = [];
  for (let i = 1; i <= 30; i++) {
    const isErr = i <= 8;
    const isEdit = i <= 5;
    const advisory = gov.recordInvocation({
      projectId: "proj-stuck",
      sessionId: "sess-stuck",
      capabilityId: isEdit ? "codeops__apply_edits" : "fastsh__run",
      ok: !isErr,
      isEdit,
      target: isEdit ? "src/broken.ts" : "npm test",
      errorSignature: isErr ? "TS2322: Type 'string' is not assignable to type 'number'" : undefined,
    });
    if (advisory) {
      advisories.push({ call: i, advisory });
    }
  }

  assert.equal(advisories.length, 1, "should emit exactly one nudge before backstop");
  assert.equal(advisories[0].call, DEFAULT_GOVERNOR_THRESHOLDS.minTurns);
  const adv = advisories[0].advisory;
  assert.equal(adv.kind, "nudge");
  assert.equal(adv.toolCalls, 20);
  assert.equal(adv.errorCount, 8);
  assert.ok(adv.stagnationRatio >= DEFAULT_GOVERNOR_THRESHOLDS.stagnation);
  assert.equal(adv.envelope, null);
  assert.ok(adv.message.length <= 480, `message too long: ${adv.message.length}`);
  assert.match(adv.message, /src\/broken\.ts|TS2322/);
  assert.equal(gov.getRecentLoopEventCount("proj-stuck"), 1);
});

test("test_p90_envelope_learning_and_backstop", (t) => {
  const db = createDb(t);
  const gov = new LoopGovernor(db);
  const projectId = "proj-env";

  const resolvedCounts = [10, 12, 15, 18, 20, 100];
  resolvedCounts.forEach((count, idx) => {
    const sessionId = `hist-${idx}`;
    for (let i = 1; i <= count; i++) {
      gov.recordInvocation({
        projectId,
        sessionId,
        capabilityId: "codeops__read_slices",
        ok: true,
        target: `src/f${i}.ts`,
      });
    }
    gov.completeTurn(projectId, sessionId, true);
  });

  const env = gov.getEnvelope(projectId);
  assert.equal(env.projectId, projectId);
  assert.equal(env.sampleCount, 6);
  assert.equal(env.p90, 20);
  assert.equal(env.effectiveThreshold, 25);

  const advisories: Array<{ call: number; advisory: LoopAdvisory }> = [];
  for (let i = 1; i <= 60; i++) {
    const advisory = gov.recordInvocation({
      projectId,
      sessionId: "sess-backstop",
      capabilityId: i <= 6 ? "codeops__apply_edits" : "fastsh__run",
      ok: false,
      isEdit: i <= 6,
      target: "src/loop.ts",
      errorSignature: "ECONNREFUSED 127.0.0.1:9222",
    });
    if (advisory) {
      advisories.push({ call: i, advisory });
    }
  }

  assert.equal(advisories.length, 2, "expected 1 nudge + 1 still_stuck backstop");
  assert.equal(advisories[0].call, 25);
  assert.equal(advisories[0].advisory.kind, "nudge");
  assert.equal(advisories[0].advisory.envelope, 20);

  const expectedBackstop = Math.ceil(20 * DEFAULT_GOVERNOR_THRESHOLDS.backstopMult);
  assert.equal(advisories[1].call, expectedBackstop);
  assert.equal(advisories[1].advisory.kind, "still_stuck");
  assert.equal(advisories[1].advisory.envelope, 20);
  assert.ok(advisories[1].advisory.message.length <= 480);
  assert.equal(gov.getRecentLoopEventCount(projectId), 2);
});

test("test_distinct_sessions_isolated", (t) => {
  const db = createDb(t);
  const gov = new LoopGovernor(db);
  const projectId = "proj-iso";

  let sessionANudged = false;
  for (let i = 1; i <= 22; i++) {
    const adv = gov.recordInvocation({
      projectId,
      sessionId: "sess-A",
      capabilityId: i <= 5 ? "codeops__apply_edits" : "fastsh__run",
      ok: false,
      isEdit: i <= 5,
      target: "src/a.ts",
      errorSignature: "ERR_A",
    });
    if (adv?.kind === "nudge") sessionANudged = true;
  }
  assert.equal(sessionANudged, true);

  for (let i = 1; i <= 10; i++) {
    const adv = gov.recordInvocation({
      projectId,
      sessionId: "sess-B",
      capabilityId: "codeops__apply_edits",
      ok: false,
      isEdit: true,
      target: "src/a.ts",
      errorSignature: "ERR_A",
    });
    assert.equal(adv, undefined, `session B should not inherit session A state on call ${i}`);
  }
});

test("test_redacts_secrets_from_advisory_and_loop_events", (t) => {
  const db = createDb(t);
  const gov = new LoopGovernor(db, {
    minTurns: 4,
    editChurn: 2,
    errorOutputs: 2,
    stagnation: 0.2,
  });

  const ghToken = "ghp_1234567890abcdefghijklmnopqrstuvwx";
  const antKey = "sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789";

  let advisory: LoopAdvisory | undefined;
  for (let i = 1; i <= 5; i++) {
    const res = gov.recordInvocation({
      projectId: "proj-secret",
      sessionId: "sess-secret",
      capabilityId: i <= 2 ? "codeops__apply_edits" : "fastsh__run",
      ok: false,
      isEdit: i <= 2,
      target: `config/${antKey}.env`,
      errorSignature: `Auth failed with token ${ghToken}`,
    });
    if (res) advisory = res;
  }

  assert.ok(advisory, "expected nudge advisory to trigger");
  assert.equal(advisory.message.includes(ghToken), false, "GitHub token must not leak into advisory.message");
  assert.equal(advisory.message.includes(antKey), false, "Anthropic key must not leak into advisory.message");
  assert.equal(advisory.reason.includes(ghToken), false, "GitHub token must not leak into advisory.reason");
  assert.equal(advisory.reason.includes(antKey), false, "Anthropic key must not leak into advisory.reason");

  const rows = db
    .prepare(`SELECT reason FROM governor_loop_events WHERE project_id = ?`)
    .all("proj-secret") as Array<{ reason: string }>;
  assert.ok(rows.length >= 1, "expected loop event persisted");
  for (const row of rows) {
    assert.equal(row.reason.includes(ghToken), false, "GitHub token must not leak into governor_loop_events");
    assert.equal(row.reason.includes(antKey), false, "Anthropic key must not leak into governor_loop_events");
  }
});

test("test_auto_rollover_on_turn_id_change_and_idle_timeout", (t) => {
  const db = createDb(t);
  let fakeNow = 1_000_000;
  const gov = new LoopGovernor(db, {
    minTurns: 4,
    editChurn: 2,
    errorOutputs: 2,
    stagnation: 0.2,
    turnIdleMs: 60_000,
    nowMs: () => fakeNow,
  });

  // Turn 1: 3 clean calls
  for (let i = 0; i < 3; i++) {
    gov.recordInvocation({
      projectId: "proj-roll",
      sessionId: "sess-1",
      turnId: "turn-1",
      capabilityId: "codeops__read_slices",
      ok: true,
    });
  }

  // Turn 2 (new turnId) should auto-complete turn-1 into governor_turn_envelopes
  gov.recordInvocation({
    projectId: "proj-roll",
    sessionId: "sess-1",
    turnId: "turn-2",
    capabilityId: "codeops__read_slices",
    ok: true,
  });

  let rows = db
    .prepare(`SELECT tool_calls, resolved FROM governor_turn_envelopes WHERE project_id = ? ORDER BY id ASC`)
    .all("proj-roll") as Array<{ tool_calls: number; resolved: number }>;
  assert.equal(rows.length, 1, "changing turnId should persist previous turn");
  assert.equal(rows[0].tool_calls, 3);
  assert.equal(rows[0].resolved, 1);

  // Advance clock by >= turnIdleMs with same turnId -> should auto-complete turn-2
  fakeNow += 65_000;
  gov.recordInvocation({
    projectId: "proj-roll",
    sessionId: "sess-1",
    turnId: "turn-2",
    capabilityId: "codeops__apply_edits",
    ok: false,
    isEdit: true,
    target: "src/x.ts",
    errorSignature: "ERR_X",
  });

  rows = db
    .prepare(`SELECT tool_calls, resolved FROM governor_turn_envelopes WHERE project_id = ? ORDER BY id ASC`)
    .all("proj-roll") as Array<{ tool_calls: number; resolved: number }>;
  assert.equal(rows.length, 2, "idle gap >= turnIdleMs should persist previous turn");
  assert.equal(rows[1].tool_calls, 1);
  assert.equal(rows[1].resolved, 1);

  // Subsequent calls within < turnIdleMs must NOT reset the active stuck turn
  let nudged = false;
  for (let i = 0; i < 4; i++) {
    fakeNow += 5_000;
    const adv = gov.recordInvocation({
      projectId: "proj-roll",
      sessionId: "sess-1",
      turnId: "turn-2",
      capabilityId: i < 2 ? "codeops__apply_edits" : "fastsh__run",
      ok: false,
      isEdit: i < 2,
      target: "src/x.ts",
      errorSignature: "ERR_X",
    });
    if (adv?.kind === "nudge") nudged = true;
  }
  assert.equal(nudged, true, "active stuck turn within turnIdleMs must not be reset");

  // flushActiveTurns should persist the remaining active turn as unresolved
  gov.flushActiveTurns();
  rows = db
    .prepare(`SELECT tool_calls, resolved FROM governor_turn_envelopes WHERE project_id = ? ORDER BY id ASC`)
    .all("proj-roll") as Array<{ tool_calls: number; resolved: number }>;
  assert.equal(rows.length, 3, "flushActiveTurns should persist active turn");
  assert.equal(rows[2].resolved, 0, "nudged stuck turn should be recorded as unresolved");
});
