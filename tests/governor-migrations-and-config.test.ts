import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { ExecutionGovernor } from "../src/governor/index.ts";
import {
  DEFAULT_GOVERNOR_CONFIG,
  resolveGovernorConfig,
} from "../src/governor/config.ts";
import {
  GOVERNOR_SCHEMA_VERSION,
  applyGovernorMigrations,
} from "../src/governor/migrations.ts";
import {
  BudgetedJudgeRunner,
  NoopGovernorJudge,
  type GovernorJudgeProvider,
} from "../src/governor/judge.ts";
import type {
  GovernorJudgeRequest,
  GovernorJudgeVerdict,
} from "../src/governor/types.ts";

function createDb(t: test.TestContext): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  return db;
}

function withEnv(
  t: test.TestContext,
  overrides: Record<string, string | undefined>,
): void {
  const prev = new Map<string, string | undefined>();
  const keys = [
    "CODEMODE_GOVERNOR",
    "CODEMODE_DISABLE_GOVERNOR",
    "CODEMODE_GOVERNOR_MODE",
    "CODEMODE_GOVERNOR_EXPERIENCE",
    "CODEMODE_GOVERNOR_OPTIMIZER",
    "CODEMODE_GOVERNOR_GUARD",
    "CODEMODE_GOVERNOR_CONTEXT",
    "CODEMODE_GOVERNOR_ACCOUNTING",
    "CODEMODE_GOVERNOR_JUDGE",
    ...Object.keys(overrides),
  ];
  for (const key of new Set(keys)) {
    prev.set(key, process.env[key]);
    delete process.env[key];
  }
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined) {
      delete process.env[k];
    } else {
      process.env[k] = v;
    }
  }
  t.after(() => {
    for (const [k, v] of prev.entries()) {
      if (v === undefined) {
        delete process.env[k];
      } else {
        process.env[k] = v;
      }
    }
  });
}

test("adaptive runtime opt-outs skip subsystem work but retain observation", (t) => {
  withEnv(t, {
    CODEMODE_GOVERNOR_EXPERIENCE: "0",
    CODEMODE_GOVERNOR_OPTIMIZER: "0",
    CODEMODE_GOVERNOR_GUARD: "0",
    CODEMODE_GOVERNOR_ACCOUNTING: "0",
  });
  const governor = new ExecutionGovernor(createDb(t));
  const experience = t.mock.method(governor.experience, "observe");
  const optimizer = t.mock.method(governor.optimizer, "recordUsage");
  const guard = t.mock.method(governor.guard, "recordInvocation");
  governor.observeToolInvocation({
    hostId: "codemode", eventId: "opt-out", observationMode: "partial",
    projectId: "p", sessionId: "s", executionMode: "single", capabilityId: "test__read", ok: true,
  });
  assert.equal(experience.mock.callCount(), 0);
  assert.equal(optimizer.mock.callCount(), 0);
  assert.equal(guard.mock.callCount(), 0);
  assert.equal(governor.accounting.getSummary("p").eventCount, 0);
  assert.equal(governor.ingestor.getObservedEvents("p").length, 1);
});

test("context payload observation accounts only delivered text and emitted advisory", (t) => {
  withEnv(t, {});
  const governor = new ExecutionGovernor(createDb(t));
  const payload = { projectId: "p", sessionId: "s", capabilityId: "test__read", payloadText: "value" };
  assert.equal(governor.observeReturnedPayload(payload), undefined);
  assert.match(governor.observeReturnedPayload(payload) ?? "", /Duplicate payload/);
  const summary = governor.accounting.getSummary("p");
  assert.ok(summary.finalTokens > 0);
  assert.equal(summary.finalTokens, summary.baselineTokens);
  assert.equal(summary.grossSavedTokens, 0);
  assert.ok(summary.netSavedTokens < 0);
});

function getTableNames(db: DatabaseSync): Set<string> {
  const rows = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all() as Array<{ name: string }>;
  return new Set(rows.map((r) => r.name));
}

function getColumnNames(db: DatabaseSync, table: string): Set<string> {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{
    name: string;
  }>;
  return new Set(rows.map((r) => r.name));
}

