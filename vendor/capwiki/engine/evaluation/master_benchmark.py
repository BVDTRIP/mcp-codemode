"""Independent multi-domain IT/EN benchmark and comparative ablation for Agent Capability Wiki Engine."""
from __future__ import annotations

import json
import math
import statistics
import subprocess
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

from engine.registry import Registry, normalized
from engine.retrieval import _content_terms, route, route_structured
from engine.wiki_index import WikiIndex

VAULT = Path(__file__).resolve().parents[2]
HOME = Path.home()
GRAPHIFY_CLI = HOME / ".graphify/runtime/router/__main__.py"
SKILL_ROUTER_CLI = HOME / ".gemini/config/skills/skill-router/scripts/query_library.py"

EXPLICIT_CASES = [
    {"id": "exp-sw", "domain": "software", "requested": ["superpowers:writing-plans"]},
    {"id": "exp-dbg", "domain": "debugging", "requested": ["superpowers:systematic-debugging"]},
    {"id": "exp-re", "domain": "reverse-engineering", "requested": ["reverse-engineer-anything"]},
    {"id": "exp-mv", "domain": "music-vault", "requested": ["music-vault-workflow"]},
    {"id": "exp-mag", "domain": "magnitude", "requested": ["magnitude-subagent"]},
    {"id": "exp-anim", "domain": "animation", "requested": ["motionmaxxing"]},
    {"id": "exp-design", "domain": "design", "requested": ["impeccable"]},
    {"id": "exp-legacy", "domain": "legacy-catalog", "requested": ["animejs-animation"]},
    {"id": "exp-alias", "domain": "alias", "requested": ["visual-skills-video"]},
    {"id": "exp-multi", "domain": "multi-skill", "requested": ["ponytail", "superpowers:test-driven-development"]},
]

# Held-out realistic BVD workflow queries (including Carbon-migrated & general domains)
IMPLICIT_CASES = [
    {"id": "imp-dbg-it", "domain": "debugging", "query": "indagine causale malfunzionamenti regressione", "expected": ["systematic-debugging"]},
    {"id": "imp-plan-it", "domain": "architecture", "query": "piano di implementazione passaggio consegne", "expected": ["writing-plans"]},
    {"id": "imp-re-en", "domain": "reverse-engineering", "query": "reverse engineer native binary firmware electron", "expected": ["reverse-engineer-anything"]},
    {"id": "imp-graph-en", "domain": "architecture", "query": "structural codebase knowledge graph callers impact", "expected": ["graphify"]},
    {"id": "imp-mv-it", "domain": "music-vault", "query": "songwriting music vault palestra fabbrica", "expected": ["music-vault-workflow"]},
    {"id": "imp-mag-it", "domain": "magnitude", "query": "delega modello locale magnitude subagent", "expected": ["magnitude-subagent"]},
    {"id": "imp-anim-it", "domain": "animation", "query": "tipografia cinetica animazioni video motion", "expected": ["motionmaxxing", "remotion-captions"]},
    {"id": "imp-min-it", "domain": "software", "query": "modifica piu piccola senza over-engineering yagni", "expected": ["ponytail"]},
    {"id": "held-api", "domain": "backend", "query": "REST GraphQL API design versioning pagination", "expected": ["api-design-principles", "fastapi-pro", "backend-architect"]},
    {"id": "held-obs", "domain": "notes", "query": "Obsidian vault wikilinks callouts frontmatter notes", "expected": ["obsidian-markdown", "obsidian-cli"]},
    {"id": "held-cdp", "domain": "browser", "query": "Chrome DevTools debugging network requests LCP performance", "expected": ["chrome-devtools", "debug-optimize-lcp"]},
    {"id": "held-db", "domain": "database", "query": "database schema architecture indexing migrations SQL", "expected": ["database-architect"]},
]

NEGATIVE_CASES = [
    {"id": "neg-it-1", "query": "Spiega come un calendario segna gli anni bisestili."},
    {"id": "neg-it-2", "query": "Qual e la ricetta tradizionale della carbonara romana?"},
    {"id": "neg-nonsense", "query": "qxzrrv skglpx zzzqqq"},
]


