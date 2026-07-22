#!/bin/bash

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd -P)"
APP_ROOT="$(cd "$SCRIPT_DIR/.." && pwd -P)"
APP="$APP_ROOT/dist/Memory Cortex.app"

if [[ "${1:-}" != "--use-live-installations" || $# -ne 1 ]]; then
  echo "usage: $0 --use-live-installations" >&2
  echo "error: the source app can mutate real Memory Cortex installations; explicit authorization is required" >&2
  exit 2
fi

if /usr/bin/pgrep -x MemoryCortex >/dev/null 2>&1; then
  echo "error: Memory Cortex is already running; use the existing app window" >&2
  exit 3
fi

"$SCRIPT_DIR/verify-app.sh" "$APP"
/usr/bin/open "$APP"
