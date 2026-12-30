"""MCP App server for Agent Capability Wiki (Skill Discovery UI + Feedback + On-Demand Skill Loading).

Exposes:
  - Resource `ui://capability-wiki/app.html` (single-file Astryx React bundle)
  - Tool `search_skills` (inline + side-pane MCP App UI, rich decision Markdown + structuredContent)
  - Tool `read_skill` (safe on-demand SKILL.md loader via inventory/WikiIndex, no arbitrary paths)
  - Tool `record_skill_feedback` (B5 v2 advisory usage telemetry)
"""
from __future__ import annotations

from collections import OrderedDict
from datetime import datetime, timezone
import hashlib
import json
import sqlite3
import threading
import unicodedata
import os
import sys
import time
from pathlib import Path
from typing import Annotated, Any

from pydantic import Field

_DEFAULT_VAULT = Path(__file__).resolve().parents[1]
VAULT = Path(os.environ.get("ACW_VAULT_ROOT") or os.environ.get("ACW_VAULT") or str(_DEFAULT_VAULT)).resolve()
if __package__ in (None, ""):
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from fastmcp import FastMCP
from mcp.types import CallToolResult, TextContent, ToolAnnotations

from engine.activity_presenter import normalize_router_payload, protected_memory_merge, render_markdown
from engine.client_inventory import (
    load_antigravity_catalog,
    load_claude_code_catalog,
    load_codex_catalog,
    load_locally_uncensored_catalog,
    load_opencode_catalog,
)
from engine.feedback import (
    append_adaptive_shadow, list_stage, recall_memory_skills, record_usage_event,
    score_adaptive_memory,
)
from engine.context_reranker import classify_task_context, memory_candidate_compatible
from engine.contextual_discovery import (
    TaskAnalysis,
    analyze_request,
    build_contextual_queries,
    build_subagent_skill_brief,
    check_subagent_coverage,
    is_trivial_task,
)
from engine import inventory as _inventory_mod
from engine.inventory import ensure_fresh_inventory, should_include_other_runtimes
from engine.phase0_binding import load_raw_inventory
from engine.resource_safety import (
    DEFAULT_MAX_RESOURCE_BYTES,
    UNTRUSTED_COLD_BANNER,
    check_resource_path_policy,
    is_cold_provenance,
    safe_read_resource,
)
from engine.skill_gateway import SkillGateway
from engine.source_policy_superpowers import excluded_identifier
from engine.registry import Registry, _is_within_authorized, configure_sqlite_connection, normalized
from engine.retrieval import _match_tier, route_structured
from engine.subrouter_index import family_context_for_skill, suggest_subrouters
from engine.wiki_index import WikiIndex, stamp as _wiki_stamp

_REAL_REGISTRY = Registry


def _ensure_fresh_inventory_for_client(client: str | None) -> Any:
    if should_include_other_runtimes(client):
        try:
            return ensure_fresh_inventory(VAULT, include_other_runtimes=True)
        except TypeError:
            return ensure_fresh_inventory(VAULT)
    return ensure_fresh_inventory(VAULT)
_RUNTIME_CACHE_LOCK = threading.RLock()
_VAULT_GENERATION: dict[str, int] = {}
_THREAD_LOCAL = threading.local()


def _thread_registry_cache() -> dict[str, tuple[int, Registry]]:
    cache = getattr(_THREAD_LOCAL, "registries", None)
    if cache is None:
        cache = {}
        _THREAD_LOCAL.registries = cache
    return cache


def _thread_wiki_index_cache() -> dict[tuple[str, str], tuple[int, Any, str | None, Any, WikiIndex]]:
    cache = getattr(_THREAD_LOCAL, "wiki_indexes", None)
    if cache is None:
        cache = {}
        _THREAD_LOCAL.wiki_indexes = cache
    return cache


def _current_vault_generation(vault_str: str) -> int:
    with _RUNTIME_CACHE_LOCK:
        return _VAULT_GENERATION.get(vault_str, 0)


def _close_thread_caches_for_vault(vault_str: str) -> None:
    wiki_cache = _thread_wiki_index_cache()
    stale_keys = [k for k in wiki_cache if k[0] == vault_str]
    for k in stale_keys:
        _, _, _, _, idx = wiki_cache.pop(k)
        try:
            idx.close()
        except Exception:
            pass
    reg_cache = _thread_registry_cache()
    entry = reg_cache.pop(vault_str, None)
    if entry is not None:
        try:
            entry[1].close()
        except Exception:
            pass


def _invalidate_runtime_caches(vault: Path) -> None:
    vault_str = str(Path(vault).resolve())
    with _RUNTIME_CACHE_LOCK:
        _VAULT_GENERATION[vault_str] = _VAULT_GENERATION.get(vault_str, 0) + 1
    _close_thread_caches_for_vault(vault_str)


def _acquire_registry(vault: Path) -> tuple[Any, bool]:
    db_path = Path(vault) / "output/inventory.sqlite"
    if Registry is not _REAL_REGISTRY:
        return Registry(db_path), True
    vault_str = str(Path(vault).resolve())
    gen = _current_vault_generation(vault_str)
    reg_cache = _thread_registry_cache()
    cached = reg_cache.get(vault_str)
    if cached is not None:
        cached_gen, cached_reg = cached
        if cached_gen == gen:
            return cached_reg, False
        _close_thread_caches_for_vault(vault_str)
    reg = Registry(db_path)
    reg_cache[vault_str] = (gen, reg)
    return reg, False


def _acquire_wiki_index(vault: Path, reg: Any, eff_client: str, catalog: dict[str, Any]) -> WikiIndex | None:
    inv_path = Path(vault) / "output/phase0-canonical-inventory.json"
    if not inv_path.is_file():
        return None
    vault_str = str(Path(vault).resolve())
    gen = _current_vault_generation(vault_str)
    inv_stamp = _wiki_stamp(inv_path)
    key = (vault_str, eff_client)
    wiki_cache = _thread_wiki_index_cache()
    cached = wiki_cache.get(key)
    if cached is not None:
        cached_gen, cached_reg, cached_stamp, cached_catalog, cached_idx = cached
        if (
            cached_gen == gen
            and cached_reg is reg
            and cached_stamp == inv_stamp
            and cached_catalog is catalog
        ):
            return cached_idx
        try:
            cached_idx.close()
        except Exception:
            pass
        wiki_cache.pop(key, None)
    idx = WikiIndex(vault, reg, catalog)
    idx.ensure()
    wiki_cache[key] = (gen, reg, inv_stamp, catalog, idx)
    return idx

APP_URI = "ui://capability-wiki/app.html"
UI_BUNDLE = VAULT / "ui" / "dist" / "index.html"
MAX_SKILL_BYTES = DEFAULT_MAX_RESOURCE_BYTES

mcp = FastMCP("capability-wiki")

_READ_ONLY_ANNOTATIONS = ToolAnnotations(
    readOnlyHint=True,
    destructiveHint=False,
    idempotentHint=True,
    openWorldHint=False,
)
_FEEDBACK_ANNOTATIONS = ToolAnnotations(
    readOnlyHint=False,
    destructiveHint=False,
    idempotentHint=False,
    openWorldHint=False,
)

SEARCH_UI_META = {
    "ui": {"resourceUri": APP_URI},
    "ui/resourceUri": APP_URI,
    "openai/outputTemplate": APP_URI,
    "com.google.antigravity/ui": {
        "entrypoints": [
            {"type": "aux_pane", "title": "Skill Discovery"},
        ]
    },
}


def _telemetry_enabled() -> bool:
    return os.environ.get("CAPABILITY_WIKI_NO_TELEMETRY", "").strip().lower() not in {"1", "true", "yes"}


def _safe_log_usage(skill: str, event: str, *, tier: str = "unknown", outcome: str = "", task: str = "") -> None:
    if not _telemetry_enabled():
        return
    try:
        record_usage_event(VAULT, skill, event, tier=tier, outcome=outcome, task=task)
    except Exception:
        pass


@mcp.resource(
    APP_URI,
    name="Skill Discovery UI",
    mime_type="text/html;profile=mcp-app",
    meta={"ui": {"prefersBorder": False}},
)
def skill_discovery_app_html() -> str:
    if UI_BUNDLE.is_file():
        return UI_BUNDLE.read_text(encoding="utf-8")
    return "<html><body><p>UI bundle non trovato. Esegui <code>npm run build</code> in ui/.</p></body></html>"


def _default_client(client: str | None) -> str:
    val = (client or os.environ.get("ACW_CLIENT") or "antigravity").strip().lower()
    if val == "claude_code":
        val = "claude-code"
    return val if val in {"antigravity", "codex", "opencode", "claude-code", "locally-uncensored"} else "antigravity"


_CLIENT_CATALOG_CACHE: dict[tuple[str, Any], tuple[float, dict[str, Any]]] = {}
_CLIENT_CATALOG_TTL_SEC = 90.0


def _load_client_catalog(client: str) -> dict[str, Any]:
    if client == "codex":
        loader = load_codex_catalog
        call = lambda: loader(Path.home() / ".codex/config.toml")
    elif client == "opencode":
        loader = load_opencode_catalog
        call = loader
    elif client == "claude-code":
        loader = load_claude_code_catalog
        call = loader
    elif client == "locally-uncensored":
        loader = load_locally_uncensored_catalog
        call = loader
    else:
        loader = load_antigravity_catalog
        call = loader
    key = (client, loader)
    now = time.monotonic()
    with _RUNTIME_CACHE_LOCK:
        cached = _CLIENT_CATALOG_CACHE.get(key)
        if cached is not None and (now - cached[0]) < _CLIENT_CATALOG_TTL_SEC:
            return cached[1]
    result = call()
    with _RUNTIME_CACHE_LOCK:
        _CLIENT_CATALOG_CACHE[key] = (now, result)
    return result


def _to_ui_item(it: dict[str, Any]) -> dict[str, Any]:
    return {
        "name": it["name"],
        "provenance": "MEM" if it.get("state") == "memory_recall" or it.get("source") == "memory" else it.get("tier", "CORE"),
        "state": it["state"],
        "reason": (
            f"{it['reason']} — {it['description']}"
            if it.get("matched_domain") and it.get("description")
            else (it.get("description") or it.get("reason", ""))
        ),
        "matchedDomain": it.get("matched_domain") or "",
        **({"status": it["status"]} if "status" in it else {}),
        "canonicalId": it.get("canonical_id", ""),
        **({"canonicalSource": it["canonical_source"]} if "canonical_source" in it else {}),
        **({"memoryEvidence": it["memory_evidence"]} if "memory_evidence" in it else {}),
    }


def _registry_skill_id(match):
    if match.get("canonical_id"):
        return match["canonical_id"]
    if match.get("source") and match.get("name"):
        return f"skill::{match['source']}/{match['name']}"
    return ""


