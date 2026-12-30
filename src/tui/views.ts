import { executeAgentCliCommand } from "../mcp-gateway/agent-cli.ts";
import type { GatewayRuntime } from "../mcp-gateway/cli-runtime.ts";
import { redactSecrets } from "../security/redactor.ts";

export const VIEWS = ["workspace", "capabilities", "routing", "executions", "trace", "context", "servers", "diagnostics", "audit"] as const;
export type View = typeof VIEWS[number];
export type Row = { title: string; detail: string[]; traceId?: string };
export type ViewData = { summary: string[]; rows: Row[] };
export type TuiSource = (view: View, query: string, traceId?: string) => Promise<ViewData>;

type RecordData = Record<string, unknown>;
const obj = (value: unknown) => (value && typeof value === "object" && !Array.isArray(value) ? value : {}) as RecordData;
const items = (value: unknown) => Array.isArray(value) ? value.map(obj) : [];
const text = (value: unknown): string => typeof value === "string" ? String(redactSecrets(value)) : typeof value === "number" || typeof value === "boolean" ? String(value) : "unavailable";
const fields = (data: RecordData, keys: string[]) => keys.filter((key) => key in data).map((key) => `${key}: ${text(data[key])}`);
const rowsOf = (value: unknown, title: string[], keys: string[], traces = false): Row[] => items(value).map((data) => {
  const id = data.executionId ?? data.requestId ?? data.traceKey;
  return { title: title.filter((key) => data[key] != null).map((key) => text(data[key])).join("  ") || "Recorded event", detail: fields(data, keys), ...(traces && typeof id === "string" ? { traceId: id } : {}) };
});
const EXEC_KEYS = ["executionId", "requestId", "agentId", "sessionId", "mode", "status", "createdAt", "durationMs", "invocationsCount", "contextReductionPct", "rawResultBytes", "returnedBytes", "verificationStatus"];
const EMPTY: ViewData = { summary: ["Source unavailable"], rows: [] };

