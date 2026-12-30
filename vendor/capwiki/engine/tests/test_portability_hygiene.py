import json
import shutil
import sys
import tempfile
import unittest
from pathlib import Path

from scripts.export_skill_vault import assert_vault_hygiene
from scripts.install_capwiki_bundle import REWRITE_TEXT_EXTENSIONS, _rewrite_paths_in_tree, install_bundle


class PortabilityHygieneTests(unittest.TestCase):
    def test_rewrite_engine_plugins_agents_but_preserve_skill_digest_source(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            home = root / "alice"
            vault = root / "vault"
            plugin = home / ".gemini/config/plugins/example/mcp_config.json"
            plugin.parent.mkdir(parents=True)
            plugin.write_text(json.dumps({"command": "/opt/py314/python",
                                          "args": ["/opt/old-user/plugin/server.mjs"]}), encoding="utf-8")
            engine = vault / "engine/mcp_server.py"
            engine.parent.mkdir(parents=True)
            engine.write_text('VAULT = "/opt/old-vault"\n', encoding="utf-8")
            agent = home / ".gemini/config/agents/helper.md"
            agent.parent.mkdir(parents=True)
            agent.write_text("Use /opt/old-user/router.py\n", encoding="utf-8")
            skill = home / ".agents/skills/alpha/SKILL.md"
            skill.parent.mkdir(parents=True)
            skill.write_text("Use /opt/old-user/router.py\n", encoding="utf-8")
            replacements = [
                ("/opt/py314/python", "/opt/py313/python"),
                ("/opt/old-user", "/opt/alice"),
                ("/opt/old-vault", "/opt/alice-vault"),
            ]
            _rewrite_paths_in_tree(plugin.parent.parent.parent, replacements)
            _rewrite_paths_in_tree(vault / "engine", replacements)
            _rewrite_paths_in_tree(agent.parent, replacements)
            self.assertNotIn("/opt/old-user", plugin.read_text(encoding="utf-8"))
            self.assertIn("/opt/alice", plugin.read_text(encoding="utf-8"))
            self.assertNotIn("/opt/old-vault", engine.read_text(encoding="utf-8"))
            self.assertIn("/opt/alice-vault", engine.read_text(encoding="utf-8"))
            self.assertNotIn("/opt/old-user", agent.read_text(encoding="utf-8"))
            self.assertIn("/opt/alice", agent.read_text(encoding="utf-8"))
            self.assertIn("/opt/old-user", skill.read_text(encoding="utf-8"))
            self.assertIn(".mjs", REWRITE_TEXT_EXTENSIONS)

    def test_hygiene_checks_manifest_bvd_paths_and_unresolved_junctions(self):
        with tempfile.TemporaryDirectory() as tmp:
            vault = Path(tmp)
            (vault / "VAULT-MANIFEST.json").write_text(json.dumps({
                "sanitized_log": [{"source": "/Us" + "ers/sample/.env"}],
                "placements": [], "plugins": [], "optional_plugins": [],
                "junctions": [{"link_rel_home": ".agents/skills/x", "target_rel_home": "AppData/Roaming/twg/missing"}],
            }), encoding="utf-8")
            hygiene = assert_vault_hygiene(vault)
            self.assertFalse(hygiene["ok"])
            self.assertTrue(hygiene.get("manifest_path_hits"))
            self.assertTrue(hygiene.get("unresolved_junctions"))

    def test_dry_run_reports_unresolved_junctions(self):
        with tempfile.TemporaryDirectory() as tmp:
            repo = Path(tmp) / "repo"
            sv = repo / "skill-vault"
            sv.mkdir(parents=True)
            (sv / "VAULT-MANIFEST.json").write_text(json.dumps({
                "version": 1, "packages": [], "placements": [],
                "junctions": [{"link_rel_home": ".agents/skills/x", "target_rel_home": "AppData/Roaming/twg/missing"}],
                "plugins": [], "optional_plugins": [], "catalog_files": [], "standalone_agents": [],
            }), encoding="utf-8")
            report = install_bundle(repo_root=repo, target_home=Path(tmp)/"home", vault_dir=Path(tmp)/"vault",
                                    companion_dir=Path(tmp)/"companion", dry_run=True)
            self.assertFalse(report["ok"])
            self.assertTrue(report["summary"]["unresolved_junctions"])

    def test_ci_sparse_checkout_includes_scripts_for_new_engine_tests(self):
        ci = Path(__file__).resolve().parents[2] / ".github/workflows/ci.yml"
        text = ci.read_text(encoding="utf-8")
        engine_job = text.split("sparse-checkout: |", 1)[1].split("      - uses:", 1)[0]
        self.assertIn(".github", engine_job)
        self.assertIn("scripts", engine_job)

    def test_direct_script_invocation_dry_run_imports_cleanly(self):
        import subprocess

        repo_root = Path(__file__).resolve().parents[2]
        with tempfile.TemporaryDirectory() as tmp:
            fake_repo = Path(tmp) / "repo"
            (fake_repo / "scripts").mkdir(parents=True)
            for name in ("install_capwiki_bundle.py", "export_skill_vault.py"):
                shutil.copy2(repo_root / "scripts" / name, fake_repo / "scripts" / name)
            (fake_repo / "skill-vault").mkdir(parents=True)
            (fake_repo / "skill-vault" / "VAULT-MANIFEST.json").write_text(json.dumps({
                "version": 1, "packages": [], "placements": [], "junctions": [],
                "plugins": [], "optional_plugins": [], "catalog_files": [], "standalone_agents": [],
            }), encoding="utf-8")
            proc = subprocess.run(
                [sys.executable, "-B", str(fake_repo / "scripts" / "install_capwiki_bundle.py"),
                 "--target-home", str(Path(tmp) / "home"),
                 "--vault-dir", str(Path(tmp) / "vault"),
                 "--companion-dir", str(Path(tmp) / "companion"),
                 "--dry-run", "--json"],
                capture_output=True, text=True, check=False, cwd=str(tmp),
            )
            self.assertEqual(proc.returncode, 0, proc.stderr)
            payload = json.loads(proc.stdout)
            self.assertTrue(payload["ok"])


if __name__ == "__main__":
    unittest.main()
