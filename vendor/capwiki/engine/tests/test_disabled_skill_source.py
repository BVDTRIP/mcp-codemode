import json
from contextlib import closing
from datetime import datetime, timezone

from engine import mcp_server
from engine.feedback import recall_memory_skills, record_usage_event
from engine.phase0_binding import CanonicalInventory
from engine.phase0_inventory import build_canonical_inventory
from engine.registry import Registry, normalized
from engine.retrieval import load_workflows, recommendations


def _write_skill(path, name="writing-plans", description="other provenance"):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(f"---\nname: {name}\ndescription: {description}\n---\n", encoding="utf-8")
    return path


def test_scan_and_catalog_skip_excluded_plugin(tmp_path):
    cache = tmp_path / ".codex/plugins/cache"
    hidden = _write_skill(cache / "market/Superpowers/99.0/skills/writing-plans/SKILL.md")
    hidden_direct = _write_skill(cache / "superpowers/99.0/skills/another-one/SKILL.md", "another-one")
    allowed = _write_skill(cache / "market/superpowers-plus/99.0/skills/writing-plans/SKILL.md")
    namesake = _write_skill(tmp_path / "local/superpowers/SKILL.md", "superpowers")
    catalog = tmp_path / "INDEX.md"
    catalog.write_text(f"| former-plans | {hidden} | test | ignored |\n", encoding="utf-8")

    with closing(Registry()) as registry:
        registry.scan([("plugin_cache", cache), ("warm", namesake.parent.parent)])
        registry.ingest_catalogs([("cold_index", catalog)])
        rows = registry.db.execute("SELECT path FROM skills").fetchall()
        assert {r["path"] for r in rows} == {str(allowed), str(namesake)}
        assert registry.db.execute("SELECT count(*) FROM catalog_entries").fetchone()[0] == 0
        assert registry.resolve(["former-plans", "another-one"]) == [
            {"requested": "former-plans", "status": "NOT_FOUND", "matches": []},
            {"requested": "another-one", "status": "NOT_FOUND", "matches": []},
        ]
    assert hidden.is_file() and hidden_direct.is_file()


def test_stale_inventory_cannot_expose_sources(tmp_path, monkeypatch):
    output = tmp_path / "output"
    output.mkdir()
    hidden = _write_skill(
        tmp_path / ".codex/plugins/cache/openai-curated-remote/superpowers/99.0/skills/writing-plans/SKILL.md",
        description="unique-pelican-token",
    )
    allowed = _write_skill(tmp_path / "local/writing-plans/SKILL.md")
    database = output / "inventory.sqlite"
    with closing(Registry(database)) as registry:
        registry.scan([("warm", allowed.parent)])
        with registry.db:
            registry.db.execute(
                "INSERT INTO skills VALUES(?,?,?,?,?,?,?,?,?,?,?)",
                ("writing-plans", normalized("writing-plans"), "unique-pelican-token", "plugin_cache",
                 "superpowers", "99.0", str(hidden), "stale-digest", 1, 1, "STANDARD"),
            )
            registry.db.execute("INSERT INTO aliases VALUES(?,?,?,?)", ("former-plans", str(hidden), "fixture", "former-plans"))
        requests = ["writing-plans", "superpowers:writing-plans", "former-plans"]
        matches = registry.resolve(requests)
        assert [m["path"] for m in matches[0]["matches"]] == [str(allowed)]
        assert [m["status"] for m in matches[1:]] == ["NOT_FOUND", "NOT_FOUND"]
        assert recommendations(registry, {}, "unique-pelican-token", 5) == []

    stale = {"canonical_id": "skill::writing-plans", "kind": "skill", "source_path": str(hidden)}
    inventory_path = output / "phase0-canonical-inventory.json"
    inventory_path.write_text(json.dumps({"items": [stale]}), encoding="utf-8")
    assert stale["canonical_id"] not in CanonicalInventory(inventory_path).items
    inventory_path.unlink()
    assert [r["source_path"] for r in build_canonical_inventory(tmp_path)["items"]] == [str(allowed)]

    monkeypatch.setattr(mcp_server, "VAULT", tmp_path)
    monkeypatch.setattr(mcp_server, "ensure_fresh_inventory", lambda _: None)
    monkeypatch.setattr(mcp_server, "load_codex_catalog", lambda _: {"client": "codex"})
    qualified = "skill::plugin_cache/superpowers/writing-plans"
    assert mcp_server.read_skill(qualified, client="codex").is_error
    assert mcp_server.read_skill_resource(qualified, "references/guide.md", client="codex").is_error
    assert not mcp_server.read_skill("writing-plans", client="codex").is_error


