"""Canonical deduplicated skill and plugin vault exporter for CapWiki Private."""
from __future__ import annotations

import argparse
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import sys

SKIP_DIRS = frozenset({
    ".git",
    "node_modules",
    "__pycache__",
    ".venv",
    "venv",
    ".pytest_cache",
    "target",
    "dist",
    "build",
    ".mypy_cache",
    ".ruff_cache",
    ".next",
    ".turbo",
    ".parcel-cache",
})

SECRET_FILENAMES = frozenset({
    ".env",
    ".env.local",
    ".env.development",
    ".env.production",
    ".env.staging",
    ".env.test",
    "credentials.json",
    "client_secret.json",
    "client_secrets.json",
    "service_account.json",
    "remote_auth.json",
    "token.json",
    "secrets.json",
    "auth.json",
    ".npmrc",
    ".pypirc",
    ".netrc",
    ".htpasswd",
    ".envrc",
    "id_rsa",
    "id_ed25519",
})

SECRET_EXTENSIONS = frozenset({
    ".pem",
    ".key",
    ".pfx",
    ".p12",
    ".kdbx",
    ".jks",
})

# High-confidence live token signatures (avoid false positives on short docs placeholders)
HIGH_CONFIDENCE_SECRET_RE = re.compile(
    r"(?:"
    r"ghp_[A-Za-z0-9]{30,}|"
    r"github_pat_[A-Za-z0-9_]{40,}|"
    r"gsk_[A-Za-z0-9]{30,}|"
    r"hf_[A-Za-z0-9]{24,}|"
    r"glpat-[A-Za-z0-9_-]{20,}|"
    r"nvapi-[A-Za-z0-9_-]{30,}|"
    r"ya29\.[A-Za-z0-9_-]{20,}|"
    r"sk-(?:proj-|live-|ant-|svcacct-|admin-|or-v1-)?[A-Za-z0-9_-]{20,}|"
    r"sk_live_[A-Za-z0-9]{16,}|"
    r"AIza[0-9A-Za-z_-]{35}|"
    r"xox[baprs]-[0-9A-Za-z-]{24,}|"
    r"AKIA[0-9A-Z]{16}"
    r")"
)

STANDALONE_SKILL_ROOTS = (
    ("shared_warm", ".agents/skills"),
    ("codex_warm", ".codex/skills"),
    ("antigravity_warm", ".gemini/config/skills"),
    ("antigravity_active", ".gemini/antigravity/skills"),
    ("antigravity_builtin", ".gemini/antigravity/builtin/skills"),
    ("opencode_warm", ".config/opencode/skills"),
    ("claude_warm", ".claude/skills"),
    ("cold", ".agents/cold-skills"),
)

CATALOG_REL_PATHS = (
    ("cold_index", ".agents/cold-skills/INDEX.md"),
    ("awesome_index", ".agents/cold-skills/AWESOME_INDEX.md"),
)


def _slugify(value: str) -> str:
    cleaned = re.sub(r"[^a-zA-Z0-9._-]+", "-", value.strip()).strip("-._").lower()
    return (cleaned[:48] or "skill")


def _is_link_or_junction(path: Path) -> bool:
    try:
        return path.is_symlink() or path.is_junction()
    except OSError:
        return False


def _norm_rel(rel_dir: Path, name: str) -> str:
    posix = (rel_dir / name).as_posix()
    return posix[2:] if posix.startswith("./") else posix
def _is_env_file(filename: str) -> bool:
    low = filename.lower()
    if low in {".env.example", ".env.sample", ".env.template"}:
        return False
    return low == ".env" or low.startswith(".env.")


def _is_secret_file(filename: str) -> bool:
    low = filename.lower()
    if low in {".env.example", ".env.sample", ".env.template"}:
        return False
    if low in SECRET_FILENAMES or _is_env_file(low):
        return True
    return any(low.endswith(ext) for ext in SECRET_EXTENSIONS)


