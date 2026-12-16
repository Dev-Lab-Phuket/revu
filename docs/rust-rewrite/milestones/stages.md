# Rust stages — input packs and review pipeline

Reference: `9edfdfb73dab85e739a73b6014fbc1b9e6d36574`. Size baseline: `f0f01a4`.
The `cache`, `local`, and `pull` milestones own cache and command orchestration;
this milestone exposes engine entry points and leaves the CLI dispatch unchanged.

## Integration

- `input::pack` supplies the stable/volatile pack, chunk and whole-comparison rendering, digest framing, and the same task budget used by Direct dispatch. `stages::review` owns task/role/sample routing, format repair, scope, provenance, and reviewer-instance persistence. `stages::custom_agent_tasks` and `stages::delta` are declared from their production parents.
- Later commands can construct `stages::sessions::StageSessions` with a host-owned `Worktree`, `ToolPolicy`, environment, model roster, and admission guards. It uses `create_runner`, freezes routes once, and forks exclusive Direct sessions with the same route and tool policy. Gate, review, verify, documentation, equivalence, and walkthrough take these sessions through `Runner`. Per-dispatch ownership/daily checks still run, and once-only admission is shared. A loopback test holds both responses until two production sessions have dispatched real packs.
- `stages::{gate,verify,filter}` use the existing decision and state adapters. Gates retain safety floors and planned hashes; verifier memo failures fail open without converting them to verdicts. Repository-only and outside-diff dispositions use the placement/filter contract. `feedback::{finding,trust}` only reconstructs and qualifies evidence; it does not publish or mutate threads.
- `stages::static` declares all four children. The `Gh` adapter reads check annotations and pinned-head artifacts using authenticated, bounded subprocess output. Artifact bytes are treated as data: bounded compressed and decompressed reads, a capped file roster, no archive-controlled output paths, and cleanup in the private temp directory. ZIP support is limited to stored/deflated reports and uses a maintained Rust crate instead of launching an extractor. `host`, `mise`, and `docker` use the shared bounded process runner and do not install toolchains. OSV is allowlist-driven and has an offline transport seam.
- Documentation inventory and qualification reuse package discovery, receipt validation/rendering, and the Context7 provider. The stage sends a fixed public-reference query for the approved package/version; unlike the TypeScript symbol-specific query it does not send model-supplied identifiers. Walkthrough uses the same whole-comparison pack and output row type. Equivalence uses reviewed source, existing verifier/filter dispositions and the core cost guard; only affirmative judgments can group findings, and started attempts are charged once.
- `RunError::CodexAuth` distinguishes a credential or provider-auth failure from protocol errors; typed exhaustion separately preserves known vs. uncertain quota. All model-backed stages use the runner's classification, never message text. Production-path regressions check a provider HTTP 401, an absent store through walkthrough, and fresh-admission-only fallback. Shared code owns stage usage aggregation, terminal classification, fenced JSON extraction, and descriptor-relative no-follow opening. No stage module is feature-gated; tests no longer include production Rust source by path. The parser-surface tests run the actual binary in isolated child environments.
- Schema remains v32. The state adapters retain explicit gate/verifier verdicts, verdict accounting, and reviewer instances. The foundation's reverse-state readback verified that the pinned TypeScript reader can read Rust-written memos and provenance; the pinned reader still handles the pre-diff-hash gate table repair.

## Known limits (shared with TypeScript)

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

Counts are added Rust lines versus `f0f01a4`, including new files; fixture JSON is counted separately. Application exceeds the proposal because it includes typed stage orchestration and partial results, shared state adapters, production Direct sessions and bounded artifact transport. The worktree remained local and uncommitted.

| Crate | Application | Tests |
| --- | ---: | ---: |
| `revu-core` | 13 | 0 |
| `revu-engine` | 11,716 | 7,429 |
| `revu` | 0 | 22 |
| `revu-tui` | 0 | 0 |
| **Total / budget** | **11,729 / 9,200** | **7,451 / 7,400** |

Fixtures: 1,656 JSON lines; capture scripts: 484 lines.

Three pre-integration workspace runs also passed (450 passed, 12 ignored each).
A targeted contention run reproduced a flaky fixture: occupying TCP 1455 caused
`codex_auth_callback_and_manual_entry_use_original_pkce_and_exact_form` to time out
waiting for the token exchange. The test now reserves a private ephemeral listener
and still exercises an actual address-in-use manual fallback, callback validation,
cleanup and cancellation. The production callback address and OAuth URI are unchanged.
The contention run passed after the fix. This reproduces a concrete failure mode;
there is no log identifying whether it caused the originally reported rerun.

| Command | Exit | Result |
| --- | ---: | --- |
| `cargo check --workspace --all-targets --locked` | 0 | All targets checked |
| `cargo fmt --all -- --check` | 0 | Clean |
| `cargo clippy --workspace --all-targets --locked -- -D warnings` | 0 | No Rust lint errors; only the existing `revu`/`revu-tui` unused manifest dependency warnings |
| `cargo test --workspace --locked` (three independent runs) | 0 each | 450 passed, 12 ignored, 0 failed each |
| `git diff --quiet 9edfdfb HEAD -- src test package.json bun.lock bunfig.toml tsconfig.json biome.json .github/workflows/lint.yml scripts agents prompts themes skills` | 0 | Pinned TypeScript paths unchanged in HEAD; also checked against the working tree |
| `ci/accept.sh stages_pack_review` | 0 | 18 passed |
| `ci/accept.sh stages_gate_verify` | 0 | 24 passed |
| `ci/accept.sh stages_static` | 0 | 17 passed |
| `ci/accept.sh stages_documentation_equivalence` | 0 | 12 passed |
| `ci/accept.sh stages_feedback` | 0 | 3 passed |
| `ci/accept.sh providers_vcs` | 0 | 20 passed; provider test inventory confirmed |
| `git diff --check` | 0 | Clean |

The GitNexus index did not resolve the Rust worktree symbols. Direct caller
inspection traced credential failures through Direct, its admission wrapper and
the model-backed stage entry points; source-open callers retain their separate
validation/decoding rules, and Actions downloads are consumed by the static CI stage.
