import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { BudgetedJudgeRunner, type GovernorJudgeProvider } from "../src/governor/judge.ts";
import { ResourceOptimizer } from "../src/governor/resource-optimizer.ts";
import type { GovernorJudgeRequest, GovernorJudgeVerdict } from "../src/governor/types.ts";

function seedEvidence(
  optimizer: ResourceOptimizer,
  projectId: string,
  sessions = 5,
  promptsPerSession = 2,
): void {
  for (let s = 1; s <= sessions; s++) {
    for (let p = 1; p <= promptsPerSession; p++) {
      optimizer.recordSessionPrompt(projectId, `s${s}`);
    }
  }
}

describe("ResourceOptimizer", () => {
  it("1. proposes and excludes an unused tool once evidence threshold is met", () => {
    const db = new DatabaseSync(":memory:");
    const optimizer = new ResourceOptimizer(db, { minSessions: 3, minPrompts: 6 });

    // Below evidence threshold -> no proposals
    optimizer.recordSessionPrompt("proj-1", "s1");
    assert.deepEqual(
      optimizer.computeProposals({
        projectId: "proj-1",
        candidates: [{ serverId: "legacy-jira", capabilityId: "legacy-jira__list_issues", schemaTokensEst: 120 }],
      }),
      [],
    );

    // Meet evidence threshold
    seedEvidence(optimizer, "proj-1", 3, 2);

    const proposals = optimizer.computeProposals({
      projectId: "proj-1",
      candidates: [
        { serverId: "legacy-jira", capabilityId: "legacy-jira__list_issues", schemaTokensEst: 120 },
      ],
    });

    assert.equal(proposals.length, 1);
    assert.equal(proposals[0].serverId, "legacy-jira");
    assert.equal(proposals[0].capabilityId, "legacy-jira__list_issues");
    assert.equal(proposals[0].targetKind, "capability");
    assert.equal(proposals[0].recommendedLevel, "discovery_exclude");
    assert.equal(proposals[0].uses, 0);

    const res = optimizer.restrictCapability(
      "proj-1",
      "legacy-jira",
      "legacy-jira__list_issues",
      "discovery_exclude",
      proposals[0].reason,
    );
    assert.equal(res.applied, true);
    assert.equal(res.advisoryOnly, false);
    assert.ok(optimizer.getExcludedCapabilities("proj-1").has("legacy-jira__list_issues"));
  });

  it("2. proposes rarely-used high-schema-cost tool for context_exclude", () => {
    const db = new DatabaseSync(":memory:");
    const optimizer = new ResourceOptimizer(db, {
      minSessions: 3,
      minPrompts: 6,
      rareUseThreshold: 1,
    });
    seedEvidence(optimizer, "proj-1", 3, 2);

    optimizer.recordUsage({
      projectId: "proj-1",
      sessionId: "s1",
      serverId: "heavy-crm",
      capabilityId: "heavy-crm__export_schema",
      ok: true,
      bytesOut: 512,
    });

    const proposals = optimizer.computeProposals({
      projectId: "proj-1",
      candidates: [
        { serverId: "heavy-crm", capabilityId: "heavy-crm__export_schema", schemaTokensEst: 450 },
        { serverId: "heavy-crm", capabilityId: "heavy-crm__tiny_ping", schemaTokensEst: 50 },
      ],
    });

    const heavy = proposals.find((p) => p.capabilityId === "heavy-crm__export_schema");
    assert.ok(heavy, "expected high-schema rarely-used capability to be proposed");
    assert.equal(heavy.recommendedLevel, "context_exclude");
    assert.equal(heavy.estimatedSchemaTokensSaved, 450);
    assert.equal(heavy.uses, 1);
  });

  it("3. spares task-needed tool when taskQuery strongly matches capability or server", () => {
    const db = new DatabaseSync(":memory:");
    const optimizer = new ResourceOptimizer(db, { minSessions: 3, minPrompts: 6 });
    seedEvidence(optimizer, "proj-1", 3, 2);

    const proposals = optimizer.computeProposals({
      projectId: "proj-1",
      taskQuery: "Deploy stripe billing webhook and check invoices",
      candidates: [
        { serverId: "stripe", capabilityId: "stripe__list_invoices", schemaTokensEst: 300 },
        { serverId: "unused-slack", capabilityId: "unused-slack__post_message", schemaTokensEst: 300 },
      ],
    });

    assert.equal(proposals.length, 1);
    assert.equal(proposals[0].serverId, "unused-slack");
  });

  it("4. never proposes or restricts protected core servers and treats disabled/auth_revoked as advisory only", () => {
    const db = new DatabaseSync(":memory:");
    const optimizer = new ResourceOptimizer(db, {
      minSessions: 2,
      minPrompts: 4,
      protectedServers: ["custom-core"],
    });
    seedEvidence(optimizer, "proj-1", 3, 2);

    const proposals = optimizer.computeProposals({
      projectId: "proj-1",
      candidates: [
        { serverId: "codemode", available: false },
        { serverId: "fastsh" },
        { serverId: "codeops" },
        { serverId: "capability-wiki" },
        { serverId: "custom-core" },
      ],
    });

    assert.equal(proposals.length, 0);
    assert.equal(optimizer.restrictServer("proj-1", "fastsh", "discovery_exclude").applied, false);
    assert.equal(optimizer.restrictCapability("proj-1", "codemode", "codemode__execute", "discovery_exclude").applied, false);
    assert.equal(optimizer.getExcludedServers("proj-1").size, 0);

    // disabled / auth_revoked must be advisory-only and never mutate exclusion tables
    const advisoryDisabled = optimizer.restrictServer("proj-1", "other-srv", "disabled", "policy");
    assert.equal(advisoryDisabled.applied, false);
    assert.equal(advisoryDisabled.advisoryOnly, true);
    assert.equal(optimizer.getExcludedServers("proj-1").has("other-srv"), false);

    const advisoryRevoked = optimizer.restrictCapability(
      "proj-1",
      "other-srv",
      "other-srv__admin",
      "auth_revoked",
      "security",
    );
    assert.equal(advisoryRevoked.applied, false);
    assert.equal(advisoryRevoked.advisoryOnly, true);
    assert.equal(optimizer.getExcludedCapabilities("proj-1").has("other-srv__admin"), false);
  });

  it("5. restore sets kept = 1 preventing automatic re-pruning", () => {
    const db = new DatabaseSync(":memory:");
    const optimizer = new ResourceOptimizer(db, { minSessions: 2, minPrompts: 4 });
    seedEvidence(optimizer, "proj-1", 3, 2);

    optimizer.restrictServer("proj-1", "github", "discovery_exclude", "unused");
    assert.ok(optimizer.getExcludedServers("proj-1").has("github"));

    optimizer.restoreServer("proj-1", "github");
    assert.equal(optimizer.getExcludedServers("proj-1").has("github"), false);

    // Auto proposal must skip kept = 1
    const proposals = optimizer.computeProposals({
      projectId: "proj-1",
      candidates: [{ serverId: "github", schemaTokensEst: 400 }],
    });
    assert.equal(proposals.length, 0);

    const audit = optimizer.reAudit("proj-1");
    assert.ok(audit.keptServers.some((s) => s.serverId === "github"));
  });

  it("6. auto-unprunes erroneously pruned item on explicit use and surfaces it in reAudit", () => {
    const db = new DatabaseSync(":memory:");
    const optimizer = new ResourceOptimizer(db, { minSessions: 2, minPrompts: 4 });
    seedEvidence(optimizer, "proj-1", 3, 2);

    optimizer.restrictServer("proj-1", "notion", "discovery_exclude", "unused");
    optimizer.restrictCapability("proj-1", "notion", "notion__search", "discovery_exclude", "unused");
    assert.ok(optimizer.getExcludedServers("proj-1").has("notion"));
    assert.ok(optimizer.getExcludedCapabilities("proj-1").has("notion__search"));

    // Explicit usage auto-unprunes both
    optimizer.recordUsage({
      projectId: "proj-1",
      sessionId: "s4",
      serverId: "notion",
      capabilityId: "notion__search",
      ok: true,
      bytesOut: 256,
    });

    assert.equal(optimizer.getExcludedServers("proj-1").has("notion"), false);
    assert.equal(optimizer.getExcludedCapabilities("proj-1").has("notion__search"), false);

    const audit = optimizer.reAudit("proj-1");
    assert.ok(
      audit.erroneousPrunes.some((e) => e.targetKind === "server" && e.serverId === "notion"),
      "expected erroneously pruned server in reAudit",
    );
    assert.ok(
      audit.erroneousPrunes.some(
        (e) => e.targetKind === "capability" && e.capabilityId === "notion__search",
      ),
      "expected erroneously pruned capability in reAudit",
    );
  });

  it("7. proposes unavailable server immediately for discovery_exclude with reason server_unavailable", () => {
    const db = new DatabaseSync(":memory:");
    const optimizer = new ResourceOptimizer(db, { minSessions: 10, minPrompts: 20 });

    // Even with zero sessions/prompts evidence, unavailable server is proposed
    const proposals = optimizer.computeProposals({
      projectId: "proj-1",
      candidates: [{ serverId: "down-server", available: false, schemaTokensEst: 300 }],
    });

    assert.equal(proposals.length, 1);
    assert.equal(proposals[0].serverId, "down-server");
    assert.equal(proposals[0].recommendedLevel, "discovery_exclude");
    assert.equal(proposals[0].reason, "server_unavailable");
  });

  it("8. evaluateWithJudge approves prune verdicts and fails open (keep) on abstain/error", async () => {
    const db = new DatabaseSync(":memory:");
    const optimizer = new ResourceOptimizer(db, { minSessions: 2, minPrompts: 4 });
    seedEvidence(optimizer, "proj-1", 3, 2);

    const proposals = optimizer.computeProposals({
      projectId: "proj-1",
      candidates: [
        { serverId: "srv-prune", schemaTokensEst: 300 },
        { serverId: "srv-abstain", schemaTokensEst: 300 },
      ],
    });
    assert.equal(proposals.length, 2);

    const mockProvider: GovernorJudgeProvider = {
      modelId: "mock-judge",
      async evaluate(req: GovernorJudgeRequest): Promise<GovernorJudgeVerdict> {
        const proposal = req.context?.proposal as { serverId?: string } | undefined;
        if (proposal?.serverId === "srv-prune") {
          return {
            verdict: "prune",
            confidence: 0.9,
            reason: "unused",
            promptTokens: 20,
            completionTokens: 5,
            costUsd: 0.001,
            latencyMs: 5,
            modelId: "mock-judge",
          };
        }
        return {
          verdict: "abstain",
          confidence: 0,
          reason: "uncertain",
          promptTokens: 20,
          completionTokens: 5,
          costUsd: 0.001,
          latencyMs: 5,
          modelId: "mock-judge",
        };
      },
    };

    const runner = new BudgetedJudgeRunner(mockProvider, {
      enabled: true,
      maxCostUsdPerSession: 1,
      minIntervalCalls: 1,
    });

    const approved = await optimizer.evaluateWithJudge(proposals, "refactor db", runner, "s1");
    assert.equal(approved.length, 1);
    assert.equal(approved[0].serverId, "srv-prune");
  });
});
