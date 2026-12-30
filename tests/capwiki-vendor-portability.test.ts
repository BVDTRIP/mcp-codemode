import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

const REPO_ROOT = path.resolve(
  path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")),
  "..",
);

const VENDOR_ROOT = path.join(REPO_ROOT, "vendor", "capwiki");

const EXPECTED_MCP_TOOLS = [
  "search_skills",
  "read_skill",
  "read_skill_resource",
  "record_skill_feedback",
  "search_plugins",
  "get_plugin_details",
  "get_skill_metadata",
  "load_skill",
  "get_dependencies",
  "plan_skill_discovery",
] as const;

const PATH_LEAK_RULES: Array<{ id: string; regex: RegExp }> = [
  { id: "win-user-home", regex: /[A-Za-z]:[\\/]+Users[\\/]+[A-Za-z0-9._-]+/i },
  { id: "macos-user-home", regex: /(?:^|[^A-Za-z0-9_])\/Users\/[A-Za-z0-9._-]+/ },
  { id: "linux-user-home", regex: /(?:^|[^A-Za-z0-9_])\/home\/[A-Za-z0-9._-]+/ },
  { id: "win-personal-drive-d", regex: /(?:^|[^A-Za-z0-9_])D:[\\/]+/i },
  { id: "file-uri-win-user", regex: /file:\/\/\/[A-Za-z]:\/Users\//i },
];

const SKIP_DIRS = new Set(["__pycache__", ".pytest_cache", ".venv", ".git"]);

function walkFiles(root: string): string[] {
  const results: string[] = [];
  if (!fs.existsSync(root)) return results;
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFiles(full));
    } else {
      results.push(full);
    }
  }
  return results;
}

test("vendor/capwiki contains required packaging, engine, and script entrypoints", () => {
  const requiredFiles = [
    "pyproject.toml",
    "engine/mcp_server.py",
    "engine/workflows.json",
    "scripts/skill_gateway_cli.py",
    "scripts/export_skill_vault.py",
  ];

  for (const rel of requiredFiles) {
    const full = path.join(VENDOR_ROOT, rel);
    assert.equal(fs.existsSync(full), true, `Missing required vendored file: vendor/capwiki/${rel}`);
  }

  const pyproject = fs.readFileSync(path.join(VENDOR_ROOT, "pyproject.toml"), "utf-8");
  assert.match(pyproject, /\[tool\.setuptools\.packages\.find\]/);
  assert.match(pyproject, /include\s*=\s*\[\s*"engine\*"\s*\]/);
});

test("vendor/capwiki has zero hardcoded user home or personal drive paths", () => {
  assert.equal(fs.existsSync(VENDOR_ROOT), true, "vendor/capwiki directory must exist");
  const files = walkFiles(VENDOR_ROOT);
  assert.ok(files.length >= 20, `Expected vendored engine files under vendor/capwiki, found ${files.length}`);

  const findings: string[] = [];
  for (const full of files) {
    const rel = path.relative(REPO_ROOT, full).replace(/\\/g, "/");
    const content = fs.readFileSync(full, "utf-8");
    const lines = content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      for (const rule of PATH_LEAK_RULES) {
        if (rule.regex.test(line)) {
          findings.push(`${rel}:${i + 1} [${rule.id}] ${line.trim()}`);
        }
      }
    }
  }

  assert.equal(
    findings.length,
    0,
    `Hardcoded personal/user paths detected in vendor/capwiki:\n${findings.join("\n")}`,
  );
});

test("vendor/capwiki/engine/mcp_server.py declares all 10 @mcp.tool definitions", () => {
  const mcpServerPath = path.join(VENDOR_ROOT, "engine", "mcp_server.py");
  assert.equal(fs.existsSync(mcpServerPath), true, "vendor/capwiki/engine/mcp_server.py must exist");
  const source = fs.readFileSync(mcpServerPath, "utf-8");

  for (const toolName of EXPECTED_MCP_TOOLS) {
    const pattern = new RegExp(`@mcp\\.tool(?:\\([^)]*\\))?\\s*\\r?\\ndef\\s+${toolName}\\s*\\(`, "m");
    assert.match(
      source,
      pattern,
      `Expected @mcp.tool definition for '${toolName}' in vendor/capwiki/engine/mcp_server.py`,
    );
  }
});
