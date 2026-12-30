"""TDD tests for W1.3: Cross-process fingerprint TTL, WikiIndex reuse, and mtime caches."""
from __future__ import annotations

import json
import os
import time
from pathlib import Path
from unittest.mock import Mock

import pytest

from engine import feedback, inventory, mcp_server, phase0_binding, retrieval, subrouter_index
from engine.registry import Registry
from engine.wiki_index import WikiIndex


def _make_skill(folder: Path, name: str, description: str = "Test skill") -> Path:
    folder.mkdir(parents=True, exist_ok=True)
    skill_md = folder / "SKILL.md"
    skill_md.write_text(
        f"---\nname: {name}\ndescription: {description}\n---\n# {name}\nBody\n",
        encoding="utf-8",
    )
    return skill_md


# ---------------------------------------------------------------------------
# (a) & (b) Cross-process persisted checked_at TTL in engine/inventory.py
# ---------------------------------------------------------------------------


def test_ensure_fresh_inventory_skips_walk_within_ttl(tmp_path, monkeypatch):
    """Within TTL, ensure_fresh_inventory() performs 0 calls to compute_fingerprint()."""
    skill_root = tmp_path / "skills"
    _make_skill(skill_root / "alpha", "alpha")
    vault = tmp_path / "vault"
    roots = [("test", skill_root)]

    monkeypatch.setenv("ACW_FINGERPRINT_TTL_SEC", "90")
    first = inventory.ensure_fresh_inventory(vault, roots=roots, catalogs=[])
    assert first["refreshed"] is True

    fp_path = vault / "output" / "inventory-fingerprint.json"
    fp_data = json.loads(fp_path.read_text(encoding="utf-8"))
    assert isinstance(fp_data.get("checked_at"), (int, float))
    assert abs(time.time() - fp_data["checked_at"]) < 10.0

    # Simulate a fresh process (no in-memory state needed; reads checked_at from disk)
    spy_fp = Mock(wraps=inventory.compute_fingerprint)
    monkeypatch.setattr(inventory, "compute_fingerprint", spy_fp)

    second = inventory.ensure_fresh_inventory(vault, roots=roots, catalogs=[])
    assert second["refreshed"] is False
    assert spy_fp.call_count == 0


def test_ensure_fresh_inventory_force_refresh_and_expired_ttl(tmp_path, monkeypatch):
    """With force_refresh=True, expired checked_at, or TTL=0, compute_fingerprint() IS called and checked_at updates."""
    skill_root = tmp_path / "skills"
    _make_skill(skill_root / "alpha", "alpha")
    vault = tmp_path / "vault"
    roots = [("test", skill_root)]

    monkeypatch.setenv("ACW_FINGERPRINT_TTL_SEC", "90")
    inventory.ensure_fresh_inventory(vault, roots=roots, catalogs=[])

    fp_path = vault / "output" / "inventory-fingerprint.json"
    fp_data = json.loads(fp_path.read_text(encoding="utf-8"))
    old_ts = time.time() - 500.0
    fp_data["checked_at"] = old_ts
    fp_path.write_text(json.dumps(fp_data), encoding="utf-8")

    spy_fp = Mock(wraps=inventory.compute_fingerprint)
    monkeypatch.setattr(inventory, "compute_fingerprint", spy_fp)

    # Expired TTL -> must walk and refresh checked_at without rebuilding unchanged DB
    res_expired = inventory.ensure_fresh_inventory(vault, roots=roots, catalogs=[])
    assert res_expired["refreshed"] is False
    assert spy_fp.call_count == 1
    updated_fp = json.loads(fp_path.read_text(encoding="utf-8"))
    assert updated_fp["checked_at"] > old_ts + 400.0

    # force_refresh=True -> must bypass TTL and call compute_fingerprint
    spy_fp.reset_mock()
    res_forced = inventory.ensure_fresh_inventory(vault, roots=roots, catalogs=[], force_refresh=True)
    assert res_forced["refreshed"] is True
    assert spy_fp.call_count == 1

    # ACW_FINGERPRINT_TTL_SEC=0 -> disables TTL
    spy_fp.reset_mock()
    monkeypatch.setenv("ACW_FINGERPRINT_TTL_SEC", "0")
    res_disabled = inventory.ensure_fresh_inventory(vault, roots=roots, catalogs=[])
    assert res_disabled["refreshed"] is False
    assert spy_fp.call_count == 1