export function createTuiSource(runtime: GatewayRuntime, repoRoot?: string): TuiSource {
  const read = async (command: string, args: string[] = []) => {
    const reply = await executeAgentCliCommand(command, [...args, "--limit", "20", "--compact"], { runtime, repoRoot });
    if (reply.exitCode !== 0) return null;
    return obj(JSON.parse(reply.stdout));
  };
  return async (view, query, traceId) => {
    if (view === "capabilities") {
      const result = await runtime.discovery.search({ query, limit: 20, includeCold: true });
      const rows = result.results.map((hit) => {
        const cap = runtime.registry.getCapability(hit.canonicalId);
        const metadata = obj(hit);
        const policy = cap ? runtime.policyEngine.evaluate(cap) : null;
        return {
          title: `${hit.enabledInActiveProfile ? "ACTIVE" : "COLD"}  ${text(hit.canonicalId)}`,
          detail: [...fields(metadata, ["canonicalId", "serverId", "category", "originSource", "estimatedTokens", "tokenCost", "prerequisiteOk", "enabledInActiveProfile"]), `policy: ${text(policy?.action)}`, "Full schema: use the machine details command"],
        };
      });
      return { summary: [`Indexed: ${result.totalIndexed}   Matches shown: ${result.returned}`, "Press / to search the catalog"], rows };
    }
    const command = view === "routing" ? "audit" : view;
    // Option-like identifiers are not passed positionally to the CLI parser.
    if (traceId?.startsWith("--")) return EMPTY;
    const report = await read(command, traceId ? [traceId] : []);
    if (!report) return EMPTY;
    let summary: string[] = [];
    let rows: Row[] = [];
    if (view === "workspace") {
      const workspace = obj(report.workspace);
      summary = [...fields(workspace, ["activeProfile", "totalRegisteredServers", "totalIndexedCapabilities", "activeSessionsCount", "pendingApprovalsCount"]), "Daemon health: unavailable in local registry view"];
      rows = rowsOf(workspace.recentExecutions, ["status", "mode", "executionId"], EXEC_KEYS, true);
    } else if (view === "routing") {
      summary = ["Persisted routing decisions. No routing or execution is triggered here."];
      rows = rowsOf(report.routingDecisions, ["strategy", "primaryDomain", "requestId"], ["requestId", "source", "timestamp", "primaryDomain", "strategy", "ecosystemMandate", "rizzoUsed", "latencyMs"], true);
      items(report.routingDecisions).forEach((value, i) => {
        const row = rows[i];
        if (!row) return;
        if (Array.isArray(value.selectedTools)) row.detail.push(...value.selectedTools.slice(0, 20).map((tool) => `Selected: ${text(tool)}`));
        for (const candidate of items(value.excludedOrBlocked).slice(0, 20)) row.detail.push(`Excluded: ${text(candidate.id)} — ${text(candidate.reason)}`);
      });
    } else if (view === "executions") {
      summary = ["Recent executions. Raw results, arguments and spill contents are not displayed."];
      rows = rowsOf(report.recent, ["status", "mode", "executionId"], EXEC_KEYS, true);
    } else if (view === "trace") {
      if (traceId) {
        const trace = obj(report.trace);
        summary = fields(trace, ["executionId", "requestId", "agentId", "sessionId", "overallStatus", "verificationStatus"]);
        rows = rowsOf(trace.phases, ["phase", "evidenceSource"], ["state", "evidenceSource", "timestamp", "durationMs", "eventsCount"]);
      } else {
        summary = ["Select an execution or request and press Enter to inspect observed phases."];
        rows = rowsOf(report.traces, ["overallStatus", "executionId", "requestId"], [...EXEC_KEYS, "traceKey", "overallStatus", "totalDurationMs"], true);
      }
    } else if (view === "context") {
      const context = obj(report.context);
      summary = [...fields(obj(context.schemaEconomy), ["indexedCapabilities", "estimatedFullCatalogTokens", "exposedGatewayTools"]), ...fields(obj(context.payloadEconomy), ["totalRawBytes", "totalReturnedBytes", "payloadReductionPct"])];
      rows = [...rowsOf(context.reusableSnippets, ["name"], ["id", "source", "runs", "successRate"]), ...rowsOf(context.toolKnowledge, ["canonicalId"], ["runs", "reliabilityRate", "failures"]), ...rowsOf(report.agents, ["agentId"], ["lastSeenAt", "totalExecutions", "completedExecutions", "failedExecutions"])];
    } else if (view === "servers") {
      summary = fields(report, ["activeProfile", "total", "enabledCount"]);
      rows = rowsOf(report.servers, ["state", "serverId"], ["serverId", "codeNamespace", "transport", "state", "enabledInActiveProfile", "toolCount", "originSource", "verificationClass"]);
    } else if (view === "diagnostics") {
      const data = obj(report.diagnostics);
      summary = [...fields(obj(data.totals), ["executions", "failed", "failureRatePct", "pendingConfirmation"]), ...fields(obj(data.latency), ["p50Ms", "p95Ms", "p99Ms"]), ...fields(obj(data.memoryHealth), ["hostRssMb", "heapUsedMb"])];
      rows = [...rowsOf(data.failureClusters, ["errorCode", "target"], ["count", "lastSeenAt"]), ...rowsOf(data.duplicateCalls, ["capabilityId"], ["count", "lastSeenAt"]), ...rowsOf(data.timeoutsAndRetries, ["kind", "target"], ["timestamp", "executionId"], true)];
    } else {
      summary = ["Governance timeline. Export includes displayed metadata only."];
      rows = rowsOf(report.timeline, ["type", "eventType", "action", "canonicalId", "executionId"], ["timestamp", "createdAt", "type", "eventType", "action", "canonicalId", "executionId", "requestId", "status"], true);
    }
    if (query) rows = rows.filter((row) => [row.title, ...row.detail].join(" ").toLowerCase().includes(query.toLowerCase()));
    return { summary, rows };
  };
}
