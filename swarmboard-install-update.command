#!/bin/sh
# Swarmboard macOS/POSIX interactive installer & updater (double-clickable in Finder).
# Works both inside a Swarmboard source checkout and as a standalone downloaded file.
set -eu

REPO="${SWARMBOARD_REPO:-andrewr303/swarmboard}"
ORIG_PWD="$(pwd)"
SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
cd "$SCRIPT_DIR"

HOME_DIR="${HOME:-}"
HOME_OVERRIDDEN=0
INSTALL_DIR="${SWARMBOARD_INSTALL_DIR:-}"
BIN_DIR="${SWARMBOARD_BIN_DIR:-}"
TARBALL_PATH=""
SKIP_BUILD=0
NO_PAUSE=0
DRY_RUN=0
DO_UNINSTALL=0
INSTRUCTIONS_DECIDED=0
SHOULD_PAUSE=1
TMP_WORK=""

usage() {
  cat <<'EOF'
Swarmboard Installer & Updater (macOS / POSIX)

Usage:
  Double-click swarmboard-install-update.command in Finder, or run:
  ./swarmboard-install-update.command [options]

Options:
  --skip-build                In a source checkout, package existing dist/ without git pull or pnpm build
  --no-pause                  Do not wait for Return before closing in interactive terminals
  --tarball <path>            Install directly from a local swarmboard-v*.tar.gz archive
  --version <vX.Y.Z|latest>   Release tag to install when downloading from GitHub Releases
  --home <path>               Override target HOME directory
  --dir <path>                Override app install directory (default: $HOME/.local/share/swarmboard/app)
  --bin-dir <path>            Override binary symlink directory (default: $HOME/.local/bin)
  --instructions              Add Swarmboard guidance at top of global AGENTS.md/CLAUDE.md (skip prompt)
  --no-instructions           Do not edit global agent instruction files (skip prompt)
  --no-backup                 Skip pre-update database backup
  --no-setup                  Extract and link binaries only; skip `swarmboard setup`
  --dry-run                   Preview actions without modifying files
  --uninstall                 Uninstall Swarmboard (preserves board DB unless --purge-data)
  --purge-data                With --uninstall, also remove board database and config
  -h, --help                  Show this help message
EOF
}

log() {
  printf '%s\n' "[swarmboard] $*"
}

warn() {
  printf '%s\n' "[swarmboard] warning: $*" >&2
}

die() {
  printf '%s\n' "[swarmboard] error: $*" >&2
  exit 1
}

pause_if_interactive() {
  if [ "$NO_PAUSE" -eq 0 ] && [ -t 0 ] && [ -t 1 ]; then
    printf '\nPress Return to close...'
    IFS= read -r _swarmboard_pause_unused || true
  fi
}

on_exit() {
  rc=$?
  if [ -n "$TMP_WORK" ] && [ -d "$TMP_WORK" ]; then
    rm -rf "$TMP_WORK"
  fi
  if [ "$SHOULD_PAUSE" -eq 1 ]; then
    if [ "$rc" -ne 0 ]; then
      printf '\n[swarmboard] Install/update did not complete (exit %s).\n' "$rc" >&2
    fi
    pause_if_interactive
  fi
  exit "$rc"
}
trap on_exit EXIT

