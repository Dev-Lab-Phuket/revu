# Direct milestone acceptance

**Status: integrated; offline acceptance passed.** The TypeScript reference at `9edfdfb` is untouched. CLI execution remains with its owning milestones; this milestone exercises the production Rust engine via offline fixtures. No live inference or OAuth was performed.

## Integrated paths

- `DirectRunner` dispatches through the bounded HTTP client to the OpenAI-compatible or native Anthropic decoder. `TurnResponse` carries one accounting record; the shared accumulator projects usage, cache completeness, endpoint, billing, provider, reported cost, and first-turn evidence to success and partial failure metadata.
- The default tool implementation is `SandboxTools`, bound to the bundled agent policy and the host worktree. `DispatchBudget` charges native calls in order and enforces weighted run and per-turn caps before the handlers run. Fixer scope pins exact paths and permissions; tool output and persistable evidence are bounded, with API credentials redacted from continuation output and excluded from retained evidence details.
- The execution loop uses the lifecycle retry, deadline, telemetry, finalization, and cleanup modules. Finalization preserves ordered tool definitions without executing returned calls. The host can wrap the same runner with live ownership, once-only admission, and daily cost guards.
- Removed the foundation response decoder, usage summation, retry-delay and finalizer logic, and unmetered tool gate. Removed the transport test's source re-inclusion and moved shared sandbox fixtures out of the read/search test target so its tests run once. This report supersedes `direct-wiring.md`.

## Check receipts

| Command | Exit | Tests |
| --- | ---: | ---: |
| `cargo check --workspace --all-targets --locked` | 0 | — |
| `cargo fmt --all -- --check` | 0 | — |
| `cargo clippy --workspace --all-targets --locked -- -D warnings` | 0 | — |
| `cargo test --workspace --locked` | 0 | 147 passed, 4 ignored |
| `git diff --quiet 9edfdfb HEAD -- src test package.json bun.lock bunfig.toml tsconfig.json biome.json .github/workflows/lint.yml scripts agents prompts themes skills` | 0 | — |
| `ci/accept.sh direct_identity` | 0 | 6 passed |
| `ci/accept.sh direct_transports` | 0 | 19 passed |
| `ci/accept.sh direct_sandbox` | 0 | 25 passed |
| `ci/accept.sh direct_lifecycle` | 0 | 28 passed |

The same protected-path comparison against the working tree passed. The default suite's ignored entries are three child-only probes invoked by isolation tests and the explicit reverse-state parity exporter. Cargo reports existing unused scaffold dependencies in the CLI and TUI manifests; Clippy produced no Rust lint failures.

## Stack and size

The milestone uses reqwest/rustls and Tokio as specified. Tokio `test-util` is dev-only for controlled clocks. Retry jitter uses `fastrand`, already in the lockfile transitively, to match the reference's bounded randomized backoff without a custom random generator.

Net Rust lines relative to the milestone parent `ac2971b`, including the integrated worktree. Generated parity data is excluded.

| Crate | Application | Tests |
| --- | ---: | ---: |
| `revu-engine` | 4,994 | 4,991 |
| `revu` | 0 | 5 |
| **Total** | **4,994** | **4,996** |
| Plan estimate | 6,500 | 5,500 |

Fixtures establish offline wire, identity, accounting, and sandbox behavior for the covered cases, not live provider acceptance or full picomatch grammar equivalence.
