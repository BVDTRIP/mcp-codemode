# Cloudflare Setup & Provisioning Guide

## 1. Exact Cloudflare Resource Classification

Derived directly from `src/worker/workerd-host.ts` and `src/worker/codemode-worker.ts`:

| Cloudflare Product | Classification | Notes |
|---|---|---|
| **Local `workerd` (Miniflare v5)** | **Obligatory (Default Local Mode)** | Installed via `npm ci`. Executes `@cloudflare/codemode` `DynamicWorkerExecutor` with `LOADER: { type: "worker-loader" }` and `globalOutbound: null`. Requires **no** Cloudflare account. |
| **Cloudflare Workers + `worker_loaders` (`LOADER`)** | **Optional (Cloud Mode)** | Deploy `dist/codemode-worker.mjs` with `wrangler.local.jsonc` generated from `wrangler.jsonc.template`. |
| **Worker Secrets (`BRIDGE_TOKEN`) & Vars (`BRIDGE_URL`)** | **Optional (Cloud Mode)** | Auto-generated 256-bit Bearer token provisioned via `wrangler secret put BRIDGE_TOKEN` (never committed to Git). |
| **Cloudflare Tunnel (`cloudflared`) + Access** | **Optional (Hybrid Mode)** | Only required if a remote Cloudflare Worker must invoke local STDIO MCP servers on your workstation. Never exposes unauthenticated ports and never mutates DNS automatically. |
| **KV, D1, R2, Durable Objects, Queues, Workflows, AI Gateway** | **Not Used** | Local registry, event store, and operational memory use Node 24's built-in `node:sqlite` (WAL). |

## 2. Least-Privilege Authentication

Choose one of two official Wrangler authentication methods:

1. **Interactive OAuth (recommended for developers):**
   ```sh
   npx wrangler login
   ```
2. **Scoped API Token (recommended for headless/CI environments):**
   Create a Custom API Token in the Cloudflare Dashboard with **only**:
   - `Account` -> `Workers Scripts` -> `Edit`
   - `Account` -> `Account Settings` -> `Read`
   Export `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` in your shell session. **Never** use the Global API Key and **never** commit tokens to `.env` or Git.

## 3. Running Cloud Bootstrap

```powershell
# Dry-run plan (zero remote mutations)
.\setup.ps1 -Command cloudflare -DryRun

# Provision secret, deploy worker, and verify /health
.\setup.ps1 -Mode cloud -WorkerName my-codemode-orchestrator -BridgeUrl https://your-tunnel.example.com
```

Idempotency guarantees:
- Reuses existing `wrangler.local.jsonc` when unchanged; creates a SHA-256 backup in `.codemode-backups/` before updating.
- Deploys to the same Worker name (updates in-place, zero duplicates).
- Never modifies DNS records or custom domains automatically.

## 4. Guarded Remote Teardown

`uninstall` **never** deletes remote Cloudflare resources. To explicitly delete a deployed Worker:

```sh
node scripts/setup.mjs cloudflare --confirm-delete <workerName>
```
