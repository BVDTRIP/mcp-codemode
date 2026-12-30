"""Advisory dispatch from verified parent skills to verified sub-router skills."""
from __future__ import annotations

import json
import re
import threading
from pathlib import Path

_TOKEN = re.compile(r"[^\W_]+", re.UNICODE)
_SUBROUTER_CACHE_LOCK = threading.RLock()
_SUBROUTER_CACHE: dict[str, tuple[tuple[str, int, int], dict]] = {}

def _words(value: str) -> set[str]:
    return {word.casefold() for word in _TOKEN.findall(value or "") if len(word) > 1}

def _read(path: Path) -> dict:
    p = Path(path)
    try:
        st = p.stat()
    except OSError:
        return {}
    path_str = str(p.resolve())
    cache_key = (path_str, st.st_mtime_ns, st.st_size)
    with _SUBROUTER_CACHE_LOCK:
        cached = _SUBROUTER_CACHE.get(path_str)
        if cached is not None and cached[0] == cache_key:
            return cached[1]
    try:
        value = json.loads(p.read_text(encoding="utf-8"))
    except (OSError, ValueError, TypeError):
        return {}
    parsed = value if isinstance(value, dict) and value.get("version") == 1 else {}
    if parsed:
        subrouters = parsed.get("subrouters")
        if isinstance(subrouters, list):
            for row in subrouters:
                if not isinstance(row, dict):
                    continue
                children = row.get("children")
                if not isinstance(children, list):
                    continue
                for child in children:
                    if isinstance(child, dict):
                        purpose = child.get("purpose") if isinstance(child.get("purpose"), str) else ""
                        triggers = child.get("triggers") if isinstance(child.get("triggers"), list) else []
                        trig_txt = " ".join(t for t in triggers if isinstance(t, str))
                        child["_scope_words"] = frozenset(_words(f"{purpose} {trig_txt}"))
    with _SUBROUTER_CACHE_LOCK:
        _SUBROUTER_CACHE[path_str] = (cache_key, parsed)
    return parsed

def load_subrouters(path: Path, verified: dict[str, dict]) -> list[dict]:
    """Load only declared links whose parent and children exist in current inventory."""
    raw = _read(path)
    rows = raw.get("subrouters", [])
    if not isinstance(rows, list):
        return []
    output = []
    for row in rows:
        if not isinstance(row, dict):
            continue
        parent = row.get("parent_id")
        if not isinstance(parent, str) or parent not in verified:
            continue
        parent_item = verified.get(parent) or {}
        parent_revision = row.get("parent_revision")
        actual_parent_revision = parent_item.get("source_revision") or parent_item.get("digest")
        if not isinstance(parent_revision, str) or parent_revision != actual_parent_revision:
            continue
        children = []
        for child in row.get("children", []):
            if not isinstance(child, dict):
                continue
            cid = child.get("canonical_id")
            triggers = child.get("triggers")
            purpose = child.get("purpose")
            child_item = verified.get(cid) or {}
            revision = child.get("source_revision")
            actual_revision = child_item.get("source_revision") or child_item.get("digest")
            if (cid not in verified or not isinstance(revision, str) or revision != actual_revision
                    or not isinstance(triggers, list) or not triggers or not all(isinstance(t, str) and t.strip() for t in triggers)):
                continue
            if not isinstance(purpose, str) or not purpose.strip():
                continue
            children.append({
                "canonical_id": cid,
                "triggers": triggers,
                "purpose": purpose,
                "_scope_words": child.get("_scope_words") or frozenset(_words(purpose + " " + " ".join(triggers))),
            })
        if children:
            output.append({"id": str(row.get("id") or parent), "parent_id": parent, "children": children})
    return output

def suggest_subrouters(path: Path, verified: dict[str, dict], query: str, *, min_overlap: int = 2) -> list[dict]:
    """Return unique high-overlap candidates as advice; never change retrieval ranking."""
    query_words = _words(query)
    if len(query_words) < min_overlap:
        return []
    suggestions = []
    for router in load_subrouters(path, verified):
        ranked = []
        for child in router["children"]:
            scope = child.get("_scope_words")
            if scope is None:
                scope = _words(child["purpose"] + " " + " ".join(child["triggers"]))
            overlap = len(query_words & scope)
            if overlap >= min_overlap:
                ranked.append((overlap, {k: v for k, v in child.items() if k != "_scope_words"}))
        if not ranked:
            continue
        best = max(score for score, _ in ranked)
        matches = [child for score, child in ranked if score == best]
        suggestions.append({"router_id": router["id"], "parent_id": router["parent_id"],
                            "child": matches[0] if len(matches) == 1 else None,
                            "candidates": matches, "advisory_only": True})
    return suggestions


def _slug(cid: str) -> str:
    return (cid or "").rsplit("/", 1)[-1].rsplit("::", 1)[-1].casefold()


def _kind(cid: str) -> str:
    return cid.split("::", 1)[0].casefold() if "::" in (cid or "") else ""


def _same_kind_slug(a: str, b: str) -> bool:
    slug_a = _slug(a)
    if not slug_a or slug_a != _slug(b):
        return False
    ka, kb = _kind(a), _kind(b)
    return (not ka or not kb) or ka == kb


def _strip_internal_children(children: list[dict]) -> list[dict]:
    return [{k: v for k, v in c.items() if k != "_scope_words"} for c in children]


def family_context_for_skill(path: Path, verified: dict[str, dict], canonical_id: str) -> list[dict]:
    """Return verified family/sub-router context (hub + companion skills) for a loaded skill."""
    if not canonical_id:
        return []
    routers = load_subrouters(path, verified)
    exact_contexts: list[dict] = []
    fallback_contexts: list[dict] = []
    for router in routers:
        parent_id = router["parent_id"]
        if canonical_id == parent_id:
            exact_contexts.append({
                "router_id": router["id"],
                "role": "parent",
                "parent_id": parent_id,
                "companions": _strip_internal_children(router["children"]),
                "advisory_only": True,
            })
        elif any(c["canonical_id"] == canonical_id for c in router["children"]):
            exact_contexts.append({
                "router_id": router["id"],
                "role": "child",
                "parent_id": parent_id,
                "companions": _strip_internal_children([c for c in router["children"] if c["canonical_id"] != canonical_id]),
                "advisory_only": True,
            })
        elif _same_kind_slug(canonical_id, parent_id):
            fallback_contexts.append({
                "router_id": router["id"],
                "role": "parent",
                "parent_id": parent_id,
                "companions": _strip_internal_children(router["children"]),
                "advisory_only": True,
            })
        elif any(_same_kind_slug(canonical_id, c["canonical_id"]) for c in router["children"]):
            fallback_contexts.append({
                "router_id": router["id"],
                "role": "child",
                "parent_id": parent_id,
                "companions": _strip_internal_children([c for c in router["children"] if not _same_kind_slug(canonical_id, c["canonical_id"])]),
                "advisory_only": True,
            })
    return exact_contexts if exact_contexts else fallback_contexts
