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
