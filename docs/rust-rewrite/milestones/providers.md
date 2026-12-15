# Rust providers milestone

Validated against the frozen TypeScript reference at `9edfdfb`; size is measured from `caf09519e80176e4a7a453cfc66bf7c1500976cc`.

## Scope

- VCS: ordinary `gh`, repository-scoped GitHub App auth and the SQLite installation cache, pinned PR checkout, GraphQL thread pagination and anchors, marked publication, dispatch classification, and checks/artifacts. Tokens are not persisted.
- Context: Git risk and caller evidence, bounded linked-checkout and QMD evidence, and one isolated GitNexus snapshot shared with the trusted read-only tool bridge. Selecting GitNexus as a context provider does not authorize runner tools.
- Memory and documentation: shared YAML learning storage and `.lock.sqlite` convention, review-bank-scoped Hindsight writes, authoritative SQLite TUI recall, and fail-open documentation retrieval using only approved public dependency identifiers. Each unique documentation lookup reserves two requests; at most two requests can be in flight.

## Cutting pass

- Removed the VCS-layer scan-issue upsert; reconciliation belongs to the scan layer. Kept the issue inventory cap, marker identity, and marked create/update fixture coverage.
- Restored root-comment-only behavior in the all-thread view. Kept thread-page pagination and the final revision probe; the marked-thread view still returns replies from its bounded first comment page.
- Removed the adapter-wide `gh` stdout cap option, the extra GitHub App response cap, and the Git Data partial-publication wrapper. Kept operation-specific `gh` bounds, App HTTP deadlines, and the TypeScript review/comment partial-publication classification.
- Used the existing learning store API directly rather than forwarding it through `FileMemory`. Kept YAML validation, compare-and-swap, SQLite locking, symlink checks and atomic replacement; removed the extra hard-link rejection. Removed the extra Git risk test-discovery count limit.
- Removed the single-implementation GitNexus bridge trait and duplicate enable switch. Reused workspace helpers for process-group cleanup, Git blob IDs, hashes, paths and timestamps; shared the child-reaping assertion. Removed the new CLI library facade and a redundant VCS constructor compile-only test.

GitNexus impact could not resolve the Rust worktree symbols in the primary checkout's index. Worktree reference checks and the compiled tests cover the affected paths: VCS publication, reads and checkout; snapshot risk and tool calls; local memory recall and retention; and the CLI parser. No Rust execution-flow coverage is claimed from the graph.

## Validation

| Command | Result |
| --- | --- |
| `cargo fmt --all` and `cargo fmt --all -- --check` | Passed |
| `cargo clippy --workspace --all-targets --locked -- -D warnings` | Passed; existing Cargo manifest unused-dependency notices remain |
| `cargo test --workspace --locked` | 221 passed, 0 failed, 7 existing ignores |
| `ci/accept.sh providers_vcs` | 20 passed; all 6 inventoried names confirmed |
| `ci/accept.sh providers_context` | 16 passed; all 7 inventoried names confirmed |
| `ci/accept.sh providers_memory_docs` | 13 passed; all 7 inventoried names confirmed |
| `git diff --quiet 9edfdfb -- src test package.json bun.lock bunfig.toml tsconfig.json biome.json .github/workflows/lint.yml scripts agents prompts themes skills` | Passed; TypeScript reference and tooling unchanged |
| `git diff --check` | Passed |

Checks use local temporary repositories, subprocess fixtures, and loopback HTTP; they do not establish live provider behavior or review recall. CLI workflows remain assigned to later milestones. `bash parity/providers/capture.sh` regenerates the shared oracles; `bash parity/providers/capture.sh verify` is the separate Rust-to-TypeScript SQLite readback, not rerun by this cutting pass. The GitHub App PEM is synthetic fixture data.

## Size

Added physical lines, not net change. Application excludes `#[cfg(test)]` modules. Test counts include Rust tests and hand-authored fixtures; captured oracle and generated data lines are separate.

| Crate | Application | Tests and hand-authored fixtures | Generated text fixture lines | Generated binary fixture bytes |
| --- | ---: | ---: | ---: | ---: |
| `revu-engine` | 10,001 | 4,950 | 86 | 348,160 |
| `revu` | 0 | 114 | 298 | 0 |
| `revu-core` | 0 | 0 | 0 | 0 |
| `revu-tui` | 0 | 0 | 0 | 0 |
| **Total** | **10,001** | **5,064** | **384** | **348,160** |

Application is 2,501 lines over the 7,500-line estimate. The remaining size is in the shipped GitHub read/write and App-auth paths, pinned GitNexus snapshot validation and MCP lifecycle, and the learning-store compatibility and public-documentation boundaries. Further cuts to those paths would drop ported behavior or weaken acceptance coverage. Tests are 1,336 lines under the 6,400-line estimate.
