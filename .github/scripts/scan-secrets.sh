#!/usr/bin/env bash
set -euo pipefail

if ! command -v gitleaks >/dev/null 2>&1; then
  echo "secret scan: gitleaks is required" >&2
  exit 127
fi

if [[ $# -gt 0 ]]; then
  gitleaks dir --redact --no-banner "$1"
else
  gitleaks git --redact --no-banner --verbose
  gitleaks dir --redact --no-banner .
fi
