# TUI milestone

## Integration step 1 — wiring and compilation

- The binary routes interactive standalone and review commands to the real viewer. Standalone uses validated history plus the attach/follow and dashboard pollers; interactive reviews use the owned live-event lifecycle. Themes, syntax and receipt-driven actions are wired through their on-disk modules. Viewer filtering and rendering use the findings accessor rather than the private state field.
- The all-targets build covers the workspace, including the pre-existing TUI fixtures and tests. No test was removed, ignored or weakened for this step. The full suite and milestone acceptance tests are deferred to subsequent integration steps.

| Check | Exit | Result |
| --- | ---: | --- |
| `cargo check --workspace --all-targets --locked` | 0 | Finished without warnings |
| `cargo clippy --workspace --all-targets --locked -- -D warnings` | 0 | Finished without warnings |
| `cargo fmt --all -- --check` | 0 | No formatting differences |

## Integration step 2 — acceptance coverage

The golden registry keeps the existing `tui_support` and `tui_viewer` declarations and adds `tui_reference` on its own line. The standalone TTY refusal moved out of the stub suite: the golden case checks its exit code and both streams against the TypeScript CLI diagnostic, then verifies three real PTY sessions restore their terminal. Service stub coverage is unchanged.

| Acceptance filter | TypeScript source (plan §14) | What the filter exercises |
| --- | --- | --- |
| `tui_replay` | `src/tui/events.ts:46–168`; `src/cli/tui.ts:200–262,738–851,1009–1134`; `src/cli/index.ts:173–233,314–325` | Validated paged history and exact NDJSON order; stored and live reducer projections, stage state, review/verifier counts and terminal totals; attach/follow and dashboard polling; attached vs. stored replay exits (0/1/2/130), timeouts and ambiguity; owned local/PR review dispatch and cancellation draining to one final event. |
| `tui_actions` | `src/tui/actions.ts:2–63`; `src/tui/app.ts:146–223,334–376`; `src/cli/tui-rerun.ts:22–231`; `src/cli/tui-triage.ts:31–384`; `src/cli/tui-system-actions.ts:44–196`; `src/cli/index.ts:199–214`; selected Ask in `src/cli/tui-ask.ts:23–125` | Typed receipts, stale/pending action handling and no optimistic mutation; guarded rerun over the recorded comparison and review replay; scoped Ask against the selected stored PR/finding using a fake endpoint; learning promotion, triage conflict and session undo; editor argv/recorded excerpt, clipboard bytes/fallback and path guards; pre-dispatch cancellation with no run or requests. |
| `tui_render` | `src/tui/keys.ts:12–34`; `src/tui/view.ts:60–104`; `src/tui/findings-layout.ts:2–36`; `src/tui/theme.ts:14–70,72–230,569–641`; `src/cli/tui-theme.ts:96–125`; `src/tui/parser-cache.ts:37–109`; `src/tui/parsers.ts:1–76`; `src/cli/index.ts:173–181` | Headless cells, navigation and focus, stacked/split layout and Unicode wrapping; theme names, contrast, layer precedence and confirm-only persistence; embedded assets and query integrity, real highlighting and plain-text fallback, and an unchanged legacy cache sentinel; TTY refusal and PTY restoration on repeated exits, Ctrl-C and history errors. |

`parity/tui/capture/generate.ts` was run on the unchanged reference. The earlier NDJSON, totals and SQLite fixture reproduced; `terminal.json` adds deterministic CLI, action and render observations. The capture child owns HOME/XDG/state and uses an ephemeral loopback model, fake provider, editor and clipboard. Rust tests consume committed fixtures without Bun, real accounts, or network access beyond the owned fake endpoint. PTY tests compare terminal attributes and visible behaviour, not escape-byte identity between renderers.

| Check | Exit | Result |
| --- | ---: | --- |
| `ci/accept.sh tui_replay` | 0 | 24 passed |
| `ci/accept.sh tui_actions` | 0 | 21 passed |
| `ci/accept.sh tui_render` | 0 | 23 passed |
| `cargo fmt --all -- --check` | 0 | No formatting differences |
| `cargo clippy --workspace --all-targets --locked -- -D warnings` | 0 | No warnings |

## Integration step 3 — audit

