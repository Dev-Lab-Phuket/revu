#!/usr/bin/env bash
set -euo pipefail
if (( $# < 2 || $# > 3 )); then
  printf 'Usage: bash %s BASELINE OUTPUT [CASE]\n' "$0" >&2
  exit 2
fi
here=$(cd "$(dirname "$0")" && pwd -P)
reference=$(cd "$1" && pwd -P)
output=$(cd "$(dirname "$2")" && pwd -P)/$(basename "$2")
workspace=$(cd "$here/../.." && pwd -P)
case "$output" in "$reference"/*)
  case "$output" in "$workspace/parity/stages/"*) [[ "$workspace" != "$reference" ]] || exit 2;;
    *) printf 'Output must not modify the reference checkout\n' >&2; exit 2;;
  esac;;
esac
[[ ! -L "$output" ]] || exit 2
[[ $(git -C "$reference" rev-parse HEAD) == 9edfdfb73dab85e739a73b6014fbc1b9e6d36574 ]]
git -C "$reference" diff --quiet HEAD -- src test package.json bun.lock bunfig.toml tsconfig.json biome.json .github/workflows/lint.yml scripts agents prompts themes skills
if [[ ! -d "$reference/node_modules" ]]; then
  printf 'Run bun install --frozen-lockfile in the pinned reference checkout before capture\n' >&2
  exit 2
fi
sandbox=$(mktemp -d)
trap 'rm -rf -- "$sandbox"' EXIT
mkdir -p "$sandbox/home" "$sandbox/config" "$sandbox/data" "$sandbox/state" "$sandbox/cache" "$sandbox/tmp"
cd "$sandbox"
env -i "PATH=$PATH" "HOME=$sandbox/home" "XDG_CONFIG_HOME=$sandbox/config" "XDG_DATA_HOME=$sandbox/data" \
  "XDG_STATE_HOME=$sandbox/state" "XDG_CACHE_HOME=$sandbox/cache" "TMPDIR=$sandbox/tmp" \
  "REVU_CONFIG_PATH=$sandbox/config/revu.toml" "REVU_STATE_PATH=$sandbox/state/revu.sqlite" \
  TZ=UTC LC_ALL=C bun "$here/capture.ts" "$reference" "$output" "${3:-foundation}"
