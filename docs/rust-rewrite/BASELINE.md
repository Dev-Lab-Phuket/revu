# TypeScript baseline

Commit: `9edfdfb73dab85e739a73b6014fbc1b9e6d36574`.

| Command | Recorded exit code | Recorded duration (s) | Summary |
| --- | ---: | ---: | --- |
| `bun install --frozen-lockfile` | 0 | 0.11 | Passed; checked 204 installs across 240 packages, no changes. |
| `bun run typecheck` | 0 | 0 | Passed; `tsc --noEmit` completed. |
| `bun run lint` | 0 | 1.43 | Passed; Biome checked 614 files with no fixes. Informational schema notice: configuration 2.6.2, CLI 2.6.4. |
| `bun run test` | 1 | 1398 | 7768 passed, 5 skipped, 6 failed; 7779 tests across 312 files. Rust builds were running concurrently on the same machine. |
| `bun run build` | 0 | 0.22 | Passed; bundled 1513 modules and compiled `dist/revu`. |
| `bun run smoke:binary` | 0 | 0 | Passed; `./dist/revu --help >/dev/null` completed. |

## Test failures

Five tests hit their 5-second timeout:

- `prompt-only fix replies fence literal data and omit whole findings within the byte limit`
- `CLI explicitly selects nested scan learnings while default access stays canonical`
- `listing ignores only atomic temp regular files and bounds total enumeration`
- `posted open overlaps require exact assertions and outcome drift refuses apply`
- `posted accepted overlaps require exact assertions and outcome drift refuses apply`

`phase 3: findings triage > real StateDb adapter undo restores A while B remains selected` failed in 273 ms.

A separate run during the base milestone reported 7775 passed, 5 skipped, and 1 failed. The earlier skills-install timeout was the tool's 120-second limit cutting the run short, not a suite timeout. The TypeScript suite is load-sensitive; these are baseline failures, not Rust regressions.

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
