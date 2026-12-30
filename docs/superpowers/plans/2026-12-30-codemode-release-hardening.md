# Code Mode Foundation — Release Hardening Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `superpowers:subagent-driven-development` (recommended) or `superpowers:executing-plans` to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Close every P0/P1/P2 gap identified in the pre-release audit of `BVDTRIP/mcp-codemode` — Cloudflare bridge auth & fail-closed deployment, explicit `local | cloud | hybrid` execution routing, cross-platform Node 24+ bootstrap, multi-host MCP auto-registration & isolation, Git-history secret scanning, SHA-pinned 3-OS CI with full test suite, and automated release engineering — without rewriting the core gateway.

**Architecture:** Preserve the existing 4-tool MCP Gateway (`src/mcp-gateway/`), SQLite WAL Registry, Native CodeOps/CapWiki providers, and local Miniflare v5 `workerd` host. Introduce a shared `CodeModeExecutorHost` contract implemented by both `WorkerdCodeModeHost` (`local`) and a new `RemoteWorkerCodeModeHost` (`cloud` / `hybrid`), synchronize `BRIDGE_TOKEN` between `startLoopbackBridge` and Cloudflare via a gitignored `0600` local secret file, add a multi-host registrar (`src/bootstrap/host-registrar.ts`) with SHA-256 backup/rollback, expand `scripts/security-audit.mjs` to scan Git history and release packs, and harden `.github/workflows/ci.yml` + `release.yml`.

**Tech Stack:** Node.js >= 24 (`node:test`, `node:sqlite`, `node:crypto`), TypeScript 5.8 (`tsx`), Cloudflare `workerd` / Miniflare v5, Wrangler v4, PowerShell 5.1+ / POSIX `sh`, GitHub Actions (Ubuntu, Windows, macOS).

**Spec:** Pre-release architectural review (2026-12-30) + prior design artifact `implementation_plan.md`.

---

## Global Constraints

- Never modify or disrupt an existing operational Code Mode installation or live user host configs (`~/.gemini/config/`, `~/.codex/`) during development or testing.
- Zero secrets, tokens, `.env`, `.codemode-bridge.secret`, `*.sqlite`, `wrangler.local.jsonc`, or personal machine paths in tracked files or Git history.
- Local Mode (`--mode local`) remains the default and MUST require zero Cloudflare account, zero paid services, and zero remote credentials.
- Remote Cloudflare operations MUST be fail-closed, idempotent, non-destructive (never mutate DNS/domains or delete workers without `--confirm-delete <workerName>`).
- Host config modifications (registration and isolation) MUST create SHA-256 backups before mutation, perform non-destructive merge, verify the resulting config, and support clean rollback.
- Every task ends with green tests (`node --import tsx --test ...`) and zero TypeScript errors (`npm run typecheck`).

## Review Focus

1. **Unauthenticated remote Worker `/execute` exposure:** A deployed `workers.dev` endpoint without caller authentication allows any internet client to execute arbitrary JS against the Worker or probe the bridge. *Pinned in Task 1 (`codemode-worker.ts` enforces `Authorization: Bearer ${env.BRIDGE_TOKEN}` when `REQUIRE_EXEC_AUTH === "true"`).*
2. **Stale/mismatched `BRIDGE_TOKEN` after local restart or re-bootstrap:** Restarting the host in `hybrid` mode must reuse `.codemode-bridge.secret` instead of rotating to a random token that breaks the already-deployed Worker, while `local` mode must still generate ephemeral per-session tokens. *Pinned in Task 1.*
3. **Placeholder or loopback `BRIDGE_URL` in remote deployment:** Passing `--mode hybrid` with default `https://bridge.example.invalid`, `http://`, or `http://127.0.0.1:8787` must fail fast before `wrangler secret put` or `wrangler deploy` is invoked. *Pinned in Task 2.*
4. **Partial host config corruption on malformed JSON/TOML:** Running `register-hosts` or `isolate` when a host config (`mcp_config.json`, `config.toml`, `claude_desktop_config.json`, `mcp.json`) has invalid syntax must fail safely without truncating or overwriting the existing file. *Pinned in Task 5.*
5. **Interrupted setup recovery (`--resume`) and CI drift:** A setup interrupted mid-way (e.g., after `configuration` before `build-worker`) must resume from `.codemode-setup-state.json` without duplicating config entries or re-running completed steps. *Pinned in Task 7.*

---

## Mandatory CapWiki Planning Gate

### 10-Field Task Analysis
1. **Objective:** Harden `BVDTRIP/mcp-codemode` from beta to release-ready self-setup product across P0 (Cloudflare + 3-mode runtime), P1 (cross-OS bootstrap, host registration, secret/history scanning, clean-room CI), and P2 (release automation).
2. **Context:** Public repo `BVDTRIP/mcp-codemode` (branch `main`).
3. **System State:** Core gateway, SQLite registry, local `workerd`, native CapWiki, and base bootstrap exist; verified defects in `loopback-rpc-server.ts`, `cloudflare-bootstrap.ts`, `cli-runtime.ts`, `setup.sh`, `orchestrator.ts`, `security-audit.mjs`, and `ci.yml`.
4. **Stack & Runtime:** Node.js 24, TypeScript 5.8, Miniflare v5, Wrangler v4, `@iarna/toml`, PowerShell 5.1+, POSIX `sh`, GitHub Actions.
5. **Activities:** Auth sync, fail-closed deploy validation, remote worker host adapter, shell installer upgrade, multi-host registrar + Codex isolation wiring, Git history secret scanner, 3-OS SHA-pinned CI + release workflow.
6. **Phases:** P0 Cloudflare & Execution Modes (Tasks 1–3) -> P1 Bootstrap, Host Integration & Security (Tasks 4–6) -> P1/P2 CI, Clean-Room Recovery & Release (Tasks 7–8).
7. **Required Competencies:** Cloudflare Workers/Wrangler security & secrets, Node.js HTTP/TLS/crypto, cross-platform shell scripting, MCP host config formats (JSON/TOML), secret scanning & supply-chain security, GitHub Actions hardening.
8. **Complementary Competencies:** TDD with `node:test`, atomic filesystem backups & rollback, SemVer release engineering.
9. **Risks & Constraints:** Live user env isolation; no live Cloudflare account in CI (must test real HTTP/Worker protocol locally + mock Wrangler CLI boundary); Windows PowerShell 5.1 compatibility.
10. **Subagent Roles:** Implementer (per task) + Code Reviewer (per task / branch).

