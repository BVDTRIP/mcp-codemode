import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import {
  CapabilityPruner,
  PROTECTED_CORE_SERVERS,
} from "../src/governor/capability-pruner.ts";

function createTestDb(): DatabaseSync {
  return new DatabaseSync(":memory:");
}

function seedEvidence(
  pruner: CapabilityPruner,
  projectId: string,
  sessions = 5,
  promptsPerSession = 2
): void {
  for (let s = 1; s <= sessions; s++) {
    const sessionId = `s${s}`;
    for (let p = 0; p < promptsPerSession; p++) {
      pruner.recordSessionPrompt(projectId, sessionId);
    }
  }
}

describe("CapabilityPruner", () => {
  it("test_protected_core_servers_never_proposed_or_pruned", () => {
    const db = createTestDb();
    try {
      const pruner = new CapabilityPruner(db);
      seedEvidence(pruner, "proj-1", 5, 2);

      const coreServers = ["codemode", "fastsh", "codeops", "capability-wiki"];
      for (const srv of coreServers) {
        assert.equal(PROTECTED_CORE_SERVERS.has(srv), true);
        assert.equal(pruner.isProtected(srv), true);
        assert.equal(pruner.isProtected(`  ${srv.toUpperCase()}  `), true);
        assert.equal(pruner.pruneServer("proj-1", srv, "attempt"), false);
      }

      const proposals = pruner.computeProposals("proj-1", coreServers);
      assert.deepEqual(proposals, []);
      assert.equal(pruner.getPrunedServers("proj-1").size, 0);
    } finally {
      db.close();
    }
  });

  it("test_proposes_zero_use_server_after_evidence_threshold", () => {
    const db = createTestDb();
    try {
      const pruner = new CapabilityPruner(db);
      const enabled = ["codemode", "github", "unused-srv"];

      // Below evidence threshold (4 sessions, 8 prompts) -> no proposals
      seedEvidence(pruner, "proj-1", 4, 2);
      pruner.recordServerUse("proj-1", "s1", "github", "github__list_issues");
      assert.deepEqual(pruner.computeProposals("proj-1", enabled), []);

      // Reach >=5 sessions and >=10 prompts
      pruner.recordSessionPrompt("proj-1", "s5");
      pruner.recordSessionPrompt("proj-1", "s5");

      const proposals = pruner.computeProposals("proj-1", enabled);
      assert.equal(proposals.length, 1);
      assert.deepEqual(proposals[0], {
        projectId: "proj-1",
        serverId: "unused-srv",
        reason: "Zero uses across 5 sessions / 10 prompts",
        sessionsObserved: 5,
        promptsObserved: 10,
        uses: 0,
      });

      const usage = pruner.getUsage("proj-1");
      assert.equal(usage.length, 1);
      assert.equal(usage[0].projectId, "proj-1");
      assert.equal(usage[0].serverId, "github");
      assert.equal(usage[0].uses, 1);
      assert.ok(usage[0].lastUsedAt.length > 0);
    } finally {
      db.close();
    }
  });

  it("test_prune_and_unprune_roundtrip", () => {
    const db = createTestDb();
    try {
      const pruner = new CapabilityPruner(db);
      seedEvidence(pruner, "proj-1", 5, 2);

      assert.equal(pruner.pruneServer("proj-1", "unused-srv"), true);
      assert.equal(pruner.getPrunedServers("proj-1").has("unused-srv"), true);

      // Already pruned server is skipped in computeProposals
      assert.deepEqual(pruner.computeProposals("proj-1", ["unused-srv"]), []);

      assert.equal(pruner.unpruneServer("proj-1", "unused-srv"), true);
      assert.equal(pruner.getPrunedServers("proj-1").has("unused-srv"), false);
      assert.equal(pruner.unpruneServer("proj-1", "unused-srv"), false);
    } finally {
      db.close();
    }
  });

  it("test_auto_unprunes_on_explicit_use", () => {
    const db = createTestDb();
    try {
      const pruner = new CapabilityPruner(db);

      assert.equal(pruner.pruneServer("proj-1", "unused-srv", "manual"), true);
      assert.equal(pruner.getPrunedServers("proj-1").has("unused-srv"), true);

      pruner.recordServerUse("proj-1", "s9", "unused-srv");

      assert.equal(pruner.getPrunedServers("proj-1").has("unused-srv"), false);
      const usage = pruner.getUsage("proj-1");
      assert.equal(usage.length, 1);
      assert.equal(usage[0].serverId, "unused-srv");
      assert.equal(usage[0].uses, 1);
    } finally {
      db.close();
    }
  });
});
