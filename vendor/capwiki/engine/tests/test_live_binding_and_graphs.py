"""TDD tests for Task 3: Live Binding, Ghost Card Pruning, Graph Pages, Subrouters & SkillGateway Parity."""
from __future__ import annotations

import hashlib
import json
import sqlite3
from pathlib import Path
from unittest.mock import patch

import pytest

from engine.phase0_binding import CanonicalInventory
from engine.phase0_graph_pages import _classify_domains
from engine.phase0_inventory import SOURCE_PRIORITY as INV_SOURCE_PRIORITY
from engine.phase0_inventory import init_queue_db
from engine.registry import Registry
from engine.skill_gateway import SkillGateway


def _write_skill(path: Path, name: str, description: str, body: str = "# Instructions\nDo work.\n") -> str:
    path.parent.mkdir(parents=True, exist_ok=True)
    content = f"---\nname: {name}\ndescription: \"{description}\"\n---\n\n{body}"
    path.write_text(content, encoding="utf-8")
    return hashlib.sha256(path.read_bytes()).hexdigest()


def test_source_priority_unified_and_plugin_beats_cold(tmp_path: Path) -> None:
    from engine.registry import SOURCE_PRIORITY as REG_SOURCE_PRIORITY

    assert INV_SOURCE_PRIORITY is REG_SOURCE_PRIORITY
    assert REG_SOURCE_PRIORITY["antigravity_plugins"] < REG_SOURCE_PRIORITY["cold"]
    assert REG_SOURCE_PRIORITY["antigravity_builtin"] < REG_SOURCE_PRIORITY["cold"]

    db_path = tmp_path / "phase0-queue.sqlite"
    init_queue_db(db_path, {"items": []})
    conn = sqlite3.connect(db_path)
    try:
        mode = conn.execute("PRAGMA journal_mode").fetchone()[0]
    finally:
        conn.close()
    assert mode.lower() == "wal"


def test_live_binding_rebinds_deduplicated_mirror_on_key_and_digest(tmp_path: Path) -> None:
    plugin_root = tmp_path / "plugins"
    cold_root = tmp_path / "cold"
    plugin_skill = plugin_root / "my-plug" / "skills" / "alpha-tool" / "SKILL.md"
    cold_skill = cold_root / "alpha-tool" / "SKILL.md"

    digest = _write_skill(plugin_skill, "alpha-tool", "Alpha helper")
    digest_cold = _write_skill(cold_skill, "alpha-tool", "Alpha helper")
    assert digest == digest_cold

    reg = Registry(tmp_path / "inventory.sqlite")
    try:
        reg.scan([("antigravity_plugins", plugin_root), ("cold", cold_root)])
        # Registry deduplicated (key, digest) to the higher-priority plugin path.
        resolved = reg.resolve(["alpha-tool"])[0]["matches"]
        assert len(resolved) == 1
        assert resolved[0]["path"] == str(plugin_skill)
        assert str(cold_skill) not in resolved[0]["locations"]

        inv_path = tmp_path / "phase0-canonical-inventory.json"
        inv_path.write_text(
            json.dumps({
                "items": [{
                    "canonical_id": "skill::alpha-tool",
                    "kind": "skill",
                    "key": "alpha-tool",
                    "name": "alpha-tool",
                    "namespace": "cold",
                    "source_path": str(cold_skill),
                    "digest": digest,
                }]
            }),
            encoding="utf-8",
        )
        canonical = CanonicalInventory(inv_path)
        fields = {
            "canonical_id": "skill::alpha-tool",
            "registry_id": "skill::alpha-tool",
            "kind": "skill",
            "capability": "alpha-tool",
            "namespace": "cold",
            "source_revision": digest,
            "source_path": str(cold_skill),
        }
        bindings = canonical.skill_matches(reg, fields)
        assert len(bindings) == 1
        assert bindings[0]["path"] == str(plugin_skill)
        assert bindings[0]["canonical_id"] == "skill::alpha-tool"

        # Fail-closed when digest does NOT match
        fields_wrong = {**fields, "source_revision": "0" * 64}
        assert canonical.skill_matches(reg, fields_wrong) == []
    finally:
        reg.close()


