# Rust service milestone evidence

TypeScript oracle: `9edfdfb73dab85e739a73b6014fbc1b9e6d36574`. Integration base: `43601e2`. The TypeScript CLI and runtime assets remain unchanged. The branch remains local for the lead to publish.

## Wiring and ownership

- `revu/src/cli/{mod,feedback,poll,scan,launchd,webhook,webhook_options,webhook_retry}.rs`: validated parser dispatch for feedback, polling (including `--once`, install and uninstall), and webhook serve/status/retry. `--output-format` is the canonical status flag; `--format` is a compatibility alias. TUI remains deferred in this checkout.
- `revu-engine/src/feedback/{run,review_commands,ask_command,commands,command_executor,command_host,command_delivery,command_reactions}.rs`: trusted thread filtering, shared command grammar/admission, Ask/review/fix intent dispatch, and terminal reply/reaction recovery. `runner::admission` is the shared live cost and route-admission implementation. Freeze the Direct classifier route and the admitted Ask wrapper before dispatch; neither gets write authority.
- `revu-engine/src/fix/{agent,command,diff,identity,plan,publish,run,verify}.rs`: `@revu fix` runs through the shared command host; configured poll can run the scoped fixer, and webhook is prompt-only. The immutable worktree scope and bounded line validator feed the existing `edit_file` sandbox. Prepared-ref recovery uses the immutable stored branch and commit and does not rerun the fixer.
- `revu-engine/src/cli/{poll,static_resync}.rs` and `revu-engine/src/webhook/{acknowledgement,execution,intake,lifecycle,retirement,server,service,types,verify,worker}.rs`: polling cadence, scan/review eligibility, static-summary refresh, signed bounded intake, worker ownership, execution and operator controls. Receive-only uses no command host or effect worker. Lease ownership is checked inside the intake SQLite write transaction.
- `revu-engine/src/state/db/service/{cursors,delivery,findings,fix_recovery,leases,receipts,status,webhook_commands}.rs`: shared schema-v32 state on `StateDb` without an extra startup index, including feedback outcome revision and the nullable cursor-pair CAS. Terminal feedback outcomes cannot be downgraded by open/question updates. Poll and webhook use one receipt payload validator; terminal webhook refusals retain the original admitted digest, whereas dispatch reads the authorized live comment. `state/retention.rs` and `vcs/service.rs` supply retention and the VCS write fence.
- `revu/tests/service_golden/{feedback,fix,poll,webhook}.rs` and `revu/tests/service_state.rs`: registered Cargo tests. `parity/service/shared/*.tsv` is the single executable inventory. The poll cursor CAS test lives in the `golden` target because the requested poll gate explicitly selects that target. A predecessor deferred-command sentinel now uses `tui` rather than treating webhook as a stub.

## Parity map

