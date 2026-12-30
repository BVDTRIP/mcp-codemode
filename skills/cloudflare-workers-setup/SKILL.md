---
name: cloudflare-workers-setup
description: Configure, provision, and verify Cloudflare workerd (local Miniflare v5) and optional Cloudflare Workers deployments with worker_loaders (LOADER binding).
tags: [cloudflare, workers, wrangler, workerd, miniflare]
triggers: [cloudflare, wrangler, deploy worker, worker_loaders]
---

# Cloudflare Workers & workerd Setup Skill

## Resource Rules
1. Local Mode (default) uses Miniflare v5 + `workerd` with `LOADER: { type: "worker-loader" }` and requires zero Cloudflare account.
2. Cloud Mode (`--mode cloud`) uses `wrangler.local.jsonc` rendered from `wrangler.jsonc.template`, pushes `BRIDGE_TOKEN` via `wrangler secret put`, deploys via `wrangler deploy`, and verifies `GET /health`.
3. Never commit `.env`, `wrangler.local.jsonc`, or `CLOUDFLARE_API_TOKEN` to Git.
4. Never mutate DNS/domains automatically or delete remote resources during local `uninstall`.
