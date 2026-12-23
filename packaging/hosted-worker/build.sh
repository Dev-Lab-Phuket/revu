#!/bin/sh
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
