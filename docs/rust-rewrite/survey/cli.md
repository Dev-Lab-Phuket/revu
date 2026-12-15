# CLI area survey

Read-only survey of `src/cli` on `rust-rewrite`; counts/line references reflect this checkout. No tests/builds run.

## 1. Module inventory

Line counts are `wc -l`; exported symbols listed by module family to keep this inventory compact. Router is `src/cli/index.ts`.

| File | Lines | Responsibility / key exports |
|---|---:|---|
| admitted-runner.ts | 107 | Guarded runner and daily-budget adapters: `admitDailyBudget`, `admittedRunner`, `guardedRunner`, `dailyBudgetRunner` (5,24,63,88). |
| ask.ts | 176 | Ask CLI lifecycle and renderers: `runAskCommand`, `askJson`, `writeAsk` (47,74,100). |
| auth.ts | 274 | Owner-local Codex auth/status: `runAuthCommand`, auth helpers (22-117). |
| bench.ts | 238 | Benchmark record/score commands (29,51). |
| command-host.ts | 458 | Trusted PR command host and dispatch setup: `buildCommandHost` (48). |
| database-maintenance.ts | 74 | Database maintenance/prune wiring (5,38). |
| decisions.ts | 130 | Decision setup/export commands (10-77). |
| doctor.ts | 1195 | Diagnostics and health checks: `runDoctor`, endpoint checks (114,164,292). |
| feedback.ts | 130 | Feedback command wiring: `runFeedbackCommand` (33). |
| finding-equivalence.ts | 358 | Coordinate duplicate finding equivalence and accounting (26-268). |
| index.ts | 1298 | Commander command registration, dispatch and top-level errors (68 onward). |
| init.ts | 346 | User/repo initialization and rendering (34,175,195). |
| launchd.ts | 103 | macOS launch-agent install/remove and plist (7-80). |
| learning-context.ts | 50 | Local learning context resolution (19). |
| learning-proposal.ts | 247 | Proposal schema, parse/read/apply local learning (12-174). |
| learnings.ts | 461 | Learning list/edit/remove/promote/conflict flows (33-239). |
| local-cache-common.ts | 28 | Cache task identity, abort and run-id helpers (3-18). |
| local-cache-fresh.ts | 541 | Fresh cache group construction (52). |
| local-cache.ts | 1376 | Local cache planning, verification, persistence and signature (160-900). |
| local-learnings.ts | 62 | Legacy local learning compatibility (8). |
| local-repo.ts | 50 | Per-repository local review paths (6). |
| local.ts | 3682 | Local/branch/staged review orchestration (173-225); repo key (3487). |
| missed-finding-records.ts | 267 | Missed-finding records persistence/list/apply (112,242). |
| missed-finding.ts | 533 | Missed-finding schema, digest, proposal and evidence (100-219,466). |
| poll.ts | 762 | Poll loop/once, diagnostics and scheduled PR work (24-735). |
| pr.ts | 4185 | PR review orchestration, posting, event selection (158-241,3962). |
| prune.ts | 117 | Temporary worktree pruning (22-49). |
| rules-migrate-command.ts | 74 | Interactive migration command wrapper (15,25). |
| rules-migrate.ts | 1202 | Migration plan/manifest, validation and transaction (19-293). |
| run-completion.ts | 26 | Run-stage completion aggregation (6). |
| runs-inspect.ts | 288 | Stored run inspection/replay (37). |
| runs.ts | 260 | Run listing/reporting (4). |
| scan.ts | 204 | Scan command orchestration and persistence options (19,49). |
| skills.ts | 205 | Install/uninstall bundled CLI skills (10,138). |
| static-resync.ts | 85 | Poll-time static summary refresh (15,19). |
| tui-ask.ts | 126 | TUI ask callbacks (11,22). |
| tui-learnings.ts | 81 | TUI learning callbacks (9,35). |
| tui-rerun.ts | 231 | TUI deep rerun callbacks (22,46,50). |
| tui-system-actions.ts | 196 | Editor/fix-prompt system actions (7,44,67). |
| tui-theme.ts | 374 | TUI theme selection, diagnostics and persistence (21,28,65,84). |
| tui-triage.ts | 384 | Triage callbacks/state bridge (31,58,74). |
| tui.ts | 1134 | TUI lifecycle, replay, live subscriptions and review adapters (36,47,848,1009). |
| webhook-options.ts | 36 | Webhook mode/listen validation (3-33). |
| webhook-retry.ts | 42 | Retry command (4). |
| webhook.ts | 373 | Webhook service/status command (15,137,283,308,313). |

