import copy
import json
import re
import sqlite3
import subprocess
import threading
from pathlib import Path

import yaml

from engine.source_policy_superpowers import excluded_record
from engine.client_inventory import resolve_resource, resource_kind
from engine.context_reranker import build_semantic_profile, classify_task_context, rerank_candidates
from engine.native_retrieval import blend, search
from engine.phase0_binding import CanonicalInventory, current_revision
from engine.wiki_index import WikiIndex
from engine.registry import normalized


TOKEN = r"[@$]?[\w-]+(?:/[\w-]+)?(?:@[\w.\-]+)?(?::[\w-]+(?:@[\w-]+)?)?"
DIRECTIVE = re.compile(
    r"(?:^|[,;.]\s*|\b(?:poi|quindi|dopo|inoltre|ora|adesso|per favore|please|puoi|can you|then|and then|now)\s+)"
    r"\b(?:usa|utilizza|applica|use|apply|carica|load)\s+",
    re.IGNORECASE,
)
CONNECTOR = re.compile(r"\s*(?:,\s*(?:(?:e|and)\s+)?|\s+(?:e|and)\s+)")
LIST_STOP_WORDS = frozenset({
    "senza", "without", "not", "non", "ma", "but", "evita", "avoid",
    "per", "con", "su", "in", "di", "a", "da", "tra", "fra", "che", "quando", "se", "prima", "dopo",
    "for", "to", "with", "on", "from", "that", "which", "when", "if", "before", "after", "while",
    "poi", "quindi", "inoltre", "ora", "adesso", "then", "now", "also",
    "correggi", "verifica", "analizza", "scrivi", "crea", "esegui", "controlla", "migliora", "aggiorna", "spiega",
    "fix", "check", "analyze", "write", "create", "run", "build", "review", "update", "test", "explain", "debug",
})
EXCLUSION_RE = re.compile(
    r"\b(?:senza|without|evita|avoid|non\s+usare|don't\s+use)\s+(" + TOKEN + r")",
    re.IGNORECASE,
)


def excluded_requests(query):
    found = []
    for match in EXCLUSION_RE.finditer(query or ""):
        cleaned = match.group(1).lstrip("$@")
        if cleaned.casefold() not in LIST_STOP_WORDS and cleaned not in found:
            found.append(cleaned)
    return found


def explicit_requests(registry, query, aliases):
    requests = []
    for directive in DIRECTIVE.finditer(query):
        prefix = query[:directive.start()]
        # Reject negated directives like "Non usare X" or "senza usare X"
        clause_prefix = re.split(r"[,;.]", prefix)[-1]
        if re.search(r"\b(?:non|senza|evita|not|without|don't|avoid)\s*$", clause_prefix, re.IGNORECASE):
            continue
        remaining = query[directive.end():].replace("`", "")
        while match := re.match(TOKEN, remaining):
            name = match[0]
            if name.casefold() in LIST_STOP_WORDS:
                break
            end_pos = match.end()
            # Check for two-word spaced skill name (e.g. "Systematic Debugging" -> "systematic-debugging")
            next_space = re.match(r"\s+(" + TOKEN + r")", remaining[end_pos:])
            if next_space and next_space.group(1).casefold() not in LIST_STOP_WORDS:
                combined = f"{name}-{next_space.group(1)}".lstrip("$@")
                if normalized(combined) in aliases or registry.resolve([combined])[0]["matches"]:
                    name = combined.lower()
                    end_pos += next_space.end()
            cleaned = name.lstrip("$@")
            if cleaned not in requests:
                requests.append(cleaned)
            connector = CONNECTOR.match(remaining, end_pos)
            if not connector:
                break
            remaining = remaining[connector.end():]
    if requests:
        return requests
    raw = query.strip().strip("`")
    if re.fullmatch(TOKEN, raw) and (
        raw.startswith(("$", "@"))
        or resource_kind(raw)
        or normalized(raw) in aliases
        or registry.resolve([raw])[0]["matches"]
    ):
        return [raw.lstrip("$@")]
    return []


