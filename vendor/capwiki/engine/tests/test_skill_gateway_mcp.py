"""TDD tests for Skill Gateway MCP tools in engine.mcp_server."""
from __future__ import annotations

import json
import os
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

import engine.mcp_server as mcp_srv
from engine.skill_gateway import SkillGateway


class SkillGatewayMCPTests(unittest.TestCase):
    def setUp(self):
        self._tmp = TemporaryDirectory()
        self.base = Path(self._tmp.name)
        self.vault = self.base / "vault"
        (self.vault / "output").mkdir(parents=True)
        self.plugins_root = self.base / "plugins"
        self.cold_root = self.base / "cold-skills"
        self.plugins_root.mkdir()
        self.cold_root.mkdir()

        pdir = self.plugins_root / "cloudflare"
        (pdir / "skills" / "wrangler" / "references").mkdir(parents=True)
        (pdir / "rules").mkdir(parents=True)
        (pdir / "plugin.json").write_text(
            json.dumps({
                "name": "cloudflare",
                "displayName": "Cloudflare",
                "description": "Cloudflare Workers, D1, KV, R2, and Wrangler tooling.",
                "version": "2.0.0",
            }),
            encoding="utf-8",
        )
        (pdir / "rules" / "AGENTS.md").write_text("# CF Rules\nUse wrangler.jsonc.", encoding="utf-8")
        (pdir / "skills" / "wrangler" / "SKILL.md").write_text(
            "---\n"
            "name: wrangler\n"
            "description: Deploy and debug Cloudflare Workers with Wrangler CLI.\n"
            "triggers:\n"
            "  - wrangler deploy\n"
            "dependencies:\n"
            "  - fastsh-cli\n"
            "---\n"
            "# Wrangler Skill\nRun `npx wrangler dev`.\n",
            encoding="utf-8",
        )
        (pdir / "skills" / "wrangler" / "references" / "commands.md").write_text("wrangler deploy --dry-run", encoding="utf-8")

        (self.cold_root / "fastsh-cli").mkdir(parents=True)
        (self.cold_root / "fastsh-cli" / "SKILL.md").write_text(
            "---\n"
            "name: fastsh-cli\n"
            "description: Fast shell execution on Windows via fastsh MCP.\n"
            "mcp_tools:\n"
            "  - mcp_fastsh_run\n"
            "---\n"
            "# Fastsh CLI\nAlways pass cwd.\n",
            encoding="utf-8",
        )

        self.gw = SkillGateway(
            self.vault,
            plugin_roots=[("antigravity_plugins", self.plugins_root)],
            skill_roots=[("cold", self.cold_root)],
        )
        self.gw.sync(force=True)
        self._patcher = patch.object(mcp_srv, "_get_skill_gateway", return_value=self.gw)
        self._patcher.start()
        os.environ["CAPABILITY_WIKI_NO_TELEMETRY"] = "1"

    def tearDown(self):
        self._patcher.stop()
        self.gw.close()
        self._tmp.cleanup()

    def test_mcp_gateway_operations_exist_and_work(self):
        # 1. search_plugins
        p_res = mcp_srv.search_plugins(query="cloudflare workers")
        self.assertEqual(p_res.structuredContent["count"], 1)
        self.assertEqual(p_res.structuredContent["plugins"][0]["dir"], "cloudflare")

        # 2. get_plugin_details
        p_det = mcp_srv.get_plugin_details(plugin_id="cloudflare", include_instructions=True)
        self.assertEqual(p_det.structuredContent["status"], "FOUND")
        self.assertIn("wrangler.jsonc", p_det.structuredContent["loaded_resource"]["content"])

        # 3. search_skills (with plugin / provenance / domain / trigger filters via gateway)
        s_res = mcp_srv.search_skills(query="wrangler deploy", plugin="cloudflare")
        self.assertTrue(any(it["name"] == "wrangler" for it in s_res.structuredContent["gateway"]["skills"]))
        self.assertNotIn("npx wrangler dev", json.dumps(s_res.structuredContent))

        # 4. get_skill_metadata
        meta = mcp_srv.get_skill_metadata(identifier="skill::plugin:cloudflare/wrangler")
        self.assertEqual(meta.structuredContent["status"], "FOUND")
        self.assertIn("references/commands.md", meta.structuredContent["skill"]["additional_files"])
        self.assertNotIn("npx wrangler dev", json.dumps(meta.structuredContent))

        # 5. load_skill
        loaded = mcp_srv.load_skill(
            identifier="skill::plugin:cloudflare/wrangler",
            resolve_dependencies=True,
            include_resources=["references/commands.md"],
        )
        self.assertEqual(loaded.structuredContent["status"], "LOADED")
        self.assertIn("npx wrangler dev", loaded.structuredContent["instructions"])
        self.assertEqual(loaded.structuredContent["resources"]["references/commands.md"], "wrangler deploy --dry-run")

        # 6. get_dependencies
        deps = mcp_srv.get_dependencies(identifier="skill::plugin:cloudflare/wrangler", depth=2)
        self.assertEqual(deps.structuredContent["status"], "FOUND")
        self.assertIn("mcp_fastsh_run", deps.structuredContent["required_mcp_tools"])

    def test_cross_thread_mcp_calls_do_not_raise_sqlite_thread_error(self):
        import concurrent.futures

        with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
            f1 = pool.submit(mcp_srv.search_plugins, query="cloudflare")
            f2 = pool.submit(mcp_srv.get_plugin_details, plugin_id="cloudflare")
            r1 = f1.result(timeout=5)
            r2 = f2.result(timeout=5)
        self.assertEqual(r1.structuredContent["count"], 1)
        self.assertEqual(r2.structuredContent["status"], "FOUND")


if __name__ == "__main__":
    unittest.main()