test("migrations: clean DB applies v2 schema and is idempotent", (t) => {
  const db = createDb(t);

  const first = applyGovernorMigrations(db);
  assert.equal(first.version, GOVERNOR_SCHEMA_VERSION);
  assert.equal(first.version, 2);
  assert.ok(first.appliedSteps.length > 0);

  const tables = getTableNames(db);
  const expectedTables = [
    "governor_schema_meta",
    "governor_turn_envelopes",
    "governor_loop_events",
    "governor_facts",
    "governor_server_usage",
    "governor_project_activity",
    "governor_pruned_servers",
    "governor_fact_evidence",
    "governor_capability_usage",
    "governor_pruned_capabilities",
    "governor_accounting_ledger",
    "governor_observed_events",
  ];
  for (const table of expectedTables) {
    assert.ok(tables.has(table), `expected table ${table} to exist`);
  }

  const factCols = getColumnNames(db, "governor_facts");
  for (const col of [
    "scope",
    "state",
    "detector_json",
    "confirmations",
    "contradictions",
    "capability_revision",
    "version",
  ]) {
    assert.ok(factCols.has(col), `expected governor_facts.${col}`);
  }

  const prunedCols = getColumnNames(db, "governor_pruned_servers");
  for (const col of ["restriction_level", "kept"]) {
    assert.ok(prunedCols.has(col), `expected governor_pruned_servers.${col}`);
  }

  const meta = db
    .prepare("SELECT value FROM governor_schema_meta WHERE key = 'schema_version'")
    .get() as { value: string } | undefined;
  assert.equal(meta?.value, "2");

  const second = applyGovernorMigrations(db);
  assert.equal(second.version, 2);
  assert.deepEqual(second.appliedSteps, []);
});

test("migrations: upgrades legacy v1 DB preserving existing rows with default v2 columns", (t) => {
  const db = createDb(t);

  // Create exact v1 tables without v2 columns
  db.exec(`
    CREATE TABLE governor_turn_envelopes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      tool_calls INTEGER NOT NULL,
      resolved INTEGER NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE governor_loop_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      reason TEXT NOT NULL,
      tool_calls INTEGER NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE governor_facts (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      category TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      fact_text TEXT NOT NULL,
      hits INTEGER NOT NULL DEFAULT 1,
      confidence REAL NOT NULL DEFAULT 0.7,
      updated_at TEXT NOT NULL,
      UNIQUE(project_id, fingerprint)
    );
    CREATE TABLE governor_server_usage (
      project_id TEXT NOT NULL,
      server_id TEXT NOT NULL,
      uses INTEGER NOT NULL DEFAULT 0,
      last_used_at TEXT NOT NULL,
      PRIMARY KEY(project_id, server_id)
    );
    CREATE TABLE governor_project_activity (
      project_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      prompts INTEGER NOT NULL DEFAULT 1,
      updated_at TEXT NOT NULL,
      PRIMARY KEY(project_id, session_id)
    );
    CREATE TABLE governor_pruned_servers (
      project_id TEXT NOT NULL,
      server_id TEXT NOT NULL,
      reason TEXT NOT NULL,
      pruned_at TEXT NOT NULL,
      PRIMARY KEY(project_id, server_id)
    );
  `);

  db.prepare(
    `INSERT INTO governor_facts (id, project_id, category, fingerprint, fact_text, hits, confidence, updated_at)
     VALUES ('f1', 'proj-1', 'missing_binary', 'fp-1', 'Use python3 instead of python', 3, 0.85, '2026-01-01T00:00:00.000Z')`,
  ).run();

  db.prepare(
    `INSERT INTO governor_pruned_servers (project_id, server_id, reason, pruned_at)
     VALUES ('proj-1', 'unused-srv', 'zero_uses', '2026-01-01T00:00:00.000Z')`,
  ).run();

  const res = applyGovernorMigrations(db);
  assert.equal(res.version, 2);
  assert.ok(res.appliedSteps.length > 0);

  const fact = db
    .prepare("SELECT * FROM governor_facts WHERE id = 'f1'")
    .get() as Record<string, unknown>;
  assert.equal(fact.fact_text, "Use python3 instead of python");
  assert.equal(fact.hits, 3);
  assert.equal(fact.scope, "project");
  assert.equal(fact.state, "active");
  assert.equal(fact.detector_json, null);
  assert.equal(fact.confirmations, 1);
  assert.equal(fact.contradictions, 0);
  assert.equal(fact.capability_revision, null);
  assert.equal(fact.version, 1);

  const pruned = db
    .prepare(
      "SELECT * FROM governor_pruned_servers WHERE project_id = 'proj-1' AND server_id = 'unused-srv'",
    )
    .get() as Record<string, unknown>;
  assert.equal(pruned.reason, "zero_uses");
  assert.equal(pruned.restriction_level, "discovery_exclude");
  assert.equal(pruned.kept, 0);

  const second = applyGovernorMigrations(db);
  assert.equal(second.version, 2);
  assert.deepEqual(second.appliedSteps, []);
});

