import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  decideCapabilities,
  MAX_CANDIDATES_PER_STAGE,
  type CandidateCapability,
} from "../src/discovery/rizzo-decision-layer.ts";

function makeCandidates(): CandidateCapability[] {
  return [
    {
      id: "skill:rea-craft",
      kind: "skill",
      summary: "Reverse engineering analysis router and methodology",
      domain: "reverse_engineering",
      enabledInActiveProfile: true,
      prerequisiteOk: true,
    },
    {
      id: "mcp:graphify",
      kind: "mcp_server",
      summary: "Knowledge graph and call-graph AST analysis",
      domain: "reverse_engineering",
      enabledInActiveProfile: true,
      prerequisiteOk: true,
    },
    {
      id: "mcp:disabled-tool",
      kind: "mcp_server",
      summary: "Disabled reverse engineering helper",
      domain: "reverse_engineering",
      enabledInActiveProfile: false,
      prerequisiteOk: true,
    },
    {
      id: "skill:impeccable-video",
      kind: "skill",
      summary: "Video production and cinema pipeline",
      domain: "video",
      enabledInActiveProfile: true,
      prerequisiteOk: true,
    },
  ];
}

test("decideCapabilities runs 2-stage shared routing, enforces availability gate, and logs JSONL", async () => {
  const tmpLog = path.join(os.tmpdir(), `rizzo-decisions-${Date.now()}.jsonl`);
  let callCount = 0;

  const mockQuery = async ({ questions }: any) => {
    callCount += 1;
    if (callCount === 1) {
      return {
        ok: true,
        escalate: false,
        escalatedReason: null,
        answers: {
          primary_domain: {
            type: "choice",
            status: "ok",
            choice: "reverse_engineering",
            uncertainty: { top_probability: 0.92, unavailable_probability: 0.02 },
          },
          strategy: {
            type: "choice",
            status: "ok",
            choice: "workflow",
            uncertainty: { top_probability: 0.85, unavailable_probability: 0.03 },
          },
          need_more_discovery: {
            type: "boolean",
            status: "ok",
            value: false,
            probability_true_given_available: 0.1,
            uncertainty: { top_probability: 0.88, unavailable_probability: 0.02 },
          },
        },
        timing: { total_ms: 150 },
      };
    }
    const answers: Record<string, any> = {};
    for (const qid of Object.keys(questions)) {
      const activate = qid.includes("rea-craft") || qid.includes("graphify") || qid.includes("disabled-tool");
      answers[qid] = {
        type: "boolean",
        status: "ok",
        value: activate,
        probability_true_given_available: activate ? 0.9 : 0.08,
        uncertainty: { top_probability: 0.9, unavailable_probability: 0.02 },
      };
    }
    return { ok: true, escalate: false, escalatedReason: null, answers, timing: { total_ms: 140 } };
  };

  const result = await decideCapabilities({
    task: "Reverse engineer ELF binary and build call graph",
    candidates: makeCandidates(),
    queryFn: mockQuery,
    decisionLogPath: tmpLog,
  });

  assert.equal(callCount, 2);
  assert.equal(result.primaryDomain, "reverse_engineering");
  assert.equal(result.strategy, "workflow");
  assert.equal(result.escalateToLlm, false);
  assert.deepEqual(result.selectedSkills, ["skill:rea-craft"]);
  assert.deepEqual(result.selectedServers, ["mcp:graphify"]);
  assert.equal(result.blockedByAvailability.length, 1);
  assert.equal(result.blockedByAvailability[0].id, "mcp:disabled-tool");
  assert.ok(fs.existsSync(tmpLog));
  const logged = JSON.parse(fs.readFileSync(tmpLog, "utf8").trim());
  assert.equal(logged.decisionLogId, result.decisionLogId);
  fs.rmSync(tmpLog, { force: true });
});

