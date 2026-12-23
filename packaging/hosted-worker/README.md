# Hosted worker image

Build on the supported Linux architecture with an installed Rust musl target and
linker. Build in trusted source, then copy **only** the release worker into the
image context. The controller never builds, pulls, resolves tags, or contacts a
registry. Image transfer and digest provisioning are operator tasks.

```sh
(
    set -eu
    case "$(uname -s):$(uname -m)" in
        Linux:x86_64) target=x86_64-unknown-linux-musl; platform=linux/amd64 ;;
        Linux:aarch64) target=aarch64-unknown-linux-musl; platform=linux/arm64 ;;
        *) printf '%s\n' 'Build on Linux x86_64 or aarch64.' >&2; exit 1 ;;
    esac
    cargo build --offline --release --locked -p revu-worker --target "$target" --target-dir target
    context=$(mktemp -d)
    trap 'rm -r "$context"' EXIT
    cp packaging/hosted-worker/Dockerfile packaging/hosted-worker/.dockerignore "$context/"
    cp "target/$target/release/revu-worker" "$context/"
    docker build --platform "$platform" --network=none --pull=false -t revu-worker:local "$context"
)
```

The tag in that example is only a build output. Preload a trusted image by its
repository manifest digest on the dedicated Linux daemon. For an offline OCI
handoff, use tooling that preserves the repository digest; a tag or image
config hash alone does not qualify. Confirm the digest appears in `RepoDigests`.
No credentials, source, shell, dynamic runtime, or source snapshot go into the
build context or image.

The launcher requires the local `/var/run/docker.sock`, a Docker CLI at
`/usr/bin/docker` or `/usr/local/bin/docker`, cgroup v2 with CPU/memory/swap/PID
controllers, and the built-in seccomp profile and runc. The dedicated daemon
must be idle and exclusive to one controller (and not shared with qualification).
An interrupted worker is labelled for verified recovery on the next start.
An unverified or failed cleanup blocks the review, including publication.

Run qualification with only an already preloaded digest reference:

```sh
sh ci/hosted-containment.sh 'revu-worker@sha256:<manifest-digest>'
```

A missing daemon or image is unavailable, not a passing result. An incompatible
local runtime profile or failed worker/cleanup check also blocks qualification.
