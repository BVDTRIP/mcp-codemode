from collections import defaultdict
from contextlib import closing
import hashlib
import json
import os
from pathlib import Path
import re
import sqlite3
import threading

from engine.client_inventory import resolve_resource
from engine.context_reranker import build_semantic_profile, classify_task_context, rerank_candidates
from engine.inventory import ROOTS
from engine.source_policy_superpowers import excluded_record
from engine.phase0_binding import CanonicalInventory, current_revision
from engine.phase0_inventory import CLIENT_TABLES, _norm_key, client_revision
from engine.phase0_schema import _parse_frontmatter
from engine.registry import _is_within_authorized, configure_sqlite_connection, normalized
from engine.subrouter_index import load_subrouters
from engine.unified_store import UnifiedStore

AREAS = {
    "entities": None,
    "concepts/domains": "domain",
    "concepts/families": "family",
    "concepts/workflows": "workflow",
    "comparisons": "comparison",
    "synthesis": "synthesis",
}

SCHEMA_VERSION = "v2.4-porter-contextual-graph-edges"
SEARCH_COLUMNS = ("name", "aliases", "summary", "when_to_use", "domains", "capabilities", "body", "graph")
SEARCH_DDL = (
    "CREATE VIRTUAL TABLE IF NOT EXISTS search USING fts5("
    "name, aliases, summary, when_to_use, domains, capabilities, body, graph, "
    "tokenize = 'porter unicode61 remove_diacritics 2')"
)


def stamp(path):
    stat = path.stat()
    return f"{stat.st_size}:{stat.st_mtime_ns}"


def read_json(path):
    return json.loads(path.read_text(encoding="utf-8-sig")) if path.is_file() else {}


def terms(*values):
    return " ".join(
        text for value in values for text in (value if isinstance(value, list) else [value])
        if isinstance(text, str)
    )


def _sanitize_fts_terms(raw_words):
    """Extract safe alphanumeric tokens for FTS5 quoted phrase matching."""
    out = []
    seen = set()
    for word in raw_words:
        if not isinstance(word, str):
            continue
        for sub in re.findall(r"[a-z0-9]+", word.casefold()):
            if len(sub) >= 2 and sub not in seen:
                seen.add(sub)
                out.append(sub)
    return out


DEFAULT_OVERLAY_PATH = Path.home() / ".graphify" / "runtime" / "semantic-router-v2" / "ACTIVE_SKILL_SEMANTIC_OVERLAY.json"
PRODUCTION_VAULT = Path(os.environ.get("ACW_VAULT_ROOT") or os.environ.get("ACW_VAULT") or str(Path(__file__).resolve().parents[1])).resolve()

GRAPH_BOOST_EDGE_WEIGHTS: dict[str, float] = {
    "requires": 1.0,
    "workflow_next": 1.0,
    "belongs_to_plugin": 0.85,
    "subrouter_child": 0.85,
    "complementary": 0.75,
    "requires_mcp_tool": 0.75,
    "exposes_mcp_server": 0.75,
    "plugin_mcp_server": 0.75,
    "graph_neighbor": 0.45,
}
GRAPH_BOOST_MAX_RATIO = 0.15
GRAPH_BOOST_BASE_RATIO = 0.05
GRAPH_BOOST_RANK_DECAY: tuple[float, ...] = (1.0, 0.4, 0.2)
GRAPH_BOOST_ANCHOR_COUNT = len(GRAPH_BOOST_RANK_DECAY)