test("config: resolves default active config with judge disabled", (t) => {
  withEnv(t, {});
  const cfg = resolveGovernorConfig();
  assert.equal(cfg.mode, "active");
  assert.equal(cfg.experience.enabled, true);
  assert.equal(cfg.resourceOptimizer.enabled, true);
  assert.equal(cfg.executionGuard.enabled, true);
  assert.equal(cfg.contextOptimizer.enabled, true);
  assert.equal(cfg.accounting.enabled, true);
  assert.equal(cfg.judge.enabled, false);
  assert.deepEqual(cfg, DEFAULT_GOVERNOR_CONFIG);
});

test("config: supports disabled and observe_only mode env vars", (t) => {
  withEnv(t, { CODEMODE_GOVERNOR: "0" });
  assert.equal(resolveGovernorConfig().mode, "disabled");

  withEnv(t, { CODEMODE_GOVERNOR: "false" });
  assert.equal(resolveGovernorConfig().mode, "disabled");

  withEnv(t, { CODEMODE_DISABLE_GOVERNOR: "1" });
  assert.equal(resolveGovernorConfig().mode, "disabled");

  withEnv(t, { CODEMODE_DISABLE_GOVERNOR: "true" });
  assert.equal(resolveGovernorConfig().mode, "disabled");

  withEnv(t, { CODEMODE_GOVERNOR_MODE: "observe_only" });
  assert.equal(resolveGovernorConfig().mode, "observe_only");

  withEnv(t, { CODEMODE_GOVERNOR_MODE: "disabled" });
  assert.equal(resolveGovernorConfig().mode, "disabled");

  withEnv(t, { CODEMODE_GOVERNOR_MODE: "active" });
  assert.equal(resolveGovernorConfig().mode, "active");
});

test("config: supports per-subsystem env toggles and explicit overrides", (t) => {
  withEnv(t, {
    CODEMODE_GOVERNOR_EXPERIENCE: "0",
    CODEMODE_GOVERNOR_OPTIMIZER: "false",
    CODEMODE_GOVERNOR_GUARD: "0",
    CODEMODE_GOVERNOR_CONTEXT: "false",
    CODEMODE_GOVERNOR_ACCOUNTING: "0",
    CODEMODE_GOVERNOR_JUDGE: "1",
  });

  const cfg = resolveGovernorConfig();
  assert.equal(cfg.experience.enabled, false);
  assert.equal(cfg.resourceOptimizer.enabled, false);
  assert.equal(cfg.executionGuard.enabled, false);
  assert.equal(cfg.contextOptimizer.enabled, false);
  assert.equal(cfg.accounting.enabled, false);
  assert.equal(cfg.judge.enabled, true);

  const overridden = resolveGovernorConfig({
    mode: "observe_only",
    judge: { enabled: false, maxCostUsdPerSession: 0.05, minIntervalCalls: 10 },
  });
  assert.equal(overridden.mode, "observe_only");
  assert.equal(overridden.judge.enabled, false);
  assert.equal(overridden.judge.maxCostUsdPerSession, 0.05);
  assert.equal(overridden.judge.minIntervalCalls, 10);
});

test("judge: NoopGovernorJudge abstains with zero cost and latency", async () => {
  const judge = new NoopGovernorJudge();
  const verdict = await judge.evaluate({
    projectId: "proj-1",
    sessionId: "sess-1",
    kind: "loop_check",
    summary: "checking loop",
  });
  assert.equal(verdict.verdict, "abstain");
  assert.equal(verdict.costUsd, 0);
  assert.equal(verdict.promptTokens, 0);
  assert.equal(verdict.completionTokens, 0);
  assert.equal(verdict.latencyMs, 0);
});

