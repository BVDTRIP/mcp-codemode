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
      "Execute MCP capabilities in four modes: 'plan' (dry-run ExecutionPlan with zero upstream calls), 'code' (PREFERRED for >=2 tool calls, parallel Promise.all, or filtering/aggregating payloads >4 KB in a Cloudflare workerd JS/TS sandbox), 'workflow' (ordered/DAG steps with $steps.<stepId>.<dotPath> interpolation), or 'single' (1 atomic call with small output). Enforces original schema validation, policies, and network isolation.",
    inputSchema: {
      type: "object",
      properties: {
        mode: {
          type: "string",
          enum: ["plan", "single", "workflow", "code"],
          description:
            "Execution mode: 'plan' dry-run ExecutionPlan (no upstream calls), 'code' sandboxed JS/TS composition (prefer for >=2 calls or >4 KB payloads), 'workflow' sequential/DAG steps, or 'single' atomic tool call",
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
        code: {
          type: "string",
          description:
            "For mode='code': async JS/TS arrow function executed in Cloudflare workerd DynamicWorkerExecutor (globalOutbound: null; TypeScript syntax supported). Prefer for >=2 calls or >4 KB payloads to filter/project in-sandbox before returning. Example: `async () => { const [a, b] = await Promise.all([mcp.fastsh.run({ cmd: \"git status -s\", cwd }), mcp.fastsh.run({ cmd: \"git log -n 5 --oneline\", cwd })]); return { status: a.data, recent: b.data }; }`",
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

function toStructuredObject(value: unknown): Record<string, unknown> {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return { value };
}

export function formatExecuteCallToolResult(res: ExecuteResponse): {
  isError: boolean;
  content: Array<Record<string, unknown>>;
  structuredContent: Record<string, unknown>;
} {
  const cacheTtlWarning = res.cacheTtlWarning ?? buildCacheTtlWarning(res.durationMs);
  const enriched: ExecuteResponse = cacheTtlWarning
    ? { ...res, cacheTtlWarning }
    : res;

  if (enriched.contentBlocks && enriched.contentBlocks.length > 0) {
    const { contentBlocks, ...jsonPayload } = enriched;
    return {
      isError: enriched.status !== "COMPLETED",
      content: [
        { type: "text", text: JSON.stringify(jsonPayload) },
        ...contentBlocks,
      ],
      structuredContent: toStructuredObject(jsonPayload),
    };
  }
  return {
    isError: enriched.status !== "COMPLETED",
    content: [{ type: "text", text: JSON.stringify(enriched) }],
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
      });
      return {
        content: [{ type: "text", text: JSON.stringify(result) }],
        structuredContent: toStructuredObject(result),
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
      return {
        content: [{ type: "text", text: JSON.stringify(bounded.value) }],
        structuredContent: toStructuredObject(bounded.value),
      };
    }

    if (name === "execute") {
      const mode = args.mode;
      const allowedServers = Array.isArray(args.allowed_servers)
        ? args.allowed_servers.map(String)
        : undefined;
      const agentContext: AgentContext | undefined =
        typeof args.agent_id === "string" && args.agent_id.trim().length > 0
          ? {
              agentId: args.agent_id.trim(),
              sessionId:
                typeof args.session_id === "string" && args.session_id.trim().length > 0
                  ? args.session_id.trim()
                  : `mcp_${Date.now()}`,
              ...(typeof args.project_id === "string" && args.project_id.trim().length > 0
                ? { projectId: args.project_id.trim() }
                : {}),
            }
          : undefined;

      if (mode === "plan") {
        const planMode: "single" | "workflow" | "code" = Array.isArray(args.steps) && args.steps.length > 0
          ? "workflow"
          : typeof args.code === "string" && args.code.trim().length > 0
            ? "code"
            : "single";
        const plan = deps.router.planExecution({
          mode: planMode,
          capabilityId: args.capability_id ? String(args.capability_id) : undefined,
          arguments: args.arguments ?? {},
          steps: args.steps,
          code: typeof args.code === "string" ? args.code : undefined,
          allowedServers,
        });
        return {
          isError: !plan.valid,
          content: [{ type: "text", text: JSON.stringify(plan) }],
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
          verify: args.verify,
        });
        return formatExecuteCallToolResult(res);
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
        });
        return formatExecuteCallToolResult(res);
      }

      if (mode === "code") {
        if (args.snippet_id === undefined && (typeof args.code !== "string" || !args.code.trim())) {
          return {
            isError: true,
            content: [{ type: "text", text: JSON.stringify({ error: "code is required for mode='code'" }) }],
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
          code: typeof args.code === "string" ? args.code : undefined,
          snippetId: args.snippet_id,
          saveAsSnippet: args.save_as_snippet,
          timeoutMs: args.timeout_ms,
          maxResultBytes: args.max_result_bytes,
          allowedServers,
          approvalExecutionId: args.execution_id,
          approvalToken: args.approval_token,
          agentContext,
        }, deps.getWorkerdHost);
        return formatExecuteCallToolResult(res);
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
      return {
        content: [{ type: "text", text: JSON.stringify(status) }],
        structuredContent: toStructuredObject(status),
      };
    }

    return {
      isError: true,
      content: [{ type: "text", text: `Unknown Code Mode tool '${name}'` }],
    };
  });

  return server;
}
