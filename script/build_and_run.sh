#!/bin/bash

set -euo pipefail

MODE="run"
USE_LIVE_INSTALLATIONS=false
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
APP_ROOT="$ROOT_DIR/apps/macos/MemoryCortex"
APP_BUNDLE="$APP_ROOT/dist/Memory Cortex.app"
APP_BINARY="$APP_BUNDLE/Contents/MacOS/MemoryCortex"
PROCESS_NAME="MemoryCortex"
BUNDLE_ID="org.memorycortex.MemoryCortex"

usage() {
  echo "usage: $0 [run|--debug|--logs|--telemetry|--verify] --use-live-installations" >&2
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    run|--debug|debug|--logs|logs|--telemetry|telemetry|--verify|verify)
      MODE="$1"
      ;;
    --use-live-installations)
      USE_LIVE_INSTALLATIONS=true
      ;;
    *)
      usage
      exit 2
      ;;
  esac
  shift
done

case "$MODE" in
  run|--debug|debug|--logs|logs|--telemetry|telemetry|--verify|verify) ;;
  *)
    usage
    exit 2
    ;;
esac

if [[ "$USE_LIVE_INSTALLATIONS" != true ]]; then
  usage
  echo "error: the source app can mutate real Memory Cortex installations; explicit authorization is required" >&2
  exit 2
fi

"$APP_ROOT/script/build-app.sh"

if /usr/bin/pgrep -x "$PROCESS_NAME" >/dev/null 2>&1; then
  echo "error: Memory Cortex is already running; quit it before launching a source build" >&2
  exit 1
fi

open_app() {
  /usr/bin/open "$APP_BUNDLE"
}

case "$MODE" in
  run)
    open_app
    ;;
  --debug|debug)
    /usr/bin/lldb -- "$APP_BINARY"
    ;;
  --logs|logs)
    open_app
    /usr/bin/log stream --info --style compact --predicate "process == \"$PROCESS_NAME\""
    ;;
  --telemetry|telemetry)
    open_app
    /usr/bin/log stream --info --style compact --predicate "subsystem == \"$BUNDLE_ID\""
    ;;
  --verify|verify)
    open_app
    for _ in {1..40}; do
      /usr/bin/pgrep -x "$PROCESS_NAME" >/dev/null && exit 0
      /bin/sleep 0.25
    done
    echo "error: $PROCESS_NAME did not remain running" >&2
    exit 1
    ;;
esac
