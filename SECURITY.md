# Security Policy

## Security Architecture
- **Sandbox isolation:** Sandboxed compositions run inside Cloudflare `workerd` (`DynamicWorkerExecutor`) with `globalOutbound: null` (direct `fetch()`/`connect()` egress blocked) and AST preflight (`src/security/ast-preflight.ts`).
- **Loopback RPC authentication:** Worker-to-host RPC calls require a per-session 256-bit Bearer token (`src/bridge/loopback-rpc-server.ts`).
- **Out-of-band human approval:** Destructive or mutating tools matching `config/policies.json` require explicit terminal approval (`node bin/mcp-codemode.mjs approve <executionId>`).
- **Secret redaction:** `src/security/redactor.ts` scrubs tokens, keys, passwords, cookies, and Bearer headers before writing audit logs or returning errors.
- **Least privilege:** Local Mode requires zero cloud credentials. Cloud Mode uses scoped Wrangler tokens (`Workers Scripts:Edit`, `Account Settings:Read`) and never commits secrets to Git.
- **Automated audit:** Run `npm run audit:security` (also enforced in CI) to verify zero secrets, personal paths, or forbidden artifacts in tracked files.

## Reporting a Vulnerability
Please report security issues privately to the repository maintainer rather than opening a public issue.
