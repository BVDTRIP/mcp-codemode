"""Wave 2 TDD tests: Security Gate (W2.2), Reranker & Abstention (W2.3), WAL Migrator (W2.4)."""
from __future__ import annotations

import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import engine.mcp_server as mcp_srv
from engine.active_to_cold_migrator import migrate_active_to_cold, rollback_migration
from engine.context_reranker import VERTICAL_ANCHORS, classify_task_context
from engine.registry import Registry
from engine.skill_gateway import SkillGateway
from engine.wiki_index import WikiIndex


class Wave2SecurityGateTests(unittest.TestCase):
    def setUp(self):
        self._prev_tel = os.environ.get("CAPABILITY_WIKI_NO_TELEMETRY")
        os.environ["CAPABILITY_WIKI_NO_TELEMETRY"] = "1"
        self._tmp = tempfile.TemporaryDirectory()
        self.base = Path(self._tmp.name)
        self.vault = self.base / "vault"
        (self.vault / "output").mkdir(parents=True)
        self.plugins_root = self.base / "plugins"
        self.cold_root = self.base / "cold-skills"
        self.plugins_root.mkdir()
        self.cold_root.mkdir()

        # Outside secret file for symlink escape / traversal tests
        self.outside_secret = self.base / "outside_secret.txt"
        self.outside_secret.write_text("TOP_SECRET_OUTSIDE", encoding="utf-8")

        # Cold skill with legit + dangerous files
        self.cold_skill_dir = self.cold_root / "demo-cold"
        (self.cold_skill_dir / "references").mkdir(parents=True)
        (self.cold_skill_dir / "assets").mkdir(parents=True)
        (self.cold_skill_dir / ".git").mkdir(parents=True)
        (self.cold_skill_dir / "SKILL.md").write_text(
            "---\nname: demo-cold\ndescription: Cold demo skill for security tests.\n---\n"
            "# Demo Cold\nUNIQUE_COLD_INSTRUCTION_MARKER_9911\n",
            encoding="utf-8",
        )
        (self.cold_skill_dir / "references" / "guide.md").write_text("Safe reference content.", encoding="utf-8")
        (self.cold_skill_dir / ".env").write_text("API_KEY=supersecret", encoding="utf-8")
        (self.cold_skill_dir / "references" / ".env.local").write_text("TOKEN=abc", encoding="utf-8")
        (self.cold_skill_dir / "references" / "secret.pem").write_text("-----BEGIN " + "PRIVATE KEY-----", encoding="utf-8")
        (self.cold_skill_dir / "references" / "credentials.json").write_text('{"secret":"x"}', encoding="utf-8")
        (self.cold_skill_dir / "references" / "id_rsa").write_text("ssh-key", encoding="utf-8")
        (self.cold_skill_dir / "assets" / "logo.png").write_bytes(b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR")
        (self.cold_skill_dir / ".git" / "config").write_text("[core]\n\trepositoryformatversion = 0\n", encoding="utf-8")

        # Attempt to create an escaping symlink (best-effort on Windows if privilege allows; fallback tested too)
        self.symlink_created = False
        try:
            os.symlink(self.outside_secret, self.cold_skill_dir / "references" / "escape_link.txt")
            self.symlink_created = True
        except OSError:
            pass

        # Trusted plugin skill
        pdir = self.plugins_root / "trusted-plug"
        (pdir / "skills" / "demo-plug" / "references").mkdir(parents=True)
        (pdir / "plugin.json").write_text(
            json.dumps({"name": "trusted-plug", "version": "1.0.0", "description": "Trusted plugin"}),
            encoding="utf-8",
        )
        (pdir / "skills" / "demo-plug" / "SKILL.md").write_text(
            "---\nname: demo-plug\ndescription: Trusted plugin skill.\n---\n"
            "# Demo Plug\nUNIQUE_PLUGIN_INSTRUCTION_MARKER_7722\n",
            encoding="utf-8",
        )
        (pdir / "skills" / "demo-plug" / "references" / "doc.md").write_text("Plugin doc.", encoding="utf-8")

        self.gw = SkillGateway(
            self.vault,
            plugin_roots=[("antigravity_plugins", self.plugins_root)],
            skill_roots=[("cold", self.cold_root)],
        )
        self.gw.sync(force=True)

    def tearDown(self):
        self.gw.close()
        self._tmp.cleanup()
        if self._prev_tel is None:
            os.environ.pop("CAPABILITY_WIKI_NO_TELEMETRY", None)
        else:
            os.environ["CAPABILITY_WIKI_NO_TELEMETRY"] = self._prev_tel

    def test_safe_read_resource_blocks_secrets_binaries_traversal_and_hidden_dirs(self):
        from engine.resource_safety import safe_read_resource

        # Allowed safe file
        ok = safe_read_resource(self.cold_skill_dir, "references/guide.md")
        self.assertTrue(ok.ok)
        self.assertEqual(ok.text, "Safe reference content.")

        blocked_paths = [
            ".env",
            "references/.env.local",
            "references/secret.pem",
            "references/credentials.json",
            "references/id_rsa",
            "assets/logo.png",
            "../outside_secret.txt",
            ".git/config",
        ]
        if self.symlink_created:
            blocked_paths.append("references/escape_link.txt")

        for rel in blocked_paths:
            res = safe_read_resource(self.cold_skill_dir, rel)
            self.assertFalse(res.ok, f"Expected {rel!r} to be blocked by safe_read_resource()")

    def test_mcp_read_skill_resource_and_gateway_load_skill_enforce_security_gate(self):
        dangerous = [
            ".env",
            "references/secret.pem",
            "references/credentials.json",
            "assets/logo.png",
            "../outside_secret.txt",
            ".git/config",
        ]
        if self.symlink_created:
            dangerous.append("references/escape_link.txt")

        # 1. SkillGateway.load_skill
        loaded = self.gw.load_skill(
            "skill::cold/demo-cold",
            resolve_dependencies=False,
            include_resources=["references/guide.md"] + dangerous,
        )
        self.assertEqual(loaded["status"], "LOADED")
        self.assertIn("references/guide.md", loaded["resources"])
        for rel in dangerous:
            self.assertNotIn(rel, loaded["resources"], f"load_skill leaked {rel!r}")
            self.assertIn(rel, loaded["blocked_resources"], f"load_skill did not record blocked {rel!r}")

        # 2. mcp_server.read_skill_resource
        fake_match = {"path": str(self.cold_skill_dir / "SKILL.md"), "name": "demo-cold", "source": "cold"}
        with patch("engine.mcp_server._resolve_skill_entry", return_value=(fake_match, "skill::cold/demo-cold", None)), \
             patch("engine.mcp_server._authorized_skill_roots", return_value=[self.cold_root.resolve()]):
            ok_res = mcp_srv.read_skill_resource("demo-cold", "references/guide.md")
            self.assertFalse(ok_res.is_error)
            for rel in dangerous:
                bad_res = mcp_srv.read_skill_resource("demo-cold", rel)
                self.assertTrue(bad_res.is_error, f"read_skill_resource allowed {rel!r}")

    def test_untrusted_cold_banner_and_no_duplicated_instructions_in_load_skill(self):
        # 1. read_skill on cold skill includes untrusted_cold trust framing
        fake_cold = {"path": str(self.cold_skill_dir / "SKILL.md"), "name": "demo-cold", "source": "cold"}
        with (
            patch("engine.mcp_server._resolve_skill_entry", return_value=(fake_cold, "skill::cold/demo-cold", None)),
            patch("engine.inventory.ROOTS", [("cold", self.cold_root)]),
        ):
            r_cold = mcp_srv.read_skill("demo-cold")
        self.assertFalse(r_cold.is_error)
        self.assertIn("untrusted_cold", r_cold.content[0].text)
        self.assertEqual(r_cold.structuredContent.get("trust"), "untrusted_cold")

        # 2. load_skill via MCP on cold skill: has untrusted_cold framing AND does NOT duplicate instructions verbatim
        with patch.object(mcp_srv, "_get_skill_gateway", return_value=self.gw):
            l_cold = mcp_srv.load_skill("skill::cold/demo-cold", resolve_dependencies=False)
            l_plug = mcp_srv.load_skill("skill::plugin:trusted-plug/demo-plug", resolve_dependencies=False)

        self.assertFalse(l_cold.is_error)
        self.assertIn("untrusted_cold", l_cold.content[0].text)
        self.assertEqual(l_cold.structuredContent.get("trust"), "untrusted_cold")
        self.assertIn("UNIQUE_COLD_INSTRUCTION_MARKER_9911", l_cold.structuredContent["instructions"])
        self.assertNotIn(
            "UNIQUE_COLD_INSTRUCTION_MARKER_9911",
            l_cold.content[0].text,
            "load_skill must not duplicate full instructions verbatim in TextContent",
        )

        # Trusted plugin skill does NOT get untrusted_cold banner
        self.assertFalse(l_plug.is_error)
        self.assertNotIn("untrusted_cold", l_plug.content[0].text)
        self.assertIn("UNIQUE_PLUGIN_INSTRUCTION_MARKER_7722", l_plug.structuredContent["instructions"])
        self.assertNotIn("UNIQUE_PLUGIN_INSTRUCTION_MARKER_7722", l_plug.content[0].text)


class Wave2RerankerAndAbstentionTests(unittest.TestCase):
    def test_vertical_anchors_word_boundary_no_substring_false_positives(self):
        # False-positive traps
        ctx_wrap = classify_task_context("python wrapper graph library")
        self.assertNotIn("rap", ctx_wrap.mentioned_anchors)

        ctx_curious = classify_task_context("various curious issues in backend")
        self.assertNotIn("ios", ctx_curious.mentioned_anchors)

        # True positives must still trigger
        ctx_rap = classify_task_context("write rap lyrics and rhyme scheme")
        self.assertIn("rap", ctx_rap.mentioned_anchors)
        self.assertIn("lyrics", ctx_rap.mentioned_anchors)

        ctx_ios = classify_task_context("build ios swift mobile app")
        self.assertIn("ios", ctx_ios.mentioned_anchors)

        # Sanity: obsidian is present in VERTICAL_ANCHORS
        self.assertIn("obsidian", VERTICAL_ANCHORS)

    def test_wiki_index_abstains_on_off_domain_and_gibberish_queries(self):
        import hashlib
        import yaml

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            skills_root = root / "skills"
            cards_dir = root / "wiki" / "entities" / "capabilities"
            (root / "output").mkdir(parents=True)
            cards_dir.mkdir(parents=True)

            specs = [
                (
                    "obsidian-markdown",
                    "Author Obsidian Flavored Markdown notes with wikilinks, callouts, and YAML frontmatter.",
                    ["obsidian", "docs", "markdown"],
                    ["wikilink", "obsidian-notes"],
                    "Use [[wikilinks]] and frontmatter blocks in Obsidian notes.\n\n## Examples\noldexample\n",
                ),
                (
                    "script-helper",
                    "Generate short video scripts for reels and clips.",
                    ["video", "media"],
                    ["reel-script"],
                    "Example prompt: ricetta della nonna o storia breve per un reel.\n",
                ),
                (
                    "gridcraft",
                    "Spreadsheet analysis, formulas, tabular data and charts.",
                    ["data", "spreadsheets"],
                    ["gridcraft", "2026"],
                    "Updated for 2026 tabular workflows and calendario fiscale.\n",
                ),
                (
                    "python-testing-patterns",
                    "Implement pytest fixtures, mocking, and red green refactor TDD workflows in Python.",
                    ["python", "testing"],
                    ["pytest-tdd"],
                    "Write isolated pytest unit tests with TemporaryDirectory.\n",
                ),
            ]

            inv_items = []
            for name, desc, domains, aliases, body in specs:
                sp = skills_root / name / "SKILL.md"
                sp.parent.mkdir(parents=True, exist_ok=True)
                sp.write_text(f"---\nname: {name}\ndescription: {desc}\n---\n{body}", encoding="utf-8")
                digest = hashlib.sha256(sp.read_bytes()).hexdigest()
                cid = f"skill::{name}"
                inv_items.append({
                    "canonical_id": cid,
                    "kind": "skill",
                    "key": name,
                    "name": name,
                    "namespace": "local",
                    "source_path": str(sp),
                    "digest": digest,
                    "aliases": aliases,
                })
                fm = {
                    "title": name,
                    "capability": name,
                    "registry_id": cid,
                    "canonical_id": cid,
                    "kind": "skill",
                    "namespace": "local",
                    "source_path": str(sp),
                    "source_revision": digest,
                    "summary": desc,
                    "domains": domains,
                    "aliases": aliases,
                }
                (cards_dir / f"{name}.md").write_text(
                    "---\n" + yaml.safe_dump(fm, sort_keys=False) + "---\n" + body,
                    encoding="utf-8",
                )

            (root / "output" / "phase0-canonical-inventory.json").write_text(
                json.dumps({"items": inv_items}),
                encoding="utf-8",
            )

            reg = Registry(root / "output" / "inventory.sqlite")
            try:
                reg.scan([("local", skills_root)])
                with patch("engine.wiki_index.ROOTS", [("local", skills_root)]):
                    idx = WikiIndex(root, reg)
                    idx.ensure()
                    try:
                        off_domain = [
                            "zxqvbnm plokijuhy",
                            "ricetta lasagne alla bolognese della nonna",
                            "meteo domani a timbuctu",
                            "Spiega come un calendario segna gli anni bisestili.",
                            "quanti abitanti ha il molise nel 2026",
                            "come si potano le rose in autunno",
                        ]
                        for q in off_domain:
                            hits = idx.search(q.split(), 5, query=q)
                            self.assertEqual(
                                hits,
                                [],
                                f"Expected abstention for off-domain query: {q!r}, got {[h['name'] for h in hits]}",
                            )

                        # Real technical query still returns strong hits
                        real_hits = idx.search(
                            ["obsidian", "markdown", "wikilink"],
                            5,
                            query="formatta note obsidian con wikilink",
                        )
                        self.assertTrue(len(real_hits) >= 1)
                        self.assertIn("obsidian-markdown", [h["name"] for h in real_hits])

                        # Single-token exact lookup still succeeds
                        single_hits = idx.search(["oldexample"], 5)
                        self.assertEqual([h["canonical_id"] for h in single_hits], ["skill::obsidian-markdown"])
                    finally:
                        idx.close()
            finally:
                reg.close()


class Wave2TransactionalMigratorTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.base = Path(self._tmp.name)
        self.active = self.base / "active_skills"
        self.cold = self.base / "cold_skills"
        self.backup = self.base / "backup_vault"
        self.skills_json = self.base / "skills.json"
        self.active.mkdir()
        self.cold.mkdir()
        self.skills_json.write_text(json.dumps({"entries": [{"path": "plugins"}, {"path": "skills"}]}), encoding="utf-8")

        for sname in ("alpha-skill", "beta-skill"):
            sdir = self.active / sname
            sdir.mkdir()
            (sdir / "SKILL.md").write_text(f"---\nname: {sname}\ndescription: {sname} desc\n---\n# {sname}\n", encoding="utf-8")
            (sdir / "notes.txt").write_text(f"payload-{sname}", encoding="utf-8")

    def tearDown(self):
        self._tmp.cleanup()

    def test_write_ahead_manifest_survives_mid_flight_crash_and_rolls_back(self):
        import engine.active_to_cold_migrator as mig

        real_copy = mig._copy_tree_resilient
        call_count = {"n": 0}

        def crashing_copy(src: Path, dst: Path):
            call_count["n"] += 1
            if call_count["n"] == 2:
                raise RuntimeError("Simulated mid-flight crash on second skill")
            return real_copy(src, dst)

        with patch.object(mig, "_copy_tree_resilient", side_effect=crashing_copy):
            with self.assertRaises(RuntimeError):
                migrate_active_to_cold(
                    active_roots=[("gemini_config_skills", self.active)],
                    cold_root=self.cold,
                    backup_dir=self.backup,
                    inbound_roots=[],
                    skills_json_path=self.skills_json,
                    dry_run=False,
                )

        # Write-ahead manifest MUST already exist on disk despite the crash!
        manifest_path = self.backup / "migration_manifest.json"
        self.assertTrue(manifest_path.is_file(), "Write-ahead manifest must exist after mid-flight crash")
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        self.assertEqual(manifest.get("status"), "failed")
        statuses = {p["name"]: p.get("status") for p in manifest["skill_plans"]}
        self.assertEqual(statuses["alpha-skill"], "migrated")
        self.assertEqual(statuses["beta-skill"], "failed")

        # Rollback from the write-ahead manifest restores BOTH skills without data loss
        rb = rollback_migration(manifest_path, dry_run=False)
        self.assertEqual(rb["status"], "ROLLED_BACK")
        self.assertEqual((self.active / "alpha-skill" / "notes.txt").read_text(encoding="utf-8"), "payload-alpha-skill")
        self.assertEqual((self.active / "beta-skill" / "notes.txt").read_text(encoding="utf-8"), "payload-beta-skill")

    def test_rollback_is_non_destructive_for_backups_and_preexisting_user_data(self):
        res = migrate_active_to_cold(
            active_roots=[("gemini_config_skills", self.active)],
            cold_root=self.cold,
            backup_dir=self.backup,
            inbound_roots=[],
            skills_json_path=self.skills_json,
            dry_run=False,
        )
        manifest_path = Path(res["manifest_path"])

        # Simulate user creating new non-link data at alpha-skill path after migration
        user_dir = self.active / "alpha-skill"
        user_dir.mkdir(parents=True)
        (user_dir / "user_important.txt").write_text("DO_NOT_DELETE_USER_DATA", encoding="utf-8")

        rb = rollback_migration(manifest_path, dry_run=False)
        self.assertEqual(rb["status"], "ROLLED_BACK")

        # 1. Pre-existing non-link user data at active path MUST NOT be destroyed
        self.assertTrue((user_dir / "user_important.txt").is_file())
        self.assertEqual((user_dir / "user_important.txt").read_text(encoding="utf-8"), "DO_NOT_DELETE_USER_DATA")

        # 2. beta-skill (no conflict) WAS restored
        self.assertEqual((self.active / "beta-skill" / "notes.txt").read_text(encoding="utf-8"), "payload-beta-skill")

        # 3. Backup snapshots MUST remain intact (non-destructive copy, not moved away)
        self.assertTrue((self.backup / "active_physical" / "gemini_config_skills" / "beta-skill" / "notes.txt").is_file())
        self.assertTrue((self.backup / "active_physical" / "gemini_config_skills" / "alpha-skill" / "notes.txt").is_file())


if __name__ == "__main__":
    unittest.main()