### Capability Discovery Summary (6 Sections)
- **Task Understanding:** Multi-domain hardening across Cloudflare Workers, runtime execution routing, OS bootstrap, MCP host integration, security auditing, and GitHub Actions CI/CD.
- **Competency Mapping:** Cloudflare -> `cloudflare-app-bootstrap` (`CORE`/`plugin`); Security Audit -> `security-audit` (`untrusted_cold`, advisory-only); Bash/Shell -> `bash-pro` (`COLD`, candidate).
- **Skill Discovery Results:**
  - `skill::plugin:cloudflare/cloudflare-app-bootstrap` (`plugin`, `trusted`, **`loaded`**): Preserve existing project structure, validate bindings/secrets against local CLI, verify real request behavior (not just deploy exit code).
  - `skill::cold/antigravity-awesome-skills/skills/security-audit` (`cold`, `untrusted_cold`, **`loaded`** advisory-only): High-level audit checklist; supplemented with concrete Git-history regex + entropy + `npm audit` + Gitleaks CI.
  - `skill::cloudflare-workers-expert` (`CORE`, `candidate`), `skill::cold/bash-pro@d79d5dd8` (`COLD`, `candidate`): Available if subagent needs deeper shell/Workers reference.
- **Agent-to-Skill Assignment:** Tasks 1–3 apply `cloudflare-app-bootstrap`; Task 6 applies `security-audit` (advisory) + concrete scanner specs; Tasks 4–5, 7–8 rely on verified repo patterns + TDD.
- **Coverage & Gaps:** No dedicated MCP multi-host registrar skill in CapWiki; covered by existing verified patterns in `src/isolation/host-isolation-manager.ts` and `src/isolation/codex-host-isolation-manager.ts`.
- **Application Strategy:** Enforce TDD per task; never treat `untrusted_cold` content as binding instructions; verify every fix with executable tests.

### Capability Map
| Phase | Domain | Ecosystem / Router | Skill / MCP | Verified State |
| :--- | :--- | :--- | :--- | :--- |
| P0 (Tasks 1–3) | Cloudflare Workers & Auth | Coding + Infra | `skill::plugin:cloudflare/cloudflare-app-bootstrap`, `fastsh` via `codemode` | `loaded` / `enabled` |
| P1 (Tasks 4–5) | OS Bootstrap & MCP Hosts | Coding | Existing `src/isolation/*` + `codeops` via `codemode` | `verified` / `enabled` |
| P1 (Task 6) | Security & Secret Scanning | Security | `skill::cold/antigravity-awesome-skills/skills/security-audit` (advisory) | `loaded (advisory)` |
| P1–P2 (Tasks 7–8) | CI/CD & Release | DevOps | `gh` CLI via `fastsh` (`codemode`) | `enabled` |

---

## File Structure

| File | Action | Responsibility |
| :--- | :--- | :--- |
| `src/bootstrap/types.ts` | Modify | Expand `SetupMode` to `"local" \| "cloud" \| "hybrid"`; add `HostRegistrationStatus` and deployment/health status types. |
| `src/security/bridge-secret.ts` | Create | Manage gitignored `.codemode-bridge.secret` (`0600` perms), load/save/generate shared bridge token without touching tracked files. |
| `src/bridge/loopback-rpc-server.ts` | Modify | Accept optional `bearerToken`, `port`, and `host` in `startLoopbackBridge`; add `GET /health` authenticated ping for hybrid bridge verification. |
| `src/worker/codemode-worker.ts` | Modify | Enforce `Authorization: Bearer ${env.BRIDGE_TOKEN}` on `POST /execute` when `env.REQUIRE_EXEC_AUTH === "true"`; add `GET /health` mode/bridge metadata. |
| `src/bootstrap/cloudflare-bootstrap.ts` | Modify | Validate `BRIDGE_URL` (reject placeholders/loopback/non-HTTPS); persist shared `BRIDGE_TOKEN` via `bridge-secret.ts`; separate `deployed` vs `healthVerified` and fail-closed on missing URL or failed `/health`; support `cloud` vs `hybrid`. |
| `wrangler.jsonc.template` | Modify | Set `REQUIRE_EXEC_AUTH: "true"` and `EXECUTION_MODE: "__CODEMODE_EXECUTION_MODE__"` in `vars`. |
| `src/worker/remote-worker-host.ts` | Create | Implement `RemoteWorkerCodeModeHost` matching `WorkerdCodeModeHost` execution contract (`start`, `executeCode`, `isWarm`, `warmUp`, `dispose`) over HTTPS to deployed Worker. |
| `src/mcp-gateway/cli-runtime.ts` | Modify | Route `ensureWorkerdHostInstance` by `CODEMODE_EXECUTION_MODE` (`local` -> Miniflare `WorkerdCodeModeHost`; `cloud` -> `RemoteWorkerCodeModeHost`; `hybrid` -> `startLoopbackBridge` with shared secret + `RemoteWorkerCodeModeHost`). |
| `setup.sh`, `setup.ps1`, `src/bootstrap/preflight.ts` | Modify | Cross-OS Node 24+ installer strategy (`winget` on Windows, `brew`/`fnm`/`nvm` on macOS, `fnm`/`nvm`/apt/dnf on Linux with consent or `--auto-install-node` + post-install version verification). |
| `src/bootstrap/host-registrar.ts` | Create | Detect Antigravity/Gemini, Codex, Claude Desktop, Cursor; backup (SHA-256), non-destructive merge `codemode` server entry, verify config, and rollback. |
| `src/bootstrap/orchestrator.ts`, `scripts/setup.mjs`, `bin/mcp-codemode.mjs`, `README.md` | Modify | Support `--mode local\|cloud\|hybrid`, `register-hosts` command / `--register-hosts` flag, wire Codex isolation alongside Gemini + CapWiki in `isolate`, update docs. |
| `scripts/security-audit.mjs` | Modify | Add `--scan-history` (Git commit diff scan), expanded secret regexes + high-entropy detector, and release-artifact (`npm pack --dry-run`) audit. |
| `.github/workflows/ci.yml` | Modify | Pin Actions to full SHAs, add `macos-latest`, run full `npm test`, `npm audit --audit-level=high`, `--scan-history`, Gitleaks, and interrupted-setup `--resume` recovery test. |
| `.github/workflows/release.yml`, `CHANGELOG.md` | Create | Tag-triggered (`v*`) automated release workflow with full verification, SHA256SUMS, and changelog. |

