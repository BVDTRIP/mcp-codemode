from __future__ import annotations

from datetime import datetime
import hashlib
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import time
from unittest.mock import Mock

import pytest

from engine import mcp_server as server
from engine.registry import Registry
from engine.skill_gateway import SkillGateway


@pytest.fixture
def isolated_vault(tmp_path, monkeypatch):
    vault = tmp_path / "vault"
    (vault / "output").mkdir(parents=True)
    skills_root = tmp_path / "skills"
    skill_path = skills_root / "asyncio-debug" / "SKILL.md"
    skill_path.parent.mkdir(parents=True)
    skill_path.write_text(
        "---\nname: asyncio-debug\ndescription: Debug asyncio tasks and event loops\n---\n\n# Asyncio Debug\nUse carefully.\n",
        encoding="utf-8",
    )

    reg = Registry(vault / "output" / "inventory.sqlite")
    reg.scan([("cold", skills_root)])
    reg.close()

    # Build minimal SkillGateway DB pointing at the same skill file so filtered search_skills and load_skill work.
    gw = SkillGateway(vault, plugin_roots=[], skill_roots=[("cold", skills_root)])
    gw.sync(force=True)
    gw.close()

    monkeypatch.setattr(server, "VAULT", vault)
    monkeypatch.setattr(server, "_READ_RECEIPTS", server.OrderedDict())
    monkeypatch.setattr(server, "_TASK_RECEIPTS", server.OrderedDict())
    monkeypatch.setattr(server, "_GATEWAY_SINGLETON", None)
    monkeypatch.setattr(server, "ensure_fresh_inventory", lambda _: None)
    monkeypatch.setattr(server, "load_codex_catalog", lambda _: {"client": "codex"})
    monkeypatch.setenv("ACW_CLIENT", "codex")
    monkeypatch.delenv("CAPABILITY_WIKI_NO_TELEMETRY", raising=False)
    monkeypatch.delenv("ACW_MEMORY_MODE", raising=False)
    # Keep gateway bound to the isolated skills_root without scanning live machine roots
    isolated_gw = SkillGateway(vault, plugin_roots=[], skill_roots=[("cold", skills_root)])
    monkeypatch.setattr(server, "_get_skill_gateway", lambda: isolated_gw)
    try:
        yield vault, skills_root, skill_path
    finally:
        isolated_gw.close()


def test_shadow_mode_protects_top_router_hits_and_strips_empty_ids(tmp_path, monkeypatch):
    def resolve(names):
        name = names[0]
        if name == "empty-id":
            return [dict(requested=name, matches=[], status="NOT_FOUND")]
        match = dict(name=name, key=name, identity=name, source="mem", canonical_id=f"skill::mem/{name}", path=name)
        return [dict(requested=name, matches=[match], status="FOUND")]

    monkeypatch.setattr(server, "VAULT", tmp_path)
    monkeypatch.setattr(server, "ensure_fresh_inventory", Mock())
    monkeypatch.setattr(server, "_safe_log_usage", Mock())
    monkeypatch.setattr(server, "Registry", Mock(return_value=Mock(resolve=Mock(side_effect=resolve))))
    monkeypatch.setattr(server, "load_codex_catalog", lambda _: {"client": "codex"})
    monkeypatch.setenv("ACW_CLIENT", "codex")
    monkeypatch.delenv("ACW_MEMORY_MODE", raising=False)

    raw = dict(recommendations=[dict(name=n, canonical_id=f"skill::r/{n}") for n in ("a", "b", "c")])
    monkeypatch.setattr(server, "route_structured", Mock(return_value=raw))
    monkeypatch.setattr(
        server,
        "recall_memory_skills",
        Mock(
            return_value=[
                dict(name="empty-id", canonical_id="", tier="MEM"),
                dict(name="whitespace-id", canonical_id="   ", tier="MEM"),
                dict(name="remembered", canonical_id="skill::mem/remembered", tier="MEM"),
            ]
        ),
    )
    monkeypatch.setattr(server, "_adaptive_preview", Mock(return_value={"scores": [], "candidates": []}))

    # Single search_skills in shadow mode
    single = server.search_skills(query="python debugging", client="codex", limit=3)
    single_items = single.structured_content["run"]["items"]
    assert [it["name"] for it in single_items[:3]] == ["a", "b", "c"]
    assert [it["name"] for it in single_items] == ["a", "b", "c", "remembered"]
    assert all((it.get("canonicalId") or "").strip() for it in single_items)

    # Batch search_skills in shadow mode
    batch = server.search_skills(queries=[{"query": "python debugging"}], client="codex", limit=3)
    batch_items = batch.structured_content["run"]["items"]
    assert [it["name"] for it in batch_items[:3]] == ["a", "b", "c"]
    assert [it["name"] for it in batch_items] == ["a", "b", "c", "remembered"]
    assert all((it.get("canonicalId") or "").strip() for it in batch_items)