test("decideCapabilities caps >26 domain/candidate options to <= MAX_CANDIDATES_PER_STAGE", async () => {
  const manyCandidates: CandidateCapability[] = Array.from({ length: 35 }, (_, i) => ({
    id: `skill:s_${i}`,
    kind: "skill",
    summary: `Skill ${i}`,
    domain: `dom_${i}`,
    enabledInActiveProfile: true,
    prerequisiteOk: true,
  }));

  let stage1OptionsCount = 0;
  let stage2QuestionsCount = 0;

  const mockQuery = async ({ questions }: any) => {
    if (questions.primary_domain) {
      stage1OptionsCount = questions.primary_domain.options.length;
      return {
        ok: true,
        escalate: false,
        escalatedReason: null,
        answers: {
          primary_domain: {
            type: "choice",
            status: "ok",
            choice: "dom_0",
            uncertainty: { top_probability: 0.9, unavailable_probability: 0.02 },
          },
          strategy: {
            type: "choice",
            status: "ok",
            choice: "direct",
            uncertainty: { top_probability: 0.85, unavailable_probability: 0.02 },
          },
          need_more_discovery: {
            type: "boolean",
            status: "ok",
            value: false,
            probability_true_given_available: 0.1,
            uncertainty: { top_probability: 0.9, unavailable_probability: 0.02 },
          },
        },
        timing: { total_ms: 100 },
      };
    }
    stage2QuestionsCount = Object.keys(questions).length;
    return { ok: true, escalate: false, escalatedReason: null, answers: {}, timing: { total_ms: 90 } };
  };

  await decideCapabilities({
    task: "Run dom_0 task",
    candidates: manyCandidates,
    queryFn: mockQuery,
  });

  assert.ok(stage1OptionsCount <= 26, `expected <= 26, got ${stage1OptionsCount}`);
  assert.ok(stage2QuestionsCount <= MAX_CANDIDATES_PER_STAGE);
});

test("decideCapabilities escalates to LLM when Rizzo abstains or returns low confidence", async () => {
  const mockQuery = async () => ({
    ok: true,
    escalate: true,
    escalatedReason: "primary_domain:uncertain",
    answers: {
      primary_domain: {
        type: "choice",
        status: "uncertain",
        choice: null,
        uncertainty: { top_probability: 0.41, unavailable_probability: 0.2 },
      },
    },
    timing: { total_ms: 110 },
  });

  const result = await decideCapabilities({
    task: "Do something vague",
    candidates: makeCandidates(),
    queryFn: mockQuery,
  });

  assert.equal(result.escalateToLlm, true);
  assert.ok(result.escalationReasons.length > 0);
});

test("decideCapabilities runs Stage 2 even when need_more_discovery is uncertain if primary_domain is confident", async () => {
  let calls = 0;
  const mockQuery = async ({ questions }: any) => {
    calls += 1;
    if (calls === 1) {
      return {
        ok: true,
        escalate: true,
        escalatedReason: "need_more_discovery:uncertain",
        answers: {
          primary_domain: {
            type: "choice",
            status: "ok",
            choice: "reverse_engineering",
            uncertainty: { top_probability: 0.91, unavailable_probability: 0.02 },
          },
          strategy: {
            type: "choice",
            status: "ok",
            choice: "workflow",
            uncertainty: { top_probability: 0.85, unavailable_probability: 0.02 },
          },
          need_more_discovery: {
            type: "boolean",
            status: "uncertain",
            value: null,
            uncertainty: { top_probability: 0.5, unavailable_probability: 0.1 },
          },
        },
        timing: { total_ms: 100 },
      };
    }
    const answers: Record<string, any> = {};
    for (const qid of Object.keys(questions)) {
      const hit = qid.includes("rea-craft") || qid.includes("graphify");
      answers[qid] = {
        type: "boolean",
        status: "ok",
        value: hit,
        probability_true_given_available: hit ? 0.9 : 0.05,
        uncertainty: { top_probability: 0.9, unavailable_probability: 0.02 },
      };
    }
    return { ok: true, escalate: false, escalatedReason: null, answers, timing: { total_ms: 90 } };
  };

  const result = await decideCapabilities({
    task: "Reverse engineer binary",
    candidates: makeCandidates(),
    queryFn: mockQuery,
  });

  assert.equal(calls, 2);
  assert.equal(result.escalateToLlm, false);
  assert.deepEqual(result.selectedSkills, ["skill:rea-craft"]);
  assert.deepEqual(result.selectedServers, ["mcp:graphify"]);
});
