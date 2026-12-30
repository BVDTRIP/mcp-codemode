import json
from engine.skill_gateway import SkillGateway


def test_search_plugins_fts5_enforces_capability_and_filter(tmp_path):
    plugins_root = tmp_path / "plugins"
    pdir = plugins_root / "obsidian"
    (pdir / "skills" / "obs").mkdir(parents=True)
    (pdir / "plugin.json").write_text('{"name":"obsidian","description":"Obsidian notes"}', encoding="utf-8")
    (pdir / "skills" / "obs" / "SKILL.md").write_text("---\nname: obs\ndescription: notes\n---\n", encoding="utf-8")

    gw = SkillGateway(vault=tmp_path / "vault", plugin_roots=[("antigravity_plugins", plugins_root)], skill_roots=[])
    gw.sync(force=True)
    res = gw.search_plugins(query="obsidian", capability="hooks")
    gw.close()
    assert res["count"] == 0


def test_gateway_loads_local_workflows_v3(tmp_path):
    vault = tmp_path / "vault"
    (vault / "output").mkdir(parents=True)
    (vault / "output" / "workflows.local.json").write_text(
        json.dumps({"workflows": [{"id": "local-wf", "name": "Local WF", "steps": [{"skill_name": "alpha-skill"}, {"skill_name": "beta-skill"}]}]}),
        encoding="utf-8",
    )
    cold = tmp_path / "cold"
    for name in ("alpha-skill", "beta-skill"):
        (cold / name).mkdir(parents=True)
        (cold / name / "SKILL.md").write_text(f"---\nname: {name}\ndescription: {name}\n---\n", encoding="utf-8")

    gw = SkillGateway(vault=vault, plugin_roots=[], skill_roots=[("cold", cold)])
    gw.sync(force=True)
    deps = gw.get_dependencies("alpha-skill")
    gw.close()
    assert any(w["target"] == "beta-skill" for w in deps["chained_workflows"])


def test_gateway_load_skill_returns_source_revision(tmp_path):
    cold = tmp_path / "cold"
    (cold / "rev-skill").mkdir(parents=True)
    (cold / "rev-skill" / "SKILL.md").write_text("---\nname: rev-skill\ndescription: r\n---\nhello\n", encoding="utf-8")

    gw = SkillGateway(vault=tmp_path / "vault", plugin_roots=[], skill_roots=[("cold", cold)])
    gw.sync(force=True)
    res = gw.load_skill("rev-skill", resolve_dependencies=False)
    gw.close()
    assert res["status"] == "LOADED"
    assert str(res.get("source_revision") or "").startswith("sha256:")
