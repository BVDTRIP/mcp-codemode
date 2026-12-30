"""TDD tests for reversible Active -> Cold migration and byte-exact rollback."""
from __future__ import annotations

import hashlib
import json
import os
import subprocess
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory

from engine.active_to_cold_migrator import migrate_active_to_cold, rollback_migration


def _mk_junction(link: Path, target: Path) -> None:
    subprocess.run(
        ["cmd.exe", "/c", "mklink", "/J", str(link), str(target)],
        check=True,
        capture_output=True,
        text=True,
    )


def _snapshot_tree(root: Path) -> dict[str, str]:
    """Capture exact layout (files + junctions) for byte-exact rollback verification."""
    snap: dict[str, str] = {}
    if not root.exists():
        return snap
    for item in sorted(root.iterdir(), key=lambda p: p.name):
        if item.is_junction() or item.is_symlink():
            snap[f"LINK:{item.name}"] = str(item.resolve())
        elif item.is_file():
            snap[f"FILE:{item.name}"] = hashlib.sha256(item.read_bytes()).hexdigest()
        elif item.is_dir():
            for sub in sorted(item.rglob("*")):
                if sub.is_file():
                    rel = sub.relative_to(root).as_posix()
                    snap[f"FILE:{rel}"] = hashlib.sha256(sub.read_bytes()).hexdigest()
    return snap


