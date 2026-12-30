from contextlib import contextmanager
import json
import math
import os
import threading
import time
from pathlib import Path

from engine.registry import Registry

home = Path(os.environ.get("CAPWIKI_TARGET_HOME") or Path.home())
ROOTS = [
    ("shared_warm", home / ".agents/skills"),
    ("antigravity_warm", home / ".gemini/config/skills"),
    ("antigravity_plugins", home / ".gemini/config/plugins"),
    ("antigravity_active", home / ".gemini/antigravity/skills"),
    ("antigravity_builtin", home / ".gemini/antigravity/builtin/skills"),
    ("antigravity_builtin_plugins", home / ".gemini/antigravity/builtin/plugins"),
    ("cold", home / ".agents/cold-skills"),
]

OTHER_RUNTIME_ROOTS = [
    ("codex_warm", home / ".codex/skills"),
    ("opencode_warm", home / ".config/opencode/skills"),
    ("claude_code_warm", home / ".claude/skills"),
    ("plugin_cache", home / ".codex/plugins/cache"),
]

_OTHER_RUNTIME_CLIENTS = frozenset({"codex", "opencode", "claude-code", "locally-uncensored"})


def should_include_other_runtimes(client: str | None) -> bool:
    if not client:
        return False
    norm = str(client).strip().lower().replace("_", "-")
    return norm in _OTHER_RUNTIME_CLIENTS


def _resolve_vault_root(vault=None) -> Path | None:
    if vault is not None:
        return Path(vault).resolve()
    env_vault = (os.environ.get("ACW_VAULT_ROOT") or os.environ.get("ACW_VAULT") or "").strip()
    if env_vault:
        return Path(env_vault).resolve()
    return None


def get_vault_and_bundled_roots(*, vault=None) -> list[tuple[str, Path]]:
    extra: list[tuple[str, Path]] = []
    vault_root = _resolve_vault_root(vault)
    if vault_root is not None:
        extra.append(("inactive_store", vault_root / "inactive-skills"))
        extra.append(("vault_skills", vault_root / "skills"))
    bundled_raw = (os.environ.get("ACW_BUNDLED_SKILLS_DIR") or "").strip()
    if bundled_raw:
        extra.append(("bundled_skills", Path(bundled_raw).resolve()))
    return extra


def get_roots(*, include_other_runtimes=False, vault=None):
    combined = list(ROOTS) + get_vault_and_bundled_roots(vault=vault)
    if include_other_runtimes:
        combined.extend(OTHER_RUNTIME_ROOTS)
    return combined

CATALOGS = [
    ("cold_index", home / ".agents/cold-skills/INDEX.md"),
    ("awesome_index", home / ".agents/cold-skills/AWESOME_INDEX.md"),
]


def refresh(registry, *, roots=None, catalogs=None, include_other_runtimes=False):
    active_roots = get_roots(include_other_runtimes=include_other_runtimes) if roots is None else roots
    active_catalogs = CATALOGS if catalogs is None else catalogs
    started = time.perf_counter()
    registry.scan(active_roots)
    catalog_summary = registry.ingest_catalogs(active_catalogs)
    return {
        "seconds": round(time.perf_counter() - started, 3),
        "counts": registry.counts(),
        "distinct_names": registry.db.execute("SELECT COUNT(DISTINCT key) FROM skills").fetchone()[0],
        "diagnostics": len(registry.errors),
        "diagnostic_causes": registry.diagnostic_summary(),
        "catalogs": catalog_summary,
        "reused": registry.reused,
    }


_FP_SKIP_DIRS = frozenset({".git", "node_modules", ".venv", "__pycache__"})


