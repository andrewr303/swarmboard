#!/bin/sh
# Swarmboard macOS installer: double-click in Finder, or run ./install.command [options].
# Mirrors install.ps1 on Windows.
#   - Inside a clone (or next to swarmboard-install-update.command): installs/updates from that
#     checkout (fast-forward pull, pnpm build, DB backup, binary swap).
#   - Next to install.sh only: installs the latest GitHub Release.
#   - Standalone download: fetches install.sh from GitHub and installs the latest release.
# All options are forwarded (see `./install.command --help` or install.sh --help).
set -eu

REPO="${SWARMBOARD_REPO:-andrewr303/swarmboard}"
SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
TMP_WORK=""

cleanup() {
  if [ -n "$TMP_WORK" ] && [ -d "$TMP_WORK" ]; then
    rm -rf "$TMP_WORK"
  fi
}
trap cleanup EXIT INT TERM

# Source checkout / full release folder: the update script owns pull + build + pause handling.
if [ -f "$SCRIPT_DIR/swarmboard-install-update.command" ]; then
  exec sh "$SCRIPT_DIR/swarmboard-install-update.command" "$@"
fi

# install.sh does not know --no-pause; consume it here.
NO_PAUSE=0
ARGC=$#
while [ "$ARGC" -gt 0 ]; do
  ARG="$1"
  shift
  if [ "$ARG" = "--no-pause" ]; then
    NO_PAUSE=1
  else
    set -- "$@" "$ARG"
  fi
  ARGC=$((ARGC - 1))
done

STATUS=0
if [ -f "$SCRIPT_DIR/install.sh" ]; then
  sh "$SCRIPT_DIR/install.sh" "$@" || STATUS=$?
else
  command -v curl >/dev/null 2>&1 || {
    echo "[swarmboard] error: curl is required to download the installer." >&2
    exit 1
  }
  TMP_WORK="$(mktemp -d "${TMPDIR:-/tmp}/swarmboard-install.XXXXXX")"
  echo "[swarmboard] Downloading install.sh..."
  curl -fsSL "https://raw.githubusercontent.com/$REPO/main/install.sh" -o "$TMP_WORK/install.sh" || {
    echo "[swarmboard] error: failed to download install.sh" >&2
    exit 1
  }
  sh "$TMP_WORK/install.sh" "$@" || STATUS=$?
fi

# Keep the Terminal window open after a Finder double-click.
if [ "$NO_PAUSE" -eq 0 ] && [ -t 0 ] && [ -t 1 ] && [ -z "${CI:-}" ]; then
  printf '\nPress Return to close...'
  read -r _ || true
fi
exit "$STATUS"