def test_memory_mode_off_disables_recall_and_shadow(tmp_path, monkeypatch):
    monkeypatch.setattr(server, "VAULT", tmp_path)
    monkeypatch.setattr(server, "ensure_fresh_inventory", Mock())
    monkeypatch.setattr(server, "_safe_log_usage", Mock())
    monkeypatch.setattr(server, "Registry", Mock(return_value=Mock(resolve=Mock(return_value=[dict(matches=[])]))))
    monkeypatch.setattr(server, "load_codex_catalog", lambda _: {"client": "codex"})
    monkeypatch.setenv("ACW_CLIENT", "codex")
    monkeypatch.setenv("ACW_MEMORY_MODE", "off")

    raw = dict(recommendations=[dict(name="a", canonical_id="skill::r/a")])
    monkeypatch.setattr(server, "route_structured", Mock(return_value=raw))
    recall_mock = Mock(return_value=[dict(name="old", canonical_id="skill::mem/old", tier="MEM")])
    monkeypatch.setattr(server, "recall_memory_skills", recall_mock)
    shadow_mock = Mock()
    monkeypatch.setattr(server, "_write_adaptive_shadow", shadow_mock)

    assert server._memory_mode() == "off"
    res = server.search_skills(query="python", client="codex", limit=3)
    assert [it["name"] for it in res.structured_content["run"]["items"]] == ["a"]
    assert recall_mock.call_count == 0
    assert shadow_mock.call_count == 0


def test_write_adaptive_shadow_includes_iso8601_utc_recorded_at(tmp_path, monkeypatch):
    monkeypatch.setattr(server, "VAULT", tmp_path)
    monkeypatch.delenv("CAPABILITY_WIKI_NO_TELEMETRY", raising=False)

    server._write_adaptive_shadow("test query", "python", {"scores": [], "candidates": []}, [])
    shadow_path = tmp_path / "output" / "adaptive-memory-shadow.jsonl"
    assert shadow_path.is_file()
    row = json.loads(shadow_path.read_text(encoding="utf-8").splitlines()[-1])
    assert "recorded_at" in row
    parsed = datetime.fromisoformat(row["recorded_at"])
    assert parsed.tzinfo is not None


def test_filtered_search_and_load_skill_wire_receipts_and_persist_in_wal(isolated_vault):
    vault, _, skill_path = isolated_vault

    # Filtered search_skills must register task context
    search_res = server.search_skills(query="debug asyncio", provenance="cold", client="codex")
    assert not search_res.is_error

    # load_skill must record read receipt
    load_res = server.load_skill("skill::cold/asyncio-debug", resolve_dependencies=False)
    assert not load_res.is_error

    # Verify WAL SQLite file created inside monkeypatched VAULT
    db_path = vault / "output" / "memory-receipts.sqlite"
    assert db_path.is_file()
    conn = sqlite3.connect(db_path)
    try:
        journal_mode = conn.execute("PRAGMA journal_mode").fetchone()[0]
        assert str(journal_mode).lower() == "wal"
    finally:
        conn.close()

    # Simulate recycled codemode worker process by clearing in-memory receipt dicts
    server._READ_RECEIPTS.clear()
    server._TASK_RECEIPTS.clear()

    fb = server.record_skill_feedback(
        "asyncio-debug",
        outcome="useful",
        tier="cold",
        task="debug asyncio",
        canonical_id="skill::cold/asyncio-debug",
    )
    expected_rev = "sha256:" + hashlib.sha256(skill_path.read_bytes()).hexdigest()
    assert fb["signal_origin"] == "agent_explicit"
    assert fb["source_revision"] == expected_rev
    assert fb["task_id"]


