import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import {
  HOST_CAPABILITIES,
  ObservationIngestor,
  parseHostHookPayload,
} from "../src/governor/host-adapters.ts";
import type { GovernorObservationEvent } from "../src/governor/types.ts";

function createDb(t: test.TestContext): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  return db;
}

test("host-adapters: isolates separate sessions cleanly", (t) => {
  const db = createDb(t);
  const ingestor = new ObservationIngestor(db);

  ingestor.ingest({
    eventId: "ev-s1-1",
    hostId: "codemode",
    observationMode: "full",
    projectId: "proj-1",
    sessionId: "sess-a",
    turnId: "turn-1",
    executionMode: "single",
    capabilityId: "fastsh__run",
    serverId: "fastsh",
    ok: true,
  });

  ingestor.ingest({
    eventId: "ev-s2-1",
    hostId: "codemode",
    observationMode: "full",
    projectId: "proj-1",
    sessionId: "sess-b",
    turnId: "turn-1",
    executionMode: "single",
    capabilityId: "github__get_issue",
    serverId: "github",
    ok: true,
  });

  const sessA = ingestor.getObservedEvents("proj-1", { sessionId: "sess-a" });
  const sessB = ingestor.getObservedEvents("proj-1", { sessionId: "sess-b" });

  assert.equal(sessA.length, 1);
  assert.equal(sessA[0].eventId, "ev-s1-1");
  assert.equal(sessA[0].capabilityId, "fastsh__run");

  assert.equal(sessB.length, 1);
  assert.equal(sessB[0].eventId, "ev-s2-1");
  assert.equal(sessB[0].capabilityId, "github__get_issue");
});

test("host-adapters: preserves distinct turns within the same session", (t) => {
  const db = createDb(t);
  const ingestor = new ObservationIngestor(db);

  for (const [idx, turnId] of ["turn-1", "turn-2", "turn-3"].entries()) {
    ingestor.ingest({
      eventId: `ev-turn-${idx + 1}`,
      hostId: "codemode",
      observationMode: "full",
      projectId: "proj-1",
      sessionId: "sess-turns",
      turnId,
      executionMode: "single",
      capabilityId: "fastsh__run",
      serverId: "fastsh",
      ok: true,
    });
  }

  const all = ingestor.getObservedEvents("proj-1", { sessionId: "sess-turns" });
  assert.equal(all.length, 3);
  const turns = new Set(all.map((e) => e.turnId));
  assert.deepEqual(turns, new Set(["turn-1", "turn-2", "turn-3"]));

  const onlyTurn2 = ingestor.getObservedEvents("proj-1", {
    sessionId: "sess-turns",
    turnId: "turn-2",
  });
  assert.equal(onlyTurn2.length, 1);
  assert.equal(onlyTurn2[0].eventId, "ev-turn-2");
});

test("host-adapters: distinguishes aggregated workflow/code invocations vs atomic MCP calls", (t) => {
  const db = createDb(t);
  const ingestor = new ObservationIngestor(db);

  const events: GovernorObservationEvent[] = [
    {
      eventId: "ev-single-1",
      hostId: "codemode",
      observationMode: "full",
      projectId: "proj-modes",
      sessionId: "sess-1",
      turnId: "t1",
      executionMode: "single",
      invocationId: "inv-1",
      capabilityId: "fastsh__run",
      serverId: "fastsh",
      ok: true,
    },
    {
      eventId: "ev-code-1",
      hostId: "codemode",
      observationMode: "full",
      projectId: "proj-modes",
      sessionId: "sess-1",
      turnId: "t1",
      executionMode: "code",
      invocationId: "inv-code-1",
      capabilityId: "codemode__execute",
      serverId: "codemode",
      ok: true,
    },
    {
      eventId: "ev-workflow-1",
      hostId: "codemode",
      observationMode: "full",
      projectId: "proj-modes",
      sessionId: "sess-1",
      turnId: "t2",
      executionMode: "workflow",
      invocationId: "inv-wf-1",
      capabilityId: "codemode__execute",
      serverId: "codemode",
      ok: true,
    },
  ];

  for (const ev of events) {
    const res = ingestor.ingest(ev);
    assert.equal(res.accepted, true);
    assert.equal(res.duplicate, false);
  }

  const report = ingestor.getHostVisibilityReport("proj-modes");
  assert.equal(report.totalEvents, 3);
  assert.equal(report.byExecutionMode["single"], 1);
  assert.equal(report.byExecutionMode["code"], 1);
  assert.equal(report.byExecutionMode["workflow"], 1);

  const singleOnly = ingestor.getObservedEvents("proj-modes", {
    executionMode: "single",
  });
  const codeOnly = ingestor.getObservedEvents("proj-modes", {
    executionMode: "code",
  });
  assert.equal(singleOnly.length, 1);
  assert.equal(codeOnly.length, 1);
  assert.equal(singleOnly[0].eventId, "ev-single-1");
  assert.equal(codeOnly[0].eventId, "ev-code-1");
});