def test_excluded_feedback_is_neither_written_nor_recalled(tmp_path, monkeypatch):
    qualified = "openai-curated-remote/superpowers@99.0:writing-plans"
    monkeypatch.setattr(mcp_server, "VAULT", tmp_path)
    monkeypatch.delenv("CAPABILITY_WIKI_NO_TELEMETRY", raising=False)
    assert record_usage_event(tmp_path, qualified, "selected")["skipped"]
    assert mcp_server.record_skill_feedback(qualified)["skipped"]
    feedback = tmp_path / "feedback"
    feedback.mkdir()
    now = datetime.now(timezone.utc).isoformat()
    (feedback / "usage.jsonl").write_text(json.dumps({
        "skill": qualified, "event": "selected", "outcome": "used", "recorded_at": now,
        "task": "predict pelican migration",
    }) + "\n", encoding="utf-8")
    assert recall_memory_skills(tmp_path, "predict pelican migration") == []


def test_default_workflows_drop_superpowers_dependencies():
    assert {workflow["id"] for workflow in load_workflows()} == {
        "codebase-architecture-audit", "video-production-pipeline",
        "obsidian-knowledge-workflow", "prompt-and-writing-refinement",
    }


def test_blocks_repackaged_superpowers_skills_without_banning_independent_homonyms(tmp_path):
    from engine.source_policy_superpowers import excluded_path

    assert excluded_path(tmp_path / "plugins/superpowers/skills/another-one/SKILL.md")
    assert excluded_path(tmp_path / "antigravity-awesome-skills/skills/writing-plans/SKILL.md")
    assert excluded_path(tmp_path / "opencode/skills/writing-plans/SKILL.md")
    assert excluded_path(tmp_path / "cold-skills/writing-skills/SKILL.md")
    assert not excluded_path(tmp_path / "my-project/writing-plans/SKILL.md")


def test_existing_fts_row_cannot_bypass_source_exclusion(tmp_path, monkeypatch):
    import json
    from types import SimpleNamespace
    from engine.wiki_index import WikiIndex

    page = tmp_path / "stale.md"
    row = {
        "canonical_id": "skill::writing-plans",
        "kind": "skill",
        "metadata": json.dumps({
            "title": "writing-plans",
            "canonical_id": "skill::writing-plans",
            "source_path": str(tmp_path / ".codex/plugins/cache/market/superpowers/1.0/skills/writing-plans/SKILL.md"),
        }),
    }
    (tmp_path / "output").mkdir()
    with closing(Registry()) as registry, closing(WikiIndex(tmp_path, registry)) as index:
        monkeypatch.setattr(index, "_current_page", lambda _: page)
        index.inventory = SimpleNamespace(match_card=lambda _: None)
        assert index.evaluate(row) is None


def test_plugin_metadata_filters_superpowers_from_custom_marketplace_root(tmp_path):
    root = tmp_path / "custom-market-root"
    skill = root / "market" / "superpowers" / "5.0" / "skills" / "sample"
    skill.mkdir(parents=True)
    (skill / "SKILL.md").write_text("---\nname: sample\ndescription: example\n---\n", encoding="utf-8")
    with closing(Registry()) as registry:
        registry.scan([("plugin_cache", root)])
        assert registry.db.execute("SELECT COUNT(*) FROM skills").fetchone()[0] == 0
