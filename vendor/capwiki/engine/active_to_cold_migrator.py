"""Reversible Active -> Cold Migration Engine with SHA-256 Provenance & Lossless Rollback.

Guarantees:
1. Moves all standalone Active skills into `~/.agents/cold-skills/<name>`.
2. Zero data loss: when Cold or multiple Active roots hold diverged copies of `<name>`,
   EVERY pre-existing folder (Active and Cold) is archived byte-for-byte inside `backup_dir`
   before unifying into `cold_root/<name>` (selecting the highest-priority Active winner
   while merging any non-overlapping accessory files from sibling/Cold copies).
3. Safe junction handling: removes Active junctions with `os.rmdir` (never recurses into targets),
   and retargets inbound cross-runtime junctions (`.config/opencode/skills`, `.claude/skills`, `.kiro/skills`)
   to `cold_root/<name>` so external runtimes do not break.
4. Updates `skills.json` so Antigravity stops pre-loading standalone skills while preserving `"plugins"`.
5. Deterministic `rollback_migration(manifest_path)` restores byte-exact Active, Cold, junction, and `skills.json` state.
"""
from __future__ import annotations

import hashlib
import json
import os
import shutil
import subprocess
import threading
import time
from pathlib import Path
from typing import Any

PRIORITY_BY_ROOT = {
    "gemini_config_skills": 0,
    "antigravity_skills": 1,
    "agents_skills": 2,
    "gemini_skills": 3,
}


def default_active_roots(home: Path | None = None) -> list[tuple[str, Path]]:
    h = home or Path.home()
    return [
        ("gemini_config_skills", h / ".gemini" / "config" / "skills"),
        ("antigravity_skills", h / ".gemini" / "antigravity" / "skills"),
        ("agents_skills", h / ".agents" / "skills"),
        ("gemini_skills", h / ".gemini" / "skills"),
    ]


def default_inbound_roots(home: Path | None = None) -> list[tuple[str, Path]]:
    h = home or Path.home()
    return [
        ("opencode_skills", h / ".config" / "opencode" / "skills"),
        ("claude_skills", h / ".claude" / "skills"),
        ("kiro_skills", h / ".kiro" / "skills"),
        ("cursor_skills", h / ".cursor" / "skills"),
        ("copilot_skills", h / ".copilot" / "skills"),
        ("hermes_skills", h / ".hermes" / "skills"),
    ]


def _is_link(path: Path) -> bool:
    return path.is_symlink() or path.is_junction()


def _read_link_target(path: Path) -> str:
    try:
        raw = os.readlink(path)
        if raw.startswith("\\\\?\\"):
            raw = raw[4:]
        return raw
    except OSError:
        try:
            return str(path.resolve())
        except OSError:
            return ""


def _remove_link(path: Path) -> None:
    if path.is_junction():
        os.rmdir(path)
    elif path.is_symlink():
        try:
            os.unlink(path)
        except PermissionError:
            os.rmdir(path)


def _create_junction(link: Path, target: Path) -> None:
    link.parent.mkdir(parents=True, exist_ok=True)
    subprocess.run(
        ["cmd.exe", "/c", "mklink", "/J", str(link), str(target)],
        check=True,
        capture_output=True,
        text=True,
    )


def _tree_digest(folder: Path) -> tuple[str, int, int]:
    h = hashlib.sha256()
    files = 0
    total_bytes = 0
    for root, dirs, fnames in os.walk(folder, followlinks=False):
        dirs[:] = sorted(d for d in dirs if not _is_link(Path(root) / d))
        for fn in sorted(fnames):
            fp = Path(root) / fn
            if _is_link(fp):
                continue
            rel = fp.relative_to(folder).as_posix()
            data = fp.read_bytes()
            h.update(rel.encode("utf-8") + b"\0")
            h.update(hashlib.sha256(data).digest())
            files += 1
            total_bytes += len(data)
    return h.hexdigest(), files, total_bytes


def _rmtree_force(target: Path) -> None:
    def _onerror(func, path, exc_info):
        os.chmod(path, 0o700)
        func(path)

    if _is_link(target):
        _remove_link(target)
    elif target.exists():
        shutil.rmtree(target, onexc=lambda fn, p, exc: _onerror(fn, p, exc))


