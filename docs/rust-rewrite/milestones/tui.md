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

The full workspace suite is the next integration step's gate.

## Deliberate syntax difference from TypeScript

Rust packages native tree-sitter grammars and highlight queries for the 17 verified grammar/query pairs. All other reference catalog entries render as plain text. Rust does not retrieve grammars at runtime and never reads, writes or rewrites the TypeScript parser cache. This uses the plain-text fallback allowed by the engineering brief.

- **Highlighted:** `c`, `c_sharp`, `cpp`, `elixir`, `go`, `java`, `javascript`, `lua`, `php`, `python`, `ruby`, `rust`, `scala`, `swift`, `tsx` (viewer filetype `typescriptreact`), `typescript`, `zig`.
- **Plain text:** `ada`, `angular`, `arduino`, `asm`, `astro`, `bash`, `bibtex`, `clojure`, `cmake`, `comment`, `commonlisp`, `css`, `csv`, `cuda`, `d`, `dart`, `desktop`, `diff`, `dockerfile`, `dtd`, `editorconfig`, `elisp`, `elm`, `embedded_template`, `erlang`, `fortran`, `gdscript`, `gdshader`, `git_config`, `git_rebase`, `gitattributes`, `gitignore`, `gleam`, `glsl`, `godot_resource`, `graphql`, `groovy`, `haskell`, `hcl`, `html`, `ini`, `json`, `julia`, `just`, `kdl`, `kotlin`, `latex`, `liquid`, `make`, `markdown`, `markdown_inline`, `matlab`, `nginx`, `nim`, `nix`, `objc`, `ocaml`, `ocaml_interface`, `ocaml_type`, `perl`, `powershell`, `prisma`, `proto`, `psv`, `qmljs`, `query`, `r`, `racket`, `razor`, `regex`, `requirements`, `rescript`, `scheme`, `sln`, `solidity`, `sql`, `ssh_config`, `svelte`, `templ`, `terraform`, `toml`, `tsv`, `typst`, `vim`, `vimdoc`, `vue`, `xml`, `yaml`.
