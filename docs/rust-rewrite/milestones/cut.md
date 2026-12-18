# Cut — remove TypeScript and release Rust

## Step 1: final parity with the TypeScript oracle

- Starting HEAD: `5b5cc79c57e7fabcc8feec80a0f42eaa2447aad0` on `rust-cut`, clean. The working TypeScript implementation, tests, build files and shipped `agents/`, `prompts/`, `themes/` and `skills/` matched `9edfdfb73dab85e739a73b6014fbc1b9e6d36574`; the separately pinned checkout used by the Direct and stages wrappers was also clean. No protected paths changed. Installed the locked Bun dependencies before capture (`bun install --frozen-lockfile`, exit 0, Bun 1.4.5).
- Captures ran with fresh child HOME, XDG config/data/cache/state, temp and `REVU_STATE_PATH`, without inherited credentials. Git repositories, subprocess tools and model/OAuth responses used the checked-in fakes or disposable loopback endpoints. No live provider or GitHub calls.
- A second corrected run passed all 85 capture/comparison receipts, matched all scratch outputs byte for byte, and reproduced the SHA-256 hashes of 658 tracked fixture/input files, including binary SQLite seeds. The only fixture differences from the starting commit were the six explained refreshes below; no fixture was deleted.

### Capture receipts

| Capture lane | Commands / coverage | Result |
| --- | --- | --- |
| Base and wire | `parity/vectors/{identity/{capture,wire},config/capture}.ts`, `parity/capture/config.ts`, `parity/capture/wire/capture.ts`, `parity/capture/golden.ts` for `cli_surface`, `direct_identity`, `providers_context`, `admin_files` and `ops_learnings`; `parity/capture/golden.test.ts` | Pass; harness tests 2 passed, 21 assertions. |
| SQLite, decisions and cache | `parity/state/history/{capture,legacy}.ts`, `parity/state/verify/capture-{versions,operations}.ts`, `parity/capture/decisions.ts`, `parity/cache/seed/capture.ts`, `parity/cache/reverse/verify.ts capture`, `parity/bench/capture.ts` | Pass. |
| Direct, repo and providers | `parity/{direct,repo,providers}/capture.sh` with their documented inputs (`capture` for providers) | Pass, including Direct identity and all three repo vector files. |
| Stages | `parity/stages/capture.sh` for `foundation`, `pack-review` and `verify-filter`; documentation, equivalence, walkthrough, feedback, gate/placement, static parsers, built-in and OSV captures | Pass; all stage JSON files matched byte for byte. |
| Admin and local | `parity/ops/support/capture.sh`, `parity/ops/{admin_files,admin_state}/capture.ts`, `parity/ops/support/proposal-vectors.ts`, `parity/local/capture.ts`, local review preflight and local scan diagnostics | Pass; local review, local cache and scan replay files matched byte for byte. |
| Pull, service, pipeline and TUI | `parity/pull/capture.sh`, PR/Ask/fix-check captures and pull state seed; `parity/service/capture.ts`, fixer vectors and webhook signatures; all five `parity/pipeline/capture.ts` modes; `parity/tui/capture/generate.ts` | Pass, including pipeline streams and TUI NDJSON, JSON, and `history.db`. |
| Mixed runtime and reverse readback | State reverse, wire events, pull reverse, Ask `--rust` (including the abort receipt), providers `verify`, cache `verify`, stages `reverse-state`, decisions readback, and `parity/codex/{mixed-runtime,auth}/run.py` | All 12 commands exited 0, including the Rust exporters. A separate persisted Rust scan readback compared TypeScript rows against SQLite by fingerprint, path, and status and checked that no lease remained. |

### Fixture drift and fixes

- PR review: capture elapsed `duration_ms` as zero, as in the pipeline captures. Refresh the configured timeout diagnostic from `1 s` to `15 s`: the existing fake PR runner sets 15,000 ms. All other PR capture fields, including prompt/task identities and publication payloads, reproduced.
- Pull state seed: `recordSuccessfulPost` uses the wall clock for `prs.updated_at` even when the run timestamps are fixed. Write the fixture's fixed timestamp to that column before copying the DB. The logical SQLite comparison found no other changed column.
- LaunchAgent fixtures: assert that the real Bun executable and TypeScript entry point are exactly the two `ProgramArguments` in the captured plist before replacing those host paths with placeholders. Replace the invoking UID in fake `launchctl` logs. Only those paths and the UID changed in the three install-path fixtures and the uninstall log. Rust still checks its real standalone executable.
- Stages: preserve the existing compact JSON layout for the six object-vector files; the raw pretty-printed captures had the same values. Expose the existing pack and verifier capture modules through the shared launcher, and build the equivalence source input in a disposable directory rather than leaving `source.ts` in the worktree. No stage fixture bytes changed.

