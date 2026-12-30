"""Structured feedback ledger separating RAW observations, HYPOTHESES, and VALIDATED knowledge.

Never mutates router rules or wiki pages automatically.
"""
from datetime import datetime, timedelta, timezone
import hashlib
from contextlib import contextmanager
import os
import threading
import uuid
import warnings
import json
import math
import re
from pathlib import Path

STAGE_FILES = {
    "RAW": "output/feedback-raw.jsonl",
    "HYPOTHESIS": "output/feedback-hypotheses.jsonl",
    "VALIDATED": "output/feedback-validated.jsonl",
    "USAGE": "output/feedback-usage.jsonl",
}

VALID_EVENTS = frozenset({"recommended", "loaded", "selected"})
VALID_OUTCOMES = frozenset({"", "used", "useful", "ignored", "not_useful"})
SIGNAL_ORIGINS = frozenset({"legacy_unknown", "implicit", "agent_explicit", "user_explicit"})
ALLOWED_CLIENTS = frozenset({"unknown", "codex", "antigravity", "opencode", "claude-code", "locally-uncensored"})
_USAGE_LOCK = threading.Lock()
_STAGE_CACHE_LOCK = threading.RLock()
_STAGE_CACHE = {}


@contextmanager
def _usage_write_lock(path):
    # Serialize both threads and independent stdio server processes on Windows/POSIX.
    with _USAGE_LOCK, path.with_suffix(".lock").open("a+b") as lock:
        lock.seek(0)
        if os.name == "nt":
            import msvcrt
            msvcrt.locking(lock.fileno(), msvcrt.LK_LOCK, 1)
        else:
            import fcntl
            fcntl.flock(lock.fileno(), fcntl.LOCK_EX)
        try:
            yield
        finally:
            lock.seek(0)
            if os.name == "nt":
                msvcrt.locking(lock.fileno(), msvcrt.LK_UNLCK, 1)
            else:
                fcntl.flock(lock.fileno(), fcntl.LOCK_UN)


def _append(vault, stage, record):
    path = Path(vault) / STAGE_FILES[stage]
    path.parent.mkdir(parents=True, exist_ok=True)
    line = json.dumps(record, ensure_ascii=True) + "\n"
    if stage == "USAGE":
        with _usage_write_lock(path), path.open("a", encoding="utf-8") as fh:
            fh.write(line)
        return record
    with path.open("a", encoding="utf-8") as fh:
        fh.write(line)
    return record


def record_raw_feedback(vault, kind, capability, detail):
    ts = datetime.now(timezone.utc).isoformat()
    fid = hashlib.sha256(f"{ts}|{kind}|{capability}|{detail}".encode("utf-8")).hexdigest()[:12]
    return _append(vault, "RAW", {
        "id": fid,
        "stage": "RAW",
        "kind": kind,
        "capability": capability,
        "detail": detail,
        "recorded_at": ts,
    })


def propose_hypothesis(vault, hypothesis_id, summary, evidence_ids):
    return _append(vault, "HYPOTHESIS", {
        "id": hypothesis_id,
        "stage": "HYPOTHESIS",
        "summary": summary,
        "evidence_ids": list(evidence_ids),
        "recorded_at": datetime.now(timezone.utc).isoformat(),
    })


def validate_knowledge(vault, hypothesis_id, reviewer, note):
    return _append(vault, "VALIDATED", {
        "hypothesis_id": hypothesis_id,
        "stage": "VALIDATED",
        "reviewer": reviewer,
        "note": note,
        "validated_at": datetime.now(timezone.utc).isoformat(),
    })


def list_stage(vault, stage):
    path = Path(vault) / STAGE_FILES[stage]
    try:
        st = path.stat()
    except OSError:
        return []
    path_str = str(path.resolve())
    cache_key = (path_str, stage, st.st_mtime_ns, st.st_size)
    with _STAGE_CACHE_LOCK:
        cached = _STAGE_CACHE.get((path_str, stage))
        if cached is not None and cached[0] == cache_key:
            records_tuple, invalid = cached[1], cached[2]
            if invalid:
                warnings.warn(f"Ignored {invalid} malformed USAGE records", RuntimeWarning, stacklevel=2)
            return [dict(r) if isinstance(r, dict) else r for r in records_tuple]
    if stage != "USAGE":
        records = [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines() if line.strip()]
        invalid = 0
    else:
        records, invalid = [], 0
        for line in path.read_bytes().splitlines():
            if not line.strip():
                continue
            try:
                value = json.loads(line.decode("utf-8"))
                if not isinstance(value, dict):
                    raise ValueError("non-object usage event")
                records.append(value)
            except (ValueError, UnicodeError):
                invalid += 1
        if invalid:
            warnings.warn(f"Ignored {invalid} malformed USAGE records", RuntimeWarning, stacklevel=2)
    frozen = tuple(records)
    with _STAGE_CACHE_LOCK:
        _STAGE_CACHE[(path_str, stage)] = (cache_key, frozen, invalid)
    return [dict(r) if isinstance(r, dict) else r for r in frozen]


