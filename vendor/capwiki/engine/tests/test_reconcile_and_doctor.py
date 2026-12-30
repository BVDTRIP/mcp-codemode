from __future__ import annotations

import json
import os
import sqlite3
import subprocess
import sys
import time
from pathlib import Path
from unittest import mock

import pytest

from engine import active_to_cold_migrator as migrator
from engine.maintenance import doctor, reconcile
from engine.registry import Registry
from engine.unified_store import build_unified_store


def _make_skill(root: Path, slug: str, description: str, body: str = "Body text") -> Path:
    sdir = root / slug
    sdir.mkdir(parents=True, exist_ok=True)
    sf = sdir / "SKILL.md"
    sf.write_text(
        f"---\nname: {slug}\ndescription: {description}\n---\n# {slug}\n\n{body}\n",
        encoding="utf-8",
    )
    return sf


def _make_entity_card(
    vault: Path,
    rel_subpath: str,
    canonical_id: str,
    title: str,
    *,
    status: str = "ACTIVE",
    source_revision: str = "abc123",
) -> Path:
    card = vault / "wiki" / "entities" / rel_subpath
    card.parent.mkdir(parents=True, exist_ok=True)
    card.write_text(
        "---\n"
        f"canonical_id: {canonical_id}\n"
        f"title: {title}\n"
        f"status: {status}\n"
        f"kind: skill\n"
        f"source_revision: {source_revision}\n"
        "---\n"
        f"# {title}\n",
        encoding="utf-8",
    )
    return card


def _setup_temp_vault(tmp_path: Path) -> tuple[Path, Path, Path]:
    vault = tmp_path / "vault"
    (vault / "output").mkdir(parents=True, exist_ok=True)
    (vault / "wiki" / "entities" / "capabilities").mkdir(parents=True, exist_ok=True)
    raw_dir = vault / "raw"
    raw_dir.mkdir(parents=True, exist_ok=True)
    (raw_dir / "keep-me.txt").write_text("immutable raw payload\n", encoding="utf-8")

    root_a = tmp_path / "skills_a"
    root_b = tmp_path / "skills_b"
    _make_skill(root_a, "alpha-skill", "Alpha skill description", "Alpha v1")
    _make_skill(root_a, "alpha-helper", "Alpha helper description", "Helper v1")
    _make_skill(root_a, "alpha-runner", "Alpha runner description", "Runner v1")
    return vault, root_a, root_b


