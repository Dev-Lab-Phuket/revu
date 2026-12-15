#!/usr/bin/env bash
set -euo pipefail
if (( $# != 2 )); then printf 'Usage: bash %s BASELINE OUTPUT\n' "$0" >&2; exit 2; fi
reference=$(cd "$1" && pwd -P)
output_dir=$(cd "$(dirname "$2")" && pwd -P)
output="$output_dir/$(basename "$2")"
if [[ $(git -C "$reference" rev-parse HEAD) != 9edfdfb73dab85e739a73b6014fbc1b9e6d36574 ]]; then exit 2; fi
git -C "$reference" diff --quiet HEAD -- agents src package.json bun.lock
sandbox=$(mktemp -d)
trap 'rm -rf -- "$sandbox"' EXIT
mkdir -p "$sandbox/home" "$sandbox/config" "$sandbox/state" "$sandbox/cache" "$sandbox/tmp"
config="$sandbox/config/revu.toml"
printf '[engine.direct.models]\n' > "$config"
environment=(env -i "PATH=$PATH" "HOME=$sandbox/home" "XDG_CONFIG_HOME=$sandbox/config" "XDG_STATE_HOME=$sandbox/state" "XDG_CACHE_HOME=$sandbox/cache" "TMPDIR=$sandbox/tmp" "REVU_CONFIG_PATH=$config" "REVU_STATE_PATH=$sandbox/state/revu.sqlite" SYNTHETIC_OTHER=fixture-only)
if [[ ! -d "$reference/node_modules" ]]; then
  (cd "$reference" && "${environment[@]}" bun install --frozen-lockfile)
fi
"${environment[@]}" bun "$(dirname "$0")/capture.ts" "$reference" "$output"
