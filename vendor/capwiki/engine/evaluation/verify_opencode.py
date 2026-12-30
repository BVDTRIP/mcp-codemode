import base64
import hashlib
import json
import os
from pathlib import Path
import queue
import re
import socket
import subprocess
import tempfile
import threading
from urllib.parse import urlencode
from urllib.request import build_opener, ProxyHandler, Request

from engine.registry import Registry
from engine.router import VAULT


def isolated_environment(root):
    env = {key: os.environ[key] for key in ("PATH", "SYSTEMROOT", "COMSPEC", "PATHEXT", "WINDIR") if key in os.environ}
    for key in ("HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "XDG_CONFIG_HOME",
                "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME", "TEMP", "TMP"):
        path = root / key
        path.mkdir()
        env[key] = str(path)
    return env


def native_check(executable, record):
    data = Path(record["path"]).read_bytes()
    digest = hashlib.sha256(data).hexdigest()
    if digest != record["digest"]:
        raise RuntimeError("source changed after inventory")
    with tempfile.TemporaryDirectory(prefix="capability-wiki-opencode-") as directory:
        root = Path(directory)
        control, staged = root / "control", root / "staged"
        control.mkdir()
        target = staged / ".opencode/skills" / record["key"] / "SKILL.md"
        target.parent.mkdir(parents=True)
        target.write_bytes(data)
        env = isolated_environment(root)
        with socket.socket() as binding:
            binding.bind(("127.0.0.1", 0))
            port = binding.getsockname()[1]
        messages = queue.Queue()
        with subprocess.Popen(
            [str(executable), "serve", "--hostname", "127.0.0.1", "--port", str(port)],
            cwd=staged, env=env, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            text=True, encoding="utf-8",
        ) as process:
            def read_startup():
                for raw in process.stdout:
                    match = re.fullmatch(r"server password (\S+)\s*", raw)
                    if match:
                        messages.put(match.group(1))

            reader = threading.Thread(target=read_startup, daemon=True)
            reader.start()
            try:
                credential = messages.get(timeout=10)
                auth = base64.b64encode(f"opencode:{credential}".encode()).decode("ascii")
                http = build_opener(ProxyHandler({}))

                def skill_list(workspace):
                    query = urlencode({"location[directory]": str(workspace)}) if workspace != staged else ""
                    req = Request(
                        f"http://127.0.0.1:{port}/api/skill?{query}",
                        headers={"Authorization": f"Basic {auth}"},
                    )
                    with http.open(req, timeout=10) as result:
                        payload = json.load(result)
                        if Path(payload["location"]["directory"]).resolve() != workspace.resolve():
                            raise RuntimeError("OpenCode selected an unexpected workspace")
                        return result.status, payload["data"]

                control_status, absent = skill_list(control)
                staged_status, present = skill_list(staged)
            finally:
                process.terminate()
                process.wait(timeout=10)
                reader.join(timeout=3)
        def at_path(items):
            return [item for item in items if item.get("path") and Path(item["path"]).resolve() == target.resolve()]

        found = at_path(present)
        confirmed = not at_path(absent) and len(found) == 1 and found[0]["name"] == record["name"]
        return {
            "method": "GET /api/skill", "control_http": control_status, "staged_http": staged_status,
            "control_exact_path_matches": len(at_path(absent)),
            "staged_exact_path_matches": len(found),
            "staged_catalog_count": len(present),
            "status": "DISCOVERED" if confirmed else "NOT_CONFIRMED",
            "staged_sha256": digest, "invocation": "NOT_RUN",
        }


def main():
    executable = Path(os.environ["APPDATA"]) / "npm/node_modules/@opencode/cli/bin/opencode.exe"
    capability = "openai-curated-remote/superpowers@7.1.0:writing-plans"
    inventory = VAULT / "output/inventory.sqlite"
    if not inventory.is_file():
        raise RuntimeError("inventory unavailable")
    registry = Registry(inventory)
    try:
        resolved = registry.resolve([capability])[0]
    finally:
        registry.close()
    if resolved["status"] != "FOUND":
        raise RuntimeError("expected one routed capability")
    proof = native_check(executable, resolved["matches"][0])
    proof.update(
        capability=capability,
        cli=subprocess.check_output([str(executable), "--version"], encoding="utf-8").strip(),
    )
    target = VAULT / "output/opencode-native-discovery.json"
    target.write_text(json.dumps(proof, indent=2), encoding="utf-8")
    print(json.dumps(proof))


if __name__ == "__main__":
    main()





