import tempfile
import unittest
from pathlib import Path

from scripts.export_skill_vault import assert_vault_hygiene, export_vault


class ExportReviewBlockerTests(unittest.TestCase):
    def test_export_refuses_nonempty_unowned_destination_without_deleting_it(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / "out"
            out.mkdir()
            sentinel = out / "keep.txt"
            sentinel.write_text("keep", encoding="utf-8")
            with self.assertRaises(ValueError):
                export_vault(out, home_dir=Path(tmp) / "home")
            self.assertEqual(sentinel.read_text(encoding="utf-8"), "keep")

    def test_env_files_merge_and_large_text_tokens_are_detected(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp) / "home"
            skill = home / ".agents/skills/demo"
            skill.mkdir(parents=True)
            (skill / "SKILL.md").write_text("---\nname: demo\ndescription: test\n---\n", encoding="utf-8")
            (skill / ".env").write_text("FIRST=first-secret-value\n", encoding="utf-8")
            (skill / ".env.production").write_text("SECOND=second-secret-value\n", encoding="utf-8")
            out = Path(tmp) / "out"
            manifest = export_vault(out, home_dir=home)
            pkg = out / manifest["packages"][0]["vault_path"]
            example = (pkg / ".env.example").read_text(encoding="utf-8")
            self.assertIn("FIRST=", example)
            self.assertIn("SECOND=", example)
            self.assertNotIn("first-secret-value", example)
            self.assertNotIn("second-secret-value", example)
            large = out / "large-token.txt"
            large.write_text("x" * (2 * 1024 * 1024) + "\ngsk_" + "a" * 50, encoding="utf-8")
            hygiene = assert_vault_hygiene(out)
            self.assertIn("large-token.txt", hygiene["secret_tokens"])
            self.assertFalse(hygiene["ok"])


if __name__ == "__main__":
    unittest.main()