def _score_ranking(got_names: list[str], expected_names: list[str], k: int = 5) -> dict:
    got = [normalized(g) for g in got_names[:k]]
    exp = {normalized(e) for e in expected_names}
    hits = [1 if g in exp else 0 for g in got]
    hit_rate = 1.0 if any(hits) else 0.0
    recall = (sum(hits) / len(exp)) if exp else 0.0
    precision = (sum(hits) / len(got)) if got else 0.0
    rr = next((1.0 / (i + 1) for i, h in enumerate(hits) if h), 0.0)
    dcg = sum(h / math.log2(i + 2) for i, h in enumerate(hits))
    idcg = sum(1.0 / math.log2(i + 2) for i in range(min(len(exp), k)))
    ndcg = (dcg / idcg) if idcg else 0.0
    return {
        "hit_rate": hit_rate,
        "recall": recall,
        "precision": precision,
        "mrr": rr,
        "ndcg": ndcg,
    }


def evaluate_wiki_mode(registry: Registry, wiki_dir: Path | None) -> dict:
    total_items = 0
    resolved_items = 0
    unambiguous_items = 0
    ambiguous_items = 0
    for case in EXPLICIT_CASES:
        reqs = case["requested"]
        total_items += len(reqs)
        res = route_structured(registry, wiki_dir, {"requested": reqs, "discover_additional": False})
        got_reqs = res.get("requested", [])
        if len(got_reqs) != len(reqs):
            continue
        for r in got_reqs:
            if r["status"] == "FOUND" and r.get("matches"):
                resolved_items += 1
                unambiguous_items += 1
            elif r["status"] == "AMBIGUOUS" and r.get("matches"):
                resolved_items += 1
                ambiguous_items += 1

    excl_res = route_structured(
        registry,
        wiki_dir,
        {"requested": ["ponytail"], "excluded": ["graphify"], "task": "structural codebase knowledge graph", "discover_additional": True},
    )
    exclusion_ok = all(normalized(r["name"]) != "graphify" for r in excl_res["recommendations"])

    t0 = time.perf_counter()
    scores = []
    for case in IMPLICIT_CASES:
        res = route(registry, wiki_dir, case["query"], limit=5)
        got = [r["name"] for r in res["recommendations"]]
        scores.append(_score_ranking(got, case["expected"], k=5))
    avg_ms = round(((time.perf_counter() - t0) / len(IMPLICIT_CASES)) * 1000.0, 2)

    abstain_hits = sum(
        1 for case in NEGATIVE_CASES
        if route(registry, wiki_dir, case["query"], limit=5)["recommendations"] == []
    )

    n = len(scores)
    return {
        "explicit_items_total": total_items,
        "explicit_item_recall": round(resolved_items / total_items, 4),
        "explicit_unambiguous_rate": round(unambiguous_items / total_items, 4),
        "explicit_ambiguity_rate": round(ambiguous_items / total_items, 4),
        "exclusion_respected": exclusion_ok,
        "hit_rate_at_5": round(sum(s["hit_rate"] for s in scores) / n, 4),
        "recall_at_5": round(sum(s["recall"] for s in scores) / n, 4),
        "precision_at_5": round(sum(s["precision"] for s in scores) / n, 4),
        "mrr": round(sum(s["mrr"] for s in scores) / n, 4),
        "ndcg_at_5": round(sum(s["ndcg"] for s in scores) / n, 4),
        "negative_abstention": f"{abstain_hits}/{len(NEGATIVE_CASES)}",
        "negative_abstention_rate": round(abstain_hits / len(NEGATIVE_CASES), 4),
        "avg_query_ms": avg_ms,
    }


def legacy_ranked_names(mode, data):
    if mode == "graphify":
        names = [item["skill_id"].rsplit("::", 1)[-1] for item in data["selected_skills"]]
    else:
        names = [item["name"] for item in data["tier1_local"] + data["tier2_awesome"]]
    return list(dict.fromkeys(normalized(name) for name in names))


