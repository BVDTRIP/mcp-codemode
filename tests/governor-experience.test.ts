import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { ExperienceEngine } from "../src/governor/experience-engine.ts";

function createTestDb(): DatabaseSync {
  return new DatabaseSync(":memory:");
}

describe("ExperienceEngine", () => {
  it("learns a fact via causal failure followed by causally linked recovery", () => {
    const db = createTestDb();
    const engine = new ExperienceEngine(db, { minConfirmations: 1 });

    // Failure on fastsh__run
    const staged = engine.observe({
      projectId: "proj-a",
      sessionId: "sess-1",
      capabilityId: "fastsh__run",
      ok: false,
      errorText: "The token '&&' is not a valid statement separator in this version.",
      target: "build.ps1",
    });
    assert.equal(staged, undefined);

    // Causally linked recovery on same capabilityId
    const learned = engine.observe({
      projectId: "proj-a",
      sessionId: "sess-1",
      capabilityId: "fastsh__run",
      ok: true,
      target: "build.ps1",
    });

    assert.ok(learned, "expected fact to be learned after causal recovery");
    assert.equal(learned.category, "shell_syntax");
    assert.equal(learned.state, "active");
    assert.equal(learned.confirmations, 1);
    assert.equal(learned.version, 1);
    assert.ok(learned.detector, "expected generated FactDetector");
    assert.equal(learned.detector.capabilityPrefix, "fastsh");

    const matched = engine.matchContextualFacts({
      projectId: "proj-a",
      sessionId: "sess-1",
      capabilityId: "fastsh__run",
      query: "The token '&&' is not a valid statement separator",
    });
    assert.equal(matched.length, 1);
    assert.equal(matched[0]?.id, learned.id);

    db.close();
  });

  const unrelatedRecoveries = [
    ["another server", { capabilityId: "github__list_issues", target: "repo/issues" }],
    ["the same server", { capabilityId: "fastsh__search", target: "other-file.ts" }],
    ["a different capability on the same target", { capabilityId: "fastsh__search" }],
    ["a verified unrelated call", { capabilityId: "github__list_issues", target: "repo/issues", verificationStatus: "verified" }],
    ["the same capability on a different target", { target: "other-file.ts" }],
    ["a missing target", { target: undefined }],
    ["a failed verification", { verificationStatus: "failed" }],
    ["a different capability revision", { capabilityRevision: 2 }],
  ] as const;

  for (const [label, recovery] of unrelatedRecoveries) {
    it(`does not promote from ${label}`, () => {
      const db = createTestDb();
      try {
        const engine = new ExperienceEngine(db, { minConfirmations: 1 });
        const operation = { projectId: "proj-a", sessionId: "sess-1", capabilityId: "fastsh__run", target: "src/index.ts", capabilityRevision: 1 };
        engine.observe({ ...operation, ok: false, errorText: "'ripgrep' is not recognized as the name of a cmdlet" });

        assert.equal(engine.observe({ ...operation, ...recovery, ok: true }), undefined);
        assert.equal(engine.listFacts("proj-a", { includeInactive: true }).length, 0);
        assert.equal(engine.observe({ ...operation, ok: true })?.category, "missing_binary");
      } finally {
        db.close();
      }
    });
  }

  for (const target of [undefined, "", "  ", "fastsh__run", "[REDACTED]"]) {
    it(`does not infer shared identity from ${JSON.stringify(target)}`, () => {
      const db = createTestDb();
      try {
        const engine = new ExperienceEngine(db, { minConfirmations: 1 });
        const operation = { projectId: "proj-a", sessionId: "sess-1", capabilityId: "fastsh__run", target };
        engine.observe({ ...operation, ok: false, errorText: "'ripgrep' is not recognized as the name of a cmdlet" });
        assert.equal(engine.observe({ ...operation, ok: true }), undefined);
        assert.equal(engine.listFacts("proj-a", { includeInactive: true }).length, 0);
      } finally {
        db.close();
      }
    });
  }

  it("does not promote a stale failure superseded by a later failure on the same operation", () => {
    const db = createTestDb();
    try {
      const engine = new ExperienceEngine(db, { minConfirmations: 1 });
      const operation = { projectId: "proj-a", sessionId: "sess-1", capabilityId: "fastsh__run", target: "src/index.ts" };
      engine.observe({ ...operation, ok: false, errorText: "'ripgrep' is not recognized as the name of a cmdlet" });
      engine.observe({ ...operation, ok: false, errorText: "Unclassified failure" });

      assert.equal(engine.observe({ ...operation, ok: true }), undefined);
      assert.equal(engine.listFacts("proj-a", { includeInactive: true }).length, 0);
    } finally {
      db.close();
    }
  });



  it("surfaces only corroborated facts whose detector fires in the current capability", () => {
    const db = createTestDb();
    try {
      const engine = new ExperienceEngine(db, { minConfirmations: 1 });
      const operation = { projectId: "proj-a", sessionId: "sess-1", capabilityId: "fastsh__run", target: "src/index.ts" };
      engine.observe({ ...operation, ok: false, errorText: "'rg' is not recognized as the name of a cmdlet" });
      const fact = engine.observe({ ...operation, ok: true });
      assert.ok(fact);
      assert.deepEqual(engine.matchContextualFacts({ ...operation, query: "'rg' is not recognized as the name of a cmdlet" }).map((entry) => entry.id), [fact.id]);
      assert.deepEqual(engine.matchContextualFacts({ ...operation, query: "Unrelated failure" }), []);
      assert.deepEqual(engine.matchContextualFacts({ ...operation, capabilityId: "github__list_issues", query: "'rg' is not recognized as the name of a cmdlet" }), []);
      db.prepare("UPDATE governor_fact_evidence SET detail = ? WHERE fact_id = ?").run("missing_binary", fact.id);
      assert.deepEqual(engine.matchContextualFacts({ ...operation, query: "'rg' is not recognized as the name of a cmdlet" }), []);
    } finally {
      db.close();
    }
  });

  for (const errorText of ["EACCES", "blocked by hook", "must NOT have additional properties"]) {
    it(`requires an error detector match for ${errorText}`, () => {
      const db = createTestDb();
      try {
        const engine = new ExperienceEngine(db, { minConfirmations: 1 });
        const operation = { projectId: "proj-a", sessionId: "sess-1", capabilityId: "fastsh__run", target: "src/index.ts" };
        engine.observe({ ...operation, ok: false, errorText });
        const fact = engine.observe({ ...operation, ok: true });
        assert.ok(fact);
        assert.deepEqual(engine.matchContextualFacts({ ...operation, query: "Unrelated failure" }), []);
        assert.deepEqual(engine.matchContextualFacts({ ...operation, query: errorText }).map((entry) => entry.id), [fact.id]);
      } finally {
        db.close();
      }
    });
  }

  it("counts corroboration only within the same capability and revision", () => {
    const db = createTestDb();
    try {
      const engine = new ExperienceEngine(db, { minConfirmations: 2 });
      const errorText = "command not found: tool_x";
      const confirm = (sessionId: string, capabilityId: string, capabilityRevision: number) => {
        const operation = { projectId: "proj-a", sessionId, capabilityId, capabilityRevision, target: "tool_x" };
        engine.observe({ ...operation, ok: false, errorText });
        return engine.observe({ ...operation, ok: true });
      };
      const first = confirm("sess-1", "shellA__run", 1);
      assert.equal(first?.state, "candidate");
      assert.equal(confirm("sess-2", "shellB__run", 1)?.state, "candidate");
      assert.equal(confirm("sess-3", "shellA__run", 2)?.state, "candidate");
      assert.equal(engine.listFacts("proj-a").length, 0);
      const active = confirm("sess-4", "shellA__run", 1);
      assert.equal(active?.id, first?.id);
      assert.equal(active?.state, "active");
      const context = { projectId: "proj-a", sessionId: "sess-4", query: errorText };
      assert.deepEqual(engine.matchContextualFacts({ ...context, capabilityId: "shellA__run", capabilityRevision: 1 }).map((fact) => fact.id), [active?.id]);
      assert.deepEqual(engine.matchContextualFacts({ ...context, capabilityId: "shellA__run", capabilityRevision: 2 }), []);
      assert.deepEqual(engine.matchContextualFacts({ ...context, capabilityId: "shellA__other", capabilityRevision: 1 }), []);
      assert.deepEqual(engine.matchContextualFacts({ ...context, capabilityId: "shellB__run", capabilityRevision: 1 }), []);
    } finally {
      db.close();
    }
  });

  it("requires independent confirmations across distinct sessions to promote candidate -> active", () => {
    const db = createTestDb();
    const engine = new ExperienceEngine(db, { minConfirmations: 2 });

    // Session 1: failure -> causal recovery => candidate (confirmations=1)
    engine.observe({
      projectId: "proj-a",
      sessionId: "sess-1",
      capabilityId: "fastsh__run",
      target: "build.ps1",
      ok: false,
      errorText: "ModuleNotFoundError: No module named 'pydantic'",
    });
    const first = engine.observe({
      projectId: "proj-a",
      sessionId: "sess-1",
      capabilityId: "fastsh__run",
      target: "build.ps1",
      ok: true,
    });
    assert.ok(first);
    assert.equal(first.state, "candidate");
    assert.equal(first.confirmations, 1);
    assert.equal(first.hits, 1);

    // Candidate must not be returned by active contextual matching
    assert.equal(
      engine.matchContextualFacts({
        projectId: "proj-a",
        sessionId: "sess-1",
        capabilityId: "fastsh__run",
      }).length,
      0,
    );

    // Same-session repeat must increment hits ONLY, not confirmations or state
    engine.observe({
      projectId: "proj-a",
      sessionId: "sess-1",
      capabilityId: "fastsh__run",
      target: "build.ps1",
      ok: false,
      errorText: "ModuleNotFoundError: No module named 'pydantic'",
    });
    const sameSessionRepeat = engine.observe({
      projectId: "proj-a",
      sessionId: "sess-1",
      capabilityId: "fastsh__run",
      target: "build.ps1",
      ok: true,
    });
    assert.ok(sameSessionRepeat);
    assert.equal(sameSessionRepeat.confirmations, 1);
    assert.equal(sameSessionRepeat.hits, 2);
    assert.equal(sameSessionRepeat.state, "candidate");

    // Different session: independent confirmation => active (confirmations=2)
    engine.observe({
      projectId: "proj-a",
      sessionId: "sess-2",
      capabilityId: "fastsh__run",
      target: "build.ps1",
      ok: false,
      errorText: "ModuleNotFoundError: No module named 'pydantic'",
    });
    const promoted = engine.observe({
      projectId: "proj-a",
      sessionId: "sess-2",
      capabilityId: "fastsh__run",
      target: "build.ps1",
      ok: true,
    });
    assert.ok(promoted);
    assert.equal(promoted.confirmations, 2);
    assert.equal(promoted.state, "active");

    const active = engine.matchContextualFacts({
      projectId: "proj-a",
      sessionId: "sess-3",
      capabilityId: "fastsh__run",
      query: "ModuleNotFoundError: No module named 'pydantic'",
    });
    assert.equal(active.length, 1);
    assert.equal(active[0]?.id, promoted.id);

    db.close();
  });

  it("penalizes contradicted facts asymmetrically and invalidates immediately on hard contradiction", () => {
    const db = createTestDb();
    const engine = new ExperienceEngine(db, {
      minConfirmations: 1,
      contradictionLambda: 2.0,
    });

    engine.observe({
      projectId: "proj-a",
      sessionId: "sess-1",
      capabilityId: "fastsh__run",
      target: "build.ps1",
      ok: false,
      errorText: "'jq' is not recognized as the name of a cmdlet",
    });
    const fact = engine.observe({
      projectId: "proj-a",
      sessionId: "sess-1",
      capabilityId: "fastsh__run",
      target: "build.ps1",
      ok: true,
    });
    assert.ok(fact);
    const initialConfidence = fact.confidence;

    // Soft contradiction penalizes confidence by 0.15 * contradictionLambda (0.30)
    const afterSoft = engine.recordContradiction(
      fact.id,
      "sess-2",
      "jq succeeded in PATH",
      false,
    );
    assert.ok(afterSoft);
    assert.equal(afterSoft.contradictions, 1);
    assert.ok(
      Math.abs(afterSoft.confidence - Math.max(0, initialConfidence - 0.15 * 2.0)) < 1e-6,
    );

    // Second soft contradiction drops below 0.25 -> invalidated
    const afterSecondSoft = engine.recordContradiction(
      fact.id,
      "sess-3",
      "jq succeeded again",
      false,
    );
    assert.ok(afterSecondSoft);
    assert.equal(afterSecondSoft.state, "invalidated");
    assert.equal(
      engine.matchContextualFacts({ projectId: "proj-a", sessionId: "sess-4" }).length,
      0,
    );

    // Hard contradiction kills a fresh active fact immediately
    engine.observe({
      projectId: "proj-a",
      sessionId: "sess-1",
      capabilityId: "fastsh__run",
      target: "build.ps1",
      ok: false,
      errorText: "'rg' is not recognized as the name of a cmdlet",
    });
    const fact2 = engine.observe({
      projectId: "proj-a",
      sessionId: "sess-1",
      capabilityId: "fastsh__run",
      target: "build.ps1",
      ok: true,
    });
    assert.ok(fact2);
    assert.equal(fact2.state, "active");

    const hardKilled = engine.recordContradiction(
      fact2.id,
      "sess-2",
      "hard override: rg installed",
      true,
    );
    assert.ok(hardKilled);
    assert.equal(hardKilled.state, "invalidated");

    db.close();
  });

  it("applies temporal decay and transitions low-confidence facts to decayed", () => {
    const db = createTestDb();
    const engine = new ExperienceEngine(db, {
      minConfirmations: 1,
      decayGamma: 0.5,
    });

    engine.observe({
      projectId: "proj-a",
      sessionId: "sess-1",
      capabilityId: "fastsh__run",
      target: "build.ps1",
      ok: false,
      errorText: "Cannot find module 'left-pad'",
    });
    const fact = engine.observe({
      projectId: "proj-a",
      sessionId: "sess-1",
      capabilityId: "fastsh__run",
      target: "build.ps1",
      ok: true,
    });
    assert.ok(fact);
    assert.equal(fact.state, "active");

    // First decay: 0.8 * 0.5 = 0.40 (still >= 0.35, active)
    const step1 = engine.applyDecay("proj-a", Date.now());
    assert.equal(step1.decayed, 0);
    assert.equal(engine.getFact(fact.id)?.state, "active");

    // Second decay: 0.40 * 0.5 = 0.20 (< 0.35 -> decayed)
    const step2 = engine.applyDecay("proj-a", Date.now() + 1000);
    assert.equal(step2.decayed, 1);
    assert.equal(engine.getFact(fact.id)?.state, "decayed");

    // Decayed facts are excluded from active contextual matching
    assert.equal(
      engine.matchContextualFacts({
        projectId: "proj-a",
        sessionId: "sess-2",
        capabilityId: "fastsh__run",
      }).length,
      0,
    );

    db.close();
  });

  it("invalidates stale tool_schema_mismatch facts on capability revision bump", () => {
    const db = createTestDb();
    const engine = new ExperienceEngine(db, { minConfirmations: 1 });

    // Schema mismatch at revision 1
    engine.observe({
      projectId: "proj-a",
      sessionId: "sess-1",
      capabilityId: "github__create_issue",
      target: "repo/issues",
      ok: false,
      errorText: "Unknown parameter 'assignee_id'",
      capabilityRevision: 1,
    });
    const schemaFact = engine.observe({
      projectId: "proj-a",
      sessionId: "sess-1",
      capabilityId: "github__create_issue",
      target: "repo/issues",
      ok: true,
      capabilityRevision: 1,
    });
    assert.ok(schemaFact);
    assert.equal(schemaFact.category, "tool_schema_mismatch");
    assert.equal(schemaFact.capabilityRevision, 1);

    // Non-schema fact at revision 1 should NOT be invalidated by revision bump
    engine.observe({
      projectId: "proj-a",
      sessionId: "sess-1",
      capabilityId: "fastsh__run",
      target: "build.ps1",
      ok: false,
      errorText: "The token '&&' is not a valid statement separator",
      capabilityRevision: 1,
    });
    const shellFact = engine.observe({
      projectId: "proj-a",
      sessionId: "sess-1",
      capabilityId: "fastsh__run",
      target: "build.ps1",
      ok: true,
      capabilityRevision: 1,
    });
    assert.ok(shellFact);

    const invalidatedCount = engine.invalidateByRevision("proj-a", 2);
    assert.equal(invalidatedCount, 1);
    assert.equal(engine.getFact(schemaFact.id)?.state, "invalidated");
    assert.equal(engine.getFact(shellFact.id)?.state, "active");

    db.close();
  });

  it("enforces strict project isolation and blocks/redacts secrets before SQLite writes", () => {
    const db = createTestDb();
    const engine = new ExperienceEngine(db, { minConfirmations: 1 });

    // Project A fact
    engine.observe({
      projectId: "proj-a",
      sessionId: "sess-1",
      capabilityId: "fastsh__run",
      target: "build.ps1",
      ok: false,
      errorText: "'fd' is not recognized as the name of a cmdlet",
    });
    const projAFact = engine.observe({
      projectId: "proj-a",
      sessionId: "sess-1",
      capabilityId: "fastsh__run",
      target: "build.ps1",
      ok: true,
    });
    assert.ok(projAFact);

    // Project B must NEVER see Project A facts
    const projBMatches = engine.matchContextualFacts({
      projectId: "proj-b",
      sessionId: "sess-1",
      capabilityId: "fastsh__run",
    });
    assert.equal(projBMatches.length, 0);

    // Secret in errorText must be rejected and never persisted
    engine.observe({
      projectId: "proj-a",
      sessionId: "sess-2",
      capabilityId: "fastsh__run",
      target: "build.ps1",
      ok: false,
      errorText: "Cannot find module 'ghp_1234567890abcdef1234567890'",
    });
    const secretFact = engine.observe({
      projectId: "proj-a",
      sessionId: "sess-2",
      capabilityId: "fastsh__run",
      target: "build.ps1",
      ok: true,
    });
    assert.equal(secretFact, undefined);

    // Secret in contradiction detail must be redacted in SQLite evidence table
    engine.recordContradiction(
      projAFact.id,
      "sess-3",
      "Failed with Bearer super_secret_token_value_12345",
      false,
    );
    const evidenceRows = db
      .prepare("SELECT detail FROM governor_fact_evidence WHERE fact_id = ? AND kind = 'contradiction'")
      .all(projAFact.id) as Array<{ detail: string }>;
    assert.equal(evidenceRows.length, 1);
    assert.ok(!evidenceRows[0]?.detail.includes("super_secret_token_value_12345"));
    assert.ok(evidenceRows[0]?.detail.includes("[REDACTED]"));

    db.close();
  });
});
