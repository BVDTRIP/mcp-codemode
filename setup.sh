#!/usr/bin/env sh
# Code Mode Foundation — Cross-Platform Self-Setup & Lifecycle Entrypoint (macOS / Linux)
set -eu

REPO_ROOT="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
AUTO_INSTALL_NODE=0
DRY_RUN=0
NON_INTERACTIVE=0

for arg in "$@"; do
  case "$arg" in
    --auto-install-node) AUTO_INSTALL_NODE=1 ;;
    --dry-run) DRY_RUN=1 ;;
    --non-interactive) NON_INTERACTIVE=1 ;;
  esac
done

check_node24() {
  if ! command -v node >/dev/null 2>&1; then
    return 1
  fi
  NODE_MAJOR="$(node -p "process.versions.node.split('.')[0]" 2>/dev/null || echo 0)"
  [ "$NODE_MAJOR" -ge 24 ] 2>/dev/null
}

install_node24() {
  OS_NAME="$(uname -s 2>/dev/null || echo unknown)"
  if [ "$OS_NAME" = "Darwin" ]; then
    if command -v brew >/dev/null 2>&1; then
      echo "[codemode-setup] Installing Node.js 24 via Homebrew..."
      brew install node@24
      BREW_PREFIX="$(brew --prefix node@24 2>/dev/null || true)"
      if [ -n "$BREW_PREFIX" ] && [ -d "$BREW_PREFIX/bin" ]; then
        PATH="$BREW_PREFIX/bin:$PATH"
        export PATH
      fi
      return 0
    fi
  fi

  if command -v fnm >/dev/null 2>&1; then
    echo "[codemode-setup] Installing Node.js 24 via fnm..."
    fnm install 24
    eval "$(fnm env --shell sh 2>/dev/null || true)"
    fnm use 24 || true
    return 0
  fi

  if [ -s "${NVM_DIR:-$HOME/.nvm}/nvm.sh" ]; then
    echo "[codemode-setup] Installing Node.js 24 via nvm..."
    # shellcheck disable=SC1090
    . "${NVM_DIR:-$HOME/.nvm}/nvm.sh"
    nvm install 24
    nvm use 24
    return 0
  fi

  if [ "$OS_NAME" = "Linux" ]; then
    if command -v dnf >/dev/null 2>&1; then
      echo "[codemode-setup] Installing Node.js 24 via dnf..."
      sudo dnf install -y nodejs24 || sudo dnf module enable -y nodejs:24 && sudo dnf install -y nodejs
      return 0
    fi
    if command -v apt-get >/dev/null 2>&1; then
      echo "[codemode-setup] apt-get detected. Install Node.js 24 via nvm/fnm or NodeSource (https://nodejs.org/)." >&2
      return 1
    fi
  fi

  return 1
}

if ! check_node24; then
  OS_NAME="$(uname -s 2>/dev/null || echo unknown)"
  echo "[codemode-setup] Node.js >= 24.0.0 is required on $OS_NAME." >&2

  if [ "$DRY_RUN" -eq 1 ]; then
    echo "[codemode-setup] dry-run: would install Node.js 24 (macOS: brew/fnm/nvm; Linux: fnm/nvm/dnf) and verify node -v >= 24." >&2
    exit 0
  fi

  SHOULD_INSTALL=0
  if [ "$AUTO_INSTALL_NODE" -eq 1 ]; then
    SHOULD_INSTALL=1
  elif [ "$NON_INTERACTIVE" -eq 0 ] && [ -t 0 ]; then
    printf "Attempt automatic Node.js 24 installation now? [y/N] " >&2
    read -r REPLY || REPLY=""
    case "$REPLY" in
      [Yy]*) SHOULD_INSTALL=1 ;;
    esac
  fi

  if [ "$SHOULD_INSTALL" -eq 1 ]; then
    install_node24 || true
  fi

  if ! check_node24; then
    echo "[codemode-setup] ERROR: Node.js >= 24.0.0 is still not available." >&2
    echo "  macOS: brew install node@24  (or: fnm install 24 / nvm install 24)" >&2
    echo "  Linux: fnm install 24        (or: nvm install 24 / https://nodejs.org/)" >&2
    exit 1
  fi
fi

# Strip wrapper-only flags before forwarding to scripts/setup.mjs
CAPWIKI_MODE=""
EXPECT_CAPWIKI_MODE=0
for arg in "$@"; do
  if [ "$EXPECT_CAPWIKI_MODE" -eq 1 ]; then
    CAPWIKI_MODE="$arg"
    EXPECT_CAPWIKI_MODE=0
    shift
    continue
  fi
  case "$arg" in
    --auto-install-node)
      ;;
    --capwiki-mode)
      EXPECT_CAPWIKI_MODE=1
      ;;
    --capwiki-mode=*)
      CAPWIKI_MODE="${arg#--capwiki-mode=}"
      ;;
    *)
      set -- "$@" "$arg"
      ;;
  esac
  shift
done

if [ "$EXPECT_CAPWIKI_MODE" -eq 1 ]; then
  echo "[codemode-setup] ERROR: --capwiki-mode requires a value (auto|python|native|external)." >&2
  exit 1
fi

if [ -n "$CAPWIKI_MODE" ]; then
  case "$CAPWIKI_MODE" in
    auto|python|native|external)
      export CODEMODE_CAPWIKI_MODE="$CAPWIKI_MODE"
      ;;
    *)
      echo "[codemode-setup] ERROR: Invalid --capwiki-mode '$CAPWIKI_MODE'. Expected: auto, python, native, or external." >&2
      exit 1
      ;;
  esac
fi

exec node "$REPO_ROOT/scripts/setup.mjs" "$@"
