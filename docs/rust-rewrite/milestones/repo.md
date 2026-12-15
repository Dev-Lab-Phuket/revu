# Repository milestone — Git inputs, selection and rules

Reference: TypeScript at `9edfdfb`; scope: `PLAN-PROPOSAL.md` §02. Rust repository inputs, selection, rules, chunks, docs evidence and rerun reconstruction are available in the engine. The binary's review handlers, pack assembly and cache correspondence remain in their later milestones. No commit, push, schema change, network access or live inference was needed for integration.

## Wired and verified

- Local branch, commit, staged and tracked-change preparation, PR comparison and incremental scope, and HEAD scan share the bounded Git runner, pinned source and owned checkout lifecycle. PR restoration uses the registered selector; caller enrichment uses the pinned reviewed tree. The base fallback fetch propagates failures without substituting a moved ref tip.
- Pinned path filters, checkout path instructions and custom-agent selection share one path matcher. TypeScript captures cover all five extglob operators, nested groups, globstars, suffix-sensitive negation, dotfiles and risky repeated-group fallback. The rule-loading test checks that an external `.revu.yaml` symlink is refused, not treated as absent.
- Snapshot capture and replay preserve raw patch bytes. The JSON field remains a string and UTF-8 snapshots keep their existing bytes and digest; only non-UTF-8 patches use a tagged Base64 payload. Tests capture and replay a literal `0xff` through stored JSON for staged and tracked-change inputs, then verify the result against the recorded index entry.
- Chunk planning shares the snapshot and each treatment group's file counts rather than copying run-wide data into every chunk. The list still serializes in the same order and excludes each chunk's own files. Documentation selection indexes changed paths once per batch.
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

- The TypeScript Git adapter decodes patches as UTF-8 and cannot replay a Rust Base64 snapshot containing non-UTF-8 data. Existing valid UTF-8 snapshot payloads are unchanged.
- The position and recursion safeguards in the Rust extglob compiler and its regex match budget bound pathological patterns. Acceptance compares committed captures; it is not an exhaustive picomatch equivalence proof. Non-ASCII `localeCompare` uses the existing deterministic fallback rather than full locale collation.
- `fancy-regex` provides lookahead for negative extglobs with a bounded backtracking budget; `base64` preserves invalid UTF-8 patch bytes within the existing string field without changing the normal wire format. The pinned sources were inspected and exercised locally; Context7 was quota-limited.
- GitNexus's primary-checkout index did not resolve the Rust symbols, so graph risk was unknown. Worktree source inspection confirmed the affected paths: snapshot changes feed staged preparation, chunk recording and materialization; hunk geometry feeds diff parsing, mapping, pinned-source validation and row ownership; shared glob matching feeds selection and both rule families. The focused gates exercise these paths.

## Acceptance receipts

| Command | Exit | Result |
| --- | ---: | --- |
| `cargo check --workspace --all-targets --locked` | 0 | All targets checked |
| `cargo fmt --all -- --check` | 0 | Clean |
| `cargo clippy --workspace --all-targets --locked -- -D warnings` | 0 | No Clippy warnings; Cargo still reports unused manifest dependencies in base binary/TUI scaffolding |
| `cargo test --workspace --locked` | 0 | 127 passed, 0 failed, 4 pre-existing ignored |
| `git diff --quiet 9edfdfb HEAD -- src test package.json bun.lock bunfig.toml tsconfig.json biome.json .github/workflows/lint.yml scripts agents prompts themes skills` | 0 | Protected TypeScript reference unchanged in HEAD; separate worktree and untracked checks also clean |
| `ci/accept.sh repo_git` | 0 | 24 passed, 0 failed, one isolated subprocess probe |
| `ci/accept.sh repo_rules` | 0 | 15 passed, 0 failed |
| `ci/accept.sh repo_chunks` | 0 | 19 passed, 0 failed |

`bash parity/repo/capture.sh <output-dir>` reproduced all three checked-in fixtures byte for byte. Tests consume these JSON fixtures without running Bun. Three ignored harness probes are invoked separately by parent tests; the fourth ignored test is the manual Rust-to-TypeScript state exporter.

## Size

Added physical Rust lines versus `ac2971b`, including new worktree files; fixture lines are separate.

| Crate | Application | Tests | Generated fixtures |
| --- | ---: | ---: | ---: |
| `revu-core` | 142 | 0 | 0 |
| `revu-engine` | 9,887 | 4,204 | 0 |
| `revu-tui` | 0 | 0 | 0 |
| `revu` | 0 | 88 | 588 |
| **Total** | **10,029** | **4,292** | **588** |

The proposal estimated 5,800 application and 5,100 test lines. Application exceeds the estimate by 4,229 lines: typed persisted formats, bounded Git and lexical handling, the extglob matcher, and separate selector, parser and renderer implementations account for the overrun. Compact capture assertions cover several fields together.
