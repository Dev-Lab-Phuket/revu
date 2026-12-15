#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "$0")/../.."
bun=$(command -v bun)
if [[ ! -d node_modules ]]; then
  "$bun" install --frozen-lockfile
fi
sandbox=$(mktemp -d)
trap 'rm -rf -- "$sandbox"' EXIT
mkdir -p crates/revu/tests/golden/{providers_vcs,providers_context,providers_memory_docs}
run_bun() {
  env -i PATH=/usr/bin:/bin HOME="$sandbox" TMPDIR="$sandbox" \
    XDG_CONFIG_HOME="$sandbox/config" XDG_DATA_HOME="$sandbox/data" \
    XDG_STATE_HOME="$sandbox/state" XDG_CACHE_HOME="$sandbox/cache" \
    REVU_STATE_PATH="$sandbox/state.db" "$bun" "$@"
}
case ${1:-capture} in
  capture)
    run_bun parity/providers/capture.ts
    mkdir -p crates/revu-engine/tests/fixtures/providers_state
    run_bun parity/providers/state.ts capture
    ;;
  verify)
    REVU_PROVIDER_PARITY_DIR="$sandbox" cargo test --locked -p revu-engine \
      --test providers_state -- --ignored --exact export_provider_state
    run_bun parity/providers/state.ts verify "$sandbox/rust.db"
    ;;
  *) printf 'Usage: %s [capture|verify]\n' "$0" >&2; exit 2 ;;
esac