def _env_to_example_bytes(raw_bytes: bytes) -> bytes:
    text = raw_bytes.decode("utf-8", errors="replace")
    out_lines = []
    for line in text.splitlines():
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            out_lines.append(line)
            continue
        if "=" in line:
            key, _ = line.split("=", 1)
            out_lines.append(f"{key.strip()}=")
        else:
            out_lines.append("# redacted")
    return ("\n".join(out_lines) + "\n").encode("utf-8")


MANIFEST_BVD_PATH_RE = re.compile(
    r"(?:[A-Za-z]:[/\\]{1,2}Users[/\\]{1,2}[^/\\\"'\s]+|/(?:Users|home)/[^/\"'\s]+)",
    re.IGNORECASE,
)

EXPORTED_HOME_PREFIXES = tuple(rel for _, rel in STANDALONE_SKILL_ROOTS) + (
    ".gemini/config/plugins",
    ".codex/plugins/cache",
    ".gemini/config/agents",
)


def _is_under_exported_root(rel_posix: str) -> bool:
    norm = rel_posix.strip("/")
    for prefix in EXPORTED_HOME_PREFIXES:
        p = prefix.strip("/")
        if norm == p or norm.startswith(p + "/"):
            return True
    return False


def _rel_source_label(fp: Path, *, home_dir: Path | None, root_dir: Path) -> str:
    if home_dir is not None:
        try:
            return fp.resolve().relative_to(home_dir.resolve()).as_posix()
        except (OSError, ValueError):
            try:
                return fp.relative_to(home_dir).as_posix()
            except ValueError:
                pass
    try:
        return fp.relative_to(root_dir).as_posix()
    except ValueError:
        return fp.name


def find_unresolved_junctions(
    manifest: dict,
    *,
    include_optional_plugins: bool = True,
    existing_home: Path | None = None,
    repo_root: Path | None = None,
) -> list[dict]:
    provided: set[str] = set()
    for pl in manifest.get("placements", []):
        t = str(pl.get("target_rel_home", "")).strip("/")
        if t:
            provided.add(t)
    plugin_entries = list(manifest.get("plugins", []))
    if include_optional_plugins:
        plugin_entries.extend(manifest.get("optional_plugins", []))
    for entry in plugin_entries:
        t = str(entry.get("target_rel_home", "")).strip("/")
        if t:
            provided.add(t)
    for entry in manifest.get("catalog_files", []):
        t = str(entry.get("target_rel_home", "")).strip("/")
        if t:
            provided.add(t)
    for entry in manifest.get("standalone_agents", []):
        t = str(entry.get("target_rel_home", "")).strip("/")
        if t:
            provided.add(t)
    if repo_root is not None:
        pr_home = Path(repo_root) / "private-runtime" / "home"
        if pr_home.is_dir():
            for dp, _, _ in os.walk(pr_home):
                rel = Path(dp).relative_to(pr_home).as_posix().strip("/")
                if rel and rel != ".":
                    provided.add(rel)
        comp_skills = Path(repo_root) / "companion" / "skills"
        if comp_skills.is_dir():
            for child in comp_skills.iterdir():
                if child.is_dir():
                    provided.add(f".agents/skills/{child.name}")

    unresolved: list[dict] = []
    for j in manifest.get("junctions", []):
        target = str(j.get("target_rel_home", "")).strip("/")
        if not target:
            unresolved.append(j)
            continue
        if target in provided:
            continue
        if any(p.startswith(target + "/") or target.startswith(p + "/") for p in provided):
            continue
        if existing_home is not None and (Path(existing_home) / Path(target)).exists():
            continue
        unresolved.append(j)
    return unresolved


