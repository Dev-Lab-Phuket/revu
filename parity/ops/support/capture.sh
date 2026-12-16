#!/bin/sh
set -eu
cd "$(dirname "$0")/../../.."
if [ ! -d node_modules ]; then
    bun install --frozen-lockfile
fi
case "${1:-}" in
    '') path=parity/ops/support/golden ;;
    admin_files|ops_learnings|admin_state) path=parity/ops/support/golden/$1 ;;
    *) printf >&2 'Usage: sh parity/ops/support/capture.sh [admin_files|ops_learnings|admin_state]\n'; exit 2 ;;
esac
# Both CLI runtimes report the physical cwd; seed the capture at a physical path.
TMPDIR=$(cd "${TMPDIR:-/tmp}" && pwd -P) exec bun parity/capture/golden.ts "$path"