def _resolve_memory(reg, items):
    """Do not attribute name-only feedback to an arbitrary variant."""
    resolved = []
    for item in items:
        if item.get("canonical_id"):
            resolved.append(item)
            continue
        matches = reg.resolve([item["name"]])[0].get("matches", [])
        if len(matches) > 1:
            item = {**item, "possible_ids": {_registry_skill_id(m) for m in matches}}
        elif matches:
            item = {**item, "canonical_id": _registry_skill_id(matches[0])}
        resolved.append(item)
    return resolved


def _memory_exclusions(reg, excluded):
    # Recall runs outside retrieval, so apply registry aliases there too.
    names = {name.casefold() for name in excluded if "::" not in name}
    ids = {name for name in excluded if "::" in name}
    for name in excluded:
        if name in ids:
            continue
        for match in reg.resolve([name])[0].get("matches", []):
            if cid := _registry_skill_id(match):
                ids.add(cid)
            elif match.get("name"):
                names.add(match["name"].casefold())
    return names, ids


def _allowed_memory(items, blocked):
    names, ids = blocked
    return [
        item for item in items
        if item.get("canonical_id") not in ids
        and not ids.intersection(item.get("possible_ids", ()))
        and (item.get("name") or "").casefold() not in names
    ]


def group_candidates(groups: list[list[dict]], limits: list[int]) -> list[list[dict]]:
    """Reserve explicit decisions before limiting additional suggestions."""
    variants = {}
    for group in groups:
        for item in group:
            if item.get("canonical_id") and item.get("name"):
                variants.setdefault(item["name"].casefold(), set()).add(item["canonical_id"])
    seen = set()
    result = []
    for group, limit in zip(groups, limits, strict=True):
        local = {
            item["canonical_id"]: item for item in group
            if item.get("canonical_id") and item.get("source") == "router" and "status" not in item
        }
        selected = []
        count = 0
        for item in group:
            cid = item.get("canonical_id")
            name = item.get("name", "").strip().casefold()
            if not cid and item.get("source") == "memory" and name in variants:
                candidates = variants[name]
                if len(candidates) != 1:
                    continue
                cid = next(iter(candidates))
                candidate = local.get(cid)
                if not candidate or candidate["name"].casefold() != name:
                    continue
                # The name earned the memory slot. Only the router supplied the ID.
                item = {**candidate, "canonical_source": "router", "state": "memory_recall"}
            key = ("id", cid) if cid else ("name", name)
            if "status" not in item:
                if count >= limit or key in seen or not key[1]:
                    continue
                count += 1
            seen.add(key)
            selected.append(item)
        result.append(selected)
    return result


def _memory_mode():
    value = os.environ.get("ACW_MEMORY_MODE", "shadow").strip().lower()
    return value if value in {"off", "legacy", "shadow", "adaptive"} else "shadow"


def _adaptive_preview(query, context, blocked, client):
    current = classify_task_context(query, context)
    bindings = {}
    def revision_lookup(cid):
        binding = _verified_feedback_binding(cid, cid, client=client)
        if binding:
            bindings[cid] = binding
            return binding["source_revision"]
        return None
    scores = score_adaptive_memory(list_stage(VAULT, "USAGE"), current, revision_lookup)
    candidates = []
    for row in scores:
        binding = bindings.get(row["canonical_id"])
        if not binding or row["memory_score"] <= 0 or binding.get("enablement") == "DISABLED":
            continue
        if not memory_candidate_compatible(current, {
                "name": binding["skill"], "description": binding["description"],
                "semantic_profile": binding["semantic_profile"], "kind": "skill"}):
            continue
        candidates.append({**row, "name": binding["skill"]})
    return {"scores": scores, "candidates": _allowed_memory(candidates, blocked)}


def _safe_adaptive_preview(query, context, blocked, client):
    try:
        return _adaptive_preview(query, context, blocked, client)
    except Exception as exc:
        # Shadow failures cannot affect the live legacy route.
        return {"scores": [], "candidates": [], "error": type(exc).__name__}


def _write_adaptive_shadow(query, context, preview, baseline):
    if not _telemetry_enabled():
        return
    try:
        append_adaptive_shadow(VAULT, {
            "recorded_at": datetime.now(timezone.utc).isoformat(),
            "query_hash": hashlib.sha256(json.dumps([query, context]).encode("utf-8")).hexdigest(),
            "mode": "shadow", "scores": preview.get("scores", []),
            "candidate_ids": [item.get("canonical_id") for item in preview.get("candidates", [])],
            "baseline_ids": [item.get("canonical_id") for item in baseline],
            "error": preview.get("error"),
            "router_only_ids": preview.get("router_only_ids", []),
            "projected_ids": preview.get("projected_ids", []),
            "router_projection_preserved": preview.get("router_projection_preserved"),
        })
    except Exception:
        pass


def _record_projection(preview, router_only, projected):
    preview["router_only_ids"] = [item.get("canonical_id") for item in router_only]
    preview["projected_ids"] = [item.get("canonical_id") for item in projected]
    preview["router_projection_preserved"] = projected[:len(router_only)] == router_only


_SUBROUTER_INVENTORY_CACHE: tuple[tuple[int, int] | None, dict[str, dict]] = (None, {})


def _load_verified_inventory() -> dict[str, dict]:
    global _SUBROUTER_INVENTORY_CACHE
    inv_path = VAULT / "output/phase0-canonical-inventory.json"
    try:
        st = inv_path.stat()
        key = (st.st_mtime_ns, st.st_size)
    except OSError:
        return {}
    if _SUBROUTER_INVENTORY_CACHE[0] == key:
        return _SUBROUTER_INVENTORY_CACHE[1]
    try:
        data = load_raw_inventory(inv_path)
    except (OSError, ValueError, TypeError):
        return {}
    items = data.get("capabilities", data.get("items", [])) if isinstance(data, dict) else data
    if not isinstance(items, list):
        return {}
    by_id = {x["canonical_id"]: x for x in items if isinstance(x, dict) and isinstance(x.get("canonical_id"), str)}
    _SUBROUTER_INVENTORY_CACHE = (key, by_id)
    return by_id


def _subrouter_suggestions(query, context, raw):
    valid = dict(_load_verified_inventory())
    for item in raw.get("recommendations", []):
        cid = item.get("canonical_id")
        if cid and cid not in valid:
            valid[cid] = item
    for request in raw.get("requested", []):
        for match in request.get("matches", []):
            cid = match.get("canonical_id")
            if cid and cid not in valid:
                valid[cid] = match
    return suggest_subrouters(VAULT / "output/subrouters.json", valid, (query or "") + " " + (context or ""))


