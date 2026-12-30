#!/usr/bin/env sh
# Code Mode Foundation — Cross-Platform Self-Setup & Lifecycle Entrypoint (macOS / Linux)
set -eu

REPO_ROOT="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"

if ! command -v node >/dev/null 2>&1; then
  echo "[codemode-setup] ERROR: Node.js >= 24.0.0 is required. Install from https://nodejs.org/ or via nvm/brew." >&2
  exit 1
fi

NODE_MAJOR="$(node -p "process.versions.node.split('.')[0]")"
if [ "$NODE_MAJOR" -lt 24 ]; then
  echo "[codemode-setup] ERROR: Node.js >= 24.0.0 required (found v$(node -p 'process.versions.node'))." >&2
  exit 1
fi

exec node "$REPO_ROOT/scripts/setup.mjs" "$@"
