#!/usr/bin/env bash
set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

email_pattern='[[:alnum:]._%+-]+@[[:alnum:].-]+\.[[:alpha:]]{2,}'
unix_home_pattern='/(Users|home)/[[:alnum:]_.-]+'
windows_home_pattern='[[:alpha:]]:\\Users\\[[:alnum:]_.-]+'
aws_access_key_pattern='(AKIA|ASIA)[[:upper:][:digit:]]{16}'
private_key_pattern='-----BEGIN [[:upper:] ]*PRIVATE KEY-----'

zero_trace_allowlist="${MEMORY_CORTEX_ZERO_TRACE_ALLOWLIST_FILE:-}"
if [[ -z "$zero_trace_allowlist" ]] && git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  candidate_allowlist="$(git rev-parse --show-toplevel)/.zero-traceignore"
  if [[ -f "$candidate_allowlist" ]]; then
    zero_trace_allowlist="$candidate_allowlist"
  fi
fi

is_zero_trace_allowlisted() {
  local candidate="$1"
  local scope="${2:-source}"
  local allowed
  local wildcard_candidate=""

  if [[ "$scope" == "history" ]]; then
    wildcard_candidate="*:${candidate#*:}"
  fi

  [[ -n "$zero_trace_allowlist" && -f "$zero_trace_allowlist" ]] || return 1
  while IFS= read -r allowed || [[ -n "$allowed" ]]; do
    case "$allowed" in
      ''|'#'*) continue ;;
    esac
    [[ "$candidate" == "$allowed" ]] && return 0
    [[ -n "$wildcard_candidate" && "$wildcard_candidate" == "$allowed" ]] && return 0
  done <"$zero_trace_allowlist"
  return 1
}

record_unallowlisted() {
  local matches="$1"
  local scope="${2:-source}"
  local candidate
  while IFS= read -r candidate; do
    [[ -n "$candidate" ]] || continue
    if ! is_zero_trace_allowlisted "$candidate" "$scope"; then
      printf '%s\n' "$candidate"
      found=1
    fi
  done <<<"$matches"
}

reject_noncanonical_tree_paths() {
  local target="$1"
  local path

  if [[ -d "$target" ]]; then
    while IFS= read -r -d '' path; do
      path="${path#./}"
      case "$path" in
        *:*|*$'\n'*)
          echo "zero-trace: noncanonical filename detected" >&2
          return 2
          ;;
      esac
    done < <(
      cd "$target" && find . \
        \( -type d \( \
          -name .git -o \
          -name .build -o \
          -name coverage -o \
          -name dist -o \
          -name node_modules \
        \) -prune \) -o \
        -type f -print0
    )
    return 0
  fi

  if [[ -f "$target" ]]; then
    path="${target##*/}"
    case "$path" in
      *:*|*$'\n'*)
        echo "zero-trace: noncanonical filename detected" >&2
        return 2
        ;;
    esac
    return 0
  fi

  echo "zero-trace: scan target does not exist" >&2
  return 2
}

reject_noncanonical_history_paths() {
  local revision
  local path
  local paths_file
  local noncanonical

  paths_file="$(mktemp "${TMPDIR:-/tmp}/memory-cortex-zero-trace-paths.XXXXXX")" || {
    echo "zero-trace: could not create history path buffer" >&2
    return 2
  }

  for revision in "$@"; do
    if ! git ls-tree -rz --name-only "$revision" >"$paths_file"; then
      rm -f "$paths_file"
      echo "zero-trace: could not inspect Git history paths" >&2
      return 2
    fi

    noncanonical=0
    while IFS= read -r -d '' path; do
      case "$path" in
        *:*|*$'\n'*)
          noncanonical=1
          break
          ;;
      esac
    done <"$paths_file"
    if (( noncanonical )); then
      rm -f "$paths_file"
      echo "zero-trace: noncanonical filename detected in Git history" >&2
      return 2
    fi
  done

  rm -f "$paths_file"
  return 0
}

scan_tree() {
  local target="$1"
  if command -v rg >/dev/null 2>&1; then
    rg \
      --hidden \
      --glob '!.git/**' \
      --glob '!**/.build/**' \
      --glob '!coverage/**' \
      --glob '!dist/**' \
      --glob '!node_modules/**' \
      --line-number \
      --no-heading \
      --color never \
      --no-messages \
      -e "$email_pattern" \
      -e "$unix_home_pattern" \
      -e "$windows_home_pattern" \
      -e "$aws_access_key_pattern" \
      -e "$private_key_pattern" \
      "$target" | awk -F: 'NF >= 3 { path=$1; sub(/^\.\//, "", path); print path ":" $2 }' | sort -u
    return
  fi

  grep \
    --recursive \
    --binary-files=without-match \
    --line-number \
    --exclude-dir=.git \
    --exclude-dir=.build \
    --exclude-dir=coverage \
    --exclude-dir=dist \
    --exclude-dir=node_modules \
    --extended-regexp \
    -e "$email_pattern" \
    -e "$unix_home_pattern" \
    -e "$windows_home_pattern" \
    -e "$aws_access_key_pattern" \
    -e "$private_key_pattern" \
    "$target" | awk -F: 'NF >= 3 { path=$1; sub(/^\.\//, "", path); print path ":" $2 }' | sort -u
}