### Skills and CLI surface

- `bun run test test/skills-install.test.ts` exited 0 on attempt 1 under a 60-second wall-clock bound: **18 passed, 0 failed, 127 assertions**, 936 ms. The CLI case that previously timed out passed in 740.39 ms. It verifies the required target, rejection of invalid target and forced uninstall, config-independent installation, and clean uninstall. The `admin_files` goldens also reproduce installations for all four targets and forced-uninstall rejection. The earlier timeout was not reproduced. [BASELINE.md](../BASELINE.md) records the skills interruption separately from the full TypeScript suite's failures and attributes it to the outer tool cutoff.
- Compared the TypeScript command declarations and action router (`src/cli/index.ts`) with the Rust CLI declaration, routing and validation (`crates/revu/src/cli/{mod,setup,review,maintenance,presentation}.rs` and `crates/revu/tests/parser_surface.rs`). Recursively compared both binaries' `--help` trees: **48 routes and 278 displayed flag occurrences each**, no missing TypeScript command or flag. The source check includes the global config/version options, generated auth and learner subcommands, repeatable `--distinct` and variadic doctor `--endpoint`. Rust also accepts the unadvertised `webhook status --format` alias. No parser or runtime change was needed.

### Required checks

| Command | Result |
| --- | --- |
| `cargo test -p revu --locked --test golden` | Exit 0; 127 passed, 0 failed, 0 ignored (138.71 s). |
| `cargo test -p revu --locked --test parser_surface` | Exit 0; 7 passed, 0 failed, 0 ignored (2.64 s). |
| `cargo fmt --all -- --check`, protected-path check against `9edfdfb`, and `git diff --check` | Exit 0. |

The first Rust golden run, overlapped with TypeScript captures, ended with six child-deadline failures (121 passed); an isolated rerun passed 127/127 without changing any tests or deadlines. Revu self-review was skipped for the rewrite by owner decision. TypeScript removal, CI and release integration are later cut steps.

## Step 2: keep the default-parallel Rust suite reliable

- Starting HEAD: `a790fd09b58eafb88a18caa36cd4e1c99109479a` on `rust-cut`, clean. The pre-change workspace run passed on this machine; step 1's failures occurred under concurrent workload, not on every run.
- Replaced short fixture deadlines with a shared 60-second hang guard in piped CLI, local/pipeline replay, scan, test Git and PTY harnesses. Production operation deadlines and the assertions that exercise them are unchanged. The piped and PTY fixtures use two runtime workers per child to avoid multiplying thread pools during parallel runs; the test runner's thread count is unchanged. Repositories, state, loopback sockets and PTYs are fixture-owned, so no cross-test lock was added.
- Cancellation waits for model dispatch; held fake responses stay open until cancellation or fixture teardown. State-cache request counts are recorded before the fake replies, so a fast child cannot exit before the request is counted. The historical PR seed handshake uses the owning harness's watchdog rather than an independent shell retry count.
- Scope: test support and one parity shell launcher only; no production code, test assertions, ignore annotations, recorded outputs or shipped assets changed.

### Workspace test receipts

Each run used `cargo test --workspace --locked` from the worktree, with no `RUST_TEST_THREADS` override or `--test-threads` argument. The three runs were consecutive, and stdout, stderr and exit status were captured separately. The 13 existing manual or child-only ignores matched the pre-change run exactly.

| Run | Exit | Passed | Failed | Existing ignores | Golden | Wall time |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 0 | 745 | 0 | 13 | 127/127 | 299 s |
| 2 | 0 | 745 | 0 | 13 | 127/127 | 180 s |
| 3 | 0 | 745 | 0 | 13 | 127/127 | 191 s |

Also passed `cargo fmt --all -- --check`, `cargo clippy --workspace --all-targets --locked -- -D warnings`, `sh -n parity/pipeline/pr-fixcheck.sh`, `git diff --check`, and the shipped-data diff against `9edfdfb73dab85e739a73b6014fbc1b9e6d36574`.

## Step 3: remove TypeScript and switch build tooling