def record_usage_event(vault, skill, event, *, tier="unknown", outcome="", task="", recorded_at=None,
                       canonical_id=None, source_revision=None, client="unknown", context="",
                       task_id=None, signal_origin="legacy_unknown"):
    """Record router exposure (`recommended`) separately from real usage (`selected`)."""
    if excluded_legacy_feedback(skill):
        return {"skipped": True, "reason": "excluded_skill_source"}
    event_norm = (event or "").strip().lower()
    outcome_norm = (outcome or "").strip().lower()
    if event_norm not in VALID_EVENTS:
        raise ValueError(f"Unsupported usage event: {event!r}")
    if outcome_norm not in VALID_OUTCOMES:
        raise ValueError(f"Unsupported usage outcome: {outcome!r}")
    if signal_origin not in SIGNAL_ORIGINS:
        raise ValueError("Unsupported signal origin")
    if source_revision is not None and not re.fullmatch(r"sha256:[0-9a-f]{64}", source_revision):
        raise ValueError("Invalid source revision digest")
    if client not in ALLOWED_CLIENTS:
        raise ValueError("Unsupported feedback client")
    ts = recorded_at or datetime.now(timezone.utc).isoformat()
    outcome_norm = outcome_norm or ("used" if event_norm == "selected" else "")
    if task_id and canonical_id and source_revision:
        material = json.dumps([task_id, canonical_id, source_revision, event_norm, outcome_norm,
                               signal_origin], ensure_ascii=True)
        event_id = hashlib.sha256(material.encode("utf-8")).hexdigest()
    else:
        event_id = uuid.uuid4().hex
    return _append(vault, "USAGE", {
        "schema_version": 2,
        "event_id": event_id,
        "canonical_id": canonical_id,
        "source_revision": source_revision,
        "client": client,
        "context": (context or "")[:512],
        "task_id": task_id,
        "signal_origin": signal_origin,
        "stage": "USAGE",
        "skill": (skill or "").strip(),
        "event": event_norm,
        "outcome": outcome_norm,
        "tier": (tier or "unknown").strip().lower(),
        "task": (task or "")[:160],
        "recorded_at": ts,
    })


def _valid_usage_fields(rec):
    """Keep malformed rows auditable, but exclude them from recall and statistics."""
    if not isinstance(rec, dict):
        return False
    if not isinstance(rec.get("skill"), str) or not rec["skill"].strip():
        return False
    return (all(isinstance(rec.get(k, default), str) for k, default in
                (("event", ""), ("outcome", ""), ("tier", "unknown"), ("task", "")))
            and rec.get("event") in VALID_EVENTS and rec.get("outcome", "") in VALID_OUTCOMES)


def advisory_report(vault, *, days=30, promote_threshold=5, hot_skills=()):
    """Advisory-only Cold<->Hot report. Never moves, copies, or deletes skill files."""
    cutoff = datetime.now(timezone.utc) - timedelta(days=days)
    stats = {}
    for rec in list_stage(vault, "USAGE"):
        if not _valid_usage_fields(rec):
            continue
        skill = (rec.get("skill") or "").strip()
        if not skill or excluded_legacy_feedback(skill) or excluded_identifier(rec.get("canonical_id")):
            continue
        try:
            ts = datetime.fromisoformat(rec["recorded_at"].replace("Z", "+00:00"))
        except Exception:
            continue
        if ts.tzinfo is None or ts < cutoff:
            continue
        bucket = stats.setdefault(skill, {
            "skill": skill,
            "tier": rec.get("tier", "unknown"),
            "recommended": 0,
            "loaded": 0,
            "selected_used": 0,
            "selected_ignored": 0,
            "selected_not_useful": 0,
        })
        if rec.get("tier") and rec["tier"] != "unknown":
            bucket["tier"] = rec["tier"]
        if rec.get("event") == "recommended":
            bucket["recommended"] += 1
        elif rec.get("event") == "loaded":
            bucket["loaded"] += 1
        elif rec.get("event") == "selected":
            if rec.get("outcome") == "ignored":
                bucket["selected_ignored"] += 1
            elif rec.get("outcome") == "not_useful":
                bucket["selected_not_useful"] += 1
            else:
                bucket["selected_used"] += 1

    promote_to_hot = sorted(
        [
            b for b in stats.values()
            if b["tier"].startswith(("cold", "awesome")) and b["selected_used"] >= promote_threshold
        ],
        key=lambda x: (-x["selected_used"], x["skill"]),
    )
    archive_from_hot = sorted(
        skill for skill in set(hot_skills)
        if stats.get(skill, {}).get("selected_used", 0) == 0
    )
    return {
        "mode": "advisory_only",
        "window_days": days,
        "promote_threshold": promote_threshold,
        "total_tracked_skills": len(stats),
        "promote_to_hot": promote_to_hot,
        "archive_from_hot": archive_from_hot,
        "skills": sorted(stats.values(), key=lambda x: (-x["selected_used"], -x["recommended"], x["skill"])),
    }


