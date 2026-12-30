import json
import tempfile
import unittest
from pathlib import Path

from scripts.install_capwiki_bundle import install_bundle


def make_repo(root: Path, manifest: dict) -> Path:
    repo = root / "repo"
    (repo / "skill-vault").mkdir(parents=True)
    (repo / "skill-vault/VAULT-MANIFEST.json").write_text(json.dumps(manifest), encoding="utf-8")
    return repo


class CapWikiReviewBlockerTests(unittest.TestCase):
    def test_inventory_rebuild_propagates_target_home_and_subprocess_failure(self):
        import textwrap

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            home = root / "alice-home"
            vault = root / "alice-vault"
            repo = make_repo(root, {
                "version": 1, "packages": [], "placements": [], "junctions": [],
                "plugins": [], "optional_plugins": [], "catalog_files": [], "standalone_agents": [],
            })
            engine = repo / "engine"
            engine.mkdir()
            (engine / "inventory.py").write_text(textwrap.dedent("""
                import json
                import os
                from pathlib import Path
                home = Path(os.environ.get("CAPWIKI_TARGET_HOME", Path.home()))
                ROOTS=[("shared_warm", home/".agents/skills")]
                CATALOGS=[]
                def ensure_fresh_inventory(vault, *, roots=ROOTS, catalogs=CATALOGS, force=False):
                    out=Path(vault)/"output"; out.mkdir(parents=True, exist_ok=True)
                    (out/"inventory.json").write_text(json.dumps([str(p) for _,p in roots]), encoding="utf-8")
                    return {"roots": [str(p) for _,p in roots]}
            """), encoding="utf-8")
            (engine / "wiki_index.py").write_text("def refresh_index(vault, registry): return {'updated': 1}\n", encoding="utf-8")
            (engine / "registry.py").write_text("class Registry:\n def __init__(self,*a,**k): pass\n def close(self): pass\n", encoding="utf-8")
            ok = install_bundle(repo_root=repo, target_home=home, vault_dir=vault, companion_dir=root/"companion",
                                mode="copy", rebuild_indices=True, python_exe=str(Path(__import__('sys').executable)))
            self.assertTrue(ok["summary"]["index_rebuilt"])
            roots = json.loads((vault / "output/inventory.json").read_text(encoding="utf-8"))
            self.assertEqual(roots[0], str(home / ".agents/skills"))
            failed = install_bundle(repo_root=repo, target_home=home, vault_dir=vault, companion_dir=root/"companion",
                                    mode="copy", rebuild_indices=True, python_exe=str(root/"missing-python.exe"))
            self.assertFalse(failed["ok"])
            self.assertFalse(failed["summary"]["index_rebuilt"])

    def test_nested_link_overwrite_does_not_destroy_nested_children(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            repo = make_repo(root, {
                "version": 1,
                "packages": [{"vault_path": "packages/parent-a"}, {"vault_path": "packages/parent-b"}],
                "placements": [
                    {"digest": "parent", "vault_path": "packages/parent-a", "target_rel_home": ".agents/cold-skills/pack"},
                    {"digest": "parent", "vault_path": "packages/parent-b", "target_rel_home": ".agents/cold-skills/pack-copy"},
                    {"digest": "child", "vault_path": "packages/parent-b/child", "target_rel_home": ".agents/cold-skills/pack-copy/child"},
                ],
                "junctions": [], "plugins": [], "optional_plugins": [], "catalog_files": [], "standalone_agents": [],
            })
            for name in ("parent-a", "parent-b"):
                p = repo / "skill-vault/packages" / name
                (p/"child").mkdir(parents=True)
                (p/"SKILL.md").write_text("parent", encoding="utf-8")
                (p/"child/SKILL.md").write_text("child-package", encoding="utf-8")
            home = root / "home"
            common = dict(repo_root=repo, target_home=home, vault_dir=root/"vault", companion_dir=root/"companion",
                          mode="link", rebuild_indices=False)
            self.assertTrue(install_bundle(**common)["ok"])
            self.assertTrue(install_bundle(**common, overwrite=True)["ok"])
            for rel in ("pack/child/SKILL.md", "pack-copy/child/SKILL.md"):
                f = home / ".agents/cold-skills" / rel
                self.assertTrue(f.is_file())
                self.assertEqual(f.read_text(encoding="utf-8"), "child-package")


if __name__ == "__main__":
    unittest.main()
