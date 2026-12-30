import hashlib
import json
from pathlib import Path

from engine.client_adapters import SUPPORTED_CLIENTS, inspect_file, read_instructions
from engine.client_inventory import load_locally_uncensored_catalog
from engine.feedback import ALLOWED_CLIENTS, record_usage_event
from engine.retrieval import _match_tier
from engine.wiki_index import WikiIndex


def test_lu_client_registered():
    assert "locally-uncensored" in SUPPORTED_CLIENTS
    assert "locally-uncensored" in ALLOWED_CLIENTS


def test_load_locally_uncensored_catalog_parses_store_backup(tmp_path: Path):
    backup = tmp_path / "store_backup.json"
    backup.write_text(json.dumps({
        "chat-settings": json.dumps({
            "state": {
                "settings": {
                    "reaPluginEnabled": True,
                    "superpowersPluginEnabled": True,
                    "codemodePluginEnabled": True,
                }
            }
        }),
        "locally-uncensored-mcp-servers": json.dumps({
            "state": {
                "servers": [
                    {"id": "s1", "name": "CodeMode Gateway", "enabled": True},
                    {"id": "s2", "name": "Legacy Server", "enabled": False},
                ]
            }
        }),
        "lu-skills": json.dumps({
            "state": {"skills": [{"name": "custom-lu-skill", "enabled": True}]}
        }),
        "locally-uncensored-agent-workflows": json.dumps({
            "state": {"workflows": [{"name": "Plan and Review"}]}
        }),
    }), encoding="utf-8")

    cat = load_locally_uncensored_catalog(backup_path=backup)
    assert cat["status"] == "CONFIGURED"
    assert cat["client"] == "locally-uncensored"
    assert cat["plugins"]["rea"] == "ENABLED"
    assert cat["plugins"]["superpowers"] == "ENABLED"
    assert cat["plugins"]["codemode"] == "ENABLED"
    assert cat["mcp_servers"]["CodeMode Gateway"] == "ENABLED"
    assert cat["mcp_servers"]["Legacy Server"] == "DISABLED"
    assert cat["skills"]["custom-lu-skill"] == "ENABLED"
    assert cat["workflows"]["Plan and Review"] == "INSTALLED"


def test_load_locally_uncensored_catalog_missing(tmp_path: Path):
    cat = load_locally_uncensored_catalog(backup_path=tmp_path / "missing.json")
    assert cat["status"] == "MISSING"
    assert cat["client"] == "locally-uncensored"


def test_lu_client_tier_precedence():
    shared = {"source": "shared_warm", "path": "/srv/test-home/.agents/skills/demo/SKILL.md"}
    plugin = {"source": "antigravity_plugins", "path": "/srv/test-home/.gemini/config/plugins/p/SKILL.md"}
    codex_plugin = {"source": "plugin_cache", "path": "/srv/test-home/.codex/plugins/cache/p/SKILL.md"}
    cold = {"source": "cold", "path": "/srv/test-home/.agents/cold-skills/demo/SKILL.md"}
    awesome = {"source": "awesome_index", "path": "/srv/test-home/.agents/cold-skills/awesome/SKILL.md"}

    assert _match_tier(shared, "locally-uncensored") < _match_tier(plugin, "locally-uncensored")
    assert _match_tier(plugin, "locally-uncensored") == _match_tier(codex_plugin, "locally-uncensored")
    assert _match_tier(plugin, "locally-uncensored") < _match_tier(cold, "locally-uncensored")
    assert _match_tier(cold, "locally-uncensored") < _match_tier(awesome, "locally-uncensored")

    t_shared = WikiIndex._client_tier("skill::shared_warm/demo", "locally-uncensored", shared["path"])
    t_plugin = WikiIndex._client_tier("skill::antigravity_plugins/demo", "locally-uncensored", plugin["path"])
    t_cold = WikiIndex._client_tier("skill::cold/demo", "locally-uncensored", cold["path"])
    t_awesome = WikiIndex._client_tier("skill::awesome_index/demo", "locally-uncensored", awesome["path"])
    assert t_shared < t_plugin < t_cold < t_awesome


def test_lu_adapter_and_feedback(tmp_path: Path):
    skill_md = tmp_path / "SKILL.md"
    content = b"# Demo LU Skill"
    skill_md.write_bytes(content)
    rec = {"path": str(skill_md), "digest": hashlib.sha256(content).hexdigest()}

    assert inspect_file(rec, "locally-uncensored")["status"] == "FILE_READABLE"
    assert read_instructions(rec, "locally-uncensored")["status"] == "INSTRUCTIONS_READ"

    evt = record_usage_event(
        tmp_path,
        "demo-skill",
        "selected",
        client="locally-uncensored",
        task="test locally-uncensored feedback",
    )
    assert evt["client"] == "locally-uncensored"


def test_mcp_server_accepts_locally_uncensored_client(monkeypatch):
    from engine import mcp_server

    monkeypatch.setenv("CAPABILITY_WIKI_NO_TELEMETRY", "1")
    assert mcp_server._default_client("locally-uncensored") == "locally-uncensored"
    monkeypatch.setenv("ACW_CLIENT", "locally-uncensored")
    assert mcp_server._default_client(None) == "locally-uncensored"

    called = []
    monkeypatch.setattr(
        mcp_server,
        "load_locally_uncensored_catalog",
        lambda: called.append(True) or {"status": "CONFIGURED", "client": "locally-uncensored"},
    )
    cat = mcp_server._load_client_catalog("locally-uncensored")
    assert cat["client"] == "locally-uncensored"
    assert called == [True]

    res = mcp_server.search_skills(query="typescript mcp", client="locally-uncensored")
    assert res.structured_content["run"]["items"]