class ActiveToColdMigratorTests(unittest.TestCase):
    def setUp(self):
        self._tmp = TemporaryDirectory()
        self.base = Path(self._tmp.name)
        self.active_a = self.base / "gemini_config_skills"
        self.active_b = self.base / "agents_skills"
        self.cold = self.base / "cold-skills"
        self.opencode = self.base / "opencode_skills"
        self.backup = self.base / "backup_vault"
        self.skills_json = self.base / "skills.json"

        for d in (self.active_a, self.active_b, self.cold, self.opencode):
            d.mkdir(parents=True)

        # 1. Brand-new physical skill in active_a + loose metadata file
        (self.active_a / "ponytail" / "references").mkdir(parents=True)
        (self.active_a / "ponytail" / "SKILL.md").write_text("---\nname: ponytail\ndescription: Lazy senior.\n---\n# Ponytail", encoding="utf-8")
        (self.active_a / "ponytail" / "references" / "notes.md").write_text("YAGNI", encoding="utf-8")
        (self.active_a / "toolbox-registry.json").write_text('{"version":1}', encoding="utf-8")
        _mk_junction(self.active_a / "_cold", self.cold)

        # 2. Diverged skill across active_a, active_b, AND cold (must preserve active winner + non-overlapping accessory files + archive superseded snapshots)
        (self.active_a / "memoria" / "scripts").mkdir(parents=True)
        (self.active_a / "memoria" / "SKILL.md").write_text("---\nname: memoria\ndescription: Rich active version.\n---\n# Rich v2 with extra rules", encoding="utf-8")
        (self.active_a / "memoria" / "scripts" / "active_only.py").write_text("print('active')", encoding="utf-8")

        (self.active_b / "memoria").mkdir(parents=True)
        (self.active_b / "memoria" / "SKILL.md").write_text("---\nname: memoria\ndescription: Short older copy.\n---\n# Short", encoding="utf-8")

        (self.cold / "memoria" / "assets").mkdir(parents=True)
        (self.cold / "memoria" / "SKILL.md").write_text("---\nname: memoria\ndescription: Old cold copy.\n---\n# Cold old", encoding="utf-8")
        (self.cold / "memoria" / "assets" / "cold_only.txt").write_text("keep-me-no-loss", encoding="utf-8")

        # 3. Outbound junction in active_b pointing to active_a/ponytail, plus inbound junction from external runtime opencode
        _mk_junction(self.active_b / "ponytail", self.active_a / "ponytail")
        _mk_junction(self.opencode / "ponytail", self.active_a / "ponytail")

        # 4. skills.json declaring plugins + active skill paths
        self.skills_json.write_text(
            json.dumps({
                "entries": [
                    {"path": "plugins"},
                    {"path": "skills"},
                    {"path": str(self.active_b), "include_only": ["ponytail"]},
                ]
            }, indent=2),
            encoding="utf-8",
        )

    def tearDown(self):
        self._tmp.cleanup()

    def test_migrate_and_byte_exact_rollback(self):
        pre_a = _snapshot_tree(self.active_a)
        pre_b = _snapshot_tree(self.active_b)
        pre_cold = _snapshot_tree(self.cold)
        pre_open = _snapshot_tree(self.opencode)
        pre_sjson = self.skills_json.read_text(encoding="utf-8")

        active_roots = [("gemini_config_skills", self.active_a), ("agents_skills", self.active_b)]
        inbound_roots = [("opencode_skills", self.opencode)]

        # Step 1: Dry-run makes zero filesystem mutations
        dry = migrate_active_to_cold(
            active_roots=active_roots,
            cold_root=self.cold,
            backup_dir=self.backup,
            inbound_roots=inbound_roots,
            skills_json_path=self.skills_json,
            dry_run=True,
        )
        self.assertTrue(dry["dry_run"])
        self.assertEqual(_snapshot_tree(self.active_a), pre_a)

        # Step 2: Live migration moves all standalone skills to Cold, leaves 0 skills in Active, preserves cold-only files, retargets inbound junctions, cleans skills.json
        res = migrate_active_to_cold(
            active_roots=active_roots,
            cold_root=self.cold,
            backup_dir=self.backup,
            inbound_roots=inbound_roots,
            skills_json_path=self.skills_json,
            dry_run=False,
        )
        self.assertFalse(res["dry_run"])
        manifest_path = Path(res["manifest_path"])
        self.assertTrue(manifest_path.is_file())

        # Zero skill directories remain in Active roots (loose non-skill files untouched)
        self.assertEqual(list(self.active_a.rglob("SKILL.md")), [])
        self.assertEqual(list(self.active_b.rglob("SKILL.md")), [])
        self.assertFalse((self.active_a / "_cold").exists())
        self.assertTrue((self.active_a / "toolbox-registry.json").is_file())

        # Cold has both skills with zero content loss (active winner SKILL.md + active_only.py + cold_only.txt)
        self.assertTrue((self.cold / "ponytail" / "SKILL.md").is_file())
        self.assertTrue((self.cold / "ponytail" / "references" / "notes.md").is_file())
        self.assertIn("Rich v2", (self.cold / "memoria" / "SKILL.md").read_text(encoding="utf-8"))
        self.assertTrue((self.cold / "memoria" / "scripts" / "active_only.py").is_file())
        self.assertTrue((self.cold / "memoria" / "assets" / "cold_only.txt").is_file())

        # External runtime junction retargeted cleanly to Cold
        self.assertTrue((self.opencode / "ponytail").is_junction())
        self.assertEqual((self.opencode / "ponytail").resolve(), (self.cold / "ponytail").resolve())
        self.assertTrue((self.opencode / "ponytail" / "SKILL.md").is_file())

        # skills.json retains only plugins
        updated_sjson = json.loads(self.skills_json.read_text(encoding="utf-8"))
        self.assertEqual(updated_sjson["entries"], [{"path": "plugins"}])

        # Step 3: Rollback restores byte-exact pre-migration state across Active, Cold, Inbound junctions, and skills.json
        rb = rollback_migration(manifest_path, dry_run=False)
        self.assertEqual(rb["status"], "ROLLED_BACK")
        self.assertEqual(_snapshot_tree(self.active_a), pre_a)
        self.assertEqual(_snapshot_tree(self.active_b), pre_b)
        self.assertEqual(_snapshot_tree(self.cold), pre_cold)
        self.assertEqual(_snapshot_tree(self.opencode), pre_open)
        self.assertEqual(self.skills_json.read_text(encoding="utf-8"), pre_sjson)


if __name__ == "__main__":
    unittest.main()
