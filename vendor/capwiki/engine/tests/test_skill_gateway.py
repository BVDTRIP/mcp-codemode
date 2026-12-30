"""TDD tests for SkillGateway: Unified Plugin Registry, Skill Registry, Discovery, Dynamic Loading, Dependency Graph."""
from __future__ import annotations

import json
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory

from engine.skill_gateway import SkillGateway


class SkillGatewayTests(unittest.TestCase):
    def setUp(self):
        self._tmp = TemporaryDirectory()
        self.base = Path(self._tmp.name)
        self.vault = self.base / "vault"
        (self.vault / "output").mkdir(parents=True)

        self.plugins_root = self.base / "plugins"
        self.cold_root = self.base / "cold-skills"
        self.plugins_root.mkdir()
        self.cold_root.mkdir()

        # 1. Create two plugins (one with a skill colliding in name with a cold skill)
        obs = self.plugins_root / "obsidian"
        (obs / "skills" / "json-canvas" / "references").mkdir(parents=True)
        (obs / "rules").mkdir(parents=True)
        (obs / "agents").mkdir(parents=True)
        (obs / "plugin.json").write_text(
            json.dumps({
                "name": "obsidian",
                "displayName": "Obsidian",
                "description": "Manage Obsidian vaults, markdown notes, and JSON Canvas files.",
                "version": "1.2.0",
            }),
            encoding="utf-8",
        )
        (obs / "mcp_config.json").write_text(
            json.dumps({"mcpServers": {"obsidian-mcp": {"command": "obs"}}}),
            encoding="utf-8",
        )
        (obs / "hooks.json").write_text(json.dumps({"SessionStart": []}), encoding="utf-8")
        (obs / "rules" / "AGENTS.md").write_text("# Obsidian Rules\nAlways preserve wikilinks.", encoding="utf-8")
        (obs / "agents" / "vault-curator.md").write_text("# Vault Curator", encoding="utf-8")
        (obs / "skills" / "json-canvas" / "SKILL.md").write_text(
            "---\n"
            "name: json-canvas\n"
            "description: Create and edit JSON Canvas (.canvas) mind maps inside Obsidian.\n"
            "version: 1.2.0\n"
            "category: knowledge\n"
            "triggers:\n"
            "  - .canvas\n"
            "  - mind map\n"
            "dependencies:\n"
            "  - obsidian-markdown\n"
            "mcp_tools:\n"
            "  - mcp_obsidian_read\n"
            "---\n"
            "# JSON Canvas (Plugin)\nPlugin instructions for canvas.\nSee [spec](references/spec.md).\n",
            encoding="utf-8",
        )
        (obs / "skills" / "json-canvas" / "references" / "spec.md").write_text(
            "JSON Canvas 1.0 specification.", encoding="utf-8"
        )

        # Second skill in plugin
        (obs / "skills" / "obsidian-markdown").mkdir(parents=True)
        (obs / "skills" / "obsidian-markdown" / "SKILL.md").write_text(
            "---\n"
            "name: obsidian-markdown\n"
            "description: Author Obsidian Flavored Markdown with wikilinks and callouts.\n"
            "complementary:\n"
            "  - json-canvas\n"
            "---\n"
            "# Obsidian Markdown\nUse [[wikilinks]].\n",
            encoding="utf-8",
        )

        # 2. Standalone Cold skills: colliding 'json-canvas', cyclic pair 'cycle-a' <-> 'cycle-b', and skill with missing dep + nested subskill
        (self.cold_root / "json-canvas").mkdir(parents=True)
        (self.cold_root / "json-canvas" / "SKILL.md").write_text(
            "---\n"
            "name: json-canvas\n"
            "description: Standalone Cold JSON Canvas diagramming skill.\n"
            "version: 1.0.0\n"
            "alternatives:\n"
            "  - mermaid-diagrams\n"
            "incompatible_with:\n"
            "  - legacy-canvas\n"
            "---\n"
            "# JSON Canvas (Standalone Cold)\nCold instructions.\n",
            encoding="utf-8",
        )

        (self.cold_root / "cycle-a").mkdir(parents=True)
        (self.cold_root / "cycle-a" / "SKILL.md").write_text(
            "---\n"
            "name: cycle-a\n"
            "description: Skill A in dependency cycle.\n"
            "dependencies:\n"
            "  - cycle-b\n"
            "  - ghost-missing-skill\n"
            "---\n"
            "# Cycle A\nUses mcp_fastsh_run.\n",
            encoding="utf-8",
        )
        (self.cold_root / "cycle-b").mkdir(parents=True)
        (self.cold_root / "cycle-b" / "SKILL.md").write_text(
            "---\n"
            "name: cycle-b\n"
            "description: Skill B in dependency cycle.\n"
            "dependencies:\n"
            "  - cycle-a\n"
            "---\n"
            "# Cycle B\nBody B.\n",
            encoding="utf-8",
        )

        # Nested skill inside cold pack
        nested = self.cold_root / "engineering-pack" / "skills" / "api-auditor"
        (nested / "scripts").mkdir(parents=True)
        (nested / "SKILL.md").write_text(
            "---\n"
            "name: api-auditor\n"
            "description: Audit REST and OpenAPI endpoints for security vulnerabilities and rate limits.\n"
            "domain: security\n"
            "triggers:\n"
            "  - openapi audit\n"
            "---\n"
            "# API Auditor\nRun `scripts/check.py`.\n",
            encoding="utf-8",
        )
        (nested / "scripts" / "check.py").write_text("print('ok')\n", encoding="utf-8")

        self.gw = SkillGateway(
            self.vault,
            plugin_roots=[("antigravity_plugins", self.plugins_root)],
            skill_roots=[("cold", self.cold_root)],
        )

    def tearDown(self):
        self.gw.close()
        self._tmp.cleanup()

    def test_unified_plugin_registry_and_details(self):
        stats = self.gw.sync(force=True)
        self.assertEqual(stats["plugins_indexed"], 1)
        self.assertGreaterEqual(stats["skills_indexed"], 6)

        res = self.gw.search_plugins(query="obsidian canvas")
        self.assertEqual(len(res["plugins"]), 1)
        p = res["plugins"][0]
        self.assertEqual(p["plugin_id"], "plugin::antigravity_plugins/obsidian")
        self.assertEqual(p["version"], "1.2.0")
        self.assertIn("json-canvas", p["associated_skills"])
        self.assertNotIn("Always preserve wikilinks", json.dumps(res))  # Compact search: no rule body leaked

        details_compact = self.gw.get_plugin_details("obsidian", include_instructions=False)
        self.assertEqual(details_compact["status"], "FOUND")
        self.assertEqual(details_compact["plugin"]["mcp_servers"], ["obsidian-mcp"])
        self.assertTrue(details_compact["plugin"]["has_hooks"])
        self.assertNotIn("Always preserve wikilinks", json.dumps(details_compact))

        details_full = self.gw.get_plugin_details("obsidian", include_instructions=True, resource_path="rules/AGENTS.md")
        self.assertIn("Always preserve wikilinks", details_full["loaded_resource"]["content"])

    def test_collision_free_skill_registry_and_filters(self):
        self.gw.sync(force=True)
        res = self.gw.search_skills_unified(query="json-canvas", include_duplicates=True)
        ids = {item["skill_id"] for item in res["skills"]}
        self.assertIn("skill::plugin:obsidian/json-canvas", ids)
        self.assertIn("skill::cold/json-canvas", ids)
        self.assertTrue(any(d["name"] == "json-canvas" and d["count"] == 2 for d in res["duplicates"]))

        # Filter by plugin vs provenance
        only_plugin = self.gw.search_skills_unified(query="canvas", plugin="obsidian")
        self.assertEqual([s["skill_id"] for s in only_plugin["skills"]], ["skill::plugin:obsidian/json-canvas"])

        only_cold = self.gw.search_skills_unified(query="canvas", provenance="cold")
        self.assertEqual([s["skill_id"] for s in only_cold["skills"]], ["skill::cold/json-canvas"])

        # Nested skill discovery by domain/semantic description without knowing skill name
        sec = self.gw.search_skills_unified(query="OpenAPI endpoints security vulnerabilities", domain="security")
        self.assertTrue(any(s["name"] == "api-auditor" for s in sec["skills"]))
        # Compact discovery must NOT include full SKILL.md body
        self.assertNotIn("Run `scripts/check.py`", json.dumps(sec))

    def test_dynamic_skill_loading_and_path_traversal_guard(self):
        self.gw.sync(force=True)
        meta = self.gw.get_skill_metadata("skill::plugin:obsidian/json-canvas")
        self.assertEqual(meta["status"], "FOUND")
        self.assertIn("references/spec.md", meta["skill"]["additional_files"])
        self.assertNotIn("Plugin instructions for canvas", json.dumps(meta))

        loaded = self.gw.load_skill(
            "skill::plugin:obsidian/json-canvas",
            resolve_dependencies=True,
            include_resources=["references/spec.md"],
        )
        self.assertEqual(loaded["status"], "LOADED")
        self.assertIn("Plugin instructions for canvas", loaded["instructions"])
        self.assertEqual(loaded["resources"]["references/spec.md"], "JSON Canvas 1.0 specification.")
        dep_names = [d["target"] for d in loaded["dependencies"]["mandatory"]]
        self.assertIn("obsidian-markdown", dep_names)

        # Path traversal attempt must be rejected
        blocked = self.gw.load_skill(
            "skill::plugin:obsidian/json-canvas",
            include_resources=["../../plugin.json"],
        )
        self.assertIn("../../plugin.json", blocked["blocked_resources"])
        self.assertNotIn("../../plugin.json", blocked["resources"])

    def test_dependency_graph_missing_and_cycle_detection(self):
        self.gw.sync(force=True)
        graph = self.gw.get_dependencies("skill::cold/cycle-a", depth=3)
        self.assertEqual(graph["status"], "FOUND")
        self.assertIn("ghost-missing-skill", graph["missing_dependencies"])
        self.assertTrue(len(graph["cycles"]) >= 1)
        self.assertIn("mcp_fastsh_run", graph["required_mcp_tools"])

        canvas_graph = self.gw.get_dependencies("skill::cold/json-canvas", depth=2)
        self.assertIn("mermaid-diagrams", [e["target"] for e in canvas_graph["alternatives"]])
        self.assertIn("legacy-canvas", [e["target"] for e in canvas_graph["incompatibilities"]])


if __name__ == "__main__":
    unittest.main()
