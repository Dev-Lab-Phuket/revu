# Repo milestone wiring

Reference: `9edfdfb`. Read the engineering brief, proposal §02, base handoff, and the IO, stages and testing surveys. The in-tree proposal and surveys are the available research inputs; the source is the oracle.

| TypeScript reference | Destination |
| --- | --- |
| `src/input/git.ts` | Engine `input/{git,worktree,reviewed_source}.rs` and `diff/parse.rs`; input mode builders consume these primitives |
| `src/input/reviewed-source.ts` | Engine `input/reviewed_source.rs` |
| `src/input/{pr,scan,selection,chunk,docs-contract-markdown,docs-contract,docs-drift,producer-consumer}.ts` | Corresponding engine `input/` leaves, with underscores in Rust names |
| `src/diff/map.ts` | Engine `diff/map.rs` |
| `src/rules/config.ts` | Existing core `rules/config.rs`, re-exported from engine |
| `src/rules/coderabbit.ts` | Engine `rules/coderabbit.rs` for matching/reads; existing core `rules/coderabbit.rs` for pure rule parsing and identity |
| `src/rules/custom-agents.ts` | Engine `rules/custom_agents.rs` |
| `src/cli/local-repo.ts` | Engine `cli/local_repo.rs` |
| `safeRepoKey` in `src/cli/local.ts` | Engine `cli/local_repo.rs`, with shared identity helpers in core if required |
| `src/scan/issues.ts` | Core `scan/issues.rs`, marker identity only |
| `PreparedChange` and tree read outcomes in `src/input/docs-drift.ts` | Core `input/repo_contracts.rs`, shared across preparation and documentation |
| `src/input/declarations.ts` | Existing core declaration helpers; do not duplicate |
| `src/input/pack.ts`, `src/input/chunk-cache.ts` | Stages and cache respectively, not part of repo wiring |

## Source decisions

- The stages survey says rule IDs use SHA-256. `src/rules/coderabbit.ts:261–276` uses the source, path and first-line ASCII slug (60-character cap and `rule` fallback); preserve the existing core implementation.
- IO suggests more than one YAML implementation. Keep base `serde_yaml_ng` and explicit validation, including filename precedence in `src/rules/config.ts`. Do not introduce deprecated `serde_yaml`.
- Prefer `markdown` for mdast-shaped, positioned GFM (`src/input/docs-contract-markdown.ts` uses the mdast/micromark family); the IO survey's event-parser suggestion is not a requirement. `globset` is shared with Direct; fixture evidence is required before claiming picomatch equivalence. `sha2` is already approved for digest parity.
- `src/input/git.ts` distinguishes unbounded text reads, deadline-controlled reads, overflow-as-unavailable and nonzero-exit errors. Do not assume every invocation shares one deadline or cap. `resolveBase` returns a ref and can return a dangling symbolic target in TypeScript; this milestone explicitly requires a resolvable commit and tries the next default candidate when it is missing. Explicit bad bases never fall back.
- `preparedChanges` asks for rename and copy detection, but `changedFiles` includes only the destination of a copy. `parseUnifiedDiff` neither invents a path for an orphan hunk nor accepts a malformed new-side marker. These are separate interfaces; do not derive changed-file selection solely from hunks.

## Ownership and additive base changes

- Repo foundation owns its workspace/crate manifest entries, repo module roots and shared repo DTOs, and its golden registry entries. Direct owns its `runner`/`tools` root additions and transport dependencies; Wire owns its output roots and leaves. Each branch owns its lockfile delta; the integrator reconciles manifest additions and regenerates one combined lockfile. The binary retains its base dispatch; the integration owner alone wires handlers when their milestones ship.
- The engine root exposes `cli`, `diff`, `input`, and `rules`; core exposes only the repo metadata and scan identity. Leaves owned by other repo builders are declared disabled until their owners supply the files. Foundation owns the roots; feature owners send registration requests rather than editing the golden registry or generated fixture files.
- Reuse base config/input/state APIs. No schema, state, CLI dispatch or default behavior changes are needed for the foundation.
- Use `TestContext` for HOME, XDG, state and fixture Git repositories; apply overrides only on child commands. No network in captures or tests. Use the base golden harness where executable behavior exists and `ci/accept.sh` for acceptance filters.
- Use `ctx_shell` when the shell is denied; avoid nested shell wrappers. For detached jobs capture logs and final exit status under `TMPDIR`. Scratch scripts are for builds, tests or analysis; use edit tools for project changes.

## Narrow verification

- T1 landed as `bc3f571` after `cargo check --workspace --locked` passed, before primitive implementation. The CLI stub integration test passed with dispatch unchanged.
- `bash ci/accept.sh repo_git --offline -p revu-engine --test repo_foundation`: 6 passed; one ignored probe runs as a child of the ambient-environment test.
- `bash ci/accept.sh <filter> --offline -p revu --test golden` for `repo_git`, `repo_rules` and `repo_chunks`: one passing seed each. The chunk seed checks digest and boundary consistency; executing the Rust chunk/GFM port against the vectors belongs to its feature owner.
- Focused Clippy on `repo_foundation` and `golden` passed with `-D warnings`. Two fresh captures matched all three checked-in vectors byte for byte. The protected reference paths were unchanged from `9edfdfb`.
- No real providers, network operations or inference were used during fixtures or captures. Context7 was quota-limited; new dependency APIs were not verified there. Workspace-wide verification belongs to integration.
