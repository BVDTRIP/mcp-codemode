import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

from engine.compatibility import LEGACY, VAULT

CASES = (
    ("graph-json", ["graph", "--client", "codex", "--task", "Usa systematic-debugging e writing-plans"], 0),
    ("lookup-json", ["lookup", "--client", "codex", "--task", "impeccable", "--top", "2"], 0),
    ("graph-dense", ["graph", "--client", "codex", "--task", "systematic-debugging", "--format", "dense"], 0),
    ("lookup-invalid-format", ["lookup", "--client", "codex", "--task", "test", "--format", "dense"], 2),
)


def run(script, args, *, staged=False):
    env = {**os.environ, "PYTHONIOENCODING": "utf-8"}
    if staged:
        env["PYTHONPATH"] = str(VAULT)
    return subprocess.run(
        [sys.executable, "-B", str(script), *args], cwd=VAULT, capture_output=True,
        env=env, timeout=30,
    )


def canonical(data):
    value = json.loads(data)
    value.pop("timestamp", None)
    return value


def main():
    baseline = LEGACY.read_bytes()
    digest = hashlib.sha256(baseline).hexdigest()
    proof = []
    with tempfile.TemporaryDirectory() as temporary:
        adapter = Path(temporary) / LEGACY.name
        backup = adapter.with_suffix(".original.py")
        backup.write_bytes(baseline)
        shutil.copyfile(backup, adapter)
        before = [run(adapter, args) for _, args, _ in CASES]
        shutil.copyfile(VAULT / "engine/compatibility.py", adapter)
        staged = [run(adapter, ["--wiki-shadow", *args], staged=True) for _, args, _ in CASES]
        shutil.copyfile(backup, adapter)
        if adapter.read_bytes() != baseline:
            raise RuntimeError("restored adapter differs from backup")
        restored = [run(adapter, args) for _, args, _ in CASES]
        for (case, args, expected), old, candidate, again in zip(CASES, before, staged, restored, strict=True):
            if (old.returncode, candidate.returncode, again.returncode) != (expected,) * 3:
                raise RuntimeError(f"{case}: exit mismatch: {old.stderr!r}, {candidate.stderr!r}, {again.stderr!r}")
            record = {"case": case, "args": args, "exit": expected}
            if case.endswith("-json"):
                enriched = canonical(candidate.stdout)
                wiki = enriched.pop("capability_wiki")
                if "requested" not in wiki or enriched != canonical(old.stdout) or enriched != canonical(again.stdout):
                    raise RuntimeError(f"{case}: JSON contract mismatch")
                record["requested"] = [
                    {"name": item["requested"], "status": item["status"]} for item in wiki["requested"]
                ]
            elif old.stdout != candidate.stdout or old.stdout != again.stdout:
                raise RuntimeError(f"{case}: stdout mismatch")
            if old.stderr != candidate.stderr or old.stderr != again.stderr:
                raise RuntimeError(f"{case}: stderr mismatch: {old.stderr!r}, {candidate.stderr!r}, {again.stderr!r}")
            proof.append(record)
    if LEGACY.read_bytes() != baseline:
        raise RuntimeError("active adapter changed during verification")
    path = VAULT / "output/rollback-manifest.json"
    manifest = json.loads(path.read_text(encoding="utf-8"))
    manifest["isolated_restore"] = {"status": "PASS", "sha256": digest, "checks": proof}
    path.write_text(json.dumps(manifest, indent=2), encoding="utf-8")
    print(f"PASS: {len(proof)} isolated compatibility and rollback cases")


if __name__ == "__main__":
    main()