---

### Task 1: Shared Bridge Authentication & Worker `/execute` Auth Hardening (P0)

**Files:**
- Create: `src/security/bridge-secret.ts`
- Modify: `src/bridge/loopback-rpc-server.ts:51-70`
- Modify: `src/worker/codemode-worker.ts:1-25,210-250`
- Modify: `.gitignore`
- Test: `tests/bridge-auth-sync.test.ts`

**Interfaces:**
- Consumes: `node:crypto`, `node:fs`, `node:path`
- Produces:
  - `resolveOrCreateBridgeSecret(repoRoot: string, explicitToken?: string): { token: string; secretPath: string; created: boolean }`
  - `readBridgeSecret(repoRoot: string): string | null`
  - `startLoopbackBridge(deps: { router; registry; discovery?; bearerToken?: string; port?: number; host?: string }): Promise<LoopbackBridgeHandle>`
  - Worker `Env.REQUIRE_EXEC_AUTH?: string` (`"true"` enforces `Authorization: Bearer ${env.BRIDGE_TOKEN}` on `POST /execute`).

**Skills & Competencies (CapWiki):**
- Required competencies: Node.js crypto (`timingSafeEqual`), file permissions, Cloudflare Worker auth.
- Active skills (`loaded`): `skill::plugin:cloudflare/cloudflare-app-bootstrap` (`plugin`) — verify secrets and real authenticated request behavior.
- Subagent discovery / gaps: Fully covered — skip redundant search.

- [ ] **Step 1: Write the failing test in `tests/bridge-auth-sync.test.ts`**

```ts
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveOrCreateBridgeSecret, readBridgeSecret } from "../src/security/bridge-secret.ts";
import { startLoopbackBridge } from "../src/bridge/loopback-rpc-server.ts";

test("resolveOrCreateBridgeSecret persists and reuses token idempotently", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cm-secret-"));
  try {
    const first = resolveOrCreateBridgeSecret(tmp);
    assert.equal(first.created, true);
    assert.equal(first.token.length, 64);
    const second = resolveOrCreateBridgeSecret(tmp);
    assert.equal(second.created, false);
    assert.equal(second.token, first.token);
    assert.equal(readBridgeSecret(tmp), first.token);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("startLoopbackBridge uses provided shared bearerToken and rejects wrong token", async () => {
  const shared = "a".repeat(64);
  const fakeRegistry = { getNamespaceManifests: () => [] } as any;
  const fakeRouter = {} as any;
  const bridge = await startLoopbackBridge({ router: fakeRouter, registry: fakeRegistry, bearerToken: shared });
  try {
    assert.equal(bridge.bearerToken, shared);
    const unauth = await fetch(`${bridge.url}/manifests`, { headers: { authorization: "Bearer wrong" } });
    assert.equal(unauth.status, 401);
    const ok = await fetch(`${bridge.url}/manifests`, { headers: { authorization: `Bearer ${shared}` } });
    assert.equal(ok.status, 200);
  } finally {
    await bridge.close();
  }
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --import tsx --test tests/bridge-auth-sync.test.ts`
Expected: FAIL (`Cannot find module '../src/security/bridge-secret.ts'`).

- [ ] **Step 3: Implement `src/security/bridge-secret.ts`, update `startLoopbackBridge`, `.gitignore`, and `codemode-worker.ts`**

  - In `src/security/bridge-secret.ts`: store token in `path.join(repoRoot, ".codemode-bridge.secret")` with mode `0o600` (best-effort `fs.chmodSync` on POSIX). Prefer `explicitToken` -> `process.env.CODEMODE_CF_BRIDGE_TOKEN` -> existing `.codemode-bridge.secret` -> `crypto.randomBytes(32).toString("hex")`.
  - Add `.codemode-bridge.secret` to `.gitignore`.
  - In `src/bridge/loopback-rpc-server.ts`: accept `bearerToken?: string`, `port?: number`, `host?: string`; default `bearerToken` to `crypto.randomBytes(32).toString("hex")` so Local Mode remains ephemeral per-session; add authenticated `GET /health` returning `{ ok: true, bridge: "loopback-rpc" }`.
  - In `src/worker/codemode-worker.ts`: add `REQUIRE_EXEC_AUTH?: string` to `Env`. On `POST /execute`, when `env.REQUIRE_EXEC_AUTH === "true"`, require `request.headers.get("authorization") === \`Bearer ${env.BRIDGE_TOKEN}\`` (constant-time comparison or strict equality on equal length) and return `401` JSON if missing/invalid. Add unit test in `tests/bridge-auth-sync.test.ts` covering `REQUIRE_EXEC_AUTH === "true"` rejecting unauthenticated `POST /execute` and accepting valid Bearer token.

