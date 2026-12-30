"""Bind Phase 0 documentation to independently registered source locations."""

from collections import Counter
import hashlib
import json
from pathlib import Path
import threading

from engine.source_policy_superpowers import excluded_record
from engine.registry import normalized

_CACHE_LOCK = threading.RLock()
_RAW_JSON_CACHE: dict[str, tuple[tuple[str, int, int], object]] = {}
_INVENTORY_CACHE: dict[str, tuple[tuple[str, int, int], tuple[tuple[str, ...], dict]]] = {}


def load_raw_inventory(path):
    """Load and mtime-cache parsed JSON for phase0-canonical-inventory.json."""
    if path is None:
        return None
    p = Path(path)
    try:
        st = p.stat()
    except OSError:
        return None
    path_str = str(p.resolve())
    cache_key = (path_str, st.st_mtime_ns, st.st_size)
    with _CACHE_LOCK:
        cached = _RAW_JSON_CACHE.get(path_str)
        if cached is not None and cached[0] == cache_key:
            return cached[1]
    data = json.loads(p.read_text(encoding="utf-8-sig"))
    with _CACHE_LOCK:
        _RAW_JSON_CACHE[path_str] = (cache_key, data)
    return data


def current_revision(path, expected):
    try:
        return hashlib.sha256(Path(path).read_bytes()).hexdigest() == expected
    except OSError:
        return False


class CanonicalInventory:
    def __init__(self, path):
        if path is None:
            self.duplicate_ids = []
            self.items = {}
            return
        p = Path(path)
        try:
            st = p.stat()
        except OSError:
            self.duplicate_ids = []
            self.items = {}
            return
        path_str = str(p.resolve())
        cache_key = (path_str, st.st_mtime_ns, st.st_size)
        with _CACHE_LOCK:
            cached = _INVENTORY_CACHE.get(path_str)
            if cached is not None and cached[0] == cache_key:
                dup_ids, items_map = cached[1]
                self.duplicate_ids = list(dup_ids)
                self.items = dict(items_map)
                return
        raw = load_raw_inventory(p)
        items = raw["items"] if isinstance(raw, dict) and "items" in raw else []
        items = [item for item in items if not excluded_record(item)]
        counts = Counter(item["canonical_id"] for item in items)
        dup_ids = tuple(sorted(cid for cid, count in counts.items() if count > 1))
        items_map = {item["canonical_id"]: item for item in items
                     if counts[item["canonical_id"]] == 1}
        with _CACHE_LOCK:
            _INVENTORY_CACHE[path_str] = (cache_key, (dup_ids, items_map))
        self.duplicate_ids = list(dup_ids)
        self.items = dict(items_map)

    @classmethod
    def for_directory(cls, directory):
        directory = Path(directory).resolve()
        if directory.parts[-3:-1] == ("wiki", "entities"):
            return cls(directory.parents[2] / "output/phase0-canonical-inventory.json")
        return cls(None)

    def match_card(self, fields):
        item = self.items.get(fields.get("canonical_id"))
        if item and (
            fields.get("registry_id") == item["canonical_id"]
            and fields.get("kind") == item["kind"]
            and normalized(str(fields.get("capability", ""))) == item["key"]
            and fields.get("namespace") == item["namespace"]
            and fields.get("source_revision") == item["digest"]
            and fields.get("source_path") == item["source_path"]
        ):
            return item
        return None

    def skill_matches(self, registry, fields):
        item = self.match_card(fields)
        if not item or item["kind"] != "skill":
            return []
        rows = registry.resolve([item["key"]])[0]["matches"]
        bindings = []
        for row in rows:
            if row["digest"] != item["digest"]:
                continue
            locations = row.get("locations") or []
            if item["source_path"] in locations:
                if row["path"] != item["source_path"] and not current_revision(item["source_path"], item["digest"]):
                    continue
                bindings.append({**row, "canonical_id": item["canonical_id"]})
            elif locations and current_revision(locations[0], item["digest"]):
                bindings.append({**row, "path": locations[0], "canonical_id": item["canonical_id"]})
        return bindings