def test_prune_removed_cards_archives_orphans_idempotently(tmp_path: Path) -> None:
    from engine.maintenance import prune_removed_cards

    vault = tmp_path / "vault"
    out = vault / "output"
    out.mkdir(parents=True)
    cap_dir = vault / "wiki" / "entities" / "capabilities"
    cap_dir.mkdir(parents=True)

    active_card = cap_dir / "active-one.md"
    active_card.write_text(
        "---\ntitle: Active One\ncanonical_id: skill::active-one\nkind: skill\n---\n# Active\n",
        encoding="utf-8",
    )
    orphan_1 = cap_dir / "ghost-one.md"
    orphan_1.write_text(
        "---\ntitle: Ghost One\ncanonical_id: skill::ghost-one\nkind: skill\n---\n# Ghost 1\n",
        encoding="utf-8",
    )
    orphan_2 = cap_dir / "nested" / "ghost-two.md"
    orphan_2.parent.mkdir(parents=True)
    orphan_2.write_text(
        "---\ntitle: Ghost Two\ncanonical_id: skill::ghost-two\nkind: skill\n---\n# Ghost 2\n",
        encoding="utf-8",
    )

    (out / "phase0-canonical-inventory.json").write_text(
        json.dumps({"items": [{"canonical_id": "skill::active-one", "kind": "skill", "key": "active-one"}]}),
        encoding="utf-8",
    )

    archive_dir = vault / "backups" / "pre-audit-2026-12-28" / "removed_cards"
    res1 = prune_removed_cards(vault, archive_dir=archive_dir)
    assert res1["pruned_count"] == 2
    assert active_card.is_file()
    assert not orphan_1.exists()
    assert not orphan_2.exists()
    assert (archive_dir / "capabilities" / "ghost-one.md").is_file()
    assert (archive_dir / "capabilities" / "nested" / "ghost-two.md").is_file()

    # Idempotent second run
    res2 = prune_removed_cards(vault, archive_dir=archive_dir)
    assert res2["pruned_count"] == 0


def test_classify_domains_does_not_swallow_non_ai_skills_into_ai_and_agents() -> None:
    frontend_entity = {
        "capability": "react-tailwind-skill",
        "title": "React Tailwind Skill",
        "namespace": "cold",
        "summary": "Skill for building responsive React UI components with Tailwind CSS.",
        "tags": ["skill", "frontend"],
        "domains": [],
        "aliases": [],
    }
    doms = _classify_domains(frontend_entity)
    assert "ai-and-agents" not in doms
    assert "frontend-and-ui" in doms

    ai_entity = {
        "capability": "llm-agent-orchestrator",
        "title": "LLM Agent Orchestrator",
        "namespace": "cold",
        "summary": "Orchestrate LLM subagents and RAG prompts with MCP.",
        "tags": ["skill"],
        "domains": [],
        "aliases": [],
    }
    assert "ai-and-agents" in _classify_domains(ai_entity)


def test_wiki_index_populates_graph_neighbors_from_verified_edges(tmp_path: Path) -> None:
    from engine.wiki_index import refresh_index

    vault = tmp_path / "vault"
    out = vault / "output"
    out.mkdir(parents=True)
    cold_root = tmp_path / "cold"
    alpha_md = cold_root / "alpha-skill" / "SKILL.md"
    beta_md = cold_root / "beta-skill" / "SKILL.md"
    d_alpha = _write_skill(alpha_md, "alpha-skill", "Alpha skill description")
    d_beta = _write_skill(beta_md, "beta-skill", "Beta skill description")

    reg = Registry(out / "inventory.sqlite")
    try:
        reg.scan([("cold", cold_root)])

        items = [
            {
                "canonical_id": "skill::alpha-skill",
                "kind": "skill",
                "key": "alpha-skill",
                "name": "alpha-skill",
                "namespace": "cold",
                "source_path": str(alpha_md),
                "digest": d_alpha,
                "aliases": [],
            },
            {
                "canonical_id": "skill::beta-skill",
                "kind": "skill",
                "key": "beta-skill",
                "name": "beta-skill",
                "namespace": "cold",
                "source_path": str(beta_md),
                "digest": d_beta,
                "aliases": [],
            },
        ]
        (out / "phase0-canonical-inventory.json").write_text(json.dumps({"items": items}), encoding="utf-8")
        (out / "subrouters.json").write_text(
            json.dumps({
                "version": 1,
                "subrouters": [{
                    "id": "family:alpha",
                    "parent_id": "skill::alpha-skill",
                    "parent_revision": d_alpha,
                    "children": [{
                        "canonical_id": "skill::beta-skill",
                        "source_revision": d_beta,
                        "triggers": ["beta-skill"],
                        "purpose": "Companion beta skill",
                    }],
                }],
            }),
            encoding="utf-8",
        )

        cap_dir = vault / "wiki" / "entities" / "capabilities"
        cap_dir.mkdir(parents=True)
        for it in items:
            (cap_dir / f"{it['key']}.md").write_text(
                f"---\ntitle: {it['name']}\ncanonical_id: {it['canonical_id']}\nregistry_id: {it['canonical_id']}\n"
                f"kind: skill\ncapability: {it['name']}\nnamespace: cold\n"
                f"source_revision: {it['digest']}\nsource_path: {it['source_path']}\n---\n# {it['name']}\n",
                encoding="utf-8",
            )

        refresh_index(vault, reg)

        rdb = sqlite3.connect(out / "phase0-retrieval.sqlite")
        try:
            rows = {
                cid: json.loads(meta).get("graph_neighbors", [])
                for cid, meta in rdb.execute("SELECT canonical_id, metadata FROM pages")
            }
        finally:
            rdb.close()
        assert "skill::beta-skill" in rows["skill::alpha-skill"]
        assert "skill::alpha-skill" in rows["skill::beta-skill"]
    finally:
        reg.close()