scan_denylist() {
  local target="$1"
  local denylist="${MEMORY_CORTEX_DENYLIST_FILE:-}"

  # FAIL CLOSED in publication mode. The five structural regexes above only
  # match emails, home paths, AWS keys and PEM headers -- they can never match a
  # plain-English business identifier (a person, an employer, a client). The
  # denylist is the ONLY mechanism that can, so an unset denylist means this
  # scan checked nothing while still reporting "clean". That silent pass is how
  # real privileged content reached a release-candidate tree.
  if [[ -z "$denylist" ]]; then
    if [[ "${MEMORY_CORTEX_PUBLICATION:-}" == "1" ]]; then
      echo "zero-trace: MEMORY_CORTEX_DENYLIST_FILE is required when MEMORY_CORTEX_PUBLICATION=1" >&2
      echo "zero-trace: refusing to report clean from an empty ruleset" >&2
      return 2
    fi
    return 1
  fi

  if [[ ! -f "$denylist" ]]; then
    echo "zero-trace: denylist file does not exist" >&2
    return 2
  fi

  if [[ ! -s "$denylist" ]]; then
    echo "zero-trace: denylist file is empty" >&2
    return 2
  fi

  if command -v rg >/dev/null 2>&1; then
    rg \
      --hidden \
      --fixed-strings \
      --glob '!.git/**' \
      --glob '!**/.build/**' \
      --glob '!coverage/**' \
      --glob '!dist/**' \
      --glob '!node_modules/**' \
      --files-with-matches \
      --no-messages \
      -I \
      --file "$denylist" \
      "$target"
    return
  fi

  grep \
    --recursive \
    --files-with-matches \
    --binary-files=without-match \
    --exclude-dir=.git \
    --exclude-dir=.build \
    --exclude-dir=coverage \
    --exclude-dir=dist \
    --exclude-dir=node_modules \
    --fixed-strings \
    --file="$denylist" \
    "$target"
}

target="${1:-.}"
found=0

path_status=0
reject_noncanonical_tree_paths "$target" || path_status=$?
if [[ $path_status -ne 0 ]]; then
  exit 2
fi

scan_status=0
tree_matches="$(scan_tree "$target")" || scan_status=$?
case "$scan_status" in
0) record_unallowlisted "$tree_matches" ;;
1) ;;
*)
  echo "zero-trace: source scan failed" >&2
  exit 2
  ;;
esac

denylist_status=0
scan_denylist "$target" || denylist_status=$?
case "$denylist_status" in
0) found=1 ;;
1) ;;
*) exit 2 ;;
esac

if [[ $# -eq 0 ]] && git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  mapfile_support=0
  if [[ -n "${BASH_VERSION:-}" ]] && (( BASH_VERSINFO[0] >= 4 )); then
    mapfile_support=1
  fi

  if (( mapfile_support )); then
    mapfile -t revisions < <(git rev-list --all)
  else
    revisions=()
    while IFS= read -r revision; do
      revisions+=("$revision")
    done < <(git rev-list --all)
  fi

  if (( ${#revisions[@]} > 0 )); then
    history_path_status=0
    reject_noncanonical_history_paths "${revisions[@]}" || history_path_status=$?
    if [[ $history_path_status -ne 0 ]]; then
      exit 2
    fi

    history_status=0
    history_matches="$(git grep \
      --line-number \
      --full-name \
      -I \
      -E \
      -e "$email_pattern" \
      -e "$unix_home_pattern" \
      -e "$windows_home_pattern" \
      -e "$aws_access_key_pattern" \
      -e "$private_key_pattern" \
      "${revisions[@]}" \
      -- | awk -F: 'NF >= 4 { print $1 ":" $2 ":" $3 }' | sort -u)" || history_status=$?
    case "$history_status" in
    0) record_unallowlisted "$history_matches" history ;;
    1) ;;
    *)
      echo "zero-trace: Git history scan failed" >&2
      exit 2
      ;;
    esac
  fi

  denylist="${MEMORY_CORTEX_DENYLIST_FILE:-}"
  for revision in "${revisions[@]}"; do
    if [[ -n "$denylist" ]]; then
      denylist_history_status=0
      git grep \
        --name-only \
        --full-name \
        -I \
        --fixed-strings \
        -f "$denylist" \
        "$revision" \
        -- || denylist_history_status=$?
      case "$denylist_history_status" in
      0)
        found=1
        break
        ;;
      1) ;;
      *)
        echo "zero-trace: Git history denylist scan failed" >&2
        exit 2
        ;;
      esac
    fi
  done

  if [[ -n "$denylist" ]]; then
    normalized_status=0
    node "$script_dir/zero-trace-normalized.mjs" \
      --denylist "$denylist" \
      --target "$target" \
      --history || normalized_status=$?
    case "$normalized_status" in
    0) ;;
    1) found=1 ;;
    *) exit 2 ;;
    esac
  fi
fi

if (( found )); then
  echo "zero-trace: prohibited private identifier, machine path, or secret detected" >&2
  exit 1
fi

echo "zero-trace: clean"
