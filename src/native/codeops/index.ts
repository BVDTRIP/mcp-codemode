import type { SpillOptions } from "../../execution/spill-manager.ts";
import type {
  NativeMcpProvider,
  NativeToolCallResult,
} from "../native-provider.ts";
import {
  runApplyEdits,
  type ApplyEditsInput,
} from "./apply-edits.ts";
import {
  runBatchSearch,
  type BatchSearchInput,
  type CodeopsToolResult,
} from "./batch-search.ts";
import {
  runQuickOutline,
  runReadSlices,
  type QuickOutlineInput,
  type ReadSlicesInput,
} from "./read-slices.ts";
import {
  runChecks,
  type RunChecksInput,
} from "./run-checks.ts";
import {
  runWorkspaceSnapshot,
  type WorkspaceSnapshotInput,
} from "./workspace-snapshot.ts";

export const CODEOPS_SERVER_ID = "codeops";

function toNativeResult(result: CodeopsToolResult): NativeToolCallResult {
  return {
    content: [{ type: "text", text: result.text }],
    ...(result.structuredContent
      ? { structuredContent: { ...result.structuredContent, text: result.text } }
      : {}),
    ...(result.isError ? { isError: true } : {}),
  };
}

export function createCodeOpsProvider(opts?: {
  spillOptions?: SpillOptions;
  getDefaultCwd?: () => string | undefined;
}): NativeMcpProvider {
  const spillOptions = opts?.spillOptions;
  const withDefaultCwd = <T extends Record<string, unknown>>(args: T): T => {
    if (typeof args.cwd === "string" && args.cwd.trim().length > 0) {
      return args;
    }
    const fallback = opts?.getDefaultCwd?.();
    if (typeof fallback === "string" && fallback.trim().length > 0) {
      return { ...args, cwd: fallback };
    }
    return args;
  };

  return {
    serverId: CODEOPS_SERVER_ID,
    displayName: "CodeMode Native CodeOps",
    description:
      "In-process native workspace accelerator: parallel batch_search, multi-language quick_outline/read_slices, atomic apply_edits, concurrent run_checks, and fast workspace_snapshot.",
    version: "1.0.0",
    defaultCategory: "workspace",
    defaultRiskClass: "read_only",
    tools: [
      {
        name: "batch_search",
        description:
          "Run 1 to 20 parallel workspace search queries (text, regex, glob, fuzzy, symbol, related, or read-only git) with automatic ignore filtering and payload budgeting.",
        riskClass: "read_only",
        category: "workspace",
        tags: ["search", "grep", "glob", "symbol", "related", "git", "batch", "workspace"],
        annotations: {
          readOnlyHint: true,
          idempotentHint: true,
          destructiveHint: false,
        },
        inputSchema: {
          type: "object",
          properties: {
            cwd: {
              type: "string",
              description: "Absolute workspace directory to search in (defaults to process.cwd()).",
            },
            queries: {
              type: "array",
              minItems: 1,
              maxItems: 20,
              description: "List of search queries to execute in parallel.",
              items: {
                type: "object",
                properties: {
                  type: {
                    type: "string",
                    enum: ["text", "regex", "glob", "fuzzy", "git", "symbol", "related"],
                  },
                  pattern: { type: "string" },
                  path: { type: "string" },
                  cwd: { type: "string" },
                  glob: { type: "string" },
                  fileType: { type: "string" },
                  multiline: { type: "boolean" },
                  outputMode: {
                    type: "string",
                    enum: ["content", "files_with_matches", "count"],
                  },
                  sortBy: {
                    type: "string",
                    enum: ["path", "mtime"],
                  },
                  caseSensitive: { type: "boolean" },
                  contextLines: { type: "integer", minimum: 0, maximum: 20 },
                  maxResults: { type: "integer", minimum: 1, maximum: 200 },
                  enclosing: { type: "boolean" },
                },
                required: ["type", "pattern"],
              },
            },
            maxChars: {
              type: "integer",
              minimum: 500,
              maximum: 8800,
              description: "Maximum UTF-8 byte budget for the combined response.",
            },
          },
          required: ["queries"],
        },
        handler: async (args, ctx) =>
          toNativeResult(
            await runBatchSearch(withDefaultCwd(args) as unknown as BatchSearchInput, {
              spillOptions,
              signal: ctx.signal,
            }),
          ),
      },
      {
        name: "quick_outline",
        description:
          "Extract multi-language symbol outlines or signature-only skeletons for 1 to 40 workspace files.",
        riskClass: "read_only",
        category: "workspace",
        tags: ["outline", "skeleton", "symbols", "structure", "workspace"],
        annotations: {
          readOnlyHint: true,
          idempotentHint: true,
          destructiveHint: false,
        },
        inputSchema: {
          type: "object",
          properties: {
            cwd: {
              type: "string",
              description: "Absolute workspace directory (defaults to process.cwd()).",
            },
            paths: {
              type: "array",
              minItems: 1,
              maxItems: 40,
              items: { type: "string" },
              description: "Relative or absolute file paths within cwd to outline.",
            },
            mode: {
              type: "string",
              enum: ["outline", "skeleton"],
              description: "Return compact symbol list ('outline') or signature skeleton ('skeleton').",
            },
            maxChars: {
              type: "integer",
              minimum: 1000,
              maximum: 8800,
            },
          },
          required: ["paths"],
        },
        handler: async (args) =>
          toNativeResult(
            await runQuickOutline(withDefaultCwd(args) as unknown as QuickOutlineInput, {
              spillOptions,
            }),
          ),
      },
      {
        name: "read_slices",
        description:
          "Batch-read file outlines, named symbol bodies, and bounded line slices across workspace files in a single call.",
        riskClass: "read_only",
        category: "workspace",
        tags: ["read", "slice", "symbols", "outline", "lines", "workspace"],
        annotations: {
          readOnlyHint: true,
          idempotentHint: true,
          destructiveHint: false,
        },
        inputSchema: {
          type: "object",
          properties: {
            cwd: {
              type: "string",
              description: "Absolute workspace directory (defaults to process.cwd()).",
            },
            outlines: {
              type: "array",
              maxItems: 40,
              items: { type: "string" },
            },
            symbols: {
              type: "array",
              maxItems: 30,
              items: { type: "string" },
              description: "Symbol specs in 'path::sym1,Class.method' format.",
            },
            slices: {
              type: "array",
              maxItems: 30,
              items: {
                type: "object",
                properties: {
                  path: { type: "string" },
                  ranges: {
                    type: "array",
                    items: {
                      type: "array",
                      minItems: 2,
                      maxItems: 2,
                      items: { type: "integer", minimum: 1 },
                    },
                  },
                },
                required: ["path", "ranges"],
              },
            },
            lineRanges: {
              type: "array",
              maxItems: 30,
              items: { type: "string" },
              description: "Compact line range specs in 'path:start-end,s2-e2' format.",
            },
            maxChars: {
              type: "integer",
              minimum: 1000,
              maximum: 8800,
            },
          },
        },
        handler: async (args) =>
          toNativeResult(
            await runReadSlices(withDefaultCwd(args) as unknown as ReadSlicesInput, {
              spillOptions,
            }),
          ),
      },
      {
        name: "apply_edits",
        description:
          "Apply atomic multi-file hunk edits or file creations with optional dryRun, bestEffort, unified diff output, and post-edit verify command.",
        riskClass: "mutating",
        category: "workspace",
        tags: ["edit", "patch", "write", "atomic", "diff", "workspace"],
        annotations: {
          readOnlyHint: false,
          idempotentHint: false,
          destructiveHint: true,
        },
        inputSchema: {
          type: "object",
          properties: {
            cwd: {
              type: "string",
              description: "Absolute workspace directory (defaults to process.cwd()).",
            },
            edits: {
              type: "array",
              minItems: 1,
              maxItems: 50,
              items: {
                type: "object",
                properties: {
                  path: { type: "string" },
                  hunks: {
                    type: "array",
                    items: {
                      type: "object",
                      properties: {
                        target: { type: "string" },
                        replacement: { type: "string" },
                        startLine: { type: "integer", minimum: 1 },
                        endLine: { type: "integer", minimum: 1 },
                        replaceAll: { type: "boolean" },
                      },
                      required: ["target", "replacement"],
                    },
                  },
                  create: { type: "string" },
                  overwrite: { type: "boolean" },
                },
                required: ["path"],
              },
            },
            dryRun: { type: "boolean" },
            bestEffort: { type: "boolean" },
            diff: { type: "boolean" },
            verify: { type: "string" },
            verifyTimeoutSec: { type: "integer", minimum: 1, maximum: 150 },
            maxVerifyChars: { type: "integer", minimum: 300, maximum: 7500 },
          },
          required: ["edits"],
        },
        handler: async (args, ctx) =>
          toNativeResult(
            await runApplyEdits(withDefaultCwd(args) as unknown as ApplyEditsInput, {
              signal: ctx.signal,
            }),
          ),
      },
      {
        name: "run_checks",
        description:
          "Run 1 to 12 independent build, lint, or test commands concurrently with compact or full output budgeting and optional failFast.",
        riskClass: "mutating",
        category: "workspace",
        tags: ["checks", "test", "build", "lint", "verify", "workspace"],
        annotations: {
          readOnlyHint: false,
          idempotentHint: false,
          destructiveHint: false,
        },
        inputSchema: {
          type: "object",
          properties: {
            cwd: {
              type: "string",
              description: "Default absolute working directory for commands.",
            },
            commands: {
              type: "array",
              minItems: 1,
              maxItems: 12,
              items: {
                type: "object",
                properties: {
                  name: { type: "string" },
                  command: { type: "string" },
                  cwd: { type: "string" },
                  timeoutSec: { type: "integer", minimum: 1, maximum: 150 },
                },
                required: ["command"],
              },
            },
            concurrency: { type: "integer", minimum: 1, maximum: 8 },
            timeoutSec: { type: "integer", minimum: 1, maximum: 150 },
            outputMode: {
              type: "string",
              enum: ["compact", "full"],
            },
            failFast: { type: "boolean" },
            maxChars: { type: "integer", minimum: 500, maximum: 8800 },
          },
          required: ["commands"],
        },
        handler: async (args, ctx) =>
          toNativeResult(
            await runChecks(withDefaultCwd(args) as unknown as RunChecksInput, {
              spillOptions,
              signal: ctx.signal,
            }),
          ),
      },
      {
        name: "workspace_snapshot",
        description:
          "Capture a fast workspace overview: top-level directory entries, git branch/dirty status, detected project manifests, and oversized rule files.",
        riskClass: "read_only",
        category: "workspace",
        tags: ["snapshot", "workspace", "git", "manifests", "overview"],
        annotations: {
          readOnlyHint: true,
          idempotentHint: true,
          destructiveHint: false,
        },
        inputSchema: {
          type: "object",
          properties: {
            cwd: {
              type: "string",
              description: "Absolute workspace directory (defaults to process.cwd()).",
            },
            maxDepth: { type: "integer", minimum: 1, maximum: 3 },
            ruleSizeLimitBytes: { type: "integer", minimum: 1024, maximum: 1000000 },
          },
        },
        handler: async (args) =>
          toNativeResult(
            await runWorkspaceSnapshot(withDefaultCwd(args) as unknown as WorkspaceSnapshotInput),
          ),
      },
    ],
  };
}
