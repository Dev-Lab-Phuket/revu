# TUI reference capture

The TypeScript oracle is `9edfdfb73dab85e739a73b6014fbc1b9e6d36574`. On the Rust milestone branch the reference files are unchanged relative to that commit. From the repository root:

```sh
git diff --quiet 9edfdfb73dab85e739a73b6014fbc1b9e6d36574 -- src test package.json bun.lock bunfig.toml tsconfig.json scripts agents prompts themes skills
bun parity/tui/capture/generate.ts /path/to/new-capture-directory
```

`generate.ts` creates a child-only HOME, XDG config/data/cache/state directories, temporary directory and database. If `node_modules` is absent, the launcher first runs `bun install --frozen-lockfile` with an isolated install cache; the dependency installation, unlike fixture generation, can require registry access. The replay capture uses the unchanged TypeScript `JsonEventSink`, `StateDb`, paged TUI reader and reducer, with a deterministic workload and fixed clock. The terminal capture uses a loopback model on an ephemeral port and fake `gh`, editor and clipboard executables. No live inference, provider access, or parser downloads run.

- `events.ndjson`: actual wire lines, in emission order; compare bytes without normalization.
- `history.db`: TypeScript-created state exported with `VACUUM INTO` to keep WAL and SHM out of the artifact. Compare logical SQLite contents (for example an immutable read of `.dump`), not storage internals.
- `expected.json`: stored totals and a reducer projection; all 1,005 events remain available in the stream and the database, including the last page. No run IDs, timestamps, costs, counters or order are scrubbed.

- `terminal.json`: non-TTY CLI exit and diagnostic (excluding Bun's exception framing), attach and replay exits using the TypeScript run/app boundary, stored exit-case event envelopes, selected-finding Ask result and request count, editor and clipboard effects, and Unicode/layout/theme vectors. Only fixture-local or presentation-layer values are normalized: temporary paths, comparison SHA placeholders and Bun exception framing. PTY tests check Rust terminal cells and restoration, not renderer-internal escape-byte parity.

The committed fixtures are under `crates/revu/tests/golden/tui/`. Focused Rust checks never run Bun and open only fixture-owned copies of the SQLite file.

The styled-cell contracts in `tui_reference` and `tui_viewer` additionally port the semantic expectations in the pinned reference's `src/tui/{dashboard,findings,progress,theme}.ts`, mounted excerpt renderer in `src/tui/app.ts`, and `test/tui-render.test.ts`. They install an explicit resolved theme and compare actual cell colors and modifiers (not just symbols), including selection, semantic status/severity, syntax, and full-width finding surfaces. The PTY fixture also decodes cursor addressing and SGR under Ghostty truecolor, ANSI256 and NO_COLOR. These assertions complement the existing TypeScript-generated vectors; no fixture is generated from Rust output.
