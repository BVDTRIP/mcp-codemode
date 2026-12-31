import fs from "node:fs";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ErrorCode,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  McpError,
  ReadResourceRequestSchema,
  RootsListChangedNotificationSchema,
} from "@modelcontextprotocol/sdk/types.js";
import type { CapabilityDiscoveryEngine } from "../discovery/discovery-engine.ts";
import type { ExecutionGovernor } from "../governor/index.ts";
import {
  DEFAULT_MAX_RESULT_BYTES,
  boundExecutionPayload,
  buildCacheTtlWarning,
  type ExecutionRouter,
} from "../execution/execution-router.ts";
import {
  coerceJsonStringContainer,
  formatValidationErrorWithExample,
  validateToolArguments,
} from "../execution/schema-validator.ts";
import type { AgentContext, ExecuteResponse } from "../types.ts";
import type { WorkerdCodeModeHost } from "../worker/workerd-host.ts";
import {
  CODEMODE_INSPECTOR_MIME,
  CODEMODE_INSPECTOR_URI,
  renderInspectorHtml,
} from "./inspector-ui.ts";
import {
  CODEMODE_EXECUTE_CARD_MIME,
  CODEMODE_EXECUTE_CARD_URI,
  renderExecuteCardHtml,
} from "./execute-card-ui.ts";
import {
  formatCapabilityDetailsMarkdown,
  formatExecuteResultMarkdown,
  formatExecutionStatusMarkdown,
  formatPlanResultMarkdown,
  formatSearchResultMarkdown,
  resolveMcpOutputFormat,
  type OutputFormat,
} from "../formatting/output-formatter.ts";

const saveAsSnippetSchema = {
  type: "object",
  description: "For successful code runs: register a reusable snippet. The default source is 'auto', with a minimum size and tool diversity requirement.",
  properties: {
    name: { type: "string", minLength: 1 },
    description: { type: "string" },
    tags: { type: "array", items: { type: "string" } },
    required_servers: { type: "array", items: { type: "string" } },
    source: { type: "string", enum: ["curated", "auto"] },
  },
  required: ["name", "description"],
  additionalProperties: false,
} as const;

