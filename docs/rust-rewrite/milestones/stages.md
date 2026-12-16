# Rust stages — input packs and review pipeline

Reference: `9edfdfb73dab85e739a73b6014fbc1b9e6d36574`. Size baseline: `f0f01a4`.
The `cache`, `local`, and `pull` milestones own cache and command orchestration;
this milestone exposes engine entry points and leaves the CLI dispatch unchanged.

## Integration

- `input::pack` supplies the stable/volatile pack, chunk and whole-comparison rendering, digest framing, and the same task budget used by Direct dispatch. `stages::review` owns task/role/sample routing, format repair, scope, provenance, and reviewer-instance persistence. `stages::custom_agent_tasks` and `stages::delta` are declared from their production parents.
- Later commands use `create_runner` with a host-owned `Worktree`, `ToolPolicy`, and environment, attach admission, and freeze the model roster once. `AdmittedRunner::fork` supplies exclusive Direct sessions without reselecting routes or tools. Per-dispatch ownership and budget checks still run, and once-only admission is shared. A loopback test holds both responses until two production sessions dispatch real packs.
- `stages::{gate,verify,filter}` use the existing decision and state adapters. Gates retain safety floors and planned hashes; verifier memo failures fail open without converting them to verdicts. Repository-only and outside-diff dispositions use the placement/filter contract. `feedback::{finding,trust}` only reconstructs and qualifies evidence; it does not publish or mutate threads.
- `stages::static` uses the existing authenticated `Gh` adapter for check annotations and pinned-head `gh run download`. The stage parses the first 50 sorted regular files in a private temporary directory, skips symlinks, and enforces per-report and total read limits. `host`, `mise`, and `docker` use the shared bounded process supervisor and do not install toolchains. OSV is allowlist-driven and has an offline transport seam.
- Documentation inventory and qualification reuse package discovery, receipt validation/rendering, and the Context7 provider. The stage sends a fixed public-reference query for the approved package/version; unlike the TypeScript symbol-specific query it does not send model-supplied identifiers. Walkthrough uses the same whole-comparison pack and output row type. Equivalence uses reviewed source, existing verifier/filter dispositions and the core cost guard; only affirmative judgments can group findings, and started attempts are charged once.
- `RunError::CodexAuth` distinguishes a credential or provider-auth failure from protocol errors; typed exhaustion separately preserves known vs. uncertain quota. All model-backed stages use the runner's classification, never message text. Production-path regressions check a provider HTTP 401, an absent store through walkthrough, and fresh-admission-only fallback. Shared code owns stage usage aggregation, terminal classification, fenced JSON extraction, and descriptor-relative no-follow opening. No stage module is feature-gated; tests no longer include production Rust source by path. The parser-surface tests run the actual binary in isolated child environments.
- Schema remains v32. The state adapters retain explicit gate/verifier verdicts, verdict accounting, and reviewer instances. The foundation's reverse-state readback verified that the pinned TypeScript reader can read Rust-written memos and provenance; the pinned reader still handles the pre-diff-hash gate table repair.

## Cutting pass

- Reused the reference artifact download path; removed the parallel REST/ZIP extractor, archive-entry cap, and extractor-only tests. Kept pinned-head selection, annotation fixtures, sorted report selection, byte limits, symlink rejection, and cleanup checks.
- Removed the stage-specific runner factory and unused provider fakes. Kept the real parallel Direct regression, with shared admission on the existing runner. Reused the process supervisor, no-follow open, UTF-16 truncation, JavaScript JSON formatting, and attempt-cost projection.
- Removed the delta sweep/heap and extra hunk-geometry guard, retaining bounded classification, indexed overlap lookup, and input order. Removed custom review ID collision recovery in favor of fresh UUIDs, as in TypeScript. Retained raw contributor IDs, fingerprints, and provenance.
- Removed Rust-only equivalence source-window revalidation beyond the reference's identity checks. Consolidated documentation receipt updates without dropping ownership checks, and removed scaffold tests that only checked fixture contents or fake-runner echo behavior.

## Known limits