def _copy_tree_resilient(src: Path, dst: Path) -> list[str]:
    """Copy directory tree preserving files & junctions; record and skip unreadable ACL-locked subpaths."""
    skipped: list[str] = []
    if dst.exists():
        _rmtree_force(dst)
    dst.mkdir(parents=True, exist_ok=True)
    for root, dirs, fnames in os.walk(src, followlinks=False, onerror=lambda e: skipped.append(str(e))):
        root_p = Path(root)
        rel_root = root_p.relative_to(src)
        target_root = dst / rel_root
        target_root.mkdir(parents=True, exist_ok=True)

        keep_dirs: list[str] = []
        for d in sorted(dirs):
            dp = root_p / d
            if _is_link(dp):
                tgt = _read_link_target(dp)
                if tgt and Path(tgt).exists():
                    _create_junction(target_root / d, Path(tgt))
                else:
                    skipped.append(f"{dp}: broken junction")
            else:
                try:
                    list(os.scandir(dp))
                    keep_dirs.append(d)
                except OSError as exc:
                    skipped.append(f"{dp}: {exc}")
        dirs[:] = keep_dirs

        for fn in sorted(fnames):
            fp = root_p / fn
            if _is_link(fp):
                skipped.append(f"{fp}: file symlink not copied")
                continue
            try:
                shutil.copy2(fp, target_root / fn)
            except OSError as exc:
                skipped.append(f"{fp}: {exc}")
    return skipped


def _move_or_copy_to_backup(src: Path, dst: Path) -> None:
    """Atomically move `src` into same-volume `dst` backup vault (fallback to resilient copy cross-volume)."""
    if dst.exists():
        _rmtree_force(dst)
    dst.parent.mkdir(parents=True, exist_ok=True)
    try:
        os.rename(src, dst)
    except OSError:
        skipped = _copy_tree_resilient(src, dst)
        if skipped:
            if dst.exists():
                try:
                    _rmtree_force(dst)
                except OSError:
                    pass
            raise RuntimeError(
                f"Cross-volume backup copy skipped {len(skipped)} path(s); source preserved: {'; '.join(skipped)}"
            )
        _rmtree_force(src)


def _write_manifest_atomic(manifest_path: Path, manifest: dict[str, Any]) -> None:
    """Persist migration manifest atomically via temp file + fsync + os.replace with Windows retry."""
    manifest_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = manifest_path.parent / f".{manifest_path.name}.{os.getpid()}.{threading.get_ident()}.tmp"
    payload = json.dumps(manifest, indent=2, ensure_ascii=False)
    try:
        with tmp_path.open("w", encoding="utf-8") as fh:
            fh.write(payload)
            fh.flush()
            os.fsync(fh.fileno())
        for attempt in range(10):
            try:
                os.replace(tmp_path, manifest_path)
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


def _merge_missing_files(donor: Path, recipient: Path) -> list[str]:
    """Copy files present in `donor` that do not exist in `recipient` (zero content loss on collisions)."""
    added: list[str] = []
    for root, dirs, fnames in os.walk(donor, followlinks=False):
        dirs[:] = sorted(d for d in dirs if not _is_link(Path(root) / d))
        for fn in sorted(fnames):
            src_fp = Path(root) / fn
            if _is_link(src_fp):
                continue
            rel = src_fp.relative_to(donor)
            dst_fp = recipient / rel
            if not dst_fp.exists():
                dst_fp.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(src_fp, dst_fp)
                added.append(rel.as_posix())
    return added


