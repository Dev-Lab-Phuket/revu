# Rust providers milestone

Validated in the `rust-providers` worktree against the frozen TypeScript reference at `9edfdfb`.

## Integration

- `revu-engine` declares the VCS, GitHub App, context, memory, provider construction and stage modules in their owning module roots. Integration tests import the real crates; the binary and parser tests now share the same CLI implementation.
- `providers::build_github_vcs_provider` constructs ordinary `gh` or App-backed `Gh` from trusted configuration. Both use `input::pr_provider::VcsProvider` for pinned PR preparation. App mode uses the repository-scoped token source and the existing SQLite installation cache without persisting tokens.
- `providers::build_context_provider` constructs Git or GitNexus behind `ContextProvider`. Risk/caller evidence and the read-only GitNexus bridge share one prepared snapshot and cancellation signal; selecting GitNexus does not enable runner tools. The shared MCP decoder applies the runner result bound, strips only recognized guidance, and refuses malformed replies. Linked checkout and QMD evidence use their bounded stage/provider paths.
- `providers::build_memory_provider` constructs file or Hindsight adapters behind `MemoryProvider`, using the same resolved learning store. A construction failure falls back to file with a sanitized diagnostic; a live failure remains visible. Recall uses the trait, and TUI projections still require authoritative SQLite state. The learning store shares the TypeScript `.lock.sqlite` convention and uses atomic replacement.
- Documentation requests accept only inventory-approved public dependency identifiers. A unique lookup reserves two requests, with two requests allowed in flight. Successful evidence is reusable but linked separately to each claim through the existing output contract.
- Consolidated the test-only provider constructor selectors and the stage-local memory router into the production factories. Retained one GitNexus result decoder and one Hindsight request timer. The three sandbox smoke tests are registered once, rather than in three copies of the same test module.

## Known limits (shared with TypeScript)

- TypeScript is the behavioral ceiling. Lean-ctx remains the shipped prompt guidance; this milestone does not introduce a lean-ctx subprocess or any new tool dispatch.
- CLI entry points remain stubs until their milestones. The engine exports provider and tool-bridge seams; it does not stand up a new Rust runner or an early CLI workflow.
- `input/pr_provider.rs` keeps its existing checkout contract. Later consumers can extend it additively where they need additional capabilities; no speculative methods were added.
- Ordinary `gh` calls retain a deadline and bounded diagnostics, with no new default stdout byte cap. Existing operation-specific limits from TypeScript, such as issue inventory, Git Data and artifact download, remain.
- Checks use local temporary repositories, subprocess fixtures and loopback HTTP. They do not exercise live providers or establish live review recall.

## Validation

| Command | Exit | Result |
| --- | ---: | --- |
| `cargo check --workspace --all-targets --locked` | 0 | All targets checked |
| `cargo fmt --all -- --check` | 0 | Clean |
| `cargo clippy --workspace --all-targets --locked -- -D warnings` | 0 | No Clippy diagnostics; Cargo still notes three unused dependencies in the existing CLI/TUI scaffolding |
| `cargo test --workspace --locked` | 0 | 222 passed, 0 failed, 7 existing ignores |
| `git diff --quiet 9edfdfb HEAD -- src test package.json bun.lock bunfig.toml tsconfig.json biome.json .github/workflows/lint.yml scripts agents prompts themes skills` | 0 | Pinned TypeScript paths unchanged; the same check against the worktree and an untracked-file check were clean |
| `ci/accept.sh providers_vcs` | 0 | 21 passed; all 6 inventoried names confirmed |
| `ci/accept.sh providers_context` | 0 | 16 passed; all 7 inventoried names confirmed |
| `ci/accept.sh providers_memory_docs` | 0 | 13 passed; all 7 inventoried names confirmed |

The three duplicate sandbox registrations previously added six runs to the workspace total. Their assertions still run once each. The provider gates require the exact names recorded in `parity/providers/tests.tsv`. The locked Rust checks do not require Bun. `bash parity/providers/capture.sh` regenerates the offline shared vectors from TypeScript; `bash parity/providers/capture.sh verify` runs the separate Rust-to-TypeScript SQLite readback. The GitHub App PEM fixture is synthetic test data, not an account credential.

## Size

Added physical Rust lines relative to the worktree's pre-integration `HEAD` (`caf0951`), counting the untracked lane sources. Application excludes in-module tests; fixture data is counted separately.

| Crate | Application lines | Test lines | Text fixture lines |
| --- | ---: | ---: | ---: |
| `revu-engine` | 10,333 | 4,839 | 202 |
| `revu` | 10 | 126 | 301 |
| **Total** | **10,343** | **4,965** | **503** |

Application is 2,843 lines above the 7,500-line estimate: the port includes GitHub publication/feedback and App auth, isolated GitNexus snapshot and process lifecycle, and bounded learning and documentation adapters. Tests are 1,435 lines below the 6,400-line estimate. The SQLite fixture is 348,160 bytes and is not included in the text count.