test("host-adapters: rejects duplicate event IDs cleanly with zero double counting", (t) => {
  const db = createDb(t);
  const ingestor = new ObservationIngestor(db);

  const ev: GovernorObservationEvent = {
    eventId: "ev-dedup-42",
    hostId: "claude-code",
    observationMode: "partial",
    projectId: "proj-dedup",
    sessionId: "sess-1",
    turnId: "t1",
    executionMode: "external_hook",
    capabilityId: "Bash",
    ok: true,
  };

  const first = ingestor.ingest(ev);
  assert.equal(first.accepted, true);
  assert.equal(first.duplicate, false);

  const second = ingestor.ingest(ev);
  assert.equal(second.accepted, false);
  assert.equal(second.duplicate, true);

  const report = ingestor.getHostVisibilityReport("proj-dedup");
  assert.equal(report.totalEvents, 1);
  assert.equal(report.byHost["claude-code"]?.count, 1);
});

test("host-adapters: same explicit eventId across different hosts/projects/sessions stays distinct", (t) => {
  const db = createDb(t);
  const ingestor = new ObservationIngestor(db);

  for (const hostId of ["codemode", "claude-code", "codex"] as const) {
    const res = ingestor.ingest({
      eventId: "shared-transport-id",
      hostId,
      observationMode: hostId === "codemode" ? "full" : "partial",
      projectId: `proj-${hostId}`,
      sessionId: `sess-${hostId}`,
      turnId: "t1",
      executionMode: hostId === "codemode" ? "single" : "external_hook",
      capabilityId: "Bash",
      ok: true,
    });
    assert.equal(res.accepted, true, `expected ${hostId} to be accepted`);
    assert.equal(res.duplicate, false);
  }

  const totals =
    ingestor.getObservedEvents("proj-codemode").length +
    ingestor.getObservedEvents("proj-claude-code").length +
    ingestor.getObservedEvents("proj-codex").length;
  assert.equal(totals, 3);
});

test("host-adapters: same explicit eventId with different scope keys stays distinct", (t) => {
  const db = createDb(t);
  const ingestor = new ObservationIngestor(db);

  const base = {
    eventId: "same-id-scope-diff",
    hostId: "claude-code" as const,
    observationMode: "partial" as const,
    projectId: "proj-x",
    sessionId: "sess-1",
    executionMode: "external_hook" as const,
    capabilityId: "Edit",
    ok: true,
  };

  assert.equal(ingestor.ingest(base).accepted, true);
  assert.equal(ingestor.ingest({ ...base, sessionId: "sess-2" }).accepted, true);
  assert.equal(ingestor.ingest({ ...base, projectId: "proj-y" }).accepted, true);

  assert.equal(ingestor.getObservedEvents("proj-x").length, 2);
  assert.equal(ingestor.getObservedEvents("proj-y").length, 1);
  assert.equal(ingestor.getHostVisibilityReport("proj-x").totalEvents, 2);
});