def knowledge(registry, directory):
    documents, diagnostics = {}, []
    if directory is None:
        return documents, diagnostics
    inventory = CanonicalInventory.for_directory(directory)
    for page in sorted(directory.glob("*.md")):
        try:
            lines = page.read_text(encoding="utf-8-sig").splitlines()
            if not lines or lines[0] != "---":
                raise ValueError("missing frontmatter")
            end = lines.index("---", 1)
            fields = yaml.safe_load("\n".join(lines[1:end]))
            if not isinstance(fields, dict):
                raise ValueError("invalid frontmatter")
            for key in ("capability", "registry_id", "source_revision", "summary"):
                if not isinstance(fields.get(key), str) or not fields[key].strip():
                    raise ValueError(f"missing {key}")
            if fields.get("canonical_id") == fields["registry_id"]:
                revisions = inventory.skill_matches(registry, fields)
            else:
                revisions = [
                    item for item in registry.resolve([fields["capability"]])[0]["matches"]
                    if item["identity"] == fields["registry_id"] and item["digest"] == fields["source_revision"]
                ]
            if len(revisions) != 1:
                status = "AMBIGUOUS_SOURCE" if revisions else "STALE_SOURCE"
                diagnostics.append({"page": str(page), "status": status})
                continue
            current = revisions[0]
            if not current_revision(current["path"], fields["source_revision"]):
                diagnostics.append({"page": str(page), "status": "STALE_SOURCE"})
                continue
            if fields["registry_id"] in documents:
                diagnostics.append({"page": str(page), "status": "DUPLICATE_PAGE"})
                continue
            aliases = fields.get("aliases", [])
            if not isinstance(aliases, list) or not all(isinstance(alias, str) and alias.strip() for alias in aliases):
                raise ValueError("invalid aliases")
            documents[fields["registry_id"]] = (current, fields["summary"], str(page), aliases)
        except (OSError, ValueError, yaml.YAMLError) as exc:
            diagnostics.append({"page": str(page), "status": "INVALID_PAGE", "error": str(exc)})
    return documents, diagnostics


STOPWORDS = frozenset({
    # Italian function words
    "a", "ad", "al", "alla", "alle", "allo", "che", "chi", "ci", "come", "con", "da", "dal", "dalla",
    "dalle", "dallo", "dei", "del", "della", "delle", "dello", "di", "e", "ed", "fra", "gli", "ha",
    "hanno", "ho", "i", "il", "in", "la", "le", "li", "lo", "ma", "mi", "ne", "nei", "nel", "nella",
    "nelle", "nello", "non", "o", "per", "piu", "più", "quale", "quali", "se", "si", "spiega", "su",
    "sul", "sulla", "sulle", "sullo", "tra", "un", "una", "uno", "vi",
    # English function words
    "a", "an", "and", "are", "as", "at", "be", "by", "do", "for", "from", "has", "have", "how",
    "in", "is", "it", "of", "on", "or", "that", "the", "this", "to", "what", "when", "where",
    "which", "who", "why", "with",
})


def _content_terms(query):
    return [
        t for t in dict.fromkeys(re.findall(r"[^\W_]+", query.casefold()))
        if len(t) >= 3 and t not in STOPWORDS
    ]


_PLURAL_KEY_EXCEPTIONS = {
    "caches": "cache",
    "cookies": "cookie",
    "news": "news",
    "series": "series",
    "species": "species",
}


def _plural_key(term):
    """Treat common English singular and plural forms as one lexical match."""
    if term in _PLURAL_KEY_EXCEPTIONS:
        return _PLURAL_KEY_EXCEPTIONS[term]
    if len(term) > 4 and term.endswith("ies"):
        return term[:-3] + "y"
    if len(term) > 4 and term.endswith(("ches", "shes", "sses", "xes", "zzes")):
        return term[:-2]
    # Keep short technical identifiers distinct, e.g. NAT and NATS.
    if len(term) > 4 and term.endswith("s") and not term.endswith(("ss", "us", "is")):
        return term[:-1]
    return term