test("judge: BudgetedJudgeRunner enforces enabled flag, interval gating, and cost cap", async () => {
  let calls = 0;
  const fakeProvider: GovernorJudgeProvider = {
    modelId: "test-judge-v1",
    async evaluate(_req: GovernorJudgeRequest): Promise<GovernorJudgeVerdict> {
      calls++;
      return {
        verdict: "nudge",
        confidence: 0.9,
        reason: "repeated edits",
        promptTokens: 100,
        completionTokens: 20,
        costUsd: 0.004,
        latencyMs: 12,
        modelId: "test-judge-v1",
      };
    },
  };

  // Disabled runner never invokes provider
  const disabledRunner = new BudgetedJudgeRunner(fakeProvider, {
    enabled: false,
    maxCostUsdPerSession: 0.01,
    minIntervalCalls: 2,
  });
  const disabledVerdict = await disabledRunner.evaluate({
    projectId: "proj-1",
    sessionId: "sess-1",
    kind: "loop_check",
    summary: "disabled test",
  });
  assert.equal(disabledVerdict.verdict, "abstain");
  assert.equal(calls, 0);

  // Enabled runner enforces minIntervalCalls and maxCostUsdPerSession
  const runner = new BudgetedJudgeRunner(fakeProvider, {
    enabled: true,
    maxCostUsdPerSession: 0.007,
    minIntervalCalls: 3,
  });

  const req = (sessionId: string): GovernorJudgeRequest => ({
    projectId: "proj-1",
    sessionId,
    kind: "loop_check",
    summary: "check",
  });

  // Call 1: allowed -> cost 0.004
  const v1 = await runner.evaluate(req("sess-a"));
  assert.equal(v1.verdict, "nudge");
  assert.equal(calls, 1);

  // Call 2 & 3: gated by minIntervalCalls = 3
  const v2 = await runner.evaluate(req("sess-a"));
  assert.equal(v2.verdict, "abstain");
  assert.equal(calls, 1);

  const v3 = await runner.evaluate(req("sess-a"));
  assert.equal(v3.verdict, "abstain");
  assert.equal(calls, 1);

  // Call 4: interval satisfied -> allowed -> total cost 0.008 >= 0.007
  const v4 = await runner.evaluate(req("sess-a"));
  assert.equal(v4.verdict, "nudge");
  assert.equal(calls, 2);

  // Advance interval (calls 5, 6) then call 7 should be blocked by cost cap
  await runner.evaluate(req("sess-a"));
  await runner.evaluate(req("sess-a"));
  const v7 = await runner.evaluate(req("sess-a"));
  assert.equal(v7.verdict, "abstain");
  assert.equal(calls, 2);

  // Separate session has its own budget
  const vOther = await runner.evaluate(req("sess-b"));
  assert.equal(vOther.verdict, "nudge");
  assert.equal(calls, 3);
});

test("judge: BudgetedJudgeRunner fails open on provider error and timeout", async () => {
  const failingProvider: GovernorJudgeProvider = {
    modelId: "failing-judge",
    async evaluate(): Promise<GovernorJudgeVerdict> {
      throw new Error("upstream 503");
    },
  };

  const runner = new BudgetedJudgeRunner(failingProvider, {
    enabled: true,
    maxCostUsdPerSession: 0.1,
    minIntervalCalls: 1,
  });

  const vErr = await runner.evaluate({
    projectId: "proj-1",
    sessionId: "sess-err",
    kind: "loop_check",
    summary: "boom",
  });
  assert.equal(vErr.verdict, "abstain");
  assert.equal(vErr.costUsd, 0);
  assert.ok(vErr.latencyMs >= 0);

  const slowProvider: GovernorJudgeProvider = {
    modelId: "slow-judge",
    async evaluate(): Promise<GovernorJudgeVerdict> {
      await new Promise((resolve) => setTimeout(resolve, 150));
      return {
        verdict: "proceed",
        confidence: 1,
        reason: "late",
        promptTokens: 10,
        completionTokens: 5,
        costUsd: 0.001,
        latencyMs: 150,
        modelId: "slow-judge",
      };
    },
  };

  const timeoutRunner = new BudgetedJudgeRunner(
    slowProvider,
    {
      enabled: true,
      maxCostUsdPerSession: 0.1,
      minIntervalCalls: 1,
    },
    { timeoutMs: 25 },
  );

  const vTimeout = await timeoutRunner.evaluate({
    projectId: "proj-1",
    sessionId: "sess-timeout",
    kind: "loop_check",
    summary: "slow",
  });
  assert.equal(vTimeout.verdict, "abstain");
  assert.equal(vTimeout.costUsd, 0);
  assert.ok(vTimeout.latencyMs >= 0);
});
