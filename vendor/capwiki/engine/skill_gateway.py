"""Unified Plugin Registry, Skill Registry, Discovery, Dynamic Loader & Dependency Graph.

Responsibilities (strictly separated from MCP Gateway execution):
- Index installed plugins (manifests, instructions, rules, agents, MCP declarations, hooks, skills).
- Index standalone Cold skills (including nested sub-skills) + plugin skills with collision-free IDs.
- Build and query the Dependency Graph (mandatory deps, complementary, alternatives, incompatibilities,
  chained workflows, plugin ownership, required MCP tools, missing dependencies, cycle detection).
- Provide compact Unified Discovery (FTS5 Porter + semantic reranker + domain/trigger/plugin/provenance filters).
- Provide on-demand Dynamic Skill & Plugin Resource Loading without pre-loading bodies into LLM context.
"""
from __future__ import annotations

import hashlib
import json
import os
import re
import sqlite3
import threading
import time
from pathlib import Path
from typing import Any

import yaml

from engine.context_reranker import build_semantic_profile, classify_task_context, rerank_candidates
from engine.registry import configure_sqlite_connection, normalized
from engine.resource_safety import DEFAULT_MAX_RESOURCE_BYTES, check_resource_path_policy, is_cold_provenance, safe_read_resource
from engine.retrieval import load_workflows
from engine.source_policy_superpowers import excluded_identifier, excluded_link, excluded_path, excluded_record
from engine.subrouter_index import _read as read_subrouters_raw

MAX_LOAD_BYTES = DEFAULT_MAX_RESOURCE_BYTES
SYNC_TTL_SECONDS = 5.0
SKIP_DIRS = frozenset({".git", "node_modules", ".venv", "__pycache__", ".pytest_cache", "_migration_archive"})

MCP_TOOL_RE = re.compile(r"\bmcp_[a-zA-Z0-9_-]+\b")
SKILL_REF_RE = re.compile(
    r"(?:superpowers|impeccable-video|plugin|skill):([a-z0-9][a-z0-9_-]{1,62})",
    re.IGNORECASE,
)


def default_plugin_roots(home: Path | None = None) -> list[tuple[str, Path]]:
    h = home or Path.home()
    return [
        ("antigravity_plugins", h / ".gemini" / "config" / "plugins"),
        ("antigravity_builtin_plugins", h / ".gemini" / "antigravity" / "builtin" / "plugins"),
    ]


def default_skill_roots(home: Path | None = None) -> list[tuple[str, Path]]:
    h = home or Path.home()
    return [
        ("shared_warm", h / ".agents" / "skills"),
        ("antigravity_warm", h / ".gemini" / "config" / "skills"),
        ("antigravity_active", h / ".gemini" / "antigravity" / "skills"),
        ("antigravity_builtin", h / ".gemini" / "antigravity" / "builtin" / "skills"),
        ("cold", h / ".agents" / "cold-skills"),
    ]


def _as_str_list(val: Any) -> list[str]:
    if isinstance(val, str):
        return [s.strip() for s in re.split(r"[,;]", val) if s.strip()]
    if isinstance(val, list):
        out: list[str] = []
        for item in val:
            if isinstance(item, str) and item.strip():
                out.append(item.strip())
            elif isinstance(item, dict) and isinstance(item.get("name"), str):
                out.append(item["name"].strip())
        return out
    return []


def _strip_jsonc(raw_text: str) -> str:
    """Minimal JSONC comment & trailing-comma stripper for plugin.json files."""
    no_block = re.sub(r"/\*.*?\*/", "", raw_text, flags=re.DOTALL)
    lines = []
    for line in no_block.splitlines():
        # Strip // comments outside quotes
        in_str = False
        esc = False
        cut = len(line)
        for idx, ch in enumerate(line):
            if esc:
                esc = False
                continue
            if ch == "\\":
                esc = True
                continue
            if ch == '"':
                in_str = not in_str
            elif not in_str and line[idx : idx + 2] == "//":
                cut = idx
                break
        lines.append(line[:cut])
    cleaned = "\n".join(lines)
    return re.sub(r",\s*([}\]])", r"\1", cleaned)


def _read_json_safe(path: Path) -> dict[str, Any]:
    if not path.is_file():
        return {}
    try:
        text = path.read_text(encoding="utf-8-sig")
        return json.loads(text)
    except Exception:
        try:
            return json.loads(_strip_jsonc(path.read_text(encoding="utf-8-sig")))
        except Exception:
            return {}


def parse_skill_markdown(path: Path) -> dict[str, Any]:
    with path.open("rb") as fh:
        raw = fh.read(MAX_LOAD_BYTES)
    digest = hashlib.sha256(raw).hexdigest()
    text = raw.decode("utf-8-sig", errors="replace")
    lines = text.splitlines()
    fm: dict[str, Any] = {}
    body = text
    compliance = "STANDARD"
    if lines and lines[0].strip() == "---":
        try:
            end = next(i for i in range(1, len(lines)) if lines[i].strip() == "---")
            parsed = yaml.safe_load("\n".join(lines[1:end]))
            if isinstance(parsed, dict):
                fm = parsed
                body = "\n".join(lines[end + 1 :])
            else:
                compliance = "YAML_INVALID"
        except Exception:
            compliance = "YAML_INVALID"
    else:
        compliance = "YAML_MISSING"

    raw_name = fm.get("name")
    name = raw_name.strip() if isinstance(raw_name, str) and raw_name.strip() else path.parent.name
    desc_val = fm.get("description", "")
    description = desc_val.strip() if isinstance(desc_val, str) else ""
    if not description:
        # Fallback: first non-heading paragraph line
        for ln in body.splitlines():
            s = ln.strip()
            if s and not s.startswith("#") and not s.startswith("```"):
                description = s[:280]
                break

    version = str(fm.get("version") or fm.get("metadata", {}).get("version", "") if isinstance(fm.get("metadata"), dict) else fm.get("version") or "").strip()
    category = str(fm.get("category") or fm.get("domain") or "").strip()
    domain = str(fm.get("domain") or fm.get("scope") or category or "").strip()
    triggers = _as_str_list(fm.get("triggers") or fm.get("trigger") or fm.get("argument-hint"))
    if not triggers and description:
        for m in re.finditer(r"(?:use when|trigger on|triggers on|activate for)\s+([^.;\n]{5,120})", description, re.IGNORECASE):
            triggers.append(m.group(1).strip())

    deps = _as_str_list(fm.get("dependencies") or fm.get("requires") or fm.get("depends_on"))
    for m in SKILL_REF_RE.finditer(body):
        ref_slug = m.group(1).strip().lower()
        if ref_slug and ref_slug != normalized(name) and ref_slug not in deps:
            deps.append(ref_slug)

    complementary = _as_str_list(fm.get("complementary") or fm.get("related") or fm.get("related_skills"))
    alternatives = _as_str_list(fm.get("alternatives") or fm.get("replaces"))
    incompatibilities = _as_str_list(fm.get("incompatible_with") or fm.get("incompatibilities") or fm.get("conflicts"))

    mcp_tools = _as_str_list(fm.get("mcp_tools") or fm.get("required_mcp") or fm.get("tools"))
    for m in MCP_TOOL_RE.finditer(text):
        t = m.group(0)
        if t not in mcp_tools:
            mcp_tools.append(t)

    return {
        "name": name,
        "key": normalized(name),
        "description": description,
        "version": version,
        "category": category,
        "domain": domain,
        "triggers": triggers,
        "dependencies": deps,
        "complementary": complementary,
        "alternatives": alternatives,
        "incompatibilities": incompatibilities,
        "mcp_tools": mcp_tools,
        "digest": digest,
        "size": len(raw),
        "mtime_ns": path.stat().st_mtime_ns,
        "compliance": compliance,
    }