def recommendations(registry, documents, query, limit, context=""):
    raw_terms = _content_terms(query)
    task_ctx = classify_task_context(query, context=context or "")
    expanded_clean = [
        t for t in dict.fromkeys(raw_terms + task_ctx.expanded_terms)
        if len(t) >= 2 and t not in STOPWORDS
    ]
    safe_terms = [sub for t in expanded_clean for sub in re.findall(r"[a-z0-9]+", t.casefold()) if len(sub) >= 2]
    safe_terms = list(dict.fromkeys(safe_terms))
    if not safe_terms or limit <= 0:
        return []
    query_forms = {term: _plural_key(term) for term in safe_terms}
    query_keys = set(query_forms.values())
    expression = " OR ".join(f'"{term}"' for term in safe_terms)
    registry.ensure_fts()
    raw_hits = [
        (r[0], r[1], "", "", r[2])
        for r in registry.db.execute(
            "SELECT name, description, bm25(skills_fts, 4, 1) AS score FROM skills_fts "
            "WHERE skills_fts MATCH ? ORDER BY score, name",
            (expression,),
        )
    ]
    if documents:
        doc_conn = sqlite3.connect(":memory:")
        try:
            doc_conn.execute(
                "CREATE VIRTUAL TABLE doc_search USING fts5("
                "name, description, summary, page UNINDEXED, "
                "tokenize = 'porter unicode61 remove_diacritics 2')"
            )
            doc_conn.executemany(
                "INSERT INTO doc_search VALUES (?, ?, ?, ?)",
                ((row["name"], row["description"], summary, page) for row, summary, page, _ in documents.values()),
            )
            raw_hits.extend(
                doc_conn.execute(
                    "SELECT name, description, summary, page, bm25(doc_search, 4, 1, 2) AS score FROM doc_search "
                    "WHERE doc_search MATCH ? ORDER BY score, name, page",
                    (expression,),
                )
            )
        finally:
            doc_conn.close()
        raw_hits.sort(key=lambda r: (r[4], r[0], r[3]))

    candidates = {}
    for name, description, summary, page, score in raw_hits:
        if name in candidates:
            continue
        if len(raw_terms) >= 2 and not page and score > -9.5:
            blob_tokens = set(re.findall(r"[^\W_]+", f"{name} {description} {summary}".casefold()))
            exact_keys = {query_forms[term] for term in query_forms.keys() & blob_tokens}
            if len(exact_keys) < 2:
                candidate_keys = {_plural_key(term) for term in blob_tokens}
                if len(query_keys & candidate_keys) < 2:
                    continue
        if not registry.resolve([name])[0]["matches"]:
            continue
        candidates[name] = {
            "name": name,
            "wiki_page": page or None,
            "score": score,
            "client_tier": 2,
            "semantic_profile": build_semantic_profile(
                name=name,
                summary=f"{description} {summary}".strip(),
            ),
        }
    reranked = rerank_candidates(task_ctx, list(candidates.values()))
    out = []
    for item in reranked[:limit]:
        out.append({
            "name": item["name"],
            "wiki_page": item["wiki_page"],
            "score": item["score"],
            "matched_domain": item.get("matched_domain"),
            "reason": item.get("reason"),
        })
    return out


DEFAULT_WORKFLOWS_PATH = Path(__file__).resolve().parent / "workflows.json"
_WORKFLOW_CACHE = {"key": None, "data": []}
_WORKFLOW_CACHE_LOCK = threading.Lock()


def _keyword_matches(keyword: str, text: str) -> bool:
    kw = (keyword or "").strip()
    if not kw or not text:
        return False
    pattern = rf"(?<![a-z0-9]){re.escape(kw)}(?![a-z0-9])"
    return re.search(pattern, text, re.IGNORECASE) is not None


def _safe_mtime_ns(path: Path | None) -> int | None:
    if path is None:
        return None
    try:
        return path.stat().st_mtime_ns if path.is_file() else None
    except OSError:
        return None