def _redact_inline_tokens_if_text(path: Path, raw_bytes: bytes) -> tuple[bytes, bool]:
    # Skip binary files; scan all UTF-8 text files consistently with assert_vault_hygiene
    if b"\x00" in raw_bytes[:4096]:
        return raw_bytes, False
    try:
        text = raw_bytes.decode("utf-8")
    except UnicodeDecodeError:
        return raw_bytes, False
    if not HIGH_CONFIDENCE_SECRET_RE.search(text):
        return raw_bytes, False
    redacted = HIGH_CONFIDENCE_SECRET_RE.sub("<REDACTED_SECRET_TOKEN>", text)
    return redacted.encode("utf-8"), True


def _collect_filtered_files(
    root_dir: Path,
    *,
    stop_at_child_skills: bool,
    max_file_bytes: int,
    home_dir: Path | None = None,
) -> tuple[list[tuple[str, bytes]], list[dict]]:
    """Collect (rel_posix_path, sanitized_bytes) sorted deterministically."""
    collected: dict[str, bytes] = {}
    sanitized_notes: list[dict] = []

    for dirpath, dirnames, filenames in os.walk(root_dir, followlinks=False):
        cur = Path(dirpath)
        # Filter skipped directories and symlinks/junctions inside packages
        kept_dirs = []
        for d in sorted(dirnames):
            if d in SKIP_DIRS:
                continue
            dp = cur / d
            if _is_link_or_junction(dp):
                continue
            if stop_at_child_skills and (dp / "SKILL.md").is_file():
                continue
            kept_dirs.append(d)
        dirnames[:] = kept_dirs

        for fn in sorted(filenames):
            fp = cur / fn
            if _is_link_or_junction(fp):
                continue
            try:
                st = fp.stat()
            except OSError:
                continue
            if st.st_size > max_file_bytes:
                sanitized_notes.append({
                    "action": "skipped_oversized",
                    "source": _rel_source_label(fp, home_dir=home_dir, root_dir=root_dir),
                    "bytes": st.st_size,
                })
                continue

            rel_dir = cur.relative_to(root_dir)
            if _is_env_file(fn):
                try:
                    raw = fp.read_bytes()
                except OSError:
                    continue
                ex_rel = _norm_rel(rel_dir, ".env.example")
                env_example = _env_to_example_bytes(raw)
                collected[ex_rel] = collected.get(ex_rel, b"") + env_example
                sanitized_notes.append({
                    "action": "env_to_example",
                    "source": _rel_source_label(fp, home_dir=home_dir, root_dir=root_dir),
                    "replacement": ex_rel,
                })
                continue

            if _is_secret_file(fn):
                sanitized_notes.append({
                    "action": "excluded_secret_file",
                    "source": _rel_source_label(fp, home_dir=home_dir, root_dir=root_dir),
                })
                continue

            try:
                raw = fp.read_bytes()
            except OSError:
                continue
            clean_bytes, was_redacted = _redact_inline_tokens_if_text(fp, raw)
            if was_redacted:
                sanitized_notes.append({
                    "action": "redacted_inline_token",
                    "source": _rel_source_label(fp, home_dir=home_dir, root_dir=root_dir),
                })
            rel_posix = _norm_rel(rel_dir, fn)
            collected[rel_posix] = clean_bytes

    items = sorted(collected.items(), key=lambda kv: kv[0])
    return items, sanitized_notes


def _compute_tree_digest(files: list[tuple[str, bytes]]) -> str:
    h = hashlib.sha256()
    for rel_posix, data in files:
        h.update(rel_posix.encode("utf-8"))
        h.update(b"\x00")
        h.update(hashlib.sha256(data).digest())
        h.update(b"\n")
    return h.hexdigest()


def _write_collected_files(dest_dir: Path, files: list[tuple[str, bytes]]) -> int:
    total_bytes = 0
    for rel_posix, data in files:
        out_file = dest_dir / Path(rel_posix)
        out_file.parent.mkdir(parents=True, exist_ok=True)
        out_file.write_bytes(data)
        total_bytes += len(data)
    return total_bytes