| Area | Pinned TypeScript ranges | Evidence in Rust and fixtures |
| --- | --- | --- |
| Feedback CLI, checkout, explicit/inferred PR, empty and populated thread | `src/cli/index.ts:821–838`; `src/cli/feedback.ts:32–94`; `src/feedback/threads.ts:65–200` | `parity/service/service_feedback/expected/`; built CLI exit/streams; loopback fake classifier; exact ack request, outcome/cursor and replay. |
| Feedback actors, classification/fallback, learning scope and feedback state | `src/feedback/trust.ts:12–87`; `src/feedback/classify.ts:59–124,166–244`; `src/feedback/threads.ts:201–317,319–531,549–737`; `src/state/db.ts:3668–3689,4057–4082` | `service_feedback` actor/classifier/ack tests; bot and denied bodies excluded from payload; CodeRabbit pattern guard; outcome/CAS and successor-lease test. No exhaustive live classifier or learning-extraction comparison. |
| Command grammar, raw digest, markers and receipt recovery | `src/feedback/commands.ts:3–62`; `src/feedback/command-executor.ts:164–255,421–425,455–486,573–617`; `src/feedback/command-delivery.ts:41–70,141–332`; `src/feedback/command-reactions.ts:157–343`; `src/cli/command-host.ts:242–425` | `service_feedback/command_identity.json`, service feedback identity/admission; poll retry gap and batched reply recovery; webhook restart and exact marker/digest tests. |
| Fix prompt-only and automated admission; immutable edit scope; verification; identity and publication | `src/fix/agent.ts:6–7,28–65`; `src/fix/diff.ts:25–191`; `src/fix/identity.ts:11–44`; `src/fix/run.ts:53–240`; `src/fix/verify.ts:4–85`; `src/fix/publish.ts:35–235`; `src/webhook/execution.ts:326` | `parity/service/service_fix/vectors.ts` verifies `cases.json` against the pinned TypeScript identity, config and marker functions; two reference-private literals are separately pinned by Rust production-path assertions. `service_fix` covers prompt/admission, scope, path/lines, runner cap/timeout, verifier, lease loss, receipt and recovery. Webhook worker test exercises real command-host prompt-only dispatch with fake GitHub. |
| Poll mode, cadence, scan/watermark and continuity | `src/cli/index.ts:664–697`; `src/cli/poll.ts:24–319,321–735`; `src/feedback/command-executor.ts:164–255`; `src/cli/static-resync.ts:15–85` | `parity/service/poll_offline/expected/`; built CLI once, bad origin and mode precedence; cadence, exact decimal CAS, and a built-binary due/not-due scan using the existing fake model and verifying lease cleanup. Workspace tests cover permission retry, interruption/recovery, and a fixture-driven static resync that preserves the review text and clears pending state. Not an exhaustive static-resync differential trace. |
| Launchd install/uninstall and diagnostics | `src/cli/index.ts:675–685`; `src/cli/launchd.ts:7–80` | Four generated CLI cases for plist XML/arguments, uninstall, bootstrap/kickstart failure; fixture-only `launchctl`. |
| Webhook method/path/HMAC/JSON/body cap; receive, ack and execute | `src/webhook/server.ts:7–48,84–287`; `src/webhook/verify.ts:1–53`; `src/webhook/lifecycle.ts:9–20,1–1119`; `src/webhook/worker.ts:1–253` | Signed handler tests, controlled-clock read deadline, socket length boundary, SQLite contention, lease-loss admission/withdrawal, mode separation, exact terminal marker, restart and cross-lane claim generation tests. `parity/service/service_webhook/expected/signatures.json` is a generated HMAC vector, not a CLI capture. |
| Webhook operator controls and cleanup | `src/cli/webhook.ts:15–137,283–373`; `src/cli/index.ts:699–730`; `src/state/db.ts:4574–4582,4720–4751` | CLI refusal/status/retry captures, seeded state projection, retry/retirement, v31 migration and pruning. No live App install/override or GitHub posting. |

## Known limits (shared with TypeScript)

- `revu fix` means the PR-comment command `@revu fix`; there is no top-level `fix`. TypeScript parity is the performance bar. No separate accessibility, localization, compliance or production-monitoring work is in scope.
- A caught shutdown stops new dispatch and releases owned leases. An uncatchable kill can leave a worktree or durable ownership/effect residue until existing recovery applies.
- SQLite transactions and GitHub writes cannot be atomic. Losing a lease cannot recall a request already sent; ambiguous remote replies/reactions are reconciled against the trusted author and durable receipt evidence. Live HEAD and lease checks are not a GitHub-side CAS.
- A crash during Git-object preparation can leave unreachable objects. A prepared receipt can be ahead of known remote ref state; recovery accepts the exact existing ref, never replaces a conflicting ref, and does not rerun the fixer.
- Local learning-file writes, outcome/cursor persistence and remote thread effects cannot commit atomically together. Feedback uses the shared locked learning store and reconciles by thread provenance and markers.
- Static resync replaces only the CI sections of the stored summary; as in TypeScript, it does not acquire a second review lease or add a same-head summary CAS.

