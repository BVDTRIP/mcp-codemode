# mcp-codemode — Agent-First MCP Operations & Execution Gateway

`mcp-codemode` isolates 100+ MCP servers and 2,100+ capabilities behind progressive-disclosure discovery, deterministic DAG workflows, and a Cloudflare `workerd` JS/TS sandbox, cutting static schema tokens by >98% and bounding returned payloads with automatic secret redaction.

## Agent Lifecycle (Default Output: JSON)
1. **Orient:** `mcp-codemode workspace` (or `--brief`) — inspect active profile, enabled servers, pending approvals, and context savings.
2. **Route & Discover:** `mcp-codemode route "<task>" --request-id <id> --agent <agentId> --session <sessionId>` — rank candidate capabilities, enforce Ecosystem Routers, and inspect observable selection/exclusion criteria without loading raw schemas.
3. **Inspect On-Demand:** `mcp-codemode details <canonicalId>` — load exact JSON Schema, TypeScript signature, policy action, and reliability stats only for selected tools.
4. **Plan & Execute:**
   - Pre-flight: `mcp-codemode plan --capability <id> --args '<json>'` (or `--steps '<json>'`).
   - Single call: `mcp-codemode exec <id> '<json>' --request-id <id>`.
   - Multi-step DAG: `mcp-codemode workflow '<steps_json>' --request-id <id>`.
   - Sandboxed composition (`>=2` calls or `>4 KB` filtering): `mcp-codemode code '<async_fn>'`.
5. **Verify & Trace:** `mcp-codemode trace <executionId|requestId>` and `mcp-codemode explain <executionId>` — inspect 9-phase Agent Trace and 6-stage verification evidence.

## Exit Codes
- `0`: Success (`COMPLETED` or read query succeeded)
- `1`: Runtime or upstream tool execution error (`FAILED`)
- `2`: Usage, input JSON, or schema argument error
- `3`: Policy gate or confirmation required (`PENDING_CONFIRMATION` / `DENIED`)

## Human / Supervisor Terminal Workspace
Run `mcp-codemode tui` in an interactive TTY (`PowerShell` / `Windows Terminal`) to inspect live workspaces, capabilities, routing, executions, 9-phase traces, context economy, MCP servers, diagnostics, and audit timelines without interrupting background agent operations. Agents MUST NOT invoke `tui` without `--snapshot`.
