"""CLI entrypoint for Skill Gateway (Unified Plugin & Skill Registry)."""
from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path

VAULT = Path(os.environ.get("ACW_VAULT_ROOT") or os.environ.get("ACW_VAULT") or str(Path(__file__).resolve().parents[1])).resolve()
if str(VAULT) not in sys.path:
    sys.path.insert(0, str(VAULT))

from engine.skill_gateway import SkillGateway


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(description="Skill Gateway CLI")
    sub = p.add_subparsers(dest="cmd", required=True)

    sub.add_parser("sync", help="Force-refresh Unified Plugin & Skill Registry")

    sp = sub.add_parser("search-plugins", help="Search Unified Plugin Registry")
    sp.add_argument("query", nargs="?", default="")
    sp.add_argument("--provenance")
    sp.add_argument("--capability")
    sp.add_argument("--limit", type=int, default=10)

    pd = sub.add_parser("get-plugin-details", help="Get plugin details and optional instruction/resource")
    pd.add_argument("plugin_id")
    pd.add_argument("--include-instructions", action="store_true")
    pd.add_argument("--resource")

    ss = sub.add_parser("search-skills", help="Search Unified Skill Registry")
    ss.add_argument("query", nargs="?", default="")
    ss.add_argument("--plugin")
    ss.add_argument("--provenance")
    ss.add_argument("--domain")
    ss.add_argument("--trigger")
    ss.add_argument("--mcp-tool")
    ss.add_argument("--no-duplicates", action="store_true")
    ss.add_argument("--limit", type=int, default=10)

    sm = sub.add_parser("get-skill-metadata", help="Get compact metadata for a skill")
    sm.add_argument("identifier")

    ls = sub.add_parser("load-skill", help="Load a skill on-demand with dependencies and resources")
    ls.add_argument("identifier")
    ls.add_argument("--no-deps", action="store_true")
    ls.add_argument("--resource", action="append", default=[])

    gd = sub.add_parser("get-dependencies", help="Inspect Dependency Graph for a skill or plugin")
    gd.add_argument("identifier")
    gd.add_argument("--depth", type=int, default=2)

    args = p.parse_args(argv)
    gw = SkillGateway(VAULT)
    try:
        if args.cmd == "sync":
            out = gw.sync(force=True)
        elif args.cmd == "search-plugins":
            out = gw.search_plugins(args.query, provenance=args.provenance, capability=args.capability, limit=args.limit)
        elif args.cmd == "get-plugin-details":
            out = gw.get_plugin_details(args.plugin_id, include_instructions=args.include_instructions, resource_path=args.resource)
        elif args.cmd == "search-skills":
            out = gw.search_skills_unified(
                args.query,
                plugin=args.plugin,
                provenance=args.provenance,
                domain=args.domain,
                trigger=args.trigger,
                mcp_tool=args.mcp_tool,
                include_duplicates=not args.no_duplicates,
                limit=args.limit,
            )
        elif args.cmd == "get-skill-metadata":
            out = gw.get_skill_metadata(args.identifier)
        elif args.cmd == "load-skill":
            out = gw.load_skill(args.identifier, resolve_dependencies=not args.no_deps, include_resources=args.resource)
        elif args.cmd == "get-dependencies":
            out = gw.get_dependencies(args.identifier, depth=args.depth)
        else:
            return 2
        print(json.dumps(out, indent=2, ensure_ascii=False))
        return 0
    finally:
        gw.close()


if __name__ == "__main__":
    raise SystemExit(main())
