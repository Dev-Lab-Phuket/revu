# Shared review pipeline

TypeScript oracle: `9edfdfb73dab85e739a73b6014fbc1b9e6d36574`. Rust integration base: `43601e2914410d051054fd1e5aadddae5e6db88c`. The protected TypeScript paths, Cargo dependency graph, and SQLite schema v32 are unchanged. No push, real GitHub write, real index, or live model call was made.

## Stage order and boundaries

| Checkpoint | Responsibility |
| --- | --- |
| Comparison | Mode adapter pins and selects the comparison, applies exclusions, and detects trivial scope. An empty incremental PR ends before optional work. Full PR line metadata remains available to publication but does not expand analysis. |
| Evidence and planning | Match rules; collect eligible risk and linked evidence on selected files; resolve the risk-aware profile; build static and recall evidence and the review/cache plan. PR gathers static/recall evidence before the gate model. PR snapshot preparation uses a trusted host analyzer and the pinned checkout; the reviewer tool policy grants capabilities separately and binds dispatch to the isolated snapshot. |
| Gate and routing | The shared planner applies deterministic floors, memo, typed and model decisions, persists per-run verdicts, projects treatments into chunks, and routes second samples only for admitted fresh work. PR retains historical fix-check preparation, incremental delta classification and fix-check effects at its mode edge. |
| Review and qualification | Admit fresh work and the post-review floor, run cache-backed review, then reserve inventory/verification/walkthrough from actual contributors. Run eligible inventory before verification; bind verifier receipts, merge cached evidence and qualify before filter/equivalence. Scan does not run normal documentation inventory. |
| Completion | Check measured usage before optional work and before output; run equivalence before the independently configured walkthrough. The mode adapter renders, publishes or persists and emits the terminal event. Partial scans do not reconcile issues. PR publication checks cancellation before writes and does not advance continuity after observed cancellation. |

`pipeline` owns gate projection and dispatch, routing guards, planned and observed spend checks, documentation qualification, and the shared equivalence and walkthrough handoffs. Local and PR call the existing cache-backed review and verification stages directly and retain mode-specific event and accounting checkpoints. The baseline primary-checkout GitNexus index did not resolve the worktree Rust entry points, so impact is **unknown**, not low; source traces and offline executions cover the local callback, scan, PR CLI, snapshot binding, and existing Ask callers.

## Offline evidence

- Regenerate from the pinned worktree with `bun parity/pipeline/capture.ts <local|local-variants|pr|enabled> <new-output>`. The `enabled` capture is committed as `crates/revu/tests/golden/pipeline-enabled.json`; a second implementation-run capture reproduced both request rosters and exact normalized posted bodies. Child-only HOME, XDG directories and state, ephemeral loopback, a recording `gh`, a fake installed analyzer, and a linked fixture repository isolate the run. Rust replays the committed data without Bun.
- Local replays five comparison modes and the enabled typed gate, model gate, inventory, qualification, equivalence and walkthrough. Separate cases assert disabled and malformed walkthrough results, spend refusals before and after walkthrough, withholding failed verifier findings, partial attempt accounting on cancellation, and stored task counts. PR replay also dispatches equivalence, compares both publication bodies byte-for-byte apart from full and abbreviated run IDs, and checks ordered stages, exit, findings, documentation and walkthrough payloads, cost inputs, and posted count. Other PR tests exercise selected-config calibration, missing tool authorization, incremental scope, wrong revision, fresh bounded graph sessions with mutation rejection, no optional stage events for trivial changes, and cancellation after obtaining the publication lease.
- The TypeScript documentation CLI only passes the enable flag, key and abort signal to the fixed-origin provider. Its constructor has an injected `fetch` seam, but the CLI does not expose it. Provider failure is therefore covered at the Rust engine boundary: a failed lookup is recorded as unavailable evidence, the inventory model task remains successful, and unsupported external findings are withheld. This is not a TypeScript CLI failure golden.
- Inventory now sends the reference `API reference for <symbol>` query, not the Rust-only generic query. Public package resolution, bounded API syntax, per-task lookup limits, the provider's request reservation and in-flight limits, and existing transport constraints still apply.

