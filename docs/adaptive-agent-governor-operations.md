# Adaptive Agent Governor: operations

The Governor is local to the Code Mode gateway. It cannot grant permissions, revoke authorization or disable upstream tools. A `discovery_exclude` is reversible: specifying the server explicitly still allows discovery, subject to existing policy. A `context_exclude` is distinct and does not hide a discovery hit; it is not a host tool-list mutation.

## Run and inspect

```powershell
node bin/mcp-codemode.mjs governor status --project my-project --json
node bin/mcp-codemode.mjs governor accounting --project my-project --json
node bin/mcp-codemode.mjs governor audit --project my-project --json
node bin/mcp-codemode.mjs governor unprune my-server --project my-project --json
```

Modes at gateway start: `CODEMODE_GOVERNOR_MODE=active` (default), `observe_only` (no returned interventions or discovery filtering), `disabled`. `CODEMODE_GOVERNOR=0` or `CODEMODE_DISABLE_GOVERNOR=1` overrides the mode. Per-subsystem opt-outs: `CODEMODE_GOVERNOR_EXPERIENCE`, `CODEMODE_GOVERNOR_OPTIMIZER`, `CODEMODE_GOVERNOR_GUARD`, `CODEMODE_GOVERNOR_CONTEXT`, `CODEMODE_GOVERNOR_ACCOUNTING` set to `0`. The ledger reports estimates where no exact tokenizer is supplied. Inspect the benchmark for the distinction between estimated payload cost, measured bytes and billed model usage. No paid provider is required; the judge runner is not connected to a live provider by default.

## Observation boundaries

- Code Mode observes dispatched atomic calls in single, workflow and Workerd code modes under their actual outer execution ID. A gateway execution is not necessarily a host turn. No turn ID is invented. Cache hits or calls blocked before dispatch are not upstream invocations.
- `governor ingest --host <host> --payload <json> --project <id> --json` accepts explicit events and stores limited observation metadata. Test fixtures cover parsing and deduplication, not live host deployment. The CLI is for operator-controlled data only; do not put credentials or sensitive tool output on the command line.
- Claude Code [`PostToolUse`](https://code.claude.com/docs/en/hooks), Codex [hooks](https://developers.openai.com/codex/hooks), OpenCode [plugin events](https://opencode.ai/docs/plugins/) and Antigravity native hooks differ by host/version. No host configuration was installed or changed. Unforwarded host-native actions remain unseen. External ingest is an audit path; it does not automatically grant trust to external payloads or feed runtime intervention.
- Local runtime verified. Cloud and Hybrid deployments were not exercised.

## Rollback

1. Start the gateway with `CODEMODE_GOVERNOR=0`. Confirm `governor status --json` reports `mode: "disabled"`. Existing SQLite rows are retained; normal policy and dispatch still apply. New CLI ingest is rejected. Explicit operator `prune`/`unprune` can still edit saved restrictions, which are not applied while disabled.
2. Before a binary downgrade, stop the gateway and take a consistent SQLite backup using SQLite backup facilities, or preserve the DB and its WAL together while stopped. Use the pre-upgrade backup if a v1 executable must recover exact v1 behavior: v1 does not understand v2 `kept` tombstones or evidence states.
3. Re-enable by removing the override and restarting, optionally with `CODEMODE_GOVERNOR_MODE=observe_only`. Do not delete the policy/config or database to disable the Governor.
