#!/usr/bin/env bash
set -euo pipefail

repo_root="$(git rev-parse --show-toplevel)"
scanner="$repo_root/.github/scripts/zero-trace.sh"
fixture_dir="$(mktemp -d)"
trap 'rm -rf "$fixture_dir"' EXIT

printf '%s%s%s\n' 'synthetic.person' '@' 'invalid.example' >"$fixture_dir/seed.txt"

identifier_status=0
"$scanner" "$fixture_dir" >/dev/null 2>&1 || identifier_status=$?
if [[ $identifier_status -ne 1 ]]; then
  echo "zero-trace test: expected identifier rejection, got status $identifier_status" >&2
  exit 1
fi

rm "$fixture_dir/seed.txt"
printf '%s%s\n' 'AKIA' 'ABCDEFGHIJKLMNOP' >"$fixture_dir/seed.txt"

secret_status=0
"$scanner" "$fixture_dir" >/dev/null 2>&1 || secret_status=$?
if [[ $secret_status -ne 1 ]]; then
  echo "zero-trace test: expected secret rejection, got status $secret_status" >&2
  exit 1
fi

rm "$fixture_dir/seed.txt"
printf '%s\n' 'synthetic fixture without identifiers' >"$fixture_dir/clean.txt"

if ! "$scanner" "$fixture_dir" >/dev/null; then
  echo "zero-trace test: scanner rejected a clean synthetic fixture" >&2
  exit 1
fi

denylist="$fixture_dir/private-denylist.txt"
printf '%s\n' 'abc' >"$denylist"
printf '%s\n' 'contains ABC in mixed case' >"$fixture_dir/denylisted.txt"
case_insensitive_denylist_status=0
MEMORY_CORTEX_DENYLIST_FILE="$denylist" \
  "$scanner" "$fixture_dir" >/dev/null 2>&1 || \
  case_insensitive_denylist_status=$?
if [[ $case_insensitive_denylist_status -ne 1 ]]; then
  echo "zero-trace test: case-insensitive denylist match failed, got status $case_insensitive_denylist_status" >&2
  exit 1
fi
rm "$fixture_dir/denylisted.txt" "$denylist"

allowlist="$fixture_dir/zero-trace-allowlist.txt"
printf '%s%s%s\n' 'allowlisted.person' '@' 'invalid.example' >"$fixture_dir/allowlisted.txt"
printf '%s\n' "$fixture_dir/allowlisted.txt:1" >"$allowlist"
if ! MEMORY_CORTEX_ZERO_TRACE_ALLOWLIST_FILE="$allowlist" \
  "$scanner" "$fixture_dir" >/dev/null; then
  echo "zero-trace test: exact source fingerprint was not allowlisted" >&2
  exit 1
fi

printf '%s%s%s\n' 'allowlisted.person' '@' 'invalid.example' >"$fixture_dir/allowlisted.txt"
printf '%s%s%s\n' 'adjacent.person' '@' 'invalid.example' >>"$fixture_dir/allowlisted.txt"
adjacent_status=0
MEMORY_CORTEX_ZERO_TRACE_ALLOWLIST_FILE="$allowlist" \
  "$scanner" "$fixture_dir" >/dev/null 2>&1 || adjacent_status=$?
if [[ $adjacent_status -ne 1 ]]; then
  echo "zero-trace test: adjacent source line bypassed the exact allowlist, got status $adjacent_status" >&2
  exit 1
fi

rm "$fixture_dir/allowlisted.txt"
printf '%s%s%s\n' 'similar.person' '@' 'invalid.example' >"$fixture_dir/allowlisted-copy.txt"
similar_path_status=0
MEMORY_CORTEX_ZERO_TRACE_ALLOWLIST_FILE="$allowlist" \
  "$scanner" "$fixture_dir" >/dev/null 2>&1 || similar_path_status=$?
if [[ $similar_path_status -ne 1 ]]; then
  echo "zero-trace test: similar source path bypassed the exact allowlist, got status $similar_path_status" >&2
  exit 1
fi

rm "$fixture_dir/allowlisted-copy.txt"
printf '%s%s%s\n' 'collision.person' '@' 'invalid.example' >"$fixture_dir/allowlisted.txt:1"
colon_path_status=0
MEMORY_CORTEX_ZERO_TRACE_ALLOWLIST_FILE="$allowlist" \
  "$scanner" "$fixture_dir" >/dev/null 2>&1 || colon_path_status=$?
if [[ $colon_path_status -ne 2 ]]; then
  echo "zero-trace test: colon-bearing source path was not rejected, got status $colon_path_status" >&2
  exit 1
