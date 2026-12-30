"""Tests for the installed advisory sub-router index."""
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from engine.subrouter_index import family_context_for_skill, load_subrouters, suggest_subrouters

def test_load_requires_canonical_ids_and_present_revisions(tmp_path):
    path = tmp_path / "subrouters.json"
    path.write_text(json.dumps({"version": 1, "subrouters": [{"id": "video", "parent_id": "skill::router/video", "parent_revision": "a" * 64, "children": [{"canonical_id": "skill::video/edit", "source_revision": "b" * 64, "triggers": ["edit video"], "purpose": "video editing"}, {"canonical_id": "skill::missing", "source_revision": "c" * 64, "triggers": ["edit video"], "purpose": "video editing"}]}, {"id": "invalid", "parent_id": "invented", "parent_revision": "d" * 64, "children": [{"canonical_id": "skill::video/edit", "source_revision": "b" * 64, "triggers": ["edit video"], "purpose": "video editing"}]}]}), encoding="utf-8")
    result = load_subrouters(path, {"skill::router/video": {"source_revision": "a" * 64}, "skill::video/edit": {"source_revision": "b" * 64}})
    assert [item["id"] for item in result] == ["video"]
    assert [child["canonical_id"] for child in result[0]["children"]] == ["skill::video/edit"]

def test_unique_match_is_advisory_only(tmp_path):
    path = tmp_path / "subrouters.json"
    path.write_text(json.dumps({"version": 1, "subrouters": [{"id": "video", "parent_id": "skill::router/video", "parent_revision": "a" * 64, "children": [{"canonical_id": "skill::video/edit", "source_revision": "b" * 64, "triggers": ["editing video timeline"], "purpose": "edit video timeline"}, {"canonical_id": "skill::video/color", "source_revision": "c" * 64, "triggers": ["grade video color"], "purpose": "grade video color"}]}]}), encoding="utf-8")
    valid = {"skill::router/video": {"source_revision": "a" * 64}, "skill::video/edit": {"source_revision": "b" * 64}, "skill::video/color": {"source_revision": "c" * 64}}
    result = suggest_subrouters(path, valid, "edit video timeline")
    assert result[0]["child"]["canonical_id"] == "skill::video/edit"
    assert result[0]["advisory_only"] is True

def test_ambiguous_match_returns_candidates_without_selecting(tmp_path):
    path = tmp_path / "subrouters.json"
    path.write_text(json.dumps({"version": 1, "subrouters": [{"id": "video", "parent_id": "skill::router/video", "parent_revision": "a" * 64, "children": [{"canonical_id": "skill::video/edit-a", "source_revision": "b" * 64, "triggers": ["edit video"], "purpose": "edit video"}, {"canonical_id": "skill::video/edit-b", "source_revision": "c" * 64, "triggers": ["edit video"], "purpose": "edit video"}]}]}), encoding="utf-8")
    valid = {"skill::router/video": {"source_revision": "a" * 64}, "skill::video/edit-a": {"source_revision": "b" * 64}, "skill::video/edit-b": {"source_revision": "c" * 64}}
    result = suggest_subrouters(path, valid, "edit video")
    assert result[0]["child"] is None and len(result[0]["candidates"]) == 2

def test_missing_or_malformed_index_falls_back_to_no_suggestion(tmp_path):
    missing = tmp_path / "missing.json"
    assert load_subrouters(missing, {}) == []
    malformed = tmp_path / "bad.json"
    malformed.write_text("{", encoding="utf-8")
    assert load_subrouters(malformed, {}) == []
    assert suggest_subrouters(missing, {}, "anything") == []


def test_load_accepts_inventory_digest_for_parent_and_child(tmp_path):
    path = tmp_path / "subrouters.json"
    path.write_text(json.dumps({"version": 1, "subrouters": [{"id": "video", "parent_id": "skill::router/video", "parent_revision": "a" * 64, "children": [{"canonical_id": "skill::video/edit", "source_revision": "b" * 64, "triggers": ["edit video"], "purpose": "video editing"}]}]}), encoding="utf-8")
    result = load_subrouters(path, {"skill::router/video": {"digest": "a" * 64}, "skill::video/edit": {"digest": "b" * 64}})
    assert [item["id"] for item in result] == ["video"]
    assert [child["canonical_id"] for child in result[0]["children"]] == ["skill::video/edit"]


def test_family_context_for_skill_returns_hub_and_companions(tmp_path):
    path = tmp_path / "subrouters.json"
    path.write_text(json.dumps({"version": 1, "subrouters": [{"id": "plugin:video", "parent_id": "skill::video/hub", "parent_revision": "a" * 64, "children": [{"canonical_id": "skill::video/edit", "source_revision": "b" * 64, "triggers": ["edit video"], "purpose": "edit"}, {"canonical_id": "skill::video/color", "source_revision": "c" * 64, "triggers": ["color grade"], "purpose": "color"}]}]}), encoding="utf-8")
    valid = {"skill::video/hub": {"digest": "a" * 64}, "skill::video/edit": {"digest": "b" * 64}, "skill::video/color": {"digest": "c" * 64}}
    ctx = family_context_for_skill(path, valid, "skill::video/edit")
    assert len(ctx) == 1
    assert ctx[0]["role"] == "child"
    assert ctx[0]["parent_id"] == "skill::video/hub"
    assert [c["canonical_id"] for c in ctx[0]["companions"]] == ["skill::video/color"]