class WikiIndex:
    def __init__(self, vault, registry, catalog=None, overlay_path=None):
        self.vault = Path(vault)
        self.wiki = self.vault / "wiki"
        self.output = self.vault / "output"
        self.registry = registry
        self.client_sources = {}
        self.catalog = catalog
        if overlay_path is not None:
            self.overlay_path = Path(overlay_path)
        elif (self.output / "active-skill-semantic-overlay.json").is_file():
            self.overlay_path = self.output / "active-skill-semantic-overlay.json"
        elif self.vault.resolve() == PRODUCTION_VAULT.resolve() and DEFAULT_OVERLAY_PATH.is_file():
            self.overlay_path = DEFAULT_OVERLAY_PATH
        else:
            self.overlay_path = None
        self.inventory_path = self.output / "phase0-canonical-inventory.json"
        self.inventory_stamp = stamp(self.inventory_path) if self.inventory_path.is_file() else None
        self.inventory = CanonicalInventory(self.inventory_path)
        self.bases = getattr(registry, "_authorized_bases", None) or [base.resolve() for _, base in ROOTS]
        self._native_tier_by_key = self._load_native_tier_map()
        self._graph_store_lock = threading.Lock()
        self._graph_stores: dict[int, tuple[tuple, UnifiedStore]] = {}
        self._digest_cache: dict[tuple[str, int, int], str] = {}
        self.db = configure_sqlite_connection(
            sqlite3.connect(self.output / "phase0-retrieval.sqlite", timeout=30.0)
        )
        self.db.row_factory = sqlite3.Row
        self.db.executescript(f"""
            CREATE TABLE IF NOT EXISTS pages (
                id INTEGER PRIMARY KEY, path TEXT UNIQUE, stamp TEXT NOT NULL,
                canonical_id TEXT NOT NULL, kind TEXT NOT NULL, metadata TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS pages_canonical ON pages(canonical_id);
            CREATE TABLE IF NOT EXISTS aliases (
                alias TEXT NOT NULL, id INTEGER NOT NULL, PRIMARY KEY(alias,id)
            );
            CREATE INDEX IF NOT EXISTS aliases_page ON aliases(id);
            CREATE TABLE IF NOT EXISTS state (generation TEXT NOT NULL);
            {SEARCH_DDL};
        """)
        self._ensure_search_schema()

    def _ensure_search_schema(self):
        cols = tuple(r[1] for r in self.db.execute("PRAGMA table_info(search)").fetchall())
        master_row = self.db.execute(
            "SELECT sql FROM sqlite_master WHERE type='table' AND name='search'"
        ).fetchone()
        sql_txt = (master_row["sql"] or "").casefold() if master_row else ""
        if cols != SEARCH_COLUMNS or "porter" not in sql_txt:
            with self.db:
                self.db.execute("DROP TABLE IF EXISTS search")
                self.db.execute("DELETE FROM pages")
                self.db.execute("DELETE FROM aliases")
                self.db.execute("DELETE FROM state")
                self.db.execute(SEARCH_DDL)

    def _load_native_tier_map(self):
        """Map normalized skill names to their best client-installed tier in `inventory.sqlite`."""
        caller_client = self.catalog.get("client") if isinstance(self.catalog, dict) else None
        if not caller_client:
            return {}
        tier_map = {}
        try:
            rows = self.registry.db.execute("SELECT name, source, path FROM skills").fetchall()
        except Exception:
            return {}
        for r in rows:
            key = normalized(r["name"] or "")
            if not key:
                continue
            src = str(r["source"] or "")
            t = self._client_tier(f"skill::{src}/{key}", caller_client, r["path"], "skill")
            prev = tier_map.get(key)
            if prev is None or t < prev[0]:
                tier_map[key] = (t, dict(r))
        return tier_map

    @staticmethod
    def _capwiki_db_stamp(db_path: Path):
        try:
            st = db_path.stat()
        except OSError:
            return None
        wal_path = Path(f"{db_path}-wal")
        try:
            wst = wal_path.stat()
            wal_stamp = (wst.st_size, wst.st_mtime_ns)
        except OSError:
            wal_stamp = None
        return (st.st_size, st.st_mtime_ns, wal_stamp)

    def _evict_unified_store(self, tid: int | None = None) -> None:
        with self._graph_store_lock:
            if tid is None:
                entries = list(self._graph_stores.values())
                self._graph_stores.clear()
            else:
                entry = self._graph_stores.pop(tid, None)
                entries = [entry] if entry is not None else []
        for _, store in entries:
            try:
                store.close()
            except Exception:
                pass

    def _get_unified_store(self) -> UnifiedStore | None:
        """Lazily open a stamp-validated thread-local UnifiedStore on `<vault>/output/capwiki.sqlite`."""
        db_path = self.output / "capwiki.sqlite"
        tid = threading.get_ident()
        db_stamp = self._capwiki_db_stamp(db_path)
        if db_stamp is None:
            self._evict_unified_store(tid)
            return None
        stale_store: UnifiedStore | None = None
        with self._graph_store_lock:
            cached = self._graph_stores.get(tid)
            if cached is not None:
                if cached[0] == db_stamp:
                    return cached[1]
                stale_store = cached[1]
                self._graph_stores.pop(tid, None)
        if stale_store is not None:
            try:
                stale_store.close()
            except Exception:
                pass
        store = UnifiedStore(db_path, read_only=True)
        if not store.exists():
            return None
        with self._graph_store_lock:
            self._graph_stores[tid] = (db_stamp, store)
        return store

    def close(self):
        self._evict_unified_store()
        self.db.close()

    def _generation(self):
        stamps = [
            stamp(self.output / name) if (self.output / name).is_file() else None
            for name in (
                "phase0-canonical-inventory.json",
                "phase0-carbon-reconciliation.json",
                "carbon-semantic-index.json",
                "subrouters.json",
                "skill_gateway.sqlite",
                "skill_gateway.sqlite-wal",
            )
        ]
        stamps.append(stamp(self.overlay_path) if self.overlay_path and self.overlay_path.is_file() else None)
        stamps.append(SCHEMA_VERSION)
        return json.dumps(stamps)

    def ensure(self):
        self._ensure_search_schema()
        row = self.db.execute("SELECT generation FROM state").fetchone()
        if row is None or row["generation"] != self._generation():
            self.refresh()

    def refresh(self):
        self._evict_unified_store()
        self._ensure_search_schema()
        generation = self._generation()
        if json.loads(generation)[0] != self.inventory_stamp:
            raise RuntimeError("Canonical inventory changed before indexing")
        raw = read_json(self.output / "carbon-semantic-index.json")
        recon_data = read_json(self.output / "phase0-carbon-reconciliation.json")
        reconciled = recon_data.get("matched_valid", {})
        overlay_by_key = {}
        if self.overlay_path and self.overlay_path.is_file():
            for rec in read_json(self.overlay_path).get("skills", []):
                if isinstance(rec, dict) and isinstance(rec.get("name"), str):
                    overlay_by_key[normalized(rec["name"])] = rec
        targets = defaultdict(list)
        for cid, item in self.inventory.items.items():
            targets[item["key"]].append(cid)

        # Build verified graph neighbors from reconciled relations, verified subrouters, and gateway edges.
        verified_neighbors: dict[str, set[str]] = defaultdict(set)
        for rel in recon_data.get("verified_relations") or []:
            if not isinstance(rel, dict):
                continue
            s_cid = str(rel.get("source") or "")
            t_cid = str(rel.get("target") or "")
            if s_cid in self.inventory.items and t_cid in self.inventory.items and s_cid != t_cid:
                verified_neighbors[s_cid].add(t_cid)
                verified_neighbors[t_cid].add(s_cid)

        subrouters_path = self.output / "subrouters.json"
        if subrouters_path.is_file():
            for router in load_subrouters(subrouters_path, self.inventory.items):
                p_cid = router["parent_id"]
                for child in router["children"]:
                    c_cid = child["canonical_id"]
                    if p_cid in self.inventory.items and c_cid in self.inventory.items and p_cid != c_cid:
                        verified_neighbors[p_cid].add(c_cid)
                        verified_neighbors[c_cid].add(p_cid)

        gw_db_path = self.output / "skill_gateway.sqlite"
        if gw_db_path.is_file():
            try:
                gw_conn = configure_sqlite_connection(sqlite3.connect(gw_db_path, timeout=30.0))
                try:
                    gw_rows = gw_conn.execute(
                        "SELECT source_id, target_id FROM gateway_edges "
                        "WHERE target_id != '' AND relation IN ('requires', 'complementary', 'alternative', 'workflow_next')"
                    ).fetchall()
                finally:
                    gw_conn.close()
                for s_raw, t_raw in gw_rows:
                    s_slug = normalized(str(s_raw).rsplit("::", 1)[-1].rsplit("/", 1)[-1].split("@", 1)[0])
                    t_slug = normalized(str(t_raw).rsplit("::", 1)[-1].rsplit("/", 1)[-1].split("@", 1)[0])
                    s_ids = [s_raw] if s_raw in self.inventory.items else targets.get(s_slug, [])
                    t_ids = [t_raw] if t_raw in self.inventory.items else targets.get(t_slug, [])
                    if len(s_ids) == 1 and len(t_ids) == 1 and s_ids[0] != t_ids[0]:
                        verified_neighbors[s_ids[0]].add(t_ids[0])
                        verified_neighbors[t_ids[0]].add(s_ids[0])
            except sqlite3.Error:
                pass
        diagnostics = []
        changed = 0
        with self.db:
            self.db.execute("BEGIN IMMEDIATE")
            prior = self.db.execute("SELECT generation FROM state").fetchone()
            rebuild = prior is None or prior["generation"] != generation
            existing = {row["path"]: row for row in self.db.execute("SELECT id,path,stamp,metadata FROM pages")}
            for area, kind in AREAS.items():
                area_dir = self.wiki / area
                if not area_dir.is_dir():
                    continue
                for path in area_dir.rglob("*.md"):
                    relative = path.relative_to(self.wiki).as_posix()
                    old = existing.pop(relative, None)
                    revision = stamp(path)
                    if old and old["stamp"] == revision and not rebuild:
                        continue
                    if old and old["stamp"] == revision:
                        fields = json.loads(old["metadata"])
                        body = self.db.execute("SELECT body FROM search WHERE rowid=?", (old["id"],)).fetchone()[0]
                        fields.pop("carbon_evidence", None)
                        fields.pop("semantic_profile", None)
                        error = None
                    else:
                        fields, body, error = _parse_frontmatter(path.read_text(encoding="utf-8-sig"))
                    if old:
                        self._delete(old["id"])
                    if error or not isinstance(fields.get("title"), str):
                        diagnostics.append(relative)
                        continue
                    item = self.inventory.match_card(fields) if kind is None else None
                    if kind is None and not item:
                        diagnostics.append(relative)
                        continue
                    cid = item["canonical_id"] if item else relative
                    page_kind = item["kind"] if item else kind
                    evidence = reconciled.get(cid, {})
                    original = raw.get(evidence.get("carbon_key"), {})
                    trusted_key = item and targets[item["key"]] == [cid]
                    associated = (trusted_key and original.get("source_revision") == item["digest"]
                                  and evidence.get("live_digest") == item["digest"])
                    neighbors = list(verified_neighbors.get(cid, ()))
                    if associated:
                        for label in original.get("graph_neighbors", []):
                            if not isinstance(label, str):
                                continue
                            ids = [label] if label in self.inventory.items else targets[normalized(label)]
                            if len(ids) == 1 and ids[0] != cid:
                                neighbors.append(ids[0])
                    fields["graph_neighbors"] = sorted(set(neighbors))
                    if associated:
                        fields["carbon_evidence"] = {
                            "index_revision": original.get("source_revision"),
                            "extraction_revision": original.get("original_source_revision"),
                            "semantic_review": "NOT_VERIFIED",
                        }
                    name = fields["title"]
                    aliases = fields.get("aliases")
                    aliases = aliases if isinstance(aliases, list) else []
                    aliases = aliases + (item.get("aliases", []) if item else [])
                    ov = overlay_by_key.get(normalized(name)) if page_kind == "skill" else None
                    if ov is None and item and page_kind == "skill":
                        ov = overlay_by_key.get(normalized(item["name"]))
                    fts_aliases = aliases + ([a for a in ov.get("aliases", []) if isinstance(a, str) and a.strip()] if ov else [])
                    if associated:
                        fts_aliases = fts_aliases + [a for a in original.get("aliases", []) if isinstance(a, str) and a.strip()]

                    raw_domains = []
                    if isinstance(fields.get("domains"), list):
                        raw_domains.extend(d for d in fields["domains"] if isinstance(d, str))
                    if associated and isinstance(original.get("domains"), list):
                        raw_domains.extend(d for d in original["domains"] if isinstance(d, str))
                    if ov and isinstance(ov.get("domains"), list):
                        raw_domains.extend(d for d in ov["domains"] if isinstance(d, str))

                    wtu_parts = []
                    cap_parts = []
                    wntu_parts = []
                    if associated:
                        wtu_parts.append(terms(original.get("when_to_use"), original.get("intents"), original.get("examples")))
                        cap_parts.append(terms(original.get("summary"), original.get("capabilities"), original.get("prerequisites"), original.get("dependencies")))
                    if ov:
                        wtu_parts.append(terms(ov.get("when_to_use"), ov.get("intents"), ov.get("actions"), ov.get("objects")))
                        cap_parts.append(terms(ov.get("capabilities")))
                        wntu_parts.append(terms(ov.get("when_not_to_use")))

                    wtu_text = terms(*wtu_parts)
                    cap_text = terms(*cap_parts)
                    wntu_text = terms(*wntu_parts)
                    src_path = str(fields.get("source_path") or (item.get("source_path") if item else "") or "")

                    fields["semantic_profile"] = build_semantic_profile(
                        name=name,
                        summary=str(fields.get("summary") or ""),
                        domains=raw_domains,
                        aliases=fts_aliases,
                        when_to_use=wtu_text,
                        when_not_to_use=wntu_text,
                        capabilities=cap_text,
                        source_path=src_path,
                    )

                    rowid = self.db.execute(
                        "INSERT INTO pages(path,stamp,canonical_id,kind,metadata) VALUES(?,?,?,?,?)",
                        (relative, revision, cid, page_kind, json.dumps(fields, default=str)),
                    ).lastrowid
                    self.db.execute(
                        "INSERT INTO search(rowid,name,aliases,summary,when_to_use,domains,capabilities,body,graph) "
                        "VALUES(?,?,?,?,?,?,?,?,?)",
                        (
                            rowid,
                            name,
                            terms(fts_aliases),
                            terms(fields.get("summary"), fields.get("domains")),
                            wtu_text,
                            terms(raw_domains, fields["semantic_profile"].get("canonical_domains")),
                            cap_text,
                            body,
                            terms(*fields["graph_neighbors"], original.get("graph_community") if associated else None),
                        ),
                    )
                    if page_kind == "skill":
                        self.db.executemany("INSERT INTO aliases VALUES(?,?)", (
                            (alias, rowid) for alias in {normalized(x) for x in aliases + [name]
                                                         if isinstance(x, str) and x.strip()}
                        ))
                    changed += 1
            for old in existing.values():
                self._delete(old["id"])
            if self._generation() != generation:
                raise RuntimeError("Phase 0 artifacts changed while indexing")
            self.db.execute("DELETE FROM state")
            self.db.execute("INSERT INTO state VALUES(?)", (generation,))
        return {"updated": changed, "removed": len(existing), "invalid_pages": diagnostics}

    def _delete(self, rowid):
        self.db.execute("DELETE FROM aliases WHERE id=?", (rowid,))
        self.db.execute("DELETE FROM search WHERE rowid=?", (rowid,))
        self.db.execute("DELETE FROM pages WHERE id=?", (rowid,))

    def _current_page(self, row):
        page = self.wiki / row["path"]
        try:
            return page if stamp(page) == row["stamp"] else None
        except OSError:
            return None

    def _revision_matches(self, path, expected_revision) -> bool:
        p = Path(path)
        try:
            st = p.stat()
        except OSError:
            return False
        key = (str(p), st.st_mtime_ns, st.st_size)
        digest = self._digest_cache.get(key)
        if digest is None:
            try:
                digest = hashlib.sha256(p.read_bytes()).hexdigest()
            except OSError:
                return False
            self._digest_cache[key] = digest
        return f"sha256:{digest}" == expected_revision or digest == expected_revision

    def _bindings(self, fields):
        return [
            row for row in self.inventory.skill_matches(self.registry, fields)
            if _is_within_authorized(Path(row["path"]), self.bases)
            and _is_within_authorized(Path(fields["source_path"]), self.bases)
            and self._revision_matches(row["path"], fields["source_revision"])
        ]

    def __contains__(self, alias):
        return self.db.execute("SELECT 1 FROM aliases WHERE alias=? LIMIT 1", (alias,)).fetchone() is not None

    def get(self, alias, default):
        results = {}
        for row in self.db.execute("""
            SELECT pages.* FROM aliases JOIN pages ON pages.id=aliases.id WHERE alias=?
        """, (alias,)):
            page = self._current_page(row)
            if page:
                for binding in self._bindings(json.loads(row["metadata"])):
                    results[binding["variant_id"]] = {**binding, "alias_source": str(page)}
        return list(results.values()) or default

    def _client_revision_is_current(self, item):
        table = CLIENT_TABLES[item["kind"]]
        clients = {}
        for client in ("antigravity", "codex"):
            path = self.output / f"{client}-client-catalog.json"
            if not path.is_file():
                continue
            revision = stamp(path)
            cached = self.client_sources.get(client)
            if not cached or revision != cached[0]:
                cached = (revision, read_json(path))
                self.client_sources[client] = cached
            matches = [str(value) for name, value in cached[1].get(table, {}).items()
                       if _norm_key(name) == item["key"]]
            if len(matches) > 1:
                return False
            if matches:
                clients[client] = matches[0]
        return bool(clients) and client_revision(item["kind"], item["key"], clients) == item["digest"]

    def evaluate(self, row):
        page = self._current_page(row)
        if page is None:
            return None
        fields = json.loads(row["metadata"])
        if excluded_record(fields):
            return None
        item = self.inventory.match_card(fields) if "canonical_id" in fields else None
        if item and self.db.execute(
            "SELECT count(*) FROM pages WHERE canonical_id=?", (row["canonical_id"],)
        ).fetchone()[0] != 1:
            return None
        result = {
            "name": fields["title"], "kind": row["kind"], "canonical_id": row["canonical_id"],
            "wiki_page": str(page), "knowledge_status": "STRUCTURALLY_VALIDATED",
            "graph_neighbors": fields.get("graph_neighbors", []),
        }
        if isinstance(fields.get("semantic_profile"), dict):
            result["semantic_profile"] = fields["semantic_profile"]
        if item and item["kind"] == "skill":
            bindings = self._bindings(fields)
            if len(bindings) == 1:
                result["knowledge_status"] = "SOURCE_VERIFIED"
                result["resolution"] = {"status": "FOUND", "matches": bindings}
            elif item.get("compliance") == "YAML_MISSING_RECOVERED" and not bindings:
                source = Path(item["source_path"])
                diagnosed = self.registry.db.execute(
                    "SELECT 1 FROM diagnostics WHERE cause='YAML_MISSING' AND path=? LIMIT 1",
                    (str(source),),
                ).fetchone()
                if not diagnosed or not _is_within_authorized(source, self.bases):
                    return None
                if not current_revision(source, item["digest"]):
                    return None
                result["knowledge_status"] = "SOURCE_VERIFIED"
                result["resolution"] = {"status": "NOT_LOADABLE", "matches": []}
            else:
                return None
        elif item:
            if not self._client_revision_is_current(item):
                return None
            result["knowledge_status"] = "SOURCE_VERIFIED"
            result["resolution"] = resolve_resource(f"{item['kind']}:{item['name']}", self.catalog)
        result["retrieval_status"] = "RETRIEVAL_READY"
        if fields.get("carbon_evidence"):
            result["carbon_evidence"] = fields["carbon_evidence"]
        return result

    def exact(self, canonical_id):
        rows = self.db.execute("SELECT * FROM pages WHERE canonical_id=?", (canonical_id,)).fetchall()
        return self.evaluate(rows[0]) if len(rows) == 1 else None

    @staticmethod
    def _client_tier(canonical_id, caller_client, path="", kind="skill"):
        from engine.retrieval import compute_client_tier
        return compute_client_tier(canonical_id or "", caller_client, item_path=path or "", kind=kind)

    @staticmethod
    def _item_path(item):
        matches = (item.get("resolution") or {}).get("matches") or []
        return matches[0].get("path", "") if matches and isinstance(matches[0], dict) else ""

    @staticmethod
    def _item_digest(item):
        matches = (item.get("resolution") or {}).get("matches") or []
        return matches[0].get("digest") if matches and isinstance(matches[0], dict) else None

    @classmethod
    def _codex_evidence_key(cls, item):
        return normalized(item["name"]), cls._item_path(item), item.get("matched_domain")

    @classmethod
    def _prefer_codex_skills(cls, ranked, native_utility):
        """Prefer a loadable Codex skill among closely ranked skills in the same task domain."""
        considered_bindings = set()
        for position, item in enumerate(ranked):
            domain = item.get("matched_domain")
            if (
                item["client_tier"] not in (0, 1)
                or not domain
                or (item.get("resolution") or {}).get("status") != "FOUND"
            ):
                continue
            evidence_key = cls._codex_evidence_key(item)
            utility = native_utility.get(evidence_key, 0)
            if utility <= 0 or evidence_key in considered_bindings:
                continue
            considered_bindings.add(evidence_key)
            insertion = position
            while insertion > 0:
                previous = ranked[insertion - 1]
                # The namespace also identifies foreign skills stored under a cold path.
                foreign = previous["client_tier"] in (3, 7) or (
                    previous["client_tier"] == 5
                    and previous["canonical_id"].startswith(("skill::antigravity", "skill::opencode", "skill::claude_code"))
                )
                # Require two thirds of the foreign group's utility from a card
                # originally bound to this Codex skill.
                if (
                    not foreign
                    or previous.get("matched_domain") != domain
                    or utility * 3 < -previous["score"] * 2
                ):
                    break
                insertion -= 1
            if insertion != position:
                ranked.insert(insertion, ranked.pop(position))

    def search(self, words, limit, *, carbon=True, graph=True, excluded=(), dedup=True, query="", context=""):
        raw_query = query.strip() if isinstance(query, str) and query.strip() else " ".join(str(w) for w in (words or []))
        if (not words and not raw_query) or limit <= 0:
            return []

        task_ctx = classify_task_context(raw_query, context=context or "")
        safe_words = _sanitize_fts_terms(list(words or []) + (task_ctx.expanded_terms if carbon else []))
        if not safe_words:
            return []

        columns = ["name", "aliases", "summary"]
        if carbon:
            columns.extend(["when_to_use", "domains", "capabilities"])
        columns.append("body")
        if graph:
            columns.append("graph")

        expression = "{" + " ".join(columns) + "} : (" + " OR ".join(f'"{word}"' for word in safe_words) + ")"
        excluded = set(excluded)
        caller_client = self.catalog.get("client") if isinstance(self.catalog, dict) else None
        prefer_codex = carbon and caller_client == "codex"
        fetch_cap = max(limit * 16, 80)

        w_wtu = 5.0 if carbon else 0.0
        w_dom = 4.5 if carbon else 0.0
        w_cap = 2.5 if carbon else 0.0
        w_graph = 0.5 if graph else 0.0

        cursor = self.db.execute(
            """
            SELECT pages.*, bm25(search, 8.0, 6.0, 4.0, ?, ?, ?, 0.3, ?) AS score
            FROM search JOIN pages ON pages.id=search.rowid
            WHERE search MATCH ? ORDER BY score, pages.canonical_id
            """,
            (w_wtu, w_dom, w_cap, w_graph, expression),
        )
        results = []
        native_pages = set()
        for row in cursor:
            result = self.evaluate(row)
            if result is not None and normalized(result["name"]) not in excluded:
                item_path = self._item_path(result)
                kind = result.get("kind", "skill")
                tier = self._client_tier(result["canonical_id"], caller_client, item_path, kind)
                # Record provenance before a foreign card can be rebound to a native installation.
                if prefer_codex and tier in (0, 1) and item_path:
                    native_pages.add(result["wiki_page"])
                key = normalized(result["name"])
                orig_cid = result["canonical_id"]
                native = self._native_tier_by_key.get(key) if kind == "skill" else None
                if native and native[0] < tier:
                    tier = native[0]
                    # Prefer native client binding path when deduplicating cold/foreign copies of an active skill
                    native_rec = native[1]
                    if native_rec.get("path") and Path(native_rec["path"]).is_file():
                        result = dict(result)
                        matches = list(((result.get("resolution") or {}).get("matches")) or [])
                        if matches:
                            m0 = dict(matches[0])
                            m0["path"] = native_rec["path"]
                            m0["source"] = native_rec.get("source") or m0.get("source")
                            result["resolution"] = {"status": "FOUND", "matches": [m0]}
                            if native_rec.get("source"):
                                result["canonical_id"] = f"skill::{native_rec['source']}/{result['name']}"
                is_active = bool(kind == "skill" and tier in (0, 1, 2))
                results.append({
                    **result,
                    "_orig_canonical_id": orig_cid,
                    "score": row["score"],
                    "client_tier": tier,
                    "is_active_in_prompt": is_active,
                })
                if len(results) >= fetch_cap:
                    break

        if not results:
            return []

        if carbon:
            reranked = rerank_candidates(task_ctx, results)
            # Calibrated abstention guard: when the query has no technical domain/anchor/action signal,
            # abstain unless the top candidate has a direct name/alias match or strong rerank utility.
            if reranked and not task_ctx.has_technical_signal and len(task_ctx.core_terms) >= 2:
                top_item = reranked[0]
                top_utility = float(top_item.get("rerank_utility", -top_item["score"]))
                q_norm = normalized(raw_query)
                q_tokens = {t for t in task_ctx.core_terms if len(t) >= 3 and not t.isdigit()}
                top_name_norm = normalized(top_item.get("name") or "")
                top_profile = top_item.get("semantic_profile") or {}
                top_alias_norms = {normalized(a) for a in (top_profile.get("aliases") or []) if isinstance(a, str)}
                top_identity_tokens = set(re.findall(r"[a-z0-9]+", (top_item.get("name") or "").casefold()))
                for a in (top_profile.get("aliases") or []):
                    if isinstance(a, str):
                        top_identity_tokens.update(re.findall(r"[a-z0-9]+", a.casefold()))
                has_identity_match = (
                    (bool(q_norm) and (q_norm == top_name_norm or q_norm in top_alias_norms))
                    or bool(q_tokens & top_identity_tokens)
                )
                if not has_identity_match and top_utility < 16.0:
                    return []
        else:
            reranked = results
            if caller_client:
                reranked.sort(
                    key=lambda item: (
                        round(item["score"], 6),
                        item["client_tier"],
                        item["canonical_id"],
                    )
                )

        native_utility = {
            self._codex_evidence_key(item): item["rerank_utility"]
            for item in reversed(reranked)
            if item["wiki_page"] in native_pages
        }

        def _strip_internal(it):
            out = dict(it)
            out.pop("semantic_profile", None)
            out.pop("client_tier", None)
            out.pop("is_active_in_prompt", None)
            out.pop("rerank_utility", None)
            out.pop("_orig_canonical_id", None)
            return out

        if not dedup:
            if graph and reranked:
                reranked = self._apply_1hop_graph_boost(
                    reranked,
                    limit=limit,
                    excluded=excluded,
                    dedup=False,
                    caller_client=caller_client,
                    carbon=carbon,
                    task_ctx=task_ctx,
                )
            if prefer_codex:
                self._prefer_codex_skills(reranked, native_utility)
            return [_strip_internal(it) for it in reranked[:limit]]

        groups = {}
        for item in reranked:
            key = normalized(item["name"])
            groups.setdefault(key, []).append(item)

        deduped = []
        for group_items in groups.values():
            best_score = min(it["score"] for it in group_items)
            group_items.sort(
                key=lambda it: (
                    0 if it.get("kind") == "skill" else 1,
                    it.get("client_tier", 3),
                    round(it["score"], 6),
                    it["canonical_id"],
                )
            )
            winner = dict(group_items[0])
            winner["score"] = best_score
            if len(group_items) > 1:
                others = [it["canonical_id"] for it in group_items[1:]]
                digests = {d for d in (self._item_digest(it) for it in group_items) if d}
                winner["duplicate_namespaces"] = others
                winner["content_diverged"] = len(digests) > 1
            deduped.append((best_score, winner))

        deduped.sort(
            key=lambda pair: (
                round(pair[0], 6),
                0 if not pair[1].get("is_active_in_prompt", False) else 1,
                pair[1]["canonical_id"],
            )
        )
        winners = [winner for _, winner in deduped]
        if graph and winners:
            winners = self._apply_1hop_graph_boost(
                winners,
                limit=limit,
                excluded=excluded,
                dedup=True,
                caller_client=caller_client,
                carbon=carbon,
                task_ctx=task_ctx,
            )
        if prefer_codex:
            self._prefer_codex_skills(winners, native_utility)
        return [_strip_internal(winner) for winner in winners[:limit]]

    def _apply_1hop_graph_boost(self, ranked, *, limit, excluded, dedup, caller_client, carbon, task_ctx=None):
        """Apply deterministic 1-hop typed graph boost from `output/capwiki.sqlite`.

        Invariants:
        - Strictly capped at `<= 0.15 * anchor_score` per boosted candidate.
        - Never displaces the #1 anchor hit (`ranked[0]`).
        - Gracefully no-ops when `output/capwiki.sqlite` is absent or unreadable.
        """
        if not ranked:
            return ranked
        try:
            store = self._get_unified_store()
            if store is None:
                return ranked

            edge_type_keys = tuple(GRAPH_BOOST_EDGE_WEIGHTS.keys())
            anchor_neighbors: list[tuple[int, dict, float, list[dict]]] = []
            for anchor_idx, anchor in enumerate(ranked[:GRAPH_BOOST_ANCHOR_COUNT]):
                anchor_score = max(0.0, -float(anchor["score"]))
                if anchor_score <= 0.0:
                    continue
                seed_ids = [anchor["canonical_id"]]
                orig_cid = anchor.get("_orig_canonical_id")
                if orig_cid and orig_cid not in seed_ids:
                    seed_ids.append(orig_cid)
                for dup_cid in anchor.get("duplicate_namespaces") or ():
                    if dup_cid and dup_cid not in seed_ids:
                        seed_ids.append(dup_cid)
                nbs = store.get_1hop_neighbors(
                    seed_ids,
                    edge_types=edge_type_keys,
                    verified_only=True,
                    limit=20,
                )
                if nbs:
                    anchor_neighbors.append((anchor_idx, anchor, anchor_score, nbs))
        except (FileNotFoundError, sqlite3.Error, OSError):
            self._evict_unified_store(threading.get_ident())
            return ranked

        if not anchor_neighbors:
            return ranked

        items = [dict(it) for it in ranked]
        top_anchor = items[0]
        top_anchor_score = float(top_anchor["score"])
        top_anchor_name_norm = normalized(top_anchor["name"])
        cutoff_score = (
            float(items[limit - 1]["score"])
            if limit > 0 and len(items) >= limit
            else None
        )

        by_cid: dict[str, int] = {}
        by_norm_name: dict[str, int] = {}
        for idx, it in enumerate(items):
            by_cid[it["canonical_id"]] = idx
            orig_cid = it.get("_orig_canonical_id")
            if orig_cid:
                by_cid.setdefault(orig_cid, idx)
            for dup_cid in it.get("duplicate_namespaces") or ():
                if dup_cid:
                    by_cid.setdefault(dup_cid, idx)
            by_norm_name.setdefault(normalized(it["name"]), idx)

        any_changed = False
        for anchor_idx, anchor_item, anchor_score, nbs in anchor_neighbors:
            rank_decay = GRAPH_BOOST_RANK_DECAY[anchor_idx]
            max_cap = GRAPH_BOOST_MAX_RATIO * anchor_score
            for nb in nbs:
                edge_type = str(nb.get("edge_type") or "")
                type_weight = GRAPH_BOOST_EDGE_WEIGHTS.get(edge_type, 0.0)
                if type_weight <= 0.0:
                    continue
                edge_weight = min(1.0, max(0.0, float(nb.get("weight", 0.0))))
                eff_weight = edge_weight if edge_weight > 0.0 else type_weight
                raw_boost = GRAPH_BOOST_BASE_RATIO * rank_decay * eff_weight * anchor_score
                boost = min(round(raw_boost, 4), max_cap)
                if boost <= 0.0:
                    continue

                nb_cid = str(nb.get("canonical_id") or "")
                nb_name_norm = normalized(str(nb.get("name") or ""))
                cand_idx = by_cid.get(nb_cid)
                if cand_idx is None and dedup and nb_name_norm:
                    cand_idx = by_norm_name.get(nb_name_norm)

                if cand_idx is not None:
                    # Anti-hijack: never boost rank 0 anchor
                    if cand_idx == 0:
                        continue
                    cand = items[cand_idx]
                    orig_score = float(cand.get("_pre_graph_score", cand["score"]))
                    new_score = round(orig_score - boost, 4)
                    # Anti-hijack: boosted candidate must never beat rank 0 anchor
                    if new_score <= top_anchor_score:
                        if top_anchor_score < orig_score:
                            clamped_score = round(top_anchor_score + 1e-4, 4)
                            if clamped_score >= orig_score:
                                continue
                            boost = min(round(orig_score - clamped_score, 4), max_cap)
                            if boost <= 0.0:
                                continue
                            new_score = round(orig_score - boost, 4)
                        else:
                            continue
                    prev_boost = float(cand.get("graph_boost", 0.0))
                    if boost <= prev_boost:
                        continue
                    cand["_pre_graph_score"] = orig_score
                    cand["score"] = new_score
                    if "rerank_utility" in cand:
                        orig_util = float(cand.get("_pre_graph_utility", cand["rerank_utility"]))
                        cand["_pre_graph_utility"] = orig_util
                        cand["rerank_utility"] = round(orig_util + boost, 4)
                    cand["graph_boost"] = boost
                    cand["graph_boost_via"] = anchor_item["canonical_id"]
                    cand["graph_boost_edge"] = edge_type
                    any_changed = True
                else:
                    # Fast pre-checks before expensive `self.exact(nb_cid)` evaluation
                    promoted_score = round(-boost, 4)
                    if promoted_score <= top_anchor_score:
                        continue
                    if nb_name_norm and (
                        nb_name_norm in excluded
                        or nb_name_norm == top_anchor_name_norm
                        or (dedup and nb_name_norm in by_norm_name)
                    ):
                        continue
                    if cutoff_score is not None and promoted_score >= cutoff_score:
                        continue

                    promoted = self.exact(nb_cid)
                    if promoted is None:
                        continue
                    p_name_norm = normalized(promoted["name"])
                    if p_name_norm in excluded or p_name_norm == top_anchor_name_norm:
                        continue
                    if dedup and p_name_norm in by_norm_name:
                        continue
                    item_path = self._item_path(promoted)
                    kind = promoted.get("kind", "skill")
                    tier = self._client_tier(promoted["canonical_id"], caller_client, item_path, kind)
                    is_active = bool(kind == "skill" and tier in (0, 1, 2))
                    if task_ctx is not None:
                        from engine.context_reranker import score_candidate
                        promo_util, _, _ = score_candidate(
                            task_ctx,
                            {**promoted, "client_tier": tier, "is_active_in_prompt": True, "score": 0.0},
                        )
                        if promo_util < 0.0:
                            continue
                    promoted_entry = {
                        **promoted,
                        "_pre_graph_score": 0.0,
                        "_pre_graph_utility": 0.0,
                        "score": promoted_score,
                        "rerank_utility": boost,
                        "client_tier": tier,
                        "is_active_in_prompt": is_active,
                        "graph_boost": boost,
                        "graph_boost_via": anchor_item["canonical_id"],
                        "graph_boost_edge": edge_type,
                    }
                    new_idx = len(items)
                    items.append(promoted_entry)
                    by_cid[promoted_entry["canonical_id"]] = new_idx
                    by_norm_name.setdefault(p_name_norm, new_idx)
                    if limit > 0 and len(items) >= limit:
                        cutoff_score = sorted(float(it["score"]) for it in items)[limit - 1]
                    any_changed = True

        for it in items:
            it.pop("_pre_graph_score", None)
            it.pop("_pre_graph_utility", None)

        if not any_changed:
            return items

        tail = items[1:]
        if not dedup and not carbon and caller_client:
            tail.sort(
                key=lambda item: (
                    round(item["score"], 6),
                    item.get("client_tier", 3),
                    item["canonical_id"],
                )
            )
        else:
            tail.sort(
                key=lambda item: (
                    round(item["score"], 6),
                    0 if not item.get("is_active_in_prompt", False) else 1,
                    item["canonical_id"],
                )
            )
        return [items[0]] + tail


def refresh_index(vault, registry):
    with closing(WikiIndex(vault, registry)) as index:
        return index.refresh()
