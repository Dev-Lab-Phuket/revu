#!/bin/sh
set -eu
: "${REVU_SANDBOX_TEST_IMAGE:?Set REVU_SANDBOX_TEST_IMAGE to the locally installed containment image}"
command -v docker >/dev/null || { echo 'Docker client unavailable' >&2; exit 1; }
docker info --format '{{.OSType}}' | { read -r os; test "$os" = linux; } || { echo 'Docker Linux engine unavailable' >&2; exit 1; }
docker image inspect --format '{{.Id}}' -- "$REVU_SANDBOX_TEST_IMAGE" >/dev/null || { echo 'Containment image unavailable; pull or build it first' >&2; exit 1; }
if [ -n "$(docker ps -a --filter label=io.revu.sandbox=1 --format '{{.Names}}')" ]; then
    echo 'Containment proof requires no other labelled sandboxes' >&2
    exit 1
fi
export REVU_SANDBOX_TEST_SECRET="dummy-host-value-$$"
log=$(mktemp)
trap 'rm -f "$log"' EXIT HUP INT TERM
if cargo test --locked -p revu-engine --test sandbox_containment -- --ignored --test-threads=1 --nocapture > "$log" 2>&1; then
    cat "$log"
else
    cat "$log" >&2
    exit 1
fi
grep -Eq 'test result: ok\. [1-9][0-9]* passed; 0 failed;' "$log" || { echo 'No containment tests passed' >&2; exit 1; }
test -z "$(docker ps -a --filter label=io.revu.sandbox=1 --format '{{.Names}}')" || { echo 'Containment test left a sandbox behind' >&2; exit 1; }