## Remaining limits

- Fixture projection is not a byte-for-byte assertion over all NDJSON fields. It checks ordered stages, selected event payloads, finding and output contracts and exact posted bodies. Repeated captures differed only in gate task identities and a PR application-prompt digest; the ephemeral endpoint affects route signatures and the linked checkout path enters the prompt. Live inference quality, provider acceptance, cross-repository coverage completeness, and production performance are not established.
- PR head refresh is not atomic with publication; a remote write already in flight cannot be recalled. A stale head suppresses suggestions, while publication still targets the original pin. Linked text evidence is advisory and lower-bound. No rollback or additional recovery mechanism was added.
- The legacy docs-contract reviewer lane remains distinct from repository documentation inventory and verifier qualification and is not exercised by these CLI goldens.
- The TypeScript suite from the implementation run had five failures which passed on targeted reruns. No protected TypeScript code changed in this integration, and this baseline load sensitivity is not a Rust test result.
- Gate and second-sample orchestration, cache admission, and output callbacks still have mode-specific sequencing; `ReviewPipeline` shares dispatch and the verified-evidence handoff, but is not a single end-to-end state machine. In local mode the active gate runs before static/recall; shadow gate and the pre-gate no-cache roster still need a dedicated TypeScript-ordering parity case.

## Integration step 1: historical fix-check inventory

- TypeScript prepares historical work only with a prior reviewed SHA and verification enabled (`src/cli/pr.ts:638–681`). Only candidates that need model rechecking and have usable excerpts become inventory contributors; they use the historical finding snapshot and `fix:<fingerprint>` task identity (`src/stages/fixcheck.ts:415–445, 847–875`). `documentation.enabled` controls provider retrieval, not inventory dispatch (`src/cli/pr.ts:678–689`).
- TypeScript reserves the inventory and fix-verifier batches together (`src/cli/pr.ts:1430–1441`), runs the inventory with the pinned checkout, configured packages and verifier model, and checks observed spend before passing it to fix verification (`src/cli/pr.ts:1784–1884`). The fix-verifier prompt receives only its batch’s inventory; qualification binds the conclusion before effects (`src/stages/fixcheck.ts:659–775, 1106–1224`).
- Rust uses the shared inventory runner, evidence projection, receipt validation and output accounting. The historical stage is costed separately as `fix-documentation`; a refusal at that checkpoint prevents fix-verifier dispatch and effects. Deterministic fix-check decisions do not enter the inventory.
- Capture: `bun parity/pipeline/capture.ts pr-fixcheck crates/revu/tests/golden/pipeline-pr-fixcheck.json`. A second TypeScript capture matched byte-for-byte. With retrieval disabled, the fixture still runs inventory before fix verification and review, qualifies one repository-only historical conclusion, and makes no GitHub writes in dry-run. The Rust golden compares the exact request order, documentation task identity and usage, qualification output, and terminal counts. The PR cost regression also checks zero dispatch at the plan cap, no effects on a post-inventory refusal, and preserved late-refusal and dry-run fences.
- The primary-checkout GitNexus graph does not resolve these Rust worktree symbols; impact remains unknown in that graph. The source traces resolve `run_pr_with_events` → `review_pinned` → historical inventory → `fixcheck::execute`, and confirm that local review is the other caller of the shared inventory helpers.

Step 1 verification in this worktree (`RUST_TEST_THREADS=1`):

| Check | Exit | Evidence |
| --- | ---: | --- |
| `cargo check --workspace --all-targets --locked` | 0 | All workspace targets checked. |
| `ci/accept.sh pr_fixcheck` | 0 | 3 passed. |
| `ci/accept.sh pipeline_pr -p revu --test golden` | 0 | 5 passed; includes the historical inventory replay. |
| `cargo fmt --all -- --check` | 0 | Clean. |
| `cargo clippy --workspace --all-targets --locked -- -D warnings` | 0 | No Clippy errors; existing manifest dependency warnings. |
| `cargo test --workspace --locked` | 0 | 634 passed, 13 ignored, 0 failed. |
| Protected TypeScript diff against `9edfdfb`; `git diff --check` | 0 | Protected paths unchanged; no whitespace errors. |