def test_cross_process_subprocess_receipt_correlation(isolated_vault):
    vault, skills_root, skill_path = isolated_vault
    repo_root = Path(__file__).resolve().parents[2]
    env = os.environ.copy()
    env["ACW_VAULT"] = str(vault)
    env["ACW_CLIENT"] = "codex"
    env.pop("CAPABILITY_WIKI_NO_TELEMETRY", None)

    script_a = (
        "from pathlib import Path; from engine import mcp_server as s; "
        "from engine.skill_gateway import SkillGateway; "
        "s.ensure_fresh_inventory = lambda _: None; "
        "s.load_codex_catalog = lambda _: {'client': 'codex'}; "
        f"gw = SkillGateway(Path({str(vault)!r}), plugin_roots=[], skill_roots=[('cold', Path({str(skills_root)!r}))]); "
        "s._get_skill_gateway = lambda: gw; "
        "s.search_skills(query='debug asyncio', provenance='cold', client='codex'); "
        "r = s.load_skill('skill::cold/asyncio-debug', resolve_dependencies=False); "
        "gw.close(); "
        "assert not r.is_error"
    )
    proc_a = subprocess.run(
        [sys.executable, "-c", script_a],
        cwd=str(repo_root),
        env=env,
        capture_output=True,
        text=True,
        check=False,
    )
    assert proc_a.returncode == 0, f"Process A failed: {proc_a.stderr}"

    script_b = (
        "import json; from engine import mcp_server as s; "
        "s.ensure_fresh_inventory = lambda _: None; "
        "s.load_codex_catalog = lambda _: {'client': 'codex'}; "
        "fb = s.record_skill_feedback('asyncio-debug', outcome='useful', tier='cold', "
        "task='debug asyncio', canonical_id='skill::cold/asyncio-debug'); "
        "print(json.dumps(fb))"
    )
    proc_b = subprocess.run(
        [sys.executable, "-c", script_b],
        cwd=str(repo_root),
        env=env,
        capture_output=True,
        text=True,
        check=False,
    )
    assert proc_b.returncode == 0, f"Process B failed: {proc_b.stderr}"
    fb = json.loads(proc_b.stdout.strip().splitlines()[-1])
    expected_rev = "sha256:" + hashlib.sha256(skill_path.read_bytes()).hexdigest()
    assert fb["signal_origin"] == "agent_explicit"
    assert fb["source_revision"] == expected_rev
    assert fb["task_id"]


def test_expired_receipts_over_1h_ttl_are_rejected_and_pruned(isolated_vault):
    vault, _, _ = isolated_vault

    server.search_skills(query="debug asyncio", provenance="cold", client="codex")
    load_res = server.load_skill("skill::cold/asyncio-debug", resolve_dependencies=False)
    assert not load_res.is_error

    # Expire receipts beyond 3600s TTL in SQLite and clear in-memory caches
    db_path = vault / "output" / "memory-receipts.sqlite"
    assert db_path.is_file()
    expired_ts = time.time() - 3601.0
    conn = sqlite3.connect(db_path)
    try:
        conn.execute("UPDATE task_receipts SET recorded_at = ?", (expired_ts,))
        conn.execute("UPDATE read_receipts SET recorded_at = ?", (expired_ts,))
        conn.commit()
    finally:
        conn.close()

    server._READ_RECEIPTS.clear()
    server._TASK_RECEIPTS.clear()

    fb = server.record_skill_feedback(
        "asyncio-debug",
        outcome="useful",
        tier="cold",
        task="debug asyncio",
        canonical_id="skill::cold/asyncio-debug",
    )
    assert fb["signal_origin"] == "legacy_unknown"
    assert not fb["source_revision"]
    assert not fb["task_id"]

    # Verify expired rows were lazily pruned
    conn = sqlite3.connect(db_path)
    try:
        task_count = conn.execute("SELECT COUNT(*) FROM task_receipts").fetchone()[0]
        read_count = conn.execute("SELECT COUNT(*) FROM read_receipts").fetchone()[0]
        assert task_count == 0
        assert read_count == 0
    finally:
        conn.close()
