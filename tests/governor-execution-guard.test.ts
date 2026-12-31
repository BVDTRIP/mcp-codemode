import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { ExecutionGuard } from "../src/governor/execution-guard.ts";
import { BudgetedJudgeRunner, type GovernorJudgeProvider } from "../src/governor/judge.ts";
import type { GovernorJudgeRequest, GovernorJudgeVerdict } from "../src/governor/types.ts";

describe("ExecutionGuard", () => {
  it("1a. real edit churn loop triggers nudge", () => {
    const db = new DatabaseSync(":memory:");
    const guard = new ExecutionGuard(db, {
      thresholds: {
        minTurns: 6,
        editChurn: 4,
        distinctEditFiles: 3,
        errorOutputs: 4,
        stagnation: 0.2,
      },
    });

    let advisory;
    for (let i = 1; i <= 6; i++) {
      advisory = guard.recordInvocation({
        projectId: "proj-1",
        sessionId: "s1",
        turnId: "t1",
        capabilityId: "codeops__apply_edits",
        ok: false,
        isEdit: true,
        target: "src/app.ts",
        errorSignature: "TS2322: Type string is not assignable to number",
      });
    }

    assert.ok(advisory, "expected nudge advisory on edit churn loop");
    assert.equal(advisory.kind, "nudge");
    assert.equal(advisory.rung, "nudge");
    assert.equal(advisory.loopType, "edit_churn");
  });

  it("1b. real read/shell retry loop triggers nudge even when isEdit is false", () => {
    const db = new DatabaseSync(":memory:");
    const guard = new ExecutionGuard(db, {
      readLoopRepeatThreshold: 5,
    });

    let advisory;
    for (let i = 1; i <= 5; i++) {
      advisory = guard.recordInvocation({
        projectId: "proj-1",
        sessionId: "s1",
        turnId: "t1",
        capabilityId: "fastsh__run",
        argsHash: "hash-same-cmd-123",
        ok: true,
        isEdit: false,
      });
    }

    assert.ok(advisory, "expected nudge advisory on identical read/shell repeat loop");
    assert.equal(advisory.kind, "nudge");
    assert.equal(advisory.rung, "nudge");
    assert.equal(advisory.loopType, "read_retry");
  });

  it("2. harmless repetition (diverse successful calls or non-failing reads below threshold) does NOT trigger", () => {
    const db = new DatabaseSync(":memory:");
    const guard = new ExecutionGuard(db, { readLoopRepeatThreshold: 5 });

    // 4 identical reads (below threshold of 5)
    for (let i = 1; i <= 4; i++) {
      const adv = guard.recordInvocation({
        projectId: "proj-1",
        sessionId: "s1",
        turnId: "t1",
        capabilityId: "codeops__read_slices",
        argsHash: "hash-read-a",
        ok: true,
        isEdit: false,
      });
      assert.equal(adv, undefined);
    }

    // Diverse successful calls
    for (let i = 1; i <= 15; i++) {
      const adv = guard.recordInvocation({
        projectId: "proj-1",
        sessionId: "s1",
        turnId: "t1",
        capabilityId: "codeops__read_slices",
        argsHash: `hash-unique-${i}`,
        ok: true,
        isEdit: false,
      });
      assert.equal(adv, undefined);
    }
  });

  it("3. transient error followed by recovery does NOT trigger", () => {
    const db = new DatabaseSync(":memory:");
    const guard = new ExecutionGuard(db, {
      thresholds: { minTurns: 5, errorOutputs: 4 },
    });

    // 1 transient failure
    assert.equal(
      guard.recordInvocation({
        projectId: "proj-1",
        sessionId: "s1",
        turnId: "t1",
        capabilityId: "fastsh__run",
        argsHash: "cmd-test",
        ok: false,
        errorSignature: "ECONNRESET",
      }),
      undefined,
    );

    // Followed by 10 clean successes
    for (let i = 1; i <= 10; i++) {
      assert.equal(
        guard.recordInvocation({
          projectId: "proj-1",
          sessionId: "s1",
          turnId: "t1",
          capabilityId: "fastsh__run",
          argsHash: `cmd-ok-${i}`,
          ok: true,
        }),
        undefined,
      );
    }
  });

  it("4. persistent error spiral triggers nudge even when isEdit is false", () => {
    const db = new DatabaseSync(":memory:");
    const guard = new ExecutionGuard(db, {
      thresholds: { errorOutputs: 4, stagnation: 0.2 },
    });

    let advisory;
    for (let i = 1; i <= 4; i++) {
      advisory = guard.recordInvocation({
        projectId: "proj-1",
        sessionId: "s1",
        turnId: "t1",
        capabilityId: "fastsh__run",
        argsHash: `cmd-variant-${i}`,
        ok: false,
        isEdit: false,
        errorSignature: "ENOENT: file not found",
      });
    }

    assert.ok(advisory, "expected error_spiral nudge on repeated errors");
    assert.equal(advisory.kind, "nudge");
    assert.equal(advisory.rung, "nudge");
    assert.equal(advisory.loopType, "error_spiral");
  });

  it("5. complex productive turn (30 diverse successful calls) is spared", () => {
    const db = new DatabaseSync(":memory:");
    const guard = new ExecutionGuard(db);

    for (let i = 1; i <= 30; i++) {
      const adv = guard.recordInvocation({
        projectId: "proj-1",
        sessionId: "s1",
        turnId: "t1",
        capabilityId: i % 2 === 0 ? "codeops__apply_edits" : "codeops__read_slices",
        argsHash: `diverse-${i}`,
        ok: true,
        isEdit: i % 2 === 0,
        target: `src/file-${i}.ts`,
      });
      assert.equal(adv, undefined, `unexpected advisory at call ${i}`);
    }
  });

  it("6. effective redirect: after nudge, 2 clean successes or verificationStatus=verified marks recoveryVerified and prevents still_stuck", () => {
    const db = new DatabaseSync(":memory:");
    const guard = new ExecutionGuard(db, {
      thresholds: { minTurns: 5, errorOutputs: 4, backstopMult: 1.5 },
    });

    // Trigger nudge via error spiral
    let nudge;
    for (let i = 1; i <= 4; i++) {
      nudge = guard.recordInvocation({
        projectId: "proj-1",
        sessionId: "s1",
        turnId: "t1",
        capabilityId: "fastsh__run",
        argsHash: `err-${i}`,
        ok: false,
        errorSignature: "Build failed",
      });
    }
    assert.equal(nudge?.rung, "nudge");

    // 2 clean successes verify recovery
    guard.recordInvocation({
      projectId: "proj-1",
      sessionId: "s1",
      turnId: "t1",
      capabilityId: "codeops__apply_edits",
      argsHash: "fix-1",
      ok: true,
      isEdit: true,
      target: "src/fix.ts",
    });
    guard.recordInvocation({
      projectId: "proj-1",
      sessionId: "s1",
      turnId: "t1",
      capabilityId: "fastsh__run",
      argsHash: "test-pass",
      ok: true,
    });

    const snapshot = guard.getTurnState("proj-1", "s1", "default", "t1");
    assert.equal(snapshot?.recoveryVerified, true);
    assert.equal(snapshot?.awaitingRecovery, false);

    // Continued productive calls past backstop do NOT emit still_stuck
    for (let i = 1; i <= 15; i++) {
      const adv = guard.recordInvocation({
        projectId: "proj-1",
        sessionId: "s1",
        turnId: "t1",
        capabilityId: "fastsh__run",
        argsHash: `ok-after-${i}`,
        ok: true,
      });
      assert.equal(adv, undefined);
    }

    // Also test verificationStatus === "verified" single-step recovery on another turn
    for (let i = 1; i <= 4; i++) {
      guard.recordInvocation({
        projectId: "proj-1",
        sessionId: "s2",
        turnId: "t1",
        capabilityId: "fastsh__run",
        argsHash: `err-${i}`,
        ok: false,
        errorSignature: "Test failed",
      });
    }
    guard.recordInvocation({
      projectId: "proj-1",
      sessionId: "s2",
      turnId: "t1",
      capabilityId: "fastsh__run",
      argsHash: "verified-ok",
      ok: true,
      verificationStatus: "verified",
    });
    assert.equal(guard.getTurnState("proj-1", "s2", "default", "t1")?.recoveryVerified, true);
  });

  it("7. ineffective redirect escalates to still_stuck with backstop > effectiveThreshold even for low p90, and redacts secrets", async () => {
    const db = new DatabaseSync(":memory:");
    const guard = new ExecutionGuard(db, {
      thresholds: {
        minTurns: 10,
        errorOutputs: 4,
        envelopeMinSamples: 5,
        backstopMult: 0.5, // intentionally low mult to verify backstop math fix!
      },
    });

    // Seed 5 resolved turns with low p90 = 2
    for (let s = 1; s <= 5; s++) {
      guard.recordInvocation({
        projectId: "proj-low-p90",
        sessionId: `seed-${s}`,
        turnId: "t1",
        capabilityId: "fastsh__run",
        argsHash: "a",
        ok: true,
      });
      guard.recordInvocation({
        projectId: "proj-low-p90",
        sessionId: `seed-${s}`,
        turnId: "t1",
        capabilityId: "fastsh__run",
        argsHash: "b",
        ok: true,
      });
      guard.completeTurn("proj-low-p90", `seed-${s}`, true, "t1");
    }

    const env = guard.getEnvelope("proj-low-p90");
    assert.equal(env.p90, 2);
    assert.equal(env.effectiveThreshold, 10);
    const backstop = guard.getBackstopThreshold(env.effectiveThreshold);
    assert.ok(
      backstop > env.effectiveThreshold,
      `expected backstop (${backstop}) > effectiveThreshold (${env.effectiveThreshold})`,
    );
    assert.equal(backstop, 15); // Math.max(10 + 5, ceil(10 * 0.5)) = 15

    const secretToken = "ghp_1234567890abcdef1234567890abcdef";
    let nudgeAdv;
    let stillStuckAdv;
    for (let i = 1; i <= 16; i++) {
      const adv = guard.recordInvocation({
        projectId: "proj-low-p90",
        sessionId: "stuck-s1",
        agentId: "agent-a",
        turnId: "t1",
        capabilityId: "fastsh__run",
        argsHash: `fail-${i}`,
        ok: false,
        target: `https://user:${secretToken}@github.com/org/repo`,
        errorSignature: `Auth failed with Bearer ${secretToken}`,
      });
      if (adv?.rung === "nudge") nudgeAdv = adv;
      if (adv?.rung === "still_stuck") stillStuckAdv = adv;
    }

    assert.ok(nudgeAdv, "expected nudge");
    assert.ok(stillStuckAdv, "expected still_stuck escalation past backstop");
    assert.equal(stillStuckAdv.kind, "still_stuck");
    assert.equal(stillStuckAdv.toolCalls, 15);

    // Verify secret redaction
    assert.equal(nudgeAdv.message.includes(secretToken), false);
    assert.equal(nudgeAdv.reason.includes(secretToken), false);
    assert.equal(stillStuckAdv.message.includes(secretToken), false);
    assert.equal(stillStuckAdv.reason.includes(secretToken), false);

    // Verify judge_redirect rung when judgeRunner is enabled on a failing post-nudge turn
    const mockProvider: GovernorJudgeProvider = {
      modelId: "mock-guard-judge",
      async evaluate(_req: GovernorJudgeRequest): Promise<GovernorJudgeVerdict> {
        return {
          verdict: "nudge",
          confidence: 0.95,
          reason: "Switch strategy instead of retrying failing command",
          promptTokens: 30,
          completionTokens: 10,
          costUsd: 0.001,
          latencyMs: 5,
          modelId: "mock-guard-judge",
        };
      },
    };
    const runner = new BudgetedJudgeRunner(mockProvider, {
      enabled: true,
      maxCostUsdPerSession: 1,
      minIntervalCalls: 1,
    });

    for (let i = 1; i <= 5; i++) {
      guard.recordInvocation({
        projectId: "proj-judge",
        sessionId: "s-judge",
        agentId: "agent-b",
        turnId: "t1",
        capabilityId: "fastsh__run",
        argsHash: `fail-${i}`,
        ok: false,
        errorSignature: "Same error",
      });
    }
    const judgeAdv = await guard.evaluateGuardWithJudge(
      {
        projectId: "proj-judge",
        sessionId: "s-judge",
        agentId: "agent-b",
        turnId: "t1",
        capabilityId: "fastsh__run",
        ok: false,
        errorSignature: "Same error",
      },
      runner,
    );
    assert.ok(judgeAdv, "expected judge_redirect advisory");
    assert.equal(judgeAdv.rung, "judge_redirect");
    assert.equal(judgeAdv.kind, "nudge");

    // Verify flushActiveTurns persists envelopes
    guard.flushActiveTurns();
    assert.equal(guard.getTurnState("proj-judge", "s-judge", "agent-b", "t1"), undefined);
  });
});
