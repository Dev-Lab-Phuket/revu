# Repository milestone — Git inputs, selection and rules

Reference: TypeScript at `9edfdfb`; scope: `PLAN-PROPOSAL.md` §02. Rust repository inputs, selection, rules, chunks, documentation evidence and rerun reconstruction are available in the engine. The binary's review handlers, pack assembly and cache correspondence remain in their later milestones. Validation used no network access or live inference.

## Wired and verified

- Local branch, commit, staged and tracked-change preparation, PR comparison and incremental scope, and HEAD scan share the bounded Git runner, pinned source and owned checkout lifecycle. PR restoration uses the registered selector; caller enrichment uses the pinned reviewed tree. The base fallback fetch propagates failures without substituting a moved ref tip.
- Pinned path filters, checkout path instructions and custom-agent selection share one path matcher. TypeScript captures cover all five extglob operators, nested groups, globstars, suffix-sensitive negation, dotfiles and risky repeated-group fallback. The rule-loading test checks that an external `.revu.yaml` symlink is refused, not treated as absent.
- Snapshot capture and replay use the TypeScript string format without a Rust-only Base64 tag. The staged and tracked-change fixtures verify replay against recorded index entries after the original checkout changes.
- Trivial dependency changes use the TypeScript diff-line heuristic, not a second manifest parser. Chunk records share the immutable snapshot and use ordinary lists for sorted `other_files`. Documentation selection indexes changed paths once per batch.
- One owned-worktree type handles local, scan, rerun and provider checkouts. The scan failure fixture removes a file from the isolated checkout before enumeration to exercise real I/O cleanup without a reader option. Caller evidence uses a callback instead of a separate provider trait.
- The recorded-input parser validates persisted shapes, rejects unknown hunk keys, and preserves the TypeScript `JSON.stringify` order for digest and rerun. The TypeScript-produced v1 fixture covers reordered nested keys, whitespace normalization and a matching manifest; a modified typed record does not reuse the original digest.
- Diff mapping and row ownership reuse the shared hunk-coordinate decoder. Rerun and capture reuse the same snapshot-path predicate. Core lookup and rule identity remain the source of truth; engine rules add Git and filesystem adapters rather than a second config resolver.

## Known limits (shared with TypeScript)

- Patch application inherits repository/user `apply.whitespace=fix`, which can strip whitespace from the reviewed blob (`src/input/git.ts:116,192,281,1349–1356`).
- Git's quoted `+++ "b/..."` marker, including for a filename containing a literal double quote, is rejected (`src/input/git.ts:623–625,648–652`).
- Deletion-only incremental deltas retain no full-PR hunks without an intersection on added lines (`src/input/pr.ts:341–346`).
- The unchanged-rewrite shortcut uses equal head trees before checking the reviewed merge base (`src/input/pr.ts:195–207`).
- Declaration companions for the same file in separate treatment groups share a `file/v1` ID; recording rejects duplicate chunk IDs (`src/input/chunk.ts:267–279,402,815–819`).
- Commit review treats a shallow boundary without a visible parent as a root and compares against the empty tree (`src/input/git.ts:141–152`).
- Lexical caller discovery caps individual sources and evidence but retains a per-path source cache for the run without a total byte cap (`src/input/git.ts:770–790,807–824`).
- Staged snapshot capture and verification each invoke `git ls-files` once per path (`src/input/git.ts:322–324,365–366`).
- Missing-prior blob recovery diffs each changed path separately rather than deduplicating shared blob pairs (`src/input/pr.ts:261–302`).
- PR preparation checks repository and checked-out revision, but trusts the provider-returned PR number (`src/input/pr.ts:60–74,118–125`).

## Rust compatibility boundaries

- Like TypeScript, the stored snapshot patch is UTF-8 text and cannot preserve invalid UTF-8 on byte-exact rerun; verification still checks the recorded index entries. Git binary patch records remain supported.
- The extglob checks compare committed captures rather than proving exhaustive picomatch equivalence. The Rust matcher bounds regex execution and uses deterministic fallback ordering for non-ASCII `localeCompare`.
- `fancy-regex` remains for negative extglobs. Context7 was quota-limited; validation used the pinned workspace dependencies and the TypeScript captures.
- GitNexus did not resolve the worktree's Rust symbols; graph risk remains unknown. Source inspection found the affected paths: the worktree owner feeds local, PR, scan and rerun cleanup; the snapshot feeds staged input, recording and rerun; and the core range feeds chunk ownership and documentation projection. The focused gates exercise those paths.

## Acceptance receipts

| Command | Exit | Result |
| --- | ---: | --- |
| `cargo fmt --all` and `cargo fmt --all -- --check` | 0 | Clean |
| `cargo clippy --workspace --all-targets --locked -- -D warnings` | 0 | No Clippy warnings; Cargo still reports unused dependencies in base binary/TUI scaffolding |
| `cargo test --workspace --locked` | 0 | 124 passed, 0 failed, 4 pre-existing ignored; before cutting, 127 passed |
| `git diff --quiet 9edfdfb HEAD -- src test package.json bun.lock bunfig.toml tsconfig.json biome.json .github/workflows/lint.yml scripts agents prompts themes skills` | 0 | Protected TypeScript reference unchanged; worktree and untracked checks also clean |
| `ci/accept.sh repo_git` | 0 | 24 passed, 0 failed, 1 isolated subprocess probe |
| `ci/accept.sh repo_rules` | 0 | 14 passed, 0 failed |
| `ci/accept.sh repo_chunks` | 0 | 17 passed, 0 failed |
| `git diff --check` | 0 | Clean |

`bash parity/repo/capture.sh <output-dir>` reproduced all three checked-in fixtures byte for byte. Tests consume these JSON fixtures without running Bun. Three ignored harness probes are invoked separately by parent tests; the fourth ignored test is the manual Rust-to-TypeScript state exporter.

## Size

Added physical Rust lines versus `ac2971b848ce1800bfa4d9d2d9da313874228670`. Application excludes `#[cfg(test)]` modules; the test column includes those modules and integration tests. The three generated JSON vectors are separate.

| Crate | Application | Tests | Generated fixtures |
| --- | ---: | ---: | ---: |
| `revu-core` | 120 | 0 | 0 |
| `revu-engine` | 9,587 | 4,038 | 0 |
| `revu-tui` | 0 | 0 | 0 |
| `revu` | 0 | 52 | 588 |
| **Total** | **9,707** | **4,090** | **588** |

The cutting pass removed 322 application and 202 test lines from the added-line totals. Application is still 3,907 lines over the 5,800-line budget. Bounded Git and checkout lifecycle, typed persisted records and validation, declaration ownership, the positioned Markdown and documentation selectors, producer/consumer lexical analysis, and picomatch-compatible glob handling account for the overrun. Tests are 1,010 lines below the 5,100-line budget.
