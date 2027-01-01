# Contributing to Revu

Revu is a Rust CLI. Start with the [README](README.md) for setup and the [engineering brief](docs/rust-rewrite/BRIEF.md) for the workspace and compatibility rules. Keep changes small enough to review and include regression tests for changed behavior.

## Development

Use the toolchain pinned in `rust-toolchain.toml` and the checked-in `Cargo.lock`.
The workspace contains `revu-core` (shared types and configuration), `revu-engine`
(review execution, providers, and state), `revu-tui` (terminal UI), and `revu`
(CLI). Run the standard checks with default features; `onnx` is opt-in:

```sh
cargo run --locked -p revu -- --help
cargo fmt --all -- --check
cargo clippy --workspace --all-targets --locked -- -D warnings
cargo test --workspace --locked
cargo build --release --locked -p revu
```

Install from the checkout with `cargo install --path crates/revu --locked`.
Use `ci/accept.sh FILTER [CARGO_TEST_ARGS...]` for a focused check that fails if no test matches. Tests use owned temporary state and sandbox `HOME`, XDG paths and `REVU_STATE_PATH` on child processes. Never read or modify a contributor's real state or credentials. Mock provider, GitHub, OAuth, and model boundaries. CI must not run live inference or authentication.

CI runs the named acceptance inventories and the locked release build and smoke test on Linux and macOS. A separate RustSec advisory check runs on dependency or advisory configuration changes and daily.

See [Development checks](docs/development.md) for the optional local lint hook. Installing it is explicit; dependency installation must not change Git hooks.

## Changes and review

- Work on a feature branch. Explain the behavior, risk, and validation in your pull request. Do not include unrelated formatting or generated local tooling state.
- Preserve finding identifiers, fingerprints, configuration compatibility, usage/cost accounting, CLI events and exit codes unless the change explicitly addresses their contracts.
- Keep model prompts in `prompts/` and the bundled registry. Do not load a developer's global agent configuration at runtime.
- Preserve sandbox, ignore policy, immutable tool scopes, host-trusted routing, and read-only reviewer/verifier boundaries. Only the fixer may receive edit permissions.
- Use newly authored synthetic fixtures. Do not submit private repository code, provider transcripts, real credentials, account identifiers, or third-party material without compatible permission and attribution. Label synthetic provenance accurately.
- Record checks actually run and their limitations. Passing mocked tests does not establish live backend compatibility or measured review quality.

A completed Revu self-review, run with the Rust binary, is a maintainer PR gate:
one `revu branch <base>` review before the PR opens, then a review of only the
commits added later; see `AGENTS.md`. This is a separate authorized operation that can incur model charges; contributors should not supply credentials or bypass cost/run guards to satisfy it. A refused, partial, failed, aborted, or timed-out run is not a completed review.

## Security and license

Report sensitive issues through the process in [SECURITY.md](SECURITY.md), not a public reproduction containing secrets or private source. Contributions must be compatible with the [MIT license](LICENSE); retain required notices for third-party material.
