import json
import tempfile
import unittest
from pathlib import Path

from engine.registry import Registry
from scripts.export_skill_vault import assert_vault_hygiene, export_vault
from scripts.install_capwiki_bundle import install_bundle


class SkillVaultExportTests(unittest.TestCase):
    def test_deduplicates_warm_and_cold_mirrors_strips_secrets_and_preserves_plugins(self):
        with tempfile.TemporaryDirectory() as tmp:
            fake_home = Path(tmp) / "home"
            out_vault = Path(tmp) / "skill-vault"

            # Same skill in warm and cold -> stored once in packages/
            for rel in (".agents/skills/demo-skill", ".agents/cold-skills/demo-skill"):
                d = fake_home / rel
                d.mkdir(parents=True)
                (d / "SKILL.md").write_text(
                    "---\nname: demo-skill\ndescription: test\n---\nBody\n",
                    encoding="utf-8",
                )
                (d / ".env").write_text("SECRET_API_KEY=super-secret-123\nMODE=prod\n", encoding="utf-8")
                (d / "node_modules" / "pkg").mkdir(parents=True)
                (d / "node_modules" / "pkg" / "index.js").write_text("bloat", encoding="utf-8")

            # Nested sub-skill inside a monorepo folder -> child skill not duplicated inside parent package
            mono_parent = fake_home / ".agents/cold-skills/mono-pack"
            mono_child = mono_parent / "skills/nested-skill"
            mono_child.mkdir(parents=True)
            (mono_parent / "SKILL.md").write_text(
                "---\nname: mono-pack\ndescription: parent\n---\n",
                encoding="utf-8",
            )
            (mono_child / "SKILL.md").write_text(
                "---\nname: nested-skill\ndescription: child\n---\n",
                encoding="utf-8",
            )

            # Complete plugin container in .gemini/config/plugins/my-plugin
            pdir = fake_home / ".gemini/config/plugins/my-plugin"
            (pdir / "skills/p-skill").mkdir(parents=True)
            (pdir / "plugin.json").write_text('{"name":"my-plugin"}', encoding="utf-8")
            (pdir / "skills/p-skill/SKILL.md").write_text(
                "---\nname: p-skill\ndescription: plug\n---\n",
                encoding="utf-8",
            )

            # Optional superpowers plugin goes into optional_plugins
            spdir = fake_home / ".gemini/config/plugins/superpowers"
            (spdir / "skills/brainstorming").mkdir(parents=True)
            (spdir / "plugin.json").write_text('{"name":"superpowers"}', encoding="utf-8")
            (spdir / "skills/brainstorming/SKILL.md").write_text(
                "---\nname: brainstorming\ndescription: sp\n---\n",
                encoding="utf-8",
            )

            # Catalog markdown files + standalone agent
            (fake_home / ".agents/cold-skills/INDEX.md").write_text("# Index\n", encoding="utf-8")
            (fake_home / ".gemini/config/agents").mkdir(parents=True)
            (fake_home / ".gemini/config/agents/helper.md").write_text("---\nname: helper\n---\n", encoding="utf-8")

            manifest = export_vault(out_vault, home_dir=fake_home)
            hygiene = assert_vault_hygiene(out_vault, max_file_mb=95)

            self.assertTrue(hygiene["ok"], hygiene)
            self.assertEqual(len(manifest["packages"]), 3)  # demo-skill, mono-pack, nested-skill
            self.assertEqual(len(manifest["placements"]), 4)
            self.assertEqual(len(manifest["plugins"]), 1)
            self.assertEqual(len(manifest["optional_plugins"]), 1)
            self.assertEqual(len(manifest["standalone_agents"]), 1)

            demo_pkg = next(p for p in manifest["packages"] if p["slug"].startswith("demo-skill"))
            pkg_dir = out_vault / demo_pkg["vault_path"]
            self.assertFalse((pkg_dir / ".env").exists())
            self.assertTrue((pkg_dir / ".env.example").exists())
            env_ex = (pkg_dir / ".env.example").read_text(encoding="utf-8")
            self.assertNotIn("super-secret-123", env_ex)
            self.assertIn("SECRET_API_KEY=", env_ex)
            self.assertFalse((pkg_dir / "node_modules").exists())

            parent_pkg = next(p for p in manifest["packages"] if p["slug"].startswith("mono-pack"))
            parent_dir = out_vault / parent_pkg["vault_path"]
            self.assertFalse((parent_dir / "skills/nested-skill/SKILL.md").exists())

            restored_plugin = out_vault / manifest["plugins"][0]["vault_path"]
            self.assertTrue((restored_plugin / "plugin.json").is_file())


