<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/landing/hero-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="assets/landing/hero-light.svg" />
  <img alt="MCP CodeMode — Four tools instead of 2,192, showing live workspace output" src="assets/landing/hero-dark.svg" width="100%" />
</picture>

<br />

[Overview](#what-is-mcp-codemode) · [Video](#presentation-video) · [Quick Start](#quick-start-clean-machine) · [Architecture](#architecture) · [Execution Modes](#execution-modes-local--cloud--hybrid) · [Native CapWiki](#native-capwiki---code-mode-integration) · [Host Registration](#registering-in-an-mcp-host) · [Security](#configuration-layering--security) · [Docs](#documentation)

---

## Presentation Video

[![MCP CodeMode — Technical Presentation (01:08, 1080p)](assets/landing/thumbnail-v2.png)](https://github.com/BVDTRIP/mcp-codemode/raw/main/assets/landing/mcp-codemode-v2.mp4)

> **Watch / Download:** [mcp-codemode-v2.mp4](https://github.com/BVDTRIP/mcp-codemode/raw/main/assets/landing/mcp-codemode-v2.mp4) (`1920x1080` · `30 fps` · `01:08` · H.264 Rec.709 · `-16.0 LUFS`) · [English Subtitles (.srt)](assets/landing/mcp-codemode-v2.en.srt)

---

## What Is MCP CodeMode

**MCP CodeMode (`mcp-codemode`)** is a self-setup MCP Infrastructure Layer and **Cloudflare `workerd` Code Mode** gateway built around existing Model Context Protocol (MCP) servers without modifying, rewriting, or breaking direct access to any upstream server.

Host clients inject every enabled MCP server's full JSON schema into the model context on every turn. CodeMode collapses dozens of MCP servers and thousands of tool schemas down to **strictly 4 eager MCP tools** (`search_capabilities`, `get_capability_details`, `execute`, `get_execution_status`), while executing multi-tool TypeScript/JavaScript compositions inside an isolated Cloudflare `workerd` V8 sandbox (`DynamicWorkerExecutor` with `globalOutbound: null`).

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/landing/token-impact-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="assets/landing/token-impact-light.svg" />
  <img alt="Measured benchmark ledger across three upstream MCP servers" src="assets/landing/token-impact-dark.svg" width="100%" />
</picture>

---

## Quick Start (Clean Machine)

### Prerequisites

- **Node.js `>= 24.0.0`** (uses built-in `node:sqlite` WAL registry; `setup.ps1` can guide installation via `winget` on Windows).
- **Python `>= 3.12` (optional, recommended):** enables the full vendored 10-tool **CapWiki** Python engine inside an isolated `.venv-capwiki/` virtual environment. If Python `>= 3.12` is unavailable, Code Mode automatically falls back to the built-in TypeScript native CapWiki provider with zero setup friction.
- **Cloudflare account:** Not required for Local Mode (default). Optional only for Cloud/Hybrid Workers deployment.

### Windows (PowerShell 5.1+)

```powershell
git clone https://github.com/BVDTRIP/mcp-codemode.git
cd mcp-codemode
.\setup.ps1
# Optional: explicitly select CapWiki backend (auto | python | native | external)
.\setup.ps1 -CapWikiMode auto
```

### macOS / Linux

```sh
git clone https://github.com/BVDTRIP/mcp-codemode.git
cd mcp-codemode
chmod +x setup.sh
./setup.sh
# Optional: explicitly select CapWiki backend (auto | python | native | external)
./setup.sh --capwiki-mode auto
```

What the installer does automatically:

1. **Preflight:** verifies Node `>=24`, `npm`, write permissions, and detects any existing installation.
2. **Dependencies:** runs `npm ci` (skipped idempotently if already installed).
3. **Configuration & CapWiki Bootstrap:** initializes `.env` (from `.env.example`) and `config/servers.local.json` (from `config/servers.example.json`) without ever overwriting existing customizations, provisions `.venv-capwiki/` for the vendored 10-tool CapWiki Python engine when Python `>= 3.12` is detected (or falls back automatically to the built-in TypeScript native CapWiki provider), and indexes bundled + configured `SKILL.md` directories.
4. **Build:** bundles the Cloudflare Worker (`dist/codemode-worker.mjs`) via `esbuild`.
5. **Cloudflare (optional):** in `--mode local` (default), runs `workerd` locally via Miniflare v5 with zero cloud setup; in `--mode cloud`, guides Wrangler authentication, generates `wrangler.local.jsonc`, provisions `BRIDGE_TOKEN`, deploys, and verifies `/health`.
6. **Verify:** executes `doctor` including live SQLite registry discovery, `workerd` sandbox execution, and a live **CapWiki <-> Code Mode** bridge call (`mcp.capability_wiki.search_skills` + `load_skill` inside `workerd`).

---

## Architecture

CodeMode enforces **Three-Plane Separation** across five internal layers (`A`–`E`): upstream STDIO and Streamable HTTP MCP servers stay untouched, internal state lives in a three-tier `node:sqlite` WAL registry (`original` / `enriched` / `derived`), and multi-tool JS/TS compositions run inside a zero-egress Cloudflare `workerd` V8 isolate alongside native in-process `codeops` and `capwiki` providers.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/landing/architecture-3plane-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="assets/landing/architecture-3plane-light.svg" />
  <img alt="Three-plane separation architecture plate with margin notes" src="assets/landing/architecture-3plane-dark.svg" width="100%" />
</picture>

---

## Execution Modes (`local` | `cloud` | `hybrid`)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/landing/execution-modes-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="assets/landing/execution-modes-light.svg" />
  <img alt="Execution modes: Local, Hybrid, and Cloud topologies" src="assets/landing/execution-modes-dark.svg" width="100%" />
</picture>

| Mode | Runtime Sandbox | Host Loopback Bridge | Cloudflare Account Required? |
|---|---|---|---|
| **`local`** (default) | Local Miniflare v5 `workerd` (`globalOutbound: null`) | Ephemeral per-session token (`127.0.0.1`) | **No** |
| **`cloud`** | Remote Cloudflare Worker (`RemoteWorkerCodeModeHost`) | None (stateless remote Worker) | Yes (Wrangler + `workers.dev`) |
| **`hybrid`** | Remote Cloudflare Worker (`RemoteWorkerCodeModeHost`) | Shared `.codemode-bridge.secret` (`0600`) via HTTPS Tunnel | Yes (Wrangler + HTTPS Tunnel) |

---

## Native CapWiki <-> Code Mode Integration


Code Mode ships with a vendored 10-tool **CapWiki (`capability-wiki`)** Python engine (`vendor/capwiki/`) provisioned into a local isolated `.venv-capwiki/` virtual environment (never touching global `site-packages`), plus a built-in TypeScript native CapWiki fallback (`src/native/capwiki/`).

- **Backend selection (`CODEMODE_CAPWIKI_MODE`):**
  - `auto` (default): uses the vendored 10-tool Python CapWiki engine when `.venv-capwiki/` is ready, and automatically falls back to the in-process TypeScript native provider on Node-only machines.
  - `python`: forces the vendored 10-tool Python CapWiki engine via `.venv-capwiki/`.
  - `native`: forces the zero-Python in-process TypeScript CapWiki provider.
  - `external`: bridges an external `capability-wiki` MCP server configured by the user.
  - Can be passed at install time via `.\setup.ps1 -CapWikiMode <auto|python|native|external>` or `./setup.sh --capwiki-mode <auto|python|native|external>`.
- **10-tool Python CapWiki surface inside `mcp.capability_wiki`:** `search_skills`, `plan_skill_discovery`, `read_skill`, `read_skill_resource`, `search_plugins`, `get_plugin_details`, `get_skill_metadata`, `load_skill`, `get_dependencies`, and `record_skill_feedback` (TypeScript `native` fallback exposes core `search_skills`, `plan_skill_discovery`, `load_skill`, `read_skill`, `get_skill_metadata`, and `list_skills`).
- **Vault & skill roots:** `ACW_VAULT_ROOT` sets the local CapWiki state & vault directory (defaults to `data/capwiki/`), `CODEMODE_CAPWIKI_SKILL_DIRS` configures additional `SKILL.md` roots, and offloaded inactive skills live in `data/capwiki/inactive-skills/`.

---

## Lifecycle Commands & Context Isolation

Run via `.\setup.ps1 -Command <cmd>`, `./setup.sh <cmd>`, `npm run <cmd>`, or `node bin/mcp-codemode.mjs <cmd>`:

| Command | Description |
|---|---|
| `setup` | Full idempotent bootstrap (`--mode local\|cloud`, `--profile <name>`, `--enable context7`, `--resume`, `--dry-run`, `--non-interactive`, `--json`) |
| `verify` | End-to-end verification (runtime, config, worker bundle, SQLite discovery, live `workerd` execution) |
| `doctor` | Full diagnostic report with remediation hints |
| `update` | Reinstall dependencies, rebuild worker bundle, and re-verify |
| `repair` | Force clean rebuild and recovery from partial/broken state |
| `uninstall` | Removes **only** local installer-managed build/data/logs/state artifacts (preserves user `.env`/`servers.local.json` and **never** deletes remote Cloudflare resources) |
| `cloudflare` | Standalone Cloudflare Cloud Worker bootstrap (`--dry-run`, `--worker-name`, `--bridge-url`, or explicit guarded `--confirm-delete <workerName>`) |
| `isolate` | Unified host context isolation (`--action audit\|apply\|restore`): extracts host MCPs into Code Mode (4-tool surface) and offloads **active** host skills into **inactive** CapWiki storage (`data/capwiki/inactive-skills/`) so both are removed from the LLM context window and served on demand via `mcp.capability_wiki` |

### Zero-Bloat Context Isolation (Active -> Inactive Skill Offloading + MCP Gateway)

Skill offloading uses a strict two-state model: **active** skills remain in the host context window, while **inactive / offloaded** skills are moved to `data/capwiki/inactive-skills/` with SHA-256 backups and served on demand through `mcp.capability_wiki`.

```powershell
# 1. Preview MCP tools & active host skills to offload (zero changes)
.\setup.ps1 -Command isolate -IsolateAction audit

# 2. Offload active skills -> data/capwiki/inactive-skills/ & route MCPs through Code Mode (SHA-256 backups + reversible manifest)
.\setup.ps1 -Command isolate -IsolateAction apply -KeepSkills "using-superpowers,writing-plans"
# Or run directly during initial bootstrap:
.\setup.ps1 -IsolateContext

# 3. Restore original host MCP configs & active skill directories byte-for-byte
.\setup.ps1 -Command isolate -IsolateAction restore
.\setup.ps1 -Command isolate -IsolateAction restore
```

---

## Registering in an MCP Host

### Automatic Registration (Recommended — SHA-256 Backup & Rollback)

```powershell
# Detect and register Code Mode across Antigravity/Gemini, Codex, OpenCode, Cursor, VS Code, and Claude Desktop
.\setup.ps1 -Command register-hosts
# Or during initial setup:
.\setup.ps1 -RegisterHosts

# Rollback to exact pre-registration configs anytime
.\setup.ps1 -Command register-hosts -RollbackHosts
```

Supported host config formats (non-destructive merge, existing servers preserved, SHA-256 backup manifest in `.codemode-backups/host-registration/manifest.json`):

- **Antigravity / Gemini:** `~/.gemini/config/mcp_config.json` (`mcpServers.codemode`, preserves eager `tools` and sets `CODEMODE_CAPWIKI_MODE=external` if an external `capability-wiki` entry exists)
- **OpenAI Codex:** `~/.codex/config.toml` (`[mcp_servers.codemode]`, preserves existing `--profile` / `--auto-import-codex` / timeout settings)
- **OpenCode:** `~/.config/opencode/opencode.json` (`mcp.codemode` with `type: "local"`, `enabled: true`)
- **Cursor:** `~/.cursor/mcp.json` (`mcpServers.codemode`)
- **VS Code:** `%APPDATA%/Code/User/mcp.json` (`servers.codemode` with `type: "stdio"`)
- **Claude Desktop:** `%APPDATA%/Claude/claude_desktop_config.json` (`mcpServers.codemode`)

### Manual Configuration

Point your MCP client to the STDIO gateway entrypoint:

```json
{
  "mcpServers": {
    "codemode": {
      "command": "node",
      "args": ["/absolute/path/to/mcp-codemode/bin/mcp-codemode.mjs", "mcp"]
    }
  }
}
```

---

## Configuration Layering & Security

| Layer | Files | Tracked in Git? | Purpose |
|---|---|---|---|
| **Shared Templates** | `.env.example`, `config/servers.example.json`, `config/policies.json`, `config/mcp-integrations.catalog.json`, `wrangler.jsonc.template` | Yes | Portable defaults, schemas, built-in `codeops` & `capwiki` providers |
| **Local Overrides** | `.env`, `config/servers.local.json`, `config/policies.local.json`, `wrangler.local.jsonc` | **No** (`.gitignore`) | Machine paths, active profile, custom MCP servers, account ID |
| **Secrets** | `wrangler secret put BRIDGE_TOKEN`, host env vars (`CLOUDFLARE_API_TOKEN`, `GITHUB_PERSONAL_ACCESS_TOKEN`) | **Never** | Tokens and credentials (redacted from logs & errors automatically) |

---

## Documentation

- [Changelog](CHANGELOG.md)
- [Cloudflare Provisioning & Least-Privilege Guide](docs/CLOUDFLARE_SETUP.md)
- [Migration from Existing Local Install](docs/MIGRATION.md)
- [Security Policy](SECURITY.md)
- [Contributing](CONTRIBUTING.md)
- [License](LICENSE)

---

<sub>MCP CodeMode (`mcp-codemode`) · Node.js 24 · Cloudflare `workerd` · 72 test suites</sub>