- **Receipts and paid actions:** `src/tui/app.ts` and `src/cli/tui-{ask,rerun,triage,learnings}.ts` are the reference. Rust refreshes triage and learnings on committed receipts and opens a rerun only after the recorded review succeeds. Rerun still requires confirmation and uses the deep profile, normal plan/cost guards, and PR dry-run without posting or force; Ask still uses the guarded read-only service with the stored PR and bounded selected finding. Offline model fixtures check zero dispatch on refusal and cancellation.
- **Editor and clipboard:** `src/cli/tui-system-actions.ts` and the adapters in `src/cli/tui.ts` use fixed argv, checked repository paths, recorded source, and atomic fallback. Rust now also strips all configured endpoint credential variables from both subprocess environments, including names without a secret-like suffix. The clipboard worker bounds both the stdin transfer and child exit; cancellation reaps the blocked child without launching the next helper or publishing a fallback. Tests cover exact argv and prompt bytes, credential exclusion, symlink rejection, and cancellation with a full pipe.
- **TTY and PTY:** Termios snapshots check restoration on repeated quit, Ctrl-C, and a corrupt history error. Earlier PTY logs showed both a cursor-position query after editor resume and live sessions timing out after the quit or interrupt byte was sent. The existing renderer rebuild avoids the cursor query; the fixture now asserts it never occurs. Interactive polling uses a positive, bounded input turn. Successful owned-review fixtures wait for the terminal frame **and** the completed row before quitting, rather than using the row as a proxy for terminal delivery. Repository discovery and action lookup use a bounded 10-second Git deadline so a loaded host does not incorrectly drop a valid checkout after one second.
- **Full-suite failure:** The unchanged step-2 checkpoint had 670 passes and 13 existing ignores. A subsequent full run failed `local_state_cache_cold_warm_fresh_and_disabled_match_typescript` at the generic 5-second fixture watchdog, shorter than its 10-second review task limit. Like the other local review goldens, this fixture now uses a 30-second outer watchdog and reports the sample on failure. PTY integration had the same mismatch: a whole review was capped at eight seconds despite a 10–15-second task timeout, and multi-command Git setup could exhaust a single command's five-second allowance. The fixture setup/watchdog is now bounded at 30 seconds without changing the model, run, terminal, or state assertions.
- **Attach and duplicates:** The timeout remains a whole number from 1 to 3,600 seconds (default 120), matching `src/cli/index.ts`. History is checked for contiguous positions and terminal order before a follow batch reaches the renderer. Task, finding, and retry duplicates do not add counts; a redelivered stage start cannot overwrite a completion. Finding callbacks accept an identical stored redelivery but still reject conflicting events for the same finding.
- **Scope:** TypeScript remains untouched. The performance bar is TypeScript parity only; accessibility, localization, and compliance stay at TypeScript keyboard, focus, layout, contrast, and Unicode-cell parity. No external benchmark or compliance certification is claimed. No extra report or handoff file remained in the checkout.

Rust lines added since `43601e2` (test modules under `src/` counted as tests; generated fixtures, assets, parity capture, manifests, and deleted lines excluded):

| Crate | Application | Tests |
| --- | ---: | ---: |
| `revu-core` | 0 | 0 |
| `revu-engine` | 436 | 0 |
| `revu-tui` | 3,160 | 395 |
| `revu` | 4,533 | 4,287 |
| **Total / proposal budget** | **8,129 / 9,800** | **4,682 / 8,800** |

Final receipts from the real milestone worktree:

| Check | Exit | Result |
| --- | ---: | --- |
| `cargo fmt --all -- --check` | 0 | No formatting differences |
| `cargo clippy --workspace --all-targets --locked -- -D warnings` | 0 | No warnings |
| `cargo test --workspace --locked` | 0 | 671 passed, 13 existing ignores |
| `ci/accept.sh tui_replay` | 0 | 24 passed |
| `ci/accept.sh tui_actions` | 0 | 22 passed |
| `ci/accept.sh tui_render` | 0 | 23 passed |
| `git diff --quiet 9edfdfb HEAD -- src test package.json bun.lock bunfig.toml tsconfig.json biome.json .github/workflows/lint.yml scripts agents prompts themes skills` | 0 | TypeScript reference unchanged |

GitNexus detected the changed files but has no symbols for this worktree's Rust TUI additions. The worktree call sites show that the changes are limited to the terminal poller used by attach, owned/live, standalone, and modals; the viewer reducer; TUI action dispatch and repository discovery; and the affected Rust fixtures. No CI, schema, or model-runner changes were made in step 3.

## Known limits (shared with TypeScript)

- A review can persist a completed run row before appending its terminal event. A partial history with no terminal envelope is not a completed review; neither TUI invents a terminal event or repairs an interrupted writer. See `src/cli/tui.ts` run subscription and the stored-history fixtures.
- An already-started dashboard doctor check can outlive the UI; quit drops late results rather than waiting for or rerunning that work (`src/cli/tui.ts`, `runTuiCommand`).
- An external editor remains an owner-selected executable with terminal control while it runs. Canonical path checks do not provide an OS sandbox or eliminate every race between path validation and the editor opening a file (`src/cli/tui-system-actions.ts`).

## Deliberate syntax difference from TypeScript

