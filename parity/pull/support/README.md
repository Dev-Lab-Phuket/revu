# Pull foundation fixture and lane handoff

Builder scope: local writes only. Do not push, post to GitHub, or create or update any remote branches. Only the lead publishes the integrated branch. `gh` is a closed recording fixture, not a proxy. PR writes require a fixture-owned explicit opt-in. Use a new temporary fixture for each case; validate Rust changes in the shared `rust-pull` worktree, not a disposable checkout.

## Capture and replay

- `sh parity/pull/capture.sh` installs the locked TypeScript dependencies if they are missing and verifies the pinned reference inputs before capture. Each CLI child gets an isolated environment, a deterministic Git repository, a fixture `gh`, and an ephemeral loopback port. The cases captured here reject all model calls; any unexpected call is a capture failure. Captures preserve stdout, stderr, exit code, event ordering and the recorded GitHub read/write separation. The only normalized inputs are the sandbox path, event timestamps and UUIDv4 run IDs.
- `cargo test -p revu --locked --test golden pull_golden::` replays the initial validation cases with no Bun process. The real-command denied captures are available for the owning PR and Ask lane tests; they are not counted as Rust parity passes until those handlers are implemented.
- `bun parity/pull/state/seed.ts` writes the TypeScript v32 seed and Ask estimate/guard expectations. `bun parity/pull/state/reverse.ts` opens a fixture-owned Rust-written database through TypeScript, checks version, PR continuity, posted finding identity and Ask accounting, then removes it.

## Validation receipt

Worktree: `/Users/matt/Development/revu/.worktrees/rust-pull` (branch `rust-pull`). No remote writes.

| Command | Result |
| --- | --- |
| `cargo check --workspace --all-targets --locked` | Exit 0 at serial bootstrap and after foundation integration. |
| `bun install --frozen-lockfile` | Exit 0; `node_modules` was initially absent. |
| `sh parity/pull/capture.sh` | Exit 0; two validation cases and two provider-denial cases, including terminal event order. |
| `cargo test -p revu --locked --test golden pull_golden::` | Exit 0; `pr_review_invalid_number` and `ask_offline_empty_question` passed. |
| `cargo test -p revu-engine --locked --test pull_foundation --test base_state_transactions --test repo_git` | Exit 0; 20 tests passed. Foundation selections were `pr_fixcheck_owner_fences_and_replay`, `pr_review_pinned_reads_and_explicit_fake_publication`, `pull_foundation_plan_caps_match_typescript`, and `pull_foundation_v32_continuity_and_ask_receipts`. |
| `bun parity/pull/state/seed.ts` | Exit 0; TypeScript produced the schema-v32 seed and cost guard oracle. |
| `bun parity/pull/state/reverse.ts` | Exit 0; `export_pull_state` passed and TypeScript reopened the Rust-written receipts. |
| `git diff --check` | Exit 0. |

The Rust PR/Ask command handlers and fix-check orchestration remain owning-lane stubs. The provider-denial captures and exact live-lane event/error behavior are not verified against those command stubs. This foundation does not claim model-execution parity or full PR publication/body parity.

## Lane boundaries

- PR review: `crates/revu/src/cli/pr.rs`, `crates/revu-engine/src/cli/pr.rs`, and `crates/revu/tests/pull_golden/pr.rs`. Use `cli::pull_input::PullInput` and `cli::plan_cap::plan_cap_text`, `cli::local_cache::{prepare_cache_for_runner, build_cache_for_runner, persist_cache_for_runner}`, plus `run_cached_reviews` and `verify_cached_reviews` for the existing `AdmittedRunner::fork` stage-session path, and `cli::run_completion::finish_review_run`. Continue using `Gh::post_review` with the existing revision-bound plan and rendered bodies only when posting is authorized; use `record_successful_post` only after publication. Dry-run and no-op finish the run without recording posted continuity.
- Fix-check: `crates/revu-engine/src/stages/fixcheck.rs` and `crates/revu/tests/pull_golden/fixcheck.rs`. Only the feedback claim authorizes fix-check effects. Use a unique ownership token, renew/fence before each VCS effect, re-read or reconcile pending effects from existing thread evidence, and confirm `owns_fixcheck_effect` at the VCS write boundary. CAS transitions and completion are separate from the actual provider call; a failed or lost fence is not authorization to send it.
- Ask: `crates/revu/src/cli/ask.rs`, `crates/revu-engine/src/cli/ask.rs`, `crates/revu-engine/src/ask/{mod,service}.rs`, and `crates/revu/tests/pull_golden/ask.rs`. Pass `PullInput`, not the publishing provider, into Ask execution. Use `start_ask_run`, `ask_cost_guard`, and `finish_ask_run` with the existing cost aggregator and output protocol.
- The two binary handlers have separate declaration and dispatch lines in `crates/revu/src/cli/mod.rs`. Other lane declaration lines are reserved individually in `revu-engine/src/{lib.rs,cli/mod.rs,stages/mod.rs}` and `crates/revu/tests/pull_golden/mod.rs`. The temporary bootstrap ownership ends at handoff.