## 2. External contracts (highest-priority subset)

Full contracts must be extracted from the cited definitions; classifications below say whether exact reproduction is required.

1. CLI surface: `src/cli/index.ts:68-1211` registers commands/subcommands and flags; examples include `pr`, `branch`, `staged`, `commit`, `scan`, `auth`, `init`, `tui`, `poll`, `doctor`, `webhook`, `learnings`, `runs`, `bench`, and `cache`. Exact command/flag spelling and value semantics.
2. Output protocol event enum and format names: `src/output/protocol.ts:42-58`; variants/payloads begin `:257`, `finding.added` at `:329`, terminal completed at `:349`; validation at `:680-819`. Exact event names/field values; payload semantics and ordering.
3. Exit status is assigned in router branches (`src/cli/index.ts:105-166,196-247,324-438,498-559,661-837,1052-1235`); failures often map to 1 and command results propagate. Value-for-value per command; do not infer a universal mapping.
4. State DB is externalized to `src/state/db.ts`; CLI directly uses `StateDb` (e.g. `src/cli/index.ts:22`, `src/cli/pr.ts:131`, `src/cli/local.ts:126`). Tables include `chunk_results` (`src/state/db.ts:132`) and core `prs`, `findings`, `runs` (`:4397-4399`). Exact schema/migrations delegated to state-area survey.
5. PR/local orchestration public option/result interfaces: `src/cli/pr.ts:158-235`; `src/cli/local.ts:173-224`. Semantic behavior, exact field names/types.
6. Launchd identity and filesystem output: `src/cli/launchd.ts:7-63`; label `com.revu.poll`, plist path/log dir functions, generated plist and executable args. Exact label/paths/format; semantic runtime setup.
7. Repo/user initialization files and safety behavior: `src/cli/init.ts:34-194`; minimal repo config `.revu.yaml` and user config output. File paths and serialized config exact; confirmation/safety behavior semantic.
8. Auth storage and owner-local restrictions: `src/cli/auth.ts:22-117`; credentials use Codex auth modules and configured auth file. Exact accepted command values/path behavior; secret contents must remain private.
9. Learning proposal JSON schema and bound: `src/cli/learning-proposal.ts:12-70`, max 64 KiB; missed proposal schema/digest in `src/cli/missed-finding.ts:1-134`. Exact schemas and digest inputs; inspect functions for complete canonicalization before port.
10. Migration manifest format/path: `src/cli/rules-migrate.ts:19-77,239-293`; manifest path `.revu/rules-migrate-v1.json`. Exact schema/path and migration state transitions.
11. Runtime env reads: `CI`, `REVU_LIVE_OPENAI_CODEX`, `CONTEXT7_API_KEY`, `HOME`, `PATH`, `USER` at `src/cli/auth.ts:134`, `doctor.ts:345-346,740`, `init.ts:176`, `launchd.ts:56`, `local.ts:2322`, `missed-finding.ts:144`, `pr.ts:686`, `tui.ts:475`. Value semantics; sanitized child env boundary also matters.
12. Runtime-loaded prompt/registry files are mostly owned outside CLI; CLI explicitly imports learning conflict prompt and bundled skill markdown (`src/cli/learnings.ts:6`, `skills.ts:6-8`). Exact bytes/content required where included in prompt/install output.

## 3. npm packages and Bun built-ins

| Dependency/use | Source evidence | Suggested Rust equivalent |
|---|---|---|
| `commander` command parser | `src/cli/index.ts:8` | `clap` |
| `smol-toml` TOML parse | `src/cli/init.ts:4` | `toml` |
| `yaml` / `YAML` serialize/parse | `src/cli/pr.ts:3`, `src/cli/learnings.ts:4`, `src/cli/rules-migrate.ts:6` | `serde_yaml` |
| `zod` schemas/validation | `src/cli/learning-proposal.ts:4`, `learnings.ts:5`, `missed-finding-records.ts:3`, `missed-finding.ts:2` | `serde` plus explicit validators / `validator` |
| `picomatch` path globs | `src/cli/doctor.ts:5`, `rules-migrate.ts:5` | `globset` |
| Node built-ins: crypto/fs/os/path/readline/net/stream | e.g. `index.ts:4-7`; see imports across modules | Rust stdlib, `sha2`, `uuid`, `tokio`, `rustix` as needed |
| `Bun.spawn` subprocesses and piped streams | e.g. `doctor.ts:1023,1148`, `poll.ts:304`, `init.ts:339` | `tokio::process` |
| `Bun.file` | `pr.ts:4126` | `tokio::fs` |
| `Bun.main` | `launchd.ts:18` | `std::env::current_exe` plus explicit main path |
| `bun:sqlite` | `tui-theme.ts:1` | `rusqlite` or `sqlx` |