@mcp.tool(title="Skill Discovery", meta=SEARCH_UI_META, annotations=_READ_ONLY_ANNOTATIONS)
def search_skills(
    query: Annotated[
        str,
        Field(
            description=(
                "Concise technical keywords in ENGLISH describing the task or sub-task "
                "(e.g. 'accessibility a11y aria keyboard contrast', 'parallel subagents'). "
                "ALWAYS translate non-English user requests into English keywords."
            )
        ),
    ] = "",
    scope: Annotated[
        str,
        Field(
            description=(
                "'task' (default: top-3 compact, no macro-workflow — use for specific tasks and subagents) "
                "or 'plan' (top-5 + ordered Workflow steps — use when planning multi-phase work)."
            )
        ),
    ] = "task",
    context: Annotated[
        str,
        Field(
            description=(
                "Optional active project stack or domain hint in English "
                "(e.g. 'Next.js Prisma PostgreSQL', 'React Astryx UI', 'Makepad Rust')."
            )
        ),
    ] = "",
    queries: Annotated[
        list[dict[str, Any]] | None,
        Field(
            description=(
                "Optional batch of multi-context searches executed in ONE single MCP call: "
                "[{'context': 'video production', 'query': 'ffmpeg render motion', 'limit': 3}, ...]. "
                "Use this whenever a request spans multiple domains instead of making multiple search_skills calls."
            )
        ),
    ] = None,
    client: str | None = None,
    limit: int | None = None,
    requested: list[str] | None = None,
    excluded: list[str] | None = None,
    plugin: str | None = None,
    provenance: str | None = None,
    domain: str | None = None,
    trigger: str | None = None,
    mcp_tool: str | None = None,
) -> CallToolResult:
    """Search local Agent Capability Wiki skills and render the unified Astryx Skill Discovery UI.

    For multi-domain tasks, pass `queries=[{context, query, limit?}, ...]` to run ONE single batch call
    grouped by context with cross-context deduplication (never spam multiple search_skills calls).
    Use scope='plan' when planning multi-phase work; scope='task' (default) for targeted tasks and subagents.
    Supports optional Unified Gateway filters (`plugin`, `provenance`, `domain`, `trigger`, `mcp_tool`).
    Always pass concise English technical keywords.
    """
    eff_client = _default_client(client)
    scope_norm = "plan" if (scope or "").strip().lower() == "plan" else "task"
    eff_limit = limit if (isinstance(limit, int) and limit > 0) else (5 if scope_norm == "plan" else 3)

    if any(f is not None for f in (plugin, provenance, domain, trigger, mcp_tool)):
        t0 = time.perf_counter()
        gw = _get_skill_gateway()
        gw_res = gw.search_skills_unified(
            query=query,
            plugin=plugin,
            provenance=provenance,
            domain=domain or context or None,
            trigger=trigger,
            mcp_tool=mcp_tool,
            include_duplicates=True,
            limit=eff_limit + len(excluded or []),
        )
        excl_norm = {normalized(x) for x in (excluded or []) if str(x).strip()}
        excl_raw = {str(x).strip().casefold() for x in (excluded or []) if str(x).strip()}
        filtered_skills = [
            s for s in gw_res["skills"]
            if normalized(s.get("name", "")) not in excl_norm
            and str(s.get("skill_id", "")).casefold() not in excl_raw
        ][:eff_limit]
        gw_res = {**gw_res, "skills": filtered_skills, "count": len(filtered_skills)}
        latency_ms = max(1, int((time.perf_counter() - t0) * 1000))
        lines = [f"### Unified Skill Discovery ({gw_res['count']} results)"]
        for s in gw_res["skills"]:
            p_tag = f" [plugin:{s['plugin']}]" if s.get("plugin") else f" [{s['provenance']}]"
            lines.append(f"- **`{s['skill_id']}`** ({s['name']}){p_tag} — {s['description']}")
            _safe_log_usage(s["name"], "recommended", tier=s.get("provenance") or "gateway", outcome="", task=query or "(filtered)")
        if gw_res["duplicates"]:
            lines.append(f"\n*Duplicates/variants detected:* {len(gw_res['duplicates'])}")
        ui_items = [
            {
                "name": s["name"],
                "provenance": (s["plugin"] or s["provenance"]).upper()[:8],
                "state": "found",
                "reason": s["description"],
                "matchedDomain": s["domain"] or s["category"],
                "canonicalId": s["skill_id"],
            }
            for s in gw_res["skills"]
        ]
        filter_task = (query or "").strip() or " ".join(
            f"{k}:{v}"
            for k, v in (("plugin", plugin), ("provenance", provenance), ("domain", domain), ("trigger", trigger), ("mcp_tool", mcp_tool))
            if v
        )
        task_items: list[dict[str, Any]] = []
        for s in gw_res["skills"]:
            sid = s.get("skill_id")
            if sid:
                task_items.append({"canonical_id": sid, "name": s["name"], "status": "FOUND"})
            reconciled_cid = _reconcile_gateway_canonical_id(gw, sid, s["name"])
            if reconciled_cid and reconciled_cid != sid:
                task_items.append({"canonical_id": reconciled_cid, "name": s["name"], "status": "FOUND"})
        _register_task_context(
            filter_task,
            context or domain or "",
            eff_client,
            task_items,
        )
        return CallToolResult(
            content=[TextContent(type="text", text="\n".join(lines))],
            structuredContent={
                "gateway": gw_res,
                "run": {
                    "id": f"gw-{int(time.time() * 1000)}",
                    "query": query or "(filtered)",
                    "state": "found" if gw_res["skills"] else "empty",
                    "backend": "skill-gateway",
                    "latencyMs": latency_ms,
                    "items": ui_items,
                },
            },
        )

    if queries is not None:
        return _run_batch_search(
            queries=queries,
            scope_norm=scope_norm,
            default_limit=eff_limit,
            eff_client=eff_client,
            requested=requested or [],
            excluded=excluded or [],
        )

    mode = _memory_mode()
    t0 = time.perf_counter()
    fresh = _ensure_fresh_inventory_for_client(eff_client)
    if isinstance(fresh, dict) and fresh.get("refreshed"):
        _invalidate_runtime_caches(VAULT)
    reg, should_close_reg = _acquire_registry(VAULT)
    try:
        catalog = _load_client_catalog(eff_client)
        wiki_index = _acquire_wiki_index(VAULT, reg, eff_client, catalog)
        payload = {
            "task": query,
            "context": context or "",
            "requested": requested or [],
            "excluded": excluded or [],
            "discover_additional": True,
        }
        blocked = _memory_exclusions(reg, excluded or [])
        route_kwargs: dict[str, Any] = {
            "limit": eff_limit + len(requested or []),
            "client_catalog": catalog,
        }
        if wiki_index is not None:
            route_kwargs["wiki_index"] = wiki_index
        raw = route_structured(reg, VAULT / "wiki/entities/capabilities", payload, **route_kwargs)
        if mode != "off":
            memory_items = recall_memory_skills(VAULT, query, limit=1 if scope_norm == "task" else 2, context=context or "")
            memory_items = _resolve_memory(reg, memory_items)
        else:
            memory_items = []
    finally:
        if should_close_reg:
            reg.close()

    elapsed_ms = round((time.perf_counter() - t0) * 1000.0, 2)
    raw["backend_used"] = "capability-wiki"
    raw["router_ms"] = elapsed_ms

    mem_limit = 1 if scope_norm == "task" else 2
    allowed_legacy_mem = _allowed_memory(memory_items, blocked)
    if mode == "off":
        activity = normalize_router_payload(raw, query=query)
        if scope_norm == "task":
            activity["workflow"] = None
        activity["items"] = group_candidates([activity["items"]], [eff_limit])[0]
    elif mode == "legacy":
        activity = normalize_router_payload(raw, query=query, memory_items=allowed_legacy_mem)
        if scope_norm == "task":
            activity["workflow"] = None
        activity["items"] = group_candidates([activity["items"]], [eff_limit])[0]
    else:
        preview = _safe_adaptive_preview(query, context or "", blocked, eff_client)
        router_activity = normalize_router_payload(raw, query=query)
        router_only = group_candidates([router_activity["items"]], [eff_limit])[0]
        adaptive_memory = preview.get("candidates", []) if router_activity["state"] != "error_fallback" else []
        projected = protected_memory_merge([router_only], [adaptive_memory], [mem_limit])[0]
        _record_projection(preview, router_only, projected)
        if mode == "adaptive":
            chosen = projected
        else:
            legacy_memory = [
                m for m in allowed_legacy_mem if (m.get("canonical_id") or "").strip()
            ] if router_activity["state"] != "error_fallback" else []
            chosen = protected_memory_merge([router_only], [legacy_memory], [mem_limit])[0]
        _write_adaptive_shadow(query, context or "", preview, chosen)
        router_activity["items"] = chosen
        if len(chosen) > len(router_only):
            router_activity["system"] = "combined" if router_only else "memory"
            router_activity["state"] = "found" if router_only else "memory_recall"
        if scope_norm == "task":
            router_activity["workflow"] = None
        activity = router_activity

    run_obj: dict[str, Any] = {
        "id": f"run-{int(time.time() * 1000)}",
        "query": query or "(nessuna query)",
        "state": activity["state"],
        "backend": activity["backend"],
        "latencyMs": elapsed_ms,
        "items": [_to_ui_item(it) for it in activity["items"]],
    }
    wf = activity.get("workflow")
    if scope_norm == "plan" and isinstance(wf, dict) and wf.get("ordered_steps"):
        run_obj["workflow"] = {
            "pattern": wf.get("pattern", ""),
            "maxSkillsPerStep": wf.get("max_skills_per_step", 1),
            "steps": [
                {"role": s["role"], "skillName": s["skill_name"], "matched": s["skill_name"] in {i["name"] for i in run_obj["items"]}}
                for s in wf["ordered_steps"]
            ],
        }

    if suggestions := _subrouter_suggestions(query, context or "", raw):
        run_obj["subrouters"] = suggestions
        activity["subrouters"] = suggestions

    _register_task_context(query, context or "", eff_client, activity["items"])
    for it in activity["items"]:
        if "status" in it:
            continue
        _safe_log_usage(it["name"], "recommended", tier=it.get("tier", "unknown"), task=query)

    md = render_markdown(activity, variant="unified", scope=scope_norm)
    return CallToolResult(
        content=[TextContent(type="text", text=md)],
        structuredContent={"run": run_obj},
    )


def _run_batch_search(
    *,
    queries: list[dict[str, Any]],
    scope_norm: str,
    default_limit: int,
    eff_client: str,
    requested: list[str],
    excluded: list[str],
) -> CallToolResult:
    valid_slots: list[tuple[str, str, int]] = []
    for slot in queries:
        if not isinstance(slot, dict):
            continue
        sq = str(slot.get("query") or "").strip()
        if not sq:
            continue
        sc = str(slot.get("context") or "").strip()
        sl = slot.get("limit")
        slot_limit = sl if (isinstance(sl, int) and sl > 0) else default_limit
        valid_slots.append((sc or sq, sq, slot_limit))

    t0 = time.perf_counter()
    if not valid_slots:
        empty_act = {
            "system": "router",
            "state": "empty",
            "query": "(nessuna query)",
            "backend": "capability-wiki",
            "latency_ms": 0.0,
            "items": [],
            "groups": [],
            "workflow": None,
            "diagnostics": [],
        }
        run_obj = {
            "id": f"run-{int(time.time() * 1000)}",
            "query": "(nessuna query)",
            "state": "empty",
            "backend": "capability-wiki",
            "latencyMs": 0.0,
            "items": [],
            "groups": [],
        }
        return CallToolResult(
            content=[TextContent(type="text", text=render_markdown(empty_act, variant="unified", scope=scope_norm))],
            structuredContent={"run": run_obj},
        )

    fresh = _ensure_fresh_inventory_for_client(eff_client)
    if isinstance(fresh, dict) and fresh.get("refreshed"):
        _invalidate_runtime_caches(VAULT)
    reg, should_close_reg = _acquire_registry(VAULT)
    groups = []
    router_groups = []
    router_states = []
    legacy_memory_groups = []
    mode = _memory_mode()
    all_items: list[dict[str, Any]] = []
    md_groups: list[dict[str, Any]] = []
    ui_groups: list[dict[str, Any]] = []
    first_workflow = None
    raw_snapshots: list[tuple[str, str, dict[str, Any]]] = []
    try:
        catalog = _load_client_catalog(eff_client)
        wiki_index = _acquire_wiki_index(VAULT, reg, eff_client, catalog)
        blocked = _memory_exclusions(reg, excluded)
        wiki_dir = VAULT / "wiki/entities/capabilities"
        # Earlier selections may occupy the entire prefix returned by retrieval.
        reserved = len(requested)
        for idx, (ctx_label, sq, slot_limit) in enumerate(valid_slots):
            payload = {
                "task": sq,
                "context": ctx_label if ctx_label != sq else "",
                "requested": requested if idx == 0 else [],
                "excluded": excluded,
                "discover_additional": True,
            }
            route_kwargs: dict[str, Any] = {
                "limit": slot_limit + reserved,
                "client_catalog": catalog,
            }
            if wiki_index is not None:
                route_kwargs["wiki_index"] = wiki_index
            raw = route_structured(reg, wiki_dir, payload, **route_kwargs)
            reserved += slot_limit
            raw["backend_used"] = "capability-wiki"
            raw_snapshots.append((sq, payload["context"], raw))
            if mode != "off":
                mem = recall_memory_skills(VAULT, sq, limit=1, context=payload["context"])
                mem = _resolve_memory(reg, mem)
                allowed_mem = _allowed_memory(mem, blocked)
            else:
                allowed_mem = []
            if mode == "legacy":
                act = normalize_router_payload(raw, query=sq, memory_items=allowed_mem)
            else:
                act = normalize_router_payload(raw, query=sq)
            if first_workflow is None and scope_norm == "plan" and act.get("workflow"):
                first_workflow = act["workflow"]

            groups.append(act["items"])
            if mode in {"shadow", "adaptive"}:
                router_groups.append(act["items"])
                router_states.append(act["state"])
                legacy_memory_groups.append(
                    [m for m in allowed_mem if (m.get("canonical_id") or "").strip()]
                    if act["state"] != "error_fallback"
                    else []
                )

        limits = [slot[2] for slot in valid_slots]
        if mode in {"shadow", "adaptive"}:
            router_only = group_candidates(router_groups, limits)
            previews = [_safe_adaptive_preview(sq, label if label != sq else "", blocked, eff_client)
                        for label, sq, _ in valid_slots]
            memory = [p.get("candidates", []) if state != "error_fallback" else []
                      for p, state in zip(previews, router_states, strict=True)]
            projected = protected_memory_merge(router_only, memory, [1] * len(valid_slots))
            shadow_protected = protected_memory_merge(router_only, legacy_memory_groups, [1] * len(valid_slots))
            chosen_groups = projected if mode == "adaptive" else shadow_protected
            for (label, sq, _), preview, base, candidate, chosen in zip(
                    valid_slots, previews, router_only, projected, chosen_groups, strict=True):
                _record_projection(preview, base, candidate)
                _write_adaptive_shadow(sq, label if label != sq else "", preview, chosen)
            grouped = chosen_groups
        else:
            grouped = group_candidates(groups, limits)
        for (ctx_label, sq, _), dedup_items in zip(valid_slots, grouped, strict=True):
            all_items.extend(dedup_items)
            _register_task_context(sq, ctx_label if ctx_label != sq else "", eff_client, dedup_items)
            for it in dedup_items:
                if "status" in it:
                    continue
                _safe_log_usage(it["name"], "recommended", tier=it.get("tier", "unknown"), task=sq)

            md_groups.append({"context": ctx_label, "query": sq, "items": dedup_items})
            ui_groups.append({"context": ctx_label, "query": sq, "items": [_to_ui_item(it) for it in dedup_items]})
    finally:
        if should_close_reg:
            reg.close()

    elapsed_ms = round((time.perf_counter() - t0) * 1000.0, 2)
    batch_label = " · ".join(g["context"] for g in md_groups)
    overall_state = "found" if any(it.get("status", "FOUND") == "FOUND" for it in all_items) else "empty"
    activity = {
        "system": "router",
        "state": overall_state,
        "query": batch_label,
        "backend": "capability-wiki",
        "latency_ms": elapsed_ms,
        "items": all_items,
        "groups": md_groups,
        "workflow": first_workflow if scope_norm == "plan" else None,
        "diagnostics": [],
    }
    run_obj: dict[str, Any] = {
        "id": f"run-{int(time.time() * 1000)}",
        "query": batch_label,
        "state": overall_state,
        "backend": "capability-wiki",
        "latencyMs": elapsed_ms,
        "items": [_to_ui_item(it) for it in all_items],
        "groups": ui_groups,
    }
    if scope_norm == "plan" and isinstance(first_workflow, dict) and first_workflow.get("ordered_steps"):
        all_ui_names = {i["name"] for i in run_obj["items"]}
        run_obj["workflow"] = {
            "pattern": first_workflow.get("pattern", ""),
            "maxSkillsPerStep": first_workflow.get("max_skills_per_step", 1),
            "steps": [
                {"role": s["role"], "skillName": s["skill_name"], "matched": s["skill_name"] in all_ui_names}
                for s in first_workflow["ordered_steps"]
            ],
        }

    batch_subrouters: list[dict[str, Any]] = []
    seen_subrouters: set[str] = set()
    for sq, sctx, raw_snap in raw_snapshots:
        for sug in _subrouter_suggestions(sq, sctx, raw_snap) or []:
            rid = str(sug.get("router_id") or sug.get("parent_id") or "")
            if rid and rid not in seen_subrouters:
                seen_subrouters.add(rid)
                batch_subrouters.append(sug)
    if batch_subrouters:
        run_obj["subrouters"] = batch_subrouters
        activity["subrouters"] = batch_subrouters

    md = render_markdown(activity, variant="unified", scope=scope_norm)
    return CallToolResult(
        content=[TextContent(type="text", text=md)],
        structuredContent={"run": run_obj},
    )


