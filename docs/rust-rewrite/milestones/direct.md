# Direct milestone acceptance

**Status: integrated; offline acceptance passed.** The TypeScript reference at `9edfdfb` is untouched. CLI execution remains with its owning milestones; this milestone exercises the production Rust engine via offline fixtures. No live inference or OAuth was performed.

## Integrated paths

- `DirectRunner` dispatches through the bounded HTTP client to the OpenAI-compatible or native Anthropic decoder. `TurnResponse` carries one accounting record; the shared accumulator projects usage, cache completeness, endpoint, billing, provider, reported cost, and first-turn evidence to success and partial failure metadata.
- The default tool implementation is `SandboxTools`, bound to the bundled agent policy and the host worktree. `DispatchBudget` charges native calls in order and enforces weighted run and per-turn caps before the handlers run. Fixer scope pins exact paths and permissions; tool output and persistable evidence are bounded, with API credentials redacted from continuation output and excluded from retained evidence details.
- Finalization preserves ordered tool definitions without executing returned calls. The host can wrap the same runner with live ownership, once-only admission, and daily cost guards.

## Cutting pass

- Reused the core endpoint URL policy and ASCII control check; removed the copy of the base URL from resolved routes and the redundant cache-completeness flag.
- Replaced the unused generic cleanup API with a cancellation drop guard. Kept the real subprocess kill-and-reap checks and consolidated duplicate cap and cancellation tests.
- Matched the reference's atomic edit pre-rename check (regular file, mode, and size), without adding inode tracking or rereading content for an unsupported concurrent writer. Retained exact path and permission scope, no-follow open, and atomic replacement.
- Removed the test-only file-open injection and GitNexus timeout override. The sandbox tests use a real unreadable file where permissions apply, and a paused clock tests the production GitNexus timeout.
- Consolidated the duplicate Anthropic request golden test into the test that also checks authentication and usage. Simplified daily admission to the reference's strict spend comparison and subscription exception.

## Check receipts

| Command | Exit | Tests |
| --- | ---: | ---: |
| `cargo fmt --all` and `cargo fmt --all -- --check` | 0 | — |
| `cargo clippy --workspace --all-targets --locked -- -D warnings` | 0 | — |
| `cargo test --workspace --locked` | 0 | 143 passed, 4 ignored |
| `git diff --quiet 9edfdfb HEAD -- src test package.json bun.lock bunfig.toml tsconfig.json biome.json .github/workflows/lint.yml scripts agents prompts themes skills` | 0 | — |
| `ci/accept.sh direct_identity` | 0 | 6 passed |
| `ci/accept.sh direct_transports` | 0 | 18 passed |
| `ci/accept.sh direct_sandbox` | 0 | 24 passed |
| `ci/accept.sh direct_lifecycle` | 0 | 26 passed |
| `git diff --check` | 0 | — |

The protected-path comparison against the working tree also passed. The default suite's ignored entries are three child-only probes and the explicit reverse-state parity exporter. The primary GitNexus index does not contain this worktree's Rust symbols; call sites were checked in the worktree, and the graph's zero affected symbols does not establish Rust coverage.

## Stack and size

The milestone uses reqwest/rustls and Tokio as specified. Tokio `test-util` is dev-only for controlled clocks. Retry jitter uses `fastrand`, already in the lockfile transitively, to match the reference's bounded randomized backoff without a custom random generator.

Added lines relative to `ac2971b`: Rust source excluding test-only items; tests include Rust test-only items, integration tests, and the hand-written Ask stub fixture.

| Crate | Application | Tests |
| --- | ---: | ---: |
| `revu-core` | 11 | 0 |
| `revu-engine` | 4,701 | 4,958 |
| `revu` | 0 | 8 |
| `revu-tui` | 0 | 0 |
| **Total** | **4,712** | **4,966** |
| Budget | 6,500 | 5,500 |

The generated `parity/direct/identity.json` adds 838 lines, excluded from both budgets.

Fixtures establish offline wire, identity, accounting, and sandbox behavior for the covered cases, not live provider acceptance or full picomatch grammar equivalence.
