import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { GatewayRuntime } from "./cli-runtime.ts";
import { orchestrateTurn } from "../discovery/orchestrate-turn.ts";
import { CoordinatorError } from "../orchestration/agent-coordinator.ts";
import { AgentTraceStore } from "../observability/trace-store.ts";
import { redactSecrets } from "../security/redactor.ts";
import { formatCliOutput, resolveCliOutputFormat } from "../formatting/output-formatter.ts";
import type { AgentContext, VerificationOptions, WorkflowStepInput } from "../types.ts";

export const AGENT_CLI_SUBCOMMANDS = new Set([
  "brief",
  "workspace",
  "route",
  "plan",
  "workflow",
  "trace",
  "explain",
  "executions",
  "servers",
  "context",
  "diagnostics",
  "audit",
  "governor",
]);

export const AGENT_BRIEF_SPEC = {
  tool: "mcp-codemode",
  version: "0.2.0",
  primaryUser: "ai-agent",
  defaultOutput: "json",
  exitCodes: {
    0: "OK",
    1: "EXECUTION_OR_RUNTIME_ERROR",
    2: "USAGE_OR_VALIDATION_ERROR",
    3: "CONFIRMATION_OR_POLICY_BLOCKED",
  },
  lifecycle: ["workspace", "route", "details", "plan", "exec|workflow|code", "trace", "explain"],
  commands: {
    workspace: "Compact operational state, profile, servers, capability counts, payload reduction",
    route: "Intent-to-capability intelligence: candidates, observable selection criteria, ecosystem mandates, exclusions",
    search: "Keyword/BM25/FTS5 capability discovery without loading raw JSON schemas",
    details: "On-demand JSON schema, TypeScript signature, risk, prerequisites, and reliability",
    plan: "Pre-execution DAG/single/code validation, risk score, wave parallelism, approval check",
    exec: "Execute single MCP capability with schema validation, redaction, and payload bounding",
    workflow: "Execute deterministic multi-step DAG with $steps.<id>.<path> interpolation",
    code: "Execute sandboxed JS/TS composition in Cloudflare workerd",
    trace: "Reconstruct 9-phase Agent Trace by executionId or requestId (or list recent traces)",
    explain: "Inspect 6-stage verification report, assertions, and provenance",
    executions: "Query execution history filtered by --status, --mode, --agent, --session",
    servers: "Inspect registered MCP servers, connection states, profiles, and tool counts",
    context: "Inspect schema/payload token economy, snippets, tool knowledge, shared context",
    diagnostics: "Detect duplicate calls, failure clusters, timeouts, and P50/P95/P99 latency",
    audit: "Chronological redacted audit & policy timeline (--export <path>)",
    governor: "Inspect Adaptive Agent Governor: status, facts, accounting, audit, ingest, prune, unprune",
    tui: "Interactive native terminal operations workspace (TTY only, or --snapshot)",
  },
} as const;

export interface AgentCliCommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface AgentCliCommandDeps {
  runtime: GatewayRuntime;
  stdinText?: string;
  rizzoQueryFn?: (args: unknown) => Promise<unknown>;
  repoRoot?: string;
}

const AGENT_VALUE_FLAGS = new Set([
  "--db",
  "--profile",
  "--servers-config",
  "--policies-config",
  "--gemini-dir",
  "--codex-dir",
  "--codex-config",
  "--parity-manifest",
  "--limit",
  "--server",
  "--category",
  "--status",
  "--mode",
  "--agent",
  "--session",
  "--project",
  "--request-id",
  "--execution-id",
  "--approval-token",
  "--capability",
  "--args",
  "--args-file",
  "--steps-file",
  "--code",
  "--code-file",
  "--timeout-ms",
  "--max-bytes",
  "--idempotency-key",
  "--verify",
  "--export",
  "--window-ms",
  "--reason",
]);

