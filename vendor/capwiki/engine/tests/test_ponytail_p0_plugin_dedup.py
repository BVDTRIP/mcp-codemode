from pathlib import Path
from engine.skill_gateway import SkillGateway
from engine.registry import Registry


def _make_multi_harness_plugin(root: Path) -> None:
    pdir = root / "ponytail"
    (pdir / "skills" / "ponytail-audit").mkdir(parents=True)
    (pdir / ".openclaw" / "skills" / "ponytail-audit").mkdir(parents=True)
    (pdir / "plugin.json").write_text('{"name":"ponytail","version":"5.4.0"}', encoding="utf-8")
    (pdir / "skills" / "ponytail-audit" / "SKILL.md").write_text(
        "---\nname: ponytail-audit\ndescription: Canonical skill\n---\nCanonical body\n",
        encoding="utf-8",
    )
    # Slightly different bytes (mirroring real .openclaw drift)
    (pdir / ".openclaw" / "skills" / "ponytail-audit" / "SKILL.md").write_text(
        "---\nname: ponytail-audit\ndescription: OpenClaw copy\n---\nOpenClaw body\n",
        encoding="utf-8",
    )


def test_gateway_dedups_multi_harness_plugin_skills(tmp_path):
    plugins_root = tmp_path / "plugins"
    _make_multi_harness_plugin(plugins_root)
    gw = SkillGateway(vault=tmp_path / "vault", plugin_roots=[("antigravity_plugins", plugins_root)], skill_roots=[])
    gw.sync(force=True)
    res = gw.search_plugins(query="ponytail")
    deps = gw.get_dependencies("ponytail-audit")
    gw.close()

    assert res["count"] == 1
    assert res["plugins"][0]["associated_skills"] == ["ponytail-audit"]
    assert "skills:1" in res["plugins"][0]["exposed_features"]
    assert ".openclaw" not in deps["node_id"]


def test_registry_skips_hidden_plugin_harness_dirs(tmp_path):
    plugins_root = tmp_path / "plugins"
    _make_multi_harness_plugin(plugins_root)
    reg = Registry(tmp_path / "inv.sqlite")
    reg.scan([("antigravity_plugins", plugins_root)])
    rows = reg.db.execute("SELECT path FROM skills WHERE key = 'ponytail-audit'").fetchall()
    reg.close()
    assert len(rows) == 1
    assert ".openclaw" not in rows[0]["path"]