- Starting HEAD: `aaeffdb` on `rust-cut`, clean. Removed the legacy runtime, tests and build inputs, plus 65 TypeScript parity scripts and eight shell/Python launchers that called them. Retained all committed Rust-use fixture files, SQLite seeds, inventories, fakes and replay launchers. Expected outputs are unchanged; two `init` case descriptors now explicitly isolate PATH to enforce their missing-`gh` precondition even on CI images with `gh` installed. Moved the syntax catalog unchanged from `src/tui/` to `crates/revu-tui/assets/syntax/`, alongside the existing query and filename assets. The output and config schemas stay in place.
- `parity/` is no longer a TypeScript capture entry point. [The brief](../BRIEF.md#tests) explains archival reproduction using `9edfdfb` and the capture harness from `aaeffdb`. The manual decisions reverse test is now an always-run, read-only SQL check of the same persisted fields; actual cross-runtime readback evidence remains in step 1.
- `release_smoke` copies the actual Cargo binary out of the checkout, supplies an isolated HOME/XDG/state and a fake non-authenticated `gh`, and checks help, version, init and installed skills. It checks the executable itself for all 52 byte-exact shipped assets, including the prompt README, theme notice and docs-contract prompt previously omitted by the CLI link. The initial smoke run confirmed that missing `gh` reproduces the archived init error; the fixture now supplies only a local fake, without changing CLI behavior or goldens.
- `cutover_inventory` checks tracked paths, all four shipped data directories, 711 retained fixture/schema/asset paths (including dynamically discovered golden cases), CI commands, active build docs and the installer's refusal/linked-worktree behavior. `ci/accept.sh` already uses Bash, Cargo and standard utilities only. CI checks default Cargo features on Ubuntu and macOS with Cargo caching; Dependabot now follows Cargo. ONNX remains opt-in and is not needed by the release smoke.
- GitNexus classified the intentionally removed TypeScript graph as critical (including the old CLI, checker, learning and auth flows); its report caps the symbol list. The primary index did not resolve changed Rust-only symbols. Checked their actual uses and build inputs in this worktree instead; the Rust runtime edits are limited to the catalog path and retaining shipped bytes. The standalone smoke and workspace suite exercise the replacement paths.

### Tooling inventory

| Removed or replaced | Rust cutover decision |
| --- | --- |
| `package.json` `dev` | `cargo run --locked -p revu -- <args>` for development. |
| `package.json` `build` | `cargo build --release --locked -p revu`; one binary, no separate workers or JavaScript packages. |
| `package.json` `smoke:binary`, `smoke:init` | `release_smoke` checks the isolated binary and init; also checks version and shipped bytes. |
| `package.json` `test` | `cargo test --workspace --locked`; `ci/accept.sh` checks focused filters without serializing the suite. |
| `package.json` `typecheck`, `lint` | Rust builds check types; CI and the installed hook run `cargo fmt --all -- --check` and `cargo clippy --workspace --all-targets --locked -- -D warnings`. |
| `scripts/capture-laya-fixtures.ts` | Retired as a manual TypeScript-era fixture producer. Rust checks committed decision vectors and a fake loopback sidecar; do not regenerate fixtures as a build or acceptance step. |
| `scripts/check-openai-codex.ts`, `scripts/check-openai-codex/` | Retired the preparatory G1 SDK checker. Native `revu auth` and guarded `revu doctor` cover ongoing owner duties; offline transport and OAuth contract tests replace SDK checks. No live backend acceptance inferred. |
| `scripts/install-lint-hook.mjs`, `scripts/pre-commit` | Shell installer copies the Rust hook into Git's common hooks directory, atomically refusing unknown hooks and preserving configuration and other hooks. Installation remains explicit. |
| `scripts/lint-hook.test.mjs` | Shell fixture invoked by the Rust inventory test checks refusal, idempotency, shared worktrees, exact Cargo commands and error propagation. |

Rust additions for this step, excluding moved/generated assets and deleted lines: `revu` 7 application / 317 test lines, `revu-engine` 0 / 37, `revu-tui` 1 / 0, `revu-core` 0 / 0 (proposal total 500 application / 650 test lines).

### Required checks

Run locally on macOS arm64 using the pinned Rust toolchain (`1.100.0`) and default features. Each long command recorded stdout, stderr and exit status separately. Hosted CI, ONNX and live provider probes were not run. Revu self-review was skipped for the rewrite by owner decision; the policy remains in `AGENTS.md` for future PRs. The existing shared hook still contains the archived Bun command. Git ran that hook in the primary checkout and accepted the local commit. The replacement hook's Cargo checks were run separately in `rust-cut`; no installed hook or Git configuration was changed.

| Command | Exit | Result |
| --- | ---: | --- |
| `cargo fmt --all -- --check` | 0 | Clean. |
| `cargo clippy --workspace --all-targets --locked -- -D warnings` | 0 | No warnings. |
| `cargo test --workspace --locked` | 0 | 752 passed, 0 failed, 12 pre-existing ignores remain; all 127 goldens passed. |
| `cargo build --release --locked -p revu` | 0 | Built the standalone macOS arm64 binary. |
| `ci/accept.sh release_smoke -p revu --test release_smoke` | 0 | 2 passed. |
| `git diff --quiet 9edfdfb HEAD -- agents prompts themes skills` | 0 | All 52 protected assets unchanged. |

`ci/accept.sh release_smoke -p revu --release --test release_smoke` also passed both tests against the optimized executable. `git diff --check`, the shell syntax checks, and the disposable hook fixture passed.

## Step 4: Rust setup and release documentation

- Starting HEAD: `78b6ef7` on `rust-cut`, clean. Documented Cargo source builds and installation, the four-crate layout, default-feature checks, and opt-in ONNX. Updated the owner-local Codex setup and native OAuth/Responses SSE contract, including the accepted one-time Codex-only cache miss and unchanged API signatures. Notional cost remains separate from real-spend guards.
- Retained the AGENTS.md hard constraints and blocking Rust-binary self-review command for future PRs. The generated GitNexus block and all protected shipped assets were verified unchanged. No runtime, tests, fixtures, or build tooling changed in this step.
- Marked historical source references as archival and linked fixture regeneration from the brief to the pinned TypeScript oracle and pre-removal harness checkpoint.

| Command or check | Exit | Result |
| --- | ---: | --- |
| `ci/accept.sh cutover_inventory -p revu --test cutover` | 0 | 4 passed; 0 failed or ignored. |
| `cargo build --release --locked -p revu` | 0 | Optimized default-feature binary on macOS arm64. |
| `cargo install --path crates/revu --locked` (temporary `--root`, reused `--target-dir target`) | 0 | Temporary installed binary reports `0.1.0`. |
| `cargo fmt --all -- --check` | 0 | Clean. |
| `cargo clippy --workspace --all-targets --locked -- -D warnings` | 0 | No warnings. |
| `cargo test --workspace --locked` | 0 | 752 passed; 0 failed; 12 pre-existing ignores. |
| `ci/accept.sh codex_sse -p revu-engine` | 0 | 12 passed; 0 failed or ignored. |
| Rust CLI help smoke | 0 | Checked 33 documented command routes and their flags without dispatch. |
| `git diff --check` and `git diff --quiet 9edfdfb -- agents prompts themes skills` | 0 | Clean; protected bytes unchanged. |

Cargo checks used pinned Rust `1.100.0`. No hosted CI, optional ONNX build,
provider inference, or OAuth was exercised here. The owner waived this
rewrite's self-review only. The checkpoint stayed local.

## Cutting pass

- Reused the engine’s existing docs-contract prompt constant in the binary and
  the bounded `TestContext::git` helper in the cutover inventory. Both asset
  embedding and inventory assertions are unchanged.
- Folded decision storage readback into the seeded accounting test, removing
  a second database setup and duplicate writes while keeping the independent
  read-only SQLite assertions. The archival TypeScript readback and successful
  skills-install rerun are recorded in step 1; neither requires Bun in Cargo.
- Replaced the missing-`gh` golden shell wrapper with a direct environment
  launch. The same two cases still use an empty fixture PATH and compare the
  committed expectations unchanged.
- GitNexus did not resolve the Rust-only symbols. Worktree searches confirmed
  that only the binary entry point and the named test harnesses use the edited
  paths; there are no changed review-stage or provider execution paths.

Added lines from `5b5cc79c57e7fabcc8feec80a0f42eaa2447aad0` (not net lines):

| Scope | Application | Tests |
| --- | ---: | ---: |
| `revu-core` | 0 | 7 |
| `revu-engine` | 0 | 66 |
| `revu-tui` | 1 | 0 |
| `revu` | 7 | 367 |
| Shared shell test fixtures | 0 | 80 |
| **Total** | **8 / 500** | **520 / 650** |

Test-only Rust support and handwritten golden descriptors and shell fixtures
count as tests. Excluded generated fixture data: `revu` has 711 inventory lines
and 8 PR golden lines; shared `parity/` has 7 captured LaunchAgent lines and one
refreshed binary SQLite seed. The parser catalog was moved byte-for-byte (zero
added lines with rename detection).

| Check (default features, pinned toolchain) | Result |
| --- | --- |
| `cargo fmt --all` and `cargo fmt --all -- --check` | Passed. |
| `cargo test -p revu-engine --locked --test decisions_state` | 1 passed; includes the prior readback assertions. |
| `cargo clippy --workspace --all-targets --locked -- -D warnings` | Passed. |
| `cargo test -p revu --locked --test golden` | 127 passed. |
| `cargo test --workspace --locked` | 751 passed; 0 failed; 12 pre-existing ignores. One fewer test because the two decisions checks now share a case. |
| `cargo build --release --locked -p revu` | Passed. |
| `ci/accept.sh release_smoke -p revu --test release_smoke` | 2 passed; also 2 passed with `--release`. |
| `ci/accept.sh cutover_inventory -p revu --test cutover` | 4 passed. |
| `git diff --check` and protected-data diff against `9edfdfb` | Passed. |
