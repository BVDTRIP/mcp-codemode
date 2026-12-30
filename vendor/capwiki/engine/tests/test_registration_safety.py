import json
import tempfile
import unittest
from pathlib import Path

from scripts.install_capwiki_bundle import _merge_client_registrations


class RegistrationSafetyTests(unittest.TestCase):
    def test_existing_backup_is_preserved_and_invalid_json_is_not_clobbered(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp) / "home"
            mcp = home / ".gemini/config/mcp_config.json"
            mcp.parent.mkdir(parents=True)
            mcp.write_text("{ invalid jsonc", encoding="utf-8")
            backup = mcp.with_suffix(".json.bak")
            backup.write_text("original backup", encoding="utf-8")
            before = mcp.read_text(encoding="utf-8")
            with self.assertRaises(ValueError):
                _merge_client_registrations(target_home=home, vault_dir=Path(tmp)/"vault", python_exe="python")
            self.assertEqual(mcp.read_text(encoding="utf-8"), before)
            self.assertEqual(backup.read_text(encoding="utf-8"), "original backup")

    def test_existing_hook_command_updates_path_without_overwriting_backup(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp) / "home"
            hooks = home / ".codex/hooks.json"
            hooks.parent.mkdir(parents=True)
            hooks.write_text(json.dumps({"hooks": {"UserPromptSubmit": [{"matcher": "", "hooks": [
                {"type": "command", "command": '"old-python" "old/graphify-router-hook.py"', "timeout": 15}
            ]}]}}), encoding="utf-8")
            backup = hooks.with_suffix(".json.bak")
            backup.write_text("original backup", encoding="utf-8")
            result = _merge_client_registrations(target_home=home, vault_dir=Path(tmp)/"vault", python_exe="new-python")
            data = json.loads(hooks.read_text(encoding="utf-8"))
            commands = [h["command"] for g in data["hooks"]["UserPromptSubmit"] for h in g.get("hooks", [])]
            self.assertTrue(any("new-python" in c for c in commands))
            self.assertEqual(backup.read_text(encoding="utf-8"), "original backup")
            self.assertTrue(result)


if __name__ == "__main__":
    unittest.main()
