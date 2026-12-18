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

`pipeline` owns gate projection and dispatch, admission and routing of second samples, and planned and observed spend checks. After review it builds the follow-up reservation, dispatches the current-review inventory and cache-backed verifier, applies verifier receipts before merging and qualifying documentation, and writes qualified cache groups when the adapter permits it. Equivalence and walkthrough use the shared dispatch. The adapters retain their event and accounting checkpoints, gate timing, and decisions about when cache writes are safe. PR historical fix-check, publication, and scan persistence stay at the mode edges.

## Offline evidence

- Regenerate from the pinned worktree with `bun parity/pipeline/capture.ts <local|local-variants|pr|enabled|pr-fixcheck> <new-output>`. The `enabled` capture is committed as `crates/revu/tests/golden/pipeline-enabled.json`; a second implementation-run capture reproduced both request rosters and exact normalized posted bodies. Child-only HOME, XDG directories and state, ephemeral loopback, a recording `gh`, a fake installed analyzer, and a linked fixture repository isolate the run. Rust replays the committed data without Bun.
- Local replays five comparison modes and the enabled typed gate, model gate, inventory, qualification, equivalence and walkthrough. Separate cases assert disabled and malformed walkthrough results, spend refusals before and after walkthrough, withholding failed verifier findings, partial attempt accounting on cancellation, and stored task counts. PR replay also dispatches equivalence, compares both publication bodies byte-for-byte apart from full and abbreviated run IDs, and checks the exit code and every field of the ordered NDJSON events. Other PR tests exercise selected-config calibration, missing tool authorization, incremental scope, wrong revision, fresh bounded graph sessions with mutation rejection, no optional stage events for trivial changes, and cancellation after obtaining the publication lease.
- The TypeScript documentation CLI only passes the enable flag, key and abort signal to the fixed-origin provider. Its constructor has an injected `fetch` seam, but the CLI does not expose it. Provider failure is therefore covered at the Rust engine boundary: a failed lookup is recorded as unavailable evidence, the inventory model task remains successful, and unsupported external findings are withheld. This is not a TypeScript CLI failure golden.
- Inventory now sends the reference `API reference for <symbol>` query, not the Rust-only generic query. Public package resolution, bounded API syntax, per-task lookup limits, the provider's request reservation and in-flight limits, and existing transport constraints still apply.

## Known limits (shared with TypeScript)

- Offline replay does not establish live inference quality, provider acceptance, cross-repository coverage completeness, or production performance.
- PR head refresh is not atomic with publication; a remote write already in flight cannot be recalled. A stale head suppresses suggestions, while publication still targets the original pin. Linked text evidence is advisory and lower-bound. No rollback or additional recovery mechanism was added.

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

## Integration step 2: full-field replay

- Replay compares every field of every NDJSON event in sequence, exact report and fake GitHub review/sticky request bodies, stderr, exit status, and the full ordered fake request roster (including recall). Object member order and equivalent JSON number spelling are not semantic NDJSON differences; event and nested array order are asserted. The five capture modes (`local`, `local-variants`, `pr`, `enabled`, `pr-fixcheck`) use the untouched TypeScript CLI. The Rust-only guard, cancellation, context and settings tests remain separate.
- `local-shadow-gate` requires gate completion after static, risk and recall and before review, without applying model gate treatments. `local-pre-gate-no-cache` puts one reviewer task and one pending gate batch under a cap of one; only typed-decision setup runs, with no gate model, review, or report. The exact refusal stream asserts the roster, cache reason, and zero accounting.
- Rust fixes found by replay: active/shadow gate ordering and pre-dispatch admission; measured reviewer heartbeat budgets; verification batch events; per-stage attempt/prefix-cache accounting and walkthrough task-count semantics; final post-equivalence finding counts; pinned PR rerun manifests, finding attribution and tool hints; exact `rg` path spelling in linked evidence; and bounded successful snapshot diagnostics. The primary-checkout GitNexus index does not resolve these worktree Rust symbols; impact is unknown there. Source tracing confirmed local and PR as consumers of the shared review, verifier and stage accounting code, and linked evidence and caller evidence as the two `rg` row consumers.

Normalization is limited to these nondeterministic values:

| Field or bytes | Rule |
| --- | --- |
| Event `run_id` and matching run ID in report/posted text | Replace the validated run UUID and its eight-character footer form; assert that every event belongs to the same run. |
| `finding.added.finding.id`, reviewer `provenance.attempts[].session_id` | Validate generated UUIDv4 and replace it; stable fingerprints and reviewer/chunk identities are unchanged. |
| `ts`, `generated_at`, ISO-millisecond report filename stamps | Replace the timestamp only; preserve presence and display format checks. |
| `duration_ms`, `elapsed_ms`, `remaining_est_ms`, `durationMs`, snapshot `elapsedMs` and `totalMs` | Set numeric timing values to zero, preserving field presence. |
| Exact child repository and HOME path prefixes | Replace with `<repo>` and `<home>`. For `provenance.attempts[].application_prompt`, independently check the reported byte count and digest against the dispatched prompt, substitute only those path prefixes, and recompute both fields. |
| Gate `task.completed.task_id` | Check the recorded prompt hash against the configured runner signature and the task ID against the persisted batch key; recompute the full ID using the same endpoint with port `1` instead of the ephemeral port. The model, repository, prompt and gate diff/blob identities remain checked. |