fi

rm "$fixture_dir/allowlisted.txt:1" "$allowlist"

mkdir "$fixture_dir/.build"
printf '%s%s%s\n' 'generated.person' '@' 'invalid.example' >"$fixture_dir/.build/generated.txt"
printf '%s%s%s\n' '/' 'Users/generated' '/build/cache' >>"$fixture_dir/.build/generated.txt"

if ! "$scanner" "$fixture_dir" >/dev/null; then
  echo "zero-trace test: scanner inspected an ignored build cache" >&2
  exit 1
fi

history_dir="$fixture_dir/history"
mkdir "$history_dir"
git -C "$history_dir" init --quiet
neutral_email="contributors""@""memory-cortex.invalid"
printf '%s\n' 'clean history fixture' >"$history_dir/clean.txt"
git -C "$history_dir" add clean.txt
git -C "$history_dir" \
  -c user.name='Memory Cortex Contributors' \
  -c user.email="$neutral_email" \
  -c commit.gpgsign=false \
  commit --quiet --message='test: unsigned neutral history'

if ! (cd "$history_dir" && "$scanner" >/dev/null); then
  echo "zero-trace test: scanner rejected clean history" >&2
  exit 1
fi

tree="$(git -C "$history_dir" rev-parse 'HEAD^{tree}')"
signed_revision="$({
  printf 'tree %s\n' "$tree"
  printf 'author Memory Cortex Contributors <%s> 0 +0000\n' "$neutral_email"
  printf 'committer Memory Cortex Contributors <%s> 0 +0000\n' "$neutral_email"
  printf 'gpgsig synthetic-signature\n\n'
  printf 'test: synthetic signed history\n'
} | git -C "$history_dir" hash-object -t commit -w --stdin)"
git -C "$history_dir" update-ref refs/heads/main "$signed_revision"

if ! (cd "$history_dir" && "$scanner" >/dev/null); then
  echo "zero-trace test: scanner rejected a signed public commit" >&2
  exit 1
fi

printf '%s\n' 'public contributor metadata is allowed' >"$history_dir/public.txt"
git -C "$history_dir" add public.txt
public_email="contributor""@""example.invalid"
git -C "$history_dir" \
  -c user.name='Public Contributor' \
  -c user.email="$public_email" \
  -c commit.gpgsign=false \
  commit --quiet --message='test: public contributor identity'

if ! (cd "$history_dir" && "$scanner" >/dev/null); then
  echo "zero-trace test: scanner rejected public contributor metadata" >&2
  exit 1
fi

denylist_history_dir="$fixture_dir/denylist-history"
mkdir "$denylist_history_dir"
git -C "$denylist_history_dir" init --quiet
denylist="$fixture_dir/private-denylist.txt"
printf '%s\n' 'synthetic-donor-marker-84217' >"$denylist"
printf '%s\n' 'const marker = ["synthetic-donor-", "marker-84217"].join("");' >"$denylist_history_dir/seed.mjs"
git -C "$denylist_history_dir" add seed.mjs
git -C "$denylist_history_dir" \
  -c user.name='Memory Cortex Contributors' \
  -c user.email="$neutral_email" \
  -c commit.gpgsign=false \
  commit --quiet --message='test: seed historical denylist marker'
rm "$denylist_history_dir/seed.mjs"
printf '%s\n' 'current tree is clean' >"$denylist_history_dir/clean.txt"
git -C "$denylist_history_dir" add --all
git -C "$denylist_history_dir" \
  -c user.name='Memory Cortex Contributors' \
  -c user.email="$neutral_email" \
  -c commit.gpgsign=false \
  commit --quiet --message='test: remove historical denylist marker'

denylist_history_status=0
(cd "$denylist_history_dir" && \
  MEMORY_CORTEX_DENYLIST_FILE="$denylist" "$scanner" >/dev/null 2>&1) || \
  denylist_history_status=$?
if [[ $denylist_history_status -ne 1 ]]; then
  echo "zero-trace test: expected historical denylist rejection, got status $denylist_history_status" >&2
  exit 1
fi

allowlist_history_dir="$fixture_dir/allowlist-history"
mkdir "$allowlist_history_dir"
git -C "$allowlist_history_dir" init --quiet
printf '%s%s%s\n' '/' 'Users/synthetic-operator' '/fixture.txt' >"$allowlist_history_dir/private.txt"
git -C "$allowlist_history_dir" add private.txt
git -C "$allowlist_history_dir" \
  -c user.name='Memory Cortex Contributors' \
  -c user.email="$neutral_email" \
  -c commit.gpgsign=false \
  commit --quiet --message='test: seed allowlisted historical path'
