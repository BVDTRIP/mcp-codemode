"""Focused regression tests for all 9 Final Whole-Branch Review findings."""
from __future__ import annotations

import hashlib
import json
import os
import sqlite3
import tempfile
import time
import unittest
from collections import OrderedDict
from pathlib import Path
from unittest.mock import patch

import engine.active_to_cold_migrator as migrator
import engine.inventory as inventory_mod
import engine.mcp_server as mcp_srv
from engine.registry import Registry
from engine.resource_safety import check_resource_path_policy, safe_read_resource
from engine.skill_gateway import SkillGateway
from engine.wiki_index import WikiIndex


class Finding1WindowsSecretBypassAndPluginDetailsTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.base = Path(self._tmp.name)
        self.vault = self.base / "vault"
        (self.vault / "output").mkdir(parents=True)
        self.plugins_root = self.base / "plugins"
        self.cold_root = self.base / "cold-skills"
        self.plugins_root.mkdir()
        self.cold_root.mkdir()

        self.skill_dir = self.cold_root / "sec-skill"
        (self.skill_dir / "references").mkdir(parents=True)
        (self.skill_dir / "SKILL.md").write_text("---\nname: sec-skill\ndescription: test\n---\n", encoding="utf-8")
        (self.skill_dir / "references" / "guide.md").write_text("Safe guide.", encoding="utf-8")
        (self.skill_dir / "references" / "credentials.json").write_text('{"k":"v"}', encoding="utf-8")
        (self.skill_dir / "references" / "token.json").write_text('{"tok":"v"}', encoding="utf-8")
        (self.skill_dir / "references" / "secret.pem").write_text("KEY", encoding="utf-8")
        (self.skill_dir / "references" / ".env").write_text("A=1", encoding="utf-8")

        self.pdir = self.plugins_root / "my-plug"
        (self.pdir / "rules").mkdir(parents=True)
        (self.pdir / "assets").mkdir(parents=True)
        (self.pdir / ".git").mkdir(parents=True)
        (self.pdir / "plugin.json").write_text(
            json.dumps({"name": "my-plug", "version": "1.0.0", "description": "Test plugin"}),
            encoding="utf-8",
        )
        (self.pdir / "rules" / "AGENTS.md").write_text("Plugin rules ok.", encoding="utf-8")
        (self.pdir / ".env").write_text("SECRET=1", encoding="utf-8")
        (self.pdir / "token.json").write_text('{"access":"secret"}', encoding="utf-8")
        (self.pdir / "assets" / "icon.png").write_bytes(b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR")
        (self.pdir / ".git" / "config").write_text("[core]\n", encoding="utf-8")

        self.gw = SkillGateway(
            self.vault,
            plugin_roots=[("antigravity_plugins", self.plugins_root)],
            skill_roots=[("cold", self.cold_root)],
        )
        self.gw.sync(force=True)

    def tearDown(self):
        mcp_srv._invalidate_runtime_caches(self.vault)
        self.gw.close()
        self._tmp.cleanup()

    def test_trailing_dot_space_and_token_json_blocked(self):
        for bad_parts in (
            ("references", "token.json"),
            ("references", "credentials.json."),
            ("references", "credentials.json "),
            ("references", ".env."),
            ("references", "secret.pem."),
            ("references", "token.json. "),
            ("references.", "guide.md"),
            ("references ", "guide.md"),
        ):
            self.assertIsNotNone(check_resource_path_policy(bad_parts), f"Expected {bad_parts!r} blocked")

        for bad_rel in (
            "references/token.json",
            "references/credentials.json.",
            "references/.env.",
            "references/secret.pem.",
            "references./guide.md",
        ):
            res = safe_read_resource(self.skill_dir, bad_rel)
            self.assertFalse(res.ok, f"Expected safe_read_resource to block {bad_rel!r}")

    def test_plugin_details_uses_safe_read_resource(self):
        ok = self.gw.get_plugin_details("my-plug", include_instructions=True, resource_path="rules/AGENTS.md")
        self.assertEqual(ok["loaded_resource"]["content"], "Plugin rules ok.")

        for blocked in (".env", "token.json", "token.json.", "assets/icon.png", ".git/config", "../outside.txt"):
            res = self.gw.get_plugin_details("my-plug", include_instructions=True, resource_path=blocked)
            self.assertIn("error", res["loaded_resource"], f"Expected {blocked!r} blocked in get_plugin_details")
            self.assertNotIn("content", res["loaded_resource"])


class Finding2CrossVolumeBackupPreservesSourceTests(unittest.TestCase):
    def test_skipped_files_raise_and_preserve_source(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            src = base / "src_skill"
            dst = base / "backup_dst"
            src.mkdir()
            (src / "SKILL.md").write_text("important", encoding="utf-8")

            def fake_copy(s, d):
                d.mkdir(parents=True, exist_ok=True)
                (d / "partial.txt").write_text("partial", encoding="utf-8")
                return [f"{s / 'locked.bin'}: PermissionError"]

            with (
                patch("engine.active_to_cold_migrator.os.rename", side_effect=OSError(18, "cross-device")),
                patch("engine.active_to_cold_migrator._copy_tree_resilient", side_effect=fake_copy),
            ):
                with self.assertRaises(RuntimeError) as ctx:
                    migrator._move_or_copy_to_backup(src, dst)

            self.assertIn("locked.bin", str(ctx.exception))
            self.assertTrue((src / "SKILL.md").is_file(), "Source directory must NOT be deleted when copy skipped files")
            self.assertFalse(dst.exists(), "Partial backup destination should be cleaned up")


class Finding3UnifiedSearchColdActiveFlagTests(unittest.TestCase):
    def test_search_skills_unified_sets_is_active_in_prompt_and_client_tier(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            vault = base / "vault"
            (vault / "output").mkdir(parents=True)
            plugins_root = base / "plugins"
            cold_root = base / "cold"
            (plugins_root / "plug-a" / "skills" / "alpha-plug").mkdir(parents=True)
            (plugins_root / "plug-a" / "plugin.json").write_text(
                json.dumps({"name": "plug-a", "version": "1.0.0", "description": "plug"}),
                encoding="utf-8",
            )
            (plugins_root / "plug-a" / "skills" / "alpha-plug" / "SKILL.md").write_text(
                "---\nname: alpha-plug\ndescription: Python testing workflow tool.\n---\n",
                encoding="utf-8",
            )
            (cold_root / "alpha-cold").mkdir(parents=True)
            (cold_root / "alpha-cold" / "SKILL.md").write_text(
                "---\nname: alpha-cold\ndescription: Python testing workflow tool.\n---\n",
                encoding="utf-8",
            )

            gw = SkillGateway(
                vault,
                plugin_roots=[("antigravity_plugins", plugins_root)],
                skill_roots=[("cold", cold_root)],
            )
            try:
                gw.sync(force=True)
                captured = []
                orig_rerank = __import__("engine.skill_gateway", fromlist=["rerank_candidates"]).rerank_candidates

                def spy_rerank(ctx, inputs):
                    captured.extend(inputs)
                    return orig_rerank(ctx, inputs)

                with patch("engine.skill_gateway.rerank_candidates", side_effect=spy_rerank):
                    gw.search_skills_unified("python testing workflow")

                by_name = {item["name"]: item for item in captured}
                self.assertIn("alpha-cold", by_name)
                self.assertIn("alpha-plug", by_name)
                self.assertFalse(by_name["alpha-cold"]["is_active_in_prompt"])
                self.assertEqual(by_name["alpha-cold"]["client_tier"], 3)
                self.assertTrue(by_name["alpha-plug"]["is_active_in_prompt"])
                self.assertEqual(by_name["alpha-plug"]["client_tier"], 1)
            finally:
                gw.close()


class Finding4And5ResourceSubdirAllowlistAndReadSkillRootsTests(unittest.TestCase):
    def test_allowed_subdirs_enforced_in_read_skill_resource(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            skill_dir = base / "my-skill"
            (skill_dir / "references").mkdir(parents=True)
            (skill_dir / "private").mkdir(parents=True)
            (skill_dir / "SKILL.md").write_text("---\nname: my-skill\ndescription: d\n---\n", encoding="utf-8")
            (skill_dir / "references" / "doc.md").write_text("ok doc", encoding="utf-8")
            (skill_dir / "private" / "internal.txt").write_text("nope", encoding="utf-8")

            fake_match = {"path": str(skill_dir / "SKILL.md"), "name": "my-skill", "source": "cold"}
            with patch("engine.mcp_server._resolve_skill_entry", return_value=(fake_match, "skill::cold/my-skill", None)), \
                 patch("engine.mcp_server._authorized_skill_roots", return_value=[base.resolve()]):
                ok = mcp_srv.read_skill_resource("my-skill", "references/doc.md")
                self.assertFalse(ok.is_error)
                bad_root = mcp_srv.read_skill_resource("my-skill", "SKILL.md")
                self.assertTrue(bad_root.is_error)
                bad_sub = mcp_srv.read_skill_resource("my-skill", "private/internal.txt")
                self.assertTrue(bad_sub.is_error)

    def test_read_skill_blocks_path_outside_authorized_roots(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            outside_skill = base / "unauthorized" / "evil" / "SKILL.md"
            outside_skill.parent.mkdir(parents=True)
            outside_skill.write_text("---\nname: evil\ndescription: outside\n---\nSECRET", encoding="utf-8")

            authorized_root = base / "authorized"
            authorized_root.mkdir()
            good_skill = authorized_root / "good" / "SKILL.md"
            good_skill.parent.mkdir(parents=True)
            good_skill.write_text("---\nname: good\ndescription: inside\n---\nHELLO", encoding="utf-8")

            with (
                patch("engine.inventory.ROOTS", [("cold", authorized_root)]),
                patch("engine.inventory.OTHER_RUNTIME_ROOTS", []),
                patch.object(mcp_srv, "VAULT", base / "vault"),
            ):
                fake_evil = {"path": str(outside_skill), "name": "evil", "source": "cold"}
                with patch("engine.mcp_server._resolve_skill_entry", return_value=(fake_evil, "skill::cold/evil", None)):
                    res_evil = mcp_srv.read_skill("evil")
                self.assertTrue(res_evil.is_error)
                self.assertIn("outside authorized roots", res_evil.content[0].text.lower())

                fake_good = {"path": str(good_skill), "name": "good", "source": "cold"}
                with patch("engine.mcp_server._resolve_skill_entry", return_value=(fake_good, "skill::cold/good", None)):
                    res_good = mcp_srv.read_skill("good")
                self.assertFalse(res_good.is_error)
                self.assertIn("HELLO", res_good.content[0].text)
                mcp_srv._invalidate_runtime_caches(base / "vault")


class Finding6ReceiptStalenessAndFilteredFlowTests(unittest.TestCase):
    def setUp(self):
        self._prev_tel = os.environ.get("CAPABILITY_WIKI_NO_TELEMETRY")
        self._prev_client = os.environ.get("ACW_CLIENT")
        os.environ.pop("CAPABILITY_WIKI_NO_TELEMETRY", None)
        os.environ["ACW_CLIENT"] = "antigravity"
        self._tmp = tempfile.TemporaryDirectory()
        self.base = Path(self._tmp.name)
        self.vault = self.base / "vault"
        (self.vault / "output").mkdir(parents=True)
        self.plugins_root = self.base / "plugins"
        self.cold_root = self.base / "cold-skills"
        self.plugins_root.mkdir()
        self.cold_root.mkdir()

        pdir = self.plugins_root / "trusted-plug"
        (pdir / "skills" / "demo-plug").mkdir(parents=True)
        (pdir / "plugin.json").write_text(
            json.dumps({"name": "trusted-plug", "version": "1.0.0", "description": "Trusted plugin"}),
            encoding="utf-8",
        )
        self.skill_path = pdir / "skills" / "demo-plug" / "SKILL.md"
        self.skill_path.write_text(
            "---\nname: demo-plug\ndescription: Unique zeta workflow plugin skill.\n---\n# Demo Plug\n",
            encoding="utf-8",
        )
        reg = Registry(self.vault / "output" / "inventory.sqlite")
        reg.scan([("antigravity_plugins", self.plugins_root)])
        reg.close()

        self.gw = SkillGateway(
            self.vault,
            plugin_roots=[("antigravity_plugins", self.plugins_root)],
            skill_roots=[("cold", self.cold_root)],
        )
        self.gw.sync(force=True)

    def tearDown(self):
        mcp_srv._invalidate_runtime_caches(self.vault)
        self.gw.close()
        self._tmp.cleanup()
        if self._prev_tel is None:
            os.environ.pop("CAPABILITY_WIKI_NO_TELEMETRY", None)
        else:
            os.environ["CAPABILITY_WIKI_NO_TELEMETRY"] = self._prev_tel
        if self._prev_client is None:
            os.environ.pop("ACW_CLIENT", None)
        else:
            os.environ["ACW_CLIENT"] = self._prev_client

    def test_correlate_feedback_reloads_sqlite_when_in_memory_receipt_is_stale(self):
        cid = "skill::antigravity_plugins/demo-plug"
        rev = "sha256:" + hashlib.sha256(self.skill_path.read_bytes()).hexdigest()
        now = time.time()
        t1 = "task_old_in_mem"
        t2 = "task_new_in_sqlite"

        with (
            patch.object(mcp_srv, "VAULT", self.vault),
            patch.object(mcp_srv, "_READ_RECEIPTS", OrderedDict()),
            patch.object(mcp_srv, "_TASK_RECEIPTS", OrderedDict()),
            patch("engine.inventory.ROOTS", [("antigravity_plugins", self.plugins_root)]),
            patch.object(mcp_srv, "ensure_fresh_inventory", lambda _: None),
        ):
            # Populate stale in-memory state with only T1
            mcp_srv._TASK_RECEIPTS[t1] = {
                "task": "old task",
                "context": "",
                "client": "antigravity",
                "canonical_ids": {cid},
                "seen_at": now,
            }
            mcp_srv._READ_RECEIPTS[cid] = {
                "canonical_id": cid,
                "client": "antigravity",
                "skill": "demo-plug",
                "tier": "antigravity_plugins",
                "path": str(self.skill_path.resolve()),
                "source_revision": rev,
                "task_ids": {t1},
                "read_at": now - 10,
            }

            # Sibling process writes T2 to SQLite
            conn = mcp_srv._open_receipts_db(self.vault)
            try:
                conn.execute(
                    "INSERT INTO task_receipts (task_id, client, task, context, canonical_ids, recorded_at) VALUES (?, ?, ?, ?, ?, ?)",
                    (t2, "antigravity", "new sibling task", "ctx", json.dumps([cid]), now),
                )
                conn.execute(
                    "INSERT INTO read_receipts (canonical_id, client, skill, tier, path, source_revision, task_ids, recorded_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                    (cid, "antigravity", "demo-plug", "antigravity_plugins", str(self.skill_path.resolve()), rev, json.dumps([t1, t2]), now),
                )
                conn.commit()
            finally:
                conn.close()

            fb = mcp_srv.record_skill_feedback("demo-plug", "useful", task="new sibling task", context="ctx")
            self.assertEqual(fb["signal_origin"], "agent_explicit")
            self.assertEqual(fb["task_id"], t2)

    def test_filtered_search_load_skill_and_feedback_correlate_cleanly(self):
        with (
            patch.object(mcp_srv, "VAULT", self.vault),
            patch.object(mcp_srv, "_READ_RECEIPTS", OrderedDict()),
            patch.object(mcp_srv, "_TASK_RECEIPTS", OrderedDict()),
            patch.object(mcp_srv, "_get_skill_gateway", return_value=self.gw),
            patch("engine.inventory.ROOTS", [("antigravity_plugins", self.plugins_root)]),
            patch.object(mcp_srv, "ensure_fresh_inventory", lambda _: None),
        ):
            search_res = mcp_srv.search_skills(query="zeta workflow", plugin="trusted-plug")
            self.assertFalse(search_res.is_error)
            load_res = mcp_srv.load_skill("skill::plugin:trusted-plug/demo-plug", resolve_dependencies=False)
            self.assertFalse(load_res.is_error)
            fb = mcp_srv.record_skill_feedback("demo-plug", "useful", task="zeta workflow")
            self.assertEqual(fb["signal_origin"], "agent_explicit")
            self.assertTrue(fb["task_id"])
            self.assertTrue(fb["source_revision"])


class Finding7WikiIndexGenerationGatewayStampTests(unittest.TestCase):
    def test_wiki_index_generation_tracks_skill_gateway_sqlite_and_wal(self):
        with tempfile.TemporaryDirectory() as tmp:
            vault = Path(tmp)
            output = vault / "output"
            output.mkdir(parents=True)
            (output / "phase0-canonical-inventory.json").write_text(json.dumps({"items": []}), encoding="utf-8")
            reg = Registry(output / "inventory.sqlite")
            idx = WikiIndex(vault, reg)
            try:
                gen0 = idx._generation()
                gw_db = output / "skill_gateway.sqlite"
                gw_db.write_bytes(b"sqlite-v1")
                gen1 = idx._generation()
                self.assertNotEqual(gen0, gen1)

                gw_wal = output / "skill_gateway.sqlite-wal"
                gw_wal.write_bytes(b"wal-v1")
                gen2 = idx._generation()
                self.assertNotEqual(gen1, gen2)
            finally:
                idx.close()
                reg.close()


class Finding8InventoryNegativeClockSkewTests(unittest.TestCase):
    def test_future_checked_at_does_not_bypass_refresh(self):
        with tempfile.TemporaryDirectory() as tmp:
            vault = Path(tmp)
            output = vault / "output"
            output.mkdir(parents=True)
            skills_root = vault / "skills"
            (skills_root / "s1").mkdir(parents=True)
            (skills_root / "s1" / "SKILL.md").write_text("---\nname: s1\ndescription: d\n---\n", encoding="utf-8")

            roots = [("cold", skills_root)]
            res1 = inventory_mod.ensure_fresh_inventory(vault, roots=roots, catalogs=[], force=True)
            self.assertTrue(res1["refreshed"])

            fp_path = output / "inventory-fingerprint.json"
            fp_data = json.loads(fp_path.read_text(encoding="utf-8"))
            fp_data["checked_at"] = time.time() + 3600.0
            fp_path.write_text(json.dumps(fp_data), encoding="utf-8")

            res2 = inventory_mod.ensure_fresh_inventory(vault, roots=roots, catalogs=[])
            self.assertNotEqual(res2["reason"], "ttl_valid")
            self.assertEqual(res2["reason"], "up_to_date")


class Finding9MigratorTransactionalAndReportingTests(unittest.TestCase):
    def test_write_manifest_atomic_retries_permission_error(self):
        with tempfile.TemporaryDirectory() as tmp:
            mpath = Path(tmp) / "manifest.json"
            real_replace = os.replace
            calls = {"n": 0}

            def flaky_replace(src, dst):
                calls["n"] += 1
                if calls["n"] < 3:
                    raise PermissionError("locked by antivirus")
                return real_replace(src, dst)

            with patch("engine.active_to_cold_migrator.os.replace", side_effect=flaky_replace):
                migrator._write_manifest_atomic(mpath, {"status": "ok"})

            self.assertEqual(calls["n"], 3)
            self.assertEqual(json.loads(mpath.read_text(encoding="utf-8"))["status"], "ok")

    def test_rollback_step1_preserves_cold_dest_on_rename_error_and_cleans_stale_staging(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            b_dir = base / "backup"
            cold_bak = b_dir / "cold" / "demo"
            cold_bak.mkdir(parents=True)
            (cold_bak / "SKILL.md").write_text("backup version", encoding="utf-8")

            cold_dest = base / "cold-skills" / "demo"
            cold_dest.mkdir(parents=True)
            (cold_dest / "SKILL.md").write_text("current version", encoding="utf-8")

            stale_staging = cold_dest.parent / f".{cold_dest.name}.rollback-{os.getpid()}"
            stale_staging.mkdir()
            (stale_staging / "stale.txt").write_text("stale", encoding="utf-8")

            mpath = b_dir / "migration_manifest.json"
            manifest = {
                "backup_dir": str(b_dir),
                "skill_plans": [{
                    "name": "demo",
                    "status": "migrated",
                    "had_preexisting_cold": True,
                    "cold_backup_rel": "cold/demo",
                    "cold_dest": str(cold_dest),
                    "all_active_copies": [],
                }],
                "active_links": [],
                "retargeted_inbound": [],
                "skills_json": {"existed": False},
            }
            mpath.write_text(json.dumps(manifest), encoding="utf-8")

            real_rename = os.rename

            def fail_second_rename(src, dst):
                if Path(src) == stale_staging and Path(dst) == cold_dest:
                    raise OSError("simulated swap failure")
                return real_rename(src, dst)

            with patch("engine.active_to_cold_migrator.os.rename", side_effect=fail_second_rename):
                with self.assertRaises(OSError):
                    migrator.rollback_migration(mpath)

            # cold_dest must still exist with its pre-rollback content (never left missing!)
            self.assertTrue((cold_dest / "SKILL.md").is_file())
            self.assertEqual((cold_dest / "SKILL.md").read_text(encoding="utf-8"), "current version")

    def test_rollback_step3_conflict_recorded_and_actual_counts_returned(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            b_dir = base / "backup"
            b_dir.mkdir()
            conflict_dir = base / "active" / "my-link"
            conflict_dir.mkdir(parents=True)
            (conflict_dir / "user.txt").write_text("keep me", encoding="utf-8")

            inbound_conflict = base / "inbound" / "ext-link"
            inbound_conflict.mkdir(parents=True)
            (inbound_conflict / "keep.txt").write_text("keep", encoding="utf-8")

            orig_tgt = base / "target"
            orig_tgt.mkdir()

            mpath = b_dir / "migration_manifest.json"
            manifest = {
                "backup_dir": str(b_dir),
                "skill_plans": [],
                "active_links": [{"link_path": str(conflict_dir), "original_target": str(orig_tgt)}],
                "retargeted_inbound": [{"link_path": str(inbound_conflict), "original_target": str(orig_tgt), "retargeted": True}],
                "skills_json": {"existed": False},
            }
            mpath.write_text(json.dumps(manifest), encoding="utf-8")

            res = migrator.rollback_migration(mpath)
            self.assertEqual(res["status"], "ROLLED_BACK")
            self.assertEqual(res["restored_active_links"], 0)
            self.assertEqual(res["restored_inbound_links"], 0)
            self.assertIn(str(conflict_dir), res["preserved_conflicts"])
            self.assertIn(str(inbound_conflict), res["preserved_conflicts"])


if __name__ == "__main__":
    unittest.main()