Rust packages native tree-sitter grammars and highlight queries for the 17 verified grammar/query pairs. All other reference catalog entries render as plain text. Rust does not retrieve grammars at runtime and never reads, writes or rewrites the TypeScript parser cache. This uses the plain-text fallback allowed by the engineering brief.

- **Highlighted:** `c`, `c_sharp`, `cpp`, `elixir`, `go`, `java`, `javascript`, `lua`, `php`, `python`, `ruby`, `rust`, `scala`, `swift`, `tsx` (viewer filetype `typescriptreact`), `typescript`, `zig`.
- **Plain text:** `ada`, `angular`, `arduino`, `asm`, `astro`, `bash`, `bibtex`, `clojure`, `cmake`, `comment`, `commonlisp`, `css`, `csv`, `cuda`, `d`, `dart`, `desktop`, `diff`, `dockerfile`, `dtd`, `editorconfig`, `elisp`, `elm`, `embedded_template`, `erlang`, `fortran`, `gdscript`, `gdshader`, `git_config`, `git_rebase`, `gitattributes`, `gitignore`, `gleam`, `glsl`, `godot_resource`, `graphql`, `groovy`, `haskell`, `hcl`, `html`, `ini`, `json`, `julia`, `just`, `kdl`, `kotlin`, `latex`, `liquid`, `make`, `markdown`, `markdown_inline`, `matlab`, `nginx`, `nim`, `nix`, `objc`, `ocaml`, `ocaml_interface`, `ocaml_type`, `perl`, `powershell`, `prisma`, `proto`, `psv`, `qmljs`, `query`, `r`, `racket`, `razor`, `regex`, `requirements`, `rescript`, `scheme`, `sln`, `solidity`, `sql`, `ssh_config`, `svelte`, `templ`, `terraform`, `toml`, `tsv`, `typst`, `vim`, `vimdoc`, `vue`, `xml`, `yaml`.

## Cutting pass

- Removed the unused action scheduler and proposal model, the custom reducer and shortcut traits, and the viewer suspension flag. Modal actions still run one at a time; editor handoff pauses the event loop and restores the terminal before redraw.
- Learning promotion now passes the engine's exact preview through confirmation without a second preview state or unused multi-store support. Triage keeps the existing recovery call, persisted revision check, typed receipts, and session undo without an adapter lock or revision cache.
- Removed the Rust-only 64 MiB aggregate history cap and the extra empty-history recheck; the reference's per-read event count, per-record validation, and attach terminal-event handling remain. The viewer reuses the engine's stored event envelope and shares one display-line wrapper.
- Clipboard fallback uses the existing UUID generator instead of a temporary-name retry loop and retains no-follow checks, ownership checks, atomic rename, and failed-write cleanup. Theme publication retains the snapshot comparison and atomic write, without a Rust-only check of the replaced file's writable bit.
- Removed tests of deleted machinery and a redundant gap test; sequence-gap coverage still crosses 1,000 records. Picker failure still verifies rollback and a fresh preview, now using a layout the TypeScript writer rejects.

Added lines since `43601e2` (including hand-written fixture lines as tests; excluding generated data and runtime syntax assets):

| Crate | Application | Tests | Excluded data |
| --- | ---: | ---: | --- |
| `revu-core` | 0 | 0 | — |
| `revu-engine` | 436 | 0 | — |
| `revu-tui` | 2,972 | 355 | 647 derived catalog lines; 233 vendored C# query/license lines |
| `revu` | 4,251 | 4,254 | 1,433 generated text lines; 671,744-byte SQLite fixture |
| **Total / budget** | **7,659 / 9,800** | **4,609 / 8,800** | |

GitNexus did not resolve the branch-only Rust symbols; direct call-site checks confined the cuts to TUI dispatch, appearance, replay/follow, and action adapters. No engine, state schema, or TypeScript files changed in this pass.

| Check | Exit | Result |
| --- | ---: | --- |
| `cargo fmt --all` and `cargo fmt --all -- --check` | 0 | Formatted; no differences |
| `cargo clippy --workspace --all-targets --locked -- -D warnings` | 0 | No warnings |
| `cargo test --workspace --locked` | 0 | 668 passed, 13 existing ignores |
| `ci/accept.sh tui_replay` | 0 | 22 passed |
| `ci/accept.sh tui_actions` | 0 | 21 passed |
| `ci/accept.sh tui_render` | 0 | 23 passed |
| `git diff --quiet 9edfdfb HEAD -- src test package.json bun.lock bunfig.toml tsconfig.json biome.json .github/workflows/lint.yml scripts agents prompts themes skills` | 0 | Reference unchanged |
| `git diff --check` | 0 | No whitespace errors |

The final test commands ran with `RUST_TEST_THREADS=4` after default-concurrency attempts hit fixture child deadlines under shared host load. No timeout or test assertion was relaxed.