from engine.source_policy_superpowers import excluded_identifier, excluded_legacy_feedback
from engine.context_reranker import (
    FUNCTION_STOPWORDS, LOW_SPECIFICITY_TOKENS, VERTICAL_ANCHORS,
    _stem_lite, classify_task_context, specific_context_concepts,
)

GENERIC_MEMORY_STOPWORDS = (
    FUNCTION_STOPWORDS
    | LOW_SPECIFICITY_TOKENS
    | frozenset({
        "architecture", "audit", "check", "client", "code", "completion", "config", "context",
        "dashboard", "debug", "debugging", "design", "desktop", "domain", "engine", "engineering",
        "fix", "frontend", "guide", "hardening", "implementation", "local", "memory", "model",
        "module", "page", "plan", "planning", "plugin", "plugins", "production", "project", "qa",
        "query", "release", "report", "review", "router", "runtime", "schema", "search", "server",
        "session", "skill", "skills", "source", "spec", "state", "status", "step", "sync",
        "system", "task", "test", "testing", "tests", "tool", "ui", "update", "usage", "user",
        "validation", "verification", "verify", "visual", "web", "workflow",
    })
)


# A router vertical anchor can be a broad topic rather than a specific ecosystem.
# Such topics, and generic classifier terms, never bypass the two-concept rule.
MEMORY_GENERIC_VERTICAL_TERMS = frozenset({
    "album", "lyric", "lyrics", "rap", "music", "seo", "eeat",
    "blockchain", "web3", "nft", "defi",
})


def _shared_specific_vertical_anchor(current, historical, shared):
    anchors = (current.mentioned_anchors & historical.mentioned_anchors & VERTICAL_ANCHORS
               - MEMORY_GENERIC_VERTICAL_TERMS - GENERIC_MEMORY_STOPWORDS)
    first = f"{current.raw_query} {current.context}".casefold()
    second = f"{historical.raw_query} {historical.context}".casefold()
    for anchor in anchors:
        # mentioned_anchors also accepts substring matches. Require an actual
        # mention in both inputs and the anchor's own normalized concept.
        if _stem_lite(anchor) not in shared:
            continue
        pattern = rf"(?<![a-z0-9]){re.escape(anchor)}(?![a-z0-9])"
        if re.search(pattern, first) and re.search(pattern, second):
            return True
    return False


def contextual_similarity(current, historical):
    """Jaccard on existing IT/EN classifier concepts, with mandatory domain gate."""
    a_domains = {name for name, _ in current.primary_domains}
    b_domains = {name for name, _ in historical.primary_domains}
    if a_domains and b_domains and not a_domains & b_domains:
        return 0.0
    if not current.has_technical_signal or not historical.has_technical_signal:
        return 0.0
    a = specific_context_concepts(current, GENERIC_MEMORY_STOPWORDS)
    b = specific_context_concepts(historical, GENERIC_MEMORY_STOPWORDS)
    if not a or not b:
        return 0.0
    shared = a & b
    if len(shared) < 2:
        same_primary = (current.primary_domains and historical.primary_domains
                        and current.primary_domains[0][0] == historical.primary_domains[0][0])
        if not (len(shared) == 1 and same_primary
                and _shared_specific_vertical_anchor(current, historical, shared)):
            return 0.0
    return len(shared) / len(a | b)