function parseFlags(args: string[]) {
  const getFlag = (name: string): string | undefined => {
    const idx = args.indexOf(name);
    return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : undefined;
  };
  const hasFlag = (name: string): boolean => args.includes(name);
  const positionals: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const tok = args[i];
    if (AGENT_VALUE_FLAGS.has(tok)) {
      i += 1;
      continue;
    }
    if (tok.startsWith("--")) continue;
    positionals.push(tok);
  }
  return { getFlag, hasFlag, positionals };
}

function formatError(code: string, message: string, suggestion: string, exitCode = 2): AgentCliCommandResult {
  return {
    exitCode,
    stdout: "",
    stderr: JSON.stringify(
      {
        error: true,
        code,
        message,
        suggestion,
      },
      null,
      2,
    ),
  };
}

function formatOk(
  payload: unknown,
  exitCode = 0,
  compact = false,
  args: string[] = [],
): AgentCliCommandResult {
  const safe = redactSecrets(payload);
  if (compact) {
    return { exitCode, stdout: JSON.stringify(safe), stderr: "" };
  }
  const format = resolveCliOutputFormat({ isTTY: process.stdout.isTTY, args });
  return {
    exitCode,
    stdout: formatCliOutput(safe, {
      isTTY: process.stdout.isTTY,
      noColor: Boolean(process.env.NO_COLOR),
      format,
    }),
    stderr: "",
  };
}

function ensureTraceStore(runtime: GatewayRuntime, repoRoot?: string): AgentTraceStore {
  if (runtime.traceStore) return runtime.traceStore;
  const root = repoRoot ?? process.cwd();
  return new AgentTraceStore({
    db: runtime.registry.db,
    registry: runtime.registry,
    policyEngine: runtime.policyEngine,
    operationalMemory: runtime.operationalMemory,
    agentCoordinator: runtime.agentCoordinator,
    verificationEngine: runtime.verificationEngine,
    adaptiveEngine: runtime.adaptiveEngine,
    auditLogPath: path.join(root, "logs", "audit.jsonl"),
    rizzoDecisionLogPath: path.join(root, "data", "rizzo-decisions.jsonl"),
    getActiveProfile: runtime.getActiveProfile,
    getEnabledServers: runtime.getEnabledServers,
    isServerConnected: (serverId) => runtime.connectionManager.isConnected(serverId),
  });
}

function extractCliAgentContext(getFlag: (name: string) => string | undefined): {
  requestId?: string;
  agentContext?: AgentContext;
} {
  const requestId = getFlag("--request-id") ?? process.env.CODEMODE_REQUEST_ID;
  const agentId = getFlag("--agent") ?? process.env.CODEMODE_AGENT_ID;
  const sessionId = getFlag("--session") ?? process.env.CODEMODE_SESSION_ID ?? requestId;
  const projectId = getFlag("--project") ?? process.env.CODEMODE_PROJECT_ID;
  if (!agentId) {
    return { ...(requestId ? { requestId } : {}) };
  }
  return {
    ...(requestId ? { requestId } : {}),
    agentContext: {
      agentId,
      sessionId: sessionId ?? `sess_${agentId}`,
      ...(projectId ? { projectId } : {}),
      ...(requestId ? { requestId } : {}),
    },
  };
}

