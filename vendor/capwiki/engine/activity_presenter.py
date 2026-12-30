"""Unified Agent Activity Interface presenter for Graphify Router & Skill Memory.

Renders both Graphify Router results and Skill Memory recalls using a shared,
high-precision visual language with strict state separation:
  searching | memory_recall | found | empty | candidate | selected | loaded | used | error_fallback

Produces:
  - Antigravity inline HTML widget (semantic theme tokens, zero external deps beyond allowlisted Tailwind)
  - Compact Markdown fallback for plain-text surfaces
"""
from __future__ import annotations

import html
import json
from pathlib import Path
from typing import Any

# Strict state taxonomy (never conflates found vs selected vs loaded vs used)
STATES: dict[str, dict[str, str]] = {
    "searching": {"label": "Ricerca", "dot": "var(--primary)", "tone": "var(--primary)"},
    "memory_recall": {"label": "Memoria", "dot": "var(--accent)", "tone": "var(--accent)"},
    "found": {"label": "Trovata", "dot": "var(--muted-foreground)", "tone": "var(--muted-foreground)"},
    "empty": {"label": "Nessun risultato", "dot": "var(--muted-foreground)", "tone": "var(--muted-foreground)"},
    "candidate": {"label": "Candidata", "dot": "var(--muted-foreground)", "tone": "var(--muted-foreground)"},
    "selected": {"label": "Selezionata", "dot": "var(--primary)", "tone": "var(--primary)"},
    "loaded": {"label": "Caricata", "dot": "var(--warning)", "tone": "var(--warning)"},
    "used": {"label": "Utilizzata", "dot": "var(--success)", "tone": "var(--success)"},
    "error_fallback": {"label": "Fallback", "dot": "var(--error)", "tone": "var(--error)"},
}

SYSTEM_META: dict[str, dict[str, str]] = {
    "router": {"name": "Skill Discovery", "badge": "CAPABILITY WIKI", "accent": "var(--primary)"},
    "memory": {"name": "Skill Discovery", "badge": "MEMORY", "accent": "var(--accent)"},
    "combined": {"name": "Skill Discovery", "badge": "CAPABILITY WIKI", "accent": "var(--primary)"},
}


def _truncate(text: str, max_len: int = 120) -> str:
    clean = " ".join((text or "").split())
    if len(clean) <= max_len:
        return clean
    return clean[: max_len - 1].rstrip() + "…"


def _fallback_wiki_summary(wiki_page: str) -> str:
    if not wiki_page:
        return ""
    p = Path(wiki_page)
    if not p.is_file():
        return ""
    try:
        for line in p.read_text(encoding="utf-8-sig", errors="ignore").splitlines():
            if line.lower().startswith("summary:"):
                return _truncate(line.split(":", 1)[1].strip().strip("\"'"))
    except OSError:
        return ""
    return ""


def _honest_match_reason(rec: dict[str, Any], query: str, backend: str) -> str:
    if rec.get("reason"):
        return str(rec["reason"])
    name = (rec.get("name") or "").casefold()
    q_tokens = [t for t in (query or "").casefold().replace("-", " ").split() if len(t) >= 3]
    matched_in_name = [t for t in q_tokens if t in name]
    engine_label = "FTS5/BM25" if backend == "capability-wiki" else backend
    if matched_in_name:
        return f"{engine_label} su nome ({', '.join(matched_in_name[:3])})"
    return f"{engine_label} su alias/descrizione"
def _infer_tier(canonical_id: str) -> str:
    cid = (canonical_id or "").casefold()
    if "antigravity_active" in cid or "::hot" in cid:
        return "HOT"
    if "plugin_cache" in cid or "plugin" in cid:
        return "PLUGIN"
    if "warm" in cid or "builtin" in cid:
        return "WARM"
    if "cold" in cid or "awesome" in cid:
        return "COLD"
    return "CORE"


def protected_memory_merge(router_groups, memory_groups, memory_limits):
    """Add dedicated MEM slots after ALL router groups are selected.

    The router projection is unchanged, including explicit statuses and homonyms.
    An adaptive memory item requires a canonical ID and cannot claim a router name.
    """
    result = [list(group) for group in router_groups]
    ids = {it.get("canonical_id") for group in router_groups for it in group
           if it.get("canonical_id")}
    names = {(it.get("name") or "").strip().casefold()
             for group in router_groups for it in group}
    for selected, memory, limit in zip(result, memory_groups, memory_limits, strict=True):
        count = 0
        for row in memory:
            if count >= limit:
                break
            cid = (row.get("canonical_id") or "").strip()
            name = (row.get("name") or "").strip().casefold()
            if not cid or not name or cid in ids or name in names:
                continue
            normalized = normalize_router_payload({}, memory_items=[{**row, "canonical_id": cid}])["items"]
            if not normalized:
                continue
            selected.append(normalized[0])
            ids.add(cid)
            names.add(name)
            count += 1
    return result