def _find_skill_dirs_in_root(root_dir: Path, authorized_home: Path) -> tuple[list[tuple[str, Path]], list[dict]]:
    """Walk a standalone skill root, recording junctions/links separately and returning concrete skill folders."""
    skill_dirs: list[tuple[str, Path]] = []
    junctions: list[dict] = []

    if not root_dir.exists():
        return skill_dirs, junctions

    if _is_link_or_junction(root_dir):
        try:
            target = root_dir.resolve(strict=True)
            rel_target = target.relative_to(authorized_home.resolve()).as_posix()
            junctions.append({
                "link_rel_home": root_dir.relative_to(authorized_home).as_posix(),
                "target_rel_home": rel_target,
            })
        except (OSError, ValueError):
            pass
        return skill_dirs, junctions

    stack = [root_dir]
    while stack:
        cur = stack.pop()
        try:
            entries = sorted(os.scandir(cur), key=lambda e: e.name)
        except OSError:
            continue

        has_skill_md = any(e.name == "SKILL.md" and e.is_file(follow_symlinks=False) for e in entries)
        if has_skill_md and cur != root_dir:
            rel_in_root = cur.relative_to(root_dir).as_posix()
            skill_dirs.append((rel_in_root, cur))

        subdirs = []
        for entry in entries:
            if entry.name in SKIP_DIRS:
                continue
            ep = Path(entry.path)
            if _is_link_or_junction(ep):
                try:
                    target = ep.resolve(strict=True)
                    if target.is_dir():
                        rel_target = target.relative_to(authorized_home.resolve()).as_posix()
                        if _is_under_exported_root(rel_target):
                            junctions.append({
                                "link_rel_home": ep.relative_to(authorized_home).as_posix(),
                                "target_rel_home": rel_target,
                            })
                        elif (target / "SKILL.md").is_file():
                            # Target lives outside exported roots (e.g. AppData/Roaming/twg or tools/):
                            # materialize as a concrete skill placement so installs never create dangling junctions.
                            rel_in_root = ep.relative_to(root_dir).as_posix()
                            skill_dirs.append((rel_in_root, target))
                    elif (ep / "SKILL.md").is_file():
                        # External symlinked skill outside home: export its content as concrete placement
                        rel_in_root = ep.relative_to(root_dir).as_posix()
                        skill_dirs.append((rel_in_root, target))
                except (OSError, ValueError):
                    if ep.is_dir() and (ep / "SKILL.md").is_file():
                        try:
                            skill_dirs.append((ep.relative_to(root_dir).as_posix(), ep.resolve(strict=True)))
                        except OSError:
                            pass
                continue
            if entry.is_dir(follow_symlinks=False):
                subdirs.append(ep)
        stack.extend(reversed(subdirs))

    return skill_dirs, junctions


