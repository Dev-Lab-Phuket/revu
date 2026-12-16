# Offline chunk cache round trip

`ts-cache.db` was written by TypeScript using the real chunker, task router, cache planner, and v32 writer. Regenerate it with `bun parity/cache/reverse/verify.ts capture parity/cache/reverse/ts-cache.db`. The Rust `cache_cross_runtime` test uses this file directly.

To check the reverse direction, install dependencies with `bun install --frozen-lockfile` if `node_modules` is absent, then run:

```sh
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
cargo run --locked -p revu-engine --example cache_reverse_seed -- "$scratch/rust.db"
bun parity/cache/reverse/verify.ts verify "$scratch/rust.db"
```

The example runs one completed reviewer task with an offline runner, then supplies synthetic verification and documentation evidence to the Rust proposal builder and independent writer. TypeScript opens a copy read-only and uses its own cache planner to check that the Rust-written anchor relocates the retained finding from lines 10–11 to 20–21, with the documentation candidate linked to the relocated finding and raw provenance unchanged. It also asserts that the unchanged review stage never calls its runner. No inference, external state, or Cargo-to-Bun dependency is involved.
