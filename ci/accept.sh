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
inventory=
case $filter in
  providers_vcs|providers_context|providers_memory_docs) inventory=providers ;;
  local_review|local_state_cache|local_scan) inventory=local/shared ;;
  pr_review|pr_fixcheck|ask_offline) inventory=pull ;;
  service_feedback|service_fix|poll_offline|service_webhook) inventory=service/shared ;;
  pipeline_local|pipeline_pr) inventory=pipeline ;;
esac
if [[ -n $inventory ]]; then
  # Render full passing test names even when a caller supplies --quiet.
  set -- "$@" --format pretty
fi
cargo test --locked "${args[@]}" -- "$filter" "$@" 2>&1 | tee "$output"
if ! awk '/^test result: / { ran += $4 + $6 } END { exit !(ran > 0) }' "$output"; then
  printf 'No tests ran for filter: %s\n' "$filter" >&2
  exit 1
fi
[[ -n $inventory ]] || exit 0
case "$inventory" in
  service/shared) inventory="$(dirname -- "$0")/../parity/$inventory/$filter.tsv" ;;
  *) inventory="$(dirname -- "$0")/../parity/$inventory/tests.tsv" ;;
esac
awk -v gate="$filter" '
  FILENAME == ARGV[1] { if ($1 == gate) expected[$2] = 1; next }
  $1 == "test" && $3 == "..." {
    pending = $2
    if ($4 == "ok") { passed[pending] = 1; pending = "" }
    else if ($4 == "ignored" || $4 == "FAILED") pending = ""
    next
  }
  /^ok[[:space:]]*$/ && pending != "" { passed[pending] = 1; pending = "" }
  /^test result:/ { pending = "" }
  END {
    for (test in expected) {
      count++
      if (!index(test, gate) || !passed[test]) {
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
