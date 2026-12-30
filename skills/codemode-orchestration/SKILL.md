---
name: codemode-orchestration
description: Use when orchestrating 2+ MCP tool calls, filtering payloads over 4 KB, hitting fastsh write-lock timeouts, or encountering AST preflight or require_confirmation gates in MCP Code Mode
tags: [codemode, mcp, workerd, orchestration, capwiki, fastsh, codeops]
triggers: [codemode, workerd, batch tools, mcp gateway, fastsh write lock, require_confirmation]
---

# Code Mode Orchestration Skill

## Overview
MCP Code Mode collapses all upstream MCP tools behind 4 gateway tools (`search_capabilities`, `get_capability_details`, `execute`, `get_execution_status`). Batch multi-step work and filter large outputs (>4 KB) inside `execute(mode="code")` so raw payloads never bloat LLM context.

## When to Use
- Combining 2+ upstream MCP calls or processing outputs >4 KB
- Discovering unfamiliar MCP capabilities or skills via `capability-wiki`
- Encountering `AST_PREFLIGHT_REJECTED`, `fastsh:run` write-lock timeout, or `require_confirmation` blocks

**When NOT to use:** Single atomic call with small (<4 KB) output — use `execute(mode="single")`.

## Mode & Sandbox Quick Reference

| Need | Exact Pattern |
|---|---|
| Discover tools/skills | `search_capabilities` or `mcp.capability_wiki.search_skills({ query, scope: "plan" })` |
| Inspect exact schema | `get_capability_details({ capability_ids: ["server__tool"] })` |
| Dry-run plan (0 upstream calls) | `execute(mode="plan", ...)` |
| 1 small atomic call | `execute(mode="single", capability_id, arguments)` |
| Ordered DAG with output wiring | `execute(mode="workflow", steps)` using `$steps.<stepId>.<dotPath>` |
| 2+ calls or >4 KB filtering | `execute(mode="code", code)` — filter/project in-sandbox before `return` |
| Operator confirmation gate | Stop and report `execution_id`; resume only after `node bin/mcp-codemode.mjs approve <executionId>` |

## Sandbox Constraints (Critical)
1. **Hyphenated server IDs use underscores in JS:** Call `mcp.capability_wiki.search_skills(...)`, NEVER `mcp["capability-wiki"]` (AST preflight rejects computed bracket access on `mcp`).
2. **Avoid `fastsh:run` write-lock contention:** Do NOT run multiple `mcp.fastsh.run(...)` calls in `Promise.all` (triggers 10s write-lock timeout). Run `mcp.fastsh.run` sequentially inside one `mode="code"` function, or use `mcp.codeops.batch_search` / `mcp.codeops.read_slices` for parallel read-only ops.
3. **Never bypass `require_confirmation`:** If policy blocks an operation, stop and return the pending `execution_id`. Never re-run the blocked action via `fastsh` or another tool.

```ts
// Filter large outputs in-sandbox; keep fastsh.run sequential to avoid write-lock timeouts
async () => {
  const status = await mcp.fastsh.run({ cmd: "rtk git status --short", cwd: "/repo" });
  const hits = await mcp.codeops.batch_search({
    cwd: "/repo",
    queries: [{ type: "text", pattern: "ERROR", path: "logs", maxResults: 20 }],
  });
  return { status: status.data, errorSummary: hits.data };
}
```

## Common Mistakes & Rationalizations

| Excuse | Reality |
|---|---|
| "Call `mode='single'` 4 times, faster than writing JS" | 4x turn latency and dumps raw >4 KB payloads into context. Use one `mode="code"` call. |
| "`Promise.all` on 4 `mcp.fastsh.run` calls" | Serializes on `fastsh:run` write lock and times out at 10s. Run `fastsh.run` sequentially or use `codeops`. |
| "Run blocked cleanup via `fastsh` to bypass `require_confirmation`" | Policy bypass violation. Stop and request `node bin/mcp-codemode.mjs approve <executionId>`. |

## Red Flags — STOP
- Returning >4 KB unfiltered logs into LLM context
- Bracket access `mcp["server-name"]` instead of `mcp.server_name`
- Routing around a `require_confirmation` denial via shell