def test_doctor_drift_sentinel_detects_all_drift_signals(tmp_path: Path) -> None:
    vault, root_a, root_b = _setup_temp_vault(tmp_path)
    # Create homonymous skill in second source with differing digest
    _make_skill(root_b, "alpha-skill", "Alpha skill conflicting copy", "Different body v2")

    inv_db = vault / "output" / "inventory.sqlite"
    reg = Registry(inv_db)
    try:
        reg.scan([("antigravity_active", root_a), ("cold_archive", root_b)])

        # 1. Ghost REMOVED card in wiki/entities/
        ghost_card = _make_entity_card(
            vault,
            "skills/ghost-removed.md",
            "skill::ghost-removed",
            "ghost-removed",
            status="REMOVED",
        )

        # 2. Decayed subrouter child not in live Registry
        (vault / "output" / "subrouters.json").write_text(
            json.dumps(
                {
                    "version": 1,
                    "subrouters": [
                        {
                            "id": "family:alpha",
                            "parent_id": "skill::alpha-skill",
                            "parent_revision": "rev1",
                            "children": [
                                {"canonical_id": "skill::alpha-helper", "source_revision": "rev2"},
                                {"canonical_id": "skill::totally-missing-child", "source_revision": "rev3"},
                            ],
                        }
                    ],
                },
                indent=2,
            ),
            encoding="utf-8",
        )

        # 3. Missing capwiki.sqlite -> unified_store_stale=True
        report = doctor(reg, vault)
        # Preserve legacy keys
        for legacy_key in (
            "integrity",
            "inventory",
            "scan_diagnostics",
            "stale_sources",
            "wiki_pages_accepted",
            "wiki_diagnostics",
        ):
            assert legacy_key in report

        drift = report["drift"]
        assert drift["ghost_removed_cards"]["count"] >= 1
        assert any("ghost-removed.md" in p for p in drift["ghost_removed_cards"]["sample_paths"])
        assert drift["unified_store_stale"] is True
        assert drift["decayed_subrouters"] == 1
        assert len(drift["digest_contradictions"]) == 1
        assert drift["digest_contradictions"][0]["key"] == "alpha-skill"
        assert len(drift["digest_contradictions"][0]["digests"]) == 2
        assert drift["healthy"] is False

        # 4. Build capwiki.sqlite, inject both internal dangling edge and external unresolved edge
        build_unified_store(vault)
        cap_db = vault / "output" / "capwiki.sqlite"
        conn = sqlite3.connect(cap_db)
        try:
            conn.execute(
                "INSERT INTO edges(src_id, dst_id, edge_type, weight, source, verified) "
                "VALUES ('skill::alpha-skill', 'skill::missing', 'subrouter_child', 0.85, 'test', 0)"
            )
            conn.execute(
                "INSERT INTO edges(src_id, dst_id, edge_type, weight, source, verified) "
                "VALUES ('skill::alpha-skill', 'mcp_tool::ext-tool', 'requires_mcp_tool', 0.9, 'test', 0)"
            )
            conn.commit()
        finally:
            conn.close()

        ghost_card.unlink()

        report2 = doctor(reg, vault)
        drift2 = report2["drift"]
        assert drift2["ghost_removed_cards"]["count"] == 0
        assert drift2["unified_store_stale"] is False
        assert drift2["dangling_edges"] == 2
        assert drift2["external_unresolved_edges"] == 1
        assert drift2["decayed_subrouters"] == 1
        assert drift2["healthy"] is False

        # Remove internal dangling edge while keeping external unresolved edge + decayed subrouter:
        # decayed_subrouters=1 must still keep healthy=False
        conn = sqlite3.connect(cap_db)
        try:
            conn.execute("DELETE FROM edges WHERE verified = 0 AND edge_type = 'subrouter_child'")
            conn.commit()
        finally:
            conn.close()

        report3 = doctor(reg, vault)
        assert report3["drift"]["dangling_edges"] == 0
        assert report3["drift"]["external_unresolved_edges"] == 1
        assert report3["drift"]["decayed_subrouters"] == 1
        assert report3["drift"]["healthy"] is False

        # Fix decayed subrouter and rebuild unified store -> healthy becomes True even with external_unresolved_edges=1
        (vault / "output" / "subrouters.json").write_text(
            json.dumps(
                {
                    "version": 1,
                    "subrouters": [
                        {
                            "id": "family:alpha",
                            "parent_id": "skill::alpha-skill",
                            "parent_revision": "rev1",
                            "children": [
                                {"canonical_id": "skill::alpha-helper", "source_revision": "rev2"},
                            ],
                        }
                    ],
                },
                indent=2,
            ),
            encoding="utf-8",
        )
        build_unified_store(vault)
        conn = sqlite3.connect(cap_db)
        try:
            conn.execute(
                "INSERT INTO edges(src_id, dst_id, edge_type, weight, source, verified) "
                "VALUES ('skill::alpha-skill', 'mcp_tool::ext-tool', 'requires_mcp_tool', 0.9, 'test', 0)"
            )
            conn.commit()
        finally:
            conn.close()

        report4 = doctor(reg, vault)
        assert report4["drift"]["dangling_edges"] == 0
        assert report4["drift"]["external_unresolved_edges"] == 1
        assert report4["drift"]["decayed_subrouters"] == 0
        assert report4["drift"]["unified_store_stale"] is False
        assert report4["drift"]["healthy"] is True
    finally:
        reg.close()


