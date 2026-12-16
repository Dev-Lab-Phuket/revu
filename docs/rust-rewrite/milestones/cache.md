# Cache reuse, run recording, and offline benchmarks

Reference: TypeScript at `9edfdfb`; Rust baseline: stages cutting pass `5e54589`. SQLite remains at schema v32. The protected TypeScript paths are unchanged.

## Integration

- Cache key and wire contracts live in `input::chunk_cache`; planning, merge and independent writes live in `cli::local_cache` and `cli::local_cache_fresh`. `cli::run_completion` and `bench::snapshot` expose separate completion and recording steps for the local and PR callers. `state::db::{chunk_cache, benchmark}` uses the existing schema; the binary dispatches offline `bench record` and `bench score`.
- The engine takes the host's `create_runner` / frozen `AdmittedRunner`, forks only for fresh tasks, and uses the existing review/verifier schedulers and admission controls. Planning and dispatch share the task pack and read budget. Configured and observed route signatures are checked before independent writes; execution evidence is shared across forks and a discrepant or failed execution cannot recover a cacheable signature in the same run.
- Review observations retain actual raw findings for inventory and cache correspondence. Reuse retains original raw evidence, relinks documentation and attributions to the winning finding, and counts observations by source. A bad row or proposal cannot suppress unrelated dispatch or writes. Regressions cover altered raw evidence, wrong custom-agent labels, unsupported stored usage fields, fail-open lookup, cancellation, independent writes, and full-hit dispatch suppression.
- Run completion writes explicit task and verifier-memo counts, optional cache accounting, a UTF-16-bounded reviewer summary, and full reviewer-instance inspection rows. Recorded input preserves reference bytes and digest, applies the database's 8,000,000-byte limit and the 255-UTF-16-unit ID limit, and uses the existing retention guard.
- `bench record` uses the configured VCS provider and publishes the golden once; `bench score` reads the existing stored snapshot and scores offline. Snapshot and metrics writes are atomic with each other and reject conflicting snapshots. Callers pass explicit partial-completion reasons to recording. Tests distinguish stale, partial, corrupt and unscorable results and exercise alternate locations and the matching work cap.
- GitNexus found the changed files but did not resolve the Rust symbols (unknown symbol impact). Worktree callers were checked directly: the binary dispatches bench after validation, cache orchestration uses the existing review and verifier schedulers, and recording calls the state APIs. Focused tests exercise those paths.

## Known limits (shared with TypeScript)

- TypeScript parity is the performance bar. No additional accessibility, localization, or regulatory requirements apply.
- Evidence is offline. It does not establish live model recall, backend/cache acceptance, or superiority over the reference. Benchmark scores are unavailable for stale, incompatible, or partial evidence and when matching exceeds its work cap.
- Run status, reviewer-instance replacement, benchmark evidence, and independent cache writes are separate persistence steps; there is no new crash-recovery protocol. Cache reuse remains limited to eligible, complete ordinary reviewer groups, and unavailable optional cache state fails open.

## Scope and fixtures

The engine exports cache and recording steps for both review modes; their CLI dispatch belongs to the `local` and `pull` milestones. Bench tests use offline runners or the synthetic VCS fixture and isolated state paths. No dependency or lockfile change was needed.

The cutting pass removed the benchmark capture shim and combined completion/recording wrapper, the second prediction DTO, custom score-number serialization, a duplicate cache group ID, and SQL-side corruption workarounds beyond the reference. The reference byte limits, SHA and canonical-payload checks, no-follow paths, single publication, and cancellation checks remain. Redundant fixture assertions were folded into production cache reads.

Regenerate the deterministic fixtures with `bun parity/cache/seed/capture.ts`, `bun parity/cache/reverse/verify.ts capture parity/cache/reverse/ts-cache.db`, and `bun parity/bench/capture.ts`. If dependencies are absent, first run `bun install --frozen-lockfile`. The seed DB includes intentionally corrupt rows, and the benchmark capture uses a fake `gh` and a fixed clock.

For reverse parity, run from the milestone worktree:

```sh
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
cargo run --locked -p revu-engine --example cache_reverse_seed -- "$scratch/rust.db"
bun parity/cache/reverse/verify.ts verify "$scratch/rust.db"
```

The exporter runs a completed offline Rust review and writes the group through the production proposal builder and independent writer. The TypeScript verifier opens a read-only copy, reuses the group through its production planner, and checks that the finding relocates from lines 10–11 to 20–21, the documentation record points to the relocated finding, raw provenance is unchanged, and no reviewer runs.

## Check receipts

| Command | Exit | Evidence |
| --- | ---: | --- |
| `cargo fmt --all` and `cargo fmt --all -- --check` | 0 | No format drift. |
| `cargo clippy --workspace --all-targets --locked -- -D warnings` | 0 | No Clippy diagnostics; Cargo reports two existing unused TUI scaffold dependencies. |
| `cargo test --workspace --locked` | 0 | 481 passed, 0 failed, 12 existing ignores. |
| `git diff --quiet 9edfdfb HEAD -- src test package.json bun.lock bunfig.toml tsconfig.json biome.json .github/workflows/lint.yml scripts agents prompts themes skills` | 0 | Reference unchanged. |
| `ci/accept.sh cache_cross_runtime` | 0 | 3 passed; exact identities, rebasing, and production reuse. |
| `ci/accept.sh cache_failures` | 0 | 8 passed; invalid groups, independent writes, and cancellation. |
| `ci/accept.sh bench_offline -p revu --test golden` | 0 | 1 passed; binary record and score match the reference fixture. |
| `cargo run --locked -p revu-engine --example cache_reverse_seed -- "$scratch/rust.db"` | 0 | Rust wrote and checkpointed the fixture DB. |
| `bun parity/cache/reverse/verify.ts verify "$scratch/rust.db"` | 0 | TypeScript reused the Rust-written group without reviewer dispatch. |
| `git diff --check` | 0 | No whitespace errors. |

### Round 1: workspace test reruns

The failing receipt reported exit 101 and named the `revu-engine` integration test binary `repo_git`, but did not identify the failing test or include its diagnostic. Two unchanged reruns of `cargo test --workspace --locked` both exited 0 (481 passed, 0 failed, 12 existing ignores). Five runs of `cargo test --locked -p revu-engine --test repo_git` each exited 0 (14 passed, 0 failed). The failure did not reproduce, so its cause is unknown. No code, tests, or acceptance commands were changed.

Formatting, Clippy, the protected-path check, and the three `ci/accept.sh` checks in the table also passed in round 1. The reverse-parity receipts are from the cutting pass.

## Size against plan

Added lines since `5e54589` (not additions minus deletions). Counts include the earlier foundation and the Rust reverse-fixture exporter.

| Crate or fixture location | Application | Handwritten tests and fixtures | Generated text lines |
| --- | ---: | ---: | ---: |
| `revu-engine` | 4,978 | 3,117 | 0 |
| `revu` | 204 | 279 | 2,305 |
| `revu-core`, `revu-tui` | 0 | 0 | 0 |
| `parity/` | 0 | 0 | 279 |
| Total | 5,182 | 3,396 | 2,584 |
| Plan | 3,700 | 3,500 | — |

`parity/` also contains 498 handwritten lines of capture/verification tooling and three generated SQLite fixtures totaling 1,196,032 bytes. Those files are separate from the Rust code/test budget. Application code is 1,482 lines over the estimate after cutting: exact v2 key and group validation, raw documentation/provenance correspondence, schema-compatible persistence and inspection, plus reference-format YAML and bounded snapshot matching still need dedicated code. Tests are 104 lines under budget.