def _valid_workflow_id(wf) -> str | None:
    if not isinstance(wf, dict):
        return None
    wf_id = wf.get("id")
    if isinstance(wf_id, str) and wf_id.strip():
        return wf_id.strip()
    return None


def load_workflows(workflows_path=None, vault=None):
    path = Path(workflows_path) if workflows_path else DEFAULT_WORKFLOWS_PATH
    local_path = (Path(vault) / "output/workflows.local.json") if vault is not None else None
    base_mtime = _safe_mtime_ns(path)
    local_mtime = _safe_mtime_ns(local_path)
    if base_mtime is None and local_mtime is None:
        return []
    cache_key = (path, base_mtime, local_path if local_mtime is not None else None, local_mtime)
    with _WORKFLOW_CACHE_LOCK:
        if _WORKFLOW_CACHE["key"] == cache_key:
            return copy.deepcopy(_WORKFLOW_CACHE["data"])

    base_workflows = []
    if base_mtime is not None:
        try:
            raw_base = json.loads(path.read_text(encoding="utf-8-sig"))
            if isinstance(raw_base, dict) and isinstance(raw_base.get("workflows"), list):
                base_workflows = [wf for wf in raw_base["workflows"] if _valid_workflow_id(wf)]
        except (OSError, ValueError):
            base_workflows = []

    merged = list(base_workflows)
    if local_mtime is not None and local_path is not None:
        try:
            raw_local = json.loads(local_path.read_text(encoding="utf-8-sig"))
            local_workflows = raw_local.get("workflows", []) if isinstance(raw_local, dict) else []
            if isinstance(local_workflows, list):
                index_by_id = {}
                for idx, wf in enumerate(merged):
                    wf_id = _valid_workflow_id(wf)
                    if wf_id is not None:
                        index_by_id[wf_id] = idx
                for lwf in local_workflows:
                    wf_id = _valid_workflow_id(lwf)
                    if wf_id is None:
                        continue
                    if wf_id in index_by_id:
                        merged[index_by_id[wf_id]] = lwf
                    else:
                        index_by_id[wf_id] = len(merged)
                        merged.append(lwf)
        except (OSError, ValueError):
            pass

    with _WORKFLOW_CACHE_LOCK:
        _WORKFLOW_CACHE["key"] = cache_key
        _WORKFLOW_CACHE["data"] = copy.deepcopy(merged)
    return copy.deepcopy(merged)


def validate_workflows(registry, workflows_path=None, vault=None):
    """Verify every skill_name referenced in workflows.json exists in the skill registry."""
    missing = []
    workflows = load_workflows(workflows_path, vault=vault)
    for wf in workflows:
        for step in wf.get("steps", []):
            skill = step.get("skill_name", "")
            if not skill or not registry.resolve([skill])[0]["matches"]:
                missing.append({"workflow": wf.get("id"), "skill_name": skill})
    return {"valid": not missing, "workflow_count": len(workflows), "missing_skills": missing}


