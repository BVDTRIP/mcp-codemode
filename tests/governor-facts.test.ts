import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { FactDistiller } from "../src/governor/fact-distiller.ts";

function createDb(t: test.TestContext): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  return db;
}

test("test_learns_missing_binary_and_shell_mismatch", (t) => {
  const db = createDb(t);
  const distiller = new FactDistiller(db);
  const projectId = "proj-env";
  const sessionId = "sess-1";

  // 1. Failing fastsh__run with missing binary, followed by recovery
  distiller.observeInvocation({
    projectId,
    sessionId,
    capabilityId: "fastsh__run",
    ok: false,
    errorText: "'pwsh' is not recognized as the name of a cmdlet, function, script file, or operable program.",
    commandOrTarget: "pwsh -Command Get-Date",
  });

  const committed = distiller.observeInvocation({
    projectId,
    sessionId,
    capabilityId: "fastsh__run",
    ok: true,
    commandOrTarget: "powershell -Command Get-Date",
  });

  assert.ok(committed, "expected distilled fact after failure-to-recovery");
  assert.equal(committed.category, "missing_binary");
  assert.match(committed.factText, /pwsh/i);
  assert.equal(committed.hits, 1);

  // Repeat same failure + recovery -> deduplicated, hits increments
  distiller.observeInvocation({
    projectId,
    sessionId,
    capabilityId: "fastsh__run",
    ok: false,
    errorText: "'pwsh' is not recognized as the name of a cmdlet, function, script file, or operable program.",
    commandOrTarget: "pwsh -v",
  });
  const repeated = distiller.observeInvocation({
    projectId,
    sessionId,
    capabilityId: "fastsh__run",
    ok: true,
    commandOrTarget: "powershell -v",
  });

  assert.ok(repeated);
  assert.equal(repeated.id, committed.id);
  assert.equal(repeated.hits, 2);

  let facts = distiller.getProjectFacts(projectId);
  assert.equal(facts.length, 1);
  assert.equal(facts[0].hits, 2);

  // 2. Shell syntax mismatch + recovery
  distiller.observeInvocation({
    projectId,
    sessionId,
    capabilityId: "fastsh__run",
    ok: false,
    errorText: "The token '&&' is not a valid statement separator in this version.",
    commandOrTarget: "npm run build && npm test",
  });
  const shellFact = distiller.observeInvocation({
    projectId,
    sessionId,
    capabilityId: "fastsh__run",
    ok: true,
    commandOrTarget: "npm run build; npm test",
  });

  assert.ok(shellFact);
  assert.equal(shellFact.category, "shell_syntax");
  assert.match(shellFact.factText, /&&/);

  facts = distiller.getProjectFacts(projectId);
  assert.equal(facts.length, 2);
});

test("test_rejects_or_redacts_secrets", (t) => {
  const db = createDb(t);
  const distiller = new FactDistiller(db);
  const projectId = "proj-sec";
  const sessionId = "sess-sec";

  const ghSecret = "ghp_1234567890abcdefghijklmnopqrstuvwx";
  const antSecret = "sk-ant-api03-secretvalue1234567890";

  distiller.observeInvocation({
    projectId,
    sessionId,
    capabilityId: "fastsh__run",
    ok: false,
    errorText: `'${ghSecret}' is not recognized as the name of a cmdlet`,
    commandOrTarget: `curl -H "Authorization: Bearer ${ghSecret}"`,
  });
  distiller.observeInvocation({
    projectId,
    sessionId,
    capabilityId: "fastsh__run",
    ok: true,
  });

  distiller.observeInvocation({
    projectId,
    sessionId,
    capabilityId: "fastsh__run",
    ok: false,
    errorText: `Cannot find module '${antSecret}' in /app`,
    commandOrTarget: `API_KEY="${antSecret}" node index.js`,
  });
  distiller.observeInvocation({
    projectId,
    sessionId,
    capabilityId: "fastsh__run",
    ok: true,
  });

  const rows = db
    .prepare(`SELECT fact_text, fingerprint FROM governor_facts WHERE project_id = ?`)
    .all(projectId) as Array<{ fact_text: string; fingerprint: string }>;

  for (const row of rows) {
    assert.ok(!row.fact_text.includes(ghSecret), "raw GitHub secret leaked into fact_text");
    assert.ok(!row.fingerprint.includes(ghSecret), "raw GitHub secret leaked into fingerprint");
    assert.ok(!row.fact_text.includes(antSecret), "raw Anthropic secret leaked into fact_text");
    assert.ok(!row.fingerprint.includes(antSecret), "raw Anthropic secret leaked into fingerprint");
  }

  for (const fact of distiller.getProjectFacts(projectId)) {
    assert.ok(!fact.factText.includes(ghSecret));
    assert.ok(!fact.factText.includes(antSecret));
  }
});

test("test_enforces_4_facts_and_150_token_cap", (t) => {
  const db = createDb(t);
  const distiller = new FactDistiller(db);
  const projectId = "proj-cap";

  for (let i = 1; i <= 10; i++) {
    const sess = `sess-${i}`;
    distiller.observeInvocation({
      projectId,
      sessionId: sess,
      capabilityId: "fastsh__run",
      ok: false,
      errorText: `'missing_tool_with_descriptive_name_${i}' is not recognized as the name of a cmdlet`,
    });
    distiller.observeInvocation({
      projectId,
      sessionId: sess,
      capabilityId: "fastsh__run",
      ok: true,
    });
  }

  const facts = distiller.getProjectFacts(projectId);
  assert.equal(facts.length, 4, "must cap project facts at 4");

  const block = distiller.consumeSessionInjection(projectId, "sess-inject");
  assert.ok(block, "expected injection block");
  assert.ok(block.length <= 600, `injection block exceeded 600 chars: ${block.length}`);

  const bullets = block.split("\n").filter((line) => line.startsWith("- "));
  assert.ok(bullets.length >= 1 && bullets.length <= 4, `expected 1..4 bullets, got ${bullets.length}`);

  // Verify pruneFacts single + all
  const deletedOne = distiller.pruneFacts(projectId, facts[0].id);
  assert.equal(deletedOne, 1);
  const deletedRest = distiller.pruneFacts(projectId);
  assert.ok(deletedRest >= 1);
  assert.equal(distiller.getProjectFacts(projectId).length, 0);
});

test("test_injects_once_per_session", (t) => {
  const db = createDb(t);
  const distiller = new FactDistiller(db);
  const projectId = "proj-once";

  assert.equal(distiller.consumeSessionInjection(projectId, "sess-empty"), undefined);

  distiller.observeInvocation({
    projectId,
    sessionId: "sess-learn",
    capabilityId: "fastsh__run",
    ok: false,
    errorText: "'rg' is not recognized as the name of a cmdlet",
  });
  distiller.observeInvocation({
    projectId,
    sessionId: "sess-learn",
    capabilityId: "fastsh__run",
    ok: true,
  });

  const first = distiller.consumeSessionInjection(projectId, "sess-A");
  assert.ok(first, "first injection for sess-A should return facts block");
  assert.match(first, /rg/i);

  const second = distiller.consumeSessionInjection(projectId, "sess-A");
  assert.equal(second, undefined, "second injection for same session must return undefined");

  const otherSession = distiller.consumeSessionInjection(projectId, "sess-B");
  assert.ok(otherSession, "new session should receive the facts block");
  assert.match(otherSession, /rg/i);
});
