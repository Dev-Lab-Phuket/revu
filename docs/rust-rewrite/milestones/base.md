# Base — workspace, compatibility contracts and test foundation

The four-crate workspace pins Rust 1.100.0 and commits `Cargo.lock`. TypeScript at `9edfdfb` remains the compatibility oracle. The Rust executable parses the full command inventory; valid commands whose handlers belong to later milestones report that the handler is not yet implemented. The golden suite does not establish handler parity.

## Verification

| Check | Result |
| --- | --- |
| `cargo fmt --all -- --check` | Passed. |
| `cargo clippy --workspace --all-targets --locked -- -D warnings` | Passed. |
| `cargo build --workspace --locked` | Passed. Unused manifest dependencies at future crate boundaries are still reported by Cargo. |
| `cargo test --workspace --locked` | 69 passed, 3 ignored, 0 failed. |
| `ci/accept.sh base_identity` | 2 passed. |
| `ci/accept.sh base_config` | 7 passed. |
| `ci/accept.sh base_state` | 29 passed. |
| `ci/accept.sh base_isolation` | 4 passed. |
| `ci/accept.sh cli_surface -p revu --test golden` | 1 passed; executable comparison against the full [CLI case inventory](../../../crates/revu/tests/golden/cli_surface/README.md). |
| `bun parity/state/verify/reverse.ts` | Passed: the unchanged TypeScript loader opened populated Rust-seeded SQLite state at schema v32 and verified run, PR and finding records. |
| Reference-path diff against `9edfdfb` | Clean. See the [TypeScript baseline](../BASELINE.md) for separate TypeScript suite evidence. |

These are offline checks, not evidence of live backend, transport, or recall parity.

## Handoffs

- `revu_core::test_support::TestContext` (non-default `test-support` feature) supplies owned HOME, XDG, state and repository paths. Pass these explicitly; set environment overrides on child processes only.
- `revu_core::types` owns the shared wire DTOs. Use `revu_core::state::finding_fingerprint` and the identity-specific normalizers for storage, not the stricter filesystem path guard.
- `revu_engine::state::{StateDb, StateError, state_path}` owns open policy and migrations. State stays on the owning connection. Writable opens take the reference's immediate migration transaction; neither fresh nor migrated databases are marked with a Rust-specific `application_id`. Read-only previews detach main/WAL bytes without opening SQLite on the original. See the [SQLite fixtures and reverse check](../../../parity/state/verify/README.md); inputs for versions 0–32 are representative, not recovered release databases.
- The [configuration vectors](../../../parity/vectors/config/README.md) cover discovery, validated TOML/YAML projections, strict Direct objects, aliases and override precedence. Validation is explicit rather than delegated to a JSON Schema engine. The vectors do not establish full picomatch conformance or dependency-specific diagnostics. The base repo YAML loader follows the reference's read semantics; tool sandbox and custom-agent path guards are separate.
- Base uses `toml` 1 and `rusqlite` 0.37, rather than the survey's 0.9 and 0.38 suggestions. HTTP/Tokio and terminal rendering are deferred to milestones that use them. The subprocess test harness uses bounded synchronous execution and Unix process groups.
- Capture deterministic TypeScript CLI artifacts using the [parity capture guide](../../../parity/capture/README.md). Cargo golden checks consume committed artifacts without running Bun.

## Size against plan

Added lines against `9edfdfb`. Source Rust includes 339 test-support lines under `src`; inline `#[cfg(test)]` modules, integration tests and hand-written test fixtures count as tests. Generated captures and production SQL/schema data are separate.

| Crate | Source Rust | Tests | Generated test text | SQLite fixtures (files) | Production SQL | Generated schema manifest |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `revu` | 1,991 | 599 | 1,067 | 0 | 0 | 0 |
| `revu-core` | 5,268 | 2,050 | 7,065 | 0 | 0 | 0 |
| `revu-engine` | 2,358 | 1,537 | 1,529 | 33 | 138 | 2,610 |
| `revu-tui` | 1 | 0 | 0 | 0 | 0 | 0 |
| **Total** | **9,618** | **4,186** | **9,661** | **33** | **138** | **2,610** |

Generated binary fixtures total 6,955,008 bytes. The planned budget was 6,800 source / 5,800 test lines. Source is 2,818 lines over: the host and repository config schema, shared wire DTOs and accounting, full Commander-compatible CLI surface, and SQLite migrations, transactions and retention are all base contracts. Even counting test support as tests instead gives 9,279 application and 4,525 test lines.