def suggest_workflow(requested, recs, excluded_keys, *, query="", workflows_path=None, vault=None, client=None):
    """Match a declarative workflow template from workflows.json by active skills or IT/EN keywords."""
    workflows = load_workflows(workflows_path, vault=vault)
    if not workflows:
        return None
    names = {normalized(r["requested"]) for r in requested} | {normalized(r["name"]) for r in recs}
    q_text = query or ""
    norm_client = str(client).strip().lower().replace("_", "-") if client else None
    best = None
    best_score = 0
    for wf in workflows:
        if not isinstance(wf, dict) or not wf.get("id"):
            continue
        runtime_scope = wf.get("runtime_scope")
        if norm_client and isinstance(runtime_scope, list) and runtime_scope:
            allowed = {str(c).strip().lower().replace("_", "-") for c in runtime_scope}
            if norm_client not in allowed:
                continue
        raw_steps = wf.get("steps")
        step_list = raw_steps if isinstance(raw_steps, list) else []
        step_skills = [
            normalized(s["skill_name"])
            for s in step_list
            if isinstance(s, dict) and isinstance(s.get("skill_name"), str) and s["skill_name"].strip()
        ]
        skill_hits = sum(1 for s in step_skills if s in names)
        raw_kws = wf.get("trigger_keywords")
        kw_list = raw_kws if isinstance(raw_kws, list) else []
        kw_hits = sum(1 for kw in kw_list if isinstance(kw, str) and _keyword_matches(kw, q_text))
        score = skill_hits * 3 + kw_hits * 2
        if score > best_score:
            best_score = score
            best = wf
    if not best:
        return None
    raw_max = best.get("max_skills_per_step", 1)
    try:
        max_per_step = max(1, int(raw_max)) if not isinstance(raw_max, bool) else 1
    except (TypeError, ValueError):
        max_per_step = 1
    role_counts: dict[str, int] = {}
    seen_role_skill: set[tuple[str, str]] = set()
    steps = []
    raw_best_steps = best.get("steps")
    for s in (raw_best_steps if isinstance(raw_best_steps, list) else []):
        if not isinstance(s, dict):
            continue
        skill_name = s.get("skill_name")
        role = s.get("role")
        if not isinstance(skill_name, str) or not skill_name.strip():
            continue
        if not isinstance(role, str) or not role.strip():
            continue
        norm_skill = normalized(skill_name)
        role_key = role.strip().casefold()
        if norm_skill in excluded_keys:
            continue
        if (role_key, norm_skill) in seen_role_skill:
            continue
        if role_counts.get(role_key, 0) >= max_per_step:
            continue
        seen_role_skill.add((role_key, norm_skill))
        role_counts[role_key] = role_counts.get(role_key, 0) + 1
        entry = {"role": role, "skill_name": skill_name}
        if "canonical_id" in s and s["canonical_id"] is not None:
            entry["canonical_id"] = s["canonical_id"]
        if "fallback_skill" in s and s["fallback_skill"] is not None:
            entry["fallback_skill"] = s["fallback_skill"]
        steps.append(entry)
    complementary = [
        s["skill_name"] for s in steps
        if normalized(s["skill_name"]) not in names
    ]
    return {
        "pattern": best["id"],
        "max_skills_per_step": max_per_step,
        "complementary": complementary,
        "steps": [s["role"] for s in steps],
        "ordered_steps": steps,
    }


