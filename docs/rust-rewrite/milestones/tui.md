# TUI milestone

## Integration step 1 — wiring and compilation

- The binary routes interactive standalone and review commands to the real viewer. Standalone uses validated history plus the attach/follow and dashboard pollers; interactive reviews use the owned live-event lifecycle. Themes, syntax and receipt-driven actions are wired through their on-disk modules. Viewer filtering and rendering use the findings accessor rather than the private state field.
- The all-targets build covers the workspace, including the pre-existing TUI fixtures and tests. No test was removed, ignored or weakened for this step. The full suite and milestone acceptance tests are deferred to subsequent integration steps.

| Check | Exit | Result |
| --- | ---: | --- |
| `cargo check --workspace --all-targets --locked` | 0 | Finished without warnings |
| `cargo clippy --workspace --all-targets --locked -- -D warnings` | 0 | Finished without warnings |
| `cargo fmt --all -- --check` | 0 | No formatting differences |

## Deliberate syntax difference from TypeScript

Rust packages native tree-sitter grammars and highlight queries for the 17 verified grammar/query pairs. All other reference catalog entries render as plain text. Rust does not retrieve grammars at runtime and never reads, writes or rewrites the TypeScript parser cache. This uses the plain-text fallback allowed by the engineering brief.

- **Highlighted:** `c`, `c_sharp`, `cpp`, `elixir`, `go`, `java`, `javascript`, `lua`, `php`, `python`, `ruby`, `rust`, `scala`, `swift`, `tsx` (viewer filetype `typescriptreact`), `typescript`, `zig`.
- **Plain text:** `ada`, `angular`, `arduino`, `asm`, `astro`, `bash`, `bibtex`, `clojure`, `cmake`, `comment`, `commonlisp`, `css`, `csv`, `cuda`, `d`, `dart`, `desktop`, `diff`, `dockerfile`, `dtd`, `editorconfig`, `elisp`, `elm`, `embedded_template`, `erlang`, `fortran`, `gdscript`, `gdshader`, `git_config`, `git_rebase`, `gitattributes`, `gitignore`, `gleam`, `glsl`, `godot_resource`, `graphql`, `groovy`, `haskell`, `hcl`, `html`, `ini`, `json`, `julia`, `just`, `kdl`, `kotlin`, `latex`, `liquid`, `make`, `markdown`, `markdown_inline`, `matlab`, `nginx`, `nim`, `nix`, `objc`, `ocaml`, `ocaml_interface`, `ocaml_type`, `perl`, `powershell`, `prisma`, `proto`, `psv`, `qmljs`, `query`, `r`, `racket`, `razor`, `regex`, `requirements`, `rescript`, `scheme`, `sln`, `solidity`, `sql`, `ssh_config`, `svelte`, `templ`, `terraform`, `toml`, `tsv`, `typst`, `vim`, `vimdoc`, `vue`, `xml`, `yaml`.