# ---------------------------------------------------------------------------
# (c) _verified_feedback_binding() must NOT call ensure_fresh_inventory()
# ---------------------------------------------------------------------------


def test_verified_feedback_binding_does_not_call_ensure_fresh_inventory(tmp_path, monkeypatch):
    skill_root = tmp_path / "skills"
    _make_skill(skill_root / "beta", "beta", "Beta skill")
    vault = tmp_path / "vault"
    inventory.ensure_fresh_inventory(vault, roots=[("cold", skill_root)], catalogs=[])

    monkeypatch.setattr(mcp_server, "VAULT", vault)
    spy_fresh = Mock(side_effect=AssertionError("ensure_fresh_inventory must not be called"))
    monkeypatch.setattr(mcp_server, "ensure_fresh_inventory", spy_fresh)

    binding = mcp_server._verified_feedback_binding("beta", None)
    assert binding is not None
    assert binding["skill"] == "beta"
    assert spy_fresh.call_count == 0


# ---------------------------------------------------------------------------
# (d) _run_batch_search() reuses WikiIndex across multiple batch slots
# ---------------------------------------------------------------------------


def test_run_batch_search_reuses_wiki_index_across_slots(tmp_path, monkeypatch):
    skill_root = tmp_path / "skills"
    _make_skill(skill_root / "alpha", "alpha", "Alpha python caching skill")
    _make_skill(skill_root / "beta", "beta", "Beta pytest testing skill")
    vault = tmp_path / "vault"
    (vault / "output").mkdir(parents=True, exist_ok=True)
    (vault / "wiki" / "entities" / "capabilities").mkdir(parents=True, exist_ok=True)
    inventory.ensure_fresh_inventory(vault, roots=[("cold", skill_root)], catalogs=[])
    (vault / "output" / "phase0-canonical-inventory.json").write_text(
        json.dumps({"items": []}),
        encoding="utf-8",
    )

    monkeypatch.setattr(mcp_server, "VAULT", vault)
    monkeypatch.setattr(mcp_server, "ensure_fresh_inventory", Mock(return_value={"refreshed": False}))
    monkeypatch.setattr(mcp_server, "_safe_log_usage", Mock())
    monkeypatch.setattr(mcp_server, "load_antigravity_catalog", lambda: {"client": "antigravity"})
    monkeypatch.setattr(mcp_server, "_memory_mode", lambda: "legacy")
    monkeypatch.setattr(mcp_server, "recall_memory_skills", Mock(return_value=[]))

    init_count = 0
    real_init = WikiIndex.__init__

    def counting_init(self, *args, **kwargs):
        nonlocal init_count
        init_count += 1
        return real_init(self, *args, **kwargs)

    monkeypatch.setattr(WikiIndex, "__init__", counting_init)

    result = mcp_server.search_skills(
        queries=[
            {"context": "caching", "query": "python caching", "limit": 2},
            {"context": "testing", "query": "pytest testing", "limit": 2},
            {"context": "perf", "query": "alpha beta", "limit": 2},
        ],
        client="antigravity",
    )
    assert result.structured_content["run"]["groups"]
    assert init_count == 1, f"Expected WikiIndex to be instantiated once across 3 slots, got {init_count}"


# ---------------------------------------------------------------------------
# (e) mtime-keyed in-memory caches: CanonicalInventory, subrouter_index, feedback
# ---------------------------------------------------------------------------


