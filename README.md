<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/landing/hero-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="assets/landing/hero-light.svg" />
  <img alt="MCP CodeMode — Four tools instead of 2,192, showing live workspace output" src="assets/landing/hero-dark.svg" width="100%" />
</picture>

<br />

[Overview](#what-is-mcp-codemode) · [Quick Start](#quick-start-clean-machine) · [Architecture](#architecture) · [Execution Modes](#execution-modes-local--cloud--hybrid) · [Native CapWiki](#native-capwiki---code-mode-integration) · [Host Registration](#registering-in-an-mcp-host) · [Security](#configuration-layering--security) · [Docs](#documentation)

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
- **Cloudflare account:** Not required for Local Mode (default). Optional only for Cloud/Hybrid Workers deployment.

### Windows (PowerShell 5.1+)

```powershell
git clone https://github.com/BVDTRIP/mcp-codemode.git
cd mcp-codemode
.\setup.ps1
```

### macOS / Linux

```sh
git clone https://github.com/BVDTRIP/mcp-codemode.git
cd mcp-codemode
chmod +x setup.sh
./setup.sh
```

What the installer does automatically:

1. **Preflight:** verifies Node `>=24`, `npm`, write permissions, and detects any existing installation.
2. **Dependencies:** runs `npm ci` (skipped idempotently if already installed).
3. **Configuration & Native CapWiki:** initializes `.env` (from `.env.example`) and `config/servers.local.json` (from `config/servers.example.json`) without ever overwriting existing customizations, and indexes bundled + configured `SKILL.md` directories via the built-in native **CapWiki (`capability-wiki`)** provider (`src/native/capwiki/`).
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

CapWiki (`capability-wiki`) is built natively in-process alongside `codeops` (zero Python dependency required in default `CODEMODE_CAPWIKI_MODE=native`):

- **Tools exposed through Code Mode:** `search_skills` (single or multi-domain `queries`), `plan_skill_discovery`, `load_skill`, `read_skill`, `get_skill_metadata`, `list_skills`.
- **Skill roots:** configured via `CODEMODE_CAPWIKI_SKILL_DIRS` (defaults to `skills/`, pre-populated with starter skills for Code Mode, Cloudflare Workers, and security hardening).
- **External CapWiki override:** set `CODEMODE_CAPWIKI_MODE=external` in `.env` if you prefer bridging an external `capability-wiki` MCP server.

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
| `isolate` | Unified host context isolation (`--action audit\|apply\|restore`): extracts host MCPs into Code Mode (4-tool surface) and offloads host skills into CapWiki cold storage |

### Zero-Bloat Context Isolation (MCPs -> Code Mode + Skills -> CapWiki)

```powershell
# 1. Preview MCP tools & host skills to extract (zero changes)
.\setup.ps1 -Command isolate -IsolateAction audit

# 2. Apply reversible isolation with SHA-256 backups
.\setup.ps1 -Command isolate -IsolateAction apply

# 3. Restore original host MCP configs & skill directories byte-for-byte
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
