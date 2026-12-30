---
name: mcp-security-hardening
description: Use when auditing releases, modifying DynamicWorkerExecutor sandbox settings, configuring Cloudflare API tokens, writing test fixtures with mock keys, or editing config/policies.json in MCP Code Mode
tags: [security, audit, secrets, least-privilege, policies, gitleaks, sandbox]
triggers: [security audit, secret scan, policies, hardening, globalOutbound, release check]
---

# MCP Security Hardening Skill

## Overview
MCP Code Mode enforces defense-in-depth: zero direct egress from sandboxed JS (`globalOutbound: null`), least-privilege tokens, policy-gated destructive actions, and verified zero-leakage across tracked files, Git history, and release tarballs. **Violating the letter of these controls is violating their spirit.**

## When to Use
- Before any commit, tag, or public GitHub release
- Touching `DynamicWorkerExecutor`, `codemode-worker.ts`, `config/policies.json`, or CI workflows
- Writing tests that exercise secret redaction (risk of tripping GitHub Secret Scanning)

## Security Controls Quick Reference

| Surface | Mandatory Control | Verification Command |
|---|---|---|
| Sandbox egress | Keep `globalOutbound: null` on `DynamicWorkerExecutor`; route external APIs through governed MCP servers | `npm run test:bootstrap` |
| Remote Worker auth | `REQUIRE_EXEC_AUTH="true"` + Bearer token from gitignored `.codemode-bridge.secret` (`0600`) | `node --import tsx --test tests/bridge-auth-sync.test.ts` |
| Cloudflare CI token | Scoped API Token (`Workers Scripts:Edit`, `Account Settings:Read`) — NEVER Global API Key | Check token scope in Cloudflare dashboard |
| Git & release tarball | Zero secrets, personal paths, `.env`, or `*.sqlite` in tracked files, Git history, and `npm pack` | `node scripts/security-audit.mjs --scan-history --check-pack` |
| Dependencies | Zero high/critical advisories; pin GitHub Actions by full commit SHA | `npm audit --audit-level=high` |
| Destructive tools | Gate with `require_confirmation` in `config/policies.json` | Out-of-band `approve <executionId>` only |

## Synthetic Secret Hygiene in Tests
Never write literal provider key patterns (`AIzaSy...`, `ghp_...`, `github_pat_...`, `AKIA...`) in test files—GitHub Secret Scanning flags them as public leaks even in `tests/`. Construct synthetic test fixtures dynamically:

```ts
// Safe: exercises redactor without embedding a literal key signature in Git
const fakeGoogleKey = ["AIza", "SyD-1234567890", "abcdefghijklmnopqrstuvwxyz"].join("");
```

## Common Mistakes & Rationalizations

| Excuse | Reality |
|---|---|
| "Remove `globalOutbound: null` so sandbox JS can call `fetch()`" | Breaks sandbox isolation, enables SSRF/exfiltration, and bypasses MCP policy/audit logs. Route via MCP server. |
| "Use Cloudflare Global API Key in CI to save 2 minutes" | Compromises entire account if CI leaks. Create a scoped token (`Workers Scripts:Edit`, `Account Settings:Read`). |
| "Unit tests passed, skip `--scan-history --check-pack`" | Unit tests do not scan historical commits or `npm pack` tarballs. Public leaks are irreversible. |
| "It's just a fake key in a unit test" | GitHub Secret Scanning still raises public leak alerts. Concatenate synthetic fixtures at runtime. |

## Red Flags — STOP
- Any proposal to remove `globalOutbound: null` or `REQUIRE_EXEC_AUTH`
- Global API Key in `.env`, CI secrets, or scripts
- Literal provider key strings in `tests/` or skipping `security-audit.mjs --scan-history --check-pack`