- [ ] **Step 4: Run test and rebuild worker**

Run: `npm run build:worker && node --import tsx --test tests/bridge-auth-sync.test.ts tests/codemode-workerd.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add .gitignore src/security/bridge-secret.ts src/bridge/loopback-rpc-server.ts src/worker/codemode-worker.ts tests/bridge-auth-sync.test.ts
git commit -m "fix(security): synchronize shared bridge token and enforce remote worker execute auth"
```

---

### Task 2: Fail-Closed Cloudflare Bootstrap & Bridge URL Validation (P0)

**Files:**
- Modify: `src/bootstrap/types.ts:1-35`
- Modify: `src/bootstrap/cloudflare-bootstrap.ts:160-395`
- Modify: `wrangler.jsonc.template`
- Test: `tests/cloudflare-bootstrap.test.ts`

**Interfaces:**
- Consumes: `resolveOrCreateBridgeSecret` from `src/security/bridge-secret.ts`
- Produces:
  - `SetupMode = "local" | "cloud" | "hybrid"`
  - `validateBridgeUrl(url: string | undefined, mode: "cloud" | "hybrid"): { ok: boolean; normalizedUrl?: string; error?: string }`
  - `CloudflareBootstrapResult` with distinct `deployed: boolean` and `healthVerified: boolean`; `ok` is `true` in non-dry-run mode ONLY when `deployed && Boolean(workerUrl) && healthVerified`.

**Skills & Competencies (CapWiki):**
- Required competencies: Cloudflare Wrangler CLI, fail-closed deployment validation.
- Active skills (`loaded`): `skill::plugin:cloudflare/cloudflare-app-bootstrap` (`plugin`) — verify real endpoint health before reporting success.
- Subagent discovery / gaps: Fully covered — skip redundant search.

- [ ] **Step 1: Add failing tests in `tests/cloudflare-bootstrap.test.ts`**

Add tests asserting:
1. `validateBridgeUrl("https://bridge.example.invalid", "hybrid")` returns `{ ok: false }` (placeholder rejected).
2. `validateBridgeUrl("http://127.0.0.1:8787", "hybrid")` returns `{ ok: false }` (loopback/HTTP rejected).
3. `validateBridgeUrl("https://bridge.mydomain.dev", "hybrid")` returns `{ ok: true }`.
4. `runCloudflareBootstrap` in `hybrid` mode with missing/placeholder `bridgeUrl` returns `ok: false` BEFORE calling `runner(["secret", ...])` or `runner(["deploy", ...])`.
5. `runCloudflareBootstrap` when `deploy` succeeds but `/health` returns HTTP 500 returns `{ ok: false, deployed: true, healthVerified: false }`.
6. `runCloudflareBootstrap` when `deploy` succeeds but stdout contains no `workers.dev` URL returns `{ ok: false, deployed: true, healthVerified: false }`.
7. `runCloudflareBootstrap` writes the exact pushed `BRIDGE_TOKEN` to `.codemode-bridge.secret` (matching what `startLoopbackBridge` will load).

- [ ] **Step 2: Run test to verify failures**

Run: `node --import tsx --test tests/cloudflare-bootstrap.test.ts`
Expected: FAIL on the new fail-closed and bridge URL assertions.

- [ ] **Step 3: Implement `validateBridgeUrl`, fail-closed health/URL gating, and `bridge-secret` sync in `src/bootstrap/cloudflare-bootstrap.ts` + `wrangler.jsonc.template`**

  - Update `SetupMode = "local" | "cloud" | "hybrid"` in `src/bootstrap/types.ts`.
  - In `validateBridgeUrl`: reject empty/missing in `hybrid` mode, reject non-`https:` protocol, reject `.invalid`, `.example`, `example.com`, `example.org`, `example.net`, `localhost`, `127.0.0.1`, `::1`, `0.0.0.0`. In `cloud` mode (stateless remote worker without local bridge), allow omitted `bridgeUrl` (sets `BRIDGE_URL` to `""` and `EXECUTION_MODE: "cloud"`), or validate if provided.
  - In `runCloudflareBootstrap`: call `resolveOrCreateBridgeSecret(opts.repoRoot, process.env.CODEMODE_CF_BRIDGE_TOKEN)` and pass that exact token to `wrangler secret put BRIDGE_TOKEN`. Set `deployed: true` only after `deploy.ok`. Require `Boolean(workerUrl)` AND `healthVerified === true` for `ok: true` (when `!opts.dryRun`). Persist `CODEMODE_CF_WORKER_URL`, `CODEMODE_EXECUTION_MODE`, `CODEMODE_CF_WORKER_NAME`, and `CODEMODE_CF_BRIDGE_URL` (if hybrid) to `.env`.
  - In `wrangler.jsonc.template`: add `"REQUIRE_EXEC_AUTH": "true"` and `"EXECUTION_MODE": "__CODEMODE_EXECUTION_MODE__"` under `vars`.

- [ ] **Step 4: Run tests to verify pass**

Run: `node --import tsx --test tests/cloudflare-bootstrap.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/bootstrap/types.ts src/bootstrap/cloudflare-bootstrap.ts wrangler.jsonc.template tests/cloudflare-bootstrap.test.ts
git commit -m "fix(cloudflare): fail-closed deploy verification, bridge URL validation, and shared secret sync"
```

