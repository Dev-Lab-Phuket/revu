# Cache reuse, run recording, and offline benchmarks

Reference: TypeScript at `9edfdfb`; Rust baseline: stages cutting pass `5e54589`. SQLite remains at schema v32. The protected TypeScript paths are unchanged.

## Integration

- Unconditional file modules expose `input::chunk_cache`, `cli::local_cache` (identity, merge, persist, and review orchestration), `cli::local_cache_fresh`, `cli::run_completion`, `bench`, `state::db::{chunk_cache, benchmark}`, and the binary `cli::bench`. `benchmark.rs` is the sole benchmark DB adapter. The old `local_cache_common` stub had no file: its responsibilities live in the registered cache modules.
- The engine takes the host's `create_runner` / frozen `AdmittedRunner`, forks only for fresh tasks, and uses the existing review/verifier schedulers and admission controls. Planning and dispatch share the task pack and read budget. Configured and observed route signatures are checked before independent writes; execution evidence is shared across forks and a discrepant or failed execution cannot recover a cacheable signature in the same run.
- Review observations retain actual raw findings for inventory and cache correspondence. Reuse retains original raw evidence, relinks documentation and attributions to the winning finding, and counts observations by source. A bad row or proposal cannot suppress unrelated dispatch or writes. Regressions cover altered raw evidence, wrong custom-agent labels, unsupported stored usage fields, fail-open lookup, cancellation, independent writes, and full-hit dispatch suppression.
- Run completion writes explicit task and verifier-memo counts, optional cache accounting, a UTF-16-bounded reviewer summary, and full reviewer-instance inspection rows. Recorded input preserves reference bytes and digest, applies the database's 8,000,000-byte limit and the 255-UTF-16-unit ID limit, and uses the existing retention guard.
- `bench record` uses the configured VCS provider and publishes the golden once; `bench score` reads the existing stored snapshot and scores offline. Snapshot and metrics writes are atomic with each other, reject conflicting snapshots, and retain an explicit reason on partial completion. The tests distinguish stale, partial, corrupt and unscorable results and exercise alternate locations and the matching work cap.
- GitNexus did not resolve the touched Rust symbols from the primary checkout (unknown risk, no indexed processes). Worktree callers were checked directly: the binary evaluator dispatches bench after validation, cache orchestration calls the existing stage schedulers, and snapshot recording consumes the shared completion and state APIs.

## Known limits (shared with TypeScript)

- TypeScript parity is the performance bar. No additional accessibility, localization, or regulatory requirements apply.
- Evidence is offline. It does not establish live model recall, backend/cache acceptance, or superiority over the reference. Benchmark scores are unavailable for stale, incompatible, or partial evidence and when matching exceeds its work cap.
- Run status, reviewer-instance replacement, benchmark evidence, and independent cache writes are separate persistence steps; there is no new crash-recovery protocol. Cache reuse remains limited to eligible, complete ordinary reviewer groups, and unavailable optional cache state fails open.

## Scope and fixtures

The original nine review comments were not available to reconcile individually; the wired code was audited against the reference and confirmed issues were covered by regression checks. The engine exports cache and recording paths for both review modes. Their full local/PR command dispatch belongs to the `local` and `pull` milestones, not this one. Bench dispatch is live in the Rust binary. Tests use offline runners or the synthetic VCS fixture and isolated state paths. No dependency or lockfile change was needed.

Regenerate the deterministic fixtures with `bun parity/cache/seed/capture.ts`, `bun parity/cache/reverse/verify.ts capture parity/cache/reverse/ts-cache.db`, and `bun parity/bench/capture.ts`. If dependencies are absent, first run `bun install --frozen-lockfile`; they were already present for integration. The seed DB includes intentionally corrupt rows, and the benchmark capture uses a fake `gh` and a fixed clock. The fixture contract tests alone do not establish cache reuse.

For reverse parity, run from the milestone worktree:

```sh
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
cargo run --locked -p revu-engine --example cache_reverse_seed -- "$scratch/rust.db"
bun parity/cache/reverse/verify.ts verify "$scratch/rust.db"
```

Unlike the seed-row-only reader in `parity/cache/seed/reverse.ts`, this check invokes the TypeScript planner on a copy of the Rust-written database. It asserts that the finding relocates from lines 10–11 to 20–21, the documentation record links to the relocated finding, raw provenance is unchanged, and no reviewer runs.

## Check receipts

| Command | Exit | Evidence |
| --- | ---: | --- |
| `cargo check --workspace --all-targets --locked` | 0 | All workspace targets compile. |
| `cargo build --workspace --locked` | 0 | Workspace builds with the unchanged TypeScript reference; Cargo reports two existing unused TUI scaffold dependencies. |
| `cargo fmt --all -- --check` | 0 | No format drift. |
| `cargo clippy --workspace --all-targets --locked -- -D warnings` | 0 | No Clippy diagnostics; Cargo reports two existing unused TUI scaffold dependencies. |
| `cargo test --workspace --locked` | 0 | 483 passed, 0 failed, 12 existing ignores. |
| `git diff --quiet 9edfdfb HEAD -- src test package.json bun.lock bunfig.toml tsconfig.json biome.json .github/workflows/lint.yml scripts agents prompts themes skills` | 0 | Reference unchanged at HEAD; the same comparison against the worktree also passed. |
| `ci/accept.sh cache_cross_runtime` | 0 | 4 passed. |
| `ci/accept.sh cache_failures` | 0 | 9 passed. |
| `ci/accept.sh bench_offline -p revu --test golden` | 0 | 1 passed; binary record and score match the reference fixture. |
| `cargo run --locked -p revu-engine --example cache_reverse_seed -- "$scratch/rust.db"` | 0 | Rust wrote and checkpointed the fixture DB. |
| `bun parity/cache/reverse/verify.ts verify "$scratch/rust.db"` | 0 | TypeScript reused the Rust-written group without reviewer dispatch. |
| `git diff --check` | 0 | No whitespace errors. |

## Size against plan

Net Rust lines since `5e54589`, including the earlier foundation and handwritten test/example code; generated fixtures and parity scripts are excluded.

| Crate | Application | Tests and fixture exporter |
| --- | ---: | ---: |
| `revu-engine` | 5,148 | 3,214 |
| `revu` | 207 | 279 |
| `revu-core`, `revu-tui` | 0 | 0 |
| Total | 5,355 | 3,493 |
| Plan | 3,700 | 3,500 |

Application lines exceed the estimate. The port includes the detailed v2 documentation correspondence and raw provenance checks, immutable SQLite inspection and benchmark validation, the reference-format YAML writer, and bounded snapshot normalization and matching; it does not add a second runner or change schemas.
