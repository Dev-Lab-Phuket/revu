#!/bin/sh
set -eu
root=$(mktemp -d "${TMPDIR:-/tmp}/revu-repo-capture.XXXXXXXX")
trap 'rm -rf "$root"' EXIT
mkdir "$root/home" "$root/config" "$root/data" "$root/tmp"
bun=$(command -v bun)
env -i PATH=/usr/bin:/bin HOME="$root/home" XDG_CONFIG_HOME="$root/config" XDG_DATA_HOME="$root/data" \
  REVU_STATE_PATH="$root/state.db" TMPDIR="$root/tmp" LC_ALL=C TZ=UTC \
  "$bun" "$(dirname "$0")/capture.ts" "$@"