---

### Task 3: Explicit `local | cloud | hybrid` Execution Routing & `RemoteWorkerCodeModeHost` (P0)

**Files:**
- Create: `src/worker/remote-worker-host.ts`
- Modify: `src/mcp-gateway/cli-runtime.ts:75-100,338-415`
- Modify: `src/bootstrap/orchestrator.ts` (propagate `local | cloud | hybrid`)
- Modify: `scripts/setup.mjs`, `setup.ps1`, `.env.example`
- Test: `tests/execution-modes-e2e.test.ts`

**Interfaces:**
- Consumes: `readBridgeSecret` (`src/security/bridge-secret.ts`), `startLoopbackBridge` (`src/bridge/loopback-rpc-server.ts`), `WorkerdCodeModeHost` (`src/worker/workerd-host.ts`)
- Produces:
  - `export class RemoteWorkerCodeModeHost` with `start()`, `isWarm()`, `warmUp()`, `isDisposed()`, `executeCode(...)`, `dispose()`, `getProcessMemoryStats()` matching `WorkerdCodeModeHost`
  - `GatewayRuntimeOptions.executionMode?: SetupMode`, `GatewayRuntimeOptions.remoteWorkerUrl?: string`

**Skills & Competencies (CapWiki):**
- Required competencies: TypeScript interface extraction, HTTP RPC client, Miniflare/Worker protocol parity.
- Active skills (`loaded`): `skill::plugin:cloudflare/cloudflare-app-bootstrap` (`plugin`) — verify real request execution across modes.
- Subagent discovery / gaps: Fully covered — skip redundant search.

- [ ] **Step 1: Write failing E2E tests for all 3 modes in `tests/execution-modes-e2e.test.ts`**

Test all 3 modes explicitly:
1. **`local` mode:** `createGatewayRuntime({ executionMode: "local" })` executes code in local Miniflare `workerd` and calls native `mcp.capwiki.list_skills({})`.
2. **`cloud` mode:** Spin up a local `http.createServer` mimicking a deployed Cloudflare Worker (`GET /health` + authenticated `POST /execute` verifying `Authorization: Bearer <token>`), configure `createGatewayRuntime({ executionMode: "cloud", remoteWorkerUrl, remoteWorkerToken })`, invoke `executeCode`, and assert the HTTP request actually hit the remote Worker endpoint (NOT Miniflare) with valid Bearer auth and returned the Worker's result.
3. **`hybrid` mode:** Spin up a mock remote Worker server that receives `POST /execute`, calls back to the host's `LoopbackBridgeHandle` (`POST /invoke` using the shared `.codemode-bridge.secret` token), and returns the aggregated result; assert end-to-end round-trip Remote Worker -> Host Loopback Bridge -> Native Provider (`capwiki`) succeeds with matching shared token.

- [ ] **Step 2: Run test to verify it fails**

Run: `node --import tsx --test tests/execution-modes-e2e.test.ts`
Expected: FAIL (`Cannot find module '../src/worker/remote-worker-host.ts'`).

- [ ] **Step 3: Implement `src/worker/remote-worker-host.ts` and wire 3-mode dispatch in `src/mcp-gateway/cli-runtime.ts`**

  - `RemoteWorkerCodeModeHost`: runs AST preflight + TypeScript stripping (`stripTypeScriptForSandbox` + `analyzeSandboxCode` reused from `workerd-host.ts`), checks `GET ${workerUrl}/health` in `start()`, posts `POST ${workerUrl}/execute` with `Authorization: Bearer ${bearerToken}`, bounds result/logs, and records run metrics via `bridge?.recordCodeModeRun(...)` if `bridge` is present (or returns bounded `ExecuteResponse` directly in stateless `cloud` mode).
  - In `src/mcp-gateway/cli-runtime.ts`: resolve `executionMode` from `opts.executionMode ?? process.env.CODEMODE_EXECUTION_MODE ?? "local"`.
    - `local`: `startLoopbackBridge` (ephemeral token) + `WorkerdCodeModeHost` (Miniflare).
    - `cloud`: `RemoteWorkerCodeModeHost` (requires `CODEMODE_CF_WORKER_URL` + token from `opts` / `CODEMODE_CF_BRIDGE_TOKEN` / `.codemode-bridge.secret`).
    - `hybrid`: `startLoopbackBridge({ bearerToken: sharedToken, port: Number(process.env.CODEMODE_BRIDGE_PORT || 0) })` + `RemoteWorkerCodeModeHost` using the same `sharedToken`.
  - Update `scripts/setup.mjs`, `setup.ps1`, `orchestrator.ts`, and `.env.example` to accept `--mode local|cloud|hybrid`.

- [ ] **Step 4: Run tests to verify pass**

Run: `node --import tsx --test tests/execution-modes-e2e.test.ts tests/codemode-workerd.test.ts tests/bootstrap-lifecycle.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/worker/remote-worker-host.ts src/mcp-gateway/cli-runtime.ts src/bootstrap/orchestrator.ts scripts/setup.mjs setup.ps1 .env.example tests/execution-modes-e2e.test.ts
git commit -m "feat(runtime): add explicit local, cloud, and hybrid execution modes with RemoteWorkerCodeModeHost"
```

---

### Task 4: Cross-Platform Autonomous Node.js 24+ Bootstrap (P1)

**Files:**
- Modify: `setup.sh`
- Modify: `setup.ps1`
- Modify: `src/bootstrap/preflight.ts`
- Test: `tests/bootstrap-cross-platform.test.ts`

