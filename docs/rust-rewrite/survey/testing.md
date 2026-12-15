# Rust rewrite: test and parity survey

## Existing contracts and layout

- `test/` is a broad Bun test suite covering CLI, state, providers, stages, TUI, auth and process integration; focused examples include `test/filter.test.ts`, `test/config.test.ts`, `test/state-isolation.test.ts`, `test/cli-webhook.test.ts`, and `test/phase4a.test.ts` (paths; see individual files).
- `bunfig.toml:1-2` registers `test/preload.ts` for tests. `package.json:39-41` defines acceptance as `bun test --parallel=1 --max-concurrency=1`, typecheck and lint scripts.
- `test/preload.ts:6-14` creates a fresh temp sandbox before test imports and sets `HOME`, `XDG_CONFIG_HOME`, `REVU_STATE_PATH`, and `TMPDIR` inside it. Lines 41-52 validate those values at teardown; lines 55-63 remove only this preload's sandbox. This is not an OS-level filesystem interceptor.
- `test/helpers/isolation.ts:34-53` resets those variables on child envs and checks explicit resources stay in the sandbox; lines 55-88 own and dispose a single child process and directory. `test/ISOLATION.md:7-38` states boundaries and limitations: arbitrary raw filesystem/SQLite operations and manually spawned children can bypass helpers; ambient production DB deltas are not attribution evidence.
- `test/fixtures/` mixes synthetic data and helper modules. Relevant deterministic candidates include `test/fixtures/local-cache.diff`, `test/fixtures/duplicate-review-findings/` (cases, synthetic comments and source samples), `test/fixtures/github-review-thread-schema.json`, and `test/fixtures/tui/stream.jsonl`. Most `codex-*` fixtures are test doubles/helpers, not review inputs. `test/fixtures/bench/PROVENANCE.md` gives synthetic benchmark provenance.
- Runner mocking is dependency injection: tests construct `Runner`-typed objects and fakes (examples: `test/command-host-lease.test.ts:45`, `test/admitted-runner.test.ts:8`, `test/phase4a.test.ts:78`). This matches `AGENTS.md:14-15,90-94`: preserve the `Runner` boundary and stage `Finding[]` contracts.
- Subprocess and Git coverage exists across suites; examples include `test/bench-cli.test.ts:243` (git subprocess), `test/state-isolation.test.ts:147` (isolated child), `test/cli-webhook.test.ts:28` (CLI child), and `test/phase4a.test.ts:865` (git). Test fixtures that exercise Git should be real temporary Git checkouts, not bare directories (project test conventions in session context).
- CI is currently one workflow, `.github/workflows/lint.yml`. Lines 10-23 run lint; lines 25-53 run acceptance with live probe variables disabled, install Bun/Node dependencies, then test, typecheck, build and smoke checks. It does not yet configure Rust.
- Security/parity requirements: `AGENTS.md:53-61` prohibits test/CI live inference or OAuth, preserves tool and runtime trust boundaries, and requires telemetry/CLI event/exit-code contracts. Lines 73-76 require test sandboxing and injected or temporary DB state. Lines 80-85 define supported Bun acceptance and lint/typecheck expectations. `src/cli/index.ts` is the CLI entrypoint; exact events and codes should be treated as contracts, not normalized away.

## (a) Proposed Rust harness

- Give every test process a unique `tempfile` root before constructing config/state. Set `HOME`, `XDG_CONFIG_HOME`, `REVU_STATE_PATH` (absolute path beneath root), and `TMPDIR` (or platform temp equivalent) to owned locations. Remove only that root on teardown.
- Construct an explicit `TestContext` with root/config/state paths and injected dependencies. State tests use a temporary DB or injected state object. Do not use the real user's home/config/state or engine directory, even when tests appear read-only.
- Make subprocess tests pass an explicit sanitized environment and owned cwd; assert the four paths are within the test root. Child cleanup must own only that process and directory. Add sentinel tests proving a rejected path does not alter sentinel DB/WAL/SHM files. These are test-resource guards, not claims of an OS sandbox.
- Ensure network and inference are impossible by default: inject fake `Runner`, VCS, memory and context providers; use offline fixture transports; set live switches to disabled; provide no user credentials; and make unexpected network/provider execution fail the test. OAuth/auth tests use synthetic credentials and fixture workers only. CI must never invoke inference or login.
- Split tests into pure unit tests, hermetic subprocess/CLI integration tests, and explicitly opt-in live tests excluded from default `cargo test` and CI. No test should silently select a host configuration or paid endpoint.