allowlisted_revision="$(git -C "$allowlist_history_dir" rev-parse HEAD)"
rm "$allowlist_history_dir/private.txt"
printf '%s\n' 'current tree is clean' >"$allowlist_history_dir/clean.txt"
git -C "$allowlist_history_dir" add --all
git -C "$allowlist_history_dir" \
  -c user.name='Memory Cortex Contributors' \
  -c user.email="$neutral_email" \
  -c commit.gpgsign=false \
  commit --quiet --message='test: remove allowlisted historical path'
history_allowlist="$fixture_dir/history-allowlist.txt"
printf '%s\n' "$allowlisted_revision:private.txt:1" >"$history_allowlist"
if ! (cd "$allowlist_history_dir" && \
  MEMORY_CORTEX_ZERO_TRACE_ALLOWLIST_FILE="$history_allowlist" \
  "$scanner" >/dev/null); then
  echo "zero-trace test: exact history fingerprint was not allowlisted" >&2
  exit 1
fi

printf '%s\n' '*:private.txt:1' >"$history_allowlist"
if ! (cd "$allowlist_history_dir" && \
  MEMORY_CORTEX_ZERO_TRACE_ALLOWLIST_FILE="$history_allowlist" \
  "$scanner" >/dev/null); then
  echo "zero-trace test: durable history fingerprint was not allowlisted" >&2
  exit 1
fi

printf '%s%s%s\n' '/' 'Users/synthetic-operator' '/first-fixture.txt' >"$allowlist_history_dir/boundary.txt"
printf '%s%s%s\n' '/' 'Users/synthetic-operator' '/second-fixture.txt' >>"$allowlist_history_dir/boundary.txt"
git -C "$allowlist_history_dir" add boundary.txt
git -C "$allowlist_history_dir" \
  -c user.name='Memory Cortex Contributors' \
  -c user.email="$neutral_email" \
  -c commit.gpgsign=false \
  commit --quiet --message='test: seed historical allowlist boundary'
rm "$allowlist_history_dir/boundary.txt"
git -C "$allowlist_history_dir" add --all
git -C "$allowlist_history_dir" \
  -c user.name='Memory Cortex Contributors' \
  -c user.email="$neutral_email" \
  -c commit.gpgsign=false \
  commit --quiet --message='test: remove historical allowlist boundary'
printf '%s\n' '*:boundary.txt:1' >>"$history_allowlist"
history_boundary_status=0
(cd "$allowlist_history_dir" && \
  MEMORY_CORTEX_ZERO_TRACE_ALLOWLIST_FILE="$history_allowlist" \
  "$scanner" >/dev/null 2>&1) || history_boundary_status=$?
if [[ $history_boundary_status -ne 1 ]]; then
  echo "zero-trace test: adjacent history line bypassed the exact allowlist, got status $history_boundary_status" >&2
  exit 1
fi

printf '%s%s%s\n' '/' 'Users/synthetic-operator' '/collision-fixture.txt' >"$allowlist_history_dir/collision.txt:1"
git -C "$allowlist_history_dir" add 'collision.txt:1'
git -C "$allowlist_history_dir" \
  -c user.name='Memory Cortex Contributors' \
  -c user.email="$neutral_email" \
  -c commit.gpgsign=false \
  commit --quiet --message='test: seed noncanonical historical path'
collision_revision="$(git -C "$allowlist_history_dir" rev-parse HEAD)"
rm "$allowlist_history_dir/collision.txt:1"
git -C "$allowlist_history_dir" add --all
git -C "$allowlist_history_dir" \
  -c user.name='Memory Cortex Contributors' \
  -c user.email="$neutral_email" \
  -c commit.gpgsign=false \
  commit --quiet --message='test: remove noncanonical historical path'
printf '%s\n' "$collision_revision:collision.txt:1" >"$history_allowlist"
history_colon_status=0
(cd "$allowlist_history_dir" && \
  MEMORY_CORTEX_ZERO_TRACE_ALLOWLIST_FILE="$history_allowlist" \
  "$scanner" >/dev/null 2>&1) || history_colon_status=$?
if [[ $history_colon_status -ne 2 ]]; then
  echo "zero-trace test: colon-bearing history path was not rejected, got status $history_colon_status" >&2
  exit 1
fi

echo "zero-trace test: identifiers, secrets, exact allowlist boundaries, public identities, signatures, and reconstructed historical denylist fragments verified"