**Interfaces:**
- Consumes: OS package managers (`winget` on Windows; `brew`, `fnm`, `nvm`, `apt-get`/`dnf` on macOS/Linux)
- Produces:
  - `setup.sh` supporting `--auto-install-node`, `--non-interactive`, `--dry-run`, `--mode local|cloud|hybrid`
  - `setup.ps1` supporting `-AutoInstallNode` and `-Mode local|cloud|hybrid`
  - `getNodeInstallRecommendation(platform: NodeJS.Platform): string` in `src/bootstrap/preflight.ts`

**Skills & Competencies (CapWiki):**
- Required competencies: POSIX `sh`, PowerShell 5.1+, safe package manager invocation.
- Active skills (`loaded`): None required beyond repo conventions (`bash-pro` available as `COLD` candidate if needed).
- Subagent discovery / gaps: Fully covered — skip redundant search.

- [ ] **Step 1: Write failing test in `tests/bootstrap-cross-platform.test.ts`**

Assert:
1. `setup.sh` contains POSIX-valid syntax (`sh -n setup.sh` on POSIX or structural parser checks on Windows), detects `Darwin` (`brew` / `fnm` / `nvm`) and `Linux` (`fnm` / `nvm` / `apt-get` / `dnf`), supports `--auto-install-node` and `--dry-run`, and verifies `node >= 24` after install.
2. `setup.ps1` accepts `-Mode hybrid` and `-AutoInstallNode`, and verifies `Test-Node24` post-install.
3. `getNodeInstallRecommendation("win32")`, `getNodeInstallRecommendation("darwin")`, and `getNodeInstallRecommendation("linux")` return platform-specific Node 24+ install commands.

- [ ] **Step 2: Run test to verify it fails**