## Cutting pass

- Scheduled scans use the existing in-process persisted scan path instead of launching a second CLI process. CLI-only forwarding modules were removed.
- Static resync uses the existing static-summary update. Fix recovery retries only the lease-fenced stored ref; live PR snapshots and compare proofs remain part of initial publication, not recovery.
- Feedback uses the existing learning store instead of a second YAML mutation path. Fix replies are marked only at delivery; webhook workers reuse the same receipt lookup and policy, and polling tests exercise the real timer on a controlled clock.
- The executable fixture inventories, pinned captures and source ranges above remain the evidence; no separate bootstrap or lane handoff files were present in the integration commit. The Rust symbols were not in the primary-checkout GitNexus index; worktree call sites and the four acceptance gates were used to verify the affected feedback, fix, poll and webhook paths.

## Verification and size

The isolated Bun capture uses child-only HOME/XDG/state, fake `gh` and `launchctl`, and a synthetic model on an ephemeral loopback port. Existing dependencies were installed. The previous TypeScript suite's four failures and one unhandled error occurred under concurrent build load; they are not Rust test evidence and the reference is unchanged. Capture and vector commands in the table are from implementation; the cutting pass reran the Rust checks and all four inventories against those unchanged fixtures.

| Check | Exit | Result |
| --- | ---: | --- |
| `cargo check --workspace --all-targets --locked` | 0 | All targets checked. |
| `cargo fmt --all -- --check` | 0 | Formatting clean. |
| `cargo clippy --workspace --all-targets --locked -- -D warnings` | 0 | No Clippy errors; Cargo reports unused-dependency manifest warnings for the not-yet-wired TUI crates. |
| `cargo test --workspace --locked` | 0 | 650 passed, 13 existing ignored, 0 failed. Final run used `RUST_TEST_THREADS=1`; an earlier feedback fixture run timed out under load and passed on rerun without changing its deadline. |
| `git diff --quiet 9edfdfb HEAD -- src test package.json bun.lock bunfig.toml tsconfig.json biome.json .github/workflows/lint.yml scripts agents prompts themes skills` | 0 | Also checked the protected worktree paths directly against the reference and found no untracked files there. |
| `ci/accept.sh service_feedback` | 0 | All 8 selected cases passed and were inventoried. |
| `ci/accept.sh service_fix` | 0 | All 6 selected cases passed and were inventoried. |
| `ci/accept.sh poll_offline -p revu --test golden` | 0 | All 6 selected cases passed and were inventoried. |
| `ci/accept.sh service_webhook` | 0 | All 22 selected cases passed and were inventoried. |
| `bun run parity/service/capture.ts` | 0 | Regenerated 26 CLI captures from the pinned TypeScript reference. |
| `bun run parity/service/service_fix/vectors.ts` | 0 | Verified the fixer vectors. |
| `bun run parity/service/service_webhook/signatures.ts` | 0 | Regenerated the HMAC vectors. |

Added physical lines against `43601e2` (including comments and blanks): `revu-engine` 8,041 application / 137 test; `revu` 2,351 application / 4,174 test; `revu-core` and `revu-tui` zero. Handwritten parity fixture inputs, case definitions and inventories add 231 test lines, for a total of 4,542 test lines. The 165 lines of capture and regeneration tooling are separate. Generated data is separate: 351 lines under `parity/service` and one updated `revu` golden output line. After cutting, the application subtotal is 10,392, down 470 from 10,862 and still 1,592 over budget. Poll and webhook orchestration, owner-fenced receipt SQL, and the HTTP and launchd adapters account for the excess; trimming those would remove service behavior or its runtime boundaries. The test subtotal is within the 7,600 estimate. The workspace enables the existing `chrono` clock feature and reuses the existing test-only Tokio controlled clock.
