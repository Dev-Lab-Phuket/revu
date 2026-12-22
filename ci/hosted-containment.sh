#!/bin/sh
# Real, non-publishing qualification on a dedicated, idle Linux Docker daemon.
# Invoke with: sh ci/hosted-containment.sh REPOSITORY@sha256:DIGEST
set -eu

unavailable() {
    printf '%s\n' "UNAVAILABLE: $1" >&2
    exit 2
}

[ "$#" -eq 1 ] || unavailable 'provide one preloaded digest-pinned worker image'
image=$1
case "$image" in
    *@sha256:*) ;;
    *) unavailable 'provide a repo digest, not a tag or image ID' ;;
esac
[ "$(uname -s)" = Linux ] || unavailable 'requires a dedicated Linux Docker host'
[ -S /var/run/docker.sock ] || unavailable 'local Docker socket missing'
if [ -x /usr/bin/docker ]; then
    docker=/usr/bin/docker
elif [ -x /usr/local/bin/docker ]; then
    docker=/usr/local/bin/docker
else
    unavailable 'Docker CLI missing from supported fixed paths'
fi

root=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd -P)
work=$(mktemp -d /tmp/revu-hosted-qualification.XXXXXXXX)
trap 'rm -rf -- "$work"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
mkdir "$work/docker"
marker=$work/host-marker
printf '%s\n' 'revu hosted containment dummy marker' > "$marker"
chmod 644 "$marker"

# Probe only the same local daemon, with no CLI config, credentials, or pulls.
timeout -k 5 15 env -i "$docker" --config "$work/docker" --host unix:///var/run/docker.sock \
    info --format '{{.OSType}}' > "$work/os" 2>/dev/null || unavailable 'local daemon unreachable'
IFS= read -r os < "$work/os" || unavailable 'daemon operating system unknown'
[ "$os" = linux ] || unavailable 'daemon is not Linux'
timeout -k 5 15 env -i "$docker" --config "$work/docker" --host unix:///var/run/docker.sock \
    image inspect -- "$image" >/dev/null 2>&1 || unavailable 'pinned image not preloaded'

cd "$root"
if output=$(REVU_CONTAINMENT_IMAGE=$image REVU_CONTAINMENT_MARKER=$marker \
    cargo test --offline --locked -p revu-engine --lib \
    hosted::launcher::tests::hosted_real_containment -- --ignored --exact); then
    printf '%s\n' "$output"
else
    printf '%s\n' "$output" >&2
    exit 1
fi
case "$output" in
    *'test hosted::launcher::tests::hosted_real_containment ... ok'*) ;;
    *) printf '%s\n' 'FAIL: production containment test did not pass' >&2; exit 1 ;;
esac
printf '%s\n' 'PASS: production launcher containment, bounded dummy exchange, cancellation and orphan cleanup'
