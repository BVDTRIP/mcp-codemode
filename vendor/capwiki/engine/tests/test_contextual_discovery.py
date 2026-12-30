import json
from pathlib import Path

import pytest

from engine.contextual_discovery import (
    TaskAnalysis,
    analyze_request,
    build_contextual_queries,
    build_subagent_skill_brief,
    check_subagent_coverage,
    is_trivial_task,
)
from engine.mcp_server import load_skill, plan_skill_discovery, search_skills


def test_analyze_request_extracts_domains_from_natural_language_without_inventing_stack():
    analysis = analyze_request(
        "Pianifica un redesign della CLI per agenti con output strutturato e test di integrazione",
        context="TypeScript Node.js",
    )
    assert "TypeScript" in analysis.stack
    assert "Node.js" in analysis.stack
    assert "Rust" not in analysis.stack
    assert "design" in analysis.phases
    assert "verify" in analysis.phases
    batches = build_contextual_queries(analysis, max_batches=3)
    assert len(batches) >= 2
    areas = {b["area"] for b in batches}
    assert "Documentation & Developer Experience" in areas or "Testing & Quality Assurance" in areas


def test_trivial_task_skips_capwiki_discovery():
    assert is_trivial_task("ciao") is True
    assert is_trivial_task("git status") is True
    assert is_trivial_task("Pianifica un audit di sicurezza OWASP") is False

    res = plan_skill_discovery("ciao")
    assert res.structuredContent["trivial_skipped"] is True
    assert res.structuredContent["competency_queries"] == []


def test_load_skill_resolves_bare_canonical_id_from_search_skills():
    # Regression test: search_skills returns bare canonicalId like 'skill::mcp-builder'
    res = load_skill("skill::mcp-builder", resolve_dependencies=False)
    assert res.isError is not True
    sc = res.structuredContent
    assert sc["status"] == "LOADED"
    assert sc["name"] == "mcp-builder"


def test_subagent_coverage_semantic_short_circuit_and_gap_queries():
    provided = [
        {
            "name": "mcp-builder",
            "canonical_id": "skill::mcp-builder",
            "state": "loaded",
            "description": "Create MCP server architecture, protocol tool contracts, and schema validation",
        },
        {
            "name": "agent-evaluation",
            "canonical_id": "skill::agent-evaluation",
            "state": "candidate",
            "description": "Behavioral testing and reliability evaluation for agents",
        },
    ]
    # Fully covered subagent -> skip_redundant_search = True
    brief_ok = build_subagent_skill_brief(
        role="MCP Architecture Audit",
        task_objective="Audit MCP server contracts",
        required_competencies=["mcp server architecture", "schema validation"],
        provided_skills=provided,
        stack=["Python", "FastMCP"],
    )
    assert brief_ok["coverage"]["is_fully_covered"] is True
    assert brief_ok["coverage"]["skip_redundant_search"] is True
    assert brief_ok["missing_competency_queries"] == []

    # Partially covered + unloaded candidate -> flags pending load + builds targeted query ONLY for missing
    brief_gap = build_subagent_skill_brief(
        role="Testing & CLI Reliability",
        task_objective="Test CLI output and agent reliability",
        required_competencies=[
            "mcp server architecture",
            "behavioral testing agent evaluation",
            "structured terminal cli discoverability",
        ],
        provided_skills=provided,
        stack=["TypeScript"],
    )
    cov = brief_gap["coverage"]
    assert "mcp server architecture" in cov["covered"]
    assert "behavioral testing agent evaluation" in cov["stale_or_unloaded"]
    assert "structured terminal cli discoverability" in cov["missing"]
    assert cov["needs_autonomous_search"] is True
    assert cov["needs_skill_load"] is True
    assert len(brief_gap["missing_competency_queries"]) == 1
    assert "cli" in brief_gap["missing_competency_queries"][0]["query"]


def test_plan_skill_discovery_end_to_end_three_subagents_and_six_sections():
    res = plan_skill_discovery(
        request="Design an MCP server in Python with an agent-friendly CLI and contract tests",
        context="CapWiki FastMCP Python TypeScript CLI",
        stack=["Python", "FastMCP", "pytest"],
        subagents={
            "MCP Architecture Audit": ["mcp server architecture", "schema validation"],
            "CLI Experience Design": ["agent cli design", "terminal structured output"],
            "Testing & Reliability": ["mcp contract testing", "regression pytest"],
        },
        auto_load_top=2,
        limit_per_domain=3,
    )
    assert res.isError is not True
    text = res.content[0].text
    for heading in (
        "### Task Understanding",
        "### Competency Mapping",
        "### Skill Discovery Results",
        "### Agent-to-Skill Assignment",
        "### Coverage & Gaps",
        "### Application Strategy",
    ):
        assert heading in text

    sc = res.structuredContent
    assert sc["trivial_skipped"] is False
    assert 2 <= len(sc["competency_queries"]) <= 3
    assert len(sc["loaded_skills"]) >= 1
    assert len(sc["subagent_assignments"]) == 3


def test_contextual_vs_naive_flat_query_benchmark():
    # Compare naive flat bag ('mcp server schema design cli docs typescript')
    # against structured multi-domain contextual retrieval
    naive = search_skills(
        query="mcp server schema design cli docs typescript",
        scope="plan",
    )
    naive_items = naive.structuredContent["run"]["items"]
    naive_domains = {it.get("matchedDomain") for it in naive_items if it.get("matchedDomain")}

    contextual = plan_skill_discovery(
        request="Design an MCP server schema, build an agent CLI with docs, and validate TypeScript contracts",
        context="TypeScript Node.js MCP",
        stack=["TypeScript", "MCP"],
        limit_per_domain=3,
    )
    ctx_items = contextual.structuredContent["discovery"]["items"]
    ctx_domains = {it.get("matchedDomain") for it in ctx_items if it.get("matchedDomain")}

    # Contextual multi-domain decomposition must cover more distinct competency domains
    # and yield higher multi-facet recall without duplicate items across groups
    ctx_ids = [it.get("canonicalId") or it["name"] for it in ctx_items]
    assert len(ctx_ids) == len(set(ctx_ids)), "Batch items must be deduplicated across domains"
    assert len(ctx_domains) >= len(naive_domains)
    assert len(contextual.structuredContent["competency_queries"]) >= 2


def _load_scenarios():
    path = Path(__file__).resolve().parents[2] / "eval" / "eval_contextual_scenarios.json"
    return json.loads(path.read_text(encoding="utf-8"))


@pytest.mark.parametrize("scenario", _load_scenarios(), ids=lambda s: s["id"])
def test_eight_realistic_scenarios_live_retrieval(scenario):
    analysis = TaskAnalysis(**scenario["analysis"])
    batches = build_contextual_queries(analysis, max_batches=3, default_limit=3)
    assert 1 <= len(batches) <= 3

    combined = " ".join(f"{q['area']} {q['context']} {q['query']}" for q in batches).lower()
    for term in scenario["expected_terms"]:
        assert term.lower() in combined
    for term in scenario["forbidden_terms"]:
        assert term.lower() not in combined

    # Execute real CapWiki batch search and verify zero hijack skills in results
    live = search_skills(scope="plan", queries=batches)
    items = live.structuredContent["run"]["items"]
    assert len(items) >= 1
    returned_names = {it["name"].lower() for it in items}
    for bad in scenario["forbidden_terms"]:
        assert bad.lower() not in returned_names