## (b) Differential golden harness

Run each approved case in a fresh equivalent fixture checkout and isolated HOME/config/state/temp root. Invoke `bun run src/cli/index.ts ...` and the Rust executable with the same arguments, stdin and sanitized environment. Capture stdout bytes, stderr bytes, exit code, and a sorted manifest plus contents/hashes of files written under the owned root. Normalize only declared nondeterminism (for example temp root prefixes); do not erase event ordering, output wording, status codes or file differences. Keep expected golden files reviewed and versioned; record command, fixture, env allowlist and normalization rules per case. Neither side gets network access or real credentials.

Suitable deterministic command families, subject to confirming each exact CLI option/output contract before adding a golden:

- `--help` and `--version`: no external providers or state writes expected; confirm exact invocation support in `src/cli/index.ts`.
- Config validation/check paths using a synthetic config and missing/invalid endpoint/model values; no inference. Use `test/config.test.ts` as existing behavior reference.
- `init` against a temporary HOME/repo, limited to deterministic generated files and no interactive confirmation. `test/init.test.ts` covers init contracts; `AGENTS.md:28` constrains generated init behavior.
- Local deterministic commands that consume supplied synthetic input, such as scan/check or summary/report rendering, only where arguments let fixtures fully replace Git/provider/model access. `test/fixtures/local-cache.diff` and `test/fixtures/duplicate-review-findings/` are fixture candidates, but repository does not establish a current end-to-end CLI fixture invocation here; verify before treating as ready-made goldens.
- Pure format/schema commands if present in the CLI: test with literal inputs and compare stdout, stderr and status. Do not include PR review, auth/login, doctor model probes, poll/webhook network paths, or any command requiring GitHub/model credentials unless every external boundary is replaced with a deterministic fake.

Do not assume output equivalence for timestamps, random IDs, platform paths, or SQLite binary bytes. Prefer comparing stable logical DB exports for state-writing cases; the exact export mechanism is not established by this survey.

## (c) CI proposal

- Add a Rust job (or extend `.github/workflows/lint.yml`) with a pinned stable toolchain and cache keyed by `Cargo.lock`/toolchain. Run `cargo fmt --all -- --check`, `cargo clippy --workspace --all-targets --all-features -- -D warnings`, then `cargo test --workspace --locked`.
- Run Rust checks in a clean CI home and provide unique temporary `HOME`, XDG config, state path and temp directory; disable live inference/OAuth and fail closed if tests attempt network. Do not expose repository/user secrets to tests.
- Keep existing Bun acceptance job and its live switches disabled (`.github/workflows/lint.yml:29-35`); Rust parity is additive until Rust is authoritative. Add differential goldens after fixtures are deterministic and the Rust executable is built, with both CLIs run offline in isolated roots.
- Preserve job separation and report exact commands/results. Rust formatting/lint/tests do not replace Bun acceptance or the repo's required revu self-review gate.

## Not established by this survey

- No Rust test harness or Cargo CI job was inspected/identified in the current workflow listing; this file is a proposal, not evidence that either exists.
- This survey does not claim every existing test is network-free; tests explicitly named `*-live*` and host integrations require individual review. CI sets documented live switches off, but that is not a substitute for a Rust-side network-denial mechanism.
- A complete, deterministic CLI golden command matrix and stable state-file comparison format cannot be inferred from fixture names alone; confirm command behavior and written-file contracts from implementation before freezing goldens.