def recall_memory_skills(vault, query, *, days=30, limit=2, context=""):
    """Return previously used skills matching specific query tokens and compatible task domain."""
    combined_q = f"{query or ''} {context or ''}".strip()
    q_all = {t for t in re.findall(r"[a-z0-9]+", combined_q.casefold()) if len(t) >= 3 and t not in FUNCTION_STOPWORDS}
    q_specific = q_all - GENERIC_MEMORY_STOPWORDS
    if not q_all or limit <= 0:
        return []

    q_ctx = classify_task_context(query or "", context=context or "")
    q_domains = {d for d, _ in q_ctx.primary_domains}

    cutoff = datetime.now(timezone.utc) - timedelta(days=days)
    agg = {}
    for rec in list_stage(vault, "USAGE"):
        if not _valid_usage_fields(rec):
            continue
        if rec.get("event") != "selected" or rec.get("outcome", "") in {"ignored", "not_useful"}:
            continue
        skill = (rec.get("skill") or "").strip()
        if not skill or excluded_legacy_feedback(skill) or excluded_identifier(rec.get("canonical_id")):
            continue
        try:
            ts = datetime.fromisoformat(rec["recorded_at"].replace("Z", "+00:00"))
        except Exception:
            continue
        if ts.tzinfo is None or ts < cutoff:
            continue
        slug_toks = {
            t for t in re.findall(r"[a-z0-9]+", skill.casefold())
            if len(t) >= 3 and t not in GENERIC_MEMORY_STOPWORDS
        }
        entry = agg.setdefault(
            skill,
            {"uses": 0, "slug_tokens": slug_toks, "task_tokens": set(), "task_texts": []},
        )
        entry["uses"] += 1
        task_txt = (rec.get("task") or "").strip()
        if task_txt and not task_txt.startswith("read_skill:"):
            entry["task_texts"].append(task_txt)
            entry["task_tokens"].update(
                t for t in re.findall(r"[a-z0-9]+", task_txt.casefold())
                if len(t) >= 3 and t not in GENERIC_MEMORY_STOPWORDS
            )

    scored = []
    for skill, info in agg.items():
        slug_overlap = len(q_specific & info["slug_tokens"])
        task_overlap = len(q_specific & info["task_tokens"])
        if slug_overlap == 0 and task_overlap < 2:
            continue
        # Domain coherence check when both current query and historical usage have clear domains
        if q_domains and slug_overlap == 0 and info["task_texts"]:
            hist_ctx = classify_task_context(" ".join(info["task_texts"][-3:]) + f" {skill}")
            hist_domains = {d for d, _ in hist_ctx.primary_domains}
            if hist_domains and not (q_domains & hist_domains):
                continue
        scored.append((slug_overlap * 3 + task_overlap, info["uses"], skill))

    scored.sort(key=lambda x: (-x[0], -x[1], x[2]))
    return [
        {
            "name": skill,
            "tier": "MEM",
            "reason": f"Memoria contestuale: usata {uses}x negli ultimi {days}g",
        }
        for _, uses, skill in scored[:limit]
    ]


ADAPTIVE_WINDOW_DAYS = 180
ADAPTIVE_HALF_LIFE_DAYS = 30
IMPLICIT_CAP = 0.3
_FEEDBACK_WEIGHTS = {
    ("agent_explicit", "useful"): (1, 0.35),
    ("agent_explicit", "not_useful"): (1, -0.60),
    ("user_explicit", "useful"): (2, 1.0),
    ("user_explicit", "not_useful"): (2, -1.50),
}


