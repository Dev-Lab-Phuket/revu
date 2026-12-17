# Pull review, fix-check, and read-only Ask

TypeScript oracle: `9edfdfb`. Rust size baseline: `4f42419`. All posting evidence uses recording `gh` fixtures; no live GitHub mutations, OAuth, or live model calls were used.

## Integration

- `pr` uses the shared pinned comparison and review/cache stages. One `should_post` gate controls historical fix-check effects and publication. A dry run still writes run, event, and review-cache accounting, as TypeScript does; it does not post or advance PR continuity, posted findings, or fix-check effects.
- PR review and Ask share origin and PR identity validation, exact-head checkout, base recovery, merge-base selection, and cleanup on preparation failure. Ask keeps its bounded raw comparison reader, read-only tools, no linked-repository expansion, and schema-v32 Ask receipts. Its citation checks reject either separator around `..` before reading and validate canonical in-checkout paths.
- The fake GitHub replay compares submitted review and sticky summary body bytes against the TypeScript capture after normalizing the run ID. Publication uses the actual cost, prefix-cache, risk, recall, stage-failure, and finding data rather than leaving those summary fields unset. Cancellation during the leased identity lookup releases the lease without writing to GitHub; cancellation after review dispatch does not advance posted continuity. Both paths emit one aborted terminal event. A lease transfer during a fix-check reply stops further effects and preserves the pending receipt and successor claim.
- No summary-ID fast path: TypeScript passes `existingSummaryId` in `src/cli/pr.ts` but `src/vcs/gh.ts:374–389,1065–1122` only validates it and paginates issue comments before selecting the sticky marker. Rust keeps its existing author check as well; a stale receipt cannot override it. No new provider mutation method or duplicate transport was added.
- `golden` owns the three replay modules; `cli_stubs` tests only deferred commands. The gate inventory records the exact required passing test names. No dependency or lockfile change was needed.

## Cutting pass

- Use the pinned input and shared cache directly: remove `PullInput`, the unused buffered PR entry point, and the PR-only cache-error adapter. The cache still fails open with diagnostics. The duplicate foundation smoke test was removed; provider tests and the PR/Ask CLI replays still cover the underlying reads, cleanup, and fake publication. No inventoried test was deleted or weakened.
- Build Ask receipt metrics once and use the existing run finalizer for both attempts. Keep the TypeScript retry with the same metrics and failed status. Share text normalization, enum labels, PR metadata fields, hunk spans, and finding severity labels.
- Fix-check keeps its dispatch checks, feedback lease, and pending receipts. Drop post-dispatch head rechecks and the extra transaction that bundled moving the anchor with recording a pending notification. Ask still validates the opened file, caps bytes, and opens without following symlinks; drop duplicate checks for concurrent change in the owned checkout.

## Known limits (shared with TypeScript)

- Eligible fix-check effects can precede a later observed-cost refusal and are not rolled back. TypeScript `src/cli/pr.ts:1865–1912` applies eligible effects before checking observed cumulative cost. The Rust replay separates this from an earlier plan refusal and from a dry run; neither of those paths may mutate GitHub or the prior finding.
- A head race invalidates suggestions, but review publication is still attempted against the original pinned commit. See `src/cli/pr.ts:3419–3435,3654–3664` and the offline stable-head/head-race pair. A GitHub mutation that already dispatched cannot be recalled by cancellation, a head change, or a subsequent lease loss. As in TypeScript, a crash between moving the anchor and setting the pending reply can leave the anchor updated without a pending notification.
- Ask truncates an over-budget comparison instead of expanding its scope (`src/ask/service.ts:143–181`). Rust also bounds raw Git output at 600,000 bytes before parsing and charges rejected citation reads against the 8 MiB aggregate read budget; these are separate Rust safety checks, not claims about the TypeScript implementation.

## Shared pipeline coverage

- The [pipeline milestone](pipeline.md) captures and replays a PR with gate, documentation inventory and qualification, pinned GitNexus, linked evidence, equivalence, and walkthrough enabled, including the exact submitted review and sticky body. The incremental dry-run regression checks selected pinned evidence at reviewer dispatch; it does not establish every incremental publication combination or live backend behavior.

## Offline fixture commands