- The GitHub CLI owns archive extraction, as in the reference. The stage bounds report reads after extraction; it does not add an archive-level byte or entry limit.
- Reference parity is the performance and workload bar. This milestone checks selection, batching, request counts and bounds against offline fixtures; it does not claim a speedup, a new workload target, or live recall, entitlement or provider acceptance.
- Multiple unresolved feedback threads with the same fingerprint select the **last** eligible entry in provider order, matching TypeScript. An earlier resolved or unmarked thread is not eligible.
- Equivalence checks metadata around each opened file read, then reuses those bytes for its selected pairs. A write after that read can leave later pairs for the same path using the cached snapshot for the rest of the run. Both ports use one snapshot per path (`stages/finding-equivalence.ts` and `stages/finding_equivalence.rs`); no cross-stage lock or new revalidation/recovery protocol was added.

Offline acceptance does not replace the self-review gate when the lead opens a PR.

## Offline fixtures

Use `parity/stages/README.md` for the guarded foundation capture and reverse-state procedure. The lane fixtures are checked in; normal Rust tests do not run Bun.

- For pack/review and verifier/filter captures, stage `pack_review/capture.ts` as `support/pack-review.ts` and `verify_filter/capture.ts` as `support/verify-filter.ts` alongside a disposable copy of the shared dispatcher and launcher. Pass `pack-review` or `verify-filter` as the case. The captures cover pack bytes and policy routing, initial and repair prompts, dispositions, fingerprints and placement.
- The `feedback/capture.ts`, `gate_verify/{capture,capture-placement}.ts`, and `static/{capture,capture-builtin,capture-osv}.ts` scripts take the pinned checkout path and print fixture JSON. Static capture omits random finding IDs where they are not a contract. Gate capture omits the decision timestamp.
- The `documentation/capture.ts`, `equivalence/capture.ts`, and `walkthrough/capture.ts` scripts take the pinned checkout and a disposable output path. The implementation run repeated these captures byte-for-byte against the pinned reference with isolated HOME/config/state, fake providers and no network.

## Size and verification

Added physical lines versus `f0f01a4`, not net change. Application excludes Rust test modules. The application is 2,035 lines over the estimate: it retains typed task planning and partial-result accounting, prompt rendering, documentation receipts, static checks and parsers, and the SQLite memo and provenance adapters. Tests are 164 lines below budget.

| Crate | Application | Tests | Generated fixture lines |
| --- | ---: | ---: | ---: |
| `revu-core` | 21 | 0 | 0 |
| `revu-engine` | 11,214 | 7,214 | 1,656 |
| `revu` | 0 | 22 | 0 |
| `revu-tui` | 0 | 0 | 0 |
| **Total / budget** | **11,235 / 9,200** | **7,236 / 7,400** | **1,656** |

The 484 lines of parity capture tools are neither application nor fixture data.

Before cutting, Clippy and the full workspace test suite passed (450 passed, 12 ignored). The implementation run also verified the OAuth callback fixture against an occupied TCP 1455; it now uses a private ephemeral listener without changing the production callback address or OAuth URI. The reverse-state readback above was not rerun during cutting.

| Command | Exit | Result |
| --- | ---: | --- |
| `cargo fmt --all -- --check` | 0 | Clean |
| `cargo clippy --workspace --all-targets --locked -- -D warnings` | 0 | No Rust lint errors; existing unused manifest dependency warnings remain |
| `cargo test --workspace --locked` | 0 | 447 passed, 12 ignored, 0 failed |
| `git diff --quiet 9edfdfb HEAD -- src test package.json bun.lock bunfig.toml tsconfig.json biome.json .github/workflows/lint.yml scripts agents prompts themes skills` | 0 | Pinned TypeScript paths unchanged; also checked against the working tree |
| `ci/accept.sh stages_pack_review` | 0 | 18 passed |
| `ci/accept.sh stages_gate_verify` | 0 | 23 passed |
| `ci/accept.sh stages_static` | 0 | 16 passed |
| `ci/accept.sh stages_documentation_equivalence` | 0 | 11 passed |
| `ci/accept.sh stages_feedback` | 0 | 3 passed |
| `ci/accept.sh providers_vcs` | 0 | 20 passed; provider test inventory confirmed |
| `git diff --check` | 0 | Clean |

GitNexus could not resolve the Rust worktree symbols; its zero affected-process count is not coverage. Worktree caller inspection traced the runner fork through the parallel-stage fixture, artifact downloads through the CI stage and VCS fixtures, and the shared JSON serializer through equivalence IDs and wire output. Workspace and focused tests cover those callers.
