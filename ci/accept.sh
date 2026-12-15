#!/usr/bin/env bash
set -euo pipefail
if (( $# == 0 )) || [[ -z $1 ]]; then
  printf 'Usage: %s FILTER [CARGO_TEST_ARGS...]\n' "$0" >&2
  exit 2
fi
filter=$1
shift
if (( $# == 0 )); then
  if [[ $filter == auth_offline ]]; then
    # Require both the parity goldens and the native status/logout regressions.
    bash "$0" auth_offline -p revu --test golden
    bash "$0" auth_ -p revu --test codex_auth_cli
    exit 0
  else
    set -- --workspace
  fi
fi
# Split Cargo options from libtest options, retaining the requested filter.
args=()
while (( $# )) && [[ $1 != -- ]]; do
  args+=("$1")
  shift
done
if (( $# )); then shift; fi
output=$(mktemp)
trap 'rm -f -- "$output"' EXIT
cargo test --locked "${args[@]}" -- "$filter" "$@" 2>&1 | tee "$output"
if ! awk '/^test result: / { ran += $4 + $6 } END { exit !(ran > 0) }' "$output"; then
  printf 'No tests ran for filter: %s\n' "$filter" >&2
  exit 1
fi
