"""Tests for deterministic full-family subrouter_builder."""
from __future__ import annotations

import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from engine.subrouter_builder import build_subrouter_index
from engine.subrouter_index import load_subrouters


def test_builder_groups_plugin_and_prefix_families_and_validates():
    items = [
        {
            "canonical_id": "skill::antigravity_plugins/impeccable-video",
            "kind": "skill",
            "name": "impeccable-video",
            "namespace": "antigravity_plugins",
            "source_path": "/srv/test-home/.gemini/config/plugins/impeccable-video/skills/impeccable-video/SKILL.md",
            "digest": "a" * 64,
            "description": "Main video design system",
        },
        {
            "canonical_id": "skill::impeccable-video-anime",
            "kind": "skill",
            "name": "impeccable-video-anime",
            "namespace": "antigravity_plugins",
            "source_path": "/srv/test-home/.gemini/config/plugins/impeccable-video/skills/impeccable-video-anime/SKILL.md",
            "digest": "b" * 64,
            "description": "Direct and audit 2D animation and anime projects",
        },
        {
            "canonical_id": "skill::antigravity_warm/hyperframes",
            "kind": "skill",
            "name": "hyperframes",
            "namespace": "antigravity_warm",
            "digest": "c" * 64,
            "description": "HyperFrames root skill",
        },
        {
            "canonical_id": "skill::antigravity_warm/hyperframes-audio",
            "kind": "skill",
            "name": "hyperframes-audio",
            "namespace": "antigravity_warm",
            "digest": "d" * 64,
            "description": "Audio sync and mixing in HyperFrames",
        },
        {
            "canonical_id": "skill::antigravity_warm/hyperframes-cli",
            "kind": "skill",
            "name": "hyperframes-cli",
            "namespace": "antigravity_warm",
            "digest": "e" * 64,
            "description": "CLI rendering for HyperFrames",
        },
    ]
    payload = build_subrouter_index(items)
    ids = [r["id"] for r in payload["subrouters"]]
    assert "plugin:impeccable-video" in ids
    assert "family:hyperframes" in ids

    by_id = {x["canonical_id"]: x for x in items}
    # Verify 100% of built routers load cleanly through load_subrouters
    tmp = Path(__file__).resolve().parents[2] / ".pytest_tmp_builder_check.json"
    try:
        tmp.write_text(json.dumps(payload), encoding="utf-8")
        loaded = load_subrouters(tmp, by_id)
        assert len(loaded) == len(payload["subrouters"])
    finally:
        tmp.unlink(missing_ok=True)
