# Base — workspace, compatibility contracts and test foundation

The four-crate workspace pins Rust 1.100.0 and commits `Cargo.lock`. TypeScript at `9edfdfb` remains the compatibility oracle. The Rust executable is wired to the CLI parser; commands whose handlers belong to later milestones can parse successfully and then report that the handler is not yet implemented. The golden suite does not establish handler parity.

## Verification

| Check | Result |
| --- | --- |
| `cargo fmt --all -- --check` | Passed. |
| `cargo build --workspace --locked` | Passed; Cargo warned about unused workspace-boundary dependencies. |
| `cargo clippy --workspace --all-targets --locked -- -D warnings` | Failed: `clippy::question_mark` in `crates/revu-engine/src/state/retention.rs:288`. The implementation was left unchanged during commit preparation. |
| `cargo test --workspace --locked` | 75 passed, 4 ignored, 0 failed. |
| `bash ci/accept.sh base_identity` | 2 passed. |
| `bash ci/accept.sh base_config` | 8 passed. |
| `bash ci/accept.sh base_state` | 30 passed, 1 ignored. |
| `bash ci/accept.sh base_isolation` | 4 passed. |
| `bash ci/accept.sh cli_surface -p revu --test golden` | 1 passed; executable comparison of the [CLI case inventory](../../../crates/revu/tests/golden/cli_surface/README.md). |
| `bun parity/state/verify/reverse.ts` | Passed: the unchanged TypeScript loader opened and verified populated Rust-seeded SQLite state at schema v32. |
| Reference-path diff and status against `9edfdfb` | Clean; no restoration required. See [TypeScript baseline](../BASELINE.md) for the separate load-sensitive TypeScript suite results. |

The standard checks are not all green because of Clippy. These are offline checks, not evidence of live backend or transport parity.

## Handoffs and compatibility decisions

- `revu_core::test_support::TestContext` (non-default `test-support` feature) supplies owned state, HOME, XDG config, and repository paths. Pass these explicitly; set environment overrides on child processes only.
- `revu_core::types` owns the shared DTOs. Use `revu_core::state::finding_fingerprint` and the identity-specific normalizers for storage, not the stricter filesystem path guard.
- `revu_engine::state::{StateDb, StateError, state_path}` owns opening, version checks and migration pragmas. Transaction methods use the owned, configured connection rather than reopening it. The [state fixtures](../../../parity/state/history/README.md) and [reverse parity script](../../../parity/state/verify/README.md) cover the shared SQLite boundary.
- The [configuration vectors](../../../parity/vectors/config/README.md) cover discovery, validated TOML/YAML projections, defaults, aliases, strict Direct objects and effective override precedence. Validation is explicit in the Rust schema rather than delegated to a JSON Schema engine. Defaults snapshots do not establish exact diagnostic wording, every numeric boundary, or full picomatch conformance; profile matching uses a regex adapter.
- Base uses `toml` 1 for config parsing and `rusqlite` 0.37 for the synchronous bundled SQLite boundary, rather than the survey's 0.9 and 0.38 suggestions. HTTP/Tokio and terminal rendering are deferred to milestones that use them. The base subprocess test harness uses bounded synchronous execution and Unix process groups.
- Capture deterministic TypeScript CLI artifacts using the [parity capture inventory](../../../parity/capture/README.md). Rust golden checks consume committed artifacts without running Bun.

## Size against plan

Physical Rust lines, with `test_support` counted as tests; excludes captured fixtures. Embedded application SQL is counted separately.

| Crate | Application Rust | Test Rust | Application SQL |
| --- | ---: | ---: | ---: |
| `revu` | 2,051 | 681 | 0 |
| `revu-core` | 4,984 | 2,379 | 0 |
| `revu-engine` | 2,561 | 1,460 | 149 |
| `revu-tui` | 1 | 0 | 0 |
| **Total** | **9,597** | **4,520** | **149** |

Application code exceeds the 6,800-line estimate: the main contributors are the host configuration schema and validation, Commander-compatible parsing and output, and SQLite migrations and maintenance. Test code is below the 5,800-line estimate and the 1.5× application cap.
