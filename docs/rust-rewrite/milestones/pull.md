# Pull review, fix-check, and read-only Ask

TypeScript oracle: `9edfdfb`. Rust size baseline: `4f42419`. All posting evidence uses recording `gh` fixtures; no live GitHub mutations, OAuth, or live model calls were used.

## Integration

- `pr` uses the shared pinned comparison and review/cache stages. One `should_post` gate controls historical fix-check effects and publication. A dry run still writes run, event, and review-cache accounting, as TypeScript does; it does not post or advance PR continuity, posted findings, or fix-check effects.
- PR review and Ask share origin and PR identity validation, exact-head checkout, base recovery, merge-base selection, and cleanup on preparation failure. Ask keeps its bounded raw comparison reader, read-only tools, no linked-repository expansion, and schema-v32 Ask receipts. Its citation checks reject either separator around `..` before reading and validate canonical in-checkout paths.
- The fake GitHub replay compares submitted review and sticky summary body bytes against the TypeScript capture after normalizing the run ID. Publication uses the actual cost, prefix-cache, risk, recall, stage-failure, and finding data rather than leaving those summary fields unset. Mid-publication cancellation leaves one aborted terminal event and does not advance posted continuity. A lease transfer during a fix-check reply stops further effects and preserves the pending receipt and successor claim.
- No summary-ID fast path: TypeScript passes `existingSummaryId` in `src/cli/pr.ts` but `src/vcs/gh.ts:374–389,1065–1122` only validates it and paginates issue comments before selecting the sticky marker. Rust keeps its existing author check as well; a stale receipt cannot override it. No new provider mutation method or duplicate transport was added.
- `golden` owns the three replay modules; `cli_stubs` tests only deferred commands. The gate inventory records the exact passing test names. A disk audit found 17 new Rust module files with unconditional declarations from their real parent and one standalone Cargo test target, with no new `#[path]`, empty stubs, or unreachable modules. No dependency or lockfile change was needed.

## Known limits (shared with TypeScript)

- Eligible fix-check effects can precede a later observed-cost refusal and are not rolled back. TypeScript `src/cli/pr.ts:1865–1912` applies eligible effects before checking observed cumulative cost. The Rust replay separates this from an earlier plan refusal and from a dry run; neither of those paths may mutate GitHub or the prior finding.
- A head race invalidates suggestions, but review publication is still attempted against the original pinned commit. See `src/cli/pr.ts:3419–3435,3654–3664` and the offline stable-head/head-race pair. A GitHub mutation that already dispatched cannot be recalled by cancellation or a subsequent lease loss.
- Ask truncates an over-budget comparison instead of expanding its scope (`src/ask/service.ts:143–181`). Rust also bounds raw Git output at 600,000 bytes before parsing and charges rejected citation reads against the 8 MiB aggregate read budget; these are separate Rust safety checks, not claims about the TypeScript implementation.

## Remaining parity gaps

- Exact posted bodies are exercised for the deterministic review capture, not proven for all stage combinations. The Rust PR path still does not invoke the standalone gate or documentation inventory/qualification stages, or use the PR GitNexus snapshot and linked-repository stages. Those are wiring gaps, not limits shared with TypeScript. The acceptance receipts cover the listed replay inventory, not those missing integrations or live backend behavior.

## Offline fixture commands

The replay gates consume fixture data without Bun. The replay harness serializes pull subprocess fixtures and gives setup a separate deadline from the modeled runner timeout; this keeps host load from turning Git setup delays into runner failures. Assertions on requests, output, exit status, and receipts are unchanged or stricter. To regenerate foundation captures, run `sh parity/pull/capture.sh`; to regenerate review, fix-check, or Ask captures, run `bun parity/pull/pr_review/capture.ts`, `bun parity/pull/pr_fixcheck/capture.ts`, or `bun parity/pull/ask_offline/capture.ts`. These use isolated HOME/XDG/state and fixture-owned repositories. The foundation run recorded exit 0 for `bun install --frozen-lockfile`, `sh parity/pull/capture.sh`, `bun parity/pull/state/seed.ts`, and `bun parity/pull/state/reverse.ts`; those are foundation receipts, not the integration checks below. `bun parity/pull/state/seed.ts` generates the v32 TypeScript seed; `bun parity/pull/state/reverse.ts` reopens Rust-written PR and Ask receipts in TypeScript. For the Ask CLI and reverse abort-receipt comparison, run `bun parity/pull/ask_offline/capture.ts --rust [path/to/revu]` after building the binary. It checks partial tokens and cost completeness against the pinned TypeScript reader. The fixture uses an advertised PR head, a newer branch tip, and dirty caller content; only dynamic paths, commit/run IDs and timestamps are normalized, and the forced SQLite error compares the inner diagnostic rather than the adapter prefix.

The implementation-run TypeScript suite had one failure and one unhandled error under load. The protected TypeScript reference is unchanged; those are baseline load sensitivity, not a Rust test regression.

## Check receipts

| Command | Exit | Evidence |
| --- | ---: | --- |
| `cargo check --workspace --all-targets --locked` | 0 | All workspace targets checked; existing unused-dependency manifest warnings. |
| `cargo fmt --all -- --check` | 0 | Formatting clean. |
| `cargo clippy --workspace --all-targets --locked -- -D warnings` | 0 | All workspace targets checked; existing Cargo manifest warnings are not Clippy lint failures. |
| `cargo test --workspace --locked` | 0 | Full rerun: 505 passed, 13 ignored, 0 failed. |
| `cargo build --workspace --locked` | 0 | Workspace build completed. |
| `git diff --check` | 0 | No whitespace errors. |
| `git diff --quiet 9edfdfb HEAD -- src test package.json bun.lock bunfig.toml tsconfig.json biome.json .github/workflows/lint.yml scripts agents prompts themes skills` | 0 | The same check without `HEAD` and an untracked-file audit also found no changes. |
| `ci/accept.sh pr_review -p revu --test golden` | 0 | 8 passed; exact submitted and sticky bodies, one abort terminal, refusal and continuity checks. |
| `ci/accept.sh pr_fixcheck` | 0 | 2 passed; historical classification/replay and shared owner-fence coverage. |
| `ci/accept.sh ask_offline -p revu --test golden` | 0 | 11 passed; request/output parity, bounds, receipts and cancellation. |

The first final workspace run hit the unchanged `codex_sse_task_timeout_finalizes_with_stable_tools_but_never_dispatches` timing assertion; the standalone rerun passed without changing the test.

## Size against plan

Added Rust lines since `4f42419`, including new worktree files; fixture data and scripts are separate.

| Crate | Application Rust | Test Rust |
| --- | ---: | ---: |
| `revu` | 278 | 2,206 |
| `revu-engine` | 5,546 | 660 |
| Total | 5,824 | 2,866 |
| Plan (approximate) | 6,800 | 5,800 |