def compute_client_tier(
    source_or_cid: str,
    caller_client: str,
    item_path: str = "",
    kind: str = "skill",
    plugin: object = None,
) -> int:
    """Unified client-preference tier (lower = better; foreign runtimes > cold=5)."""
    if kind != "skill":
        return 6
    raw = str(source_or_cid or "").casefold()
    if raw.startswith("skill::"):
        source = raw[len("skill::"):].split("/", 1)[0]
    else:
        source = raw
    p = str(item_path or "").replace("/", "\\").casefold()
    is_cold = "_cold" in p or "cold-skills" in p or source.startswith(("cold", "awesome_index"))
    if caller_client == "locally-uncensored":
        if source.startswith("awesome_index"):
            return 4
        if is_cold:
            return 3
        if source.startswith("shared_warm") or ("\\.agents\\skills\\" in p and "cold" not in p):
            return 1
        if (
            source.startswith(("antigravity_plugins", "plugin_cache", "antigravity_builtin_plugins"))
            or plugin
            or "\\.gemini\\config\\plugins\\" in p
            or "\\.codex\\plugins\\" in p
        ):
            return 2
        if (
            source.startswith(("antigravity", "codex", "opencode", "claude_code", "builtin"))
            or "\\.gemini\\" in p
            or "\\.codex\\" in p
            or "\\.claude\\" in p
        ):
            return 2
        return 3
    if "_cold" in p or "cold-skills" in p:
        return 5
    if caller_client == "antigravity":
        if source.startswith("antigravity_active") or ("\\.gemini\\config\\skills\\" in p and "_cold" not in p):
            return 0
        if source.startswith("antigravity_plugins") or "\\.gemini\\config\\plugins\\" in p:
            return 1
        if source.startswith(("antigravity_builtin", "antigravity_warm", "antigravity", "builtin")) or "\\.gemini\\antigravity\\" in p:
            return 2
        if source.startswith("shared_warm") or ("\\.agents\\skills\\" in p and "cold" not in p):
            return 2
        if source.startswith("plugin_cache") or plugin:
            return 4
        if (
            source.startswith(("codex", "opencode", "claude_code"))
            or "\\.codex\\" in p
            or "\\.config\\opencode\\" in p
            or "\\.claude\\" in p
        ):
            return 7
        if source.startswith("cold"):
            return 5
        if source.startswith("awesome_index"):
            return 6
        return 5
    if caller_client == "codex":
        if (source.startswith("codex") and "plugin" not in source) or "\\.codex\\skills\\" in p:
            return 0
        if source.startswith("plugin_cache") or "\\.codex\\plugins\\" in p:
            return 1
        if source.startswith("shared_warm") or ("\\.agents\\skills\\" in p and "cold" not in p):
            return 2
        if source.startswith("antigravity_plugins") or "\\.gemini\\config\\plugins\\" in p or plugin:
            return 3
        if source.startswith("cold"):
            return 5
        if source.startswith("awesome_index"):
            return 6
        if (
            source.startswith(("antigravity", "opencode", "claude_code", "builtin"))
            or "\\.gemini\\" in p
            or "\\.config\\opencode\\" in p
            or "\\.claude\\" in p
        ):
            return 7
        return 5
    if caller_client == "opencode":
        if source.startswith("opencode") or "\\.config\\opencode\\" in p:
            return 0
        if source.startswith("shared_warm") or ("\\.agents\\skills\\" in p and "cold" not in p):
            return 1
        if (
            source.startswith(("plugin_cache", "antigravity_plugins", "antigravity_builtin_plugins"))
            or plugin
            or "\\.codex\\plugins\\" in p
            or "\\.gemini\\config\\plugins\\" in p
        ):
            return 2
        if source.startswith("cold"):
            return 5
        if source.startswith("awesome_index"):
            return 6
        if (
            source.startswith(("antigravity", "codex", "claude_code", "builtin"))
            or "\\.gemini\\" in p
            or "\\.codex\\" in p
            or "\\.claude\\" in p
        ):
            return 7
        return 5
    if caller_client == "claude-code":
        if source.startswith("claude_code") or "\\.claude\\" in p:
            return 0
        if source.startswith("shared_warm") or ("\\.agents\\skills\\" in p and "cold" not in p):
            return 1
        if (
            source.startswith(("plugin_cache", "antigravity_plugins", "antigravity_builtin_plugins"))
            or plugin
            or "\\.codex\\plugins\\" in p
            or "\\.gemini\\config\\plugins\\" in p
        ):
            return 2
        if source.startswith("cold"):
            return 5
        if source.startswith("awesome_index"):
            return 6
        if (
            source.startswith(("antigravity", "codex", "opencode", "builtin"))
            or "\\.gemini\\" in p
            or "\\.codex\\" in p
            or "\\.config\\opencode\\" in p
        ):
            return 7
        return 5
    return 3


def _match_tier(match, caller_client):
    return compute_client_tier(
        match.get("source") or "",
        caller_client,
        item_path=match.get("path") or "",
        kind="skill",
        plugin=match.get("plugin"),
    )