class SkillVaultInstallTests(unittest.TestCase):
    def test_installs_bundle_into_fresh_user_home_rewrites_bvd_paths_and_scans_cleanly(self):
        with tempfile.TemporaryDirectory() as tmp:
            src_home = Path(tmp) / "bvd-home"
            repo_sim = Path(tmp) / "repo"
            dst_home = Path(tmp) / "alice-home"
            dst_vault = Path(tmp) / "alice-vault"
            dst_comp = Path(tmp) / "alice-companion"

            (src_home / ".agents/skills/alpha").mkdir(parents=True)
            (src_home / ".agents/skills/alpha/SKILL.md").write_text(
                "---\nname: alpha\ndescription: Alpha skill\n---\nUse /opt/src-home/.graphify/runtime\n",
                encoding="utf-8",
            )
            (src_home / ".gemini/config/plugins/demo-plug/skills/ps").mkdir(parents=True)
            (src_home / ".gemini/config/plugins/demo-plug/plugin.json").write_text(
                '{"name":"demo-plug"}', encoding="utf-8"
            )
            (src_home / ".gemini/config/plugins/demo-plug/skills/ps/SKILL.md").write_text(
                "---\nname: ps\ndescription: Plug skill\n---\n", encoding="utf-8"
            )

            for sub in (
                "engine",
                "companion",
                "wiki/entities/capabilities",
                "private-runtime/graphify/runtime/scripts",
                "private-runtime/home/.gemini/config/hooks",
                "private-runtime/home/.codex/hooks",
                "output",
            ):
                (repo_sim / sub).mkdir(parents=True, exist_ok=True)
            (repo_sim / "AGENTS.md").write_text("# Vault rules\n", encoding="utf-8")
            (repo_sim / "companion/companion.py").write_text(
                'VAULT = "/opt/src-vault"\nPY = "/opt/py314/python"\n',
                encoding="utf-8",
            )
            (repo_sim / "private-runtime/graphify/runtime/scripts/agent_skill_router.py").write_text(
                'VAULT = "/opt/src-vault"\nHOME = "/opt/src-home"\n',
                encoding="utf-8",
            )
            (repo_sim / "private-runtime/home/.gemini/config/hooks/graphify-router-hook.py").write_text(
                'ROUTER = "/opt/src-home/.graphify/runtime/scripts/agent_skill_router.py"\n',
                encoding="utf-8",
            )
            (repo_sim / "private-runtime/home/.codex/hooks/graphify-router-hook.py").write_text(
                'ROUTER = "/opt/src-home/.graphify/runtime/scripts/agent_skill_router.py"\n',
                encoding="utf-8",
            )
            (repo_sim / "wiki/entities/capabilities/alpha.md").write_text(
                "source_path: /opt/src-home/.agents/skills/alpha/SKILL.md\n",
                encoding="utf-8",
            )
            export_vault(repo_sim / "skill-vault", home_dir=src_home)

            report = install_bundle(
                repo_root=repo_sim,
                target_home=dst_home,
                vault_dir=dst_vault,
                companion_dir=dst_comp,
                mode="copy",
                register_clients=True,
                rebuild_indices=False,
            )
            self.assertTrue(report["ok"], report)
            self.assertTrue((dst_home / ".agents/skills/alpha/SKILL.md").is_file())
            self.assertTrue((dst_home / ".gemini/config/plugins/demo-plug/plugin.json").is_file())

            router_txt = (dst_home / ".graphify/runtime/scripts/agent_skill_router.py").read_text(encoding="utf-8")
            self.assertIn(str(dst_home), router_txt)
            self.assertIn(str(dst_vault), router_txt)
            self.assertNotIn("/opt/src-vault", router_txt)

            wiki_txt = (dst_vault / "wiki/entities/capabilities/alpha.md").read_text(encoding="utf-8")
            self.assertNotIn("/opt/src-home/.agents", wiki_txt)
            self.assertIn(str(dst_home / ".agents"), wiki_txt)

            self.assertTrue((dst_home / ".gemini/config/mcp_config.json").is_file())
            self.assertTrue((dst_home / ".gemini/config/hooks.json").is_file())
            self.assertTrue((dst_vault / "generated-client-configs/codex_config_snippet.toml").is_file())

            reg = Registry(":memory:")
            reg.scan([("shared_warm", dst_home / ".agents/skills")])
            self.assertEqual(len(reg.resolve(["alpha"])[0]["matches"]), 1)
            reg.close()


if __name__ == "__main__":
    unittest.main()