def test_reconcile_dry_run_does_not_mutate(tmp_path: Path) -> None:
    vault, root_a, _ = _setup_temp_vault(tmp_path)
    ghost_card = _make_entity_card(
        vault,
        "skills/ghost-dry.md",
        "skill::ghost-dry",
        "ghost-dry",
        status="REMOVED",
    )

    result = reconcile(
        vault,
        dry_run=True,
        roots=[("antigravity_active", root_a)],
        catalogs=[],
        plugin_roots=[],
        skill_roots=[("antigravity_active", root_a)],
    )

    assert result["ok"] is True
    assert result["dry_run"] is True
    assert isinstance(result["elapsed_ms"], (int, float))
    assert ghost_card.is_file(), "dry_run must NOT delete ghost cards"
    assert not (vault / "output" / "subrouters.json").exists()
    assert not (vault / "output" / "capwiki.sqlite").exists()
    assert result["stages"]["canonical_and_prune"]["would_prune_count"] >= 1


def test_reconcile_executes_all_stages_preserves_raw_and_is_idempotent(tmp_path: Path) -> None:
    vault, root_a, _ = _setup_temp_vault(tmp_path)
    ghost_card = _make_entity_card(
        vault,
        "skills/ghost-live.md",
        "skill::ghost-live",
        "ghost-live",
        status="REMOVED",
    )
    raw_file = vault / "raw" / "keep-me.txt"
    raw_before = raw_file.read_text(encoding="utf-8")

    res1 = reconcile(
        vault,
        dry_run=False,
        roots=[("antigravity_active", root_a)],
        catalogs=[],
        plugin_roots=[],
        skill_roots=[("antigravity_active", root_a)],
    )

    assert res1["ok"] is True
    assert res1["dry_run"] is False
    assert not ghost_card.exists(), "ghost card must be pruned from wiki/entities/"
    assert res1["stages"]["canonical_and_prune"]["pruned_count"] == 1
    archived_paths = res1["stages"]["canonical_and_prune"]["archived_paths"]
    assert len(archived_paths) == 1
    assert Path(archived_paths[0]).is_file()
    assert (vault / "output" / "phase0-canonical-inventory.json").is_file()
    assert (vault / "output" / "subrouters.json").is_file()
    assert (vault / "output" / "skill_gateway.sqlite").is_file()
    assert (vault / "output" / "phase0-retrieval.sqlite").is_file()
    assert (vault / "output" / "capwiki.sqlite").is_file()
    assert raw_file.read_text(encoding="utf-8") == raw_before

    # Second run must be idempotent: 0 ghost cards pruned
    res2 = reconcile(
        vault,
        dry_run=False,
        roots=[("antigravity_active", root_a)],
        catalogs=[],
        plugin_roots=[],
        skill_roots=[("antigravity_active", root_a)],
    )
    assert res2["ok"] is True
    assert res2["stages"]["canonical_and_prune"]["pruned_count"] == 0

    # Doctor after reconcile reports healthy=True
    reg = Registry(vault / "output" / "inventory.sqlite")
    try:
        doc = doctor(reg, vault)
        assert doc["drift"]["ghost_removed_cards"]["count"] == 0
        assert doc["drift"]["unified_store_stale"] is False
        assert doc["drift"]["dangling_edges"] == 0
        assert doc["drift"]["healthy"] is True
    finally:
        reg.close()


def test_cli_doctor_and_reconcile_dry_run_return_valid_json(tmp_path: Path) -> None:
    vault, root_a, _ = _setup_temp_vault(tmp_path)
    reg = Registry(vault / "output" / "inventory.sqlite")
    try:
        reg.scan([("antigravity_active", root_a)])
    finally:
        reg.close()

    repo_root = Path(__file__).resolve().parents[2]

    proc_doc = subprocess.run(
        [sys.executable, "-m", "engine.maintenance", "doctor", "--vault", str(vault)],
        cwd=str(repo_root),
        capture_output=True,
        text=True,
        check=False,
    )
    assert proc_doc.returncode == 0, proc_doc.stderr
    doc_payload = json.loads(proc_doc.stdout)
    assert "drift" in doc_payload
    assert "integrity" in doc_payload

    proc_rec = subprocess.run(
        [sys.executable, "-m", "engine.maintenance", "reconcile", "--vault", str(vault), "--dry-run"],
        cwd=str(repo_root),
        capture_output=True,
        text=True,
        check=False,
    )
    assert proc_rec.returncode == 0, proc_rec.stderr
    rec_payload = json.loads(proc_rec.stdout)
    assert rec_payload["ok"] is True
    assert rec_payload["dry_run"] is True