def _resolve_skill_entry(identifier: str, client: str) -> tuple[dict[str, Any] | None, str, str | None]:
    ident = (identifier or "").strip()
    if excluded_identifier(ident):
        return None, "", "Skill is unavailable in CapWiki."
    if not ident or ".." in ident or "\\" in ident or (len(ident) >= 2 and ident[1] == ":" and ident[0].isalpha()):
        return None, "", f"Invalid skill identifier (path traversal blocked): {identifier!r}"

    # Converge with SkillGateway so skill::plugin:..., plugin:skill, skill::<src>/<name>, and bare names all resolve.
    if ident.startswith("skill::plugin:") or (":" in ident and "::" not in ident):
        gw_match = _get_skill_gateway().resolve_skill(ident)
        if gw_match and gw_match.get("path"):
            return gw_match, gw_match["canonical_id"], None

    fresh = _ensure_fresh_inventory_for_client(client)
    if isinstance(fresh, dict) and fresh.get("refreshed"):
        _invalidate_runtime_caches(VAULT)
    reg, should_close_reg = _acquire_registry(VAULT)
    match = None
    canonical_id = ""
    try:
        catalog = _load_client_catalog(client)
        if "::" in ident:
            idx = _acquire_wiki_index(VAULT, reg, client, catalog)
            if idx is not None:
                exact = idx.exact(ident)
                if exact and (exact.get("resolution") or {}).get("matches"):
                    match = exact["resolution"]["matches"][0]
                    canonical_id = exact.get("canonical_id", ident)
            else:
                idx = WikiIndex(VAULT, reg, catalog)
                try:
                    exact = idx.exact(ident)
                    if exact and (exact.get("resolution") or {}).get("matches"):
                        match = exact["resolution"]["matches"][0]
                        canonical_id = exact.get("canonical_id", ident)
                finally:
                    idx.close()
        if match is None:
            resolved = reg.resolve([ident])[0]
            matches = resolved.get("matches") or []
            if len(matches) == 1:
                match = matches[0]
            elif len(matches) > 1:
                scored = sorted(matches, key=lambda m: _match_tier(m, client))
                match = scored[0]
            if match:
                canonical_id = match.get("canonical_id") or f"skill::{match.get('source', 'core')}/{match.get('name', ident)}"
    finally:
        if should_close_reg:
            reg.close()

    if not match or not match.get("path"):
        gw_match = _get_skill_gateway().resolve_skill(ident)
        if gw_match and gw_match.get("path"):
            return gw_match, gw_match["canonical_id"], None
        return None, "", f"Skill not found in inventory: {ident}"
    return match, canonical_id, None


def _list_skill_resources(skill_dir: Path) -> list[str]:
    resources: list[str] = []
    try:
        base_resolved = skill_dir.resolve()
    except OSError:
        return resources
    for sub in ("scripts", "references", "assets"):
        d = skill_dir / sub
        if not d.is_dir() or d.is_symlink() or d.is_junction():
            continue
        for root, dirs, fnames in os.walk(d, followlinks=False):
            root_p = Path(root)
            dirs[:] = sorted(
                dn for dn in dirs
                if not dn.startswith(".")
                and not (root_p / dn).is_symlink()
                and not (root_p / dn).is_junction()
            )
            for fn in sorted(fnames):
                fp = root_p / fn
                if fp.is_symlink():
                    continue
                try:
                    resolved = fp.resolve()
                    if not resolved.is_relative_to(base_resolved):
                        continue
                    rel_parts = fp.relative_to(skill_dir).parts
                    if check_resource_path_policy(rel_parts) is not None:
                        continue
                    resources.append(fp.relative_to(skill_dir).as_posix())
                except OSError:
                    continue
    return resources


def _read_bounded_with_revision(path: Path) -> tuple[str, int, bool, bool, str | None]:
    """Hash the exact bytes delivered, never bind a binary or incomplete read."""
    with path.open("rb") as fh:
        raw_bytes = fh.read(MAX_SKILL_BYTES + 1)
    if b"\x00" in raw_bytes[:8192]:
        return "", len(raw_bytes), True, False, None
    truncated = len(raw_bytes) > MAX_SKILL_BYTES
    text = raw_bytes[:MAX_SKILL_BYTES].decode("utf-8-sig", errors="replace")
    if truncated:
        text += f"\n\n[TRUNCATED: file exceeded {MAX_SKILL_BYTES} bytes limit]"
    revision = None if truncated else "sha256:" + hashlib.sha256(raw_bytes).hexdigest()
    return text, min(len(raw_bytes), MAX_SKILL_BYTES), False, truncated, revision


def _verified_feedback_binding(skill: str, canonical_id: str | None, *, client=None) -> dict[str, Any] | None:
    """Resolve identifiers as requests, never trust them as authoritative bindings."""
    skill = (skill or "").strip()
    if not skill:
        return None
    requested = canonical_id or (skill if skill.startswith("skill::") else None)
    if requested and (not requested.startswith("skill::") or ".." in requested or "\\" in requested):
        return None
    if skill.startswith("skill::") and requested != skill:
        return None
    reg, should_close_reg = _acquire_registry(VAULT)
    try:
        # Exact canonical cards are validated against the independent Registry by WikiIndex.
        match = None
        exact = None
        if requested and (VAULT / "output/phase0-retrieval.sqlite").is_file():
            client = client or _default_client(None)
            catalog = _load_client_catalog(client)
            idx = _acquire_wiki_index(VAULT, reg, client, catalog)
            if idx is not None:
                exact = idx.exact(requested)
            else:
                idx = WikiIndex(VAULT, reg, catalog)
                try:
                    exact = idx.exact(requested)
                finally:
                    idx.close()
            if exact:
                resolution = exact.get("resolution") or {}
                matches = resolution.get("matches") or []
                if (exact.get("kind") != "skill" or exact.get("canonical_id") != requested
                        or resolution.get("status") != "FOUND" or len(matches) != 1):
                    return None
                match = matches[0]
                if skill != requested:
                    aliases = reg.resolve([skill])[0].get("matches") or []
                    if not any(match["path"] in (row.get("locations") or [row["path"]])
                               and row.get("digest") == match.get("digest") for row in aliases):
                        return None
        if match is None:
            # Fallback IDs are valid only for a unique Registry resolution.
            name = requested.rsplit("/", 1)[-1] if skill == requested else skill
            matches = reg.resolve([name])[0].get("matches") or []
            if len(matches) != 1:
                return None
            match = matches[0]
            derived = _registry_skill_id(match)
            if not derived or (requested and requested != derived):
                return None
            requested = derived
        path = Path(match["path"])
        revision = _read_bounded_with_revision(path)[-1]
        if not revision or revision != "sha256:" + match.get("digest", ""):
            return None
        return {"canonical_id": requested, "source_revision": revision,
                "skill": match["name"], "tier": match.get("source") or "unknown",
                "path": str(path.resolve()), "description": match.get("description", ""),
                "semantic_profile": (exact or {}).get("semantic_profile"),
                "enablement": match.get("enablement", "UNKNOWN")}
    except (OSError, ValueError, KeyError):
        return None
    finally:
        if should_close_reg:
            reg.close()


# Receipts are mirrored in-memory and persisted in <VAULT>/output/memory-receipts.sqlite (WAL)
# so recycled codemode stdio worker processes preserve 1h read/task correlation.
_READ_RECEIPTS: OrderedDict[str, dict[str, Any]] = OrderedDict()
_RECEIPT_TTL_SECONDS = 3600
_RECEIPT_LIMIT = 1024
_TASK_RECEIPTS: OrderedDict[str, dict[str, Any]] = OrderedDict()
_RECEIPT_LOCK = threading.RLock()