def test_canonical_inventory_mtime_cache_hits_and_invalidates(tmp_path, monkeypatch):
    inv_path = tmp_path / "phase0-canonical-inventory.json"
    item1 = {
        "canonical_id": "skill::cold/one",
        "kind": "skill",
        "key": "one",
        "namespace": "cold",
        "digest": "abc",
        "source_path": str(tmp_path / "one.md"),
    }
    inv_path.write_text(json.dumps({"items": [item1]}), encoding="utf-8")

    parse_calls = 0
    real_loads = phase0_binding.json.loads

    def counting_loads(*args, **kwargs):
        nonlocal parse_calls
        parse_calls += 1
        return real_loads(*args, **kwargs)

    monkeypatch.setattr(phase0_binding.json, "loads", counting_loads)

    ci1 = phase0_binding.CanonicalInventory(inv_path)
    ci2 = phase0_binding.CanonicalInventory(inv_path)
    assert "skill::cold/one" in ci1.items
    assert "skill::cold/one" in ci2.items
    assert parse_calls == 1, f"Expected 1 JSON parse for unchanged file, got {parse_calls}"

    # Mutating returned dict must not corrupt cache
    ci1.items["injected"] = {"canonical_id": "injected"}
    ci3 = phase0_binding.CanonicalInventory(inv_path)
    assert "injected" not in ci3.items
    assert parse_calls == 1

    # Modifying the file (different size/mtime) must invalidate cache immediately
    item2 = {**item1, "canonical_id": "skill::cold/two", "key": "two"}
    inv_path.write_text(json.dumps({"items": [item1, item2]}), encoding="utf-8")
    ci4 = phase0_binding.CanonicalInventory(inv_path)
    assert "skill::cold/two" in ci4.items
    assert parse_calls == 2


def test_subrouter_index_mtime_cache_hits_and_invalidates(tmp_path, monkeypatch):
    sr_path = tmp_path / "subrouters.json"
    payload1 = {
        "version": 1,
        "subrouters": [
            {
                "id": "family:test",
                "parent_id": "skill::cold/parent",
                "parent_revision": "rev1",
                "children": [
                    {
                        "canonical_id": "skill::cold/child",
                        "source_revision": "rev2",
                        "triggers": ["alpha"],
                        "purpose": "Alpha child",
                    }
                ],
            }
        ],
    }
    sr_path.write_text(json.dumps(payload1), encoding="utf-8")

    parse_calls = 0
    real_loads = subrouter_index.json.loads

    def counting_loads(*args, **kwargs):
        nonlocal parse_calls
        parse_calls += 1
        return real_loads(*args, **kwargs)

    monkeypatch.setattr(subrouter_index.json, "loads", counting_loads)

    verified = {
        "skill::cold/parent": {"digest": "rev1"},
        "skill::cold/child": {"digest": "rev2"},
    }
    r1 = subrouter_index.load_subrouters(sr_path, verified)
    r2 = subrouter_index.load_subrouters(sr_path, verified)
    assert len(r1) == 1 and len(r2) == 1
    assert parse_calls == 1, f"Expected 1 JSON parse for unchanged subrouters.json, got {parse_calls}"

    # Modify file -> must invalidate immediately
    payload2 = {"version": 1, "subrouters": []}
    sr_path.write_text(json.dumps(payload2), encoding="utf-8")
    r3 = subrouter_index.load_subrouters(sr_path, verified)
    assert r3 == []
    assert parse_calls == 2


def test_feedback_list_stage_mtime_cache_hits_and_invalidates(tmp_path, monkeypatch):
    vault = tmp_path / "vault"
    feedback.record_usage_event(vault, "alpha", "recommended", tier="cold", task="test one")

    parse_calls = 0
    real_loads = feedback.json.loads

    def counting_loads(*args, **kwargs):
        nonlocal parse_calls
        parse_calls += 1
        return real_loads(*args, **kwargs)

    monkeypatch.setattr(feedback.json, "loads", counting_loads)

    rows1 = feedback.list_stage(vault, "USAGE")
    rows2 = feedback.list_stage(vault, "USAGE")
    assert len(rows1) == 1 and len(rows2) == 1
    assert parse_calls == 1, f"Expected 1 JSONL parse for unchanged file, got {parse_calls}"

    # Mutating returned list or record must not corrupt cache
    rows1.append({"skill": "corrupt"})
    rows1[0]["skill"] = "mutated"
    rows3 = feedback.list_stage(vault, "USAGE")
    assert len(rows3) == 1
    assert rows3[0]["skill"] == "alpha"
    assert parse_calls == 1

    # Appending a new event changes file size/mtime -> must invalidate immediately
    feedback.record_usage_event(vault, "beta", "selected", tier="cold", task="test two")
    rows4 = feedback.list_stage(vault, "USAGE")
    assert len(rows4) == 2
    assert parse_calls == 3  # 1 initial + 2 lines on re-parse


