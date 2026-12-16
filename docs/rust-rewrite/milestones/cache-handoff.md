# Cache foundation handoff

Reference: `9edfdfb`; follow `src/` when notes and code disagree. The base, repo and stages milestone handoffs supply the interfaces below. Schema v32 and its migrations are unchanged.

## Production module inventory

The foundation file allowlist covers the parents, not these standalone paths. The parents expose unconditional inline stubs. Each lane owner replaces its inline declaration with the corresponding file declaration when it creates the file; the foundation does not edit lane-owned implementation.

| Owner | Standalone path (relative to the crate's `src/`) | Public module |
| --- | --- | --- |
| Cache/completion | `revu-engine: input/chunk_cache.rs` | `input::chunk_cache` |
| Cache/completion | `revu-engine: cli/local_cache.rs` | `cli::local_cache` |
| Cache/completion | `revu-engine: cli/local_cache_common.rs` | `cli::local_cache_common` |
| Cache/completion | `revu-engine: cli/local_cache_fresh.rs` | `cli::local_cache_fresh` |
| Cache/completion | `revu-engine: cli/run_completion.rs` | `cli::run_completion` |
| Cache/completion | `revu-engine: state/db/chunk_cache.rs` | `state::db::chunk_cache` |
| Benchmark | `revu-engine: bench/mod.rs` | `bench` (`src/bench/index.ts`) |
| Benchmark | `revu-engine: bench/golden.rs` | `bench::golden` |
| Benchmark | `revu-engine: bench/record.rs` | `bench::record` |
| Benchmark | `revu-engine: bench/snapshot.rs` | `bench::snapshot` |
| Benchmark | `revu-engine: state/db/bench.rs` | `state::db::bench` |
| Benchmark | `revu: cli/bench.rs` | `cli::bench` |

`cli::bench::dispatch(&[&str], &ArgMatches) -> Option<Outcome>` runs after the existing maintenance validation. The stub returns `None`, retaining the standard not-implemented behavior. No additional dependency is needed for these stubs. Reuse existing workspace crates and the already enabled `revu-core/test-support` in integration tests.

## Reuse and unresolved mappings

- **Cache/completion:** Reuse `input::chunk::ReviewChunk`, pinned source from `input::reviewed_source`, and `input::recorded_input` serialization/digest for recorded inspection input. Use `input::pack` for task budget/digests and `stages::review::{plan_review_tasks, run_review_task, task_owns_finding}` for planning, dispatch, and ownership. Reuse the existing stage accounting, verifier/filter dispositions, and state reviewer-instance adapters, rather than adding a second task runner. `StateDb::{connection, connection_mut}` provide existing SQLite ownership/transaction access. Use core wire DTOs and fingerprint functions. Cache DTO validation, correspondence and abort/fail-open behavior still need mapping to the exact TS callers; do not infer a hit from schema compatibility alone.
- **StageSessions (unresolved):** There is no Rust `StageSessions` type. `runner::admission::AdmittedRunner::fork` is the available primitive for exclusive Direct sessions sharing admission; it does not itself define the session ownership/route mapping for cache fresh execution. The cache lane must map the existing `ReviewPlanInput`/per-task dispatch boundary to the TS fresh callbacks before wiring, without creating a second admission or resolving routes again.
- **Benchmark:** Reuse `StateDb` open policy and existing run identity, `vcs::Gh`/provider thread adapters and trusted repo/path validation. Use the current clap `Bench` parser, `Outcome`, and core serde wire types where the shapes match. Benchmark snapshots/golden DTOs, stored lookup and score/record adapters still need explicit mapping to TS pending/stale/partial fields and exit/output behavior; no schema changes are required.
- **Impact:** GitNexus could not resolve Rust CLI `evaluate`; risk remains unknown. Worktree source shows `cli::run` as its production caller, with doctor tests also calling it. No graph process coverage was available. The only dispatch change is additive, and non-benchmark behavior is unchanged by the stub.

## Foundation receipt

`cargo check --workspace --all-targets --locked` exited 0 in the `rust-cache` worktree before fixture work. The public boundaries above are handed to their lane owners. The standalone-stub requirement is blocked by the explicit file allowlist; replace the inline stubs only when taking ownership of the corresponding files.

## Fixture ownership

Foundation owns `parity/cache/seed/`, `parity/bench/`, benchmark goldens, fixture contract tests and additive acceptance registration. The cache lane owns the Rust cache behavior tests and exporter used for reverse parity. Use `revu_core::test_support::TestContext` and child-only HOME/XDG/state overrides; never invoke Bun from Cargo tests.

From the milestone checkout, run `bun install --frozen-lockfile` first if `node_modules` is missing, then `bun parity/cache/seed/capture.ts` and `bun parity/bench/capture.ts`. Both use explicit disposable state paths, fixed run timestamps and reference write APIs. The cache generator deliberately corrupts separate negative rows after writing them through the reference API. The benchmark generator invokes the TypeScript CLI with a fixed synthetic `gh` GraphQL response and no real provider; expected stdout only normalizes the repository path, and recorded YAML only normalizes its capture timestamp. The score cases include an alternate location, stale head, partial run, incomplete snapshot and matching work cap.

For Rust-to-TypeScript, export the `cache.json` hit to an owned, checkpointed SQLite file through the Rust cache writer, changing `run_id` to a distinct Rust fixture ID. Then run `bun parity/cache/seed/reverse.ts RUST_DB RUST_RUN_ID`. The reader uses a copy and verifies the same key, fresh timestamp window, task correspondence, full group and usage; a TypeScript seed row alone is not a passing reverse check.

### Focused verification

- `ci/accept.sh cache_cross_runtime -p revu-engine --test cache_fixture_contract` and `ci/accept.sh cache_failures -p revu-engine --test cache_fixture_contract`: one passing fixture contract each. These are storage/import checks, not cache behavior acceptance.
- `ci/accept.sh bench_offline -p revu --test golden`: selects one binary test. It is expected to fail on the benchmark dispatch stub until the benchmark owner lands its handler; the test is not skipped.
- Regeneration is byte-identical on the same Bun/SQLite build. No reverse validation is claimed before the Rust writer exists.