def test_rollback_step2_raises_and_cleans_staging_on_skipped_files(tmp_path: Path) -> None:
    backup_dir = tmp_path / "backup"
    src_bak = backup_dir / "active_copies" / "demo-skill"
    src_bak.mkdir(parents=True, exist_ok=True)
    (src_bak / "SKILL.md").write_text("---\nname: demo-skill\ndescription: demo\n---\n", encoding="utf-8")

    act_dst = tmp_path / "active" / "demo-skill"
    cold_dst = tmp_path / "cold" / "demo-skill"

    manifest = {
        "backup_dir": str(backup_dir),
        "skill_plans": [
            {
                "name": "demo-skill",
                "status": "migrated",
                "cold_dest": str(cold_dst),
                "had_preexisting_cold": False,
                "all_active_copies": [
                    {
                        "path": str(act_dst),
                        "backup_rel": "active_copies/demo-skill",
                        "digest": "deadbeef",
                    }
                ],
            }
        ],
        "active_links": [],
        "retargeted_inbound": [],
        "skills_json": {"existed": False, "path": str(tmp_path / "skills.json")},
    }
    manifest_path = backup_dir / "manifest.json"
    manifest_path.write_text(json.dumps(manifest), encoding="utf-8")

    def fake_copy_tree(src: Path, dst: Path) -> list[str]:
        dst.mkdir(parents=True, exist_ok=True)
        (dst / "partial.txt").write_text("partial", encoding="utf-8")
        return [f"{src / 'locked.bin'}: PermissionError"]

    with mock.patch.object(migrator, "_copy_tree_resilient", side_effect=fake_copy_tree):
        with pytest.raises(RuntimeError, match="skipped 1 path"):
            migrator.rollback_migration(manifest_path, dry_run=False)

    staging = act_dst.parent / f".{act_dst.name}.rollback-{os.getpid()}"
    assert not staging.exists(), "staging directory must be cleaned up on skipped copy error"
    assert not act_dst.exists(), "act_dst must not be populated from incomplete staging"


def test_mcp_server_aliasing_and_unified_store_staleness_all_sources(tmp_path: Path) -> None:
    vault, root_a, _ = _setup_temp_vault(tmp_path)
    out = vault / "output"
    reg = Registry(out / "inventory.sqlite")
    try:
        reg.scan([("antigravity_active", root_a)])
        # Canonical inventory with an mcp::github entity
        (out / "phase0-canonical-inventory.json").write_text(
            json.dumps(
                {
                    "items": [
                        {
                            "canonical_id": "skill::alpha-skill",
                            "kind": "skill",
                            "key": "alpha-skill",
                            "name": "alpha-skill",
                            "source": "antigravity_active",
                            "source_path": str(root_a / "alpha-skill" / "SKILL.md"),
                            "resolved_path": str(root_a / "alpha-skill" / "SKILL.md"),
                            "digest": "d1",
                        },
                        {
                            "canonical_id": "mcp::github",
                            "kind": "mcp",
                            "key": "github",
                            "name": "github",
                            "source": "antigravity_client_catalog",
                            "source_path": str(out / "antigravity-client-catalog.json"),
                            "resolved_path": str(out / "antigravity-client-catalog.json"),
                            "digest": "d2",
                        },
                    ]
                },
                indent=2,
            ),
            encoding="utf-8",
        )
        # skill_gateway.sqlite edge targeting mcp_server::github (must alias to mcp::github)
        gw = sqlite3.connect(out / "skill_gateway.sqlite")
        gw.executescript(
            """
            CREATE TABLE gateway_edges (
                source_id TEXT NOT NULL,
                target_ref TEXT NOT NULL,
                target_id TEXT NOT NULL,
                relation TEXT NOT NULL,
                origin TEXT NOT NULL,
                PRIMARY KEY (source_id, target_ref, relation)
            );
            INSERT INTO gateway_edges VALUES (
                'skill::alpha-skill', 'mcp_server::github', 'mcp_server::github', 'exposes_mcp_server', 'manifest'
            );
            """
        )
        gw.commit()
        gw.close()

        build_unified_store(vault)

        # Verify mcp_server::github resolved to mcp::github with verified=1
        cap = sqlite3.connect(out / "capwiki.sqlite")
        try:
            row = cap.execute(
                "SELECT dst_id, verified FROM edges WHERE src_id='skill::alpha-skill' AND edge_type='exposes_mcp_server'"
            ).fetchone()
            assert row is not None
            assert row[0] == "mcp::github"
            assert row[1] == 1
        finally:
            cap.close()

        doc0 = doctor(reg, vault)
        assert doc0["drift"]["unified_store_stale"] is False
        assert doc0["drift"]["dangling_edges"] == 0
        assert doc0["drift"]["external_unresolved_edges"] == 0

        # Creating subrouters.json (one of the 6 sources) must mark unified store stale
        (out / "subrouters.json").write_text(json.dumps({"version": 1, "subrouters": []}), encoding="utf-8")
        doc1 = doctor(reg, vault)
        assert doc1["drift"]["unified_store_stale"] is True

        # Rebuilding clears staleness
        build_unified_store(vault)
        assert doctor(reg, vault)["drift"]["unified_store_stale"] is False

        # Adding memory-receipts.sqlite (another of the 6 sources) marks unified store stale
        rc = sqlite3.connect(out / "memory-receipts.sqlite")
        rc.execute("CREATE TABLE task_receipts(task_id TEXT PRIMARY KEY, recorded_at REAL)")
        rc.commit()
        rc.close()
        assert doctor(reg, vault)["drift"]["unified_store_stale"] is True
    finally:
        reg.close()


