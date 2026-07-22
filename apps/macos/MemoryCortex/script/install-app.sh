#!/bin/bash

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd -P)"
APP_ROOT="$(cd "$SCRIPT_DIR/.." && pwd -P)"
SOURCE="$APP_ROOT/dist/Memory Cortex.app"
DESTINATION_ROOT="${HOME}/Applications"
REPLACE=false

usage() {
  echo "usage: $0 [--destination DIRECTORY] [--replace]" >&2
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --destination)
      [[ $# -ge 2 ]] || { usage; exit 2; }
      DESTINATION_ROOT="$2"
      shift 2
      ;;
    --replace)
      REPLACE=true
      shift
      ;;
    *)
      usage
      exit 2
      ;;
  esac
done

"$SCRIPT_DIR/verify-app.sh" "$SOURCE"
mkdir -p "$DESTINATION_ROOT"
DESTINATION="$DESTINATION_ROOT/Memory Cortex.app"
STAGING="$DESTINATION_ROOT/.Memory Cortex.app.installing.$$"
ROLLBACK="$DESTINATION_ROOT/.Memory Cortex.app.replacing.$$"

cleanup_install() {
  status="${1:-0}"
  if [[ -e "$STAGING" ]]; then
    chmod -R u+w "$STAGING" 2>/dev/null || true
    find "$STAGING" -depth -delete
  fi
  if [[ "$status" -ne 0 && -e "$ROLLBACK" ]]; then
    if [[ -e "$DESTINATION" ]]; then
      chmod -R u+w "$DESTINATION" 2>/dev/null || true
      find "$DESTINATION" -depth -delete
    fi
    /bin/mv "$ROLLBACK" "$DESTINATION" || true
  fi
  return "$status"
}
trap 'cleanup_install "$?"' EXIT

if [[ -e "$DESTINATION" && "$REPLACE" != true ]]; then
  echo "error: destination exists; pass --replace to replace it: $DESTINATION" >&2
  exit 1
fi
[[ ! -L "$DESTINATION" ]] || {
  echo "error: refusing to replace a symbolic-link destination: $DESTINATION" >&2
  exit 1
}

cleanup_install 0
/usr/bin/ditto "$SOURCE" "$STAGING"
"$SCRIPT_DIR/verify-app.sh" "$STAGING"

if [[ -e "$DESTINATION" ]]; then
  # A running app keeps its already-open executable and helper mapped even
  # after the bundle is replaced. Stop it first so the next launch cannot keep
  # talking to an obsolete CLI or a deleted vector extension.
  /usr/bin/pkill -x MemoryCortex >/dev/null 2>&1 || true
  /usr/bin/pkill -f '/Memory Cortex.app/Contents/Resources/Engine/cli/bin.js app-bridge ' >/dev/null 2>&1 || true
  for _ in {1..40}; do
    /usr/bin/pgrep -x MemoryCortex >/dev/null 2>&1 || break
    /bin/sleep 0.1
  done
  if /usr/bin/pgrep -x MemoryCortex >/dev/null 2>&1; then
    echo "error: running Memory Cortex app did not stop" >&2
    exit 1
  fi
  [[ ! -e "$ROLLBACK" ]] || {
    echo "error: rollback staging path already exists: $ROLLBACK" >&2
    exit 1
  }
  /bin/mv "$DESTINATION" "$ROLLBACK"
fi

/bin/mv "$STAGING" "$DESTINATION"
"$SCRIPT_DIR/verify-app.sh" "$DESTINATION"

# The verified destination is now authoritative. Disarm rollback before
# touching the old bundle so a cleanup failure can never replace the good app
# with a partially deleted backup.
trap - EXIT

if [[ -e "$ROLLBACK" ]]; then
  chmod -R u+w "$ROLLBACK" 2>/dev/null || true
  if ! find "$ROLLBACK" -depth -delete; then
    echo "warning: verified app installed; old bundle remains at: $ROLLBACK" >&2
  fi
fi
echo "Installed: $DESTINATION"
echo "Open it with: open '$DESTINATION'"