def _receipts_db_path(vault: Path | None = None) -> Path:
    return Path(vault or VAULT) / "output" / "memory-receipts.sqlite"


def _open_receipts_db(vault: Path | None = None) -> sqlite3.Connection:
    db_path = _receipts_db_path(vault)
    db_path.parent.mkdir(parents=True, exist_ok=True)
    conn = configure_sqlite_connection(sqlite3.connect(db_path, timeout=30.0))
    conn.row_factory = sqlite3.Row
    conn.executescript(
        """
        CREATE TABLE IF NOT EXISTS task_receipts (
            task_id TEXT PRIMARY KEY,
            client TEXT NOT NULL,
            task TEXT NOT NULL,
            context TEXT NOT NULL,
            canonical_ids TEXT NOT NULL,
            recorded_at REAL NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_task_receipts_recorded_at
            ON task_receipts(recorded_at);
        CREATE TABLE IF NOT EXISTS read_receipts (
            canonical_id TEXT NOT NULL,
            client TEXT NOT NULL,
            skill TEXT NOT NULL,
            tier TEXT NOT NULL,
            path TEXT NOT NULL,
            source_revision TEXT NOT NULL,
            task_ids TEXT NOT NULL,
            recorded_at REAL NOT NULL,
            PRIMARY KEY (canonical_id, client)
        );
        CREATE INDEX IF NOT EXISTS idx_read_receipts_recorded_at
            ON read_receipts(recorded_at);
        """
    )
    return conn


def _prune_expired_receipts(conn: sqlite3.Connection, now: float) -> None:
    cutoff = now - _RECEIPT_TTL_SECONDS
    conn.execute("DELETE FROM task_receipts WHERE recorded_at < ?", (cutoff,))
    conn.execute("DELETE FROM read_receipts WHERE recorded_at < ?", (cutoff,))


def _normalized_task(value, limit):
    return " ".join(unicodedata.normalize("NFKC", (value or "")[:limit]).casefold().split())


def _register_task_context(task, context, client, items):
    """Issue a server-owned correlation ID per normalized task/context and persist in WAL SQLite."""
    if not _telemetry_enabled() or client != _default_client(None):
        return
    nt, nc = _normalized_task(task, 160), _normalized_task(context, 512)
    if not nt:
        return
    ids = {it.get("canonical_id") for it in items
           if it.get("canonical_id") and it.get("status", "FOUND") == "FOUND"}
    if not ids:
        return
    key = hashlib.sha256(json.dumps([client, nt, nc]).encode("utf-8")).hexdigest()
    now = time.time()
    task_val = (task or "")[:160]
    context_val = (context or "")[:512]
    with _RECEIPT_LOCK:
        previous = _TASK_RECEIPTS.get(key, {})
        merged_ids = ids | set(previous.get("canonical_ids", set()))
        try:
            conn = _open_receipts_db()
            try:
                _prune_expired_receipts(conn, now)
                row = conn.execute(
                    "SELECT canonical_ids FROM task_receipts WHERE task_id = ?",
                    (key,),
                ).fetchone()
                if row is not None:
                    try:
                        merged_ids |= set(json.loads(row["canonical_ids"]))
                    except (TypeError, ValueError):
                        pass
                conn.execute(
                    """
                    INSERT INTO task_receipts (task_id, client, task, context, canonical_ids, recorded_at)
                    VALUES (?, ?, ?, ?, ?, ?)
                    ON CONFLICT(task_id) DO UPDATE SET
                        client = excluded.client,
                        task = excluded.task,
                        context = excluded.context,
                        canonical_ids = excluded.canonical_ids,
                        recorded_at = excluded.recorded_at
                    """,
                    (key, client, task_val, context_val, json.dumps(sorted(merged_ids)), now),
                )
                conn.commit()
            finally:
                conn.close()
        except (OSError, sqlite3.Error):
            pass
        _TASK_RECEIPTS[key] = {"task": task_val, "context": context_val,
                               "client": client, "canonical_ids": merged_ids,
                               "seen_at": now}
        _TASK_RECEIPTS.move_to_end(key)
        while len(_TASK_RECEIPTS) > _RECEIPT_LIMIT:
            _TASK_RECEIPTS.popitem(last=False)


def _remember_read(identifier, canonical_id, path, revision, client) -> bool:
    if not _telemetry_enabled() or not revision or client != _default_client(None):
        return False
    try:
        binding = _verified_feedback_binding(identifier, canonical_id)
        if not binding or binding["source_revision"] != revision or binding["path"] != str(path.resolve()):
            return False
    except (OSError, sqlite3.Error, ValueError, KeyError):
        return False
    resolved_cid = binding["canonical_id"]
    now = time.time()
    with _RECEIPT_LOCK:
        task_ids = {key for key, task in _TASK_RECEIPTS.items()
                    if resolved_cid in task["canonical_ids"] and task["client"] == client
                    and now - task["seen_at"] <= _RECEIPT_TTL_SECONDS}
        try:
            conn = _open_receipts_db()
            try:
                _prune_expired_receipts(conn, now)
                rows = conn.execute(
                    "SELECT task_id, canonical_ids FROM task_receipts WHERE client = ? AND recorded_at >= ?",
                    (client, now - _RECEIPT_TTL_SECONDS),
                ).fetchall()
                for row in rows:
                    try:
                        cids = json.loads(row["canonical_ids"])
                    except (TypeError, ValueError):
                        continue
                    if resolved_cid in cids:
                        task_ids.add(row["task_id"])
                conn.execute(
                    """
                    INSERT INTO read_receipts (
                        canonical_id, client, skill, tier, path, source_revision, task_ids, recorded_at
                    )
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                    ON CONFLICT(canonical_id, client) DO UPDATE SET
                        skill = excluded.skill,
                        tier = excluded.tier,
                        path = excluded.path,
                        source_revision = excluded.source_revision,
                        task_ids = excluded.task_ids,
                        recorded_at = excluded.recorded_at
                    """,
                    (
                        resolved_cid,
                        client,
                        binding["skill"],
                        binding["tier"],
                        binding["path"],
                        binding["source_revision"],
                        json.dumps(sorted(task_ids)),
                        now,
                    ),
                )
                conn.commit()
            finally:
                conn.close()
        except (OSError, sqlite3.Error):
            pass
        _READ_RECEIPTS[resolved_cid] = {**binding, "client": client, "read_at": now, "task_ids": task_ids}
        _READ_RECEIPTS.move_to_end(resolved_cid)
        while len(_READ_RECEIPTS) > _RECEIPT_LIMIT:
            _READ_RECEIPTS.popitem(last=False)
    return True


def _load_persisted_read_receipt(canonical_id: str, client: str, now: float) -> dict[str, Any] | None:
    db_path = _receipts_db_path()
    if not db_path.is_file():
        return None
    try:
        conn = _open_receipts_db()
        try:
            cutoff = now - _RECEIPT_TTL_SECONDS
            if conn.execute(
                "SELECT 1 FROM read_receipts WHERE recorded_at < ? LIMIT 1", (cutoff,)
            ).fetchone() is not None:
                _prune_expired_receipts(conn, now)
                conn.commit()
            row = conn.execute(
                """
                SELECT canonical_id, client, skill, tier, path, source_revision, task_ids, recorded_at
                FROM read_receipts
                WHERE canonical_id = ? AND client = ? AND recorded_at >= ?
                """,
                (canonical_id, client, cutoff),
            ).fetchone()
            if row is None:
                return None
            try:
                tids = set(json.loads(row["task_ids"]))
            except (TypeError, ValueError):
                tids = set()
            return {
                "canonical_id": row["canonical_id"],
                "client": row["client"],
                "skill": row["skill"],
                "tier": row["tier"],
                "path": row["path"],
                "source_revision": row["source_revision"],
                "task_ids": tids,
                "read_at": float(row["recorded_at"]),
            }
        finally:
            conn.close()
    except (OSError, sqlite3.Error):
        return None


def _load_persisted_task_receipts(task_ids: set[str], client: str, now: float) -> dict[str, dict[str, Any]]:
    if not task_ids:
        return {}
    db_path = _receipts_db_path()
    if not db_path.is_file():
        return {}
    out: dict[str, dict[str, Any]] = {}
    try:
        conn = _open_receipts_db()
        try:
            cutoff = now - _RECEIPT_TTL_SECONDS
            if conn.execute(
                "SELECT 1 FROM task_receipts WHERE recorded_at < ? LIMIT 1", (cutoff,)
            ).fetchone() is not None:
                _prune_expired_receipts(conn, now)
                conn.commit()
            placeholders = ",".join("?" for _ in task_ids)
            rows = conn.execute(
                f"""
                SELECT task_id, client, task, context, canonical_ids, recorded_at
                FROM task_receipts
                WHERE client = ? AND recorded_at >= ? AND task_id IN ({placeholders})
                """,
                (client, cutoff, *sorted(task_ids)),
            ).fetchall()
            for row in rows:
                try:
                    cids = set(json.loads(row["canonical_ids"]))
                except (TypeError, ValueError):
                    cids = set()
                out[row["task_id"]] = {
                    "task": row["task"],
                    "context": row["context"],
                    "client": row["client"],
                    "canonical_ids": cids,
                    "seen_at": float(row["recorded_at"]),
                }
        finally:
            conn.close()
    except (OSError, sqlite3.Error):
        return {}
    return out


def _find_receipt_alternatives(path: str, source_revision: str, exclude_cid: str, client: str) -> list[str]:
    now = time.time()
    found: set[str] = set()
    with _RECEIPT_LOCK:
        for r in _READ_RECEIPTS.values():
            if (
                r.get("client") == client
                and now - r.get("read_at", 0) <= _RECEIPT_TTL_SECONDS
                and r.get("path") == path
                and r.get("source_revision") == source_revision
                and r.get("canonical_id") != exclude_cid
            ):
                found.add(r["canonical_id"])
        db_path = _receipts_db_path()
        if db_path.is_file():
            try:
                conn = _open_receipts_db()
                try:
                    rows = conn.execute(
                        """
                        SELECT canonical_id FROM read_receipts
                        WHERE client = ? AND path = ? AND source_revision = ?
                          AND canonical_id != ? AND recorded_at >= ?
                        """,
                        (client, path, source_revision, exclude_cid, now - _RECEIPT_TTL_SECONDS),
                    ).fetchall()
                    for row in rows:
                        found.add(row["canonical_id"])
                finally:
                    conn.close()
            except (OSError, sqlite3.Error):
                pass
    return sorted(found)


