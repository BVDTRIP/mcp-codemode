"""Verify native Codex skill discovery for one routed capability without inference."""
import hashlib
import json
import os
from pathlib import Path
import queue
import shutil
import subprocess
import tempfile
import threading
import time

from engine.registry import Registry
from engine.router import VAULT


def request(process, responses, identifier, method, params):
    process.stdin.write(json.dumps({"id": identifier, "method": method, "params": params}) + "\n")
    process.stdin.flush()
    deadline = time.monotonic() + 15
    while True:
        response = responses.get(timeout=max(0, deadline - time.monotonic()))
        if response.get("id") == identifier:
            if "result" not in response:
                raise RuntimeError(f"{method} failed: {response.get('error', {}).get('code')}")
            return response["result"]


def check_native(executable, source, digest, name):
    with tempfile.TemporaryDirectory(prefix="capability-wiki-codex-") as directory:
        root = Path(directory)
        workspace = root / "workspace"
        home = root / "codex-profile"
        workspace.mkdir()
        home.mkdir()
        target = workspace / ".agents/skills/routed-capability/SKILL.md"
        data = source.read_bytes()
        if hashlib.sha256(data).hexdigest() != digest:
            raise RuntimeError("routing source changed after the inventory scan")
        responses = queue.Queue()
        with subprocess.Popen(
            [executable, "app-server", "--listen", "stdio://"],
            cwd=workspace, env={**os.environ, "CODEX_HOME": str(home)},
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            text=True, encoding="utf-8",
        ) as process:
            def read_messages():
                for raw in process.stdout:
                    try:
                        responses.put(json.loads(raw))
                    except ValueError:
                        continue

            reader = threading.Thread(target=read_messages, daemon=True)
            reader.start()
            params = {"cwds": [str(workspace)], "forceReload": True}
            try:
                request(process, responses, 1, "initialize",
                        {"clientInfo": {"name": "capability_wiki_probe", "version": "0.1.0"}})
                process.stdin.write('{"method":"initialized"}\n')
                process.stdin.flush()
                before = request(process, responses, 2, "skills/list", params)
                target.parent.mkdir(parents=True)
                target.write_bytes(data)
                after = request(process, responses, 3, "skills/list", params)
            finally:
                process.stdin.close()
                try:
                    process.wait(timeout=10)
                except subprocess.TimeoutExpired:
                    process.terminate()
                    process.wait(timeout=10)
                reader.join(timeout=3)
        def selected(result):
            return [
                item for project in result["data"] for item in project["skills"]
                if Path(item["path"]).resolve() == target.resolve()
            ]

        found = selected(after)
        if selected(before) or len(found) != 1 or found[0]["name"] != name or found[0]["enabled"] is not True:
            raise RuntimeError("native list did not show the expected staged capability")
        return {
            "method": "skills/list", "before": "ABSENT_FROM_WORKSPACE", "after": "DISCOVERED",
            "scope": found[0]["scope"], "enabled": found[0]["enabled"],
            "staged_sha256": hashlib.sha256(target.read_bytes()).hexdigest(),
        }


def main():
    executable = shutil.which("codex")
    if executable is None:
        raise RuntimeError("Codex CLI unavailable")
    capability = "openai-curated-remote/superpowers@7.1.0:writing-plans"
    registry = Registry(VAULT / "output/inventory.sqlite")
    try:
        resolved = registry.resolve([capability])[0]
    finally:
        registry.close()
    if resolved["status"] != "FOUND":
        raise RuntimeError("expected one routed capability")
    record = resolved["matches"][0]
    proof = check_native(executable, Path(record["path"]), record["digest"], record["name"])
    proof.update(
        capability=capability, invocation="NOT_RUN",
        cli=subprocess.check_output([executable, "--version"], encoding="utf-8").strip(),
    )
    target = VAULT / "output/codex-native-discovery.json"
    target.write_text(json.dumps(proof, indent=2), encoding="utf-8")
    print(json.dumps(proof))


if __name__ == "__main__":
    main()
