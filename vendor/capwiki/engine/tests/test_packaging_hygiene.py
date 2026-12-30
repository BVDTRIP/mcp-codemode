import importlib
import tomllib
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]


class PackagingAndHygieneTests(unittest.TestCase):
    def test_pyproject_toml_exists_and_has_expected_metadata(self):
        pyproject_path = REPO_ROOT / "pyproject.toml"
        self.assertTrue(pyproject_path.is_file(), "pyproject.toml missing at repo root")

        data = tomllib.loads(pyproject_path.read_text(encoding="utf-8"))
        self.assertEqual(data["build-system"]["build-backend"], "setuptools.build_meta")

        project = data["project"]
        self.assertEqual(project["name"], "agent-capability-wiki")
        self.assertEqual(project["version"], "0.4.0")
        self.assertEqual(project["requires-python"], ">=3.12")
        self.assertEqual(
            project["dependencies"],
            ["fastmcp>=2.0.0", "mcp>=1.0.0", "pydantic>=2.0.0", "PyYAML>=6.0"],
        )
        self.assertEqual(project["optional-dependencies"]["dev"], ["pytest>=8.0.0"])

        pkg_find = data["tool"]["setuptools"]["packages"]["find"]
        self.assertEqual(pkg_find["include"], ["engine*"])
        self.assertEqual(pkg_find["exclude"], ["engine.tests*"])

        pkg_data = data["tool"]["setuptools"]["package-data"]
        self.assertEqual(pkg_data["engine"], ["workflows.json"])

        pytest_opts = data["tool"]["pytest"]["ini_options"]
        self.assertEqual(pytest_opts["testpaths"], ["engine/tests"])
        self.assertEqual(pytest_opts["pythonpath"], ["."])

    def test_dead_module_removed_and_active_modules_importable(self):
        self.assertFalse((REPO_ROOT / "engine" / "semantic_migration.py").exists())

        curation = importlib.import_module("engine.curation")
        native_retrieval = importlib.import_module("engine.native_retrieval")
        self.assertTrue(callable(getattr(curation, "apply_summary", None)))
        self.assertTrue(callable(getattr(native_retrieval, "blend", None)))
        self.assertTrue(callable(getattr(native_retrieval, "search", None)))

    def test_conoscenza_base_and_wiki_sources_consistency_and_empty_dirs_cleaned(self):
        base_file = REPO_ROOT / "CapWiki" / "Conoscenza.base"
        self.assertTrue(base_file.is_file(), "CapWiki/Conoscenza.base missing")
        base_text = base_file.read_text(encoding="utf-8")
        self.assertIn('file.inFolder("wiki/sources")', base_text)
        self.assertTrue((REPO_ROOT / "wiki" / "sources").is_dir(), "wiki/sources/ must be preserved")

        self.assertFalse((REPO_ROOT / "data").exists())
        self.assertFalse((REPO_ROOT / "memory").exists())