def _authorized_skill_roots() -> list[Path]:
    """Return resolved authorized root directories for read_skill() verification."""
    roots: list[Path] = []
    seen: set[Path] = set()
    for _, base in _inventory_mod.get_roots(include_other_runtimes=True):
        try:
            resolved = Path(base).resolve()
        except OSError:
            continue
        if resolved not in seen:
            seen.add(resolved)
            roots.append(resolved)
    try:
        vault_resolved = Path(VAULT).resolve()
        if vault_resolved not in seen:
            seen.add(vault_resolved)
            roots.append(vault_resolved)
    except OSError:
        pass
    with _GATEWAY_LOCK:
        if _GATEWAY_SINGLETON is not None and _GATEWAY_VAULT == Path(VAULT).resolve():
            for _, base in list(_GATEWAY_SINGLETON.plugin_roots) + list(_GATEWAY_SINGLETON.skill_roots):
                try:
                    resolved = Path(base).resolve()
                except OSError:
                    continue
                if resolved not in seen:
                    seen.add(resolved)
                    roots.append(resolved)
    return roots


def _reconcile_gateway_canonical_id(
    gw: SkillGateway,
    skill_id: str | None,
    skill_name: str,
    *,
    skill_path: Path | None = None,
    source_revision: str | None = None,
) -> str | None:
    """Resolve a SkillGateway skill to its verified Registry canonical_id via exact resolved path/revision."""
    target_path = skill_path
    if target_path is None and skill_id:
        try:
            resolved_gw = gw.resolve_skill(skill_id)
            if resolved_gw and resolved_gw.get("path"):
                target_path = Path(resolved_gw["path"])
        except Exception:
            target_path = None
    if target_path is None:
        return None
    try:
        resolved_str = str(target_path.resolve())
    except OSError:
        return None
    reg, should_close_reg = _acquire_registry(VAULT)
    try:
        matches = reg.resolve([skill_name])[0].get("matches") or []
        exact_matches = []
        for m in matches:
            try:
                m_path = str(Path(m["path"]).resolve())
            except (OSError, KeyError, TypeError):
                continue
            if m_path != resolved_str:
                continue
            if source_revision and ("sha256:" + (m.get("digest") or "")) != source_revision:
                continue
            exact_matches.append(m)
        if len(exact_matches) == 1:
            return _registry_skill_id(exact_matches[0]) or None
    except (OSError, sqlite3.Error, ValueError, KeyError):
        return None
    finally:
        if should_close_reg:
            reg.close()
    return None


def _match_receipt_candidates(receipt: dict[str, Any], client: str, now: float, nt: str, nc: str) -> list[tuple[str, dict[str, Any]]]:
    missing_task_ids = {
        key for key in receipt["task_ids"]
        if key not in _TASK_RECEIPTS or now - _TASK_RECEIPTS[key]["seen_at"] > _RECEIPT_TTL_SECONDS
    }
    persisted_tasks = _load_persisted_task_receipts(missing_task_ids, client, now) if missing_task_ids else {}
    candidates = []
    for key in receipt["task_ids"]:
        observed = _TASK_RECEIPTS.get(key)
        if not observed or now - observed["seen_at"] > _RECEIPT_TTL_SECONDS:
            observed = persisted_tasks.get(key)
        if not observed or now - observed["seen_at"] > _RECEIPT_TTL_SECONDS:
            continue
        if nt and _normalized_task(observed["task"], 160) != nt:
            continue
        if nc and _normalized_task(observed["context"], 512) != nc:
            continue
        candidates.append((key, observed))
    return candidates


def _correlate_feedback(binding, task, context, client):
    if not binding:
        return None
    now = time.time()
    nt, nc = _normalized_task(task, 160), _normalized_task(context, 512)
    with _RECEIPT_LOCK:
        receipt = _READ_RECEIPTS.get(binding["canonical_id"])
        valid_mem = (
            receipt is not None
            and receipt["client"] == client
            and now - receipt["read_at"] <= _RECEIPT_TTL_SECONDS
            and receipt["source_revision"] == binding["source_revision"]
            and receipt["path"] == binding["path"]
        )
        candidates = _match_receipt_candidates(receipt, client, now, nt, nc) if valid_mem else []
        if not valid_mem or not candidates:
            persisted = _load_persisted_read_receipt(binding["canonical_id"], client, now)
            valid_persisted = (
                persisted is not None
                and persisted["client"] == client
                and now - persisted["read_at"] <= _RECEIPT_TTL_SECONDS
                and persisted["source_revision"] == binding["source_revision"]
                and persisted["path"] == binding["path"]
            )
            if valid_persisted:
                if valid_mem:
                    merged_task_ids = set(receipt["task_ids"]) | set(persisted["task_ids"])
                    persisted = {**persisted, "task_ids": merged_task_ids, "read_at": max(receipt["read_at"], persisted["read_at"])}
                _READ_RECEIPTS[binding["canonical_id"]] = persisted
                _READ_RECEIPTS.move_to_end(binding["canonical_id"])
                candidates = _match_receipt_candidates(persisted, client, now, nt, nc)
            elif not valid_mem:
                return None
        return candidates[0] if len(candidates) == 1 else None


@mcp.tool(title="Read Skill", meta={"ui": {"resourceUri": APP_URI}}, annotations=_READ_ONLY_ANNOTATIONS)
def read_skill(identifier: str, client: str | None = None) -> CallToolResult:
    """Safely load a SKILL.md by canonical_id or skill name (no arbitrary filesystem paths allowed)."""
    match, canonical_id, err = _resolve_skill_entry(identifier, _default_client(client))
    if err or match is None:
        return CallToolResult(isError=True, content=[TextContent(type="text", text=err or "Skill not found")])

    skill_path = Path(match["path"])
    if not skill_path.is_file():
        return CallToolResult(
            isError=True,
            content=[TextContent(type="text", text=f"Indexed skill file missing on disk: {skill_path}")],
        )

    if not _is_within_authorized(skill_path, _authorized_skill_roots()):
        return CallToolResult(
            isError=True,
            content=[TextContent(type="text", text=f"Skill path outside authorized roots blocked: {skill_path}")],
        )

    text, read_len, is_binary, truncated, source_revision = _read_bounded_with_revision(skill_path)
    if is_binary:
        return CallToolResult(
            isError=True,
            content=[TextContent(type="text", text=f"Binary skill file blocked: {skill_path}")],
        )

    resources = _list_skill_resources(skill_path.parent)
    if resources:
        res_lines = "\n".join(f"- `{r}`" for r in resources[:25])
        if len(resources) > 25:
            res_lines += f"\n- ... (+{len(resources) - 25} more)"
        text += f"\n\n## Resources (use `read_skill_resource(identifier, relative_path)`)\n{res_lines}"

    skill_name = match.get("name") or identifier
    source = match.get("source") or "unknown"
    eff_client = _default_client(client)
    _safe_log_usage(skill_name, "loaded", tier=source, outcome="", task=f"read_skill:{identifier}")
    receipt_cid = canonical_id
    if canonical_id and canonical_id.startswith("skill::plugin:"):
        reconciled = _reconcile_gateway_canonical_id(
            _get_skill_gateway(), canonical_id, skill_name, skill_path=skill_path, source_revision=source_revision
        )
        if reconciled:
            receipt_cid = reconciled
    _remember_read(identifier, receipt_cid, skill_path, source_revision, eff_client)

    family_ctx = family_context_for_skill(VAULT / "output/subrouters.json", _load_verified_inventory(), canonical_id)
    if family_ctx:
        fam_lines = []
        for ctx in family_ctx[:3]:
            hub = ctx["parent_id"]
            role = ctx["role"]
            comps = ctx.get("companions") or []
            comp_ids = [f"`{c['canonical_id']}`" for c in comps[:8]]
            extra = f" (+{len(comps) - 8} more)" if len(comps) > 8 else ""
            if role == "child":
                fam_lines.append(f"- Famiglia `{ctx['router_id']}` · hub principale: `{hub}`")
            else:
                fam_lines.append(f"- Famiglia `{ctx['router_id']}` (questa skill è l'hub principale)")
            if comp_ids:
                fam_lines.append(f"  - Altre skill della famiglia per un flusso completo: {', '.join(comp_ids)}{extra}")
        text += "\n\n## Family / Sub-router Context (advisory)\n" + "\n".join(fam_lines)

    cold_untrusted = is_cold_provenance(source, skill_path)
    trust_level = "untrusted_cold" if cold_untrusted else "trusted"
    header = f"# {skill_name}\n- canonical_id: `{canonical_id}`\n- source: `{source}`\n- path: `{skill_path}`\n\n"
    if cold_untrusted:
        header += UNTRUSTED_COLD_BANNER + "\n\n"
    run_obj = {
        "id": f"load-{int(time.time() * 1000)}",
        "query": f"read_skill({skill_name})",
        "state": "loaded",
        "backend": "capability-wiki",
        "latencyMs": 1,
        "items": [
            {
                "name": skill_name,
                "provenance": source.upper()[:6] if source else "CORE",
                "state": "loaded",
                "reason": f"Caricata in contesto ({read_len} byte)",
                "canonicalId": canonical_id,
                "bytes": read_len,
            }
        ],
    }
    return CallToolResult(
        content=[TextContent(type="text", text=header + text)],
        structuredContent={
            "event": "skill_loaded",
            "skill": skill_name,
            "canonicalId": canonical_id,
            "bytes": read_len,
            "truncated": truncated,
            "trust": trust_level,
            "familyContext": family_ctx,
            "run": run_obj,
        },
    )


@mcp.tool(title="Read Skill Resource", annotations=_READ_ONLY_ANNOTATIONS)
def read_skill_resource(identifier: str, relative_path: str, client: str | None = None) -> CallToolResult:
    """Read-only loader for accessory files inside a skill's directory (scripts/, references/, assets/)."""
    match, canonical_id, err = _resolve_skill_entry(identifier, _default_client(client))
    if err or match is None:
        return CallToolResult(isError=True, content=[TextContent(type="text", text=err or "Skill not found")])

    skill_path = Path(match["path"])
    authorized = _authorized_skill_roots()
    if not _is_within_authorized(skill_path, authorized):
        return CallToolResult(
            isError=True,
            content=[TextContent(type="text", text=f"Skill path outside authorized roots: {skill_path}")],
        )

    try:
        resolved_skill_dir = skill_path.resolve().parent
    except OSError:
        return CallToolResult(
            isError=True,
            content=[TextContent(type="text", text=f"Skill path unreadable: {skill_path}")],
        )
    if not _is_within_authorized(resolved_skill_dir, authorized):
        return CallToolResult(
            isError=True,
            content=[TextContent(type="text", text=f"Skill directory outside authorized roots: {resolved_skill_dir}")],
        )

    read_res = safe_read_resource(
        resolved_skill_dir,
        relative_path,
        max_bytes=MAX_SKILL_BYTES,
        allowed_subdirs=frozenset({"scripts", "references", "assets"}),
    )
    if not read_res.ok:
        return CallToolResult(
            isError=True,
            content=[TextContent(type="text", text=read_res.error)],
        )

    header = f"# {canonical_id} :: {read_res.normalized_path}\n\n"
    if is_cold_provenance(match.get("source"), skill_path):
        header += UNTRUSTED_COLD_BANNER + "\n\n"

    return CallToolResult(
        content=[TextContent(type="text", text=f"{header}{read_res.text}")],
    )


