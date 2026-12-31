import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { GovernorAccounting } from "../src/governor/accounting.ts";

function createDb(t: test.TestContext): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  return db;
}

test("accounting: computes net savings as gross minus overhead including negative net savings", (t) => {
  const db = createDb(t);
  const accounting = new GovernorAccounting(db);

  // Positive net savings event
  const pos = accounting.recordEvent({
    projectId: "proj-1",
    sessionId: "sess-1",
    eventKind: "context_dedup",
    baselineTokens: 2000,
    finalTokens: 500,
    grossSavedTokens: 1500,
    overheadTokens: 200,
  });
  assert.equal(pos.netSavedTokens, 1300);

  // Negative net savings event (overhead exceeds gross savings)
  const neg = accounting.recordEvent({
    projectId: "proj-1",
    sessionId: "sess-1",
    eventKind: "judge_escalation",
    baselineTokens: 300,
    finalTokens: 250,
    grossSavedTokens: 50,
    overheadTokens: 450,
  });
  assert.equal(neg.netSavedTokens, -400);

  const summary = accounting.getSummary("proj-1", { sessionId: "sess-1" });
  assert.equal(summary.baselineTokens, 2300);
  assert.equal(summary.finalTokens, 750);
  assert.equal(summary.grossSavedTokens, 1550);
  assert.equal(summary.overheadTokens, 650);
  assert.equal(summary.netSavedTokens, 900);
  assert.equal(summary.eventCount, 2);
  assert.equal(summary.tokenMethod, "heuristic_cl100k_approx");

  // Session where total net savings is strictly negative
  accounting.recordEvent({
    projectId: "proj-1",
    sessionId: "sess-negative",
    eventKind: "overhead_only",
    grossSavedTokens: 100,
    overheadTokens: 600,
  });
  const negSummary = accounting.getSummary("proj-1", {
    sessionId: "sess-negative",
  });
  assert.equal(negSummary.netSavedTokens, -500);
  assert.equal(negSummary.grossSavedTokens, 100);
  assert.equal(negSummary.overheadTokens, 600);
});

test("accounting: isolates per-session and per-project summaries and computes overhead ratio", (t) => {
  const db = createDb(t);
  const accounting = new GovernorAccounting(db);

  accounting.recordEvent({
    projectId: "proj-a",
    sessionId: "sess-1",
    eventKind: "prune",
    grossSavedTokens: 1000,
    overheadTokens: 100,
  });
  accounting.recordEvent({
    projectId: "proj-a",
    sessionId: "sess-2",
    eventKind: "prune",
    grossSavedTokens: 500,
    overheadTokens: 200,
  });
  accounting.recordEvent({
    projectId: "proj-b",
    sessionId: "sess-1",
    eventKind: "prune",
    grossSavedTokens: 4000,
    overheadTokens: 50,
  });

  const projASess1 = accounting.getSummary("proj-a", { sessionId: "sess-1" });
  assert.equal(projASess1.grossSavedTokens, 1000);
  assert.equal(projASess1.overheadTokens, 100);
  assert.equal(projASess1.netSavedTokens, 900);
  assert.equal(projASess1.eventCount, 1);

  const projAAll = accounting.getSummary("proj-a");
  assert.equal(projAAll.grossSavedTokens, 1500);
  assert.equal(projAAll.overheadTokens, 300);
  assert.equal(projAAll.netSavedTokens, 1200);
  assert.equal(projAAll.eventCount, 2);

  const projBAll = accounting.getSummary("proj-b");
  assert.equal(projBAll.grossSavedTokens, 4000);
  assert.equal(projBAll.overheadTokens, 50);
  assert.equal(projBAll.netSavedTokens, 3950);
  assert.equal(projBAll.eventCount, 1);

  // Overhead ratio: 300 / 1500 = 0.2
  assert.equal(accounting.getOverheadRatio("proj-a"), 0.2);
  // Empty project: 0 / Math.max(1, 0) = 0
  assert.equal(accounting.getOverheadRatio("proj-empty"), 0);
});

test("accounting: aggregates judge cost, distillation cost, latency, callsAvoided, errorsAvoided, and sinceIso", (t) => {
  const db = createDb(t);
  const accounting = new GovernorAccounting(db);

  accounting.recordEvent({
    projectId: "proj-metrics",
    sessionId: "sess-1",
    eventKind: "judge_check",
    baselineTokens: 1000,
    finalTokens: 700,
    grossSavedTokens: 300,
    overheadTokens: 80,
    judgeCostUsd: 0.0025,
    distillationCostUsd: 0.001,
    addedLatencyMs: 42.5,
    callsAvoided: 2,
    errorsAvoided: 1,
    tokenMethod: "tokenizer",
  });

  accounting.recordEvent({
    projectId: "proj-metrics",
    sessionId: "sess-1",
    eventKind: "fact_recall",
    baselineTokens: 500,
    finalTokens: 200,
    grossSavedTokens: 300,
    overheadTokens: 20,
    judgeCostUsd: 0.0015,
    distillationCostUsd: 0.0005,
    addedLatencyMs: 7.5,
    callsAvoided: 3,
    errorsAvoided: 2,
    tokenMethod: "tokenizer",
  });

  const summary = accounting.getSummary("proj-metrics");
  assert.equal(summary.baselineTokens, 1500);
  assert.equal(summary.finalTokens, 900);
  assert.equal(summary.grossSavedTokens, 600);
  assert.equal(summary.overheadTokens, 100);
  assert.equal(summary.netSavedTokens, 500);
  assert.ok(Math.abs(summary.judgeCostUsd - 0.004) < 1e-9);
  assert.ok(Math.abs(summary.distillationCostUsd - 0.0015) < 1e-9);
  assert.ok(Math.abs(summary.addedLatencyMs - 50) < 1e-9);
  assert.equal(summary.callsAvoided, 5);
  assert.equal(summary.errorsAvoided, 3);
  assert.equal(summary.eventCount, 2);
  assert.equal(summary.tokenMethod, "tokenizer");

  // Future sinceIso returns empty summary
  const future = accounting.getSummary("proj-metrics", {
    sinceIso: "2099-01-01T00:00:00.000Z",
  });
  assert.equal(future.eventCount, 0);
  assert.equal(future.netSavedTokens, 0);
  assert.equal(future.judgeCostUsd, 0);
});