## Cutting pass

- Reuse the existing bounded snapshot session for each reviewer tool call, as TypeScript does. Remove the long-lived reviewer process, thread and channels, TTL/restart logic, and stat-based validation cache. Per-call pinned source and inventory validation, authorization, cancellation, and process cleanup remain.
- Call the existing cache-backed stages directly. Count inventory batches once for admission and dispatch, using the shared batch constants. Pass validated walkthrough rows to the existing table renderer, which escapes HTML and pipes as TypeScript does.
- Drop construction-only doctests and the duplicate linked subprocess reap test (already covered by `providers_context_linked_limits_and_cancellation`). Keep the acceptance inventory and the pinned-graph, mutation, cancellation, and output assertions. Consolidate replay instructions here.

## Size

Added lines versus `43601e2`, not net lines. Inline Rust test modules and handwritten fixtures are counted as tests; generated replay data and the capture program are separate.

| Scope | Application Rust | Handwritten tests/fixtures | Generated fixtures |
| --- | ---: | ---: | ---: |
| `revu-core` | 1 | 0 | 0 |
| `revu-engine` | 3,652 | 385 | 0 |
| `revu` | 8 | 2,277 | 40 |
| `revu-tui` | 0 | 0 | 0 |
| `parity/pipeline` | 0 | 139 | 180 |
| **Total** | **3,661** | **2,801** | **220** |
| Budget | 2,500 | 3,000 | — |

The separate TypeScript capture program adds 170 lines. Application is 1,161 lines over on gross additions: local and PR rewiring accounts for 1,651 additions before counting shared routing, cache-backed qualification, graph and linked evidence, and stage-specific events and measured partial-attempt accounting.

## Verification receipts

Run in the milestone worktree with `RUST_TEST_THREADS=1`. Earlier cutting-pass workspace attempts stopped on timeouts in the unchanged `decisions_sidecar_pre_header_timeout_drains_saturated_queue_and_opens_circuit` and `bench_offline_score_refusals_never_capture` tests. Each passed on a focused rerun; no test deadlines or assertions in those suites were changed.

| Check | Exit | Evidence |
| --- | ---: | --- |
| `cargo check --workspace --all-targets --locked` | 0 | All workspace targets checked. |
| `cargo fmt --all -- --check` | 0 | Clean. |
| `cargo clippy --workspace --all-targets --locked -- -D warnings` | 0 | No Clippy errors; existing Cargo manifest warnings on sibling dependencies. |
| `cargo test --workspace --locked` | 0 | 633 passed, 13 ignored, 0 failed in the final cutting-pass run. |
| Protected TypeScript `git diff --quiet` against `9edfdfb` | 0 | HEAD and the working tree both unchanged in protected paths. |
| `ci/accept.sh pipeline_local -p revu --test golden` | 0 | 14 passed. |
| `ci/accept.sh pipeline_pr -p revu --test golden` | 0 | 4 passed. |
| `ci/accept.sh local_review -p revu --test golden` | 0 | 7 passed. |
| `ci/accept.sh local_state_cache` | 0 | 15 passed. |
| `ci/accept.sh local_scan` | 0 | 23 passed. |
| `ci/accept.sh pr_review -p revu --test golden` | 0 | 8 passed. |
| `ci/accept.sh pr_fixcheck` | 0 | 2 passed. |
| `ci/accept.sh ask_offline -p revu --test golden` | 0 | 11 passed; inventory includes the fallback case with an interleaved diagnostic. |
| `ci/accept.sh cache_cross_runtime` | 0 | 3 passed. |
| `ci/accept.sh cache_failures` | 0 | 8 passed. |
| `ci/accept.sh bench_offline -p revu --test golden` | 0 | 1 passed. |
| `cargo test --locked -p revu --test pipeline_pr` | 0 | 5 passed; includes bounded pinned sessions, no live launcher, and cancellation before a fake publication write. |
| `git diff --check` | 0 | No whitespace errors. |