def export_vault(
    dest_vault_dir: Path,
    *,
    home_dir: Path | None = None,
    include_optional_superpowers: bool = True,
    max_file_mb: int = 95,
) -> dict:
    home = Path(home_dir) if home_dir is not None else Path.home()
    out = Path(dest_vault_dir)
    if out.exists():
        if not out.is_dir():
            raise ValueError(f"Refusing to overwrite non-directory destination: {out}")
        if any(out.iterdir()) and not (out / "VAULT-MANIFEST.json").is_file():
            raise ValueError(f"Refusing to overwrite non-empty directory without VAULT-MANIFEST.json: {out}")
        shutil.rmtree(out)
    out.mkdir(parents=True, exist_ok=True)

    max_file_bytes = max_file_mb * 1024 * 1024

    packages_by_digest: dict[str, dict] = {}
    placements: list[dict] = []
    junctions: list[dict] = []
    plugins: list[dict] = []
    optional_plugins: list[dict] = []
    catalog_files: list[dict] = []
    standalone_agents: list[dict] = []
    sanitized_log: list[dict] = []

    # 1. Standalone skill roots (deduplicated into packages/)
    for source_label, root_rel in STANDALONE_SKILL_ROOTS:
        root_path = home / Path(root_rel)
        found_skills, found_junctions = _find_skill_dirs_in_root(root_path, home)
        junctions.extend(found_junctions)

        for rel_in_root, folder in found_skills:
            if "superpowers" in folder.parts and source_label != "cold":
                # Keep Superpowers isolated in optional-plugins per live policy
                continue
            files, notes = _collect_filtered_files(
                folder,
                stop_at_child_skills=True,
                max_file_bytes=max_file_bytes,
                home_dir=home,
            )
            sanitized_log.extend(notes)
            if not any(rel == "SKILL.md" for rel, _ in files):
                continue

            digest = _compute_tree_digest(files)
            pkg = packages_by_digest.get(digest)
            if pkg is None:
                slug_base = _slugify(Path(rel_in_root).name)
                pkg_folder_name = f"{slug_base}--{digest[:8]}"
                vault_rel = f"packages/{pkg_folder_name}"
                written_bytes = _write_collected_files(out / vault_rel, files)
                pkg = {
                    "digest": digest,
                    "slug": pkg_folder_name,
                    "vault_path": vault_rel,
                    "file_count": len(files),
                    "bytes": written_bytes,
                }
                packages_by_digest[digest] = pkg

            placements.append({
                "source": source_label,
                "root_rel_home": root_rel,
                "rel_path": rel_in_root,
                "target_rel_home": f"{root_rel}/{rel_in_root}",
                "digest": digest,
                "vault_path": pkg["vault_path"],
            })

    # 2. Antigravity plugin containers (.gemini/config/plugins/*)
    agy_plugins_root = home / ".gemini/config/plugins"
    if agy_plugins_root.is_dir():
        for entry in sorted(agy_plugins_root.iterdir(), key=lambda p: p.name.lower()):
            if not entry.is_dir() or entry.name in SKIP_DIRS:
                continue
            is_superpowers = entry.name.lower() == "superpowers"
            if is_superpowers and not include_optional_superpowers:
                continue
            files, notes = _collect_filtered_files(
                entry,
                stop_at_child_skills=False,
                max_file_bytes=max_file_bytes,
                home_dir=home,
            )
            sanitized_log.extend(notes)
            if not files:
                continue
            bucket = "optional-plugins" if is_superpowers else "plugins"
            vault_rel = f"{bucket}/antigravity/{entry.name}"
            written_bytes = _write_collected_files(out / vault_rel, files)
            rec = {
                "runtime": "antigravity",
                "name": entry.name,
                "target_rel_home": f".gemini/config/plugins/{entry.name}",
                "vault_path": vault_rel,
                "file_count": len(files),
                "bytes": written_bytes,
            }
            if is_superpowers:
                optional_plugins.append(rec)
            else:
                plugins.append(rec)

    # 3. Codex plugin cache containers (.codex/plugins/cache/<market>/<plugin>/<ver>)
    codex_cache_root = home / ".codex/plugins/cache"
    if codex_cache_root.is_dir():
        for market_dir in sorted(codex_cache_root.iterdir(), key=lambda p: p.name.lower()):
            if not market_dir.is_dir():
                continue
            for plugin_dir in sorted(market_dir.iterdir(), key=lambda p: p.name.lower()):
                if not plugin_dir.is_dir():
                    continue
                for ver_dir in sorted(plugin_dir.iterdir(), key=lambda p: p.name.lower()):
                    if not ver_dir.is_dir():
                        continue
                    is_superpowers = plugin_dir.name.lower() == "superpowers"
                    if is_superpowers and not include_optional_superpowers:
                        continue
                    files, notes = _collect_filtered_files(
                        ver_dir,
                        stop_at_child_skills=False,
                        max_file_bytes=max_file_bytes,
                        home_dir=home,
                    )
                    sanitized_log.extend(notes)
                    if not files:
                        continue
                    bucket = "optional-plugins" if is_superpowers else "plugins"
                    rel_cache = f"{market_dir.name}/{plugin_dir.name}/{ver_dir.name}"
                    vault_rel = f"{bucket}/codex-cache/{rel_cache}"
                    written_bytes = _write_collected_files(out / vault_rel, files)
                    rec = {
                        "runtime": "codex_cache",
                        "marketplace": market_dir.name,
                        "name": plugin_dir.name,
                        "version": ver_dir.name,
                        "target_rel_home": f".codex/plugins/cache/{rel_cache}",
                        "vault_path": vault_rel,
                        "file_count": len(files),
                        "bytes": written_bytes,
                    }
                    if is_superpowers:
                        optional_plugins.append(rec)
                    else:
                        plugins.append(rec)

    # 4. Markdown catalogs (INDEX.md, AWESOME_INDEX.md)
    for label, rel_cat in CATALOG_REL_PATHS:
        cat_path = home / Path(rel_cat)
        if cat_path.is_file():
            raw, _ = _redact_inline_tokens_if_text(cat_path, cat_path.read_bytes())
            vault_rel = f"catalogs/{cat_path.name}"
            dest_cat = out / vault_rel
            dest_cat.parent.mkdir(parents=True, exist_ok=True)
            dest_cat.write_bytes(raw)
            catalog_files.append({
                "catalog": label,
                "target_rel_home": rel_cat,
                "vault_path": vault_rel,
                "bytes": len(raw),
            })

    # 5. Standalone Antigravity agents (.gemini/config/agents/*.md)
    agents_dir = home / ".gemini/config/agents"
    if agents_dir.is_dir():
        for md in sorted(agents_dir.glob("*.md")):
            if md.is_file():
                raw, _ = _redact_inline_tokens_if_text(md, md.read_bytes())
                vault_rel = f"agents/antigravity/{md.name}"
                dest_md = out / vault_rel
                dest_md.parent.mkdir(parents=True, exist_ok=True)
                dest_md.write_bytes(raw)
                standalone_agents.append({
                    "name": md.stem,
                    "target_rel_home": f".gemini/config/agents/{md.name}",
                    "vault_path": vault_rel,
                    "bytes": len(raw),
                })

    packages_list = sorted(packages_by_digest.values(), key=lambda p: p["slug"])
    total_pkg_bytes = sum(p["bytes"] for p in packages_list)
    total_plugin_bytes = sum(p["bytes"] for p in plugins) + sum(p["bytes"] for p in optional_plugins)

    # Deduplicate junctions
    seen_j = set()
    unique_junctions = []
    for j in junctions:
        key = (j["link_rel_home"], j["target_rel_home"])
        if key not in seen_j:
            seen_j.add(key)
            unique_junctions.append(j)

    manifest = {
        "version": 1,
        "created_utc": datetime.now(timezone.utc).isoformat(),
        "summary": {
            "unique_skill_packages": len(packages_list),
            "total_skill_placements": len(placements),
            "recorded_junctions": len(unique_junctions),
            "plugin_containers": len(plugins),
            "optional_plugin_containers": len(optional_plugins),
            "catalog_files": len(catalog_files),
            "standalone_agents": len(standalone_agents),
            "packages_megabytes": round(total_pkg_bytes / (1024 * 1024), 2),
            "plugins_megabytes": round(total_plugin_bytes / (1024 * 1024), 2),
            "sanitized_items": len(sanitized_log),
        },
        "packages": packages_list,
        "placements": placements,
        "junctions": unique_junctions,
        "plugins": plugins,
        "optional_plugins": optional_plugins,
        "catalog_files": catalog_files,
        "standalone_agents": standalone_agents,
        "sanitized_log": sanitized_log,
    }

    (out / "VAULT-MANIFEST.json").write_text(
        json.dumps(manifest, indent=2, ensure_ascii=False) + "\n",
        encoding="utf-8",
    )
    return manifest


