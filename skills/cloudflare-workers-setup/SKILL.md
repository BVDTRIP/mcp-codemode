---
name: cloudflare-workers-setup
description: Use when setting up, deploying, or debugging Cloudflare workerd, Miniflare v5, Wrangler, BRIDGE_TOKEN auth, or local/cloud/hybrid execution modes in MCP Code Mode
tags: [cloudflare, workers, wrangler, workerd, miniflare, hybrid, bridge]
triggers: [cloudflare, wrangler, deploy worker, worker_loaders, BRIDGE_TOKEN, hybrid mode, cloud mode]
---

# Cloudflare Workers & workerd Setup Skill

## Overview
MCP Code Mode runs in `local` mode by default using Miniflare v5 + `workerd` with zero Cloudflare account required. Remote Cloudflare deployment (`cloud` or `hybrid` mode) is optional, fail-closed, and requires verified HTTPS bridge auth before declaring success.

## When to Use
- Bootstrapping or troubleshooting `local`, `cloud`, or `hybrid` execution modes
- Encountering `BRIDGE_TOKEN` mismatch, `401 Unauthorized` on `/execute-code`, `worker_loaders` errors, or `/health` failures
- Rendering `wrangler.local.jsonc` or running `wrangler deploy`

**When NOT to use:** Local-only development already passing `npm run verify` with no remote Cloudflare requirement.

## Mode & Resource Reference

| Mode | Sandbox Runtime | Host Loopback Bridge | Cloudflare Account | Required Auth |
|---|---|---|---|---|
| `local` (default) | Local Miniflare v5 `workerd` (`LOADER: worker-loader`) | Ephemeral per-session token on `127.0.0.1` | Not required | Automatic |
| `cloud` | Remote Cloudflare Worker (`RemoteWorkerCodeModeHost`) | None (stateless Worker) | Required | `BRIDGE_TOKEN` + `REQUIRE_EXEC_AUTH="true"` |
| `hybrid` | Remote Cloudflare Worker | Local bridge via HTTPS Tunnel | Required | Shared `.codemode-bridge.secret` (`0600`) synced to `BRIDGE_TOKEN` |

## Required Setup Contract
1. **Never deploy with placeholder URLs:** In `hybrid` mode, `validateBridgeUrl` rejects `.invalid`, `.example`, `localhost`, `127.0.0.1`, and non-HTTPS URLs before Wrangler runs. Provision a real HTTPS tunnel first (`cloudflared tunnel --url http://127.0.0.1:<port>`).
2. **Sync shared bridge identity:** Store the shared token in gitignored `.codemode-bridge.secret` (`0600`) and push the exact same value via `wrangler secret put BRIDGE_TOKEN`. Keep `REQUIRE_EXEC_AUTH = "true"` in `wrangler.local.jsonc`.
3. **Separate deploy from health:** `wrangler deploy` exit `0` only proves upload (`deployed: true`). Setup is NOT complete until `GET <workerUrl>/health` returns HTTP `200` (`healthVerified: true`).
4. **Never commit local state or mutate DNS:** Keep `.env`, `wrangler.local.jsonc`, and `.codemode-bridge.secret` untracked. Never alter DNS/zones automatically or delete remote Workers during local `uninstall`.

```powershell
# Preview hybrid provisioning without remote changes
node scripts/setup.mjs cloudflare --mode hybrid --bridge-url https://tunnel.example.com --dry-run

# Provision, sync .codemode-bridge.secret -> BRIDGE_TOKEN, deploy, and verify /health
node scripts/setup.mjs cloudflare --mode hybrid --bridge-url https://tunnel.example.com
```

## Common Mistakes & Rationalizations

| Excuse | Reality |
|---|---|
| "Deploy with `bridge.example.invalid` now, fix tunnel later" | Breaks hybrid bridge auth immediately; fails pre-deploy validation. Use `local` mode or a live `cloudflared` HTTPS URL. |
| "`wrangler deploy` exited 0, so setup succeeded" | Upload != healthy runtime. Verify `GET /health` HTTP `200` before reporting success. |
| "Commit `wrangler.local.jsonc` so teammates can run it" | Leaks account IDs and local bindings. Commit only `wrangler.jsonc.template` and `.env.example`. |

## Red Flags — STOP
- Placeholder `.invalid` or `http://localhost` bridge URL in `hybrid` mode
- `BRIDGE_TOKEN` generated independently from `.codemode-bridge.secret`
- Reporting setup complete while `/health` fails or `workerUrl` is missing
