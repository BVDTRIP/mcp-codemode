---
name: mcp-security-hardening
description: Enforce least-privilege security, secret redaction, AST preflight, and zero-leakage Git hygiene for MCP Code Mode deployments.
tags: [security, audit, secrets, least-privilege, policies]
triggers: [security audit, secret scan, policies, hardening]
---

# MCP Security Hardening Skill

## Checklist
1. Keep `globalOutbound: null` on `DynamicWorkerExecutor` to prevent unmediated network egress from sandboxed JS.
2. Run `npm run audit:security` before every commit or release to guarantee zero secrets, personal paths, or local DBs in tracked files.
3. Use scoped Cloudflare API tokens (`Workers Scripts:Edit`, `Account Settings:Read`) instead of Global API Keys.
4. Keep destructive operations gated by `require_confirmation` in `config/policies.json`.