def test_reconcile_queue_removed_revival_and_dated_archive(tmp_path: Path) -> None:
    vault, root_a, _ = _setup_temp_vault(tmp_path)
    ghost_card = _make_entity_card(
        vault,
        "skills/ghost-dated.md",
        "skill::ghost-dated",
        "ghost-dated",
        status="REMOVED",
    )

    res1 = reconcile(
        vault,
        dry_run=False,
        roots=[("antigravity_active", root_a)],
        catalogs=[],
        plugin_roots=[],
        skill_roots=[("antigravity_active", root_a)],
    )
    assert not ghost_card.exists()
    archive_dir_str = res1["stages"]["canonical_and_prune"]["archive_dir"].replace("\\", "/")
    assert "/backups/reconcile-removed/" in archive_dir_str
    assert "pre-audit-2026-12-28" not in archive_dir_str

    # Remove alpha-runner from disk -> reconcile must mark it REMOVED in phase0-queue.sqlite
    runner_file = root_a / "alpha-runner" / "SKILL.md"
    runner_content = runner_file.read_text(encoding="utf-8")
    runner_file.unlink()

    res2 = reconcile(
        vault,
        dry_run=False,
        roots=[("antigravity_active", root_a)],
        catalogs=[],
        plugin_roots=[],
        skill_roots=[("antigravity_active", root_a)],
    )
    assert res2["stages"]["canonical_and_prune"]["queue"]["removed"] == 1
    qconn = sqlite3.connect(vault / "output" / "phase0-queue.sqlite")
    try:
        status = qconn.execute(
            "SELECT status FROM queue_items WHERE canonical_id = 'skill::alpha-runner'"
        ).fetchone()[0]
        assert status == "REMOVED"
    finally:
        qconn.close()

    # Restore alpha-runner with same digest -> reconcile must revive it from REMOVED to PENDING
    runner_file.write_text(runner_content, encoding="utf-8")
    res3 = reconcile(
        vault,
        dry_run=False,
        roots=[("antigravity_active", root_a)],
        catalogs=[],
        plugin_roots=[],
        skill_roots=[("antigravity_active", root_a)],
    )
    assert res3["stages"]["canonical_and_prune"]["queue"]["revived"] == 1
    qconn = sqlite3.connect(vault / "output" / "phase0-queue.sqlite")
    try:
        status = qconn.execute(
            "SELECT status FROM queue_items WHERE canonical_id = 'skill::alpha-runner'"
        ).fetchone()[0]
        assert status == "PENDING"
    finally:
        qconn.close()