test("host-adapters: anonymous identical payload replays dedupe via deterministic fallback ID", (t) => {
  const db = createDb(t);
  const ingestor = new ObservationIngestor(db);

  const payload = {
    hook_event_name: "PostToolUse",
    session_id: "anon-sess",
    tool_use_id: undefined,
    tool_name: "Read",
    tool_input: { file_path: "src/a.ts" },
    duration_ms: 5,
  };

  const first = ingestor.ingest(parseHostHookPayload("claude-code", payload)!);
  assert.equal(first.accepted, true);
  assert.ok(first.event.eventId.startsWith("fallback:"));

  const replay = ingestor.ingest(parseHostHookPayload("claude-code", payload)!);
  assert.equal(replay.accepted, false);
  assert.equal(replay.duplicate, true);
  assert.equal(replay.event.eventId, first.event.eventId);

  assert.equal(ingestor.getObservedEvents("default").length, 1);
  assert.equal(ingestor.getHostVisibilityReport("default").totalEvents, 1);
});

test("host-adapters: anonymous distinct payloads get distinct fallback IDs", (t) => {
  const db = createDb(t);
  const ingestor = new ObservationIngestor(db);

  const a = parseHostHookPayload("claude-code", {
    hook_event_name: "PostToolUse",
    session_id: "anon-sess",
    tool_name: "Read",
    tool_input: { file_path: "src/a.ts" },
  });
  const b = parseHostHookPayload("claude-code", {
    hook_event_name: "PostToolUse",
    session_id: "anon-sess",
    tool_name: "Read",
    tool_input: { file_path: "src/b.ts" },
  });

  assert.ok(a !== null && b !== null);
  assert.notEqual(a.eventId, b.eventId);

  assert.equal(ingestor.ingest(a).accepted, true);
  assert.equal(ingestor.ingest(b).accepted, true);
  assert.equal(ingestor.getHostVisibilityReport("default").totalEvents, 2);
});

test("host-adapters: getObservedEvents returns original event IDs unchanged", (t) => {
  const db = createDb(t);
  const ingestor = new ObservationIngestor(db);

  ingestor.ingest({
    eventId: "orig-id-1",
    hostId: "codemode",
    observationMode: "full",
    projectId: "proj-id",
    sessionId: "sess-1",
    executionMode: "single",
    capabilityId: "fastsh__run",
    ok: true,
  });

  ingestor.ingest({
    eventId: "orig-id-2",
    hostId: "claude-code",
    observationMode: "partial",
    projectId: "proj-id",
    sessionId: "sess-1",
    executionMode: "external_hook",
    capabilityId: "Bash",
    ok: false,
  });

  const events = ingestor.getObservedEvents("proj-id");
  assert.deepEqual(
    events.map((e) => e.eventId).sort(),
    ["orig-id-1", "orig-id-2"],
  );
});

test("host-adapters: parses Claude Code PostToolUse hook payload accurately with secret redaction", () => {
  const rawPayload = {
    hook_event_name: "PostToolUse",
    session_id: "cc-sess-99",
    tool_use_id: "toolu_01ABC",
    turn_id: "turn-7",
    tool_name: "Edit",
    tool_input: {
      file_path: "https://admin:supersecretpass@internal.example.com/repo/config.ts",
      old_string: "a",
      new_string: "b",
    },
    tool_response: {
      is_error: true,
      error: "Auth failed with Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U and key sk-proj1234567890abcdef",
    },
    duration_ms: 85,
  };

  const parsed = parseHostHookPayload("claude-code", rawPayload, {
    projectId: "proj-cc",
  });

  assert.ok(parsed !== null);
  assert.equal(parsed.hostId, "claude-code");
  assert.equal(parsed.observationMode, "partial");
  assert.equal(parsed.projectId, "proj-cc");
  assert.equal(parsed.sessionId, "cc-sess-99");
  assert.equal(parsed.turnId, "turn-7");
  assert.equal(parsed.executionMode, "external_hook");
  assert.equal(parsed.invocationId, "toolu_01ABC");
  assert.equal(parsed.capabilityId, "Edit");
  assert.equal(parsed.ok, false);
  assert.equal(parsed.isEdit, true);
  assert.equal(parsed.durationMs, 85);

  // Secret redaction on both target and errorText
  assert.ok(parsed.target);
  assert.ok(!parsed.target.includes("supersecretpass"));
  assert.ok(parsed.target.includes("[REDACTED]"));

  assert.ok(parsed.errorText);
  assert.ok(!parsed.errorText.includes("sk-proj1234567890abcdef"));
  assert.ok(
    !parsed.errorText.includes("dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U"),
  );
  assert.ok(parsed.errorText.includes("Bearer [REDACTED]"));
});