No full npm dependency inventory is asserted here; table is packages directly imported by CLI modules.

## 4. Cross-area dependencies

- `src/cli` imports `src/ask`, `bench`, `child-env`, `config`, `context`, `cost`, `documentation`, `feedback`, `fix`, `input`, `memory`, `output`, `path`, `profile`, `providers`, `rules`, `runner`, `scan`, `stages`, `state`, `tools`, `tui`, `types`, `vcs`, `webhook` (see import lines in inventory modules; e.g. `index.ts:10-60`, `pr.ts:4-156`). Internal details intentionally not surveyed.
- Other source directories importing CLI: `src/cli` imports its own sibling modules extensively; cross-area reverse-importers were not exhaustively established in this read-only scan. Do not assume no reverse imports.

## 5. Tests covering the area

Selected direct CLI behavior suites; line counts from `wc -l`; imports identify coverage, behavior summaries reflect suite names and assertions.

| Test | Lines | Behavior pinned |
|---|---:|---|
| `test/commands.test.ts` | 120 | command registration/CLI smoke contracts |
| `test/auth-cli.test.ts` | 641 | auth CLI behavior and storage safeguards |
| `test/init.test.ts` | 329 | init output, config path and filesystem safety |
| `test/launchd.test.ts` | 56 | plist output and configured/default config forwarding |
| `test/poll.test.ts` | 4418 | poll loop, scheduling, per-repo behavior and diagnostics |
| `test/doctor.test.ts` | 1723 | doctor checks and results |
| `test/local-cache.test.ts` | 3705 | cache planning, eligibility, persistence and identity |
| `test/local-cache-integration.test.ts` | 1246 | local review/cache integration |
| `test/phase4c-cli.test.ts` | 1161 | CLI workflow integration contracts |
| `test/phase5-cli.test.ts` | 393 | phase 5 CLI integration |
| `test/scan-cli.test.ts` | 703 | scan command behavior |
| `test/tui-cli.test.ts` | 2378 | TUI command/replay/attach behavior |

Other likely area suites include `test/feedback.test.ts`, `test/learnings.test.ts`, `test/runs.test.ts`, `test/scan-cli.test.ts`, `test/skills-install.test.ts`, `test/webhook-options.test.ts`, `test/webhook-retry.test.ts`, and `test/cli-webhook.test.ts`; not included in the counted table.

## 6. Porting risks

1. Async and terminal event order: `runLocalReview`/`runPrReview` emit lifecycle events across concurrent stages; preserve terminal event as last and exactly one terminal outcome (`src/cli/local.ts:225+`, `pr.ts:241+`, `output/protocol.ts:257-349,881-885`).
2. Subprocess ownership, cancellation and pipe draining: Bun spawn sites and sanitized environment are spread across CLI modules; preserve signal/timeout behavior and avoid deadlocks (`doctor.ts:1023,1148`, `poll.ts:304,720`, `tui-system-actions.ts:195`).
3. Path canonicalization and symlink-safe filesystem writes: init, migration, skills, TUI actions and auth use `realpath`/`lstat`/atomic operations; Rust path normalization alone is not equivalent (`init.ts:34-194`, `rules-migrate.ts:103-293`, `skills.ts:138+`).
4. Exact serialization/hash identity: proposal/miss digests and local cache signatures depend on canonical bytes and stable field ordering (`missed-finding.ts:101-118`, `local-cache.ts:869-900`). Full inputs require reading implementation; do not approximate.
5. Unicode/byte limits and output formatting: proposal size is bytes (64 KiB), output events have byte caps, CLI summaries and launchd XML are serialized text (`learning-proposal.ts:12`, `output/protocol.ts:64`, `launchd.ts:32-63`). Preserve UTF-8 byte accounting, escaping and numeric formatting.

## 7. Estimated Rust size

Application: approximately 18k–25k Rust LOC; tests: approximately 12k–20k LOC. The CLI source alone is 22,569 TS lines and contains orchestration, filesystem, subprocess, state and presentation adapters; a Rust port will differ in boilerplate while retaining broad command and integration coverage.
