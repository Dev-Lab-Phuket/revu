# GitNexus PR snapshot — coding-ready implementation handoff

Date: 2026-10-21

The first-version symlink/gitlink limit was superseded on 2026-10-29 by [DESIGN §44](../DESIGN.md#44-exact-pr-gitnexus-snapshots).

## Status and assignment boundary

**Architecture Oracle-approved; implementation delivered on the dedicated feature branch.** This handoff records the approved architecture and acceptance requirements for the delivered implementation. The checklists below retain those requirements rather than asserting that every delivery gate is currently satisfied. Live model inference, OAuth, and publication remain governed by repository authorization and guard rules.

This handoff preserves architecture and acceptance requirements, not a branch-specific operational record. Repository TypeScript paths refer to the [archived reference](../rust-rewrite/BRIEF.md). Installed-source paths, line numbers and versions are dependency evidence to revalidate, not machine-specific deployment requirements.

## Problem, evidence, and goal

PR input keeps `input.repo` as the primary repository while `input.cwd` is a temporary detached reviewer worktree at PR head H. The GitNexus provider selects inventory by exact `path === repo`, compares `lastCommit` with H, and does not reindex. Risk enrichment can therefore become partial and skip impacts while reviewer tools still query the primary graph without the same SHA gate. A matching primary SHA now does not establish the cause of a historical run; runtime staleness remains a distinct diagnostic.

References to revalidate:

- `src/cli/pr.ts:213,303–305,431–443`: PR orchestration/context handoff.
- `src/input/pr.ts:60–67,114–123`: primary repository versus detached worktree inputs.
- `src/vcs/gh.ts:290–306`: worktree behavior.
- `src/context/gitnexus.ts:198–229,583–604,610–618,705–732`: inventory, provenance, risk behavior.
- `src/tools/policy.ts:57–72`; `src/tools/gitnexus.ts:136–175`: reviewer routing/policy.
- `docs/DESIGN.md:3165–3168`: existing no-reindex scope requiring a spec amendment.
- `test/gitnexus-context.test.ts:524–560,1413–1421`: `repo === cwd` fixtures do not establish separate PR-worktree behavior.

Deliver an exact PR snapshot graph with one provenance gate shared by risk and reviewer tools, safe optional fallback, and user state untouched. Scope: PR and poll-driven PR only; preserve non-PR behavior and review selection. Staged graph redesign is excluded. Also exclude shared-primary reindexing, graph projection, persistent graph cache/service, global scheduler, unrelated cleanup, and model changes.

## Installed capabilities and rationale

The architecture isolates mutable analyzer state rather than reusing the primary
graph. Private clone provenance, sanitized execution, honest resource bounds,
changed-path coverage, narrow cache identity and conservative cleanup are
required; source checks below are contract-test inputs, not historical run proof.

Installed evidence (revalidate during coding):

- Package root: `<gitnexus package root>` for the investigated GitNexus 1.6.12 installation (dependency layout included graphology-types 0.24.8 and zod 4.6.5). CLI: `dist/cli/index.js`; Node 26.12 at investigation. These versions and relative source references preserve the installed evidence without requiring a machine-specific installation path.
- `dist/storage/global-dir.js:3–6`: explicit `GITNEXUS_HOME` override. `dist/storage/repo-manager.js:4–14,116–143`: repository-local `.gitnexus` storage. A private registry alone is not DB isolation.
- `dist/cli/index.js:47–103`: supported analyze options. Invocation contract: direct installed Node CLI, `analyze <snapshot> --index-only --skip-fts --workers 1 --max-file-size 512`, with fixed argv.
- Extension loader `:21–38,57–70,150–159` supports `GITNEXUS_LBUG_EXTENSION_INSTALL=never`; auto mode would install extensions. Resolve its exact installed path during coding.
- Pipeline evidence is filesystem scan/structure/tree-sitter parsing with a trusted-library worker pool; no target JavaScript execution was found. Static configuration readers consume data. This is trust in the installed static dependency chain, not a categorical proof against native-library vulnerabilities.
- `local-backend.js:814–848`: `detect_changes` builds `git diff <base> -U0 --no-ext-diff`, but lacks `--no-textconv`; `:4486–4514` requires the base. Sanitized Git configuration is therefore essential, not optional.
- `filesystem-walker.js:58–100`: glob uses `dot:false`, ignore filtering, implementation-level sibling deduplication, and strict `>` size rejection. `utils/max-file-size.js:3–4,13–37`: default `512 * 1024`, integer KB converted with `* 1024` and capped. Exactly 512 KiB is included; larger graph-relevant changed source is partial.
- `run-analyze.js:840,875,1314,1377,3355,3383` and `analyze.js:949–956,1083–1085,1229–1238`: index-only still writes private `.gitnexus`, `.gitignore`, `.git/info/exclude`, and registry state; it suppresses docs/skills, not all writes. Determine exact installed file paths and output set during coding and pin contract tests.

## Approved snapshot and isolation architecture

### Private clone, never shared-primary indexing

Create a unique host-owned run root outside repository-controlled paths, containing the graph clone, private home/XDG directories, temporary directory, GitNexus home/registry, and empty hooks/template directories. Use a private clone from the host repository with fixed argv including `--no-hardlinks --no-checkout --template=<empty private dir>`. Preserve relevant history so B (the intended base) and H both exist as commits. Verify H's expected tree, reject object alternates, and never fetch from the network when B/H is missing: report optional graph unavailability and fall back safely.

Perform a sanitized detached checkout of H. Verify HEAD, index tree, and tracked contents before and after analysis and at relevant boundaries. A tracked mutation invalidates the graph; do not reset mutated files and then publish it as valid. Do not publish any half-built graph.

The original reviewer worktree remains the source-read root. The private graph clone is separate and generated graph data must not enter reviewer source context. Keep `input.repo` unchanged as canonical repository identity; graph routing is separate.

### First-version tree compatibility and mutable output collisions

**Superseded first-version compatibility limit:** rejecting every symlink/gitlink is no longer current. Follow DESIGN §44: keep the exact index tree, skip materializing link leaves, validate absence/ancestors/skip-worktree at every boundary and retain partial/unknown coverage for non-ingested changed links.

Allow ordinary tracked `.gitnexus/run.cjs` unchanged and never execute it. Do not blanket-reject `.gitnexus`. Reject actual tracked collisions with the analyzer's mutable outputs instead. Determine the exact DB, metadata, lock, cache, `.gitnexus`, `.gitignore`, and other output set from installed source during coding and lock it down with contract tests. Private `.git/info/exclude` and private registry writes are allowed. All analyzer/query DB writes must remain within positively owned run state.

### One sanitized environment for Git, analyzer, and MCP

Reuse the existing Git sanitizer for clone, checkout, analyzer, and MCP subprocesses. Disable system/global configuration; use private HOME, XDG, and TMP locations; remove inherited `GIT_CONFIG*`, `GIT_DIR`, `GIT_WORK_TREE`, external-diff settings, and equivalent ambient overrides. Disable prompts/credentials, executable filter/textconv drivers, and includes. Use empty private hooks/template directories. Validate the host-created clone's local Git configuration is minimal and trusted: `.gitattributes` must not acquire executable driver configuration. Ensure Git commands internally issued by GitNexus receive the same sanitized environment, especially its diff lacking `--no-textconv`.

Resolve a host-installed trusted Node executable and invoke the installed CLI directly. Never execute the repository's generated launcher, bootstrap, or download path. The existing trusted primary integration may locate the installation but may never run as a fallback; unresolved installation means optional graph unavailable. Trust includes the installed static dependency chain, not merely a location outside the PR.

Set `GITNEXUS_HOME` to private run state and `GITNEXUS_LBUG_EXTENSION_INSTALL=never`; clear inherited `GITNEXUS_MAX_FILE_SIZE`. Omit embeddings, opt-in imports, and self-commit features. No dependency installation or network fetch belongs in graph preparation.

### Shared GraphBinding and routing

Use a small host-owned `GraphBinding`/handle containing canonical repo, H/tree, graph and source paths, isolated storage/graph identity, analyzer/runtime/schema compatibility, and `ready | invalid | disposed` state. One lifecycle owner supplies it to both context risk enrichment and reviewer tools. Remove any independent launcher-exists tool gate. Construct the runner after availability is known; do not rewrite the planner.

Use MCP LocalBackend with a private one-entry registry and explicit snapshot path for **all** discovery, impact, context, and related graph calls. Verify inventory path and `lastCommit`; never route implicitly to the primary graph. Private DB writes on query are acceptable.

Provenance validity is separate from enrichment completeness. A valid incomplete graph may serve bounded tools. An invalid graph serves neither risk nor tools. Keep stable tool definitions and bounded unavailable errors on invalidation. Actual private ownership/isolation prevents shared external graph mutation; boundary revalidation supplements it, rather than relying on repeated SHA checks alone. No graph reuse or persistent graph cache/service is introduced.

## Ingestion coverage contract

An exact H/tree does **not** prove all files were ingested. Implement an explicit, tested changed-path classification:

- Outside graph contract: metadata/assets explicitly classified as such (for example ordinary `.gitignore`). Count exclusions without marking enrichment partial. Never infer irrelevance merely because no symbols were found.
- Graph-relevant and ingested: eligible for graph enrichment under verified provenance.
- Graph-relevant but missing, ignored, hidden, oversized, deduplicated, unsupported, or uncertain: report partial with a reason; affected `fan_in` is unknown, not zero.

Exactly 512 KiB is within the analyzer limit; larger changed source is partial. Cover dot-file/ignored/sibling-dedup behavior from installed source. Do not enumerate unchanged ignored files or claim complete repository semantics. If all changed paths are explicitly outside the graph contract, return `ok` with empty evidence and explicit “no graph-applicable files,” with no escalation; preparation may be skipped. Preserve review selection independently of graph applicability.

Amend §19 through a new post-frozen-§14 spec section: completeness means every **graph-applicable changed file**, with an explicit PR isolated-indexing exception to the old no-reindex scope. Do not edit frozen §14.

## Bounds, admission, lifecycle, and fallback

### Resource bounds — DESIGN §44 is authoritative

| Bound | Initial default |
| --- | --- |
| Tracked leaf entries before checkout | 10,000 maximum |
| Aggregate tracked blob bytes before checkout | 128 MiB maximum |
| Analyzer per-file maximum | 512 KiB (`--max-file-size 512`) |
| Analyzer workers | 1 |
| Preparation/validation budgets | Separate 240-second limits for preparation, analysis and validation; the original policy had no analysis limit (§44) |
| Git output, except the tracked-file listing | 1 MiB maximum in total |
| Tracked-file listing; analyzer metadata | 16 MiB maximum each |
| Analyzer stdout/stderr | Drained and discarded; only the byte count is kept |
| MCP queries | Existing query budgets |

These are best-effort bounded operation controls, not hard CPU/RSS/disk quotas or a global scheduler. Distinguish source preflight, enforceable deadlines/output limits, and monitoring; disk polling is not a hard quota. One preparation/invocation has independent unique roots; concurrent invocations do not imply global admission coordination.

Skip preparation for empty/trivial/determinately refused reviews and for explicit no-graph-applicable paths. Establish indexing eligibility first. Final graph-informed plan/cost admission follows risk and precedes model calls. Bounded graph work may precede a graph-dependent refusal; avoid pessimistic wrongful refusal and never use `--force`.

Reuse absolute deadlines, abort handling, bounded output, existing process-group TERM/KILL escalation, descendant reaping, and reader settlement. Teardown order: invalidate binding → close/settle graph/MCP/processes/readers → delete positively owned run roots → clean the original reviewer worktree.

Validate ownership and containment before deletion and never follow substitutions. No broad registry cleanup, worktree pruning, prefix-based deletion, or parent deletion. Leave uncertain artifacts and report them; cleanup failure must protect user data.

Optional failure retains the Git caller fallback with truthful partial/unavailable status, no unsupported escalation, and no primary graph fallback. Keep telemetry, usage/cost accounting, events, and guard behavior unchanged. Distinguish missing versus unequal SHA (expected/observed), worktree/tree/path mismatch, runtime/schema incompatibility, unsupported isolation/compatibility, skipped preparation, timeout, abort, malformed/failing analysis, and valid incomplete enrichment.

## Narrow PR cache identity

Find the existing PR policy/cache identity helper during coding. Add graph-context identity to PR `policy_hash`: H/tree, analyzer compatibility, and a stable availability marker; explain it in `policy_extras`. No random run paths in stable keys, no DirectRunner signature changes, and no non-PR identity changes. Audit only graph-dependent evidence/results; bypass unsafe reuse when needed. Mid-run invalidation disables result persistence. This is snapshot-aware use of existing review caches, not a new persistent graph cache.

## Implementation phases and checklist

### 1. Repository and specification

- [ ] Read full `docs/DESIGN.md` before coding.
- [ ] Create a dedicated feature branch/worktree, preserving dirty main and following branch safety rules.
- [ ] Run required impact analyses before function/method edits; warn on high/critical and resolve unknown risk.
- [ ] Add the new spec section outside frozen §14, amending §19 as above.

### 2. Snapshot preparation and binding

- [ ] Implement private clone/provenance, sanitized execution, exact output collision contract, bounds, and lifecycle.
- [ ] Reuse process helpers; add a small lifecycle module only if needed.
- [ ] Integrate `src/context/gitnexus.ts`, `src/context/provider.ts`, `src/tools/policy.ts`, `src/tools/types.ts`, `src/tools/gitnexus.ts`, and `src/cli/pr.ts` as needed.
- [ ] Route both consumers through one binding; remove independent launcher gating and retain stable tools.
- [ ] Implement changed-path coverage and narrow PR cache identity at the discovered helper.
- [ ] Preserve non-PR semantics and review selection; no planner rewrite.

A safety-only tool gate is not the full availability repair; do not ship it as such unless an explicitly reduced scope is accepted.

### 3. Offline tests

Use a real temporary Git repository with primary B and detached reviewer H, with fake analyzer/MCP adapters. Ordinary test work is part of the subsequent coding assignment, not a fresh architecture-approval gate. Verify:

- [ ] Both risk and tools use H and the same graph; primary B registry/index/user state stays unchanged on success, failure, timeout, and abort; no fallback to B.
- [ ] Missing B/H never triggers remote fetching; object alternates are rejected.
- [ ] Hooks, global configuration, textconv/filter/credential/include sentinels cannot execute; actual GitNexus diff receives sanitized environment.
- [ ] Link/gitlink leaves remain unmaterialized with exact H/index tree and validated skip-worktree/ancestor absence (§44); output substitutions fail safely.
- [ ] Tracked regular `.gitnexus/run.cjs` succeeds unchanged and never executes; actual mutable-output collisions fail.
- [ ] Missing/mismatched SHA and runtime/schema incompatibility are distinct; HEAD/index/tracked-content/path TOCTOU invalidates both consumers.
- [ ] Valid partial graphs retain usable bounded tools; missing/ignored/hidden/dedup/unsupported/uncertain graph source is partial with unknown fan-in, not false zero.
- [ ] Exactly 512 KiB versus larger source is covered; `.gitignore` exclusion is not partial; all explicitly outside paths produce truthful empty/no-escalation status.
- [ ] Concurrent H1/H2 runs have no cross-routing or shared mutation.
- [ ] Deadlines, output caps, abort, malformed/failing analyzer, descendants/readers, bounds, and cleanup failure protect user state and report uncertain artifacts.
- [ ] Known refusal performs no preparation; graph-dependent refusal allows bounded prep but no model call before final admission.
- [ ] Cache snapshot/availability boundaries and mid-run persistence suppression hold; non-PR regressions pass without staged redefinition.

Fake adapters do not substitute for installed-analyzer acceptance.

### 4. Real installed non-model disposable fixture

As an acceptance step within the subsequent coding assignment, use disposable primary B and H with a known changed export and caller. Run the real installed analyzer under the approved private-clone environment. Verify base-to-H discovery and expected H impact/context through **both** adapters, private state only, primary B registry/index unchanged, and clean processes/artifacts (or explicit failure/artifacts reported). No installation, network, models, OAuth, or posting. This fixture is an acceptance step, not a design blocker or a requirement for new architecture approval.

### 5. Delivery validation and repository workflow

- [ ] Run focused suites with `ci/accept.sh FILTER`, then the Rust workspace checks in [Development checks](../development.md).
- [ ] Run required graph-change analyses, including comparison against main per repository workflow; results must be complete, non-partial, and non-truncated.
- [ ] Publish the dedicated PR under repository workflow and authorization rules; no force-push or guard bypass.
- [ ] Immediately after PR opening and every head-changing push, complete required `revu pr <number> --dry-run` (or checkout equivalent), respecting live-model authorization, cost/run guards, and no `--force`. Record run IDs/results, triage valid findings, fix and rerun. Refused/partial/failed/aborted/timed-out runs are not acceptance and the PR is not ready until the gate is satisfied.

## Oracle revisions and definition of done

The final decisions replace open-ended research stops with an implementable private clone, exact H/tree provenance, strict first-version link compatibility, real mutable-output collision checks (not blanket `.gitnexus` rejection), sanitized Git/analyzer/MCP execution, installed dependency trust, and one shared binding. Limits and concurrency remain honest best-effort claims; admission permits bounded graph-dependent work; cleanup is ownership-based and conservative. Changed-path ingestion is separate from snapshot identity, and cache/staged scope remains narrow.

Done means supported PR snapshot evidence shared by risk and tools under one gate, explicit coverage/completeness, safe fallback, and primary/user state intact, demonstrated by offline tests and the disposable real fixture plus repository delivery gates. Implementation has been delivered on the dedicated feature branch; the acceptance requirements above remain the delivery contract, not a claim that an earlier self-review covers later head changes. Live inference/OAuth remain separately governed by repository rules.
