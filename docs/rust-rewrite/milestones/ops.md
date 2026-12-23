# Rust operations milestone

TypeScript reference: `9edfdfb`. Worktree: `rust-ops`, based on `5e54589`. The cutting pass is committed locally; the lead owns publication.

## Integrated behavior

- CLI parsing and validation precede dispatch. `init` previews repository config before consent or creates/validates host configuration; `skills` installs or removes the three embedded assets without loading config. `rules` queries effective config and pinned ignore inputs; `rules migrate` uses the durable migration receipt, resume and compare-and-swap checks. `.coderabbit.yaml` and its aliases are inputs only.
- `learnings` uses the existing canonical review or scan-owner store, including aliases, locked edit/removal, promotion and bounded conflict assessment. False-positive proposals use exact confirmation and immutable stored finding evidence; apply routes through the engine triage journal. Missed findings use pinned blob and run evidence with a local archive and offline replay. Triage apply, undo, recovery and retention are engine operations; the CLI uses them for local proposal apply and does not add a new public triage command.
- `runs` reports recorded usage and cost; `runs inspect` projects metadata and opt-in retained output without re-running cache planning. `cache clear` uses the engine's chunk-result storage method. Manual database pruning uses the existing retention API, with detached snapshots for preview; compaction requires confirmation. `revu prune --stalled-runs` (preview with `--dry-run`) aborts only stalled runs with dead recorded PIDs to unblock compaction. Review startup recovers these runs after at least 24 hours of inactivity unless `retention.enabled = false`; doctor only reports them. `doctor` runs provider and accounting checks, uses the real pack/role/finding parser for an explicitly requested model probe, and keeps Codex diagnostics owner-guarded with no fallback.
- Classifier calls and strict fenced decoding are shared by feedback and learning-conflict assessment, and one transport redactor serves retained outputs, inspection, debug captures and missed-finding excerpts. Model inventory discovery uses the existing bounded HTTP client. No dependency or lockfile changes.
- Cutting pass: removed skill directory revision tracking and two-file staging, the init helper-only warning and custom staging retries, and the extra state snapshot before confirmed proposal apply. Skills keep all-entry preflight, content rechecks, no-follow reads, atomic replacement, and ownership checks. Migration keeps manifest recovery, locking, authority checks, and destination no-clobber publication; it no longer layers a second generic preview on publication.
- Run inspection reuses paged event replay; inspection and miss evidence share stored-input verification. Detached retention previews no longer reopen their snapshot. The learning store and miss archive share atomic text publication without changing the archive's temporary-file name format. Removed redundant tests of the dropped skill/init behavior and duplicate atomic-write failure assertions.
- The primary-checkout GitNexus index did not resolve the Rust worktree symbols; graph output with zero symbols is not evidence of no impact. Worktree search established the directly affected skills/init, migration, triage proposal, archive and state inspection callers, with their existing integration tests retained. Local/PR reviews, scan, ask, bench, feedback delivery, fix, poll, webhook and TUI remain later-milestone work.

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
| `cargo fmt --all` and `cargo fmt --all -- --check` | Exit 0 |
| `cargo clippy --workspace --all-targets --locked -- -D warnings` | Exit 0; Cargo still reports the pre-existing unused TUI manifest dependencies |
| `cargo test --workspace --locked` | Exit 0; 497 passed, 12 existing ignored. Before the cut: 499 passed, 12 ignored. |
| `git diff --quiet 9edfdfb HEAD -- src test package.json bun.lock bunfig.toml tsconfig.json biome.json .github/workflows/lint.yml scripts agents prompts themes skills` | Exit 0; the same path comparison against the working tree also passed |
| `ci/accept.sh admin_files -p revu --test golden` | Exit 0; 5 tests passed |
| `ci/accept.sh ops_learnings` | Exit 0; 23 tests passed |
| `ci/accept.sh admin_state -p revu --test golden` | Exit 0; 2 tests passed |

### Check repair (round 1)

The MCP and qmd reaping tests originally depended on the child shell writing its own PID before a short deadline. Under scheduler contention a correctly terminated child could be killed before the write. Both tests now get the actual PID from the parent-side spawn handle and require that PID to be gone after return. Cancellation still waits for child readiness; the dedicated timeout cases retain their 750 ms and 500 ms deadlines. Other fixture cases use a separate startup allowance and assert their own terminal outcome. The fixtures block instead of busy-spinning. Production deadlines, output limits, cancellation, and reaping are unchanged.

The unchanged TypeScript GitNexus child-exit and global-budget tests passed (2), as did the qmd timeout/in-flight-abort reaping test (1). The Rust `providers_context` target (11 tests), the `ci/accept.sh providers_context` inventory gate (16 tests), all three operations gates above, and `cargo test --workspace --locked` (497 tests; 12 existing ignores) passed after the repair. Formatting and strict workspace Clippy also passed. Two intermediate workspace runs hit unrelated Git probe deadlines in `repo_git`; those one-second production bounds and their reference expectations were left unchanged and an exact rerun passed. GitNexus could not resolve the Rust symbols in the primary checkout. Worktree inspection confirmed the direct consumers are MCP snapshot sessions and the shared capture paths for qmd, snapshot preparation, and local context search; no production caller contract changed.

## Size

Added lines from `5e54589`, including comments and blanks, with test-only Rust and handwritten fixture inputs/case definitions counted as tests:

| Crate or area | Application | Tests | Generated fixtures |
| --- | ---: | ---: | ---: |
| `revu-engine` | 6,715 | 1,969 | 0 |
| `revu` | 3,346 | 2,002 | 1,451 |
| `revu-core`, `revu-tui` | 0 | 0 | 0 |
| Shared `parity/ops` fixtures | 0 | 13 | 168 |
| **Total** | **10,061** | **3,984** | **1,619** |

The cutting pass removed 298 added application lines and 16 added test lines from the milestone delta. Round 1 adds a net 39 application lines and 61 test lines, including the feature-gated observation adapters as test-only. Application code remains 3,561 lines above the 6,500-line estimate: the reference's rules migration authority and journal, triage and archive journals, immutable evidence validation, and doctor routing and diagnostics are required behavior. Tests are below the 5,600-line estimate. The 285 lines of TypeScript/shell fixture capture tooling are separate.

## Known limits (shared with TypeScript)

- TypeScript parity is the only performance and state-database-size bar; there is no post-release measurement requirement.
- Terminal prompts and diagnostics match the reference, without additional accessibility or localization work.
- Retained reviewer responses and missed-finding archives use the reference's redaction, retention and local storage behavior, without enhancements or new recovery machinery.
