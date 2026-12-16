# Rust operations milestone

TypeScript reference: `9edfdfb`. Worktree: `rust-ops`, based on `5e54589`. The lead owns committing and publishing the milestone.

## Integrated behavior

- CLI parsing and validation precede dispatch. `init` previews repository config before consent or creates/validates host configuration; `skills` installs or removes the three embedded assets without loading config. `rules` queries effective config and pinned ignore inputs; `rules migrate` uses the durable migration receipt, resume and compare-and-swap checks. `.coderabbit.yaml` and its aliases are inputs only.
- `learnings` uses the existing canonical review or scan-owner store, including aliases, locked edit/removal, promotion and bounded conflict assessment. False-positive proposals use exact confirmation and immutable stored finding evidence; apply routes through the engine triage journal. Missed findings use pinned blob and run evidence with a local archive and offline replay. Triage apply, undo, recovery and retention are engine operations; the CLI uses them for local proposal apply and does not add a new public triage command.
- `runs` reports recorded usage and cost; `runs inspect` projects metadata and opt-in retained output without re-running cache planning. `cache clear` uses the engine's chunk-result storage method. Manual database pruning uses the existing retention API, with detached snapshots for preview; compaction requires confirmation. Automatic maintenance is implemented but must be started only by later review/poll entry points. `doctor` runs provider and accounting checks, uses the real pack/role/finding parser for an explicitly requested model probe, and keeps Codex diagnostics owner-guarded with no fallback.
- Removed the earlier init route and redundant proposal pre-read. Classifier calls and strict fenced decoding are shared by feedback and learning-conflict assessment, and one transport redactor now serves retained outputs, inspection, debug captures and missed-finding excerpts. Model inventory discovery reuses the engine's bounded HTTP client; no new CLI `reqwest` dependency, runner interface change, or lockfile update was needed.
- The primary-checkout GitNexus index could not resolve the Rust worktree symbols (impact unknown); worktree searches and compiled tests confirmed module, dispatcher, redaction and tool call sites. Local/PR reviews, scan, ask, bench, feedback delivery, fix, poll, webhook and TUI remain later-milestone work.

## Offline reference fixtures

With the existing frozen Bun dependencies installed, these captures succeeded:

- `sh parity/ops/support/capture.sh` and `bun parity/ops/support/proposal-vectors.ts` (bootstrap diagnostics and pure proposal digest/serialization vectors).
- `bun parity/ops/admin_files/capture.ts` (Git-backed rules/rendering, migration and init with fake `gh`).
- `bun parity/ops/admin_state/capture.ts` (stored runs, cache, prune, compaction and fake-tool doctor).
- `TMPDIR="$(cd "$TMPDIR" && pwd -P)" bun parity/capture/golden.ts crates/revu/tests/golden/admin_files` and the same for `crates/revu/tests/golden/ops_learnings` (sandboxed CLI streams, exits and file effects; includes all four skill install targets and stored learning guidance). Captures isolate HOME, XDG dirs and `REVU_STATE_PATH` on their child processes. The Rust tests do not require Bun.
- The baseline recorded a 5-second skills deadline with exit 143. The isolated rerun `bun run test test/skills-install.test.ts` passed 18 tests and 127 assertions; the CLI case took 926 ms. The generic skill captures succeeded without deadline/assertion changes; no timeout was promoted to a golden.

## Verification

Offline tests do not establish live inference, OAuth, subscription entitlement or eventual backend acceptance. The GitHub denial fixture explicitly resets accepted sockets to blocking mode; otherwise macOS can inherit the listener's nonblocking mode and spuriously fail the header read. The archive capacity test preserves the reference's 500 ms lock wait: if the losing writer times out while the winner scans 999 records, the test checks for SQLite contention and requires a post-release retry to fail on capacity before reading evidence or writing guidance.

| Check | Result |
| --- | --- |
| `cargo check --workspace --all-targets --locked` | Exit 0 |
| `cargo fmt --all -- --check` | Exit 0 |
| `cargo clippy --workspace --all-targets --locked -- -D warnings` | Exit 0; Cargo still reports the pre-existing unused TUI manifest dependencies |
| `cargo test --workspace --locked` | Exit 0; 499 passed, 12 existing ignored. An earlier run failed in the unchanged `providers_context_mcp_reaps_all_exchanges` fixture (child PID file absent); its exact rerun passed without code or test changes. |
| `git diff --quiet 9edfdfb HEAD -- src test package.json bun.lock bunfig.toml tsconfig.json biome.json .github/workflows/lint.yml scripts agents prompts themes skills` | Exit 0; the same path comparison against the working tree also passed |
| `ci/accept.sh admin_files -p revu --test golden` | Exit 0; 5 tests passed |
| `ci/accept.sh ops_learnings` | Exit 0; 23 tests passed |
| `ci/accept.sh admin_state -p revu --test golden` | Exit 0; 2 tests passed |

## Size

Added Rust lines (including comments, excluding fixture data): approximately 3,660 application / 1,890 test in `revu`, and 6,760 application / 1,910 test in `revu-engine`; no application or test additions in `revu-core` or `revu-tui`. Application code exceeds the 6,500-line estimate; the combined lanes include full migration publication/recovery, triage and archive journals, immutable input projection and doctor orchestration. Tests are below the 5,600-line estimate. Fixture payloads and TypeScript capture scripts are separate.

## Known limits (shared with TypeScript)

- TypeScript parity is the only performance and state-database-size bar; there is no post-release measurement requirement.
- Terminal prompts and diagnostics match the reference, without additional accessibility or localization work.
- Retained reviewer responses and missed-finding archives use the reference's redaction, retention and local storage behavior, without enhancements or new recovery machinery.
