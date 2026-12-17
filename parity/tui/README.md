# TUI reference capture

The TypeScript oracle is `9edfdfb73dab85e739a73b6014fbc1b9e6d36574`. On the Rust milestone branch the reference files are unchanged relative to that commit. From the repository root:

```sh
git diff --quiet 9edfdfb73dab85e739a73b6014fbc1b9e6d36574 -- src test package.json bun.lock bunfig.toml tsconfig.json scripts agents prompts themes skills
bun parity/tui/capture/generate.ts /path/to/new-capture-directory
```

`generate.ts` creates a child-only HOME, XDG config/data/cache/state directories, temporary directory and database. If `node_modules` is absent, the launcher first runs `bun install --frozen-lockfile` with an isolated install cache; the dependency installation, unlike fixture generation, can require registry access. The capture child makes no network requests. It uses the unchanged TypeScript `JsonEventSink`, `StateDb`, paged TUI reader and reducer, with a deterministic synthetic workload and fixed clock. No real review, parser download, provider or model runs.

- `events.ndjson`: actual wire lines, in emission order; compare bytes without normalization.
- `history.db`: TypeScript-created state exported with `VACUUM INTO` to keep WAL and SHM out of the artifact. Compare logical SQLite contents (for example an immutable read of `.dump`), not storage internals.
- `expected.json`: stored totals and a reducer projection; all 1,005 events remain available in the stream and the database, including the last page. No run IDs, timestamps, costs, counters or order are scrubbed.

The committed fixtures are under `crates/revu/tests/golden/tui/`. Focused Rust replay checks never run Bun and open a fixture-owned copy of the SQLite file.
