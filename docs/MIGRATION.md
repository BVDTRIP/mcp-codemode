# Migrating from an Existing Local Code Mode Installation

This self-setup repository is designed to coexist safely with a pre-existing Code Mode installation without modifying or disrupting it.

## Non-Destructive Migration Steps

1. **Clone into a separate directory** (do not overwrite your live operational directory).
2. **Run bootstrap in Local Mode:**
   ```powershell
   .\setup.ps1
   ```
3. **Inspect your existing `config/servers.json`:**
   Copy only the `customServers`, `serverEnrichments`, and `profiles` you want into the new repo's gitignored `config/servers.local.json`.
4. **Verify before switching MCP host config:**
   ```powershell
   .\setup.ps1 -Command verify
   ```
5. **Cut over when ready:** Update your MCP host (`mcp_config.json` or `config.toml`) to point to the new repo's `bin/mcp-codemode.mjs`, keeping a timestamped backup of the previous config.
6. **Rollback anytime:** Point your MCP host back to the original path; both installations maintain independent `data/registry.sqlite` databases.