# ---------------------------------------------------------------------------
# (f) Thread-safety (SQLite check_same_thread + generation invalidation) & catalog-aware WikiIndex cache
# ---------------------------------------------------------------------------


def test_concurrent_multithreaded_search_and_feedback_binding_no_sqlite_thread_error(tmp_path, monkeypatch):
    """Concurrent tool calls on worker threads must never hit SQLite ProgrammingError or close-under-feet races."""
    import threading
    from concurrent.futures import ThreadPoolExecutor

    skill_root = tmp_path / "skills"
    _make_skill(skill_root / "alpha", "alpha", "Alpha python caching skill")
    vault = tmp_path / "vault"
    (vault / "output").mkdir(parents=True, exist_ok=True)
    (vault / "wiki" / "entities" / "capabilities").mkdir(parents=True, exist_ok=True)
    inventory.ensure_fresh_inventory(vault, roots=[("cold", skill_root)], catalogs=[])
    (vault / "output" / "phase0-canonical-inventory.json").write_text(
        json.dumps({"items": []}),
        encoding="utf-8",
    )

    monkeypatch.setattr(mcp_server, "VAULT", vault)
    monkeypatch.setattr(mcp_server, "ensure_fresh_inventory", Mock(return_value={"refreshed": False}))
    monkeypatch.setattr(mcp_server, "_safe_log_usage", Mock())
    monkeypatch.setattr(mcp_server, "load_antigravity_catalog", lambda: {"client": "antigravity"})
    monkeypatch.setattr(mcp_server, "_memory_mode", lambda: "legacy")
    monkeypatch.setattr(mcp_server, "recall_memory_skills", Mock(return_value=[]))

    barrier = threading.Barrier(2)
    errors = []

    def worker(worker_id: int):
        try:
            barrier.wait(timeout=10)
            for i in range(4):
                res = mcp_server.search_skills(query="python caching", client="antigravity")
                assert res.structured_content["run"]["backend"] == "capability-wiki"
                binding = mcp_server._verified_feedback_binding("alpha", None)
                assert binding is not None and binding["skill"] == "alpha"
                if worker_id == 0 and i == 1:
                    mcp_server._invalidate_runtime_caches(vault)
        except Exception as exc:
            errors.append((worker_id, exc))
        finally:
            mcp_server._close_thread_caches_for_vault(str(vault.resolve()))

    try:
        with ThreadPoolExecutor(max_workers=2) as pool:
            futs = [pool.submit(worker, i) for i in range(2)]
            for fut in futs:
                fut.result()
        assert not errors, f"Concurrent worker threads failed: {errors}"
    finally:
        mcp_server._close_thread_caches_for_vault(str(vault.resolve()))


def test_wiki_index_cache_invalidates_when_catalog_changes(tmp_path):
    """_acquire_wiki_index() must rebuild WikiIndex when catalog object changes."""
    skill_root = tmp_path / "skills"
    _make_skill(skill_root / "alpha", "alpha", "Alpha skill")
    vault = tmp_path / "vault"
    (vault / "output").mkdir(parents=True, exist_ok=True)
    (vault / "wiki" / "entities" / "capabilities").mkdir(parents=True, exist_ok=True)
    inventory.ensure_fresh_inventory(vault, roots=[("cold", skill_root)], catalogs=[])
    (vault / "output" / "phase0-canonical-inventory.json").write_text(
        json.dumps({"items": []}),
        encoding="utf-8",
    )

    try:
        reg, _ = mcp_server._acquire_registry(vault)
        cat_a = {"client": "antigravity", "v": 1}
        cat_b = {"client": "antigravity", "v": 2}

        idx1 = mcp_server._acquire_wiki_index(vault, reg, "antigravity", cat_a)
        idx2 = mcp_server._acquire_wiki_index(vault, reg, "antigravity", cat_a)
        assert idx1 is not None
        assert idx2 is idx1

        idx3 = mcp_server._acquire_wiki_index(vault, reg, "antigravity", cat_b)
        assert idx3 is not None
        assert idx3 is not idx1
        assert idx3.catalog is cat_b
    finally:
        mcp_server._close_thread_caches_for_vault(str(vault.resolve()))