def normalize_router_payload(
    payload: dict[str, Any],
    *,
    query: str = "",
    loaded_skills: set[str] | None = None,
    used_skills: set[str] | None = None,
    memory_items: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """Normalize raw agent_skill_router.py JSON (+ optional Skill Memory items) into a unified activity model."""
    loaded = {s.casefold() for s in (loaded_skills or set())}
    used = {s.casefold() for s in (used_skills or set())}
    selected_names = {
        (s.get("name") or "").casefold()
        for s in payload.get("selected_skills", [])
        if isinstance(s, dict)
    }

    items: list[dict[str, Any]] = []
    seen: set[str] = set()

    # 1. Explicit requested skills
    for req in payload.get("requested", []):
        name = req.get("requested") or ""
        key = name.casefold()
        if not key or key in seen:
            continue
        seen.add(key)
        status = req.get("status", "")
        if key in used:
            state = "used"
        elif key in loaded:
            state = "loaded"
        elif status == "FOUND":
            state = "selected"
        elif status in ("CONFLICT", "AMBIGUOUS"):
            state = "error_fallback"
        else:
            state = "empty"
        match0 = (req.get("matches") or [{}])[0]
        items.append({
            "status": status or "NOT_FOUND",
            "name": name,
            "source": "router",
            "state": state,
            "tier": _infer_tier(match0.get("source", "")),
            "description": _truncate(match0.get("description", "")),
            "reason": "Richiesta esplicita" if status == "FOUND" else f"Stato: {status or 'NOT_FOUND'}",
            "path": match0.get("path", ""),
            "canonical_id": match0.get("canonical_id", ""),
            "content_diverged": False,
            "duplicate_namespaces": [],
        })

    # 2. Memory items (if provided)
    for mem in (memory_items or []):
        name = (mem.get("name") or "").strip()
        key = name.casefold()
        identity = "id:" + mem["canonical_id"] if mem.get("canonical_id") else key
        if not key or identity in seen:
            continue
        seen.add(identity)
        state = "used" if key in used else ("loaded" if key in loaded else "memory_recall")
        items.append({
            "name": name,
            "source": "memory",
            "state": state,
            "tier": (mem.get("tier") or "MEM").upper(),
            "reason": mem.get("reason") or "Recuperata dalla memoria di sessione",
            "path": mem.get("path", ""),
            "canonical_id": mem.get("canonical_id", ""),
            **({"memory_evidence": {k: mem[k] for k in (
                "memory_score", "implicit_component", "explicit_component", "matching_tasks",
                "positive_feedback", "negative_feedback", "implicit_count", "mean_similarity",
                "source_revision", "half_life_days", "window_days",
            ) if k in mem}} if "memory_score" in mem else {}),
        })

    # 3. Router recommendations
    backend = payload.get("backend_used", "capability-wiki")
    for rec in payload.get("recommendations", []):
        name = (rec.get("name") or "").strip()
        key = name.casefold()
        identity = "id:" + rec["canonical_id"] if rec.get("canonical_id") else key
        if not key or identity in seen:
            continue
        seen.add(identity)
        if key in used:
            state = "used"
        elif key in loaded:
            state = "loaded"
        elif key in selected_names:
            state = "selected"
        else:
            state = "candidate"
        match0 = ((rec.get("resolution") or {}).get("matches") or [{}])[0]
        desc = _truncate(match0.get("description", "")) or _fallback_wiki_summary(rec.get("wiki_page", ""))
        items.append({
            "name": name,
            "source": "router",
            "state": state,
            "tier": _infer_tier(rec.get("canonical_id", "")),
            "description": desc,
            "matched_domain": rec.get("matched_domain"),
            "reason": _honest_match_reason(rec, query, backend),
            "path": match0.get("path", ""),
            "canonical_id": rec.get("canonical_id", ""),
            "content_diverged": bool(rec.get("content_diverged")),
            "duplicate_namespaces": list(rec.get("duplicate_namespaces") or []),
        })

    has_router = bool(payload.get("recommendations") or payload.get("requested"))
    has_memory = bool(memory_items)
    system = "combined" if (has_router and has_memory) else ("memory" if has_memory and not has_router else "router")

    diagnostics = payload.get("diagnostics") or []
    is_fallback = payload.get("backend_used") == "legacy-fallback" or any(
        isinstance(d, dict) and "UNAVAILABLE" in str(d.get("status", "")) for d in diagnostics
    )
    has_result = any(it.get("status", "FOUND") == "FOUND" for it in items)
    overall_state = "memory_recall" if system == "memory" else "found"
    if is_fallback:
        overall_state = "error_fallback"
    elif not has_result:
        overall_state = "empty"

    return {
        "system": system,
        "state": overall_state,
        "query": query or "",
        "backend": payload.get("backend_used", "capability-wiki"),
        "latency_ms": payload.get("router_ms"),
        "items": items,
        "workflow": payload.get("workflow"),
        "diagnostics": diagnostics,
    }


def _format_md_item(it: dict[str, Any], *, variant: str, scope: str) -> list[str]:
    ist = STATES.get(it.get("state", "candidate"), STATES["candidate"])["label"]
    src = "Memoria" if it.get("source") == "memory" else it.get("tier", "CORE")
    if variant == "minimal":
        return [f"- `{it['name']}` ({src} · {ist})"]
    cid = it.get("canonical_id") or it["name"]
    div_note = ""
    if it.get("content_diverged") and it.get("duplicate_namespaces"):
        other = it["duplicate_namespaces"][0].replace("skill::", "")
        div_note = f" [variante in `{other}`]"
    out = [
        f"- **`{it['name']}`** (`{cid}` · {src}){div_note}"
        if scope == "task"
        else f"- **`{it['name']}`** (`{cid}` · {src} · {ist}){div_note}"
    ]
    if it.get("canonical_source") == "router":
        out[0] += " [richiamo per nome, ID dal router]"
    if it.get("status"):
        out[0] += f" [{it['status']}]"
    if it.get("description"):
        out.append(f"  - {_truncate(it['description'])}")
    return out


def render_markdown(activity: dict[str, Any], *, variant: str = "unified", scope: str = "plan") -> str:
    """Compact, noise-free Markdown fallback (no ASCII art, no emoji spam, no raw filesystem paths)."""
    sys_info = SYSTEM_META.get(activity.get("system", "router"), SYSTEM_META["router"])
    st_info = STATES.get(activity.get("state", "found"), STATES["found"])
    ms = activity.get("latency_ms")
    meta = f"{sys_info['name']} · {st_info['label']}" + (f" · {ms:.0f} ms" if isinstance(ms, (int, float)) else "")
    lines = [f"**{meta}**"]
    if activity.get("query") and scope != "task":
        lines.append(f"> {activity['query']}")
    groups = activity.get("groups")
    items = activity.get("items", [])
    if isinstance(groups, list) and groups:
        has_any = False
        for grp in groups:
            ctx_label = (grp.get("context") or grp.get("query") or "contesto").strip()
            g_items = grp.get("items") or []
            lines.append(f"\n### {ctx_label}")
            if not g_items:
                lines.append("_Nessuna skill pertinente trovata._")
            else:
                has_any = True
                for it in g_items:
                    lines.extend(_format_md_item(it, variant=variant, scope=scope))
        if has_any and variant != "minimal":
            lines.append(
                "\n_Triage: seleziona tutte le skill davvero pertinenti, scarta le altre senza chiamare `read_skill`, "
                "carica le scelte con `read_skill(identifier)` e applicane realmente le istruzioni nel task._"
            )
    elif not items:
        lines.append("_Nessuna skill pertinente trovata._")
    else:
        for it in items:
            lines.extend(_format_md_item(it, variant=variant, scope=scope))
        if variant != "minimal":
            lines.append(
                "_Triage: seleziona tutte le skill davvero pertinenti, scarta le altre senza chiamare `read_skill`, "
                "carica le scelte con `read_skill(identifier)` e applicane realmente le istruzioni nel task._"
            )
    wf = activity.get("workflow") if scope != "task" else None
    if isinstance(wf, dict) and wf.get("ordered_steps"):
        chain = " → ".join(f"{s['role']}: `{s['skill_name']}`" for s in wf["ordered_steps"])
        lines.append(f"Workflow `{wf.get('pattern')}`: {chain}")
    subrouters = activity.get("subrouters")
    if isinstance(subrouters, list) and subrouters:
        lines.append("\n**Sub-router (advisory):**")
        for sub in subrouters:
            rid = sub.get("router_id") or sub.get("parent_id") or "subrouter"
            child = sub.get("child")
            if isinstance(child, dict) and child.get("canonical_id"):
                purpose = child.get("purpose", "").strip()
                suffix = f" — {purpose}" if purpose else ""
                lines.append(f"- `{rid}` → `{child['canonical_id']}`{suffix}")
            else:
                cands = [c.get("canonical_id") for c in (sub.get("candidates") or []) if isinstance(c, dict) and c.get("canonical_id")]
                if cands:
                    lines.append(f"- `{rid}` → candidati: " + ", ".join(f"`{c}`" for c in cands))
    return "\n".join(lines)
