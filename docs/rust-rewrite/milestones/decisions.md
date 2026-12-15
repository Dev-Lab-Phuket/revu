# Optional typed decisions (Rust)

The TypeScript implementation at `9edfdfb` remains the reference. This milestone integrates the optional decision adapters, canonical state and calibration, decision branches of gate/review/verify/thread feedback, and the decisions export/setup and decision-related doctor checks. Ordinary review orchestration, reviewer tool dispatch, and unrelated doctor checks remain with their owning milestones.

## Integration

- The host configuration and HTTP client use the same literal-loopback URL parser. The command-lifetime factory creates independent HTTP clients, reuses ONNX clients keyed by resolved model directory and runtime options, and closes the reusable sessions. The workflow coordinator connects the configured adapter, calibration, and optional SQLite recorder. Gate, second sample, verifier prefilter, and thread reply retain their ordinary fallbacks; only an active calibrated answer can steer the decision. The review plan carries the second-sample row through to verified teacher labels.
- HTTP and ONNX share one typed answer decoder. HTTP also requires an exact set of answer keys; ONNX checks the requested keys. Doctor and the workflow use one calibration parser, and setup and deep doctor share the fixed smoke request and session path. Setup validation now lives with the real command rather than in both deferred dispatch and setup.
- The opt-in `onnx` feature keeps the lane's `ort = 2.0.0-rc.15` (dynamic ONNX Runtime binding) and `tokenizers` choice. The native adapter compiles with the feature; the default dependency graph excludes `ort`, `ort-sys`, and `tokenizers`. The default binary keeps the TypeScript standalone refusal and the decision path fails open. The build does not download or link a bundled runtime.

## Known limits (shared with TypeScript)

- HTTP admits at most four active calls, with cancellable FIFO waiters and no separate pending-count limit or queue deadline. The cached, shared `/health` request has its own deadline; `/route` starts a fresh deadline after admission and health and covers both headers and body consumption. Route body timeout is an invalid answer, not a circuit break or warning. There is no additional response-size cap. A send failure or pre-header timeout drains queued callers without aborting independent routes already in flight.
- Setup reads export provenance and hashes the bytes it copies; the source need not declare artifact sizes or digests. Installed verification checks regular artifact sizes, configuration agreement and manifest-derived model identity, not content hashes on every load. Same-size changes to installed model bytes are not detected by that startup check.
- Publication checks for an absent destination before staging and again after smoke, then uses an ordinary directory rename. This is not an atomic no-replace guarantee against an empty destination created between the final check and rename. Cleanup is attempted on staging/smoke/publication failure; if cleanup itself fails, the cleanup error is surfaced, as in the TypeScript awaited removal, without another recovery path.

## Scope and size

Net Rust source added against `ac2971b`, including tests within source modules and excluding fixtures and docs:

| Crate | Application lines | Test lines |
| --- | ---: | ---: |
| `revu-core` | 23 | 0 |
| `revu-engine` | 3,758 | 2,592 |
| `revu-tui` | 0 | 0 |
| `revu` | 331 | 574 |
| **Total** | **4,112** | **3,166** |

Plan: 4,000 application and 3,700 test lines. The application overage is the integration needed to expose configured backend/calibration, doctor diagnostics and verified second-sample labels. Tests use synthetic loopback responses, fake native sessions, and committed TypeScript-produced vectors and SQLite data. They do not establish live native runtime availability, inference/model parity, or backend quality.

## Acceptance

| Check | Result |
| --- | --- |
| `cargo check --workspace --all-targets --locked` | Exit 0. |
| `cargo fmt --all -- --check` | Exit 0. |
| `cargo clippy --workspace --all-targets --locked -- -D warnings` | Exit 0. |
| `cargo test --workspace --locked` | Exit 0: 118 passed, 4 existing opt-in/helper tests ignored. |
| `git diff --quiet 9edfdfb HEAD -- src test package.json bun.lock bunfig.toml tsconfig.json biome.json .github/workflows/lint.yml scripts agents prompts themes skills` | Exit 0; a separate working-tree diff against the same baseline also passed. |
| `ci/accept.sh decisions_sidecar` | Exit 0: 13 passed. |
| `ci/accept.sh decisions_bundle` | Exit 0: 21 passed. |
| `ci/accept.sh decisions_export -p revu --test golden` | Exit 0: 2 passed. |
| `cargo check -p revu --locked --features onnx` | Exit 0. |
| `cargo clippy -p revu --all-targets --locked --features onnx -- -D warnings` | Exit 0. |
| `cargo test --workspace --locked --all-features` | Exit 0: 117 passed, the same 4 tests ignored. |
| `ci/accept.sh decisions_bundle --workspace --features onnx` | Exit 0: 20 passed, including the native adapter's fake-tensor codec test. |
| `cargo test -p revu-engine --locked --test decisions_state decisions_state_typescript_reopens_rust_write -- --ignored` | Exit 0 with `REVU_PARITY_BUN` set: TypeScript reopened and verified a Rust-written row. |
| `cargo build --workspace --locked --all-features` | Exit 0. |
| `git diff --check` | Exit 0. |

The Clippy commands succeeded with no Rust lint errors. Cargo still emits the existing unused-dependency warnings for the base `revu` and `revu-tui` manifests.

GitNexus could not resolve the Rust worktree symbols from the primary index (unknown blast radius). Caller lookup in the worktree confirmed the affected routes: host config and HTTP both consume the shared URL guard; CLI dispatch calls the actual doctor/setup handlers; HTTP and ONNX use shared answer validation; stage helpers and feedback call the decision coordinator. No commit or push was performed.