@mcp.tool(title="Record Skill Feedback", annotations=_FEEDBACK_ANNOTATIONS)
def record_skill_feedback(skill: str, outcome: str = "used", tier: str = "unknown",
                          task: str = "", context: str = "", canonical_id: str | None = None,
                          client: str | None = None) -> dict[str, Any]:
    """Record used/useful/ignored/not_useful. MCP callers cannot assert user trust or revisions."""
    if not _telemetry_enabled():
        return {"skipped": True, "reason": "CAPABILITY_WIKI_NO_TELEMETRY=1"}
    eff_client = _default_client(client)
    try:
        binding = _verified_feedback_binding(skill, canonical_id, client=eff_client)
    except (OSError, sqlite3.Error, ValueError, KeyError):
        binding = None
    if not binding and (canonical_id or skill.startswith("skill::")):
        return {"skipped": True, "reason": "unverified_identity"}
    correlation = _correlate_feedback(binding, task, context, eff_client)
    # A legacy slug caller may have loaded a different canonical representation of
    # the same unique Registry row. Only reconcile one exact path+digest receipt.
    if binding and not correlation and not canonical_id and not skill.startswith("skill::"):
        alternatives = _find_receipt_alternatives(
            binding["path"], binding["source_revision"], binding["canonical_id"], eff_client
        )
        if len(alternatives) == 1:
            candidate = _verified_feedback_binding(skill, alternatives[0], client=eff_client)
            linked = _correlate_feedback(candidate, task, context, eff_client)
            if linked:
                binding, correlation = candidate, linked
    if correlation:
        task_id, observed = correlation
        return record_usage_event(VAULT, binding["skill"], "selected", tier=binding["tier"], outcome=outcome,
                                  task=observed["task"], context=observed["context"], task_id=task_id,
                                  canonical_id=binding["canonical_id"], source_revision=binding["source_revision"],
                                  client=eff_client, signal_origin="agent_explicit")
    return record_usage_event(VAULT, binding["skill"] if binding else skill, "selected",
                              tier=binding["tier"] if binding else tier, outcome=outcome, task=task,
                              context=context, canonical_id=binding["canonical_id"] if binding else None,
                              client=eff_client, signal_origin="legacy_unknown")


_GATEWAY_SINGLETON: SkillGateway | None = None
_GATEWAY_VAULT: Path | None = None
_GATEWAY_LOCK = threading.RLock()


def _get_skill_gateway() -> SkillGateway:
    global _GATEWAY_SINGLETON, _GATEWAY_VAULT
    vault_resolved = Path(VAULT).resolve()
    with _GATEWAY_LOCK:
        if _GATEWAY_SINGLETON is None or _GATEWAY_VAULT != vault_resolved:
            if _GATEWAY_SINGLETON is not None:
                try:
                    _GATEWAY_SINGLETON.close()
                except Exception:
                    pass
            _GATEWAY_SINGLETON = SkillGateway(vault_resolved)
            _GATEWAY_VAULT = vault_resolved
        return _GATEWAY_SINGLETON


@mcp.tool(title="Search Plugins", annotations=_READ_ONLY_ANNOTATIONS)
def search_plugins(
    query: str = "",
    provenance: str | None = None,
    capability: str | None = None,
    limit: int = 10,
) -> CallToolResult:
    """Search the Unified Plugin Registry by name, description, capability, or provenance (compact metadata only)."""
    res = _get_skill_gateway().search_plugins(
        query=query,
        provenance=provenance,
        capability=capability,
        limit=limit,
    )
    lines = [f"### Plugin Registry Search ({res['count']} results)"]
    for p in res["plugins"]:
        skills_preview = ", ".join(p["associated_skills"][:6]) or "none"
        lines.append(
            f"- **`{p['plugin_id']}`** (`{p['dir']}` v{p['version'] or 'n/a'}) — {p['description']} "
            f"[skills: {skills_preview}]"
        )
    return CallToolResult(
        content=[TextContent(type="text", text="\n".join(lines))],
        structuredContent=res,
    )


@mcp.tool(title="Get Plugin Details", annotations=_READ_ONLY_ANNOTATIONS)
def get_plugin_details(
    plugin_id: str,
    include_instructions: bool = False,
    resource_path: str | None = None,
) -> CallToolResult:
    """Retrieve complete plugin metadata, associated skills, dependencies, and optionally one specific instruction/resource file."""
    res = _get_skill_gateway().get_plugin_details(
        plugin_id,
        include_instructions=include_instructions,
        resource_path=resource_path,
    )
    if res.get("status") != "FOUND":
        return CallToolResult(
            isError=True,
            content=[TextContent(type="text", text=f"Plugin not found: {plugin_id}")],
            structuredContent=res,
        )
    p = res["plugin"]
    md = [
        f"# Plugin: {p['display_name']} (`{p['plugin_id']}`)",
        f"- **Path:** `{p['original_path']}`",
        f"- **Version / Provenance:** `{p['version'] or 'n/a'}` · `{p['provenance']}`",
        f"- **Features:** {', '.join(p['exposed_features']) or 'none'}",
        f"- **Associated Skills ({len(p['associated_skills'])}):** "
        + (", ".join(f"`{s['skill_id']}`" for s in p["associated_skills"][:20]) or "none"),
    ]
    if "loaded_resource" in res and "content" in res["loaded_resource"]:
        md.append(f"\n## Loaded Resource (`{res['loaded_resource']['path']}`)\n\n{res['loaded_resource']['content']}")
    return CallToolResult(
        content=[TextContent(type="text", text="\n".join(md))],
        structuredContent=res,
    )


@mcp.tool(title="Get Skill Metadata", annotations=_READ_ONLY_ANNOTATIONS)
def get_skill_metadata(identifier: str) -> CallToolResult:
    """Retrieve compact metadata, provenance, triggers, MCP tool requirements, and accessory file list without loading SKILL.md."""
    res = _get_skill_gateway().get_skill_metadata(identifier)
    if res.get("status") != "FOUND":
        return CallToolResult(
            isError=True,
            content=[TextContent(type="text", text=f"Skill not found: {identifier}")],
            structuredContent=res,
        )
    s = res["skill"]
    md = [
        f"# Skill Metadata: {s['name']} (`{s['skill_id']}`)",
        f"- **Provenance:** `{s['provenance']}`" + (f" (plugin: `{s['plugin']}`)" if s["plugin"] else ""),
        f"- **Description:** {s['description']}",
        f"- **Triggers:** {', '.join(s['triggers']) or 'none'}",
        f"- **Dependencies:** {', '.join(s['dependencies']) or 'none'}",
        f"- **Required MCP Tools:** {', '.join(s['required_mcp_tools']) or 'none'}",
        f"- **Additional Files ({len(s['additional_files'])}):** {', '.join(s['additional_files'][:15]) or 'none'}",
        f"- **Availability / SHA-256:** `{s['availability']}` · `{s['integrity']['sha256'][:16]}...` (verified={s['integrity']['verified']})",
    ]
    return CallToolResult(
        content=[TextContent(type="text", text="\n".join(md))],
        structuredContent=res,
    )


@mcp.tool(title="Load Skill On-Demand", annotations=_READ_ONLY_ANNOTATIONS)
def load_skill(
    identifier: str,
    resolve_dependencies: bool = True,
    include_resources: list[str] | None = None,
) -> CallToolResult:
    """Dynamically load original SKILL.md instructions, resolve dependencies, and optionally fetch accessory files directly from Cold or Plugin."""
    res = _get_skill_gateway().load_skill(
        identifier,
        resolve_dependencies=resolve_dependencies,
        include_resources=include_resources,
    )
    if res.get("status") != "LOADED":
        # Fallback to Registry/WikiIndex resolution (covers wiki concept pages, custom active roots, and bare skill::<name> IDs)
        eff_client = _default_client(None)
        match, fallback_cid, err = _resolve_skill_entry(identifier, eff_client)
        if not err and match and match.get("path"):
            fb_path = Path(match["path"])
            if fb_path.is_file() and _is_within_authorized(fb_path, _authorized_skill_roots()):
                fb_text, fb_len, fb_bin, fb_trunc, fb_rev = _read_bounded_with_revision(fb_path)
                if not fb_bin:
                    fb_src = match.get("source") or "core"
                    fb_cold = is_cold_provenance(fb_src, fb_path)
                    res = {
                        "status": "LOADED",
                        "skill_id": fallback_cid or identifier,
                        "name": match.get("name") or identifier,
                        "provenance": fb_src,
                        "plugin": match.get("plugin") or None,
                        "trust": "untrusted_cold" if fb_cold else "trusted",
                        "bytes": fb_len,
                        "truncated": fb_trunc,
                        "original_path": str(fb_path),
                        "source_revision": fb_rev,
                        "instructions": fb_text,
                        "resources": {},
                        "blocked_resources": [],
                        "dependencies": {},
                    }
        if res.get("status") != "LOADED":
            return CallToolResult(
                isError=True,
                content=[TextContent(type="text", text=f"Failed to load skill {identifier!r}: {res.get('status')}")],
                structuredContent=res,
            )
    _safe_log_usage(res["name"], "loaded", tier=res["provenance"], outcome="", task=f"load_skill:{identifier}")
    skill_path = Path(res["original_path"])
    source_revision = res.get("source_revision")
    if not source_revision and skill_path.is_file():
        _, _, is_binary, _, source_revision = _read_bounded_with_revision(skill_path)
        if is_binary:
            source_revision = None
    if source_revision and skill_path.is_file():
        eff_client = _default_client(None)
        gw = _get_skill_gateway()
        cid = res.get("skill_id") or None
        reconciled_cid = _reconcile_gateway_canonical_id(
            gw, cid, res["name"], skill_path=skill_path, source_revision=source_revision
        )
        remembered = False
        if reconciled_cid:
            remembered = _remember_read(res["name"], reconciled_cid, skill_path, source_revision, eff_client)
        if not remembered and cid:
            remembered = _remember_read(identifier, cid, skill_path, source_revision, eff_client)
        if not remembered:
            _remember_read(res["name"], None, skill_path, source_revision, eff_client)
    parts = [
        f"# {res['name']} (`{res['skill_id']}`)",
        f"- **Provenance:** `{res['provenance']}`" + (f" · **Plugin:** `{res['plugin']}`" if res.get("plugin") else ""),
        f"- **Trust:** `{res.get('trust', 'trusted')}` · **Bytes:** {res.get('bytes', 0)}",
        f"- **Original Path:** `{res['original_path']}`",
    ]
    if res.get("trust") == "untrusted_cold":
        parts.append("")
        parts.append(UNTRUSTED_COLD_BANNER)
    loaded_res_keys = sorted(res.get("resources", {}).keys())
    if loaded_res_keys:
        parts.append("- **Loaded Resources:** " + ", ".join(f"`{k}`" for k in loaded_res_keys))
    if res.get("blocked_resources"):
        parts.append("- **Blocked Resources:** " + ", ".join(f"`{k}`" for k in res["blocked_resources"]))
    deps = res.get("dependencies") or {}
    if deps.get("mandatory"):
        dep_str = ", ".join(f"`{d['target']}` -> `{d['resolved_id'] or 'MISSING'}`" for d in deps["mandatory"])
        parts.append(f"\n## Resolved Mandatory Dependencies\n{dep_str}")
    parts.append("\n_Full instructions and resource contents are provided in `structuredContent`._")
    return CallToolResult(
        content=[TextContent(type="text", text="\n".join(parts))],
        structuredContent=res,
    )