All five TypeScript capture modes reproduced the committed expectations byte-for-byte on a second capture. Integration step 2 receipts (`RUST_TEST_THREADS=1`):

| Check | Exit | Evidence |
| --- | ---: | --- |
| `cargo check --workspace --all-targets --locked` | 0 | All workspace targets checked. |
| `ci/accept.sh pipeline_local -p revu --test golden` | 0 | 16 passed; inventory confirmed, including both new gate cases. |
| `ci/accept.sh pipeline_pr -p revu --test golden` | 0 | 5 passed; inventory confirmed, including full-field historical inventory and both posting replays. |
| `ci/accept.sh local_review -p revu --test golden` | 0 | 7 passed; inventory confirmed. |
| `ci/accept.sh pr_review -p revu --test golden` | 0 | 8 passed; inventory confirmed. |
| `cargo fmt --all -- --check`; `cargo clippy --workspace --all-targets --locked -- -D warnings` | 0 | Clean format; no Clippy errors. Existing unused manifest dependency warnings remain. |
| `cargo test --workspace --locked` | 0 | 636 passed, 13 ignored, 0 failed. |
| Protected TypeScript diff against `9edfdfb`; `git diff --check` | 0 | Reference unchanged; no whitespace errors. |

## Integration step 3: shared sequencing

- Both adapters use the same post-review reservation → inventory → verifier → receipt qualification. Qualified cache writes share group construction and persistence; the caller still chooses the checkpoint. Existing fixtures and test filters are unchanged.
- Local active/shadow gate timing and PR static/recall, historical fix-check, and publication checkpoints stay in their existing order. No local review, scan, PR review, or Ask entry-point signature changed.
- GitNexus did not resolve the Rust worktree symbols in the primary-checkout index, so graph impact is unknown. Worktree source tracing found the local and scan entry points through `local_review::run` → `execute::review`, and the PR CLI through `run_pr_with_events` → `review_pinned`. Ask does not call the extracted sequencing.

Step 3 verification in this worktree (`RUST_TEST_THREADS=1`):

| Check | Exit | Evidence |
| --- | ---: | --- |
| `cargo fmt --all -- --check` | 0 | Clean. |
| `cargo clippy --workspace --all-targets --locked -- -D warnings` | 0 | No Clippy errors; existing unused manifest dependency warnings. |
| `cargo test --workspace --locked` | 0 | 636 passed, 13 ignored, 0 failed. |
| `ci/accept.sh pipeline_local -p revu --test golden` | 0 | 16 passed; inventory confirmed. |
| `ci/accept.sh pipeline_pr -p revu --test golden` | 0 | 5 passed; inventory confirmed. |
| `ci/accept.sh local_scan` | 0 | 23 passed; inventory confirmed. |
| `ci/accept.sh local_state_cache` | 0 | 15 passed; inventory confirmed. |
| Protected TypeScript diff against `9edfdfb`; `git diff --check` | 0 | Reference unchanged; no whitespace errors. |

## Cutting pass

- Reuse the existing bounded snapshot session for each reviewer tool call, as TypeScript does. Remove the long-lived reviewer process, thread and channels, TTL/restart logic, and stat-based validation cache. Per-call pinned source and inventory validation, authorization, cancellation, and process cleanup remain.
- Call the existing cache-backed stages directly. Count inventory batches once for admission and dispatch, using the shared batch constants. Pass validated walkthrough rows to the existing table renderer, which escapes HTML and pipes as TypeScript does.
- Drop construction-only doctests and the duplicate linked subprocess reap test (already covered by `providers_context_linked_limits_and_cancellation`). Keep the acceptance inventory and the pinned-graph, mutation, cancellation, and output assertions. Consolidate replay instructions here.

## Size

The implementation/cutting-pass figures below are gross additions versus `43601e2`, not net lines. Inline Rust test modules and handwritten fixtures are counted as tests; generated replay data and the capture program are separate. Integration step 2 adds 715 application lines in `revu-engine` (443 net), mainly for pre-dispatch gating, complete progress events and pinned PR rerun evidence. It adds no application lines to the other crates. Integration step 3 adds 240 application lines and removes 198 in `revu-engine`; it adds no tests or fixtures.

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

Run in the milestone worktree with `RUST_TEST_THREADS=1`. Five failures in the unchanged TypeScript suite under concurrent Rust builds passed on targeted reruns. Earlier cutting-pass workspace attempts stopped on timeouts in the unchanged `decisions_sidecar_pre_header_timeout_drains_saturated_queue_and_opens_circuit` and `bench_offline_score_refusals_never_capture` tests. Each passed on a focused rerun; no test deadlines or assertions in those suites were changed.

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