def _root_fingerprint(root: Path):
    if not root.is_dir():
        return None
    import hashlib
    h = hashlib.sha256()
    dir_count = 0
    skill_count = 0
    for dirpath, dirnames, filenames in os.walk(root, followlinks=False):
        dirnames[:] = sorted(
            d for d in dirnames
            if d not in _FP_SKIP_DIRS
            and not (Path(dirpath) / d).is_symlink()
            and not (Path(dirpath) / d).is_junction()
        )
        dp = Path(dirpath)
        try:
            st = dp.stat()
            rel_d = dp.relative_to(root).as_posix()
            h.update(f"D:{rel_d}:{st.st_mtime_ns}\n".encode("utf-8", errors="replace"))
            dir_count += 1
        except OSError:
            continue
        if "SKILL.md" in filenames:
            sf = dp / "SKILL.md"
            try:
                sst = sf.stat()
                rel_f = sf.relative_to(root).as_posix()
                h.update(f"F:{rel_f}:{sst.st_mtime_ns}:{sst.st_size}\n".encode("utf-8", errors="replace"))
                skill_count += 1
            except OSError:
                continue
    return [dir_count, skill_count, h.hexdigest()[:16]]


def compute_fingerprint(roots=None, catalogs=None, *, include_other_runtimes=False):
    """Fast deterministic recursive fingerprint of skill roots and catalog files."""
    active_roots = get_roots(include_other_runtimes=include_other_runtimes) if roots is None else roots
    active_catalogs = CATALOGS if catalogs is None else catalogs
    fp = {"roots": {}, "catalogs": {}, "source_rules": 4}
    for label, root in active_roots:
        fp["roots"][label] = _root_fingerprint(Path(root))
    for label, cat in active_catalogs:
        p = Path(cat)
        try:
            st = p.stat()
            fp["catalogs"][label] = [st.st_mtime_ns, st.st_size]
        except OSError:
            fp["catalogs"][label] = None
    return fp


@contextmanager
def _fingerprint_lock(lock_path: Path, *, timeout: float = 30.0, stale_seconds: float = 120.0):
    """Cross-process Windows-safe lock file using atomic O_CREAT|O_EXCL."""
    lock_path = Path(lock_path)
    lock_path.parent.mkdir(parents=True, exist_ok=True)
    deadline = time.monotonic() + timeout
    delay = 0.01
    acquired = False
    while True:
        try:
            fd = os.open(str(lock_path), os.O_CREAT | os.O_EXCL | os.O_RDWR)
            try:
                os.write(fd, f"{os.getpid()}\n".encode("ascii"))
            finally:
                os.close(fd)
            acquired = True
            break
        except (FileExistsError, PermissionError):
            try:
                age = time.time() - lock_path.stat().st_mtime
                if age > stale_seconds:
                    try:
                        lock_path.unlink(missing_ok=True)
                    except OSError:
                        pass
                    continue
            except FileNotFoundError:
                continue
            except OSError:
                pass
            if time.monotonic() >= deadline:
                raise TimeoutError(f"Timed out waiting for lock {lock_path}")
            time.sleep(delay)
            delay = min(delay * 1.5, 0.05)
    try:
        yield lock_path
    finally:
        if acquired:
            try:
                lock_path.unlink(missing_ok=True)
            except OSError:
                pass


def _atomic_write_json(target: Path, payload) -> None:
    """Atomically write JSON via same-directory temp file, fsync, and os.replace."""
    target = Path(target)
    target.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = target.parent / f"{target.name}.{os.getpid()}.{threading.get_ident()}.tmp"
    content = json.dumps(payload, indent=2)
    try:
        with open(tmp_path, "w", encoding="utf-8") as fh:
            fh.write(content)
            fh.flush()
            os.fsync(fh.fileno())
        for attempt in range(10):
            try:
                os.replace(tmp_path, target)
                return
            except PermissionError:
                if attempt == 9:
                    raise
                time.sleep(0.01)
    except Exception:
        try:
            tmp_path.unlink(missing_ok=True)
        except OSError:
            pass
        raise


def _read_fingerprint(fp_path: Path):
    if not fp_path.is_file():
        return None
    try:
        return json.loads(fp_path.read_text(encoding="utf-8"))
    except Exception:
        return None