test("host-adapters: hosts without hooks (generic / antigravity) honestly report partial mode and explicit blindspots", (t) => {
  assert.equal(HOST_CAPABILITIES.codemode.observationMode, "full");
  assert.equal(HOST_CAPABILITIES.antigravity.observationMode, "partial");
  assert.equal(HOST_CAPABILITIES.codex.observationMode, "partial");
  assert.equal(HOST_CAPABILITIES["claude-code"].observationMode, "partial");
  assert.equal(HOST_CAPABILITIES.opencode.observationMode, "partial");
  assert.equal(HOST_CAPABILITIES.generic.observationMode, "partial");
  assert.ok(HOST_CAPABILITIES.generic.blindspots.length > 0);
  assert.ok(HOST_CAPABILITIES.antigravity.blindspots.length > 0);

  const db = createDb(t);
  const ingestor = new ObservationIngestor(db);

  // Even if caller mistakenly passes observationMode: "full" for a partial host, ingestor enforces honesty
  const res = ingestor.ingest({
    eventId: "ev-generic-1",
    hostId: "generic",
    observationMode: "full",
    projectId: "proj-partial",
    sessionId: "sess-1",
    executionMode: "external_hook",
    capabilityId: "unknown_tool",
    ok: true,
  });
  assert.equal(res.accepted, true);
  assert.equal(res.event.observationMode, "partial");

  ingestor.ingest({
    eventId: "ev-agy-1",
    hostId: "antigravity",
    observationMode: "partial",
    projectId: "proj-partial",
    sessionId: "sess-1",
    executionMode: "single",
    capabilityId: "fastsh__run",
    serverId: "fastsh",
    ok: true,
  });

  const report = ingestor.getHostVisibilityReport("proj-partial");
  assert.equal(report.overallObservationMode, "partial");
  assert.equal(report.byHost["generic"]?.observationMode, "partial");
  assert.equal(report.byHost["antigravity"]?.observationMode, "partial");
  assert.ok(report.blindspots.length >= 2);
  assert.ok(
    report.blindspots.some(
      (b) =>
        b.toLowerCase().includes("read_file") ||
        b.toLowerCase().includes("native"),
    ),
  );
});

test("host-adapters: parses OpenCode hook payload and returns null on invalid payloads", () => {
  assert.equal(parseHostHookPayload("opencode", null), null);
  assert.equal(parseHostHookPayload("opencode", "bad"), null);
  assert.equal(parseHostHookPayload("claude-code", {}), null);

  const parsed = parseHostHookPayload(
    "opencode",
    {
      id: "oc-ev-1",
      session_id: "oc-sess-1",
      turn_id: "turn-2",
      tool_name: "write_file",
      input: { path: "src/app.ts" },
      ok: true,
      duration_ms: 14,
    },
    { projectId: "proj-oc" },
  );

  assert.ok(parsed !== null);
  assert.equal(parsed.eventId, "oc-ev-1");
  assert.equal(parsed.hostId, "opencode");
  assert.equal(parsed.observationMode, "partial");
  assert.equal(parsed.projectId, "proj-oc");
  assert.equal(parsed.sessionId, "oc-sess-1");
  assert.equal(parsed.turnId, "turn-2");
  assert.equal(parsed.executionMode, "external_hook");
  assert.equal(parsed.isEdit, true);
  assert.equal(parsed.target, "src/app.ts");
  assert.equal(parsed.ok, true);
});