def assert_vault_hygiene(dest_vault_dir: Path, *, max_file_mb: int = 95) -> dict:
    vault = Path(dest_vault_dir)
    max_bytes = max_file_mb * 1024 * 1024
    secret_files: list[str] = []
    secret_tokens: list[str] = []
    oversized_files: list[dict] = []
    forbidden_dirs: list[str] = []
    total_files = 0
    total_bytes = 0

    for dirpath, dirnames, filenames in os.walk(vault):
        cur = Path(dirpath)
        for d in dirnames:
            if d in SKIP_DIRS:
                forbidden_dirs.append(str((cur / d).relative_to(vault)))
        dirnames[:] = [d for d in dirnames if d not in SKIP_DIRS and not _is_link_or_junction(cur / d)]
        for fn in filenames:
            fp = cur / fn
            rel = fp.relative_to(vault).as_posix()
            total_files += 1
            sz = fp.stat().st_size
            total_bytes += sz
            if sz > max_bytes:
                oversized_files.append({"path": rel, "bytes": sz})
            if _is_secret_file(fn):
                secret_files.append(rel)
            elif rel != "VAULT-MANIFEST.json":
                raw = fp.read_bytes()
                if b"\x00" not in raw[:4096]:
                    try:
                        txt = raw.decode("utf-8")
                        if HIGH_CONFIDENCE_SECRET_RE.search(txt):
                            secret_tokens.append(rel)
                    except UnicodeDecodeError:
                        pass

    manifest_path_hits: list[str] = []
    unresolved_junctions: list[dict] = []
    manifest_file = vault / "VAULT-MANIFEST.json"
    if manifest_file.is_file():
        manifest_text = manifest_file.read_text(encoding="utf-8", errors="replace")
        for match in MANIFEST_BVD_PATH_RE.finditer(manifest_text):
            hit = match.group(0)
            if hit not in manifest_path_hits:
                manifest_path_hits.append(hit)
        try:
            manifest_data = json.loads(manifest_text)
        except ValueError:
            manifest_data = {}
        if isinstance(manifest_data, dict):
            unresolved_junctions = find_unresolved_junctions(manifest_data, include_optional_plugins=True)

    ok = not (
        secret_files
        or secret_tokens
        or oversized_files
        or forbidden_dirs
        or manifest_path_hits
        or unresolved_junctions
    )
    return {
        "ok": ok,
        "total_files": total_files,
        "total_megabytes": round(total_bytes / (1024 * 1024), 2),
        "secret_files": secret_files,
        "secret_tokens": secret_tokens,
        "oversized_files": oversized_files,
        "forbidden_dirs": forbidden_dirs,
        "manifest_path_hits": manifest_path_hits,
        "unresolved_junctions": unresolved_junctions,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Export deduplicated secret-free CapWiki skill vault.")
    parser.add_argument("--output", required=True, help="Output skill-vault directory path")
    parser.add_argument("--home", default=None, help="Source home directory (defaults to current user home)")
    parser.add_argument("--max-file-mb", type=int, default=95, help="Max single file size in MB (default 95)")
    parser.add_argument("--no-optional-superpowers", action="store_true", help="Skip optional superpowers export")
    args = parser.parse_args(argv)

    out_dir = Path(args.output).resolve()
    home_dir = Path(args.home).resolve() if args.home else Path.home()
    manifest = export_vault(
        out_dir,
        home_dir=home_dir,
        include_optional_superpowers=not args.no_optional_superpowers,
        max_file_mb=args.max_file_mb,
    )
    hygiene = assert_vault_hygiene(out_dir, max_file_mb=args.max_file_mb)
    print(json.dumps({"summary": manifest["summary"], "hygiene": hygiene}, indent=2))
    return 0 if hygiene["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
