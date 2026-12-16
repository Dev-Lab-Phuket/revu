#!/usr/bin/env bash
set -euo pipefail
if (( $# == 0 )) || [[ -z $1 ]]; then
  printf 'Usage: %s FILTER [CARGO_TEST_ARGS...]\n' "$0" >&2
  exit 2
fi
filter=$1
shift
if (( $# == 0 )); then
  set -- --workspace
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
case $filter in
  providers_vcs|providers_context|providers_memory_docs|local_review|local_state_cache|local_scan)
    # Render full passing test names even when a caller supplies --quiet.
    set -- "$@" --format pretty
    ;;
esac
cargo test --locked "${args[@]}" -- "$filter" "$@" 2>&1 | tee "$output"
if ! awk '/^test result: / { ran += $4 + $6 } END { exit !(ran > 0) }' "$output"; then
  printf 'No tests ran for filter: %s\n' "$filter" >&2
  exit 1
fi
case $filter in
  providers_vcs|providers_context|providers_memory_docs)
    inventory="$(dirname -- "$0")/../parity/providers/tests.tsv"
    ;;
  local_scan)
    inventory="$(dirname -- "$0")/../parity/local/local_scan/tests.tsv"
    ;;
  local_review|local_state_cache)
    inventory="$(dirname -- "$0")/../parity/local/shared/tests.tsv"
    ;;
  *) exit 0 ;;
esac
awk -v gate="$filter" '
  FILENAME == ARGV[1] { if ($1 == gate) expected[$2] = 1; next }
  $1 == "test" && $3 == "..." && $4 == "ok" { passed[$2] = 1 }
  END {
    for (test in expected) {
      count++
      if (!passed[test]) {
        printf "Missing passing %s case: %s\n", gate, test > "/dev/stderr"
        failed = 1
      } else {
        printf "Inventory confirmed: %s\n", test
      }
    }
    if (!count) {
      printf "No cases inventoried for: %s\n", gate > "/dev/stderr"
      failed = 1
    }
    exit failed
  }' "$inventory" "$output"
