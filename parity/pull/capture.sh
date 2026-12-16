#!/bin/sh
set -eu
cd "$(dirname "$0")/../.."
[ -d node_modules ] || bun install --frozen-lockfile
exec bun parity/pull/capture.ts "$@"
