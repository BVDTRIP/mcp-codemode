import json
from engine.context_reranker import (
    classify_task_context,
    score_candidate,
    memory_candidate_compatible,
    build_semantic_profile,
)
from engine.subrouter_index import family_context_for_skill
from engine.retrieval import _match_tier
from engine.wiki_index import WikiIndex


def test_exact_slug_boost_does_not_match_substring_inside_word():
    ctx = classify_task_context("planet", "")
    profile = build_semantic_profile(name="plan", summary="create an implementation plan")
    score, _, _ = score_candidate(
        ctx,
        {
            "name": "plan",
            "description": "create an implementation plan",
            "semantic_profile": profile,
            "is_active_in_prompt": True,
        },
    )
    # Without +10.0 false slug hijack, score must stay well below 5.0 (actually 0.0)
    assert score < 5.0


def test_memory_candidate_compatible_rejects_zero_overlap_on_single_word():
    ctx = classify_task_context("kubernetes", "")
    unrelated = {"name": "italian-cooking", "description": "pasta recipes and sauces"}
    assert memory_candidate_compatible(ctx, unrelated) is False


def test_family_context_for_skill_does_not_cross_kinds(tmp_path):
    sr_path = tmp_path / "subrouters.json"
    sr_path.write_text(json.dumps({
        "version": 1,
        "subrouters": [{
            "id": "sr-foo",
            "parent_id": "mcp::foo",
            "parent_revision": "rev1",
            "children": [{
                "canonical_id": "mcp::foo-helper",
                "source_revision": "rev2",
                "purpose": "helper tool",
                "triggers": ["foo helper"],
            }],
        }]
    }), encoding="utf-8")
    verified = {
        "mcp::foo": {"status": "FOUND", "source_revision": "rev1"},
        "mcp::foo-helper": {"status": "FOUND", "source_revision": "rev2"},
    }
    assert family_context_for_skill(sr_path, verified, "skill::cold/foo") == []
    assert len(family_context_for_skill(sr_path, verified, "mcp::foo")) == 1


def test_client_tier_parity_between_wiki_index_and_retrieval():
    # For caller 'antigravity', a foreign 'codex_warm' skill must have worse tier than 'cold' (5)
    t_wiki = WikiIndex._client_tier("skill::codex_warm/demo", "antigravity", "", "skill")
    t_ret = _match_tier({"source": "codex_warm", "path": ""}, "antigravity")
    assert t_wiki > 5
    assert t_ret > 5
