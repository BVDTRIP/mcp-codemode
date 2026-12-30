import os
import sqlite3
from pathlib import Path
from unittest.mock import patch
import pytest
from engine import active_to_cold_migrator as mig
from engine.unified_store import _atomic_replace_windows_safe
from engine.maintenance import prune_removed_cards
from engine.resource_safety import safe_read_resource
from engine.subrouter_index import load_subrouters


def test_copy_tree_resilient_records_file_symlink_as_skipped(tmp_path):
    src = tmp_path / "src_skill"
    dst = tmp_path / "dst_skill"
    src.mkdir()
    link_f = src / "linked.txt"
    link_f.write_text("data", encoding="utf-8")

    orig_is_link = mig._is_link
    with patch.object(mig, "_is_link", side_effect=lambda p: p == link_f or orig_is_link(p)):
        skipped = mig._copy_tree_resilient(src, dst)
    assert any("linked.txt" in s for s in skipped)


def test_atomic_replace_removes_stale_wal_and_shm_sidecars(tmp_path):
    src = tmp_path / "new.sqlite"
    dst = tmp_path / "capwiki.sqlite"
    src.write_bytes(b"NEWDB")
    dst.write_bytes(b"OLDDB")
    wal = Path(f"{dst}-wal")
    shm = Path(f"{dst}-shm")
    wal.write_bytes(b"STALE_WAL")
    shm.write_bytes(b"STALE_SHM")

    _atomic_replace_windows_safe(src, dst)
    assert dst.read_bytes() == b"NEWDB"
    assert not wal.exists()
    assert not shm.exists()


def test_prune_removed_cards_uses_unique_archive_and_moves_files(tmp_path):
    entities = tmp_path / "wiki" / "entities"
    entities.mkdir(parents=True)
    card = entities / "ghost.md"
    card.write_text("---\ntitle: ghost\n---\n", encoding="utf-8")

    with patch("engine.maintenance.find_ghost_removed_cards", return_value=[card]):
        r1 = prune_removed_cards(tmp_path)
    assert r1["pruned_count"] == 1
    assert not card.exists()
    assert Path(r1["archived_paths"][0]).is_file()
    assert "pre-audit-2026-12-28" not in r1["archive_dir"]
    assert "reconcile-removed" in r1["archive_dir"]


def test_atomic_replace_preserves_sqlite_wal_consistency_with_active_reader(tmp_path):
    dst = tmp_path / "capwiki.sqlite"
    src = tmp_path / "new.sqlite"

    c_dst = sqlite3.connect(str(dst))
    c_dst.execute("PRAGMA journal_mode=WAL")
    c_dst.execute("CREATE TABLE t (v TEXT)")
    c_dst.execute("INSERT INTO t VALUES ('old')")
    c_dst.commit()

    # Keep an active reader open so WAL sidecar exists
    reader = sqlite3.connect(str(dst))
    assert reader.execute("SELECT v FROM t").fetchall() == [("old",)]

    c_src = sqlite3.connect(str(src))
    c_src.execute("CREATE TABLE t (v TEXT)")
    c_src.execute("INSERT INTO t VALUES ('new')")
    c_src.commit()
    c_src.close()

    try:
        _atomic_replace_windows_safe(src, dst)
        verify = sqlite3.connect(str(dst))
        try:
            assert verify.execute("SELECT v FROM t").fetchall() == [("new",)]
        finally:
            verify.close()
    finally:
        reader.close()
        c_dst.close()


def test_prune_removed_cards_avoids_overwriting_same_day_archive(tmp_path):
    entities = tmp_path / "wiki" / "entities"
    entities.mkdir(parents=True)
    archive = tmp_path / "backups" / "reconcile-removed" / "2026-12-29"

    card = entities / "ghost.md"
    card.write_text("v1", encoding="utf-8")
    with patch("engine.maintenance.find_ghost_removed_cards", return_value=[card]):
        r1 = prune_removed_cards(tmp_path, archive_dir=archive)

    card.write_text("v2", encoding="utf-8")
    with patch("engine.maintenance.find_ghost_removed_cards", return_value=[card]):
        r2 = prune_removed_cards(tmp_path, archive_dir=archive)

    p1 = Path(r1["archived_paths"][0])
    p2 = Path(r2["archived_paths"][0])
    assert p1 != p2
    assert p1.read_text(encoding="utf-8") == "v1"
    assert p2.read_text(encoding="utf-8") == "v2"


def test_safe_read_resource_blocks_nul_byte_past_8192(tmp_path):
    refs = tmp_path / "references"
    refs.mkdir()
    f = refs / "sneaky.txt"
    f.write_bytes(b"a" * 9000 + b"\x00" + b"tail")
    res = safe_read_resource(tmp_path, "references/sneaky.txt", max_bytes=32768)
    assert not res.ok
    assert res.is_binary


def test_load_subrouters_handles_null_subrouters_without_type_error(tmp_path):
    p = tmp_path / "subrouters.json"
    p.write_text('{"version": 1, "subrouters": null}', encoding="utf-8")
    assert load_subrouters(p, {}) == []
