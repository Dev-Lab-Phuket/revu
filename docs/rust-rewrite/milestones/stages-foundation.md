# Stages foundation handoff

Reference: `9edfdfb73dab85e739a73b6014fbc1b9e6d36574`. Read the engineering [brief](../BRIEF.md) **in full**, the [stages proposal](../PLAN-PROPOSAL.md#08--stages--input-packs-and-review-pipeline), the [base](base.md), [repo](repo.md), [wire](wire.md), [Direct](direct.md), [providers](providers.md), [decisions](decisions.md) and [Codex](codex.md) handoffs, and the [stages](../survey/stages.md) and [IO](../survey/io.md) surveys before implementing. Foundation read these sources; every lane must read them before implementation and record that in its receipt. Surveys are research: resolve disagreements against pinned TypeScript (for example, repo rules use slug IDs, not hashed IDs).

## Source inventory and ownership

Paths omit extensions and their respective `src/` prefixes (`crates/revu-engine/src/` for Rust). Bootstrap alone owns the initial unconditional declarations and placeholder creation; after that each row has one lane owner. Do not create alternate implementations for extensions.

| Pinned TypeScript source | Rust destination | Lane | Kind |
| --- | --- | --- | --- |
| `input/pack` | `input/pack` | pack-review | placeholder |
| `stages/custom-agent-tasks` | `stages/custom_agent_tasks` | pack-review | placeholder |
| `stages/review` | `stages/review` | pack-review | extension |
| `stages/delta` | `stages/delta` | gate-verify | placeholder |
| `stages/filter` | `stages/filter` | gate-verify | placeholder |
| `stages/gate`, `stages/verify` | `stages/gate`, `stages/verify` | gate-verify | extensions |
| `feedback/finding`, `feedback/trust` | `feedback/finding`, `feedback/trust` | gate-verify | placeholders (read-only helpers) |
| `stages/static` | `stages/static` (`stages::r#static`) | static | placeholder and public parent |
| `stages/static/{builtin,osv,parsers,process}` | `stages/static/{builtin,osv,parsers,process}` | static | placeholders |
| `stages/documentation` | `stages/documentation` | documentation-equivalence | extension |
| `stages/equivalence-source`, `stages/equivalence` | `stages/equivalence_source`, `stages/equivalence` | documentation-equivalence | placeholders |
| `stages/finding-equivalence`, `cli/finding-equivalence` | `stages/finding_equivalence` | documentation-equivalence | placeholder; reusable stage composition only |
| `stages/walkthrough` | `stages/walkthrough` | documentation-equivalence | placeholder |
| `prompts/*.md` | `stages/prompts` | foundation | embedded assets |
| `state/db` (stage operations) | `state/db/stages` | foundation | state API; existing schema |

`stages/json-fence` already lives in `runner/json_fence`; approval formatting already lives in `output/approval`. `fixcheck`, chunk-cache and CLI review choreography remain later milestones.

## Reuse map and contracts

- **Pack/review:** reuse `input::{git,pr,chunk,selection,recorded_input,reviewed_source,producer_consumer,docs_contract,docs_drift}`, `rules::{coderabbit,custom_agents}`, `diff`, `context::provider`, `memory::provider`, `stages::{recall,risk}`, `runner::{contracts,registry,json_fence,routing,direct,usage,telemetry}`, and state reviewer-instance operations. Reuse canonical digest framing rather than changing its bytes. Do not wire chunk-cache in this milestone.
- **Gate/verify:** reuse those input/rule/runner APIs, `state::db` memos, `stages::{decision_coordinator,decision_state}`, and the existing gate/verify decision branches. Use core fingerprint/path identities; keep memo failures visible and fail open only where the reference does.
- **Static:** reuse the core `Finding`, bounded subprocess APIs (`tools::process`), pinned inputs, `vcs::actions`/`VcsProvider`, and existing wire `StaticCheckStat`. CI reads existing artifacts/annotations; `host|mise|docker` do not install toolchains. Inject OSV transport for offline tests.
- **Documentation/equivalence:** extend existing documentation packages/transport and reuse `input::{docs_contract,docs_drift,reviewed_source}`, `stages::filter`, `tools::path`, runner accounting, and `output::documentation` validation/receipts/rendering. Reuse the existing wire event and report APIs (`output::{protocol,stored_event,report,summary}`) across lanes.
- **Static → pack:** use `revu_core::types::StaticResult` (`tool`, `status: StaticStatus`, optional `detail`, `findings: Vec<Finding>`, `builtin` omitted unless true). Pack inputs distinguish no results (`None`) from an empty result list. The pack projects and sorts tools/findings as in `src/input/pack.ts::renderStatic`, caps each tool at 20 findings and records omissions; it does not serialize the runner evidence DTO verbatim.

## Manifest and validation receipt

The existing engine manifest covers ordered JSON, JS number and collation parity, SHA digests, time, glob/regex, Markdown, YAML, bounded process/descriptor APIs, async transport and cancellation, and bundled SQLite. Existing `jsonwebtoken` PEM/Rust crypto and base64 support are available for key validation; no native dependency or toolchain install is planned. Foundation adds the existing workspace `toml` dependency to the engine for built-in TOML syntax validation. Existing `onnx` stays opt-in; no stage module is feature-gated. Test support uses Tokio test utilities and temporary roots.

T1 bootstrap: `cargo check --workspace --all-targets --locked` passed in `/Users/matt/Development/revu/.worktrees/rust-stages` (existing unused manifest-dependency warnings in `revu` and `revu-tui`).

Each lane runs and records focused checks in this **same real worktree**, not in a disposable copy. Tests import crate public APIs, never implementation files via `#[path]`. Use `ci/accept.sh` or otherwise establish a nonzero match for each relevant `stages_pack_review`, `stages_gate_verify`, `stages_static`, and `stages_documentation_equivalence` filter. Reference checkout/setup is independent of Rust acceptance.

If the built-in shell is denied, use lean-ctx `ctx_shell`. For long checks, write a scratch script under `$TMPDIR` that runs the check from the real worktree, redirects stdout/stderr to a log and writes the exit status to a separate file. Run it in the background and use `sleep 100` between checks for the status file. Scratch scripts must not edit project files.

**No lane may push or create/update a remote branch.** Local commits are optional; only the lead pushes the finished branch.

## Released foundation contracts

- Prompt consumers use the named constants in `stages::prompts` for raw bytes, and `runner::registry::framed_digest` for ordered v2 framing. Apply `.trim()` or template substitutions only where the pinned consumer does; hash the original bytes where it does. Existing docs-contract and producer–consumer embedded bytes are unchanged.
- State consumers use `StateDb::{lookup_gate_verdict,upsert_gate_verdict,lookup_verdict,upsert_verdict,verdict_accounting,replace_reviewer_instances}` and the key/entry types in `state::db::stages`. Only `real`, `false`, and `unsure` are memoizable. The persisted empty gate diff-hash sentinel is migration-only. Reviewer replacement validates the full batch before any mutation and preserves absent provenance as SQL `NULL`. This operation owns the normalized `reviewer_instances` rows; callers writing run metrics also supply `instance_stats_json` through the existing run API, as the reference does. Schema stays at v32. The existing gate repair also runs for v32 databases with the legacy pre-diff-hash table, matching the pinned reader's repair behavior.
- Reuse the existing host/repository config validation in `revu_core::config` (`Config::as_value`, `resolve_config` and repo composition). The static tool schema is already validated there; do not read ambient configuration from stage code.
- See the [capture and test runbook](../../../parity/stages/README.md) for the checked-in fixture, offline fakes and cross-runtime state reader. The four foundation tests select the four lane filters; they do not claim equivalence for stage implementations still owned by the lanes.

## Foundation validation

- Focused Rust acceptance: `cargo test -p revu-engine --locked --test stages_foundation --test stages_foundation_state stages_` — 7 passed; the opt-in fixture writer was ignored in this run. Rerunning the two test targets with `--test base_state_migrations` passed all 15 applicable tests, including eight existing migration regressions.
- The locked all-targets workspace check passed again after T2–T4. Formatting checks for `revu-core` and `revu-engine`, `git diff --check`, and `cargo clippy -p revu-engine --locked --test stages_foundation --test stages_foundation_state -- -D warnings` passed.
- Reverse state: ran the fixture writer separately and the pinned TypeScript `reverse-state` readback. Both passed; the reader verified schema v32, gate and verifier memo fields/accounting, normalized reviewer-instance rows and run provenance.
- Pinned capture repeated and compared byte-for-byte with `cmp`; the protected TypeScript paths (including all prompt files) matched `9edfdfb`.
- GitNexus does not index the new Rust worktree symbols. For the migration change, checked worktree callers directly: `StateDb::open` reaches `migrate_locked` via `migrate`, and historical upgrades keep the same gate repair. The TypeScript graph's `StateDb` impact is critical; its source was not modified.
