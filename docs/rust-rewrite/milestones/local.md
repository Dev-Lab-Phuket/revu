# Local reviews and persistent scans

TypeScript oracle: `9edfdfb`. Rust integration base: `4f42419`. The protected TypeScript sources and tooling are unchanged. SQLite stays at schema v32.

## Integration

- `branch`, `staged`, `commit`, and `changes` use the renderer-free `cli::local_review`/`cli::local_runtime` path. `staged --all` routes to `changes`; `changes` retains the stored `branch` mode. The callback uses the supplied run ID, cancellation token and optional state. Prepared checkouts, input recording, cache planning/writeback, event replay and completion use the existing production contracts. The standalone TUI was not changed.
- `scan` reviews committed `HEAD`. Plain scan opens no state and touches no review cache. Persisted scan passes the pinned review's selected files, exclusions and resolved settings to the scan callback; it does not reselect from the live checkout. A repository/head/owner-bound lease gates the atomic SQLite write plan. Prior findings are resolved only with bounded evidence; incomplete scans do not mark findings fixed or reconcile issues. Ownership uses committed CODEOWNERS, pinned blame and the configured fallback.
- Managed issue writes require host opt-in. A repository override may disable issue writes or closing, not grant them. Edits require a recorded issue number and an exact finding marker. Reconciliation renews the lease before listing and before each finding; the local report is retained on handled persistence failure.
- Review and scan use the same CLI driver for flushed NDJSON and signal handling. Tests cover threshold exit 1, partial and refusal exit 2, cancellation exit 130, one terminal event after a started run, no cache writes after observed cancellation, worktree cleanup, and persisted scan lease release. The wire validator and schema accept scan mode.
- Direct attempts now carry measured prompt provenance, session ID, and whether a requested effort was ignored. Request dispatch and telemetry use the same effort decision. Local recall follows the independent Hindsight enable flag and reuses shared filtering of authoritative prior outcomes. The milestone adds the existing workspace `regex` dependency to binary dev-dependencies for golden normalization; it adds no runtime dependencies.
- Removed the two unused `cli/local_runtime/` bootstrap files, the redundant success-only scan wrapper, and the duplicate binary runtime/signal/output dispatch. The previous provider stub fixture still tests deferred dispatch, now using `pr` instead of the implemented `branch`.
- GitNexus located the changed files but did not resolve the Rust worktree symbols or execution flows (impact unknown, not low). Direct worktree checks traced `run_local` to the shared cache calls and `run_scan_input` to the scan persistence callback, lease, provider, and schema-v32 state methods. Executable and engine integration tests exercise those paths.

## Oracle and tests

With dependencies installed (`bun install --frozen-lockfile` if absent), generate expectations from the untouched TypeScript CLI:

```sh
bun parity/local/capture.ts <new-output-directory>
bun parity/local/local_review/preflight.ts <new-preflight-json>
bun parity/local/local_scan/capture.ts <new-scan-diagnostics-json>
```

The capture scripts isolate subprocess HOME, XDG paths and SQLite state. Model-backed cases use ephemeral loopback endpoints; preflight and scan diagnostic cases assert no model dispatch. Normalization only covers owned temporary paths, timestamps/durations and generated IDs. Two independent review/cache captures matched byte-for-byte. `crates/revu/tests/golden.rs` registers local review, cache lifecycle, and scan diagnostics; the acceptance script verifies named cases from the inventories instead of accepting an empty filter. Engine and executable tests cover pinned source, cache invalidation/reuse, legacy learning identities, report/event replay, rollback, lease isolation, conservative rename, incomplete scans, and marked issue reconciliation. The earlier implementation run reported one TypeScript test failure and one unhandled error under load; this check is baseline load sensitivity, not a change to the reference.

## Cutting pass

- Removed the scan-only transport fence, extra SQLite connection, and post-mutation lease check and link fence. The atomic findings write and pre-operation lease guards remain. Remote issue mutations and the subsequent link write retain the TypeScript crash and race window.
- Removed the extra scan blob and diff-map memoization, duplicate issue inventory cap, and unused fields. Kept bounded Git reads, conservative range resolution, and the marker and trust checks. Removed tests for the deleted machinery and an oversized-event test that duplicated the wire gate.
- Local review now calls the shared cache preparation and execution directly. The scan callback takes only the selected paths and effective persistence settings, without copying runtime configuration or looking up the trusted repository again. One acceptance inventory retains all named cases.

Added lines from `4f42419` after cutting (application/test): `revu-core` 4/0; `revu-engine` 5,112/2,585; `revu` 590/1,389; `revu-tui` 0/0. Another 88 hand-written fixture and inventory lines live in `parity/local`. Total: **5,706 application / 4,062 test**, below 6,400 / 5,500. Excluded: 256 generated golden output lines in `revu` and 315 parity script lines; two manually edited stubs count as fixture lines.

## Scope of verification

The local milestone gates cover review, cache, and scan. The [pipeline milestone](pipeline.md) adds TypeScript capture and Rust replay for the enabled gate and typed classifier, documentation inventory and qualification, duplicate equivalence, and walkthrough; it also covers walkthrough omission and cancellation, cost refusal, and scan persistence fences. Offline fixtures do not establish live provider behavior.

## Known limits (shared with TypeScript)

- Cleanup covers handled failures and aborts. An uncatchable kill may leave checkout or lease residue; there is no startup sweeper.
- A human can edit an issue after listing; a lease can be lost during a remote mutation already in flight. No remote compare-and-swap or rollback is added.
- TypeScript parity is the only performance bar. No extra accessibility, localization, regulatory, or production-measurement work is in scope. Offline captures do not establish live inference, GitHub acceptance, or production performance.

## Verification

Cutting-pass checks in the `rust-local` worktree:

| Command | Exit | Result |
| --- | ---: | --- |
| `cargo fmt --all` and `cargo fmt --all -- --check` | 0 | Formatted and verified. |
| `cargo clippy --workspace --all-targets --locked -- -D warnings` | 0 | No Clippy errors; existing unused-manifest-dependency warnings remain. |
| `cargo test --workspace --locked` | 0 | 530 passed, 12 existing ignored, 0 failed on an unchanged rerun. The previous run timed out in the unchanged `codex_auth_truncated_and_stalled_token_replies_are_bounded` fixture. |
| `git diff --quiet 9edfdfb HEAD -- src test package.json bun.lock bunfig.toml tsconfig.json biome.json .github/workflows/lint.yml scripts agents prompts themes skills` | 0 | Protected paths unchanged. |
| `ci/accept.sh local_review -p revu --test golden` | 0 | 7 passed; all 7 inventoried cases confirmed. |
| `ci/accept.sh local_state_cache` | 0 | 15 passed; all 6 inventoried cases confirmed. |
| `ci/accept.sh local_scan` | 0 | 22 passed; all 10 inventoried cases confirmed. |

`git diff --check` and `bash -n ci/accept.sh` passed. In the implementation run, `bun parity/local/local_scan/read-state.ts` opened a disposable Rust-written database and returned the same persisted finding fingerprint, path and open status. The database contained no lease or chunk-cache rows after the scan.