def _fingerprint_ttl_seconds() -> float:
    raw = os.environ.get("ACW_FINGERPRINT_TTL_SEC", "90.0").strip()
    try:
        val = float(raw)
    except ValueError:
        return 90.0
    if not math.isfinite(val):
        return 90.0
    return max(0.0, val)


def _strip_checked_at(fp):
    if not isinstance(fp, dict):
        return fp
    return {k: v for k, v in fp.items() if k != "checked_at"}


def ensure_fresh_inventory(
    vault,
    *,
    roots=None,
    catalogs=None,
    force=False,
    force_refresh=False,
    include_other_runtimes=False,
):
    """Automatically refresh inventory.sqlite when missing or when roots/catalogs changed."""
    effective_force = bool(force or force_refresh)
    active_catalogs = CATALOGS if catalogs is None else catalogs
    output = Path(vault) / "output"
    output.mkdir(parents=True, exist_ok=True)
    db_path = output / "inventory.sqlite"
    fp_path = output / "inventory-fingerprint.json"
    lock_path = output / "inventory-fingerprint.lock"

    ttl = _fingerprint_ttl_seconds()
    previous_fp = _read_fingerprint(fp_path)
    prev_roots = (
        previous_fp.get("roots")
        if isinstance(previous_fp, dict) and isinstance(previous_fp.get("roots"), dict)
        else {}
    )
    other_labels = tuple(label for label, _ in OTHER_RUNTIME_ROOTS)
    effective_include_other = bool(include_other_runtimes)
    if roots is None and not effective_include_other and any(label in prev_roots for label in other_labels):
        effective_include_other = True
    active_roots = (
        get_roots(include_other_runtimes=effective_include_other, vault=vault)
        if roots is None
        else roots
    )
    other_roots_covered = (
        roots is not None
        or (
            all(label in prev_roots for label, _ in active_roots)
            and (
                not effective_include_other
                or all(label in prev_roots for label in other_labels)
            )
        )
    )
    if (
        not effective_force
        and ttl > 0.0
        and db_path.is_file()
        and isinstance(previous_fp, dict)
        and other_roots_covered
    ):
        checked_at = previous_fp.get("checked_at")
        if (
            isinstance(checked_at, (int, float))
            and not isinstance(checked_at, bool)
            and math.isfinite(checked_at)
            and 0.0 <= (time.time() - float(checked_at)) < ttl
        ):
            return {"refreshed": False, "reason": "ttl_valid"}

    current_fp = compute_fingerprint(active_roots, active_catalogs)
    needs_refresh = effective_force or (not db_path.is_file()) or (current_fp != _strip_checked_at(previous_fp))
    if not needs_refresh:
        with _fingerprint_lock(lock_path):
            _atomic_write_json(fp_path, {**current_fp, "checked_at": time.time()})
        return {"refreshed": False, "reason": "up_to_date"}
    with _fingerprint_lock(lock_path):
        previous_fp = _read_fingerprint(fp_path)
        needs_refresh = effective_force or (not db_path.is_file()) or (current_fp != _strip_checked_at(previous_fp))
        if not needs_refresh:
            _atomic_write_json(fp_path, {**current_fp, "checked_at": time.time()})
            return {"refreshed": False, "reason": "up_to_date"}
        registry = Registry(db_path)
        try:
            stats = refresh(registry, roots=active_roots, catalogs=active_catalogs)
            _atomic_write_json(fp_path, {**current_fp, "checked_at": time.time()})
            return {"refreshed": True, "reason": "fingerprint_changed" if previous_fp else "initial_build", **stats}
        finally:
            registry.close()


if __name__ == "__main__":
    output = Path(__file__).resolve().parents[1] / "output"
    output.mkdir(exist_ok=True)
    print(json.dumps(ensure_fresh_inventory(output.parent, force=True), indent=2))