def _list_accessory_files(folder: Path, *, exclude_names: set[str] | None = None, limit: int = 200) -> list[str]:
    excl = exclude_names or {"SKILL.md"}
    files: list[str] = []
    try:
        base_resolved = folder.resolve()
    except OSError:
        return files
    for root, dirs, fnames in os.walk(folder, followlinks=False):
        root_p = Path(root)
        dirs[:] = sorted(
            d for d in dirs
            if d not in SKIP_DIRS
            and not d.startswith(".")
            and not (root_p / d).is_symlink()
            and not (root_p / d).is_junction()
        )
        for fn in sorted(fnames):
            if fn in excl:
                continue
            fp = root_p / fn
            if fp.is_symlink():
                continue
            try:
                if fp.resolve().is_relative_to(base_resolved):
                    rel_parts = fp.relative_to(folder).parts
                    if check_resource_path_policy(rel_parts) is not None:
                        continue
                    files.append(fp.relative_to(folder).as_posix())
                    if len(files) >= limit:
                        return files
            except OSError:
                continue
    return files


class SkillGateway:
    """Centralized Registry, Discovery, Dynamic Loader & Dependency Graph for Plugins and Skills."""

    def __init__(
        self,
        vault: Path | str,
        *,
        plugin_roots: list[tuple[str, Path]] | None = None,
        skill_roots: list[tuple[str, Path]] | None = None,
        db_path: Path | None = None,
    ):
        self.vault = Path(vault)
        self.output = self.vault / "output"
        self.output.mkdir(parents=True, exist_ok=True)
        self.db_path = db_path or (self.output / "skill_gateway.sqlite")
        self.plugin_roots = plugin_roots if plugin_roots is not None else default_plugin_roots()
        self.skill_roots = skill_roots if skill_roots is not None else default_skill_roots()
        self._lock = threading.RLock()
        self._last_sync_mono: float = 0.0
        self._last_sync_summary: dict[str, Any] | None = None
        self.db = configure_sqlite_connection(
            sqlite3.connect(self.db_path, timeout=30.0, check_same_thread=False)
        )
        self.db.row_factory = sqlite3.Row
        self._init_schema()

    def _init_schema(self) -> None:
        self.db.executescript("""
            CREATE TABLE IF NOT EXISTS gateway_state (
                k TEXT PRIMARY KEY,
                v TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS gateway_plugins (
                plugin_id TEXT PRIMARY KEY,
                dir_name TEXT NOT NULL,
                name TEXT NOT NULL,
                key TEXT NOT NULL,
                display_name TEXT NOT NULL,
                description TEXT NOT NULL,
                path TEXT NOT NULL UNIQUE,
                version TEXT NOT NULL,
                provenance TEXT NOT NULL,
                associated_skills_json TEXT NOT NULL,
                resources_json TEXT NOT NULL,
                instructions_json TEXT NOT NULL,
                exposed_features_json TEXT NOT NULL,
                dependencies_json TEXT NOT NULL,
                compatibility_json TEXT NOT NULL,
                mcp_servers_json TEXT NOT NULL,
                has_hooks INTEGER NOT NULL,
                disabled_default INTEGER NOT NULL,
                digest TEXT NOT NULL,
                mtime_ns INTEGER NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_gw_plugins_key ON gateway_plugins(key);
            CREATE INDEX IF NOT EXISTS idx_gw_plugins_dir ON gateway_plugins(dir_name);

            CREATE TABLE IF NOT EXISTS gateway_skills (
                skill_id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                key TEXT NOT NULL,
                description TEXT NOT NULL,
                path TEXT NOT NULL UNIQUE,
                skill_dir TEXT NOT NULL,
                provenance TEXT NOT NULL,
                plugin_id TEXT NOT NULL,
                plugin_dir TEXT NOT NULL,
                version TEXT NOT NULL,
                category TEXT NOT NULL,
                domain TEXT NOT NULL,
                triggers_json TEXT NOT NULL,
                dependencies_json TEXT NOT NULL,
                related_skills_json TEXT NOT NULL,
                mcp_tools_json TEXT NOT NULL,
                additional_files_json TEXT NOT NULL,
                availability TEXT NOT NULL,
                integrity_sha256 TEXT NOT NULL,
                compliance TEXT NOT NULL,
                size_bytes INTEGER NOT NULL,
                mtime_ns INTEGER NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_gw_skills_key ON gateway_skills(key);
            CREATE INDEX IF NOT EXISTS idx_gw_skills_plugin ON gateway_skills(plugin_dir);
            CREATE INDEX IF NOT EXISTS idx_gw_skills_prov ON gateway_skills(provenance);

            CREATE TABLE IF NOT EXISTS gateway_edges (
                source_id TEXT NOT NULL,
                target_ref TEXT NOT NULL,
                target_id TEXT NOT NULL,
                relation TEXT NOT NULL,
                origin TEXT NOT NULL,
                PRIMARY KEY (source_id, target_ref, relation)
            );
            CREATE INDEX IF NOT EXISTS idx_gw_edges_src ON gateway_edges(source_id);
            CREATE INDEX IF NOT EXISTS idx_gw_edges_tgt ON gateway_edges(target_id);

            CREATE VIRTUAL TABLE IF NOT EXISTS gateway_plugins_fts USING fts5(
                plugin_id UNINDEXED,
                name,
                description,
                capabilities,
                skills,
                tokenize = 'porter unicode61 remove_diacritics 2'
            );

            CREATE VIRTUAL TABLE IF NOT EXISTS gateway_skills_fts USING fts5(
                skill_id UNINDEXED,
                name,
                description,
                category_domain,
                triggers,
                mcp_tools,
                plugin_dir,
                tokenize = 'porter unicode61 remove_diacritics 2'
            );
        """)

    def close(self) -> None:
        with self._lock:
            self.db.close()

    def _authorized_bases(self) -> list[Path]:
        bases: list[Path] = []
        for _, root in list(self.plugin_roots) + list(self.skill_roots):
            try:
                if Path(root).exists():
                    bases.append(Path(root).resolve())
            except OSError:
                continue
        return bases

    def _compute_fingerprint(self) -> str:
        """Compute recursive NTFS-safe fingerprint across plugin roots, skill roots, and subrouters.json."""
        h = hashlib.sha256()
        manifest_names = frozenset({
            "SKILL.md", "plugin.json", "package.json", "gemini-extension.json",
            "hooks.json", "mcp_config.json", ".mcp.json", "mcp.json",
        })

        def _hash_tree(section: str, label: str, root: Path) -> None:
            h.update(f"{section}:{label}:".encode("utf-8"))
            if not root.is_dir():
                h.update(b"MISSING\n")
                return
            entries: list[str] = []
            for dirpath, dirnames, filenames in os.walk(root, followlinks=False):
                dirnames[:] = sorted(
                    d for d in dirnames
                    if d not in SKIP_DIRS
                    and not (Path(dirpath) / d).is_symlink()
                    and not (Path(dirpath) / d).is_junction()
                )
                for fn in sorted(filenames):
                    if fn not in manifest_names:
                        continue
                    fp = Path(dirpath) / fn
                    try:
                        st = fp.stat()
                        rel = fp.relative_to(root).as_posix()
                        entries.append(f"{rel}|{st.st_mtime_ns}|{st.st_size}")
                    except OSError:
                        continue
            h.update("\n".join(entries).encode("utf-8"))
            h.update(b"\n")

        for label, root in self.plugin_roots:
            _hash_tree("plugins", label, Path(root))
        for label, root in self.skill_roots:
            _hash_tree("skills", label, Path(root))
        for label, extra_file in (
            ("subrouters", self.output / "subrouters.json"),
            ("workflows_base", Path(__file__).resolve().parent / "workflows.json"),
            ("workflows_local", self.output / "workflows.local.json"),
        ):
            if extra_file.is_file():
                try:
                    st = extra_file.stat()
                    h.update(f"{label}:{st.st_mtime_ns}:{st.st_size}\n".encode("utf-8"))
                except OSError:
                    pass
        h.update(b"gateway-schema:v2\n")
        return h.hexdigest()

    def sync(self, *, force: bool = False, respect_ttl: bool = False) -> dict[str, Any]:
        """Synchronize Unified Plugin Registry, Unified Skill Registry, and Dependency Graph."""
        with self._lock:
            return self._sync_locked(force=force, respect_ttl=respect_ttl)

    def _sync_locked(self, *, force: bool = False, respect_ttl: bool = False) -> dict[str, Any]:
        now_mono = time.monotonic()
        if (
            not force
            and respect_ttl
            and self._last_sync_summary is not None
            and (now_mono - self._last_sync_mono) < SYNC_TTL_SECONDS
        ):
            return {**self._last_sync_summary, "refreshed": False}

        fp = self._compute_fingerprint()
        if not force:
            row = self.db.execute("SELECT v FROM gateway_state WHERE k='fingerprint'").fetchone()
            if row and row["v"] == fp:
                p_cnt = self.db.execute("SELECT COUNT(*) FROM gateway_plugins").fetchone()[0]
                s_cnt = self.db.execute("SELECT COUNT(*) FROM gateway_skills").fetchone()[0]
                e_cnt = self.db.execute("SELECT COUNT(*) FROM gateway_edges").fetchone()[0]
                summary = {
                    "refreshed": False,
                    "plugins_indexed": p_cnt,
                    "skills_indexed": s_cnt,
                    "edges_indexed": e_cnt,
                }
                self._last_sync_mono = time.monotonic()
                self._last_sync_summary = summary
                return summary

        plugin_rows: list[tuple] = []
        plugin_fts: list[tuple] = []
        skill_rows: list[tuple] = []
        skill_fts: list[tuple] = []
        raw_edges: list[tuple[str, str, str, str]] = []  # (source_id, target_ref, relation, origin)
        seen_skill_paths: set[str] = set()
        seen_skill_ids: set[str] = set()

        def unique_skill_id(candidate: str, fallback_path: Path) -> str:
            if candidate not in seen_skill_ids:
                seen_skill_ids.add(candidate)
                return candidate
            short_hash = hashlib.sha256(str(fallback_path).encode("utf-8")).hexdigest()[:8]
            alt = f"{candidate}#{short_hash}"
            seen_skill_ids.add(alt)
            return alt

        # 1. Scan Plugin Roots (never modify or duplicate plugins into standalone cold)
        for provenance, root in self.plugin_roots:
            proot = Path(root)
            if not proot.is_dir():
                continue
            for pdir in sorted(proot.iterdir(), key=lambda p: p.name.casefold()):
                if not pdir.is_dir() or pdir.name in SKIP_DIRS:
                    continue
                if excluded_identifier(f"plugin:{pdir.name}") or excluded_path(pdir) or excluded_link(pdir):
                    continue
                plugin_id = f"plugin::{provenance}/{pdir.name}"
                manifest = (
                    _read_json_safe(pdir / "plugin.json")
                    or _read_json_safe(pdir / ".antigravity-plugin" / "plugin.json")
                    or _read_json_safe(pdir / ".gemini-plugin" / "plugin.json")
                    or _read_json_safe(pdir / ".claude-plugin" / "plugin.json")
                    or _read_json_safe(pdir / ".codex-plugin" / "plugin.json")
                    or _read_json_safe(pdir / "gemini-extension.json")
                )
                pkg_json = _read_json_safe(pdir / "package.json")
                name = str(manifest.get("name") or pdir.name).strip()
                display_name = str(manifest.get("displayName") or name).strip()
                description = str(manifest.get("description") or pkg_json.get("description") or "").strip()
                version = str(manifest.get("version") or pkg_json.get("version") or "").strip()
                disabled_default = 1 if manifest.get("disabled") is True else 0

                # Discover plugin instructions, rules, agents, hooks, MCP servers
                rules = [r.relative_to(pdir).as_posix() for r in sorted((pdir / "rules").rglob("*.md"))] if (pdir / "rules").is_dir() else []
                instructions = list(rules)
                for doc_name in ("AGENTS.md", "GEMINI.md", "README.md"):
                    if (pdir / doc_name).is_file():
                        instructions.append(doc_name)
                agents = [a.relative_to(pdir).as_posix() for a in sorted((pdir / "agents").rglob("*.md"))] if (pdir / "agents").is_dir() else []
                has_hooks = 1 if ((pdir / "hooks.json").is_file() or (pdir / "hooks" / "hooks.json").is_file()) else 0

                mcp_servers: list[str] = []
                for mcp_rel in ("mcp_config.json", ".mcp.json", ".codex-plugin/mcp.json"):
                    mcp_data = _read_json_safe(pdir / mcp_rel)
                    srvs = mcp_data.get("mcpServers", mcp_data) if isinstance(mcp_data, dict) else {}
                    if isinstance(srvs, dict):
                        for sname in srvs.keys():
                            if isinstance(sname, str) and sname not in mcp_servers:
                                mcp_servers.append(sname)

                compatibility: list[str] = []
                if (pdir / "plugin.json").is_file() or (pdir / ".antigravity-plugin" / "plugin.json").is_file():
                    compatibility.append("antigravity")
                if (pdir / ".codex-plugin" / "plugin.json").is_file():
                    compatibility.append("codex")
                if (pdir / ".claude-plugin" / "plugin.json").is_file():
                    compatibility.append("claude-code")
                if (pdir / "gemini-extension.json").is_file():
                    compatibility.append("gemini-cli")
                if not compatibility:
                    compatibility.append("antigravity")

                pkg_deps = sorted((pkg_json.get("dependencies") or {}).keys()) if isinstance(pkg_json.get("dependencies"), dict) else []

                # Discover all skills inside this plugin (preserving plugin association)
                associated_skill_names: list[str] = []
                associated_skill_ids: list[str] = []
                seen_plugin_skill_keys: set[str] = set()
                alt_harness_dirs = frozenset({".openclaw", ".agents", ".codex", ".claude", ".cursor", ".opencode", "packaging"})
                candidate_smds = sorted(
                    pdir.rglob("SKILL.md"),
                    key=lambda p: (0 if p.relative_to(pdir).parts[:1] == ("skills",) else 1, p.as_posix()),
                )
                for smd in candidate_smds:
                    rel_parts = smd.relative_to(pdir).parts
                    if any(part in SKIP_DIRS for part in rel_parts):
                        continue
                    if any(part.startswith(".") or part.casefold() in alt_harness_dirs for part in rel_parts[:-1]):
                        continue
                    if excluded_link(smd) or excluded_path(smd):
                        continue
                    try:
                        real_smd = str(smd.resolve()).casefold()
                    except OSError:
                        continue
                    if real_smd in seen_skill_paths:
                        continue
                    seen_skill_paths.add(real_smd)

                    parsed = parse_skill_markdown(smd)
                    if excluded_record({"name": parsed["name"], "path": str(smd), "plugin": pdir.name}):
                        continue
                    if parsed["key"] in seen_plugin_skill_keys:
                        continue
                    seen_plugin_skill_keys.add(parsed["key"])
                    rel_dir = smd.parent.relative_to(pdir).as_posix()
                    if rel_dir.startswith("skills/") and rel_dir.count("/") == 1:
                        cand_id = f"skill::plugin:{pdir.name}/{parsed['key']}"
                    else:
                        slug_rel = rel_dir.replace("/", ":")
                        cand_id = f"skill::plugin:{pdir.name}/{slug_rel}"
                    sid = unique_skill_id(cand_id, smd)
                    associated_skill_names.append(parsed["name"])
                    associated_skill_ids.append(sid)

                    add_files = _list_accessory_files(smd.parent)
                    skill_prov = "builtin_plugin" if "builtin" in provenance else "plugin"
                    s_ver = parsed["version"] or version

                    skill_rows.append((
                        sid,
                        parsed["name"],
                        parsed["key"],
                        parsed["description"],
                        str(smd),
                        str(smd.parent),
                        skill_prov,
                        plugin_id,
                        pdir.name,
                        s_ver,
                        parsed["category"],
                        parsed["domain"],
                        json.dumps(parsed["triggers"]),
                        json.dumps(parsed["dependencies"]),
                        json.dumps(parsed["complementary"] + parsed["alternatives"]),
                        json.dumps(parsed["mcp_tools"]),
                        json.dumps(add_files),
                        "AVAILABLE",
                        parsed["digest"],
                        parsed["compliance"],
                        parsed["size"],
                        parsed["mtime_ns"],
                    ))
                    skill_fts.append((
                        sid,
                        parsed["name"],
                        parsed["description"],
                        f"{parsed['category']} {parsed['domain']}".strip(),
                        " ".join(parsed["triggers"]),
                        " ".join(parsed["mcp_tools"]),
                        pdir.name,
                    ))

                    # Edges for plugin skill
                    raw_edges.append((sid, plugin_id, "belongs_to_plugin", "manifest"))
                    for dep in parsed["dependencies"]:
                        raw_edges.append((sid, dep, "requires", "skill_frontmatter"))
                    for comp in parsed["complementary"]:
                        raw_edges.append((sid, comp, "complementary", "skill_frontmatter"))
                    for alt in parsed["alternatives"]:
                        raw_edges.append((sid, alt, "alternative", "skill_frontmatter"))
                    for inc in parsed["incompatibilities"]:
                        raw_edges.append((sid, inc, "incompatible", "skill_frontmatter"))
                    for tool in parsed["mcp_tools"]:
                        raw_edges.append((sid, f"mcp_tool::{tool}", "requires_mcp_tool", "skill_frontmatter"))
                    for srv in mcp_servers:
                        raw_edges.append((sid, f"mcp_server::{srv}", "plugin_mcp_server", "plugin_manifest"))

                if not description and associated_skill_names:
                    description = f"Plugin bundle '{display_name}' providing skills: {', '.join(associated_skill_names[:6])}."

                exposed_features: list[str] = []
                if associated_skill_ids:
                    exposed_features.append(f"skills:{len(associated_skill_ids)}")
                if rules:
                    exposed_features.append(f"rules:{len(rules)}")
                if agents:
                    exposed_features.append(f"agents:{len(agents)}")
                if mcp_servers:
                    exposed_features.append(f"mcp:{','.join(mcp_servers)}")
                if has_hooks:
                    exposed_features.append("hooks")

                resources_obj = {
                    "rules": rules,
                    "agents": agents,
                    "hooks": ["hooks.json"] if (pdir / "hooks.json").is_file() else (["hooks/hooks.json"] if (pdir / "hooks" / "hooks.json").is_file() else []),
                    "mcp_configs": [m for m in ("mcp_config.json", ".mcp.json", ".codex-plugin/mcp.json") if (pdir / m).is_file()],
                }
                deps_obj = {
                    "mcp_servers": mcp_servers,
                    "npm_dependencies": pkg_deps,
                }
                p_digest = hashlib.sha256(
                    json.dumps([plugin_id, version, associated_skill_ids, mcp_servers, rules], sort_keys=True).encode("utf-8")
                ).hexdigest()

                plugin_rows.append((
                    plugin_id,
                    pdir.name,
                    name,
                    normalized(name),
                    display_name,
                    description,
                    str(pdir),
                    version,
                    provenance,
                    json.dumps(associated_skill_names),
                    json.dumps(resources_obj),
                    json.dumps(instructions),
                    json.dumps(exposed_features),
                    json.dumps(deps_obj),
                    json.dumps(compatibility),
                    json.dumps(mcp_servers),
                    has_hooks,
                    disabled_default,
                    p_digest,
                    pdir.stat().st_mtime_ns,
                ))
                plugin_fts.append((
                    plugin_id,
                    f"{name} {display_name} {pdir.name}",
                    description,
                    " ".join(exposed_features + mcp_servers + agents),
                    " ".join(associated_skill_names),
                ))
                for srv in mcp_servers:
                    raw_edges.append((plugin_id, f"mcp_server::{srv}", "exposes_mcp_server", "plugin_manifest"))

        # 2. Scan Standalone Skill Roots (Cold + Built-in standalone) including nested sub-skills
        for provenance, root in self.skill_roots:
            sroot = Path(root)
            if not sroot.is_dir():
                continue
            for dirpath, dirnames, filenames in os.walk(sroot, followlinks=False):
                dirnames[:] = sorted(
                    d for d in dirnames
                    if d not in SKIP_DIRS and not (Path(dirpath) / d).is_symlink() and not (Path(dirpath) / d).is_junction()
                )
                if "SKILL.md" not in filenames:
                    continue
                smd = Path(dirpath) / "SKILL.md"
                if smd.is_symlink() or excluded_link(smd) or excluded_path(smd):
                    continue
                try:
                    real_smd = str(smd.resolve()).casefold()
                except OSError:
                    continue
                if real_smd in seen_skill_paths:
                    continue
                seen_skill_paths.add(real_smd)

                try:
                    parsed = parse_skill_markdown(smd)
                except OSError:
                    continue
                if excluded_record({"name": parsed["name"], "path": str(smd), "plugin": ""}):
                    continue

                rel_dir = smd.parent.relative_to(sroot).as_posix()
                if "/" not in rel_dir:
                    cand_id = f"skill::{provenance}/{parsed['key']}"
                else:
                    cand_id = f"skill::{provenance}/{rel_dir}"
                sid = unique_skill_id(cand_id, smd)
                add_files = _list_accessory_files(smd.parent)

                skill_rows.append((
                    sid,
                    parsed["name"],
                    parsed["key"],
                    parsed["description"],
                    str(smd),
                    str(smd.parent),
                    provenance,
                    "",
                    "",
                    parsed["version"],
                    parsed["category"],
                    parsed["domain"],
                    json.dumps(parsed["triggers"]),
                    json.dumps(parsed["dependencies"]),
                    json.dumps(parsed["complementary"] + parsed["alternatives"]),
                    json.dumps(parsed["mcp_tools"]),
                    json.dumps(add_files),
                    "AVAILABLE",
                    parsed["digest"],
                    parsed["compliance"],
                    parsed["size"],
                    parsed["mtime_ns"],
                ))
                skill_fts.append((
                    sid,
                    parsed["name"],
                    parsed["description"],
                    f"{parsed['category']} {parsed['domain']}".strip(),
                    " ".join(parsed["triggers"]),
                    " ".join(parsed["mcp_tools"]),
                    "",
                ))
                for dep in parsed["dependencies"]:
                    raw_edges.append((sid, dep, "requires", "skill_frontmatter"))
                for comp in parsed["complementary"]:
                    raw_edges.append((sid, comp, "complementary", "skill_frontmatter"))
                for alt in parsed["alternatives"]:
                    raw_edges.append((sid, alt, "alternative", "skill_frontmatter"))
                for inc in parsed["incompatibilities"]:
                    raw_edges.append((sid, inc, "incompatible", "skill_frontmatter"))
                for tool in parsed["mcp_tools"]:
                    raw_edges.append((sid, f"mcp_tool::{tool}", "requires_mcp_tool", "skill_frontmatter"))

        # Deduplicate exact (key, integrity_sha256) mirrors, keeping highest-priority provenance
        _prov_rank = {"plugin": 0, "builtin_plugin": 1, "antigravity_builtin": 2, "cold": 3}
        dedup_skills: dict[tuple[str, str], tuple[tuple[int, int, str], tuple, tuple]] = {}
        for srow, frow in zip(skill_rows, skill_fts):
            # srow: (0:skill_id, 1:name, 2:key, ..., 4:path, ..., 6:provenance, ..., 18:integrity_sha256, ...)
            dk = (srow[2], srow[18])
            rank = (_prov_rank.get(srow[6], 9), len(srow[4]), srow[4].casefold())
            prev = dedup_skills.get(dk)
            if prev is None or rank < prev[0]:
                dedup_skills[dk] = (rank, srow, frow)
        kept_skill_ids = {v[1][0] for v in dedup_skills.values()}
        skill_rows = [v[1] for v in dedup_skills.values()]
        skill_fts = [v[2] for v in dedup_skills.values()]
        raw_edges = [e for e in raw_edges if e[0] in kept_skill_ids or e[0].startswith("plugin::")]

        def _extract_canonical_key(raw_id: str) -> str:
            text = str(raw_id or "").strip()
            if not text:
                return ""
            text = text.rsplit("::", 1)[-1]
            text = text.rsplit("/", 1)[-1]
            text = text.split("@", 1)[0]
            return normalized(text)

        # 3. Enrich Dependency Graph with workflows.json (chained workflows) and subrouters.json (complementary families)
        key_to_ids: dict[str, list[str]] = {}
        id_set: set[str] = set()
        for row in skill_rows:
            sid, _, skey = row[0], row[1], row[2]
            id_set.add(sid)
            key_to_ids.setdefault(skey, []).append(sid)
        for prow in plugin_rows:
            id_set.add(prow[0])

        for wf in load_workflows(vault=self.vault):
            steps = [
                (s.get("skill_name", "") if isinstance(s, dict) else str(s))
                for s in wf.get("steps", [])
                if (s.get("skill_name") if isinstance(s, dict) else str(s).strip())
            ]
            for a, b in zip(steps, steps[1:]):
                for src_sid in key_to_ids.get(normalized(a), []):
                    raw_edges.append((src_sid, b, "workflow_next", f"workflow:{wf.get('id', 'chain')}"))

        subrouters_file = self.output / "subrouters.json"
        if subrouters_file.is_file():
            sr_data = read_subrouters_raw(subrouters_file)
            for router in sr_data.get("subrouters", []):
                parent_slug = _extract_canonical_key(str(router.get("parent_id", "")))
                for child in router.get("children", []):
                    child_slug = _extract_canonical_key(str(child.get("canonical_id", "")))
                    if parent_slug and child_slug and parent_slug != child_slug:
                        for pid in key_to_ids.get(parent_slug, []):
                            raw_edges.append((pid, child_slug, "complementary", f"subrouter:{router.get('id', '')}"))

        # Resolve edge target_ref -> canonical target_id (skip dangling complementary edges)
        resolved_edges: list[tuple[str, str, str, str, str]] = []
        seen_edges: set[tuple[str, str, str]] = set()
        for src_id, tgt_ref, rel, origin in raw_edges:
            norm_ref = tgt_ref if tgt_ref in id_set or tgt_ref.startswith(("mcp_tool::", "mcp_server::")) else _extract_canonical_key(tgt_ref)
            if not norm_ref:
                continue
            ekey = (src_id, norm_ref, rel)
            if ekey in seen_edges:
                continue
            seen_edges.add(ekey)
            if tgt_ref in id_set or tgt_ref.startswith(("mcp_tool::", "mcp_server::")):
                tgt_id = tgt_ref
            else:
                cands = key_to_ids.get(norm_ref, [])
                # Prefer same-plugin skill if source belongs to a plugin
                tgt_id = cands[0] if cands else ""
                if len(cands) > 1 and src_id.startswith("skill::plugin:"):
                    p_prefix = src_id.split("/", 1)[0] + "/"
                    same_p = [c for c in cands if c.startswith(p_prefix)]
                    if same_p:
                        tgt_id = same_p[0]
            if rel == "complementary" and not tgt_id:
                continue
            resolved_edges.append((src_id, norm_ref, tgt_id, rel, origin))

        with self.db:
            self.db.execute("BEGIN IMMEDIATE")
            self.db.execute("DELETE FROM gateway_plugins")
            self.db.execute("DELETE FROM gateway_skills")
            self.db.execute("DELETE FROM gateway_edges")
            self.db.execute("DELETE FROM gateway_plugins_fts")
            self.db.execute("DELETE FROM gateway_skills_fts")

            self.db.executemany(
                "INSERT INTO gateway_plugins VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                plugin_rows,
            )
            self.db.executemany(
                "INSERT INTO gateway_skills VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                skill_rows,
            )
            self.db.executemany(
                "INSERT INTO gateway_edges VALUES (?,?,?,?,?)",
                resolved_edges,
            )
            self.db.executemany(
                "INSERT INTO gateway_plugins_fts VALUES (?,?,?,?,?)",
                plugin_fts,
            )
            self.db.executemany(
                "INSERT INTO gateway_skills_fts VALUES (?,?,?,?,?,?,?)",
                skill_fts,
            )
            self.db.execute(
                "INSERT OR REPLACE INTO gateway_state(k, v) VALUES ('fingerprint', ?)",
                (fp,),
            )

        summary = {
            "refreshed": True,
            "plugins_indexed": len(plugin_rows),
            "skills_indexed": len(skill_rows),
            "edges_indexed": len(resolved_edges),
        }
        self._last_sync_mono = time.monotonic()
        self._last_sync_summary = summary
        return summary

    @staticmethod
    def _fts_tokens(query: str) -> list[str]:
        out: list[str] = []
        seen: set[str] = set()
        for tok in re.findall(r"[a-z0-9]+", (query or "").casefold()):
            if len(tok) >= 2 and tok not in seen:
                seen.add(tok)
                out.append(tok)
        return out

    def search_plugins(
        self,
        query: str = "",
        *,
        provenance: str | None = None,
        capability: str | None = None,
        limit: int = 10,
    ) -> dict[str, Any]:
        """Compact Unified Plugin Discovery (never leaks full rule/skill bodies)."""
        with self._lock:
            return self._search_plugins_locked(
                query=query,
                provenance=provenance,
                capability=capability,
                limit=limit,
            )

    def _search_plugins_locked(
        self,
        query: str = "",
        *,
        provenance: str | None = None,
        capability: str | None = None,
        limit: int = 10,
    ) -> dict[str, Any]:
        self.sync(respect_ttl=True)
        eff_limit = max(1, min(int(limit or 10), 100))
        tokens = self._fts_tokens(query.strip())

        rows: list[sqlite3.Row] = []
        if tokens:
            expr = " OR ".join(f'"{t}"' for t in tokens)
            sql = """
                SELECT p.*, bm25(gateway_plugins_fts, 0, 5.0, 2.0, 2.5, 3.0) AS score
                FROM gateway_plugins_fts f
                JOIN gateway_plugins p ON p.plugin_id = f.plugin_id
                WHERE gateway_plugins_fts MATCH ?
            """
            params: list[Any] = [expr]
            if provenance:
                sql += " AND p.provenance = ?"
                params.append(provenance)
            if capability:
                c_like = f"%{capability.strip().casefold()}%"
                sql += " AND (LOWER(p.exposed_features_json) LIKE ? OR LOWER(p.associated_skills_json) LIKE ?)"
                params.extend([c_like, c_like])
            sql += " ORDER BY score, p.name LIMIT ?"
            params.append(eff_limit)
            rows = self.db.execute(sql, params).fetchall()

        if not rows and not (tokens and capability):
            sql = "SELECT p.*, 0.0 AS score FROM gateway_plugins p WHERE 1=1"
            params = []
            if query.strip():
                q_like = f"%{query.strip().casefold()}%"
                sql += " AND (LOWER(p.name) LIKE ? OR LOWER(p.dir_name) LIKE ? OR LOWER(p.description) LIKE ?)"
                params.extend([q_like, q_like, q_like])
            if provenance:
                sql += " AND p.provenance = ?"
                params.append(provenance)
            if capability:
                c_like = f"%{capability.strip().casefold()}%"
                sql += " AND (LOWER(p.exposed_features_json) LIKE ? OR LOWER(p.associated_skills_json) LIKE ?)"
                params.extend([c_like, c_like])
            sql += " ORDER BY p.name LIMIT ?"
            params.append(eff_limit)
            rows = self.db.execute(sql, params).fetchall()

        plugins = [
            {
                "plugin_id": r["plugin_id"],
                "dir": r["dir_name"],
                "name": r["name"],
                "display_name": r["display_name"],
                "description": r["description"][:280],
                "version": r["version"],
                "provenance": r["provenance"],
                "associated_skills": json.loads(r["associated_skills_json"]),
                "exposed_features": json.loads(r["exposed_features_json"]),
                "mcp_servers": json.loads(r["mcp_servers_json"]),
                "compatibility": json.loads(r["compatibility_json"]),
                "disabled_default": bool(r["disabled_default"]),
            }
            for r in rows
        ]
        return {
            "count": len(plugins),
            "plugins": plugins,
        }

    def get_plugin_details(
        self,
        plugin_id: str,
        *,
        include_instructions: bool = False,
        resource_path: str | None = None,
    ) -> dict[str, Any]:
        """Retrieve complete structured metadata for a plugin and optionally load one specific instruction/resource file."""
        with self._lock:
            return self._get_plugin_details_locked(
                plugin_id,
                include_instructions=include_instructions,
                resource_path=resource_path,
            )

    def _get_plugin_details_locked(
        self,
        plugin_id: str,
        *,
        include_instructions: bool = False,
        resource_path: str | None = None,
    ) -> dict[str, Any]:
        self.sync(respect_ttl=True)
        ident = (plugin_id or "").strip()
        row = self.db.execute(
            "SELECT * FROM gateway_plugins WHERE plugin_id = ? OR dir_name = ? OR key = ? ORDER BY provenance LIMIT 1",
            (ident, ident, normalized(ident)),
        ).fetchone()
        if not row:
            return {"status": "NOT_FOUND", "requested": plugin_id}

        skills = [
            {
                "skill_id": s["skill_id"],
                "name": s["name"],
                "description": s["description"][:220],
                "version": s["version"],
                "triggers": json.loads(s["triggers_json"])[:5],
            }
            for s in self.db.execute(
                "SELECT skill_id, name, description, version, triggers_json FROM gateway_skills WHERE plugin_id = ? ORDER BY name",
                (row["plugin_id"],),
            ).fetchall()
        ]

        plugin_dir = Path(row["path"])
        payload: dict[str, Any] = {
            "status": "FOUND",
            "plugin": {
                "plugin_id": row["plugin_id"],
                "dir": row["dir_name"],
                "name": row["name"],
                "display_name": row["display_name"],
                "description": row["description"],
                "original_path": row["path"],
                "version": row["version"],
                "provenance": row["provenance"],
                "associated_skills": skills,
                "resources": json.loads(row["resources_json"]),
                "instruction_files": json.loads(row["instructions_json"]),
                "exposed_features": json.loads(row["exposed_features_json"]),
                "dependencies": json.loads(row["dependencies_json"]),
                "compatibility": json.loads(row["compatibility_json"]),
                "mcp_servers": json.loads(row["mcp_servers_json"]),
                "has_hooks": bool(row["has_hooks"]),
                "customization_link": f"customization://{row['dir_name']}",
            },
        }

        if include_instructions or resource_path:
            authorized = self._authorized_bases()
            try:
                resolved_plugin_dir = plugin_dir.resolve()
            except OSError:
                return {"status": "UNREADABLE", "plugin_id": row["plugin_id"]}
            if not authorized or not any(resolved_plugin_dir.is_relative_to(b) for b in authorized):
                return {"status": "OUTSIDE_AUTHORIZED_ROOTS", "plugin_id": row["plugin_id"]}
            instructions_list = json.loads(row["instructions_json"])
            rel_target = (resource_path or (instructions_list[0] if instructions_list else "")).strip().replace("\\", "/")
            if rel_target:
                read_res = safe_read_resource(resolved_plugin_dir, rel_target, max_bytes=MAX_LOAD_BYTES)
                if read_res.ok:
                    payload["loaded_resource"] = {
                        "path": read_res.normalized_path,
                        "bytes": read_res.bytes_read,
                        "content": read_res.text,
                    }
                else:
                    payload["loaded_resource"] = {"path": rel_target, "error": read_res.error}

        return payload

    def search_skills_unified(
        self,
        query: str = "",
        *,
        plugin: str | None = None,
        provenance: str | None = None,
        domain: str | None = None,
        trigger: str | None = None,
        mcp_tool: str | None = None,
        include_duplicates: bool = True,
        limit: int = 10,
    ) -> dict[str, Any]:
        """Compact Unified Skill Discovery across Cold standalone skills and Plugin skills (FTS5 + Semantic Reranker)."""
        with self._lock:
            return self._search_skills_unified_locked(
                query=query,
                plugin=plugin,
                provenance=provenance,
                domain=domain,
                trigger=trigger,
                mcp_tool=mcp_tool,
                include_duplicates=include_duplicates,
                limit=limit,
            )

    def _search_skills_unified_locked(
        self,
        query: str = "",
        *,
        plugin: str | None = None,
        provenance: str | None = None,
        domain: str | None = None,
        trigger: str | None = None,
        mcp_tool: str | None = None,
        include_duplicates: bool = True,
        limit: int = 10,
    ) -> dict[str, Any]:
        self.sync(respect_ttl=True)
        eff_limit = max(1, min(int(limit or 10), 100))
        task_ctx = classify_task_context(query or "", context=domain or "")
        raw_tokens = self._fts_tokens(" ".join(filter(None, [query, domain, trigger, mcp_tool])))
        expanded_tokens = self._fts_tokens(" ".join(task_ctx.expanded_terms[:12])) if query.strip() else []
        all_tokens = list(dict.fromkeys(raw_tokens + expanded_tokens))

        where_clauses = ["1=1"]
        filter_params: list[Any] = []
        if plugin:
            where_clauses.append("(LOWER(s.plugin_dir) = ? OR LOWER(s.plugin_id) = ?)")
            filter_params.extend([plugin.strip().casefold(), plugin.strip().casefold()])
        if provenance:
            where_clauses.append("LOWER(s.provenance) = ?")
            filter_params.append(provenance.strip().casefold())
        if domain:
            d_like = f"%{domain.strip().casefold()}%"
            where_clauses.append("(LOWER(s.domain) LIKE ? OR LOWER(s.category) LIKE ? OR LOWER(s.description) LIKE ?)")
            filter_params.extend([d_like, d_like, d_like])
        if trigger:
            t_like = f"%{trigger.strip().casefold()}%"
            where_clauses.append("(LOWER(s.triggers_json) LIKE ? OR LOWER(s.description) LIKE ?)")
            filter_params.extend([t_like, t_like])
        if mcp_tool:
            m_like = f"%{mcp_tool.strip().casefold()}%"
            where_clauses.append("LOWER(s.mcp_tools_json) LIKE ?")
            filter_params.append(m_like)
        where_sql = " AND ".join(where_clauses)

        candidates_rows: list[sqlite3.Row] = []
        if all_tokens:
            expr = " OR ".join(f'"{t}"' for t in all_tokens)
            sql = f"""
                SELECT s.*, bm25(gateway_skills_fts, 0, 5.0, 2.0, 2.5, 3.0, 2.0, 1.5) AS bm25_score
                FROM gateway_skills_fts f
                JOIN gateway_skills s ON s.skill_id = f.skill_id
                WHERE gateway_skills_fts MATCH ? AND {where_sql}
                ORDER BY bm25_score, s.name
                LIMIT ?
            """
            candidates_rows = self.db.execute(sql, [expr, *filter_params, max(eff_limit * 4, 40)]).fetchall()

        if not candidates_rows:
            sql = f"SELECT s.*, 0.0 AS bm25_score FROM gateway_skills s WHERE {where_sql}"
            params = list(filter_params)
            if query.strip():
                q_like = f"%{query.strip().casefold()}%"
                sql += " AND (LOWER(s.name) LIKE ? OR LOWER(s.description) LIKE ? OR LOWER(s.triggers_json) LIKE ?)"
                params.extend([q_like, q_like, q_like])
            sql += " ORDER BY s.name LIMIT ?"
            params.append(max(eff_limit * 2, 20))
            candidates_rows = self.db.execute(sql, params).fetchall()

        # Semantic reranking with domain/intent modality awareness while keeping each skill_id distinct
        by_id: dict[str, sqlite3.Row] = {r["skill_id"]: r for r in candidates_rows}
        if query.strip() and candidates_rows:
            rerank_inputs = [
                {
                    "canonical_id": r["skill_id"],
                    "name": r["name"],
                    "display_name": r["name"],
                    "score": float(r["bm25_score"]),
                    "is_active_in_prompt": r["provenance"] in {"plugin", "builtin_plugin", "antigravity_builtin"},
                    "client_tier": 1 if r["provenance"] in {"plugin", "builtin_plugin"} else 3,
                    "semantic_profile": build_semantic_profile(
                        name=r["name"],
                        summary=f"{r['description']} {r['category']} {r['domain']}".strip(),
                    ),
                }
                for r in candidates_rows
            ]
            reranked = rerank_candidates(task_ctx, rerank_inputs)
            ordered_ids = [item["canonical_id"] for item in reranked]
            reason_by_id = {item["canonical_id"]: item.get("reason") or "" for item in reranked}
        else:
            ordered_ids = [r["skill_id"] for r in candidates_rows]
            reason_by_id = {}

        if not include_duplicates:
            dedup_ids: list[str] = []
            seen_keys: set[str] = set()
            for sid in ordered_ids:
                skey = by_id[sid]["key"]
                if skey not in seen_keys:
                    seen_keys.add(skey)
                    dedup_ids.append(sid)
            ordered_ids = dedup_ids

        selected_ids = ordered_ids[:eff_limit]
        skills_out: list[dict[str, Any]] = []
        keys_in_page: set[str] = set()
        for sid in selected_ids:
            r = by_id[sid]
            keys_in_page.add(r["key"])
            skills_out.append({
                "skill_id": r["skill_id"],
                "name": r["name"],
                "description": r["description"][:260],
                "provenance": r["provenance"],
                "plugin": r["plugin_dir"] or None,
                "version": r["version"],
                "category": r["category"],
                "domain": r["domain"],
                "triggers": json.loads(r["triggers_json"])[:5],
                "dependencies": json.loads(r["dependencies_json"])[:6],
                "related_skills": json.loads(r["related_skills_json"])[:6],
                "required_mcp_tools": json.loads(r["mcp_tools_json"])[:6],
                "availability": r["availability"],
                "reason": reason_by_id.get(sid, ""),
            })

        # Report duplicate/multi-version variants for any matched skill keys
        duplicates: list[dict[str, Any]] = []
        if keys_in_page:
            placeholders = ",".join("?" for _ in keys_in_page)
            dup_rows = self.db.execute(
                f"SELECT key, name, skill_id, provenance, plugin_dir, version, integrity_sha256 "
                f"FROM gateway_skills WHERE key IN ({placeholders}) ORDER BY key, skill_id",
                tuple(keys_in_page),
            ).fetchall()
            grouped: dict[str, list[sqlite3.Row]] = {}
            for dr in dup_rows:
                grouped.setdefault(dr["key"], []).append(dr)
            for k, grp in sorted(grouped.items()):
                if len(grp) > 1:
                    duplicates.append({
                        "name": grp[0]["name"],
                        "count": len(grp),
                        "content_diverged": len({g["integrity_sha256"] for g in grp}) > 1,
                        "variants": [
                            {
                                "skill_id": g["skill_id"],
                                "provenance": g["provenance"],
                                "plugin": g["plugin_dir"] or None,
                                "version": g["version"],
                            }
                            for g in grp
                        ],
                    })

        return {
            "count": len(skills_out),
            "skills": skills_out,
            "duplicates": duplicates,
        }

    def _resolve_skill_row(self, identifier: str) -> tuple[sqlite3.Row | None, list[sqlite3.Row]]:
        ident = (identifier or "").strip()
        if not ident:
            return None, []
        exact = self.db.execute("SELECT * FROM gateway_skills WHERE skill_id = ?", (ident,)).fetchone()
        if exact:
            return exact, [exact]
        # Support canonical Registry/WikiIndex format: skill::<source>/<name> (or skill::plugin:<dir>/<slug>)
        if ident.startswith("skill::") and "/" in ident:
            _, _, rest = ident.partition("skill::")
            src_part, _, name_part = rest.partition("/")
            slug = normalized(name_part.rsplit("/", 1)[-1])
            if src_part.startswith("plugin:"):
                pdir = src_part.removeprefix("plugin:").strip().casefold()
                rows = self.db.execute(
                    "SELECT * FROM gateway_skills WHERE LOWER(plugin_dir) = ? AND key = ? ORDER BY skill_id",
                    (pdir, slug),
                ).fetchall()
                if rows:
                    return rows[0], rows
            else:
                rows = self.db.execute(
                    "SELECT * FROM gateway_skills WHERE key = ? ORDER BY "
                    "CASE WHEN LOWER(provenance) = ? THEN 0 WHEN provenance = 'plugin' THEN 1 WHEN provenance = 'cold' THEN 2 ELSE 3 END, skill_id",
                    (slug, src_part.strip().casefold()),
                ).fetchall()
                if rows:
                    return rows[0], rows
        # Support bare canonical WikiIndex format: skill::<name> (without slash)
        if ident.startswith("skill::") and "/" not in ident:
            bare_slug = normalized(ident.removeprefix("skill::"))
            if bare_slug:
                rows = self.db.execute(
                    "SELECT * FROM gateway_skills WHERE key = ? ORDER BY "
                    "CASE provenance WHEN 'shared_warm' THEN 0 WHEN 'antigravity_warm' THEN 1 "
                    "WHEN 'antigravity_active' THEN 2 WHEN 'antigravity_builtin' THEN 3 "
                    "WHEN 'plugin' THEN 4 WHEN 'cold' THEN 5 ELSE 6 END, skill_id",
                    (bare_slug,),
                ).fetchall()
                if rows:
                    return rows[0], rows
        # Support plugin:skill shorthand (e.g. obsidian:json-canvas)
        if ":" in ident and "::" not in ident:
            p_part, _, s_part = ident.partition(":")
            rows = self.db.execute(
                "SELECT * FROM gateway_skills WHERE LOWER(plugin_dir) = ? AND key = ? ORDER BY skill_id",
                (p_part.strip().casefold(), normalized(s_part)),
            ).fetchall()
            if rows:
                return rows[0], rows
        rows = self.db.execute(
            "SELECT * FROM gateway_skills WHERE key = ? ORDER BY CASE provenance WHEN 'plugin' THEN 0 WHEN 'cold' THEN 1 ELSE 2 END, skill_id",
            (normalized(ident),),
        ).fetchall()
        return (rows[0] if rows else None), rows

    def resolve_skill(self, identifier: str) -> dict[str, Any] | None:
        """Resolve any supported skill identifier to a normalized match dict."""
        with self._lock:
            self.sync(respect_ttl=True)
            row, _ = self._resolve_skill_row(identifier)
            if not row:
                return None
            return {
                "name": row["name"],
                "key": row["key"],
                "description": row["description"],
                "source": row["provenance"],
                "plugin": row["plugin_dir"] or "",
                "version": row["version"],
                "path": row["path"],
                "digest": row["integrity_sha256"],
                "canonical_id": row["skill_id"],
            }

    def get_skill_metadata(self, identifier: str) -> dict[str, Any]:
        """Return full indexed metadata for a skill without loading its SKILL.md body into context."""
        with self._lock:
            return self._get_skill_metadata_locked(identifier)

    def _get_skill_metadata_locked(self, identifier: str) -> dict[str, Any]:
        self.sync(respect_ttl=True)
        row, variants = self._resolve_skill_row(identifier)
        if not row:
            return {"status": "NOT_FOUND", "requested": identifier}

        path_obj = Path(row["path"])
        exists_now = path_obj.is_file()
        integrity_ok = False
        if exists_now:
            try:
                integrity_ok = hashlib.sha256(path_obj.read_bytes()).hexdigest() == row["integrity_sha256"]
            except OSError:
                integrity_ok = False

        return {
            "status": "FOUND",
            "ambiguous_variants": [v["skill_id"] for v in variants] if len(variants) > 1 else [],
            "skill": {
                "skill_id": row["skill_id"],
                "name": row["name"],
                "description": row["description"],
                "original_path": row["path"],
                "provenance": row["provenance"],
                "plugin_id": row["plugin_id"] or None,
                "plugin": row["plugin_dir"] or None,
                "version": row["version"],
                "category": row["category"],
                "domain": row["domain"],
                "triggers": json.loads(row["triggers_json"]),
                "dependencies": json.loads(row["dependencies_json"]),
                "related_skills": json.loads(row["related_skills_json"]),
                "required_mcp_tools": json.loads(row["mcp_tools_json"]),
                "additional_files": json.loads(row["additional_files_json"]),
                "availability": "AVAILABLE" if exists_now else "MISSING_ON_DISK",
                "integrity": {
                    "sha256": row["integrity_sha256"],
                    "verified": integrity_ok,
                    "compliance": row["compliance"],
                    "size_bytes": row["size_bytes"],
                },
            },
        }

    def get_dependencies(self, identifier: str, *, depth: int = 2) -> dict[str, Any]:
        """Query the Dependency Graph for mandatory deps, complementary/alternative/incompatible skills, workflows, MCP tools, missing deps & cycles."""
        with self._lock:
            return self._get_dependencies_locked(identifier, depth=depth)

    def _get_dependencies_locked(self, identifier: str, *, depth: int = 2) -> dict[str, Any]:
        self.sync(respect_ttl=True)
        ident = (identifier or "").strip()
        p_row = self.db.execute(
            "SELECT * FROM gateway_plugins WHERE plugin_id = ? OR dir_name = ? OR key = ? LIMIT 1",
            (ident, ident, normalized(ident)),
        ).fetchone()
        s_row, _ = self._resolve_skill_row(ident)

        if s_row is not None and not ident.startswith("plugin::"):
            root_id = s_row["skill_id"]
            node_kind = "skill"
            plugin_owner = s_row["plugin_id"] or None
        elif p_row is not None:
            root_id = p_row["plugin_id"]
            node_kind = "plugin"
            plugin_owner = p_row["plugin_id"]
        else:
            return {"status": "NOT_FOUND", "requested": identifier}

        max_depth = max(1, min(int(depth or 2), 6))
        mandatory: list[dict[str, Any]] = []
        complementary: list[dict[str, Any]] = []
        alternatives: list[dict[str, Any]] = []
        incompatibilities: list[dict[str, Any]] = []
        workflows: list[dict[str, Any]] = []
        mcp_tools: list[str] = []
        mcp_servers: list[str] = []
        missing: list[str] = []

        # BFS traversal for multi-hop graph neighborhood
        queue: list[tuple[str, int]] = [(root_id, 0)]
        visited_bfs: set[str] = {root_id}
        while queue:
            curr_id, d = queue.pop(0)
            if d >= max_depth:
                continue
            edges = self.db.execute(
                "SELECT * FROM gateway_edges WHERE source_id = ? ORDER BY relation, target_ref",
                (curr_id,),
            ).fetchall()
            for e in edges:
                rel = e["relation"]
                t_ref = e["target_ref"]
                t_id = e["target_id"]
                entry = {
                    "from": curr_id,
                    "target": t_ref,
                    "resolved_id": t_id or None,
                    "origin": e["origin"],
                    "hop": d + 1,
                }
                if rel == "requires":
                    mandatory.append(entry)
                    if not t_id:
                        if t_ref not in missing:
                            missing.append(t_ref)
                    elif t_id not in visited_bfs:
                        visited_bfs.add(t_id)
                        queue.append((t_id, d + 1))
                elif rel == "complementary":
                    complementary.append(entry)
                elif rel == "alternative":
                    alternatives.append(entry)
                elif rel == "incompatible":
                    incompatibilities.append(entry)
                elif rel == "workflow_next":
                    workflows.append(entry)
                elif rel == "requires_mcp_tool":
                    tool_name = t_ref.removeprefix("mcp_tool::")
                    if tool_name not in mcp_tools:
                        mcp_tools.append(tool_name)
                elif rel in {"plugin_mcp_server", "exposes_mcp_server"}:
                    srv_name = t_ref.removeprefix("mcp_server::")
                    if srv_name not in mcp_servers:
                        mcp_servers.append(srv_name)
                elif rel == "belongs_to_plugin" and not plugin_owner:
                    plugin_owner = t_id or t_ref

        # Iterative/bounded DFS on `requires` edges to detect dependency cycles starting from root_id
        cycles: list[list[str]] = []
        path_stack: list[str] = [root_id]
        on_stack: set[str] = {root_id}
        fully_explored: set[str] = set()

        def dfs_cycles(node: str) -> None:
            req_rows = self.db.execute(
                "SELECT target_id FROM gateway_edges WHERE source_id = ? AND relation = 'requires' AND target_id != ''",
                (node,),
            ).fetchall()
            for r in req_rows:
                nxt = r["target_id"]
                if nxt in on_stack:
                    idx = path_stack.index(nxt)
                    cyc = path_stack[idx:] + [nxt]
                    if cyc not in cycles:
                        cycles.append(cyc)
                elif nxt not in fully_explored and len(path_stack) < 12:
                    on_stack.add(nxt)
                    path_stack.append(nxt)
                    dfs_cycles(nxt)
                    path_stack.pop()
                    on_stack.remove(nxt)
            fully_explored.add(node)

        dfs_cycles(root_id)

        return {
            "status": "FOUND",
            "node_id": root_id,
            "kind": node_kind,
            "belongs_to_plugin": plugin_owner,
            "mandatory": mandatory,
            "complementary": complementary,
            "alternatives": alternatives,
            "incompatibilities": incompatibilities,
            "chained_workflows": workflows,
            "required_mcp_tools": mcp_tools,
            "mcp_servers": mcp_servers,
            "missing_dependencies": missing,
            "cycles": cycles,
        }

    def load_skill(
        self,
        identifier: str,
        *,
        resolve_dependencies: bool = True,
        include_resources: list[str] | None = None,
    ) -> dict[str, Any]:
        """On-demand Dynamic Skill Loading: loads SKILL.md directly from Cold or Plugin without moving files to Active."""
        with self._lock:
            return self._load_skill_locked(
                identifier,
                resolve_dependencies=resolve_dependencies,
                include_resources=include_resources,
            )

    def _load_skill_locked(
        self,
        identifier: str,
        *,
        resolve_dependencies: bool = True,
        include_resources: list[str] | None = None,
    ) -> dict[str, Any]:
        if ".." in (identifier or "") or "\\" in (identifier or ""):
            return {"status": "INVALID_IDENTIFIER", "requested": identifier}

        self.sync(respect_ttl=True)
        row, variants = self._resolve_skill_row(identifier)
        if not row:
            return {"status": "NOT_FOUND", "requested": identifier}

        skill_md = Path(row["path"])
        if not skill_md.is_file():
            return {"status": "MISSING_ON_DISK", "skill_id": row["skill_id"], "path": row["path"]}

        authorized = self._authorized_bases()
        try:
            resolved_md = skill_md.resolve()
        except OSError:
            return {"status": "UNREADABLE", "skill_id": row["skill_id"]}

        if not authorized or not any(resolved_md.is_relative_to(b) for b in authorized):
            return {"status": "OUTSIDE_AUTHORIZED_ROOTS", "skill_id": row["skill_id"]}

        try:
            with resolved_md.open("rb") as fh:
                raw_bytes = fh.read(MAX_LOAD_BYTES + 1)
        except OSError:
            return {"status": "UNREADABLE", "skill_id": row["skill_id"]}

        if b"\x00" in raw_bytes:
            return {"status": "BINARY_BLOCKED", "skill_id": row["skill_id"]}

        truncated = len(raw_bytes) > MAX_LOAD_BYTES
        source_revision = f"sha256:{hashlib.sha256(raw_bytes).hexdigest()}" if not truncated else None
        raw_bytes = raw_bytes[:MAX_LOAD_BYTES]
        instructions = raw_bytes.decode("utf-8-sig", errors="replace")
        if truncated:
            instructions += f"\n\n[TRUNCATED AT {MAX_LOAD_BYTES} BYTES]"

        skill_dir = resolved_md.parent
        loaded_resources: dict[str, str] = {}
        blocked_resources: list[str] = []
        for req_rel in include_resources or []:
            read_res = safe_read_resource(skill_dir, req_rel, max_bytes=MAX_LOAD_BYTES)
            if not read_res.ok:
                blocked_resources.append(req_rel)
                continue
            loaded_resources[read_res.normalized_path] = read_res.text

        dep_graph = self.get_dependencies(row["skill_id"], depth=2) if resolve_dependencies else {}
        trust_level = "untrusted_cold" if is_cold_provenance(row["provenance"], resolved_md) else "trusted"

        return {
            "status": "LOADED",
            "skill_id": row["skill_id"],
            "name": row["name"],
            "provenance": row["provenance"],
            "trust": trust_level,
            "plugin": row["plugin_dir"] or None,
            "version": row["version"],
            "original_path": row["path"],
            "truncated": truncated,
            "source_revision": source_revision,
            "bytes": min(len(raw_bytes), MAX_LOAD_BYTES),
            "instructions": instructions,
            "available_resources": json.loads(row["additional_files_json"]),
            "resources": loaded_resources,
            "blocked_resources": blocked_resources,
            "dependencies": dep_graph,
            "ambiguous_variants": [v["skill_id"] for v in variants] if len(variants) > 1 else [],
        }