def test_skill_gateway_policy_dedup_edges_rerank_and_recursive_fingerprint(tmp_path: Path) -> None:
    vault = tmp_path / "vault"
    out = vault / "output"
    out.mkdir(parents=True)
    plugin_root = tmp_path / "plugins"
    cold_root = tmp_path / "cold"

    # 1. Superpowers plugin & skill must be excluded
    (plugin_root / "superpowers").mkdir(parents=True)
    (plugin_root / "superpowers" / "plugin.json").write_text(json.dumps({"name": "superpowers"}), encoding="utf-8")
    _write_skill(plugin_root / "superpowers" / "skills" / "brainstorming" / "SKILL.md", "brainstorming", "Superpowers skill")

    # 2. Duplicate (key, sha256) across plugin and cold -> deduplicated to 1 (plugin wins)
    (plugin_root / "alpha-pack").mkdir(parents=True)
    (plugin_root / "alpha-pack" / "plugin.json").write_text(json.dumps({"name": "alpha-pack"}), encoding="utf-8")
    d_alpha = _write_skill(plugin_root / "alpha-pack" / "skills" / "alpha-core" / "SKILL.md", "alpha-core", "Alpha core tool")
    _write_skill(cold_root / "mirrors" / "alpha-core" / "SKILL.md", "alpha-core", "Alpha core tool")

    # 3. Companion skill in nested cold folder
    nested_beta = cold_root / "nested" / "sub" / "beta-helper" / "SKILL.md"
    d_beta = _write_skill(nested_beta, "beta-helper", "Beta helper tool")

    # 4. Subrouters with canonical_id containing `skill::` prefix and a dangling ghost target
    (out / "subrouters.json").write_text(
        json.dumps({
            "version": 1,
            "subrouters": [{
                "id": "family:alpha",
                "parent_id": "skill::alpha-core",
                "parent_revision": d_alpha,
                "children": [
                    {
                        "canonical_id": "skill::beta-helper",
                        "source_revision": d_beta,
                        "triggers": ["beta-helper"],
                        "purpose": "Beta companion",
                    },
                    {
                        "canonical_id": "skill::ghost-missing-skill",
                        "source_revision": "deadbeef",
                        "triggers": ["ghost"],
                        "purpose": "Does not exist",
                    },
                ],
            }],
        }),
        encoding="utf-8",
    )

    gw = SkillGateway(
        vault,
        plugin_roots=[("antigravity_plugins", plugin_root)],
        skill_roots=[("cold", cold_root)],
    )
    try:
        gw.sync(force=True)

        # Superpowers excluded
        sp_plugins = gw.db.execute("SELECT COUNT(*) FROM gateway_plugins WHERE LOWER(plugin_id) LIKE '%superpowers%'").fetchone()[0]
        sp_skills = gw.db.execute("SELECT COUNT(*) FROM gateway_skills WHERE LOWER(skill_id) LIKE '%superpowers%'").fetchone()[0]
        assert sp_plugins == 0
        assert sp_skills == 0

        # Exact (key, sha256) deduplicated (plugin wins over cold mirror)
        alpha_rows = gw.db.execute("SELECT skill_id, provenance FROM gateway_skills WHERE key='alpha-core'").fetchall()
        assert len(alpha_rows) == 1
        assert alpha_rows[0]["provenance"] == "plugin"

        # Complementary edges normalized & dangling ghost skipped
        comp_edges = gw.db.execute(
            "SELECT source_id, target_ref, target_id FROM gateway_edges WHERE relation='complementary'"
        ).fetchall()
        assert len(comp_edges) == 1
        assert comp_edges[0]["target_id"].endswith("beta-helper")
        assert all(e["target_id"] != "" for e in comp_edges)

        # rerank_candidates receives real skill name (not skill_id) as `name`
        captured: list[dict] = []
        from engine.context_reranker import rerank_candidates as real_rerank

        def spy_rerank(ctx, candidates):
            captured.extend(candidates)
            return real_rerank(ctx, candidates)

        with patch("engine.skill_gateway.rerank_candidates", side_effect=spy_rerank):
            res = gw.search_skills_unified(query="alpha-core")
            assert res["count"] >= 1
        assert captured
        assert any(c["name"] == "alpha-core" for c in captured)
        assert all(not c["name"].startswith("skill::") for c in captured)

        # Recursive NTFS fingerprint detects nested SKILL.md edits
        fp_before = gw._compute_fingerprint()
        _write_skill(nested_beta, "beta-helper", "Beta helper tool UPDATED v2")
        fp_after = gw._compute_fingerprint()
        assert fp_before != fp_after
        sync_res = gw.sync(force=False)
        assert sync_res["refreshed"] is True
    finally:
        gw.close()
