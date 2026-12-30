"""Generate output/phase3-promotion-gate.json directly from live verifiable command outputs."""
import hashlib
import json
import os
import subprocess
import sys
from datetime import date
from pathlib import Path

from engine.router import VAULT

LEGACY_ADAPTER = Path(os.environ.get("ACW_ROUTER_SCRIPT") or str(Path.home() / ".graphify" / "runtime" / "scripts" / "agent_skill_router.py"))


def _run(args):
    proc = subprocess.run(
        [sys.executable, "-B", *args],
        cwd=VAULT,
        capture_output=True,
        text=True,
        encoding="utf-8",
    )
    return proc.returncode, proc.stdout.strip(), proc.stderr.strip()


def _file_sha256(path: Path):
    if not path.is_file():
        return None
    return hashlib.sha256(path.read_bytes()).hexdigest()


def main():
    ut_rc, _, ut_err = _run(["-m", "unittest", "discover", "-s", "engine/tests"])
    ut_summary = ut_err.splitlines()[-1] if ut_err else ""
    ut_ran = next((l for l in ut_err.splitlines() if l.startswith("Ran ")), "")

    doc_rc, doc_out, _ = _run(["-m", "engine.maintenance"])
    doctor = json.loads(doc_out) if doc_rc == 0 and doc_out else {"error": "doctor_failed"}

    rb_rc, rb_out, _ = _run(["-m", "engine.evaluation.verify_rollback"])

    rb_manifest_path = VAULT / "output/rollback-manifest.json"
    rb_manifest = json.loads(rb_manifest_path.read_text(encoding="utf-8")) if rb_manifest_path.is_file() else {}
    current_legacy_sha = _file_sha256(LEGACY_ADAPTER)
    baseline_legacy_sha = rb_manifest.get("legacy_sha256") or rb_manifest.get("active_sha256")
    legacy_unchanged = bool(current_legacy_sha and baseline_legacy_sha and current_legacy_sha == baseline_legacy_sha)

    matrix_path = VAULT / "output/client-verification-matrix.json"
    client_matrix = json.loads(matrix_path.read_text(encoding="utf-8")) if matrix_path.is_file() else {}
    clients = client_matrix.get("clients", {})

    isolated_ok = (
        ut_rc == 0
        and doc_rc == 0
        and doctor.get("integrity") == "ok"
        and doctor.get("stale_sources") == 0
        and doctor.get("wiki_diagnostics") == 0
    )
    shadow_ok = isolated_ok and rb_rc == 0 and legacy_unchanged
    antigravity_working = str(clients.get("antigravity", {}).get("working", "")).startswith("VERIFIED")
    codex_working = str(clients.get("codex", {}).get("working", "")).startswith("VERIFIED")
    opencode_loaded = str(clients.get("opencode", {}).get("loaded", "")).startswith("VERIFIED")

    gate = {
        "generated_at": str(date.today()),
        "generated_by": "engine.evaluation.generate_promotion_gate",
        "tiers": {
            "isolated_experiment": "PASS" if isolated_ok else "BLOCKED",
            "observational_shadow": "PASS" if shadow_ok else "BLOCKED",
            "opt_in_engine": "PASS_ANTIGRAVITY_ONLY" if (shadow_ok and antigravity_working and not codex_working) else ("PASS" if (shadow_ok and antigravity_working and codex_working) else "BLOCKED"),
            "full_replacement": "PASS" if (shadow_ok and antigravity_working and codex_working and opencode_loaded) else "BLOCKED",
        },
        "live_evidence": {
            "unit_tests": {"returncode": ut_rc, "ran": ut_ran, "summary": ut_summary},
            "doctor": doctor,
            "rollback": {"returncode": rb_rc, "output": rb_out},
            "legacy_adapter": {
                "path": str(LEGACY_ADAPTER),
                "current_sha256": current_legacy_sha,
                "baseline_sha256": baseline_legacy_sha,
                "unchanged": legacy_unchanged,
            },
            "clients": clients,
        },
        "component_decisions": {
            "wiki_engine_native_blend": "PRIMARY",
            "graphify_router": "DIAGNOSTIC_AND_LEGACY_FALLBACK_ONLY",
            "obsidian_desktop": "OPTIONAL_HUMAN_INTERFACE",
        },
    }
    target = VAULT / "output/phase3-promotion-gate.json"
    target.write_text(json.dumps(gate, indent=2), encoding="utf-8")
    print(json.dumps(gate, indent=2))


if __name__ == "__main__":
    main()
