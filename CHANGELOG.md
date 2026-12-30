# Changelog

All notable changes to Code Mode Foundation are documented in this file.
Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added
- **Vendored 10-Tool CapWiki Python Engine (`vendor/capwiki/`):** Embedded the portable CapWiki Python engine with isolated `.venv-capwiki/` bootstrap (`src/bootstrap/capwiki-bootstrap.ts`) and automatic fallback to the in-process TypeScript native CapWiki provider when Python `>= 3.12` is unavailable.
- **CapWiki Runtime Mode & Vault Configuration:** Wired `CODEMODE_CAPWIKI_MODE` (`auto | python | native | external`) and `ACW_VAULT_ROOT` into `src/mcp-gateway/cli-runtime.ts`, `setup.ps1 -CapWikiMode`, and `setup.sh --capwiki-mode`, with end-to-end 10-tool `workerd` verification (`npm run test:capwiki-python`).
- **Active-to-Inactive Skill Offloading:** Added multi-harness skill offloading (`isolate --action audit|apply|restore`) moving **active** host skills into **inactive** CapWiki storage (`data/capwiki/inactive-skills/`) with SHA-256 backup/restore manifests and on-demand serving via `mcp.capability_wiki`.
- **3-OS Python CapWiki CI Matrix:** Added SHA-pinned `actions/setup-python` (Python 3.12), isolated `.venv-capwiki` provisioning, vendored CapWiki `pytest` suite, and `npm run test:capwiki-python` across Linux, Windows, and macOS in `.github/workflows/ci.yml`.
- **3-Mode Execution Architecture (`local` | `cloud` | `hybrid`):** Added `RemoteWorkerCodeModeHost` (`src/worker/remote-worker-host.ts`) and wired `CODEMODE_EXECUTION_MODE` in `cli-runtime.ts` with end-to-end tests for all three modes.
- **Shared Bridge Secret Synchronization:** Added `src/security/bridge-secret.ts` persisting a gitignored `0600` `.codemode-bridge.secret` shared between `startLoopbackBridge` and Cloudflare `BRIDGE_TOKEN` secret.
- **Multi-Host MCP Auto-Registration & Rollback:** Added `src/bootstrap/host-registrar.ts` and `register-hosts` command (Antigravity/Gemini, Codex, Claude Desktop, Cursor) with SHA-256 backups, non-destructive merge, and rollback; wired Codex isolation into `isolate`.
- **Cross-Platform Node 24+ Bootstrap:** Upgraded `setup.sh` (macOS Homebrew/`fnm`/`nvm`, Linux `fnm`/`nvm`/`dnf`) and `setup.ps1` (`winget`, `-AutoInstallNode`, `-Mode hybrid`) with post-install Node 24 verification.
- **Git History & Release Pack Security Audit:** Upgraded `scripts/security-audit.mjs` with `--scan-history`, `--check-pack`, expanded secret detectors, and Shannon entropy checks.
- **Release Engineering & Hardened CI:** Added `.github/workflows/release.yml` (tag-triggered with `SHA256SUMS.txt`), pinned GitHub Actions to full 40-char SHAs, added `macos-latest`, Gitleaks, `npm audit`, full `npm test`, and `--resume` recovery verification.

### Fixed
- **Cloudflare Fail-Closed Deployment:** `runCloudflareBootstrap` now separates `deployed` vs `healthVerified`, rejects placeholder/loopback/non-HTTPS `BRIDGE_URL` values before invoking Wrangler, and fails closed if `workers.dev` URL is missing or `/health` fails.
- **Remote Worker `/execute-code` Auth:** `codemode-worker.ts` now enforces `Authorization: Bearer ${env.BRIDGE_TOKEN}` when `REQUIRE_EXEC_AUTH === "true"`.
- **GitHub Secret Scanning Alerts (#1, #2):** Replaced synthetic `AIza...` and `github_pat_...` test literals in `tests/runtime-limits-and-redaction.test.ts` with runtime concatenation and resolved both alerts as `used_in_tests`.

## [1.0.0] - 2026-12-30

### Added
- Standalone self-setup Code Mode Foundation with 4-tool MCP gateway, SQLite WAL registry, local Miniflare v5 `workerd` sandbox, native CodeOps & CapWiki providers, unified host context isolation, and lifecycle CLI (`setup`, `verify`, `doctor`, `update`, `repair`, `uninstall`, `cloudflare`, `isolate`).