def score_adaptive_memory(events, current, revisions, *, now=None):
    """Pure task-level scoring; revisions is a verified mapping or a lazy trusted lookup.

    Collapse retries to their original timestamp and choose one evaluative signal
    per task/revision, with authority before recency. Never infer from exposure.
    """
    now = now or datetime.now(timezone.utc)
    if now.tzinfo is None:
        raise ValueError("now must be timezone aware")
    contexts, current_revisions, unique = {}, {}, {}
    lookup = revisions if callable(revisions) else revisions.get
    for rec in events:
        if not isinstance(rec, dict) or rec.get("stage") != "USAGE" or rec.get("schema_version") != 2:
            continue
        if not _valid_usage_fields(rec) or not isinstance(rec.get("client"), str) or rec.get("event") != "selected" or rec.get("client") not in (ALLOWED_CLIENTS - {"unknown"}):
            continue
        origin, outcome = rec.get("signal_origin"), rec.get("outcome")
        if not isinstance(origin, str) or not isinstance(outcome, str):
            continue
        if outcome == "used" and origin in {"implicit", "agent_explicit", "user_explicit"}:
            authority, weight = 0, 0.15
        elif (origin, outcome) in _FEEDBACK_WEIGHTS:
            authority, weight = _FEEDBACK_WEIGHTS[origin, outcome]
        else:
            continue
        cid, rev, tid, eid = (rec.get(k) for k in ("canonical_id", "source_revision", "task_id", "event_id"))
        if not all(isinstance(v, str) and v for v in (cid, rev, tid, eid)):
            continue
        if not cid.startswith("skill::") or not re.fullmatch(r"sha256:[0-9a-f]{64}", rev):
            continue
        task, context = rec.get("task"), rec.get("context", "")
        if not isinstance(task, str) or not isinstance(context, str) or not task.strip():
            continue
        try:
            ts = datetime.fromisoformat(rec["recorded_at"].replace("Z", "+00:00"))
            age = (now - ts).total_seconds() / 86400
        except (ValueError, KeyError, TypeError, AttributeError):
            continue
        if age < 0:
            continue
        # Deduplicate BEFORE applying the horizon, so a recent retry cannot
        # revive an original observation outside the 180-day window.
        key = (cid, rev, tid, eid)
        previous = unique.get(key)
        if previous is None or ts < previous[0]:
            unique[key] = (ts, age, rec, authority, weight)

    winners = {}
    for (cid, rev, tid, eid), (ts, age, rec, authority, weight) in unique.items():
        if age > ADAPTIVE_WINDOW_DAYS:
            continue
        task_key = (rec["task"], rec.get("context", ""))
        if task_key not in contexts:
            contexts[task_key] = contextual_similarity(current, classify_task_context(*task_key))
        similarity = contexts[task_key]
        if similarity <= 0:
            continue
        if cid not in current_revisions:
            current_revisions[cid] = lookup(cid)
        if rev != current_revisions[cid]:
            continue
        value = weight * similarity * 2 ** (-age / ADAPTIVE_HALF_LIFE_DAYS)
        # Within equal authority, latest distinct evaluation wins. If timestamps
        # tie, prefer negative over positive, then a stable event identifier.
        order = (authority, ts, weight < 0, eid)
        group = (cid, rev, tid)
        if group not in winners or order > winners[group][0]:
            winners[group] = (order, value, similarity, rec)

    by_skill = {}
    for (cid, rev, tid), (order, value, similarity, rec) in sorted(winners.items()):
        bucket = by_skill.setdefault((cid, rev), [])
        bucket.append((order, value, similarity, rec))
    result = []
    for (cid, rev), rows in by_skill.items():
        implicit = math.fsum(v for order, v, _, _ in rows if order[0] == 0)
        implicit = min(IMPLICIT_CAP, max(-IMPLICIT_CAP, implicit))
        explicit = math.fsum(v for order, v, _, _ in rows if order[0] > 0)
        score = math.tanh(implicit + explicit)
        latest = max(rows, key=lambda row: row[0][1])
        positive = sum(order[0] > 0 and v > 0 for order, v, _, _ in rows)
        negative = sum(order[0] > 0 and v < 0 for order, v, _, _ in rows)
        result.append({
            "canonical_id": cid, "source_revision": rev,
            "name": latest[3].get("skill", ""), "tier": "MEM",
            "memory_score": score, "implicit_component": implicit, "explicit_component": explicit,
            "matching_tasks": len(rows), "positive_feedback": positive, "negative_feedback": negative,
            "half_life_days": ADAPTIVE_HALF_LIFE_DAYS, "window_days": ADAPTIVE_WINDOW_DAYS,
            "implicit_count": sum(order[0] == 0 for order, _, _, _ in rows),
            "mean_similarity": math.fsum(sim for _, _, sim, _ in rows) / len(rows),
            "reason": f"Memoria adattiva: {score:+.3f}; {len(rows)} task, +{positive}/-{negative}; revisione verificata",
        })
    return sorted(result, key=lambda row: (-row["memory_score"], row["canonical_id"]))


def append_adaptive_shadow(vault, record):
    """Separate observational diagnostics; never write a knowledge stage."""
    path = Path(vault) / "output" / "adaptive-memory-shadow.jsonl"
    path.parent.mkdir(parents=True, exist_ok=True)
    with _usage_write_lock(path), path.open("a", encoding="utf-8") as fh:
        fh.write(json.dumps(record, ensure_ascii=True) + "\n")