def evaluate_legacy_cli(mode: str) -> dict:
    scores, failures, elapsed = [], [], []
    abstain_hits = 0
    for case in IMPLICIT_CASES + NEGATIVE_CASES:
        if mode == "graphify":
            command = [str(GRAPHIFY_CLI), case["query"], "--runtime", "antigravity",
                       "--no-load", "--detail", "brief", "--json"]
        else:
            command = [str(SKILL_ROUTER_CLI), case["query"], "--top", "5", "--json"]
        started = time.perf_counter()
        try:
            proc = subprocess.run([sys.executable, "-X", "utf8", "-B", *command], capture_output=True,
                                  text=True, encoding="utf-8", errors="replace", timeout=10, check=True)
            got = legacy_ranked_names(mode, json.loads(proc.stdout))
        except (subprocess.SubprocessError, OSError, ValueError, KeyError, TypeError) as exc:
            failures.append({"case": case["id"], "failure": type(exc).__name__})
            continue
        elapsed.append(time.perf_counter() - started)
        if case in NEGATIVE_CASES:
            abstain_hits += int(not got)
        else:
            scores.append(_score_ranking(got, case["expected"], k=5))
    avg_ms = round(1000 * sum(elapsed) / len(elapsed), 2) if elapsed else None
    if failures:
        return {"status": "INCOMPLETE", "failures": failures, "cases_completed": len(elapsed),
                "avg_query_ms": avg_ms}

    n = len(scores)
    return {
        "hit_rate_at_5": round(sum(s["hit_rate"] for s in scores) / n, 4),
        "recall_at_5": round(sum(s["recall"] for s in scores) / n, 4),
        "precision_at_5": round(sum(s["precision"] for s in scores) / n, 4),
        "mrr": round(sum(s["mrr"] for s in scores) / n, 4),
        "ndcg_at_5": round(sum(s["ndcg"] for s in scores) / n, 4),
        "negative_abstention": f"{abstain_hits}/{len(NEGATIVE_CASES)}",
        "negative_abstention_rate": round(abstain_hits / len(NEGATIVE_CASES), 4),
        "avg_query_ms": avg_ms,
    }


def evaluate_index(registry, vault):
    from contextlib import closing

    started = time.perf_counter()
    with closing(WikiIndex(vault, registry)) as index:
        index.ensure()
        open_ms = 1000 * (time.perf_counter() - started)
        counts = dict(tuple(row) for row in index.db.execute("SELECT kind, COUNT(*) FROM pages GROUP BY kind"))
        result = {"open_ms": round(open_ms, 2), "pages_by_kind": counts}
        for mode, carbon, graph in (
            ("wiki_content", False, False),
            ("with_carbon_projection", True, False),
            ("with_carbon_and_graph_projection", True, True),
        ):
            timings, cases = [], []
            for case in IMPLICIT_CASES + NEGATIVE_CASES:
                start = time.perf_counter()
                hits = index.search(_content_terms(case["query"]), 5, carbon=carbon, graph=graph)
                timings.append(1000 * (time.perf_counter() - start))
                ranked = [hit["name"] for hit in hits]
                metrics = (_score_ranking(ranked, case["expected"])
                           if "expected" in case else {"abstained": not ranked})
                cases.append({"id": case["id"], "ranked": ranked, **metrics})
            result[mode] = {
                "p50_ms": round(statistics.median(timings), 2),
                "p95_ms": round(statistics.quantiles(timings, n=20, method="inclusive")[-1], 2),
                "cases": cases,
            }
        return result


def main():
    import argparse

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, default=VAULT / "output/master-benchmark.json")
    args = parser.parse_args()
    reg = Registry(VAULT / "output/inventory.sqlite")
    try:
        wiki_dir = VAULT / "wiki/entities/capabilities"
        report = {
            "generated_at": datetime.now(timezone.utc).isoformat(),
            "cases": {
                "explicit_cases": len(EXPLICIT_CASES),
                "explicit_items": sum(len(c["requested"]) for c in EXPLICIT_CASES),
                "implicit_held_out": len(IMPLICIT_CASES),
                "negative": len(NEGATIVE_CASES),
            },
            "catalog_coverage": reg.catalog_coverage(),
            "full_index": evaluate_index(reg, VAULT),
            "comparison": {
                "graphify_router": evaluate_legacy_cli("graphify"),
                "skill_router": evaluate_legacy_cli("skill_router"),
                "inventory_only": evaluate_wiki_mode(reg, None),
                "wiki_augmented_carbon": evaluate_wiki_mode(reg, wiki_dir),
            },
        }
        args.output.write_text(json.dumps(report, indent=2), encoding="utf-8")
        print(json.dumps(report, indent=2))
    finally:
        reg.close()


if __name__ == "__main__":
    main()
