# Rust rewrite engineering brief

The Rust cutover is complete: this checkout builds and tests the Rust binary only.
`9edfdfb73dab85e739a73b6014fbc1b9e6d36574` (origin/main when the rewrite started)
remains the archived TypeScript reference. Check it out in a separate worktree to
regenerate a fixture (see [Tests](#tests)). Parity and acceptance receipts are
recorded in [the cut milestone](milestones/cut.md).

## Sources of truth

- The TypeScript implementation at `9edfdfb73dab85e739a73b6014fbc1b9e6d36574` is the archived reference behaviour and differential oracle. Where any document disagrees with the TypeScript source, the source wins.
- `AGENTS.md` hard constraints and the native transport contract in `openai-subscription.md`.
- `docs/rust-rewrite/PLAN-PROPOSAL.md` defines the milestones, crates and source mapping. The acceptance criteria recorded on the roadmap and passed to each milestone run are authoritative where they differ from the proposal.
- This brief. Files in `docs/rust-rewrite/survey/` are research notes, not requirements.

## Goal

A full feature-parity Rust re-implementation that builds one `revu` binary and is a drop-in replacement for the TypeScript CLI:

- the same commands, flags, help semantics, JSON and NDJSON events, exit codes and stdout/stderr separation;
- the same config files and schema (`~/.config/revu/config.toml` with XDG resolution, `.revu.yaml`, `.coderabbit.yaml` fallback);
- it opens and migrates existing SQLite state databases (`REVU_STATE_PATH`); the archived TypeScript CLI can still open a database the Rust binary has written, as checked before removal;
- identical finding fingerprints, rule_id formats, registry digest, OpenAI-compatible and Anthropic runner signatures, chunk cache keys, Hindsight bank ids (`review::owner__name`), PR markers, and report and comment bytes;
- bundled `agents/`, `prompts/`, `themes/` and `skills/` stay as data files with unchanged bytes and are embedded in the binary, so it runs without the source tree.

## Workspace layout

- Root Cargo workspace: `crates/revu-core`, `crates/revu-engine`, `crates/revu-tui` and `crates/revu` (the binary). Crate purposes and source mapping are in the plan proposal.
- Rust edition 2024. `rust-toolchain.toml` pins the stable toolchain chosen in the base milestone. `Cargo.lock` is committed. `/target` is git-ignored.
- Rust modules mirror the TypeScript layout: `src/runner/direct.ts` becomes `crates/revu-engine/src/runner/direct.rs`, and so on. One Rust module per TypeScript module unless two are trivially small.
- The cut removed the TypeScript implementation, its tests, build tooling and runnable TypeScript parity harnesses from this checkout. `parity/` retains the committed inputs, fixtures and SQLite seeds used by Rust. The shipped `agents/`, `prompts/`, `themes/` and `skills/` remain byte-identical to the archived reference.
- `ci/accept.sh FILTER [CARGO_TEST_ARGS...]` (created in the base milestone) runs `cargo test --locked` with the given arguments (default `--workspace`) and the filter, prints the output, and exits nonzero when cargo fails or when no test matched the filter. Acceptance commands use it so an empty filter can never pass.

## House style

- tokio for async; reqwest with rustls for HTTP; rusqlite with bundled SQLite; serde and serde_json for every wire format (explicit structs or ordered maps where key order is a contract); clap derive for the CLI; thiserror for library errors and anyhow only in the binary crate; toml for config. Other crates as recommended in `docs/rust-rewrite/survey/rust-stack.md`; a different choice needs a one-line reason in the milestone report. Use maintained crates only (not the deprecated serde_yaml).
- Small modules with one responsibility. No plugin system and no speculative abstraction. Use a trait only where the TypeScript code has an interface with a second implementation or a test fake (Runner, VcsProvider, ContextProvider, MemoryProvider, StaticRunner, HTTP transports).
- No unsafe code, except inside dependencies that need FFI.
- Port behaviour, not JavaScript idioms. Where JavaScript semantics leak into a contract (UTF-16 length versus code points versus UTF-8 bytes, JSON number formatting, object key order, sort stability, picomatch glob semantics, ISO date formatting), reproduce them exactly and pin them with vectors captured from the TypeScript code.
- Port existing safety behaviour exactly: path guards, symlink and no-follow checks, sandboxed read tools, immutable fixer write scope, bounded subprocess output with kill and reap, timeouts, cancellation, exactly one terminal event, partial usage accounting, and fail-open optional providers with a visible degraded state.

## Native Codex subscription transport

- Owner-local OpenAI Codex OAuth (PKCE loopback login, token exchange and refresh) and Responses SSE use native Rust HTTP in `revu-engine` inside DirectRunner, without an external transport SDK.
- Keep every trust boundary in `openai-subscription.md` and `AGENTS.md`: credentials only from the host-trusted auth_file (same JSON format and file permissions, so both implementations can share it), SQLite coordination of refresh and admission, no redirects or hidden retries, no implicit paid fallback, configured fallback only and visibly labelled, no agent harness, and no secrets or account ids in logs or signatures.
- Codex route signatures use a revu-owned compatibility revision. This causes one accepted cache miss for Codex routes only. OpenAI-compatible and Anthropic signatures stay byte-identical.
- The Bun worker processes are an implementation detail. Reproduce the isolation the spec requires (credentials never exposed to tools or logs, cancellation, cleanup), not the worker IPC protocol.

## Optional components

- ONNX typed decisions: an opt-in Cargo feature `onnx`, off by default. The default build keeps the TypeScript standalone behaviour: it refuses the ONNX backend with the existing diagnostics and fails open. The HTTP backend and the off mode are always built.
- TUI syntax highlighting: the tui milestone chooses the tree-sitter integration. A language whose grammar cannot be loaded renders as plain text, as the TypeScript code does when a parser is unavailable.
- Supported platforms: macOS and Linux (x86_64 and aarch64). Path validation that rejects Windows-style paths is still ported, because it is input validation.

## Accepted limits (do not build code for these)

- Private Bun worker IPC, Bun packaging internals, dependency-specific diagnostic wording and renderer-internal escape sequences are not reproduced. Revu's own messages, every public or persisted format and terminal interaction are.
- Removed OpenCode and global agent configuration is not reintroduced. Unshipped hosted, wiki-building or companion-PR discovery features are out of scope.
- Offline tests do not establish live Codex entitlement, tool or instruction acceptance, recall or benchmark equivalence. Guarded owner probes are ported but never run in tests or CI.
- No new recovery machinery. Leases, receipts, cursors and compare-and-swap logic are ported as the TypeScript code has them; nothing is added beyond that.
- Reviewer findings about races or crash windows that the TypeScript code also has are recorded as known limits, not fixed, unless the trigger is concrete and the fix is small.

## Tests

- Rust tests pin the behaviour the TypeScript tests pin. They are not line-for-line ports. Name test functions or modules so the milestone acceptance filters (for example `base_identity`, `repo_git`) select them.
- Hermetic: no test reads or writes the real HOME, XDG directories, `~/.config/revu` or the user's state database. Pass config and state paths explicitly through a test context backed by tempfile. When a subprocess needs HOME, XDG_CONFIG_HOME, XDG_DATA_HOME or REVU_STATE_PATH, set them on the child command, never on the test process. No network, no live inference, no OAuth. Git tests use real repositories created in temporary directories.
- Golden parity: the `golden` integration test runs the Rust binary against checked-in stdout, stderr, status, event and file expectations, normalizing only declared nondeterminism (timestamps, durations, temporary paths, run IDs). Cargo uses the committed fixtures and SQLite seeds under `parity/` and `crates/*/tests/`, not the TypeScript capture tools.
- Regenerating a fixture requires checking out `9edfdfb73dab85e739a73b6014fbc1b9e6d36574` in a separate worktree as the TypeScript oracle. The rewrite-specific capture and reverse-check harnesses were added after that ref; recover them from the pre-removal checkpoint `aaeffdb` and run them against the pinned oracle, not the current Rust checkout. See [cut step 1](milestones/cut.md#step-1-final-parity-with-the-typescript-oracle) for capture lanes and normalization decisions.
- Test code at most about 1.5 times application code.

## Size budget

Per milestone, the estimated code and test lines in the plan proposal (about 92,000 application and 80,000 test lines in total; the TypeScript source is about 89,000 lines with 174,000 test lines). Each milestone report gives actual added application and test lines per crate against its budget. Exceeding it is reported with the reason, not hidden.

## Standard checks (every milestone)

1. `cargo fmt --all -- --check`
2. `cargo clippy --workspace --all-targets --locked -- -D warnings`
3. `cargo test --workspace --locked`
4. `git diff --quiet 9edfdfb HEAD -- agents prompts themes skills` (the shipped data is untouched). Before the cut milestone, the same check also covered the TypeScript source and tooling.
5. The milestone's own acceptance commands.

For long validation runs, use a scratch script under `$TMPDIR` to capture
stdout, stderr and exit status separately. Start it in the background when the
shell tool has a short foreground limit and wait for the exit-status file.

## TypeScript baseline

Recorded at `9edfdfb` in `docs/rust-rewrite/BASELINE.md`.
