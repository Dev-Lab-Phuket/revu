# CLI surface oracle

Regenerate from the workspace root with `bun parity/capture/golden.ts crates/revu/tests/golden/cli_surface`. Run `ci/accept.sh cli_surface -p revu --test golden` to compare against Rust without Bun. See the [capture contract](../../../../../parity/capture/README.md).

- `help/`: root help, short help, implicit `help`, each declared command and nested command. Each leaf help captures its flags and positional usage. `help/status` covers an unknown root command followed by help; the actual status commands are nested under `auth` and `webhook`.
- `version/`: both aliases.
- `errors/`: empty invocations, unknown commands/options, required arguments/options and missing values, extra arguments, global option positions, and post-parse checks. `invalid-pr-number` supplies a read-only config fixture with retention disabled because the reference's pre-action hook otherwise opens SQLite before checking the PR number. `learnings-json-parse` and `learnings-json-validation` capture the parse and action failure envelopes separately.

All artifacts compare byte-for-byte with no normalization. No case expects new working-directory or HOME/XDG/state files; the PR case expects its supplied config file to be unchanged. Rust-only deferred-dispatch errors are tested in `cli_stubs.rs`, not captured here.