def migrate_active_to_cold(
    *,
    active_roots: list[tuple[str, Path]] | None = None,
    cold_root: Path | None = None,
    backup_dir: Path | None = None,
    inbound_roots: list[tuple[str, Path]] | None = None,
    skills_json_path: Path | None = None,
    dry_run: bool = False,
) -> dict[str, Any]:
    home = Path.home()
    a_roots = active_roots if active_roots is not None else default_active_roots(home)
    c_root = Path(cold_root) if cold_root is not None else (home / ".agents" / "cold-skills")
    i_roots = inbound_roots if inbound_roots is not None else default_inbound_roots(home)
    s_json = Path(skills_json_path) if skills_json_path is not None else (home / ".gemini" / "config" / "skills.json")
    b_dir = Path(backup_dir) if backup_dir is not None else (
        home / ".agents" / "migration-backups" / f"active-to-cold-{int(time.time())}"
    )

    physical_by_name: dict[str, list[dict[str, Any]]] = {}
    active_links: list[dict[str, Any]] = []
    preserved_loose_files: list[str] = []

    active_root_paths = [Path(p).resolve() for _, p in a_roots if Path(p).exists()]

    for label, root in a_roots:
        rpath = Path(root)
        if not rpath.is_dir():
            continue
        for item in sorted(rpath.iterdir(), key=lambda p: p.name.casefold()):
            if _is_link(item):
                active_links.append({
                    "root_label": label,
                    "link_path": str(item),
                    "original_target": _read_link_target(item),
                })
            elif item.is_dir():
                if (item / "SKILL.md").is_file():
                    digest, fcount, tbytes = _tree_digest(item)
                    physical_by_name.setdefault(item.name, []).append({
                        "root_label": label,
                        "priority": PRIORITY_BY_ROOT.get(label, 99),
                        "path": str(item),
                        "digest": digest,
                        "file_count": fcount,
                        "total_bytes": tbytes,
                    })
            elif item.is_file():
                preserved_loose_files.append(str(item))

    # Plan per-skill consolidation into cold_root/<name>
    skill_plans: list[dict[str, Any]] = []
    for name, copies in sorted(physical_by_name.items(), key=lambda kv: kv[0].casefold()):
        # Sort by root priority first, then larger byte size as tie-breaker
        ordered = sorted(copies, key=lambda c: (c["priority"], -c["total_bytes"]))
        winner = ordered[0]
        cold_dest = c_root / name
        had_cold = cold_dest.is_dir() and not _is_link(cold_dest)
        cold_pre_digest = _tree_digest(cold_dest)[0] if had_cold else None

        if not had_cold and len(ordered) == 1:
            action = "MOVE_NEW_TO_COLD"
        elif had_cold and cold_pre_digest == winner["digest"] and len(ordered) == 1:
            action = "IDENTICAL_ALREADY_IN_COLD"
        else:
            action = "CONSOLIDATE_DIVERGED_WITH_ARCHIVE"

        skill_plans.append({
            "name": name,
            "action": action,
            "status": "planned",
            "cold_dest": str(cold_dest),
            "had_preexisting_cold": had_cold,
            "cold_pre_digest": cold_pre_digest,
            "winner": winner,
            "all_active_copies": ordered,
            "merged_extra_files": [],
        })

    # Detect inbound junctions in external runtimes pointing into any Active root
    retargeted_inbound: list[dict[str, Any]] = []
    for rlabel, rpath in i_roots:
        rp = Path(rpath)
        if not rp.is_dir():
            continue
        for item in sorted(rp.iterdir(), key=lambda p: p.name.casefold()):
            if not _is_link(item):
                continue
            orig_target = _read_link_target(item)
            if not orig_target:
                continue
            orig_norm = os.path.normcase(os.path.abspath(orig_target))
            matched_active = any(
                orig_norm.startswith(os.path.normcase(str(ar)) + os.sep)
                for ar in active_root_paths
            )
            if matched_active:
                target_skill_name = Path(orig_target).name
                new_cold_target = c_root / target_skill_name
                plugin_fallback = home / ".gemini" / "config" / "plugins" / target_skill_name / "skills" / target_skill_name
                effective_target = (
                    new_cold_target
                    if (target_skill_name in physical_by_name or new_cold_target.is_dir())
                    else (plugin_fallback if plugin_fallback.is_dir() else new_cold_target)
                )
                retargeted_inbound.append({
                    "runtime_label": rlabel,
                    "link_path": str(item),
                    "original_target": orig_target,
                    "new_target": str(effective_target),
                    "skill_name": target_skill_name,
                })

    skills_json_backup_rel = "config/skills.json.pre-migration"
    manifest_path = b_dir / "migration_manifest.json"
    manifest: dict[str, Any] = {
        "schema_version": 2,
        "status": "dry_run" if dry_run else "in_progress",
        "timestamp": int(time.time()),
        "dry_run": dry_run,
        "manifest_path": str(manifest_path),
        "cold_root": str(c_root),
        "backup_dir": str(b_dir),
        "active_roots": [{"label": lbl, "path": str(p)} for lbl, p in a_roots],
        "skills_migrated_count": len(skill_plans),
        "physical_dirs_removed_count": sum(len(x["all_active_copies"]) for x in skill_plans),
        "active_links_removed_count": len(active_links),
        "inbound_links_retargeted_count": len(retargeted_inbound),
        "preserved_loose_files": preserved_loose_files,
        "skill_plans": skill_plans,
        "active_links": active_links,
        "retargeted_inbound": retargeted_inbound,
        "skills_json": {
            "path": str(s_json),
            "existed": s_json.is_file(),
            "backup_rel": skills_json_backup_rel if s_json.is_file() else None,
            "backed_up": False,
        },
    }

    if dry_run:
        return manifest

    b_dir.mkdir(parents=True, exist_ok=True)
    c_root.mkdir(parents=True, exist_ok=True)

    # Write-ahead: persist planned manifest atomically BEFORE any destructive filesystem operation
    _write_manifest_atomic(manifest_path, manifest)

    # 1. Remove all junctions/symlinks inside Active roots first (never touches their targets)
    for linfo in active_links:
        lp = Path(linfo["link_path"])
        if _is_link(lp):
            _remove_link(lp)
            linfo["removed"] = True

    # 2. Backup & update skills.json (keep only plugin entries, drop standalone skill entries)
    if s_json.is_file():
        bak_sjson = b_dir / skills_json_backup_rel
        bak_sjson.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(s_json, bak_sjson)
        manifest["skills_json"]["backed_up"] = True
        _write_manifest_atomic(manifest_path, manifest)
        try:
            parsed_sj = json.loads(s_json.read_text(encoding="utf-8-sig"))
        except Exception:
            parsed_sj = {}
        old_entries = parsed_sj.get("entries", []) if isinstance(parsed_sj, dict) else []
        plugin_only_entries = [
            e for e in old_entries
            if isinstance(e, dict) and "plugin" in str(e.get("path", "")).casefold()
        ]
        if not plugin_only_entries:
            plugin_only_entries = [{"path": "plugins"}]
        new_sj = {"entries": plugin_only_entries}
        if isinstance(parsed_sj, dict) and "inherits" in parsed_sj:
            new_sj["inherits"] = parsed_sj["inherits"]
        _write_manifest_atomic(s_json, new_sj)

    # 3. Atomically archive pre-existing Cold & Active physical dirs into same-volume backup vault,
    #    then materialize consolidated Cold skill directory with zero content loss.
    for plan in skill_plans:
        name = plan["name"]
        cold_dest = Path(plan["cold_dest"])
        try:
            if plan["had_preexisting_cold"]:
                cold_bak = b_dir / "cold_preexisting" / name
                _move_or_copy_to_backup(cold_dest, cold_bak)
                plan["cold_backup_rel"] = f"cold_preexisting/{name}"

            for copy_info in plan["all_active_copies"]:
                src_dir = Path(copy_info["path"])
                act_bak = b_dir / "active_physical" / copy_info["root_label"] / name
                _move_or_copy_to_backup(src_dir, act_bak)
                copy_info["backup_rel"] = f"active_physical/{copy_info['root_label']}/{name}"

            plan["status"] = "backed_up"
            _write_manifest_atomic(manifest_path, manifest)

            winner_bak = b_dir / plan["winner"]["backup_rel"]
            plan["skipped_acl_entries"] = _copy_tree_resilient(winner_bak, cold_dest)
            if plan["had_preexisting_cold"]:
                cold_bak = b_dir / plan["cold_backup_rel"]
                plan["merged_extra_files"].extend(_merge_missing_files(cold_bak, cold_dest))
            for other in plan["all_active_copies"][1:]:
                other_bak = b_dir / other["backup_rel"]
                plan["merged_extra_files"].extend(_merge_missing_files(other_bak, cold_dest))

            post_digest, post_files, post_bytes = _tree_digest(cold_dest)
            plan["cold_post_digest"] = post_digest
            plan["cold_post_files"] = post_files
            plan["cold_post_bytes"] = post_bytes
            plan["status"] = "migrated"
            _write_manifest_atomic(manifest_path, manifest)
        except Exception as exc:
            plan["status"] = "failed"
            plan["error"] = f"{type(exc).__name__}: {exc}"
            manifest["status"] = "failed"
            _write_manifest_atomic(manifest_path, manifest)
            raise

    # 5. Retarget inbound external-runtime junctions to Cold so external tools remain functional
    for rinfo in retargeted_inbound:
        lp = Path(rinfo["link_path"])
        new_tgt = Path(rinfo["new_target"])
        if new_tgt.is_dir():
            if _is_link(lp):
                _remove_link(lp)
            _create_junction(lp, new_tgt)
            rinfo["retargeted"] = True
        else:
            rinfo["retargeted"] = False
        _write_manifest_atomic(manifest_path, manifest)

    manifest["status"] = "completed"
    _write_manifest_atomic(manifest_path, manifest)
    return manifest