export const CODEMODE_EXPOSED_TOOLS = [
  {
    name: "search_capabilities",
    description:
      "Search across all registered MCP servers and tools without loading full schemas. Returns compact ranked matches, categories, prerequisite status, colliding tool warnings, and matching reusable snippets when available.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Concise keywords describing the capability, tool name, or task",
        },
        category: {
          type: "string",
          description: "Optional domain category filter",
        },
        server_id: {
          type: "string",
          description: "Optional MCP server ID filter",
        },
        include_cold: {
          type: "boolean",
          description: "Include cold/archived MCP catalogs (default: true)",
        },
        only_enabled_profile: {
          type: "boolean",
          description: "Restrict results to servers enabled in the active execution profile",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 25,
          description: "Max results to return (default: 8)",
        },
        include_memory: {
          type: "boolean",
          description: "Include P7 operational memory matches (snippets, workflows, failures, tool knowledge)",
        },
        agent_id: {
          type: "string",
          description: "Optional agent identifier for scoped memory lookup",
        },
        project_id: {
          type: "string",
          description: "Optional project identifier for scoped memory lookup",
        },
      },
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "get_capability_details",
    description:
      "Retrieve verbatim input JSON Schemas, TypeScript Code Mode signatures (mcp.<server>.<tool>), policy rules, and prerequisites for specific capability IDs.",
    inputSchema: {
      type: "object",
      properties: {
        capability_ids: {
          type: "array",
          items: { type: "string" },
          minItems: 1,
          maxItems: 15,
          description: "Canonical capability IDs (<serverId>__<toolName>) or Code Mode paths",
        },
        include_raw_schema: {
          type: "boolean",
          description: "Include verbatim original JSON Schema (default: false)",
        },
        include_typescript: {
          type: "boolean",
          description: "Include TypeScript Code Mode call signature (default: true)",
        },
        max_bytes: {
          type: "integer",
          minimum: 128,
          description: "Optional UTF-8 byte cap for returned details payload (default: 32768)",
        },
        include_knowledge: {
          type: "boolean",
          description: "Include P7 tool reliability/failure knowledge and P10 P95 latency stats",
        },
      },
      required: ["capability_ids"],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "execute",
    description:
      "Execute MCP capabilities in four modes: 'single' (PREFERRED for 1 atomic call — clean structured JSON arguments), 'workflow' (ordered/DAG steps with $steps.<stepId>.<dotPath> interpolation, no JS needed), 'code' (PREFERRED for >=2 parallel calls or filtering/aggregating payloads >4 KB in a Cloudflare workerd JS/TS sandbox — prefer `code_lines` array + `label` over single-line `code` for readable Arguments), or 'plan' (dry-run ExecutionPlan with zero upstream calls). Enforces original schema validation, policies, and network isolation.",
    inputSchema: {
      type: "object",
      properties: {
        mode: {
          type: "string",
          enum: ["plan", "single", "workflow", "code"],
          description:
            "Execution mode: 'single' atomic tool call (cleanest for 1 call), 'workflow' sequential/DAG steps, 'code' sandboxed JS/TS composition (>=2 calls or >4 KB filtering), or 'plan' dry-run ExecutionPlan",
        },
        label: {
          type: "string",
          description: "Optional short human-readable label for this operation (shown in Arguments and Result header)",
        },
        capability_id: {
          type: "string",
          description: "For mode='single': canonical ID (<serverId>__<toolName>)",
        },
        arguments: {
          type: "object",
          description: "For mode='single': JSON arguments validated against original schema",
        },
        steps: {
          type: "array",
          description:
            "For mode='workflow': ordered steps [{ id, capabilityId, arguments, dependsOn? }]. Supports $steps.<stepId>.<dotPath> (e.g., $steps.s1.data.id or $steps.s1.text) for exact or inline argument interpolation from prior step outputs.",
          items: {
            type: "object",
            properties: {
              id: { type: "string" },
              capabilityId: { type: "string" },
              arguments: { type: "object" },
              dependsOn: { type: "array", items: { type: "string" } },
            },
            required: ["id", "capabilityId", "arguments"],
          },
        },
        code_lines: {
          type: "array",
          items: { type: "string" },
          description:
            "PREFERRED for mode='code' (and mode='plan'): lines of an async JS/TS function joined with '\\n' by the gateway. Keeps Arguments human-readable line-by-line without escaped '\\n'. Example: [\"async function() {\", \"  return await mcp.fastsh.run({ cmd: 'git status', cwd });\", \"}\"]",
        },
        code: {
          type: "string",
          description:
            "Legacy/inline alternative to `code_lines` for mode='code': async JS/TS function string executed in Cloudflare workerd DynamicWorkerExecutor (globalOutbound: null; TypeScript syntax supported).",
        },
        snippet_id: {
          type: "string",
          description: "For mode='code': run the stored snippet from search_capabilities instead of inline code",
        },
        save_as_snippet: saveAsSnippetSchema,
        timeout_ms: {
          type: "integer",
          minimum: 500,
          maximum: 660000,
          description: "Optional execution timeout in milliseconds",
        },
        max_result_bytes: {
          type: "integer",
          minimum: 128,
          description: "Optional byte cap to keep returned payload compact",
        },
        allowed_servers: {
          type: "array",
          items: { type: "string" },
          description: "Optional allowlist of server IDs permitted during this run",
        },
        execution_id: {
          type: "string",
          description: "Pending executionId when resuming after operator confirmation",
        },
        approval_token: {
          type: "string",
          description: "One-time operator approval token issued via CLI `approve <executionId>`",
        },
        agent_id: {
          type: "string",
          description: "Optional agent identifier for multi-agent coordination and provenance",
        },
        session_id: {
          type: "string",
          description: "Optional session identifier for ownership and audit provenance",
        },
        project_id: {
          type: "string",
          description: "Optional project identifier for scoped coordination and memory",
        },
        idempotency_key: {
          type: "string",
          description: "Optional idempotency key for safe workflow/DAG retries",
        },
        verify: {
          type: "object",
          description: "Optional P9 verification settings ({ policy?: 'none'|'auto'|'strict'|'goldfish', assertions?: [] })",
          properties: {
            policy: { type: "string", enum: ["none", "auto", "strict", "goldfish"] },
            assertions: { type: "array", items: { type: "object" } },
          },
          additionalProperties: false,
        },
      },
      required: ["mode"],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    _meta: {
      ui: {
        resourceUri: CODEMODE_EXECUTE_CARD_URI,
      },
    },
  },
  {
    name: "get_execution_status",
    description:
      "Inspect status, provenance, invocation counts, byte metrics, or preserved raw results of a specific execution or recent executions.",
    inputSchema: {
      type: "object",
      properties: {
        execution_id: {
          type: "string",
          description: "Optional executionId to inspect",
        },
        include_recent: {
          type: "integer",
          minimum: 1,
          maximum: 50,
          description: "Number of recent execution summaries to include (default: 5)",
        },
        include_raw_result: {
          type: "boolean",
          description: "Include preserved lossless raw MCP CallToolResult",
        },
        include_explain: {
          type: "boolean",
          description: "Include structured P9/P10 explanation (verificationStatus, stages, provenance, latencyStats)",
        },
        status: {
          type: "string",
          description: "Optional status filter for history listing",
        },
        mode: {
          type: "string",
          description: "Optional mode filter for history listing",
        },
        agent_id: {
          type: "string",
          description: "Optional agent_id filter for history listing",
        },
        project_id: {
          type: "string",
          description: "Optional project_id for Execution Governor status summary",
        },
      },
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    _meta: {
      ui: {
        resourceUri: CODEMODE_INSPECTOR_URI,
      },
    },
  },
] as const;

export function resolveCodeArgument(args: {
  code?: unknown;
  code_lines?: unknown;
}): { ok: true; code?: string } | { ok: false; error: string } {
  const hasCode = typeof args.code === "string" && args.code.trim().length > 0;
  const hasCodeLines = args.code_lines !== undefined;

  if (hasCode && hasCodeLines) {
    return { ok: false, error: "Provide either 'code_lines' or 'code', not both" };
  }
  if (hasCodeLines) {
    if (!Array.isArray(args.code_lines) || args.code_lines.length === 0) {
      return { ok: false, error: "'code_lines' must be a non-empty array of strings" };
    }
    if (!args.code_lines.every((line) => typeof line === "string")) {
      return { ok: false, error: "Every item in 'code_lines' must be a string" };
    }
    const joined = args.code_lines.join("\n");
    if (!joined.trim()) {
      return { ok: false, error: "'code_lines' must contain non-whitespace code" };
    }
    return { ok: true, code: joined };
  }
  if (args.code !== undefined && typeof args.code !== "string") {
    return { ok: false, error: "'code' must be a string" };
  }
  return { ok: true, code: hasCode ? (args.code as string) : undefined };
}

function toStructuredObject(value: unknown): Record<string, unknown> {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return { value };
}

export function formatExecuteCallToolResult(
  res: ExecuteResponse,
  opts?: { label?: string; format?: OutputFormat },
): {
  isError: boolean;
  content: Array<Record<string, unknown>>;
  structuredContent: Record<string, unknown>;
} {
  const cacheTtlWarning = res.cacheTtlWarning ?? buildCacheTtlWarning(res.durationMs);
  const enriched: ExecuteResponse = cacheTtlWarning
    ? { ...res, cacheTtlWarning }
    : res;
  const outputFormat = opts?.format ?? resolveMcpOutputFormat();

  if (enriched.contentBlocks && enriched.contentBlocks.length > 0) {
    const { contentBlocks, ...jsonPayload } = enriched;
    const text =
      outputFormat === "json"
        ? JSON.stringify(jsonPayload)
        : formatExecuteResultMarkdown(jsonPayload, { label: opts?.label });
    return {
      isError: enriched.status !== "COMPLETED",
      content: [
        { type: "text", text },
        ...contentBlocks,
      ],
      structuredContent: toStructuredObject(jsonPayload),
    };
  }
  const text =
    outputFormat === "json"
      ? JSON.stringify(enriched)
      : formatExecuteResultMarkdown(enriched, { label: opts?.label });
  return {
    isError: enriched.status !== "COMPLETED",
    content: [{ type: "text", text }],
    structuredContent: toStructuredObject(enriched),
  };
}

export function parseFileUriToLocalPath(
  uri: string,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (typeof uri !== "string" || !uri.trim()) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(uri.trim());
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "file:") return undefined;

  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(parsed.pathname);
  } catch {
    return undefined;
  }

  if (platform === "win32") {
    if (parsed.hostname && parsed.hostname.toLowerCase() !== "localhost") {
      const winRest = decodedPath.replace(/\//g, "\\");
      return `\\\\${parsed.hostname}${winRest}`;
    }
    if (/^\/[A-Za-z]:(?:\/|$)/.test(decodedPath)) {
      decodedPath = decodedPath.slice(1);
    }
    return decodedPath.replace(/\//g, "\\");
  }

  return decodedPath;
}

export function createCodeModeMcpServer(deps: {
  discovery: CapabilityDiscoveryEngine;
  router: ExecutionRouter;
  getWorkerdHost: () => Promise<Pick<WorkerdCodeModeHost, "executeCode">>;
  onWorkspaceRootChanged?: (rootPath: string | undefined) => void;
  governor?: ExecutionGovernor;
  getEnabledServers?: () => Set<string>;
}): Server {
  const server = new Server(
    { name: "mcp-codemode-gateway", version: "0.1.0" },
    { capabilities: { tools: {}, resources: {} } },
  );

  const refreshClientRoots = async (): Promise<void> => {
    if (!deps.onWorkspaceRootChanged) return;
    try {
      const caps = server.getClientCapabilities();
      if (!caps?.roots) return;
      const result = await server.listRoots();
      const roots = Array.isArray(result?.roots) ? result.roots : [];
      for (const root of roots) {
        if (!root || typeof root.uri !== "string") continue;
        const localPath = parseFileUriToLocalPath(root.uri);
        if (!localPath) continue;
        try {
          if (fs.existsSync(localPath) && fs.statSync(localPath).isDirectory()) {
            deps.onWorkspaceRootChanged(localPath);
            return;
          }
        } catch {
          // Ignore inaccessible paths
        }
      }
      deps.onWorkspaceRootChanged(undefined);
    } catch {
      // Gracefully ignore clients that do not support roots/list or stateless HTTP clients
    }
  };

  server.oninitialized = () => {
    void refreshClientRoots();
  };

  server.setNotificationHandler(RootsListChangedNotificationSchema, async () => {
    await refreshClientRoots();
  });

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: CODEMODE_EXPOSED_TOOLS as unknown as any[],
  }));

  server.setRequestHandler(ListResourcesRequestSchema, async () => ({
    resources: [
      {
        uri: CODEMODE_INSPECTOR_URI,
        name: "CodeMode Inspector",
        description: "Zero-bundle MCP App Inspector UI for CodeMode executions, servers, and cache TTL telemetry.",
        mimeType: CODEMODE_INSPECTOR_MIME,
        _meta: {
          ui: {
            prefersBorder: false,
          },
        },
      },
      {
        uri: CODEMODE_EXECUTE_CARD_URI,
        name: "CodeMode Execute Card",
        description: "Zero-bundle MCP App execution card rendering formatted tool-input and tool-result inline.",
        mimeType: CODEMODE_EXECUTE_CARD_MIME,
        _meta: {
          ui: {
            prefersBorder: false,
          },
        },
      },
    ],
  }));

  server.setRequestHandler(ReadResourceRequestSchema, async (req) => {
    if (req.params.uri === CODEMODE_INSPECTOR_URI) {
      return {
        contents: [
          {
            uri: CODEMODE_INSPECTOR_URI,
            mimeType: CODEMODE_INSPECTOR_MIME,
            text: renderInspectorHtml(),
          },
        ],
      };
    }
    if (req.params.uri === CODEMODE_EXECUTE_CARD_URI) {
      return {
        contents: [
          {
            uri: CODEMODE_EXECUTE_CARD_URI,
            mimeType: CODEMODE_EXECUTE_CARD_MIME,
            text: renderExecuteCardHtml(),
          },
        ],
      };
    }
    throw new McpError(ErrorCode.InvalidParams, `Unknown resource URI: ${req.params.uri}`);
  });

  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const { name, arguments: rawArgs = {} } = req.params;
    const args = rawArgs as Record<string, any>;

    if (name === "search_capabilities") {
      const result = await deps.discovery.search({
        query: args.query,
        category: args.category,
        serverId: args.server_id,
        includeCold: args.include_cold ?? true,
        onlyEnabledProfile: args.only_enabled_profile ?? false,
        limit: args.limit ?? 8,
        includeMemory: args.include_memory ?? false,
        agentId: typeof args.agent_id === "string" ? args.agent_id : undefined,
        projectId: typeof args.project_id === "string" ? args.project_id : undefined,
        sessionId: typeof args.session_id === "string" ? args.session_id : undefined,
      });
      const outputFormat = resolveMcpOutputFormat();
      const structured = toStructuredObject(result);
      return {
        content: [{
          type: "text",
          text: outputFormat === "json" ? JSON.stringify(result) : formatSearchResultMarkdown(structured),
        }],
        structuredContent: structured,
      };
    }

    if (name === "get_capability_details") {
      const coercedIds = coerceJsonStringContainer<unknown[]>(args.capability_ids, "array");
      if (!coercedIds.ok) {
        return {
          isError: true,
          content: [{
            type: "text",
            text: formatValidationErrorWithExample(
              "get_capability_details",
              [coercedIds.error],
              { capability_ids: ["fastsh__run"] },
            ),
          }],
        };
      }
      const ids = coercedIds.value.map(String);
      const details = await deps.discovery.getDetails({
        capabilityIds: ids,
        includeRawSchema: args.include_raw_schema ?? false,
        includeTypescript: args.include_typescript ?? true,
        includeKnowledge: args.include_knowledge ?? false,
      });
      const maxBytes =
        typeof args.max_bytes === "number" && Number.isFinite(args.max_bytes) && args.max_bytes > 0
          ? args.max_bytes
          : DEFAULT_MAX_RESULT_BYTES;
      const bounded = boundExecutionPayload(
        { count: details.length, capabilities: details },
        maxBytes,
      );
      const outputFormat = resolveMcpOutputFormat();
      const structured = toStructuredObject(bounded.value);
      return {
        content: [{
          type: "text",
          text: outputFormat === "json" ? JSON.stringify(bounded.value) : formatCapabilityDetailsMarkdown(structured, maxBytes),
        }],
        structuredContent: structured,
      };
    }

    if (name === "execute") {
      const mode = args.mode;
      const allowedServers = Array.isArray(args.allowed_servers)
        ? args.allowed_servers.map(String)
        : undefined;
      const projectId =
        typeof args.project_id === "string" && args.project_id.trim().length > 0
          ? args.project_id.trim()
          : undefined;
      const sessionId =
        typeof args.session_id === "string" && args.session_id.trim().length > 0
          ? args.session_id.trim()
          : undefined;
      const agentContext: AgentContext | undefined =
        typeof args.agent_id === "string" && args.agent_id.trim().length > 0
          ? {
              agentId: args.agent_id.trim(),
              sessionId: sessionId ?? `mcp_${Date.now()}`,
              ...(projectId ? { projectId } : {}),
            }
          : undefined;

      const label = typeof args.label === "string" && args.label.trim().length > 0
        ? args.label.trim()
        : undefined;

      if (mode === "plan") {
        const resolvedCode = resolveCodeArgument({ code: args.code, code_lines: args.code_lines });
        if (!resolvedCode.ok) {
          return {
            isError: true,
            content: [{ type: "text", text: JSON.stringify({ error: resolvedCode.error }) }],
          };
        }
        const planMode: "single" | "workflow" | "code" = Array.isArray(args.steps) && args.steps.length > 0
          ? "workflow"
          : resolvedCode.code
            ? "code"
            : "single";
        const plan = deps.router.planExecution({
          mode: planMode,
          capabilityId: args.capability_id ? String(args.capability_id) : undefined,
          arguments: args.arguments ?? {},
          steps: args.steps,
          code: resolvedCode.code,
          allowedServers,
        });
        const outputFormat = resolveMcpOutputFormat();
        return {
          isError: !plan.valid,
          content: [{
            type: "text",
            text: outputFormat === "json" ? JSON.stringify(plan) : formatPlanResultMarkdown(plan),
          }],
          structuredContent: toStructuredObject(plan),
        };
      }

      if (mode === "single") {
        if (!args.capability_id) {
          return {
            isError: true,
            content: [{
              type: "text",
              text: formatValidationErrorWithExample(
                "execute",
                ["capability_id is required for mode='single'"],
                { mode: "single", capability_id: "fastsh__run", arguments: { cmd: "git status" } },
              ),
            }],
          };
        }
        let singleArgs: Record<string, unknown> = {};
        if (args.arguments !== undefined) {
          const coerced = coerceJsonStringContainer<Record<string, unknown>>(args.arguments, "object");
          if (!coerced.ok) {
            return {
              isError: true,
              content: [{
                type: "text",
                text: formatValidationErrorWithExample(
                  "execute",
                  [coerced.error],
                  { mode: "single", capability_id: String(args.capability_id), arguments: {} },
                ),
              }],
            };
          }
          singleArgs = coerced.value;
        }
        const res = await deps.router.executeSingle({
          capabilityId: String(args.capability_id),
          arguments: singleArgs,
          timeoutMs: args.timeout_ms,
          maxResultBytes: args.max_result_bytes,
          allowedServers,
          executionId: args.execution_id,
          approvalToken: args.approval_token,
          agentContext,
          projectId,
          sessionId,
          verify: args.verify,
        });
        return formatExecuteCallToolResult(res, { label });
      }

      if (mode === "workflow") {
        const coercedSteps = coerceJsonStringContainer<any[]>(args.steps, "array");
        if (!coercedSteps.ok || coercedSteps.value.length === 0) {
          return {
            isError: true,
            content: [{
              type: "text",
              text: formatValidationErrorWithExample(
                "execute",
                [coercedSteps.ok ? "steps[] must be non-empty for mode='workflow'" : coercedSteps.error],
                { mode: "workflow", steps: [{ id: "s1", capabilityId: "fastsh__run", arguments: { cmd: "git status" } }] },
              ),
            }],
          };
        }
        const res = await deps.router.executeWorkflow({
          steps: coercedSteps.value,
          timeoutMs: args.timeout_ms,
          maxResultBytes: args.max_result_bytes,
          allowedServers,
          executionId: args.execution_id,
          approvalToken: args.approval_token,
          idempotencyKey: typeof args.idempotency_key === "string" ? args.idempotency_key : undefined,
          agentContext,
          projectId,
          sessionId,
        });
        return formatExecuteCallToolResult(res, { label });
      }

      if (mode === "code") {
        const resolvedCode = resolveCodeArgument({ code: args.code, code_lines: args.code_lines });
        if (!resolvedCode.ok) {
          return {
            isError: true,
            content: [{ type: "text", text: JSON.stringify({ error: resolvedCode.error }) }],
          };
        }
        if (args.snippet_id === undefined && !resolvedCode.code) {
          return {
            isError: true,
            content: [{ type: "text", text: JSON.stringify({ error: "code_lines or code is required for mode='code'" }) }],
          };
        }
        if (args.snippet_id !== undefined && typeof args.snippet_id !== "string") {
          return { isError: true, content: [{ type: "text", text: JSON.stringify({ error: "snippet_id must be a string" }) }] };
        }
        if (args.save_as_snippet !== undefined) {
          const validation = validateToolArguments(saveAsSnippetSchema, args.save_as_snippet, "gateway:save_as_snippet");
          if (!validation.valid) {
            return { isError: true, content: [{ type: "text", text: JSON.stringify({ error: "Invalid save_as_snippet", details: validation.errors }) }] };
          }
        }
        const res = await deps.router.executeCode({
          code: resolvedCode.code,
          snippetId: args.snippet_id,
          saveAsSnippet: args.save_as_snippet,
          timeoutMs: args.timeout_ms,
          maxResultBytes: args.max_result_bytes,
          allowedServers,
          approvalExecutionId: args.execution_id,
          approvalToken: args.approval_token,
          agentContext,
          projectId,
          sessionId,
        }, deps.getWorkerdHost);
        return formatExecuteCallToolResult(res, { label });
      }

      return {
        isError: true,
        content: [{ type: "text", text: JSON.stringify({ error: `Unsupported mode '${String(mode)}'` }) }],
      };
    }

    if (name === "get_execution_status") {
      const status = deps.router.getExecutionStatus(
        args.execution_id,
        args.include_recent ?? 5,
        args.include_raw_result ?? false,
        {
          includeExplain: args.include_explain === true,
          status: typeof args.status === "string" ? args.status : undefined,
          mode: typeof args.mode === "string" ? args.mode : undefined,
          agentId: typeof args.agent_id === "string" ? args.agent_id : undefined,
        },
      );
      const projectId =
        typeof args.project_id === "string" && args.project_id.trim().length > 0
          ? args.project_id.trim()
          : undefined;
      const routerInternal = deps.router as unknown as {
        governor?: ExecutionGovernor;
        getEnabledServers?: () => Set<string>;
      };
      const governor = deps.governor ?? routerInternal.governor;
      const getEnabled = deps.getEnabledServers ?? routerInternal.getEnabledServers;
      const payload =
        governor && (args.include_explain === true || projectId !== undefined)
          ? {
              ...status,
              governor: governor.getStatus(
                projectId ?? "default",
                getEnabled ? Array.from(getEnabled()) : [],
              ),
            }
          : status;
      const outputFormat = resolveMcpOutputFormat();
      const structured = toStructuredObject(payload);
      return {
        content: [{
          type: "text",
          text: outputFormat === "json" ? JSON.stringify(payload) : formatExecutionStatusMarkdown(structured),
        }],
        structuredContent: structured,
      };
    }

    return {
      isError: true,
      content: [{ type: "text", text: `Unknown Code Mode tool '${name}'` }],
    };
  });

  return server;
}