def route(
    registry,
    wiki_directory,
    query,
    explicit_names=None,
    limit=5,
    *,
    native_vault=None,
    native_search=search,
    client_catalog=None,
    excluded_names=None,
    discover_additional=True,
    wiki_index=None,
    dedup=True,
    context="",
    vault=None,
    client=None,
):
    if wiki_index is None and wiki_directory is not None and native_vault is None:
        directory = Path(wiki_directory).resolve()
        if directory.parts[-3:-1] == ("wiki", "entities"):
            inferred_vault = directory.parents[2]
            if (inferred_vault / "output/phase0-canonical-inventory.json").is_file():
                from contextlib import closing

                with closing(WikiIndex(inferred_vault, registry, client_catalog)) as index:
                    index.ensure()
                    return route(
                        registry, wiki_directory, query, explicit_names, limit,
                        client_catalog=client_catalog, excluded_names=excluded_names,
                        discover_additional=discover_additional, wiki_index=index,
                        dedup=dedup, context=context,
                        vault=vault or inferred_vault, client=client,
                    )
    documents, diagnostics = knowledge(registry, wiki_directory) if wiki_index is None else ({}, [])
    aliases = wiki_index if wiki_index is not None else {}
    for row, _, page, names in documents.values():
        for name in names:
            aliases.setdefault(normalized(name), []).append({**row, "alias_source": page})
    excluded = excluded_requests(query) if excluded_names is None else list(excluded_names)
    excluded_keys = {normalized(name) for name in excluded}
    excluded_identities = set()
    excluded_paths = set()
    for ex_name in excluded:
        ex_res = registry.resolve([ex_name])[0]
        ex_matches = list(ex_res.get("matches", []))
        if not ex_matches:
            ex_matches = list(aliases.get(normalized(ex_name), []))
        for m in ex_matches:
            if m.get("name"):
                excluded_keys.add(normalized(m["name"]))
            if m.get("key"):
                excluded_keys.add(m["key"])
            if m.get("identity"):
                excluded_identities.add(m["identity"])
            if m.get("path"):
                excluded_paths.add(str(m["path"]).casefold())
            for loc in m.get("locations", []):
                excluded_paths.add(str(loc).casefold())

    explicit_raw = explicit_requests(registry, query, aliases) if explicit_names is None else list(explicit_names)
    requested = []
    for name in explicit_raw:
        if normalized(name) in excluded_keys:
            diagnostics.append({"status": "EXCLUSION_CONFLICT", "requested": name, "excluded_by": name})
            requested.append({"requested": name, "status": "CONFLICT", "reason": "EXCLUDED_CONFLICT", "matches": []})
            continue
        exact = wiki_index.exact(name) if wiki_index is not None and "::" in name else None
        if exact and exact.get("resolution"):
            result = {"requested": name, **exact["resolution"]}
        else:
            result = resolve_resource(name, client_catalog) or registry.resolve([name])[0]
        if "kind" not in result and not result["matches"]:
            matches = aliases.get(normalized(result["requested"]), [])
            if matches:
                result["matches"] = matches
                result["status"] = "FOUND" if len(matches) == 1 else "AMBIGUOUS"
        # Check if any resolved match conflicts with excluded identities/keys/paths
        if result.get("matches"):
            remaining_matches = []
            conflicted = False
            for m in result["matches"]:
                m_keys = {normalized(m["name"])} if m.get("name") else set()
                if m.get("key"):
                    m_keys.add(m["key"])
                m_paths = {str(m.get("path", "")).casefold()} | {str(l).casefold() for l in m.get("locations", [])}
                if (
                    (m_keys & excluded_keys)
                    or (m.get("identity") in excluded_identities)
                    or (m_paths & excluded_paths)
                ):
                    conflicted = True
                else:
                    remaining_matches.append(m)
            if conflicted and not remaining_matches:
                diagnostics.append({"status": "EXCLUSION_CONFLICT", "requested": name, "excluded_by": excluded})
                result["matches"] = []
                result["status"] = "CONFLICT"
                result["reason"] = "EXCLUDED_CONFLICT"
            elif conflicted:
                result["matches"] = remaining_matches
                result["status"] = "FOUND" if len(remaining_matches) == 1 else "AMBIGUOUS"
        if (
            "kind" not in result
            and result.get("status") == "AMBIGUOUS"
            and len(result.get("matches", [])) > 1
            and isinstance(client_catalog, dict)
        ):
            caller_client = client_catalog.get("client")
            scored = [(_match_tier(m, caller_client), m) for m in result["matches"]]
            best_tier = min(t for t, _ in scored)
            winners = [m for t, m in scored if t == best_tier]
            if len(winners) == 1:
                result["matches"] = winners
                result["status"] = "FOUND"
                result["disambiguated_from"] = len(scored)
        requested.append(result)
    if discover_additional:
        ranking_limit = limit + len(excluded_keys)
        ranked = (
            wiki_index.search(
                _content_terms(query),
                ranking_limit,
                excluded=excluded_keys,
                dedup=dedup,
                query=query,
                context=context,
            )
            if wiki_index is not None else recommendations(registry, documents, query, ranking_limit, context=context)
        )
        filtered_query = " ".join(_content_terms(query))
        if native_vault is not None and documents and filtered_query and limit > 0:
            try:
                ranked = blend(
                    native_vault,
                    documents,
                    ranked,
                    native_search(native_vault, filtered_query, limit + len(excluded_keys)),
                    limit + len(excluded_keys),
                )
            except (OSError, ValueError, subprocess.SubprocessError) as exc:
                diagnostics.append({"status": "NATIVE_SEARCH_UNAVAILABLE", "reason": type(exc).__name__})
        filtered_ranked = []
        for item in ranked:
            if normalized(item["name"]) in excluded_keys:
                continue
            if wiki_index is not None:
                item_matches = (item.get("resolution") or {}).get("matches", [])
            else:
                item_matches = registry.resolve([item["name"]])[0].get("matches", [])
            if any(
                (m.get("identity") in excluded_identities)
                or (str(m.get("path", "")).casefold() in excluded_paths)
                for m in item_matches
            ):
                continue
            filtered_ranked.append(item)
            if len(filtered_ranked) >= limit:
                break
        ranked = filtered_ranked
    else:
        ranked = []
    out = {
        "requested": requested,
        "excluded": excluded,
        "recommendations": ranked,
        "diagnostics": diagnostics,
    }
    if discover_additional:
        eff_client = client or (client_catalog.get("client") if isinstance(client_catalog, dict) else None)
        eff_vault = vault or (getattr(wiki_index, "vault", None) if wiki_index is not None else None) or native_vault
        if eff_vault is None and wiki_directory is not None:
            _dir = Path(wiki_directory).resolve()
            if _dir.parts[-3:-1] == ("wiki", "entities"):
                eff_vault = _dir.parents[2]
        wf = suggest_workflow(requested, ranked, excluded_keys, query=query, vault=eff_vault, client=eff_client)
        if wf is not None:
            out["workflow"] = wf
        if wiki_index is not None:
            related = []
            seen = set()
            for item in ranked:
                for cid in item["graph_neighbors"]:
                    if cid in seen:
                        continue
                    seen.add(cid)
                    target = wiki_index.exact(cid)
                    if (target and normalized(target["name"]) not in excluded_keys
                            and (target.get("resolution") or {}).get("status") == "FOUND"):
                        related.append({"source": item["canonical_id"], "target": cid,
                                        "name": target["name"], "wiki_page": target["wiki_page"]})
                    if len(related) >= limit:
                        break
                if len(related) >= limit:
                    break
            if related:
                out["workflow_candidates"] = related
    return out


def route_structured(
    registry,
    wiki_directory,
    payload,
    *,
    limit=5,
    native_vault=None,
    native_search=search,
    client_catalog=None,
    wiki_index=None,
    dedup=True,
    context="",
    vault=None,
    client=None,
):
    eff_context = context or str(payload.get("context") or "")
    return route(
        registry,
        wiki_directory,
        payload.get("task", ""),
        explicit_names=payload.get("requested", []),
        limit=limit,
        native_vault=native_vault,
        native_search=native_search,
        client_catalog=client_catalog,
        excluded_names=payload.get("excluded", []),
        discover_additional=bool(payload.get("discover_additional", True)),
        wiki_index=wiki_index,
        dedup=dedup,
        context=eff_context,
        vault=vault,
        client=client,
    )
