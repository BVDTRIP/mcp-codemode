---
name: codemode-orchestration
description: Orchestrate multi-tool MCP workflows inside Cloudflare workerd Code Mode using search_capabilities, get_capability_details, and execute(mode=code).
tags: [codemode, mcp, workerd, orchestration, capwiki]
triggers: [codemode, workerd, batch tools, mcp gateway]
---

# Code Mode Orchestration Skill

## When to Use
Use whenever combining 2+ MCP tool calls, filtering large payloads (>4 KB) before returning to the LLM context, or discovering capabilities via CapWiki + Code Mode.

## Rules
1. Discover first: call `search_capabilities` or `mcp.capability_wiki.search_skills` before invoking unfamiliar tools.
2. Fetch exact schemas on demand with `get_capability_details`.
3. Prefer `execute(mode="code")` with `Promise.all(...)` to parallelize independent calls inside Cloudflare `workerd` (`globalOutbound: null`).
4. Respect `config/policies.json`: operations flagged `require_confirmation` must be approved out-of-band via `node bin/mcp-codemode.mjs approve <executionId>`.
