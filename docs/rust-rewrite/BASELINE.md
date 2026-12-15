# TypeScript baseline

Commit: `9edfdfb73dab85e739a73b6014fbc1b9e6d36574`.

| Command | Recorded exit code | Recorded duration (s) | Summary |
| --- | ---: | ---: | --- |
| `bun install --frozen-lockfile` | 0 | 0.11 | Passed; checked 204 installs across 240 packages, no changes. |
| `bun run typecheck` | 0 | 0 | Passed; `tsc --noEmit` completed. |
| `bun run lint` | 0 | 1.43 | Passed; Biome checked 614 files with no fixes. Informational schema notice: configuration 2.6.2, CLI 2.6.4. |
| `bun run test` | 1 (incomplete marker) | 0 | Still running at last observation; actual exit code and final duration unknown. |
| `bun run build` | 0 | 0.22 | Passed; bundled 1513 modules and compiled `dist/revu`. |
| `bun run smoke:binary` | 0 | 0 | Passed; `./dist/revu --help >/dev/null` completed. |

## Test failures and single-file reruns

No failing tests were identified because the suite did not finish during observation. No single-file reruns were performed.

> Test command detached as job shell_510820a15aebfa01 and remained running on repeated status checks. No completed test output or exit status was available.

## Installed tools

| Command | Exit code | Output |
| --- | ---: | --- |
| `command -v revu` | 0 | `/Users/matt/.bun/bin/revu` |
| `revu --version` | 0 | `0.1.0` |
| `revu --help` | 0 | `Usage: revu [options] [command]` |
| `command -v cargo` | 0 | `/Users/matt/.cargo/bin/cargo` |
| `cargo --version` | 0 | `cargo 1.100.1 (3acc79c0c 2026-11-05)` |
| `rustup show active-toolchain` | 0 | `1.100.1-aarch64-apple-darwin` (overridden by `RUSTUP_TOOLCHAIN`) |
| `command -v cargo-nextest` | 1 | Not installed or unavailable on PATH. |
