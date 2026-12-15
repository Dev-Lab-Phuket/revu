# Base parity capture

Run from the repository root against the pinned, unchanged TypeScript reference:

```sh
bun parity/vectors/identity/capture.ts
bun parity/vectors/identity/wire.ts
bun parity/capture/config.ts
bun parity/state/history/capture.ts
bun parity/state/history/legacy.ts
bun parity/capture/golden.ts
```

The CLI runner discovers `case.json` recursively under `crates/revu/tests/golden/`. Each case has `args` (a string array), optional `groups` (acceptance filter names), and optional `normalize` (accepted token: `sandbox`). An optional `input/` directory is copied into an otherwise empty child working directory. The case's `expected/` holds `stdout`, `stderr`, `status` (integer exit code plus LF), and optional `files/` and `home-files/` (complete final working-tree and child HOME/XDG/state files, respectively; absent directories mean no files). `cargo test --locked -p revu --test golden cli_surface` selects that case group; the `golden` test selects the full inventory. Capture is the only step requiring Bun. To exercise a disposable inventory without changing committed expectations, pass its path as the first argument to `golden.ts`. Missing or empty case inventories fail Rust verification.

`normalize: ["sandbox"]` replaces the absolute unique child root with the literal `<sandbox>` in stdout/stderr only; all other streams and final files are compared as raw bytes. Commands are executed without a shell with controlled HOME, XDG, state, temp and local Git settings. Add only deterministic offline cases: do not capture launch failures, timeouts, signals, live inference, OAuth, or network behavior. Keep fixture argument paths relative to the child working directory, with no `..`, home prefixes, or backslashes. The runner rejects symlinks in `input/` and `expected/`. This is not an OS sandbox: use trusted, offline fixture contents and commands only. Review changed expectations before committing.