## Integration cutting pass (`78ab45a9` baseline)

- Reused cache summaries and chunk counts, the prompt-template renderer, and v3 rerun manifest construction. PR records the canonical repository on the recorded input instead of cloning every chunk to rename it.
- Removed the extra inventory dispatch/result wrapper and the separate gate dispatch wrapper. Retained current and historical inventory admission, cost checkpoints, event payloads, and qualification. Historical effects still require a matching qualified conclusion; the shared qualifier already checks the digests.
- Removed redundant verifier event indices and unused interrupted-event rows; interruption still retains attempts and partial accounting. The replay worker returns the observed prompt with the request roster instead of sharing a mutex, and exit status is checked in the common full-field comparator.
- GitNexus does not resolve the Rust worktree symbols in the primary index, so graph impact remains unknown. Source tracing confirmed local review and scan use the local adapter, PR uses `review_pinned`, and both use the shared gate, documentation, rerun and verifier paths. The Rust and fixture scope was checked against the worktree diff.

Gross added lines from `78ab45a9205ecf83dcdf0077530c43e3424a8f1d` (not net):

| Scope | Application Rust | Handwritten tests/fixtures | Generated fixtures |
| --- | ---: | ---: | ---: |
| `revu-core` | 0 | 0 | 0 |
| `revu-engine` | 1,361 | 1 | 0 |
| `revu` | 0 | 560 | 58 |
| `revu-tui` | 0 | 0 | 0 |
| `parity/pipeline` | 0 | 80 | 16 |
| **Total** | **1,361** | **641** | **74** |
| Budget | 800 | 1,200 | — |

The capture program adds another 114 lines, counted separately. Application additions exceed budget by 561 lines. The local and PR adapters account for 636 gross additions, chiefly mode-specific gate ordering and admission, pinned rerun context, and measured stage events; shared historical qualification and verifier progress account for most of the remainder. Application changes total 685 net lines against the same base.

Verification with `RUST_TEST_THREADS=1`: formatting and Clippy passed (only existing manifest warnings), and protected TypeScript paths matched `9edfdfb`. The acceptance filters passed with the following counts; all inventories and full-field fixtures were retained.

| Acceptance filter | Passed |
| --- | ---: |
| `pipeline_local -p revu --test golden` | 16 |
| `pipeline_pr -p revu --test golden` | 5 |
| `pr_fixcheck` | 3 |
| `local_review -p revu --test golden` | 7 |
| `local_state_cache` | 15 |
| `local_scan` | 23 |
| `pr_review -p revu --test golden` | 8 |
| `ask_offline -p revu --test golden` | 11 |
| `cache_cross_runtime` | 3 |
| `cache_failures` | 8 |
| `bench_offline -p revu --test golden` | 1 |

Two final-tree workspace attempts hit failures in unchanged code: the ambient Git override probe exceeded its child deadline, and the admin-state golden reported zero cleared cache rows in its scoped-clear case. Both passed unchanged on focused reruns; neither test's deadline nor assertions changed. The final `cargo test --workspace --locked --no-fail-fast` completed with 636 passed, 13 ignored, and 0 failed.

## Round 1 acceptance rerun

The failed receipts showed Cargo lock contention before the tests started. The affected goldens run the already-built binary, not Cargo; their deadlines cover the child processes, not the build wait. A rerun with the default test concurrency showed no Cargo lock wait but still hit the preflight child deadline (`local_review`: 6 passed, 1 failed). Cancellation passed on that run, as did all 15 `local_state_cache` cases. The reproduced failure was a child-process timeout under load, not a Cargo lock wait or an output mismatch against the TypeScript fixture.

Running one Cargo command at a time with `RUST_TEST_THREADS=1` passed both unchanged acceptance commands, including their inventory checks. No assertions, fixtures, deadlines, or acceptance commands changed. Use serial test execution for these checks on a busy host.

| Check | Exit | Evidence |
| --- | ---: | --- |
| `ci/accept.sh local_review -p revu --test golden` | 0 | 7 passed, including preflight and signal cancellation. |
| `ci/accept.sh local_state_cache` | 0 | 15 passed, including the cold/warm/fresh/disabled TypeScript replay. |
| `ci/accept.sh pipeline_local -p revu --test golden` | 0 | 16 passed. |
| `ci/accept.sh pipeline_pr -p revu --test golden` | 0 | 5 passed. |
| `cargo fmt --all`; `cargo fmt --all -- --check` | 0 | No formatting changes. |
| `cargo clippy --workspace --all-targets --locked -- -D warnings` | 0 | No Clippy errors; existing manifest warnings. |
| `cargo test --workspace --locked` | 0 | 636 passed, 13 ignored, 0 failed. |
| Protected TypeScript diff against `9edfdfb`; `git diff --check` | 0 | Reference unchanged; no whitespace errors. |
