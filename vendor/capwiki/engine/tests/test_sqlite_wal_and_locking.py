import inspect
import json
import os
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pytest

from engine import inventory, mcp_server
from engine.registry import Registry
from engine.skill_gateway import SkillGateway
from engine.wiki_index import WikiIndex


def _make_skill(folder: Path, name: str, description: str = "Test skill") -> Path:
    folder.mkdir(parents=True, exist_ok=True)
    skill_md = folder / "SKILL.md"
    skill_md.write_text(f"---\nname: {name}\ndescription: {description}\n---\nBody\n", encoding="utf-8")
    return skill_md


def test_registry_sqlite_wal_and_busy_timeout(tmp_path):
    db_path = tmp_path / "inventory.sqlite"
    reg = Registry(db_path)
    try:
        busy_timeout = reg.db.execute("PRAGMA busy_timeout").fetchone()[0]
        journal_mode = reg.db.execute("PRAGMA journal_mode").fetchone()[0]
        synchronous = reg.db.execute("PRAGMA synchronous").fetchone()[0]
        assert busy_timeout == 30000
        assert str(journal_mode).lower() == "wal"
        assert synchronous == 1  # NORMAL
    finally:
        reg.close()


def test_wiki_index_sqlite_wal_and_busy_timeout(tmp_path):
    (tmp_path / "output").mkdir(parents=True, exist_ok=True)
    (tmp_path / "wiki").mkdir(parents=True, exist_ok=True)
    reg = Registry(tmp_path / "output" / "inventory.sqlite")
    idx = WikiIndex(tmp_path, reg)
    try:
        busy_timeout = idx.db.execute("PRAGMA busy_timeout").fetchone()[0]
        journal_mode = idx.db.execute("PRAGMA journal_mode").fetchone()[0]
        synchronous = idx.db.execute("PRAGMA synchronous").fetchone()[0]
        assert busy_timeout == 30000
        assert str(journal_mode).lower() == "wal"
        assert synchronous == 1  # NORMAL
    finally:
        idx.close()
        reg.close()


def test_skill_gateway_sqlite_wal_and_busy_timeout(tmp_path):
    gw = SkillGateway(tmp_path, plugin_roots=[], skill_roots=[])
    try:
        busy_timeout = gw.db.execute("PRAGMA busy_timeout").fetchone()[0]
        journal_mode = gw.db.execute("PRAGMA journal_mode").fetchone()[0]
        synchronous = gw.db.execute("PRAGMA synchronous").fetchone()[0]
        assert busy_timeout == 30000
        assert str(journal_mode).lower() == "wal"
        assert synchronous == 1  # NORMAL
    finally:
        gw.close()


def test_concurrent_fingerprint_writes_are_atomic_and_clean(tmp_path):
    skill_root = tmp_path / "skills"
    _make_skill(skill_root / "alpha", "alpha")
    vault = tmp_path / "vault"
    output = vault / "output"
    output.mkdir(parents=True, exist_ok=True)

    assert hasattr(inventory, "_fingerprint_lock"), "inventory._fingerprint_lock must exist"
    assert hasattr(inventory, "_atomic_write_json"), "inventory._atomic_write_json must exist"

    errors = []
    barrier = threading.Barrier(6)

    def worker(idx: int):
        try:
            barrier.wait(timeout=10)
            for step in range(3):
                inventory.ensure_fresh_inventory(
                    vault,
                    roots=[("test", skill_root)],
                    catalogs=[],
                    force=True,
                )
                fp_file = output / "inventory-fingerprint.json"
                data = json.loads(fp_file.read_text(encoding="utf-8"))
                assert "roots" in data and "test" in data["roots"]
        except Exception as exc:
            errors.append((idx, exc))

    with ThreadPoolExecutor(max_workers=6) as pool:
        futures = [pool.submit(worker, i) for i in range(6)]
        for fut in futures:
            fut.result()

    assert not errors, f"Concurrent fingerprint writes raised errors: {errors}"
    fp_file = output / "inventory-fingerprint.json"
    assert fp_file.is_file()
    final_data = json.loads(fp_file.read_text(encoding="utf-8"))
    assert final_data["roots"]["test"][1] == 1

    leftover_tmp = list(output.glob("*.tmp"))
    leftover_lock = list(output.glob("*.lock"))
    assert leftover_tmp == [], f"Leftover temp files: {leftover_tmp}"
    assert leftover_lock == [], f"Leftover lock files: {leftover_lock}"


def test_stale_fingerprint_lock_is_recovered(tmp_path):
    assert hasattr(inventory, "_fingerprint_lock"), "inventory._fingerprint_lock must exist"
    lock_path = tmp_path / "inventory-fingerprint.lock"
    lock_path.write_text("999999\n", encoding="utf-8")
    stale_time = time.time() - 300
    os.utime(lock_path, (stale_time, stale_time))

    with inventory._fingerprint_lock(lock_path, timeout=2.0, stale_seconds=120.0):
        assert lock_path.exists()

    assert not lock_path.exists()


def test_mcp_and_compact_subrouter_test_does_not_leak_vault(tmp_path):
    from engine.tests.test_mcp_and_compact import (
        test_search_skills_exposes_only_verified_advisory_subrouters,
    )

    orig_vault = mcp_server.VAULT
    orig_subrouter = mcp_server._subrouter_suggestions
    params = inspect.signature(
        test_search_skills_exposes_only_verified_advisory_subrouters
    ).parameters
    try:
        assert "monkeypatch" in params, (
            "test_search_skills_exposes_only_verified_advisory_subrouters must use monkeypatch"
        )
        with pytest.MonkeyPatch.context() as mp:
            test_search_skills_exposes_only_verified_advisory_subrouters(tmp_path, mp)
        assert mcp_server.VAULT == orig_vault
        assert mcp_server._subrouter_suggestions is orig_subrouter
    finally:
        mcp_server.VAULT = orig_vault
        mcp_server._subrouter_suggestions = orig_subrouter