def rollback_migration(manifest_path: Path | str, *, dry_run: bool = False) -> dict[str, Any]:
    """Non-destructively restore Active roots, Cold root, junctions, and skills.json from a migration manifest.

    Preserves all backup snapshots in `backup_dir` (copies rather than destructive rename)
    and never destroys pre-existing non-link user data at an Active destination path.
    """
    mpath = Path(manifest_path)
    if not mpath.is_file():
        raise FileNotFoundError(f"Migration manifest not found: {mpath}")
    manifest = json.loads(mpath.read_text(encoding="utf-8"))
    b_dir = Path(manifest["backup_dir"])

    # Verify backup snapshots exist for items that were actually backed up
    missing_backups: list[str] = []
    for plan in manifest["skill_plans"]:
        if plan.get("had_preexisting_cold") and plan.get("cold_backup_rel"):
            cb = b_dir / plan["cold_backup_rel"]
            if not cb.is_dir():
                missing_backups.append(str(cb))
        for copy_info in plan["all_active_copies"]:
            if copy_info.get("backup_rel"):
                ab = b_dir / copy_info["backup_rel"]
                if not ab.is_dir():
                    missing_backups.append(str(ab))
    sj = manifest.get("skills_json") or {}
    if sj.get("existed") and sj.get("backup_rel") and sj.get("backed_up", True):
        if not (b_dir / sj["backup_rel"]).is_file():
            missing_backups.append(str(b_dir / sj["backup_rel"]))

    if missing_backups:
        return {"status": "BACKUP_INCOMPLETE", "missing": missing_backups}

    if dry_run:
        return {
            "status": "ROLLBACK_READY",
            "verified_skill_plans": len(manifest["skill_plans"]),
            "verified_active_links": len(manifest["active_links"]),
            "verified_inbound_links": len(manifest["retargeted_inbound"]),
        }

    preserved_conflicts: list[str] = []
    restored_skills = 0
    restored_active_links = 0
    restored_inbound_links = 0

    # 1. Restore Cold directory to exact pre-migration state for plans that touched Cold
    for plan in manifest["skill_plans"]:
        plan_status = plan.get("status", "migrated")
        if plan_status == "planned" and not plan.get("cold_backup_rel"):
            continue
        cold_dest = Path(plan["cold_dest"])
        if plan.get("had_preexisting_cold") and plan.get("cold_backup_rel"):
            cold_bak = b_dir / plan["cold_backup_rel"]
            staging = cold_dest.parent / f".{cold_dest.name}.rollback-{os.getpid()}"
            old_cold = cold_dest.parent / f".{cold_dest.name}.old-{os.getpid()}"
            if staging.exists():
                _rmtree_force(staging)
            if old_cold.exists():
                _rmtree_force(old_cold)
            skipped = _copy_tree_resilient(cold_bak, staging)
            if skipped:
                if staging.exists():
                    _rmtree_force(staging)
                raise RuntimeError(
                    f"Rollback copy skipped {len(skipped)} path(s) for {cold_dest}; existing target preserved: {'; '.join(skipped)}"
                )
            moved_old = False
            try:
                if cold_dest.exists():
                    os.rename(cold_dest, old_cold)
                    moved_old = True
                os.rename(staging, cold_dest)
            except Exception:
                if moved_old and old_cold.exists() and not cold_dest.exists():
                    try:
                        os.rename(old_cold, cold_dest)
                    except OSError:
                        pass
                if staging.exists():
                    try:
                        _rmtree_force(staging)
                    except OSError:
                        pass
                raise
            if moved_old and old_cold.exists():
                _rmtree_force(old_cold)
        elif not plan.get("had_preexisting_cold") and plan_status in {"migrated", "failed", "backed_up"}:
            # Cold did not exist before migration; remove only what migration materialized
            if cold_dest.exists():
                _rmtree_force(cold_dest)

    # 2. Non-destructively restore all backed-up physical Active directories via verified copy
    #    (keeps backup vault intact and NEVER destroys pre-existing non-link user data at act_dst).
    for plan in manifest["skill_plans"]:
        plan_restored = False
        for copy_info in plan["all_active_copies"]:
            bak_rel = copy_info.get("backup_rel")
            if not bak_rel:
                continue
            act_dst = Path(copy_info["path"])
            src_bak = b_dir / bak_rel
            if _is_link(act_dst):
                _remove_link(act_dst)
            elif act_dst.exists():
                # Never destroy pre-existing non-link user data at the active path
                if act_dst.is_dir() and copy_info.get("digest"):
                    try:
                        if _tree_digest(act_dst)[0] == copy_info["digest"]:
                            plan_restored = True
                            continue
                    except OSError:
                        pass
                preserved_conflicts.append(str(act_dst))
                continue
            act_dst.parent.mkdir(parents=True, exist_ok=True)
            staging = act_dst.parent / f".{act_dst.name}.rollback-{os.getpid()}"
            if staging.exists():
                _rmtree_force(staging)
            skipped = _copy_tree_resilient(src_bak, staging)
            if skipped:
                if staging.exists():
                    _rmtree_force(staging)
                raise RuntimeError(
                    f"Rollback copy skipped {len(skipped)} path(s) for {act_dst}; existing target preserved: {'; '.join(skipped)}"
                )
            os.rename(staging, act_dst)
            plan_restored = True
        if plan_restored:
            restored_skills += 1

    # 3. Restore all Active junctions
    for linfo in manifest["active_links"]:
        lp = Path(linfo["link_path"])
        orig_tgt = Path(linfo["original_target"])
        if _is_link(lp):
            _remove_link(lp)
        elif lp.exists():
            preserved_conflicts.append(str(lp))
            continue
        if orig_tgt.exists():
            _create_junction(lp, orig_tgt)
            restored_active_links += 1

    # 4. Restore inbound external-runtime junctions to original targets
    for rinfo in manifest["retargeted_inbound"]:
        if not rinfo.get("retargeted"):
            continue
        lp = Path(rinfo["link_path"])
        orig_tgt = Path(rinfo["original_target"])
        if _is_link(lp):
            _remove_link(lp)
        elif lp.exists():
            preserved_conflicts.append(str(lp))
            continue
        if orig_tgt.exists():
            _create_junction(lp, orig_tgt)
            restored_inbound_links += 1

    # 5. Restore skills.json byte-for-byte
    if sj.get("existed") and sj.get("backup_rel") and (b_dir / sj["backup_rel"]).is_file():
        shutil.copy2(b_dir / sj["backup_rel"], Path(sj["path"]))

    return {
        "status": "ROLLED_BACK",
        "restored_skills": restored_skills,
        "restored_active_links": restored_active_links,
        "restored_inbound_links": restored_inbound_links,
        "preserved_conflicts": preserved_conflicts,
    }


if __name__ == "__main__":
    import argparse

    ap = argparse.ArgumentParser(description="Reversible Active -> Cold Standalone Skill Migrator")
    ap.add_argument("--dry-run", action="store_true", help="Simulate migration without changing disk")
    ap.add_argument("--rollback", type=str, help="Path to migration_manifest.json to rollback")
    ap.add_argument("--backup-dir", type=str, default=None)
    args = ap.parse_args()

    if args.rollback:
        out = rollback_migration(args.rollback, dry_run=args.dry_run)
    else:
        out = migrate_active_to_cold(
            backup_dir=Path(args.backup_dir) if args.backup_dir else None,
            dry_run=args.dry_run,
        )
    print(json.dumps({k: v for k, v in out.items() if k not in {"skill_plans", "active_links"}}, indent=2))
