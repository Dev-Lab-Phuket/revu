# Optional typed decisions (Rust)

The TypeScript implementation at `9edfdfb` remains the reference. This milestone integrates the optional decision adapters, canonical state and calibration, decision branches of gate/review/verify/thread feedback, and the decisions export/setup and decision-related doctor checks. Ordinary review orchestration, reviewer tool dispatch, and unrelated doctor checks remain with their owning milestones.

## Integration

- The host configuration and HTTP client use the same literal-loopback URL parser. The command-lifetime factory builds independent HTTP clients and reuses ONNX clients by resolved model directory and runtime options. Gate, second sample, verifier prefilter, and thread reply retain their ordinary fallbacks; only active calibrated answers can steer them. The review plan carries the second-sample row through to verified teacher labels.
- Callers compose the factory, calibration and optional SQLite recorder directly in the decision coordinator. HTTP and ONNX validate their responses once at the transport boundary; HTTP requires the exact set of answer keys, while ONNX checks requested keys. Setup and deep doctor share the smoke request and client; ordinary inference bypasses doctor-specific bundle status and runtime probing.
- The opt-in `onnx` feature keeps the lane's `ort = 2.0.0-rc.15` (dynamic ONNX Runtime binding) and `tokenizers` choice. The native adapter compiles with the feature; the default dependency graph excludes `ort`, `ort-sys`, and `tokenizers`. The default binary keeps the TypeScript standalone refusal and the decision path fails open. The build does not download or link a bundled runtime.

## Known limits (shared with TypeScript)

- HTTP admits at most four active calls, with cancellable FIFO waiters and no separate pending-count limit or queue deadline. The cached, shared `/health` request has its own deadline; `/route` starts a fresh deadline after admission and health and covers both headers and body consumption. Route body timeout is an invalid answer, not a circuit break or warning. There is no additional response-size cap. A send failure or pre-header timeout drains queued callers without aborting independent routes already in flight.
- Setup reads export provenance and hashes the bytes it copies; the source need not declare artifact sizes or digests. Installed verification checks regular artifact sizes, configuration agreement and manifest-derived model identity, not content hashes on every load. Same-size changes to installed model bytes are not detected by that startup check. Metadata has no separate byte cap. The artifact itself cannot be a symlink and its resolved path must stay in the bundle; an in-bundle symlinked parent is allowed.
- Publication checks for an absent destination before staging and again after smoke, then uses an ordinary directory rename. This is not an atomic no-replace guarantee against an empty destination created between the final check and rename. Cleanup is attempted on staging/smoke/publication failure; if cleanup itself fails, the cleanup error is surfaced, as in the TypeScript awaited removal, without another recovery path.

## Scope and size

Added lines against `ac2971b848ce1800bfa4d9d2d9da313874228670`; deletions are not subtracted. Rust test-only code counts as test lines.

| Crate or fixture location | Application lines | Test lines | Generated fixtures (excluded) |
| --- | ---: | ---: | --- |
| `revu-core` | 31 | 0 | — |
| `revu-engine` | 3,652 | 2,583 | — |
| `revu-tui` | 0 | 0 | — |
| `revu` | 315 | 587 | 95 golden lines |
| `parity/decisions` (shared) | — | — | 303 JSON lines; 356,352-byte SQLite seed |
| **Total** | **3,998** | **3,170** | **398 text lines and one SQLite seed** |

Both budgets pass (4,000 application, 3,700 tests). To regenerate the vectors after a frozen-lockfile install, run `bun parity/capture/decisions.ts` from the repository root. It captures sidecar messages and typed outputs, bundle bytes and digests, canonical state and calibration vectors, SQLite decisions, and CLI export goldens from the unchanged TypeScript reference. It uses fake fetch, synthetic artifacts and fake smoke; the checked-in fixtures require neither Bun nor live inference in Rust CI. This does not establish runtime availability, model parity or backend quality.

## Acceptance

| Check | Result |
| --- | --- |
| `cargo fmt --all -- --check` | Exit 0. |
| `cargo clippy --workspace --all-targets --locked -- -D warnings` | Exit 0. |
| `cargo test --workspace --locked` | Exit 0: 117 passed, 4 existing opt-in/helper tests ignored. |
| `git diff --quiet 9edfdfb HEAD -- src test package.json bun.lock bunfig.toml tsconfig.json biome.json .github/workflows/lint.yml scripts agents prompts themes skills` | Exit 0. |
| `ci/accept.sh decisions_sidecar` | Exit 0: 13 passed. |
| `ci/accept.sh decisions_bundle` | Exit 0: 20 passed; the multi-chunk digest assertion moved into the end-to-end setup test. |
| `ci/accept.sh decisions_export -p revu --test golden` | Exit 0: 2 passed. |
| `cargo check -p revu --locked --features onnx` | Exit 0. |
| `cargo clippy -p revu --all-targets --locked --features onnx -- -D warnings` | Exit 0. |
| `cargo test --workspace --locked --all-features` | Exit 0: 116 passed, 4 ignored. |
| `ci/accept.sh decisions_bundle --workspace --features onnx` | Exit 0: 19 passed, including the fake-tensor codec test. |
| `git diff --check` | Exit 0. |

Clippy found no Rust lint errors; the existing unused-dependency manifest warnings remain. The primary GitNexus index did not resolve the Rust worktree symbols. Worktree caller checks confirmed the affected paths: gate, review, verify and feedback use the coordinator; setup and deep doctor use the shared smoke path; ONNX load and bundle tooling share artifact verification. No remote changes were made.