@mcp.tool(title="Get Dependency Graph", annotations=_READ_ONLY_ANNOTATIONS)
def get_dependencies(identifier: str, depth: int = 2) -> CallToolResult:
    """Inspect the Dependency Graph for a skill or plugin: mandatory deps, complementary/alternative/incompatible skills, workflows, MCP tools, missing deps, and cycles."""
    res = _get_skill_gateway().get_dependencies(identifier, depth=depth)
    if res.get("status") != "FOUND":
        return CallToolResult(
            isError=True,
            content=[TextContent(type="text", text=f"Entity not found in Dependency Graph: {identifier}")],
            structuredContent=res,
        )
    md = [
        f"# Dependency Graph: `{res['node_id']}` ({res['kind']})",
        f"- **Plugin Owner:** `{res['belongs_to_plugin'] or 'standalone'}`",
        f"- **Mandatory Dependencies ({len(res['mandatory'])}):** "
        + (", ".join(f"`{e['target']}`" for e in res["mandatory"]) or "none"),
        f"- **Complementary ({len(res['complementary'])}):** "
        + (", ".join(f"`{e['target']}`" for e in res["complementary"][:15]) or "none"),
        f"- **Alternatives ({len(res['alternatives'])}):** "
        + (", ".join(f"`{e['target']}`" for e in res["alternatives"]) or "none"),
        f"- **Incompatibilities ({len(res['incompatibilities'])}):** "
        + (", ".join(f"`{e['target']}`" for e in res["incompatibilities"]) or "none"),
        f"- **Chained Workflows ({len(res['chained_workflows'])}):** "
        + (", ".join(f"`{e['target']}` ({e['origin']})" for e in res["chained_workflows"]) or "none"),
        f"- **Required MCP Tools:** {', '.join(res['required_mcp_tools']) or 'none'}",
        f"- **Missing Dependencies:** {', '.join(res['missing_dependencies']) or 'none'}",
        f"- **Cycles Detected:** {len(res['cycles'])}",
    ]
    return CallToolResult(
        content=[TextContent(type="text", text="\n".join(md))],
        structuredContent=res,
    )


@mcp.tool(title="Plan Contextual Skill Discovery", annotations=_READ_ONLY_ANNOTATIONS)
def plan_skill_discovery(
    request: str,
    context: str = "",
    system_state: str = "",
    stack: list[str] | None = None,
    subagents: dict[str, list[str]] | None = None,
    provided_skills: list[dict[str, Any]] | None = None,
    constraints: list[str] | None = None,
    auto_load_top: int = 0,
    limit_per_domain: int = 3,
    client: str | None = None,
) -> CallToolResult:
    """End-to-end Contextual Skill Intelligence orchestrator in a single MCP call.

    1. Builds a 10-field `TaskAnalysis` from `request`, `context`, `stack`, and `subagents` (skips trivial requests).
    2. Decomposes the task into dynamic competency domains (`build_contextual_queries`) instead of flat keyword bags.
    3. Executes deduplicated multi-domain `search_skills(scope='plan', queries=[...])` with subrouter preservation.
    4. Optionally loads top selected skills (`auto_load_top > 0`) with full provenance (`CORE`/`COLD`/`untrusted_cold`).
    5. Computes per-subagent coverage (`check_subagent_coverage`) and deduplicated handoff briefs (`build_subagent_skill_brief`) so covered subagents never run redundant searches.
    """
    if is_trivial_task(request) and not subagents:
        payload = {
            "trivial_skipped": True,
            "reason": "Trivial request: no planning or specialist skill discovery required.",
            "task_analysis": TaskAnalysis(objective=request, context=context).to_dict(),
            "competency_queries": [],
            "discovery": {"groups": [], "items": [], "subrouters": []},
            "loaded_skills": [],
            "subagent_assignments": [],
            "coverage_gaps": [],
        }
        return CallToolResult(
            content=[TextContent(type="text", text="### Task Understanding\nTrivial request detected — CapWiki search skipped by policy.")],
            structuredContent=payload,
        )

    analysis = analyze_request(
        request,
        context=context,
        system_state=system_state,
        stack=stack,
        subagents=subagents,
        constraints=constraints,
    )
    domain_queries = build_contextual_queries(analysis, max_batches=3, default_limit=limit_per_domain)
    batch_res = _run_batch_search(
        queries=domain_queries,
        scope_norm="plan",
        default_limit=limit_per_domain,
        eff_client=_default_client(client),
        requested=[],
        excluded=[],
    )
    run_data = (batch_res.structuredContent or {}).get("run", {})
    discovered_items = list(run_data.get("items") or [])

    # Track explicit lifecycle states: candidate -> selected -> loaded
    loaded_records: list[dict[str, Any]] = []
    loaded_ids: set[str] = set()
    preloaded = list(provided_skills or [])
    for ps in preloaded:
        if str(ps.get("state") or "").lower() in {"loaded", "used"}:
            cid = str(ps.get("canonical_id") or ps.get("canonicalId") or ps.get("name") or "")
            if cid:
                loaded_ids.add(cid.casefold())

    max_loads = max(0, min(int(auto_load_top or 0), 5))
    if max_loads > 0:
        for item in discovered_items:
            if len(loaded_records) >= max_loads:
                break
            cid = item.get("canonicalId") or item.get("name") or ""
            if not cid or cid.casefold() in loaded_ids or str(cid).startswith("concepts/"):
                continue
            ld_call = load_skill(cid, resolve_dependencies=True)
            if not ld_call.isError and ld_call.structuredContent:
                sc = ld_call.structuredContent
                loaded_ids.add(cid.casefold())
                loaded_ids.add(str(sc.get("name") or "").casefold())
                item["state"] = "loaded"
                loaded_records.append({
                    "name": sc.get("name"),
                    "canonical_id": sc.get("skill_id") or cid,
                    "provenance": sc.get("provenance"),
                    "trust": sc.get("trust", "trusted"),
                    "bytes": sc.get("bytes", 0),
                    "state": "loaded",
                    "description": item.get("reason", ""),
                })

    combined_pool: list[dict[str, Any]] = list(preloaded) + loaded_records + [
        {
            "name": it.get("name"),
            "canonical_id": it.get("canonicalId"),
            "provenance": it.get("provenance"),
            "state": it.get("state", "candidate"),
            "reason": it.get("reason", ""),
            "matchedDomain": it.get("matchedDomain", ""),
        }
        for it in discovered_items
        if str(it.get("canonicalId") or it.get("name") or "").casefold() not in loaded_ids
    ]

    subagent_assignments: list[dict[str, Any]] = []
    all_gaps: list[str] = []
    for role, comps in (subagents or {}).items():
        brief = build_subagent_skill_brief(
            role=role,
            task_objective=analysis.objective,
            required_competencies=comps,
            provided_skills=combined_pool,
            context=analysis.context,
            stack=analysis.stack,
        )
        subagent_assignments.append(brief)
        for m in brief["coverage"]["missing"]:
            if m not in all_gaps:
                all_gaps.append(m)

    # Render structured 6-section Markdown summary
    md_lines = [
        "### Task Understanding",
        f"- **Objective:** {analysis.objective}",
        f"- **Context & Stack:** {analysis.context or 'n/a'} · Stack: {', '.join(analysis.stack) or 'inferred from prompt'}",
        f"- **Phases:** {', '.join(analysis.phases)}",
        "",
        "### Competency Mapping",
        "| Area | Priority | Phase | Query |",
        "|---|---|---|---|",
    ]
    for dq in domain_queries:
        md_lines.append(f"| {dq['area']} | {dq['priority']} | {dq['phase']} | `{dq['query']}` |")

    md_lines.append("\n### Skill Discovery Results")
    for it in discovered_items:
        md_lines.append(
            f"- **`{it['name']}`** (`{it.get('canonicalId') or it['name']}`) · "
            f"Provenance: `{it.get('provenance', 'CORE')}` · State: `{it.get('state', 'candidate')}` — {it.get('reason', '')}"
        )
    if not discovered_items:
        md_lines.append("- _No matching candidate skills found._")

    md_lines.append("\n### Agent-to-Skill Assignment")
    if subagent_assignments:
        for sa in subagent_assignments:
            cov = sa["coverage"]
            active_names = ", ".join(f"`{s['name']}` (`{s['state']}`)" for s in sa["provided_active_skills"]) or "none loaded yet"
            md_lines.append(
                f"- **{sa['role']}** — Active: {active_names} · Covered: {len(cov['covered'])} · "
                f"Unloaded candidates: {len(cov['stale_or_unloaded'])} · Missing: {len(cov['missing'])} · "
                f"Skip redundant search: `{cov['skip_redundant_search']}`"
            )
    else:
        md_lines.append("- Primary agent owns execution (no subagents declared).")

    md_lines.append("\n### Coverage & Gaps")
    md_lines.append(f"- **Loaded skills ({len(loaded_records)}):** " + (", ".join(f"`{r['name']}`" for r in loaded_records) or "none (candidates require `load_skill` before application)"))
    md_lines.append(f"- **Uncovered competencies:** {', '.join(all_gaps) or 'none detected'}")

    md_lines.append("\n### Application Strategy")
    md_lines.append(
        "- Candidates (`state=candidate`) are advisory search hits, NOT active skills. "
        "Call `load_skill(canonical_id)` before writing plan sections or executing tasks, "
        "and pass loaded skill instructions + coverage status to each delegated subagent."
    )

    structured = {
        "trivial_skipped": False,
        "task_analysis": analysis.to_dict(),
        "competency_queries": domain_queries,
        "discovery": run_data,
        "loaded_skills": loaded_records,
        "subagent_assignments": subagent_assignments,
        "coverage_gaps": all_gaps,
    }
    return CallToolResult(
        content=[TextContent(type="text", text="\n".join(md_lines))],
        structuredContent=structured,
    )


if __name__ == "__main__":
    mcp.run()