resolve_path() {
  case "$1" in
    /*) printf '%s' "$1" ;;
    *) printf '%s/%s' "$ORIG_PWD" "$1" ;;
  esac
}

# Parse wrapper flags and preserve all install.sh flags cleanly in "$@"
ORIG_ARGC="$#"
arg_idx=0
while [ "$arg_idx" -lt "$ORIG_ARGC" ]; do
  arg="$1"
  shift
  arg_idx=$((arg_idx + 1))
  case "$arg" in
    --skip-build)
      SKIP_BUILD=1
      ;;
    --no-pause)
      NO_PAUSE=1
      ;;
    -h|--help)
      SHOULD_PAUSE=0
      usage
      exit 0
      ;;
    --home)
      [ "$arg_idx" -lt "$ORIG_ARGC" ] || die "--home requires a path"
      val="$(resolve_path "$1")"
      shift
      arg_idx=$((arg_idx + 1))
      HOME_DIR="$val"
      HOME_OVERRIDDEN=1
      set -- "$@" --home "$val"
      ;;
    --home=*)
      val="$(resolve_path "${arg#--home=}")"
      HOME_DIR="$val"
      HOME_OVERRIDDEN=1
      set -- "$@" --home "$val"
      ;;
    --dir)
      [ "$arg_idx" -lt "$ORIG_ARGC" ] || die "--dir requires a path"
      val="$(resolve_path "$1")"
      shift
      arg_idx=$((arg_idx + 1))
      INSTALL_DIR="$val"
      set -- "$@" --dir "$val"
      ;;
    --dir=*)
      val="$(resolve_path "${arg#--dir=}")"
      INSTALL_DIR="$val"
      set -- "$@" --dir "$val"
      ;;
    --bin-dir)
      [ "$arg_idx" -lt "$ORIG_ARGC" ] || die "--bin-dir requires a path"
      val="$(resolve_path "$1")"
      shift
      arg_idx=$((arg_idx + 1))
      BIN_DIR="$val"
      set -- "$@" --bin-dir "$val"
      ;;
    --bin-dir=*)
      val="$(resolve_path "${arg#--bin-dir=}")"
      BIN_DIR="$val"
      set -- "$@" --bin-dir "$val"
      ;;
    --tarball)
      [ "$arg_idx" -lt "$ORIG_ARGC" ] || die "--tarball requires a path"
      val="$(resolve_path "$1")"
      shift
      arg_idx=$((arg_idx + 1))
      TARBALL_PATH="$val"
      set -- "$@" --tarball "$val"
      ;;
    --tarball=*)
      val="$(resolve_path "${arg#--tarball=}")"
      TARBALL_PATH="$val"
      set -- "$@" --tarball "$val"
      ;;
    --instructions)
      INSTRUCTIONS_DECIDED=1
      set -- "$@" --instructions
      ;;
    --no-instructions)
      INSTRUCTIONS_DECIDED=1
      set -- "$@" --no-instructions
      ;;
    --dry-run)
      DRY_RUN=1
      set -- "$@" --dry-run
      ;;
    --uninstall)
      DO_UNINSTALL=1
      set -- "$@" --uninstall
      ;;
    *)
      set -- "$@" "$arg"
      ;;
  esac
done

[ -n "$HOME_DIR" ] || die "HOME is not set; pass --home <dir>"
if [ "$HOME_OVERRIDDEN" -eq 1 ]; then
  unset XDG_CONFIG_HOME XDG_STATE_HOME XDG_CACHE_HOME XDG_RUNTIME_DIR
fi
[ -n "$INSTALL_DIR" ] || INSTALL_DIR="${HOME_DIR}/.local/share/swarmboard/app"
[ -n "$BIN_DIR" ] || BIN_DIR="${HOME_DIR}/.local/bin"

# Ensure common macOS Node paths are searched when launched from Finder
if ! command -v node >/dev/null 2>&1; then
  for candidate_dir in /opt/homebrew/bin /usr/local/bin "${HOME:-}/.volta/bin" "${HOME:-}/.local/bin"; do
    if [ -x "${candidate_dir}/node" ]; then
      PATH="${PATH}:${candidate_dir}"
      export PATH
      break
    fi
  done
fi

if ! command -v node >/dev/null 2>&1; then
  die "Node.js >= 22.18 is required, but 'node' was not found on PATH. Install Node.js 22.18+ from https://nodejs.org and try again."
fi

NODE_VER="$(node -p 'process.versions.node')"
node -e '
  const [maj, min] = process.versions.node.split(".").map(Number);
  if (maj < 22 || (maj === 22 && min < 18)) process.exit(1);
' || die "Node.js >= 22.18 is required (found v${NODE_VER}). Upgrade Node.js from https://nodejs.org and try again."

node -e 'import("node:sqlite").then(() => process.exit(0), () => process.exit(1))' \
  || die "Node.js built-in node:sqlite module is unavailable in v${NODE_VER}. Install a standard Node.js >= 22.18 build from https://nodejs.org."

# Detect fresh install vs update
IS_UPDATE=0
CURRENT_VER=""
if [ -f "${INSTALL_DIR}/package.json" ] && [ -f "${INSTALL_DIR}/dist/bin/swarmboard.mjs" ]; then
  IS_UPDATE=1
  CURRENT_VER="$(node -p 'JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).version' "${INSTALL_DIR}/package.json" 2>/dev/null || true)"
elif [ -x "${BIN_DIR}/swarmboard" ]; then
  IS_UPDATE=1
  CURRENT_VER="$("${BIN_DIR}/swarmboard" --version 2>/dev/null | awk '{print $NF}' || true)"
fi

if [ "$DO_UNINSTALL" -eq 0 ]; then
  if [ "$IS_UPDATE" -eq 1 ]; then
    if [ -n "$CURRENT_VER" ]; then
      log "Existing Swarmboard installation detected (v${CURRENT_VER}) — starting update."
    else
      log "Existing Swarmboard installation detected — starting update."
    fi
  else
    log "No existing Swarmboard installation detected — starting fresh install."
  fi
fi

# Returns 0 and prints the first global instruction file that already carries the coordination note
# (the managed <!-- swarmboard:universal --> block, or a copy pasted by hand under its heading).
find_existing_instruction_note() {
  for rel in AGENTS.md CLAUDE.md .claude/CLAUDE.md .codex/AGENTS.md .gemini/GEMINI.md \
    .config/opencode/AGENTS.md .copilot/copilot-instructions.md .pi/agent/AGENTS.md \
    .andrewcode/AGENTS.md .commandcode/AGENTS.md; do
    candidate="$HOME_DIR/$rel"
    [ -f "$candidate" ] || continue
    if grep -Eq '<!-- swarmboard:universal:start -->|^#{1,6}[[:space:]]+Swarmboard coordination[[:space:]]*$' "$candidate" 2>/dev/null; then
      printf '%s\n' "$candidate"
      return 0
    fi
  done
  return 1
}

# Interactive prompt for global AGENTS.md / CLAUDE.md coordination note (non-TTY defaults yes).
# When the note is already installed there is nothing to ask: setup refreshes its managed block in place.
if [ "$DO_UNINSTALL" -eq 0 ] && [ "$INSTRUCTIONS_DECIDED" -eq 0 ]; then
  if existing_note="$(find_existing_instruction_note)"; then
    log "Swarmboard coordination note already present in $existing_note; refreshing it in place (no duplicate added)."
    set -- "$@" --instructions
  elif [ -t 0 ]; then
    printf '%s' "Add the Swarmboard coordination note to the top of your global AGENTS.md / CLAUDE.md files so every coding agent uses the board? [Y/n] "
    if IFS= read -r instr_answer; then
      case "$instr_answer" in
        n|N|no|NO|No)
          set -- "$@" --no-instructions
          ;;
        *)
          set -- "$@" --instructions
          ;;
      esac
    else
      set -- "$@" --instructions
    fi
  else
    set -- "$@" --instructions
  fi
fi

TMP_WORK="$(mktemp -d "${TMPDIR:-/tmp}/swarmboard-cmd.XXXXXX")"
BACKUP_META_FILE="${TMP_WORK}/backup-path.txt"

download_file() {
  url="$1"
  dest="$2"
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL "$url" -o "$dest"
  elif command -v wget >/dev/null 2>&1; then
    wget -qO "$dest" "$url"
  else
    die "either curl or wget is required to download install.sh"
  fi
}

run_pnpm() {
  if command -v pnpm >/dev/null 2>&1; then
    pnpm "$@"
  elif command -v corepack >/dev/null 2>&1; then
    corepack pnpm "$@"
  else
    die "pnpm is required to build Swarmboard from a source checkout. Install pnpm (https://pnpm.io/installation or 'corepack enable'), or pass --tarball <path>."
  fi
}

# Determine whether we are inside a Swarmboard source checkout
IS_SOURCE_CHECKOUT=0
PKG_VER=""
if [ -f "${SCRIPT_DIR}/package.json" ] && [ -d "${SCRIPT_DIR}/src" ] && [ -f "${SCRIPT_DIR}/scripts/build-release.mjs" ]; then
  PKG_NAME="$(node -p 'JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).name' "${SCRIPT_DIR}/package.json" 2>/dev/null || true)"
  if [ "$PKG_NAME" = "swarmboard" ]; then
    IS_SOURCE_CHECKOUT=1
    PKG_VER="$(node -p 'JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).version' "${SCRIPT_DIR}/package.json" 2>/dev/null || true)"
  fi
fi

INSTALLER_SCRIPT=""
if [ -f "${SCRIPT_DIR}/install.sh" ]; then
  INSTALLER_SCRIPT="${SCRIPT_DIR}/install.sh"
fi

if [ "$IS_SOURCE_CHECKOUT" -eq 1 ] && [ "$DO_UNINSTALL" -eq 0 ] && [ -z "$TARBALL_PATH" ]; then
  log "Detected Swarmboard source checkout at ${SCRIPT_DIR}"
  if [ "$SKIP_BUILD" -eq 0 ] && [ "$DRY_RUN" -eq 0 ]; then
    if command -v git >/dev/null 2>&1 && git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
      if [ -z "$(git status --porcelain 2>/dev/null || true)" ]; then
        if git rev-parse --abbrev-ref --symbolic-full-name '@{u}' >/dev/null 2>&1; then
          log "Pulling latest commits (git pull --ff-only)..."
          if ! git pull --ff-only; then
            warn "git pull --ff-only failed; continuing with local checkout."
          fi
        else
          log "Current git branch has no upstream configured; building local checkout."
        fi
      else
        warn "Git working tree has uncommitted changes; skipping git pull and building local checkout."
      fi
    fi

    PKG_VER="$(node -p 'JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).version' "${SCRIPT_DIR}/package.json")"
    log "Installing dependencies (pnpm install --frozen-lockfile)..."
    run_pnpm install --frozen-lockfile
    log "Building release archive (pnpm pack:release)..."
    run_pnpm pack:release
    BUILT_TARBALL="${SCRIPT_DIR}/release/swarmboard-v${PKG_VER}.tar.gz"
    [ -f "$BUILT_TARBALL" ] || die "expected release archive not found at ${BUILT_TARBALL}"
  else
    [ -f "${SCRIPT_DIR}/dist/bin/swarmboard.mjs" ] || die "dist/ is missing; run without --skip-build (or run 'pnpm build' first)"
    RELEASE_OUT="${TMP_WORK}/release"
    log "Packaging existing dist/ (--skip-build)..."
    node "${SCRIPT_DIR}/scripts/build-release.mjs" --skip-build --skip-npm-pack --out "$RELEASE_OUT"
    BUILT_TARBALL="${RELEASE_OUT}/swarmboard-v${PKG_VER}.tar.gz"
    [ -f "$BUILT_TARBALL" ] || die "expected release archive not found at ${BUILT_TARBALL}"
  fi

  [ -n "$INSTALLER_SCRIPT" ] || die "install.sh not found in source checkout at ${SCRIPT_DIR}"
  SWARMBOARD_BACKUP_META_FILE="$BACKUP_META_FILE" sh "$INSTALLER_SCRIPT" --tarball "$BUILT_TARBALL" "$@"
else
  if [ -z "$INSTALLER_SCRIPT" ]; then
    INSTALLER_SCRIPT="${TMP_WORK}/install.sh"
    log "Fetching installer from https://raw.githubusercontent.com/${REPO}/main/install.sh..."
    download_file "https://raw.githubusercontent.com/${REPO}/main/install.sh" "$INSTALLER_SCRIPT"
  fi
  SWARMBOARD_BACKUP_META_FILE="$BACKUP_META_FILE" sh "$INSTALLER_SCRIPT" "$@"
fi

if [ "$DO_UNINSTALL" -eq 0 ] && [ "$DRY_RUN" -eq 0 ]; then
  NEW_VER="$(node -p 'JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).version' "${INSTALL_DIR}/package.json" 2>/dev/null || true)"
  BACKUP_PATH=""
  if [ -f "$BACKUP_META_FILE" ]; then
    BACKUP_PATH="$(cat "$BACKUP_META_FILE" 2>/dev/null || true)"
  fi
  printf '\n'
  if [ -n "$NEW_VER" ]; then
    if [ "$IS_UPDATE" -eq 1 ] && [ -n "$CURRENT_VER" ]; then
      log "Done! Swarmboard updated (v${CURRENT_VER} -> v${NEW_VER})."
    else
      log "Done! Swarmboard v${NEW_VER} installed."
    fi
  else
    log "Done! Swarmboard install/update finished."
  fi
  if [ -n "$BACKUP_PATH" ]; then
    log "Backup created: ${BACKUP_PATH}"
  fi
  log "Open the Command Center UI with: swarmboard open"
fi
