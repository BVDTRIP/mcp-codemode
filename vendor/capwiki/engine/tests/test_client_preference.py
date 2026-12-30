from contextlib import contextmanager
import hashlib
import json

import pytest
import yaml

from engine.registry import Registry
from engine.retrieval import route
from engine.wiki_index import WikiIndex


@contextmanager
def _index_skills(tmp_path, skills):
    cards = tmp_path / "wiki/entities/capabilities"
    cards.mkdir(parents=True)
    output = tmp_path / "output"
    output.mkdir()
    roots = []
    items = []
    for namespace, name, summary in skills:
        root = tmp_path / namespace / name
        root.mkdir(parents=True)
        source = root / "SKILL.md"
        source.write_text(f"---\nname: {name}\ndescription: {summary}\n---\n", encoding="utf-8")
        roots.append((namespace, root))
        digest = hashlib.sha256(source.read_bytes()).hexdigest()
        item = {
            "canonical_id": f"skill::{namespace}/{name}",
            "kind": "skill",
            "key": name,
            "name": name,
            "namespace": namespace,
            "source_path": str(source),
            "digest": digest,
        }
        items.append(item)
        card = {
            **item,
            "title": name,
            "capability": name,
            "registry_id": item["canonical_id"],
            "source_revision": digest,
            "summary": summary,
        }
        (cards / f"{namespace}--{name}.md").write_text(
            "---\n" + yaml.safe_dump(card) + "---\n", encoding="utf-8"
        )
    (output / "phase0-canonical-inventory.json").write_text(json.dumps({"items": items}), encoding="utf-8")
    registry = Registry(output / "inventory.sqlite")
    registry.scan(roots)
    try:
        yield registry, cards
    finally:
        registry.close()


@pytest.fixture
def frontend_index(tmp_path):
    with _index_skills(tmp_path, [
        ("codex_warm", "component-workbench", "Build React frontend components"),
        ("antigravity_warm", "component-cookbook", "Build React frontend components"),
        ("antigravity_warm", "zustand-store-migration", "Migrate React Zustand stores"),
    ]) as index:
        yield index


@pytest.mark.parametrize("dedup", [True, False])
def test_codex_prefers_native_skill_for_comparable_evidence_at_limit_one(frontend_index, dedup):
    registry, cards = frontend_index
    result = route(registry, cards, "build react frontend components", limit=1,
                   client_catalog={"client": "codex"}, dedup=dedup)
    assert [item["canonical_id"] for item in result["recommendations"]] == [
        "skill::codex_warm/component-workbench"
    ]


@pytest.mark.parametrize(("catalog", "expected"), [
    ({"client": "antigravity"}, "skill::codex_warm/component-workbench"),
    (None, "skill::antigravity_warm/component-cookbook"),
])
def test_codex_preference_does_not_apply_to_other_callers(frontend_index, catalog, expected):
    registry, cards = frontend_index
    result = route(registry, cards, "build react frontend components", limit=1, client_catalog=catalog)
    assert [item["canonical_id"] for item in result["recommendations"]] == [expected]


def test_codex_keeps_stronger_foreign_specialist(frontend_index):
    registry, cards = frontend_index
    result = route(registry, cards, "react zustand store migration", limit=1, client_catalog={"client": "codex"})
    assert [item["canonical_id"] for item in result["recommendations"]] == [
        "skill::antigravity_warm/zustand-store-migration"
    ]


def test_codex_does_not_promote_an_excluded_native_skill(frontend_index):
    registry, cards = frontend_index
    result = route(registry, cards, "build react frontend components", limit=1,
                   client_catalog={"client": "codex"}, excluded_names=["component-workbench"])
    assert [item["canonical_id"] for item in result["recommendations"]] == [
        "skill::antigravity_warm/component-cookbook"
    ]


@pytest.mark.parametrize("dedup", [True, False])
@pytest.mark.parametrize("native_card_present", [True, False])
def test_codex_does_not_promote_a_skill_using_foreign_card_evidence(tmp_path, dedup, native_card_present):
    with _index_skills(tmp_path, [
        ("codex_warm", "workbench", "React frontend widget catalog"),
        ("antigravity_warm", "workbench", "Build React frontend components"),
        ("antigravity_warm", "component-guide", "Build React frontend components"),
    ]) as (registry, cards):
        if not native_card_present:
            (cards / "codex_warm--workbench.md").unlink()
        result = route(registry, cards, "build react frontend components", limit=1,
                       client_catalog={"client": "codex"}, dedup=dedup)
    assert [item["canonical_id"] for item in result["recommendations"]] == [
        "skill::antigravity_warm/component-guide"
    ]


@pytest.mark.parametrize(("specialist_score", "native_utility", "expected"), [
    (-25, 12, "specialist"),
    (-24, 15.99, "specialist"),
    (-24, 16, "workbench"),
])
def test_codex_preference_uses_native_utility_at_the_cutoff(specialist_score, native_utility, expected):
    specialist = {
        "name": "specialist",
        "canonical_id": "skill::antigravity_warm/specialist",
        "client_tier": 7,
        "matched_domain": "ui-design",
        "score": specialist_score,
    }
    workbench = {
        "name": "workbench",
        "canonical_id": "skill::codex_warm/workbench",
        "client_tier": 0,
        "matched_domain": "ui-design",
        "score": -22,
        "resolution": {"status": "FOUND", "matches": [{"path": "workbench/SKILL.md"}]},
    }
    ranked = [specialist, workbench]
    WikiIndex._prefer_codex_skills(
        ranked, {("workbench", "workbench/SKILL.md", "ui-design"): native_utility}
    )
    assert ranked[0]["name"] == expected