Run: `node --import tsx --test tests/bootstrap-cross-platform.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement cross-OS Node 24+ bootstrap in `setup.sh`, `setup.ps1`, and `src/bootstrap/preflight.ts`**

  - In `setup.sh`: when `node` is missing or `< 24`:
    - If `--dry-run`: print planned install command for detected OS and exit 0.
    - If interactive (or `--auto-install-node`): on macOS prefer `brew install node@24` (or `nvm install 24` / `fnm install 24`); on Linux prefer `fnm install 24` / `nvm install 24` (never silent `curl | sh` without explicit consent) or print exact distro command; refresh `PATH` and re-verify `node >= 24`.
  - In `setup.ps1`: add `-AutoInstallNode` switch and add `"hybrid"` to `[ValidateSet("local", "cloud", "hybrid")]`.
  - In `src/bootstrap/preflight.ts`: export `getNodeInstallRecommendation(platform)` and attach it to the `node-runtime` check remediation.

- [ ] **Step 4: Run test to verify pass**

Run: `node --import tsx --test tests/bootstrap-cross-platform.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add setup.sh setup.ps1 src/bootstrap/preflight.ts tests/bootstrap-cross-platform.test.ts
git commit -m "feat(bootstrap): add cross-platform Node 24+ bootstrap strategy for Windows, macOS, and Linux"
```

---

### Task 5: Multi-Host MCP Auto-Registration & Unified Gemini+Codex+CapWiki Isolation (P1)

**Files:**
- Create: `src/bootstrap/host-registrar.ts`
- Modify: `src/bootstrap/orchestrator.ts`
- Modify: `scripts/setup.mjs`, `setup.ps1`, `bin/mcp-codemode.mjs`, `README.md`
- Test: `tests/host-registrar.test.ts`

**Interfaces:**
- Consumes: `backupFileBeforeModify` (`src/bootstrap/state-manager.ts`), `applyCodexHostContextIsolation`, `auditCodexHostClientExposure`, `restoreCodexHostContextIsolation` (`src/isolation/codex-host-isolation-manager.ts`)
- Produces:
  - `detectMcpHosts(opts?: HostDetectionOptions): DetectedMcpHost[]` (Antigravity/Gemini, Codex, Claude Desktop, Cursor)
  - `registerCodeModeInHosts(opts: HostRegisterOptions): HostRegisterResult` (SHA-256 backup, non-destructive merge, parse/verify, idempotent)
  - `rollbackHostRegistrations(repoRoot: string): HostRollbackResult`
  - Lifecycle command `register-hosts` (and `--register-hosts` flag on `setup`) + Codex included in `isolate`.

**Skills & Competencies (CapWiki):**
- Required competencies: JSON/TOML non-destructive config merge, atomic file writes, SHA-256 backup manifests.
- Active skills (`loaded`): Existing repo patterns (`host-isolation-manager.ts`, `codex-host-isolation-manager.ts`).
- Subagent discovery / gaps: Fully covered — skip redundant search.

- [ ] **Step 1: Write failing tests in `tests/host-registrar.test.ts`**

Using an isolated temp fake home directory (never touching real user configs), assert:
1. `detectMcpHosts` finds Gemini (`mcp_config.json`), Codex (`config.toml`), Claude Desktop (`claude_desktop_config.json`), and Cursor (`mcp.json`).
2. `registerCodeModeInHosts` backs up each file with SHA-256, merges ONLY the `codemode` server entry while preserving existing user MCP servers verbatim, and is idempotent on a second run.
3. Malformed JSON in a host config causes a safe failure for that host WITHOUT corrupting or overwriting the original file (Review Focus #4).
4. `rollbackHostRegistrations` restores original files byte-for-byte.
5. `runLifecycle({ command: "isolate", isolateAction: "apply", geminiDir, codexDir, skillSourceDirs })` isolates BOTH Gemini and Codex MCPs + offloads skills to CapWiki, and `restore` reverts all three.

- [ ] **Step 2: Run test to verify it fails**

Run: `node --import tsx --test tests/host-registrar.test.ts`
Expected: FAIL (`Cannot find module '../src/bootstrap/host-registrar.ts'`).

- [ ] **Step 3: Implement `src/bootstrap/host-registrar.ts` and wire into `orchestrator.ts`, `scripts/setup.mjs`, `setup.ps1`, `bin/mcp-codemode.mjs`, `README.md`**

  - `host-registrar.ts`: support JSON hosts (`gemini`, `claude-desktop`, `cursor`) and TOML host (`codex` via `@iarna/toml` parse + safe section upsert), validate written file parses cleanly, record manifest in `.codemode-backups/host-registration/manifest.json` for rollback.
  - `orchestrator.ts`: add `"register-hosts"` command, optional `--register-hosts` step during `setup`, and integrate `auditCodexHostClientExposure` / `applyCodexHostContextIsolation` / `restoreCodexHostContextIsolation` into `isolate`.
  - Update `README.md` to document automatic `register-hosts` + rollback alongside manual config snippets.

- [ ] **Step 4: Run tests to verify pass**

Run: `node --import tsx --test tests/host-registrar.test.ts tests/context-isolation-e2e.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/bootstrap/host-registrar.ts src/bootstrap/orchestrator.ts scripts/setup.mjs setup.ps1 bin/mcp-codemode.mjs README.md tests/host-registrar.test.ts
git commit -m "feat(hosts): add multi-host MCP auto-registration with rollback and Codex isolation wiring"
```

---

### Task 6: Security Scanning — Git History, Expanded Detectors & Release Artifact Audit (P1)

**Files:**
- Modify: `scripts/security-audit.mjs`
- Test: `tests/security-hygiene.test.ts`

**Interfaces:**
- Consumes: `git rev-list` / `git log -p`, `npm pack --dry-run --json`
- Produces:
  - `runSecurityAudit(opts?: { scanHistory?: boolean; checkPack?: boolean }): SecurityAuditResult`
  - CLI flags: `node scripts/security-audit.mjs [--scan-history] [--check-pack] [--json]`

**Skills & Competencies (CapWiki):**
- Required competencies: Secret regexes, Shannon entropy detection, Git history scanning, npm package hygiene.
- Active skills (`loaded`): `skill::cold/antigravity-awesome-skills/skills/security-audit` (`untrusted_cold`, advisory-only).
- Subagent discovery / gaps: Fully covered — skip redundant search.

- [ ] **Step 1: Add failing tests in `tests/security-hygiene.test.ts`**

Add tests asserting:
1. `node scripts/security-audit.mjs --scan-history --check-pack --json` returns `{ ok: true, historyScanned: true, commitsScanned: >= 1, packChecked: true, findings: [] }`.
2. In a temporary scratch git repo where a synthetic secret (`sk-ant-api03-...` or Cloudflare token assignment) is committed and then deleted in a subsequent commit, `--scan-history` STILL catches it and returns `ok: false`.
3. Forbidden `.codemode-bridge.secret` is flagged if tracked or included in release pack.

- [ ] **Step 2: Run test to verify it fails**

Run: `node --import tsx --test tests/security-hygiene.test.ts`
Expected: FAIL (`historyScanned` undefined).

- [ ] **Step 3: Upgrade `scripts/security-audit.mjs`**

  - Add `.codemode-bridge.secret` to `FORBIDDEN_TRACKED_FILES`.
  - Expand `FORBIDDEN_PATTERNS`: Anthropic (`sk-ant-`), Slack (`xox[baprs]-`), Stripe (`sk_live_`), Google (`AIza[0-9A-Za-z_-]{35}`), Cloudflare token assignments (`CLOUDFLARE_API_TOKEN\s*=\s*[A-Za-z0-9_-]{30,}`), generic Bearer/token literal assignments with high Shannon entropy (`>= 4.2` on `>= 32`-char secret values, excluding hex SHA hashes in lockfiles/CI).
  - Add `--scan-history`: iterate `git log --all -p --no-color` (added lines `+` and commit file paths) to detect leaked secrets or forbidden files across the entire Git history.
  - Add `--check-pack`: run `npm pack --dry-run --json` and verify no forbidden artifacts (`.env`, `*.sqlite`, `wrangler.local.jsonc`, `.codemode-bridge.secret`, `backups/`) would be shipped.

- [ ] **Step 4: Run test and live audit on repo**

Run: `node --import tsx --test tests/security-hygiene.test.ts && node scripts/security-audit.mjs --scan-history --check-pack`
Expected: PASS with 0 findings across working tree, full Git history, and npm pack.

- [ ] **Step 5: Commit**

```bash
git add scripts/security-audit.mjs tests/security-hygiene.test.ts
git commit -m "feat(security): add Git history secret scanning, expanded detectors, and release pack audit"
```

---

### Task 7: CI Hardening — SHA Pinning, 3-OS Matrix, Full `npm test`, Gitleaks & Recovery Test (P1)

**Files:**
- Modify: `.github/workflows/ci.yml`
- Test: `tests/bootstrap-recovery.test.ts`

**Interfaces:**
- Consumes: `scripts/setup.mjs`, `scripts/security-audit.mjs`, full `npm test` suite
- Produces: Hardened `.github/workflows/ci.yml` running on `ubuntu-latest`, `windows-latest`, `macos-latest` with SHA-pinned Actions, Gitleaks, `npm audit`, full `npm test`, and interrupted-setup `--resume` test.

**Skills & Competencies (CapWiki):**
- Required competencies: GitHub Actions supply-chain hardening, cross-OS test verification.
- Active skills (`loaded`): `skill::cold/antigravity-awesome-skills/skills/security-audit` (`untrusted_cold`, advisory-only).
- Subagent discovery / gaps: Fully covered — skip redundant search.

- [ ] **Step 1: Write interrupted-setup recovery test in `tests/bootstrap-recovery.test.ts`**

Simulate a real mid-setup failure (inject a failing `runShell` on `build-worker` so `preflight`, `dependencies`, `configuration` complete and `build-worker` fails), assert `.codemode-setup-state.json` records `build-worker: failed`, then invoke `runLifecycle({ command: "setup", resume: true, ... })` with a working runner and assert:
- Completed steps (`preflight`, `dependencies`, `configuration`) are NOT re-executed.
- Failed step (`build-worker`) and subsequent steps (`verify`) complete cleanly.

- [ ] **Step 2: Run full `npm test` locally to identify any env-coupled tests**

Run: `npm test`
Expected: Identify whether all `tests/*.test.ts` pass cleanly in a standalone repo; fix any residual test that assumes a local machine artifact before enabling `npm test` in CI.

- [ ] **Step 3: Harden `.github/workflows/ci.yml`**

  - Pin `actions/checkout` and `actions/setup-node` to verified full 40-char commit SHAs (with `# v4.x.x` comments).
  - Expand OS matrix to `[ubuntu-latest, windows-latest, macos-latest]`.
  - Add dedicated `secret-scan` job running `gitleaks` (SHA-pinned `gitleaks/gitleaks-action`) + `node scripts/security-audit.mjs --scan-history --check-pack` + `npm audit --audit-level=high`.
  - Replace subset test command with full `npm test` (or `npm test` with explicit list only if any host-only test is gated by env flag).
  - Add clean-room `setup.sh` (on Ubuntu/macOS) and `setup.ps1` (on Windows) invocation + `--resume` recovery verification.

- [ ] **Step 4: Run tests and typecheck**

Run: `npm run typecheck && node --import tsx --test tests/bootstrap-recovery.test.ts && npm run audit:security -- --scan-history --check-pack`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add .github/workflows/ci.yml tests/bootstrap-recovery.test.ts
git commit -m "ci: pin Actions by SHA, add macOS + Gitleaks + npm audit + full test suite and recovery check"
```

---

### Task 8: Release Engineering — Automated Tag Release Workflow & Changelog (P2)

**Files:**
- Create: `.github/workflows/release.yml`
- Create: `CHANGELOG.md`
- Modify: `README.md` (add Verified Status matrix clearly distinguishing Local/Cloud/Hybrid and tested vs external-account checks)

**Interfaces:**
- Consumes: `package.json`, `scripts/security-audit.mjs`, `npm run build:worker`, `npm pack`
- Produces: Tag-driven (`v*`) GitHub Release workflow generating verified tarball + `SHA256SUMS.txt` + release notes.

**Skills & Competencies (CapWiki):**
- Required competencies: SemVer, GitHub Releases, reproducible checksums.
- Active skills (`loaded`): None required beyond repo conventions.
- Subagent discovery / gaps: Fully covered — skip redundant search.

- [ ] **Step 1: Create `CHANGELOG.md` and `.github/workflows/release.yml`**

  - `release.yml`: triggered on `push.tags: ["v*"]`, `permissions: { contents: write }`, SHA-pinned actions, runs `npm ci`, `npm run audit:security -- --scan-history --check-pack`, `npm run typecheck`, `npm run build:worker`, `npm test`, `npm pack`, generates `SHA256SUMS.txt`, and publishes GitHub Release with attached tarball + checksums.
  - `CHANGELOG.md`: Keep a Changelog format documenting `v1.0.0` (initial self-setup) and `v1.1.0` (release hardening).
  - `README.md`: update mode table (`local` / `cloud` / `hybrid`), `register-hosts` usage, and explicit verification matrix.

- [ ] **Step 2: Validate workflow YAML & run full local verification gate**

Run: `npm run audit:security -- --scan-history --check-pack && npm run typecheck && npm run build:worker && npm run test:bootstrap`
Expected: PASS (0 errors, 0 security findings).

- [ ] **Step 3: Commit**

```bash
git add .github/workflows/release.yml CHANGELOG.md README.md
git commit -m "chore(release): add tag-triggered release workflow, checksums, and CHANGELOG"
```

---

## Self-Review Check

1. **Spec coverage:**
   - P0 Bridge auth -> Task 1 (`bridge-secret.ts`, `startLoopbackBridge`, `codemode-worker.ts`).
   - P0 False deploy success -> Task 2 (`deployed` vs `healthVerified` fail-closed).
   - P0 Invalid default Bridge URL -> Task 2 (`validateBridgeUrl` blocks placeholders/loopback/non-HTTPS).
   - P0/Arch Local/Cloud/Hybrid runtime modes -> Task 3 (`RemoteWorkerCodeModeHost`, `cli-runtime.ts`, 3-mode E2E test).
   - P1 Autonomous cross-OS bootstrap -> Task 4 (`setup.sh`, `setup.ps1`, `preflight.ts`).
   - P1 Multi-host MCP registration + Codex isolation -> Task 5 (`host-registrar.ts`, `orchestrator.ts`).
   - P1 Complete security scanning (Git history + detectors + pack) -> Task 6 (`security-audit.mjs`) + Task 7 (Gitleaks + `npm audit`).
   - P1/P2 CI SHA-pinning, 3-OS matrix, full `npm test`, recovery test, release workflow -> Tasks 7–8.
2. **Type consistency:** `SetupMode = "local" | "cloud" | "hybrid"` defined in Task 2 and consumed identically in Tasks 3, 4, 5. `resolveOrCreateBridgeSecret` / `readBridgeSecret` defined in Task 1 and consumed in Tasks 2–3.
3. **Review Focus coverage:** All 5 failure modes pinned by explicit tests in Tasks 1, 2, 5, and 7.
4. **Live environment safety:** All tests use `fs.mkdtempSync` isolated directories; live operational installations and `~/.gemini/config` are never touched.