The replay gates consume fixture data without Bun. The replay harness serializes pull subprocess fixtures and gives setup a separate deadline from the modeled runner timeout; this keeps host load from turning Git setup delays into runner failures. Assertions on requests, output, exit status, and receipts are unchanged or stricter. To regenerate foundation captures, run `sh parity/pull/capture.sh`; to regenerate review, fix-check, or Ask captures, run `bun parity/pull/pr_review/capture.ts`, `bun parity/pull/pr_fixcheck/capture.ts`, or `bun parity/pull/ask_offline/capture.ts`. These use isolated HOME/XDG/state and fixture-owned repositories. The foundation run recorded exit 0 for `bun install --frozen-lockfile`, `sh parity/pull/capture.sh`, `bun parity/pull/state/seed.ts`, and `bun parity/pull/state/reverse.ts`; those are foundation receipts, not the integration checks below. `bun parity/pull/state/seed.ts` generates the v32 TypeScript seed; `bun parity/pull/state/reverse.ts` reopens Rust-written PR and Ask receipts in TypeScript. For the Ask CLI and reverse abort-receipt comparison, run `bun parity/pull/ask_offline/capture.ts --rust [path/to/revu]` after building the binary. It checks partial tokens and cost completeness against the pinned TypeScript reader. The fixture uses an advertised PR head, a newer branch tip, and dirty caller content; only dynamic paths, commit/run IDs and timestamps are normalized, and the forced SQLite error compares the inner diagnostic rather than the adapter prefix.

The implementation-run TypeScript suite had one failure and one unhandled error under load. The protected TypeScript reference is unchanged; those are baseline load sensitivity, not a Rust test regression.

## Check receipts

| Command | Exit | Evidence |
| --- | ---: | --- |
| `cargo check --workspace --all-targets --locked` | 0 | Implementation run; all workspace targets checked. |
| `cargo fmt --all -- --check` | 0 | Formatting clean. |
| `cargo clippy --workspace --all-targets --locked -- -D warnings` | 0 | All workspace targets checked; existing Cargo manifest warnings are not Clippy lint failures. |
| `cargo test --workspace --locked` | 0 | Cutting-pass rerun: 504 passed, 13 ignored, 0 failed. |
| `cargo build --workspace --locked` | 0 | Implementation run; workspace build completed. |
| `git diff --check` | 0 | No whitespace errors. |
| `git diff --quiet 9edfdfb HEAD -- src test package.json bun.lock bunfig.toml tsconfig.json biome.json .github/workflows/lint.yml scripts agents prompts themes skills` | 0 | The same check without `HEAD` and an untracked-file audit also found no changes. |
| `ci/accept.sh pr_review -p revu --test golden` | 0 | 8 passed; exact submitted and sticky bodies, one abort terminal, refusal and continuity checks. |
| `ci/accept.sh pr_fixcheck` | 0 | 2 passed; historical classification/replay and shared owner-fence coverage. |
| `ci/accept.sh ask_offline -p revu --test golden` | 0 | 11 passed; request/output parity, bounds, receipts and cancellation. |

The implementation run hit the unchanged `codex_sse_task_timeout_finalizes_with_stable_tools_but_never_dispatches` timing assertion before a passing rerun. The first cutting-pass workspace run hit a missing child PID fixture in the unchanged `providers_context_mcp_reaps_all_exchanges` test; the final workspace rerun passed without changing either test.

## Size against plan

Added lines since `4f42419`, separated into application Rust, handwritten tests/fixtures (including acceptance inventory), and generated fixture data. No added Rust lines were in `#[cfg(test)]` modules. The 514 lines of capture/regeneration and cross-runtime scripts are reported separately.

| Scope | Application Rust | Handwritten tests/fixtures | Generated fixture lines |
| --- | ---: | ---: | ---: |
| `revu-core` | 13 | 0 | 0 |
| `revu-engine` | 5,244 | 480 | 0 |
| `revu` | 278 | 2,209 | 3,901 |
| `revu-tui` | 0 | 0 | 0 |
| `parity/pull` shared | 0 | 478 | 18 |
| Total | 5,535 | 3,167 | 3,919 |
| Plan | 6,800 | 5,800 | — |

The generated v32 SQLite seed is binary (348,160 bytes) and is also excluded from the budget.