export async function executeAgentCliCommand(
  subcmd: string,
  rest: string[],
  deps: AgentCliCommandDeps,
): Promise<AgentCliCommandResult> {
  const { runtime } = deps;
  const { getFlag, hasFlag, positionals } = parseFlags(rest);
  const compact = hasFlag("--compact");
  const traceStore = ensureTraceStore(runtime, deps.repoRoot);
  const limitRaw = getFlag("--limit");
  const limit = limitRaw && Number.isFinite(Number(limitRaw)) && Number(limitRaw) > 0 ? Number(limitRaw) : 15;
  const { requestId, agentContext } = extractCliAgentContext(getFlag);

  if (subcmd === "brief") {
    return formatOk({ ok: true, ...AGENT_BRIEF_SPEC }, 0, compact);
  }

  if (subcmd === "workspace") {
    const overview = traceStore.getWorkspaceOverview(limit);
    return formatOk({ ok: true, workspace: overview }, 0, compact);
  }

  if (subcmd === "route") {
    const task = (getFlag("--task") ?? positionals.join(" ")).trim();
    if (!task) {
      return formatError(
        "MISSING_REQUIRED_ARGUMENT",
        "Task description is required for 'route'.",
        "Run: mcp-codemode route \"<task intent>\" [--request-id <id>] [--agent <id>]",
        2,
      );
    }
    const effectiveReqId = requestId ?? `req_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const maxTools = Math.min(Math.max(limit, 3), 20);

    const [orchestration, rawSearch] = await Promise.all([
      orchestrateTurn(
        {
          task,
          surface: "agent",
          requestId: effectiveReqId,
          agentContext,
          maxTools,
        },
        {
          runtime,
          queryFn: deps.rizzoQueryFn,
        },
      ),
      runtime.discovery.search({
        query: task,
        includeCold: true,
        limit: maxTools,
        includeMemory: true,
        agentId: agentContext?.agentId,
        projectId: agentContext?.projectId,
      }),
    ]);

    const selectedSet = new Set(orchestration.selectedMcpTools.map((t) => t.canonicalId));
    const blockedReasons = new Map(orchestration.blockedCapabilities.map(({ id, reason }) => [id, reason]));
    const candidates = rawSearch.results.map((hit) => {
      const cap = runtime.registry.getCapability(hit.canonicalId);
      const policy = cap ? runtime.policyEngine.evaluate(cap) : { action: "allow" as const, reason: "default" };
      const selected = selectedSet.has(hit.canonicalId);
      const exclusionReason = selected ? undefined : blockedReasons.get(hit.canonicalId);
      return {
        canonicalId: hit.canonicalId,
        codeCall: hit.codeCall,
        serverId: hit.serverId,
        category: hit.category,
        score: hit.score,
        selected,
        enabledInActiveProfile: hit.enabledInActiveProfile,
        prerequisiteOk: hit.prerequisiteOk,
        policyAction: policy.action,
        requiredParams: hit.requiredParams,
        optionalParamCount: hit.optionalParamCount,
        schemaTokensEst: hit.schemaTokensEst,
        similarTools: hit.similarTools,
        ...(hit.ecosystemRouter ? { ecosystemRouter: hit.ecosystemRouter } : {}),
        ...(exclusionReason ? { exclusionReason } : {}),
        summary: hit.summary,
      };
    });

    const recommendedMode =
      orchestration.strategy === "workflow" || orchestration.selectedMcpTools.length > 1
        ? "code_or_workflow"
        : "single";

    return formatOk(
      {
        ok: true,
        requestId: effectiveReqId,
        task,
        primaryDomain: orchestration.primaryDomain,
        strategy: orchestration.strategy,
        recommendedExecutionMode: recommendedMode,
        ecosystemMandate: orchestration.ecosystemMandate,
        selectionCriteria: [
          "1. Active profile enablement & TCP prerequisite port liveness (tier 3 > 2 > 1 > 0)",
          "2. Hybrid FTS5 + weighted BM25 lexical score (toolName 4x, serverId 2x, category 2x, params, description)",
          "3. Ecosystem anti-bypass router enforcement (Impeccable Video, REA, SoundCraft, Music Vault)",
          orchestration.rizzoUsed && !orchestration.escalatedToLlm
            ? "4. Rizzo 2-stage shared-KV activation gate applied"
            : "4. Deterministic top-enabled fallback (Rizzo escalated or offline)",
        ],
        selectedMcpTools: orchestration.selectedMcpTools,
        selectedSkills: orchestration.selectedSkills,
        blockedCapabilities: orchestration.blockedCapabilities,
        candidates,
        nextStepHint:
          orchestration.selectedMcpTools.length > 0
            ? `Inspect schema via: mcp-codemode details ${orchestration.selectedMcpTools[0].canonicalId}`
            : "Broaden query via: mcp-codemode search <keywords>",
      },
      0,
      compact,
    );
  }

  if (subcmd === "plan") {
    const capId = getFlag("--capability") ?? positionals[0];
    const argsRaw = getFlag("--args");
    const argsFile = getFlag("--args-file");
    const stepsFile = getFlag("--steps-file");
    const codeInline = getFlag("--code");
    const codeFile = getFlag("--code-file");

    let argsObj: Record<string, unknown> | undefined;
    if (argsRaw || argsFile) {
      try {
        const raw = argsFile ? fs.readFileSync(path.resolve(argsFile), "utf-8") : argsRaw!;
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          return formatError("INVALID_JSON_ARGS", "--args must be a JSON object", "Pass --args '{\"key\":\"val\"}'", 2);
        }
        argsObj = parsed as Record<string, unknown>;
      } catch (err) {
        return formatError("INVALID_JSON_ARGS", err instanceof Error ? err.message : String(err), "Ensure valid JSON object syntax", 2);
      }
    }

    let stepsArr: WorkflowStepInput[] | undefined;
    if (stepsFile || (capId && capId.trim().startsWith("["))) {
      try {
        const raw = stepsFile ? fs.readFileSync(path.resolve(stepsFile), "utf-8") : capId!;
        const parsed = JSON.parse(raw);
        if (!Array.isArray(parsed)) {
          return formatError("INVALID_WORKFLOW_STEPS", "Workflow steps must be a JSON array", "Pass a JSON array of {id, capabilityId, arguments}", 2);
        }
        stepsArr = parsed as WorkflowStepInput[];
      } catch (err) {
        return formatError("INVALID_WORKFLOW_STEPS", err instanceof Error ? err.message : String(err), "Check JSON array syntax for workflow steps", 2);
      }
    }

    const codeStr = codeFile ? fs.readFileSync(path.resolve(codeFile), "utf-8") : codeInline;
    const mode: "single" | "workflow" | "code" = stepsArr
      ? "workflow"
      : codeStr
        ? "code"
        : "single";

    if (mode === "single" && !capId) {
      return formatError(
        "MISSING_REQUIRED_ARGUMENT",
        "Provide --capability <id>, --steps-file <path>, or --code <js> to 'plan'.",
        "Run: mcp-codemode plan --capability fastsh__run --args '{\"cmd\":\"ls\"}'",
        2,
      );
    }

    const plan = runtime.router.planExecution({
      mode,
      capabilityId: mode === "single" ? capId : undefined,
      arguments: argsObj,
      steps: stepsArr,
      code: codeStr,
    });

    if (requestId) {
      traceStore.recordEvent({
        requestId,
        agentId: agentContext?.agentId,
        sessionId: agentContext?.sessionId,
        projectId: agentContext?.projectId,
        phase: "routing",
        state: plan.valid ? "planned" : "failed",
        summary: `Planned ${mode} execution (valid=${plan.valid}, risk=${plan.riskScore}, approval=${plan.requiresApproval})`,
        payload: {
          planId: plan.planId,
          mode,
          valid: plan.valid,
          riskScore: plan.riskScore,
          requiresApproval: plan.requiresApproval,
          wavesCount: plan.waves.length,
        },
      });
    }

    return formatOk({ ok: plan.valid, ...plan }, plan.valid ? 0 : 2, compact);
  }

  if (subcmd === "workflow") {
    const stepsFile = getFlag("--steps-file");
    const useStdin = hasFlag("--stdin");
    const rawInput = stepsFile
      ? fs.readFileSync(path.resolve(stepsFile), "utf-8")
      : useStdin
        ? (deps.stdinText ?? fs.readFileSync(0, "utf-8"))
        : positionals[0];

    if (!rawInput || !rawInput.trim()) {
      return formatError(
        "MISSING_REQUIRED_ARGUMENT",
        "Workflow steps JSON is required.",
        "Run: mcp-codemode workflow '[{\"id\":\"s1\",\"capabilityId\":\"...\",\"arguments\":{}}]' or --steps-file <path>",
        2,
      );
    }

    let steps: WorkflowStepInput[];
    try {
      const parsed = JSON.parse(rawInput);
      steps = Array.isArray(parsed)
        ? (parsed as WorkflowStepInput[])
        : Array.isArray((parsed as Record<string, unknown>)?.steps)
          ? ((parsed as { steps: WorkflowStepInput[] }).steps)
          : (() => {
              throw new Error("Expected JSON array of workflow steps or object with 'steps' array");
            })();
    } catch (err) {
      return formatError(
        "INVALID_WORKFLOW_JSON",
        err instanceof Error ? err.message : String(err),
        "Ensure valid JSON array of {id, capabilityId, arguments, dependsOn?}",
        2,
      );
    }

    if (steps.length === 0) {
      return formatError("EMPTY_WORKFLOW_STEPS", "Workflow steps array cannot be empty", "Add at least one step", 2);
    }

    const timeoutRaw = getFlag("--timeout-ms");
    const maxBytesRaw = getFlag("--max-bytes");
    const res = await runtime.router.executeWorkflow({
      steps,
      timeoutMs: timeoutRaw ? Number(timeoutRaw) : undefined,
      maxResultBytes: maxBytesRaw ? Number(maxBytesRaw) : undefined,
      executionId: getFlag("--execution-id"),
      requestId,
      approvalToken: getFlag("--approval-token"),
      idempotencyKey: getFlag("--idempotency-key"),
      agentContext,
    });

    const exitCode =
      res.status === "COMPLETED"
        ? 0
        : res.status === "PENDING_CONFIRMATION" || res.status === "DENIED"
          ? 3
          : 1;
    return formatOk(res, exitCode, compact);
  }

  if (subcmd === "trace") {
    const targetId = positionals[0] ?? getFlag("--execution-id") ?? requestId;
    if (targetId) {
      const trace = traceStore.reconstructTrace(targetId);
      if (!trace) {
        return formatError(
          "TRACE_NOT_FOUND",
          `No execution or request trace found for '${targetId}'.`,
          "List available traces with: mcp-codemode trace --limit 10",
          1,
        );
      }
      return formatOk({ ok: true, trace }, 0, compact);
    }

    const traces = traceStore.listTraces({
      limit,
      agentId: getFlag("--agent"),
      sessionId: getFlag("--session"),
      status: getFlag("--status"),
    });
    return formatOk({ ok: true, count: traces.length, traces }, 0, compact);
  }

  if (subcmd === "explain") {
    const execId = positionals[0] ?? getFlag("--execution-id");
    if (!execId) {
      return formatError(
        "MISSING_REQUIRED_ARGUMENT",
        "executionId is required for 'explain'.",
        "Run: mcp-codemode explain <executionId>",
        2,
      );
    }
    try {
      const explanation = runtime.router.explainExecution(execId, agentContext);
      if (!explanation) {
        return formatError(
          "EXECUTION_NOT_FOUND",
          `Execution '${execId}' not found.`,
          "List recent executions with: mcp-codemode executions",
          1,
        );
      }
      return formatOk({ ok: true, ...explanation }, 0, compact);
    } catch (err) {
      if (err instanceof CoordinatorError && err.code === "SESSION_OWNERSHIP_DENIED") {
        return formatError(err.code, err.message, "Pass matching --agent <agentId> that owns this execution", 3);
      }
      throw err;
    }
  }

  if (subcmd === "executions") {
    const statusRes = runtime.router.getExecutionStatus(
      getFlag("--execution-id") ?? positionals[0],
      limit,
      hasFlag("--raw"),
      {
        includeExplain: hasFlag("--explain"),
        status: getFlag("--status"),
        mode: getFlag("--mode"),
        agentId: getFlag("--agent"),
      },
    );
    return formatOk({ ok: true, count: statusRes.recent.length, ...statusRes }, 0, compact);
  }

  if (subcmd === "servers") {
    const enabledSet = runtime.getEnabledServers();
    const filterProfile = hasFlag("--only-enabled");
    const namespaceRows = runtime.registry.db.prepare("SELECT server_id, code_namespace FROM servers").all() as
      Array<{ server_id: string; code_namespace: string }>;
    const namespaces = new Map(namespaceRows.map((row) => [row.server_id, row.code_namespace]));
    const servers = runtime.registry
      .listServers()
      .filter((s) => (!filterProfile ? true : enabledSet.has(s.serverId)))
      .map((s) => ({
        serverId: s.serverId,
        codeNamespace: namespaces.get(s.serverId) ?? null,
        transport: s.transport,
        state: s.state,
        enabledInActiveProfile: enabledSet.has(s.serverId),
        liveConnected: runtime.connectionManager.isConnected(s.serverId),
        toolCount: s.toolCount,
        originSource: s.originSource,
        verificationClass: s.verificationClass ?? null,
        lastError: s.lastError ?? null,
      }));
    return formatOk(
      {
        ok: true,
        activeProfile: runtime.getActiveProfile(),
        total: servers.length,
        enabledCount: servers.filter((s) => s.enabledInActiveProfile).length,
        servers: servers.slice(0, limitRaw ? limit : servers.length),
      },
      0,
      compact,
    );
  }

  if (subcmd === "context") {
    const snapshot = traceStore.getContextSnapshot();
    const agents = traceStore.getAgentsActivity(limit);
    return formatOk({ ok: true, context: snapshot, agents }, 0, compact);
  }

  if (subcmd === "diagnostics") {
    const winRaw = getFlag("--window-ms");
    const report = traceStore.getDiagnosticsReport({
      duplicateWindowMs: winRaw && Number.isFinite(Number(winRaw)) ? Number(winRaw) : 120_000,
      limit,
    });
    return formatOk({ ok: true, diagnostics: report }, 0, compact);
  }

  if (subcmd === "audit") {
    const timeline = traceStore.getAuditTimeline(limit);
    const routing = traceStore.getRoutingDecisions(Math.min(limit, 20));
    const exportPath = getFlag("--export");
    const payload = {
      ok: true,
      generatedAt: new Date().toISOString(),
      count: timeline.length,
      timeline,
      routingDecisions: routing,
    };
    if (exportPath) {
      const resolved = path.resolve(exportPath);
      try {
        fs.mkdirSync(path.dirname(resolved), { recursive: true });
        fs.writeFileSync(resolved, JSON.stringify(redactSecrets(payload), null, 2), { encoding: "utf-8", flag: "wx", mode: 0o600 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") {
          return formatError("AUDIT_EXPORT_EXISTS", "Audit export path already exists.", "Choose a new export path.", 1);
        }
        return formatError("AUDIT_EXPORT_FAILED", "Could not write audit export.", "Check the destination path and permissions.", 1);
      }
      return formatOk({ ...payload, exportedTo: resolved }, 0, compact);
    }
    return formatOk(payload, 0, compact);
  }

  if (subcmd === "governor") {
    const governor = runtime.governor;
    if (!governor) return formatError("GOVERNOR_UNAVAILABLE", "Adaptive Agent Governor could not initialize.", "Check the gateway startup log.", 1);
    const action = positionals[0] ?? "status";
    const projectId = (getFlag("--project") ?? process.env.CODEMODE_PROJECT_ID ?? "default").trim() || "default";

    if (action === "status") {
      const enabledServerIds = Array.from(runtime.getEnabledServers());
      const snapshot = governor.getStatus(projectId, enabledServerIds);
      return formatOk(snapshot, 0, compact, rest);
    }

    if (action === "facts") {
      const facts = governor.experience.listFacts(projectId, { includeInactive: true });
      return formatOk(facts, 0, compact, rest);
    }

    if (action === "prune") {
      const serverId = positionals[1] ?? getFlag("--server");
      if (!serverId) {
        return formatError(
          "MISSING_REQUIRED_ARGUMENT",
          "serverId is required for 'governor prune'.",
          "Run: mcp-codemode governor prune <serverId> [--project <id>] [--reason <text>] [--json]",
          2,
        );
      }
      const reason = getFlag("--reason");
      const pruned = governor.pruner.pruneServer(projectId, serverId, reason);
      return formatOk(
        { ok: pruned, serverId, projectId, protected: !pruned },
        pruned ? 0 : 1,
        compact,
        rest,
      );
    }

    if (action === "unprune") {
      const serverId = positionals[1] ?? getFlag("--server");
      if (!serverId) {
        return formatError(
          "MISSING_REQUIRED_ARGUMENT",
          "serverId is required for 'governor unprune'.",
          "Run: mcp-codemode governor unprune <serverId> [--project <id>] [--capability <capId>] [--json]",
          2,
        );
      }
      const capabilityId = getFlag("--capability");
      const ok = capabilityId
        ? governor.optimizer.restoreCapability(projectId, serverId, capabilityId)
        : governor.optimizer.restoreServer(projectId, serverId);
      return formatOk({ ok, serverId, projectId, ...(capabilityId ? { capabilityId } : {}) }, 0, compact, rest);
    }

    if (action === "accounting") {
      const summary = governor.accounting.getSummary(projectId);
      return formatOk({ ok: true, projectId, ...summary }, 0, compact, rest);
    }

    if (action === "audit") {
      const reAudit = governor.optimizer.reAudit(projectId);
      const visibility = governor.ingestor.getHostVisibilityReport(projectId);
      return formatOk({ ok: true, projectId, audit: reAudit, visibility }, 0, compact, rest);
    }

    if (action === "ingest") {
      if (!governor.isObserving()) {
        return formatError("GOVERNOR_DISABLED", "Observation is disabled.", "Enable active or observe_only mode before importing events.", 1);
      }
      const host = positionals[1] ?? getFlag("--host");
      const payloadRaw = positionals[2] ?? getFlag("--payload");
      if (!host) {
        return formatError("MISSING_REQUIRED_ARGUMENT", "host is required for 'governor ingest'.", "Run: mcp-codemode governor ingest --host <claude-code|opencode|antigravity|codex|generic> --payload <json> [--project <id>] [--json]", 2);
      }
      if (!payloadRaw) {
        return formatError("MISSING_REQUIRED_ARGUMENT", "payload is required for 'governor ingest'.", "Pass --payload '<json>'.", 2);
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(payloadRaw);
      } catch (err) {
        return formatError("INVALID_JSON_PAYLOAD", err instanceof Error ? err.message : String(err), "Pass valid JSON --payload.", 2);
      }
      const defaults = { projectId, sessionId: `ingest_${host}_${Date.now()}` };
      const event = governor.ingestor.parseHostHookPayload(host as any, parsed, defaults);
      if (!event) {
        return formatError("INGEST_PARSE_FAILED", `Could not parse host hook payload for host '${host}'.`, "Provide a valid hook payload with capability_id/event_id.", 2);
      }
      const result = governor.ingestor.ingest(event);
      return formatOk({ ok: result.accepted, duplicate: result.duplicate, event }, 0, compact, rest);
    }

    return formatError(
      "UNKNOWN_GOVERNOR_ACTION",
      `Unsupported governor action '${action}'.`,
      "Usage: mcp-codemode governor <status|facts|accounting|audit|ingest|prune|unprune> [--project <id>] [--json]",
      2,
    );
  }

  return formatError(
    "UNKNOWN_AGENT_COMMAND",
    `Unsupported command '${subcmd}'.`,
    "Run: mcp-codemode --brief",
    2,
  );
}
