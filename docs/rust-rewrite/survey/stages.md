# Stages area survey

## 1. Module inventory

Responsibilities/key exports inferred from module names and exported declarations; exact source declarations are cited.

| File (lines) | Responsibility / key exports |
|---|---|
| `src/stages/approval.ts` (65) | Approval decision and formatting: `decideApproval`, `formatApproval`, types (1–65). |
| `src/stages/custom-agent-tasks.ts` (21) | Plans custom-agent tasks: `planCustomAgentTasks`, `CustomAgentTask` (1–21). |
| `src/stages/decision-coordinator.ts` (202) | Decision questions and coordination: `DECISION_QUESTIONS`, `DecisionCoordinator` (15, 70). |
| `src/stages/decision-state.ts` (126) | Canonical decision state and calibration: `canonicalJson`, `buildDecisionState`, `calibrateAnswer` (21, 34, 96). |
| `src/stages/delta.ts` (91) | Classifies hunks: `classifyDeltaHunks`, `classifyScopedDeltaHunks` (11, 25). |
| `src/stages/documentation.ts` (1059) | Documentation inventory/qualification/digests: `runDocumentationInventory`, `qualifyDocumentation`, digest/ID helpers (109, 217–246, 261, 563). |
| `src/stages/equivalence-source.ts` (144) | Bounded source snapshots/windows: `readEquivalenceSource`, `equivalenceWindow`, `digest` (30, 68, 119). |
| `src/stages/equivalence.ts` (282) | Model-based equivalence stage, parsing and policy digest (21–104). |
| `src/stages/filter.ts` (448) | Finding fingerprinting, suppression, deduplication and inline selection: `filterFindings`, `prepareFindings`, `finalizeFindings`, `compareFinding` (59,64,162,282). |
| `src/stages/finding-equivalence.ts` (281) | Canonical finding projection/key and grouping: `findingProjection`, `canonicalFindingKey`, `prepareEquivalencePairs`, `groupEquivalentFindings` (47,66,88,177). |
| `src/stages/fixcheck.ts` (1608) | PR fix-check preparation, execution and outcomes: `prepareFixCheck`, `executePreparedFixCheck`, `runFixCheckStage` (212,457,886). |
| `src/stages/gate.ts` (641) | Gate planning/execution, diff/prompt hashes: `gateFiles`, `gatePromptHash`, `gateDiffHash`, `planGate`, `executeGate`, `runGate` (127,161,165,226,331,493). |
| `src/stages/json-fence.ts` (63) | Extracts JSON/fenced JSON: `fencedJsonPayloads`, `extractFencedJson`, `extractJson` (2,24,57). |
| `src/stages/linked.ts` (31) | Linked stage orchestration: `runLinkedStage` (5). |
| `src/stages/recall.ts` (152) | Recall wiring/query construction: `recallClientFor`, `runRecallStage`, `buildRecallQueries`, `renderReviewBank` (19,46,88,121). |
| `src/stages/review.ts` (2823) | Review planning/execution, findings parsing, task/cache digests: `runConfiguredReviews`, `parseFindings`, prompt digests, `cacheAffinityKey` (334–353,444,926). |
| `src/stages/risk.ts` (75) | Risk stage: `runRiskStage` (14). |
| `src/stages/static.ts` (314) | Static runner selection/orchestration/projection: `runStaticStage`, `runnerFor`, `ProcessStaticRunner`, `CiStaticRunner` (69,202–244). |
| `src/stages/static/builtin.ts` (363) | Builtin checks: `runBuiltinStaticChecks` (26). |
| `src/stages/static/osv.ts` (505) | OSV lockfile check: `runOsvLockfileCheck` (35). |
| `src/stages/static/parsers.ts` (185) | Static/SARIF and check annotations parsing: `parseStaticOutput`, `parseCheckRunAnnotations` (5,22). |
| `src/stages/static/process.ts` (138) | Subprocess command construction/execution and artifact parsing: `runCommand`, `commandFor`, `parseDownloadedArtifact` (16,26,52). |
| `src/stages/verify.ts` (1527) | Verifier execution, memo/vote and dispositions: `verifyTaskId`, `runVerifyStage`, `assessVerdict`, `applyVerdict` (42,188,803,819). |
| `src/stages/walkthrough.ts` (126) | Walkthrough parse/run: `parseWalkthrough`, `runWalkthrough` (29,74). |
| `src/rules/coderabbit.ts` (281) | Repo rules parsing/matching/IDs and diagnostics: `matchRules`, `parseCoderabbitConfig`, `ruleId` (17,137,261). |
| `src/rules/config.ts` (38) | Config filename set and resolution: `REPO_CONFIG_FILES`, `resolveRepoConfig` (1,13). |
| `src/rules/custom-agents.ts` (183) | Custom-agent resolution, matching, diagnostics: `resolveCustomAgents`, `matchesCustomAgent` (104,119). |
| `src/diff/map.ts` (182) | Maps old/new line positions: `mapOldToNew`, `mapBlobToBlob`, `LineMapResult` (7,25,81). |

## 2. External contracts a Rust port must reproduce

12 highest-salience contracts in owned code. **Exact** means byte/value compatibility; **semantic** means same observable behavior, not necessarily same implementation.

1. **Exact — rule IDs.** `src/rules/coderabbit.ts:261–265`; SHA-256 input construction and formatting must be followed exactly. Check current expression directly during implementation.
2. **Exact — finding fingerprints.** `src/state/db.ts:5600–5617` (outside surveyed source, cited dependency): SHA-1 of NUL-separated normalized repo, normalized path, `rule_id || kind`, normalized line text. `src/stages/filter.ts:111–130` consumes it.
3. **Exact — diff mapping output semantics.** `src/diff/map.ts:7–24,25–80,81–181`; result shapes and old/new line mapping are a consumer contract, exercised by `test/diff-map.test.ts`.
4. **Exact — static runner kinds and result shape.** `src/stages/static.ts:15–67`; kinds `ci|host|mise|docker`; result/projection fields.
5. **Semantic — static command invocation and output bounds.** `src/stages/static/process.ts:16–51`, `src/stages/static.ts:202–313`; preserve argument construction, environment allowlist, bounded process outcomes and parse behavior.
6. **Semantic — repo config lookup and filenames.** `src/rules/config.ts:1–38`; reads `.revu.yaml`, `.revu.yml`, `.coderabbit.yaml`, `.coderabbit.yml`; YAML field details in `src/rules/coderabbit.ts:95–259`.
7. **Exact — custom-agent matching and digest.** `src/rules/custom-agents.ts:8–37,104–182`; 10,000 code-point ceiling and SHA-256 over JSON array are observable identity inputs.
8. **Exact — gate hashes.** `src/stages/gate.ts:158–184`: prompt hash = SHA-256(prompt + NUL + signature); diff hash uses ordered file fields (inspect implementation to port exact field sequence).
9. **Exact — review cache/task identity helpers.** `src/stages/review.ts:334–383,1871–1880`; prompt digest, cache affinity and second-sample key must preserve their inputs/encoding.
10. **Exact — verify task identity and batch size.** `src/stages/verify.ts:42–46,171–176`; batch size is 5 and task ID construction must preserve hash inputs.
11. **Semantic — JSON fence parsing.** `src/stages/json-fence.ts:2–62`; supports fenced/unfenced extraction and strict/first-only options.
12. **Semantic — event/exit/DB/CLI commands.** Not defined in owned paths; must be taken from owning CLI/state areas, not inferred here. Stage progress/result types are local contracts in `review.ts:184–260`, `verify.ts:116–170`, `static.ts:35–67`.

No stage-local persistent database tables or CLI commands/flags were established from this area. Runtime prompt/registry paths are passed in by other areas; do not assume paths from stage names.

## 3. npm packages and Bun built-ins

Imports in owned paths use Node/Bun built-ins, not a clear stage-local npm package requirement. `Bun.spawn` in `src/rules/coderabbit.ts:233`; `Bun.file` in `src/stages/static/process.ts:77`, `src/stages/review.ts:2708`, `src/stages/verify.ts:1060`; `Bun.env` in `src/stages/static.ts:312`; `bun:ffi` dynamic import in `src/stages/equivalence-source.ts:35`. Crypto imports use `node:crypto` (for example `src/stages/equivalence-source.ts:1`, `src/stages/review.ts:1`), and `Buffer` is used by `finding-equivalence.ts:46`.

Suggested Rust equivalents: `std::process`/`tokio::process` for child processes, `std::fs`/`tokio::fs` for files, `std::env`, `sha1`/`sha2`, and `serde_json`. `bun:ffi` dependency purpose cannot be safely mapped from this survey; inspect that function before selecting a crate. No npm package list claimed without complete import audit.

## 4. Cross-area dependencies

Owned modules import from other source areas at `src/stages/review.ts:30`, `src/stages/fixcheck.ts:4`, and `src/stages/custom-agent-tasks.ts:2` (rules/diff). Other-source reverse imports were not exhaustively established in this bounded survey. Known cross-area behavior: `src/stages/filter.ts:111` consumes fingerprint helper from state; CLI orchestrates stage calls, and runner/context/memory/VCS/state provide stage inputs/results. Sibling surveys own those internals.

## 5. Tests covering the area

Direct imports of owned files were identified with `git grep`; 69 test files matched. Core direct regression tests include:

| Test | Lines | Pinned behavior |
|---|---:|---|
| `test/diff-map.test.ts` | not measured | Old/new blob and line mapping. |
| `test/filter.test.ts` | not measured | Filtering, suppression and verdict application. |
| `test/static.test.ts` | not measured | Static runner behavior. |
| `test/static-builtins.test.ts` | not measured | Builtin checks and failure projection. |
| `test/static-osv.test.ts` | not measured | OSV lockfile transport/check behavior. |
| `test/custom-agents.test.ts` | not measured | Custom-agent resolution/matching. |
| `test/phase1b.test.ts` | not measured | Rule matching and config resolution. |
| `test/review.test.ts` | not measured | Review planning/execution and findings. |
| `test/verify.test.ts` | not measured | Verification, dispositions and accounting. |
| `test/documentation-stage.test.ts` | not measured | Documentation inventory behavior. |
| `test/gate.test.ts` | not measured | Gate planning and execution. |
| `test/json-fence.test.ts` | not measured | JSON/fence extraction. |
| `test/walkthrough.test.ts` | not measured | Walkthrough parsing and execution. |

Line counts for matched tests were not collected; this file remains an investigation snapshot, not an exhaustive test catalogue.

## 6. Porting risks

1. **Subprocess semantics:** kill/reap, output bounds, timeout distinction and environment allowlist in `src/stages/static/process.ts:16–51` and `src/stages/static.ts:206–313`.
2. **Unicode limits:** custom-agent maximum is code points, not UTF-8 bytes (`src/rules/custom-agents.ts:8–37`).
3. **Path and line mapping:** preserve path normalization and diff edge cases (`src/diff/map.ts:25–181`; fingerprint normalization is `src/state/db.ts:5610–5615`).
4. **Canonical JSON and hash framing:** JSON serialization plus NUL separators affect decision/gate/review/cache IDs (`src/stages/decision-state.ts:21–60`, `src/stages/gate.ts:161–184`, `src/stages/review.ts:353–383`).
5. **Async behavior and partial results:** stages can return partial/failure outcomes and report progress; preserve ordering and accounting (`src/stages/review.ts:181–260`, `src/stages/verify.ts:116–170`, `src/stages/documentation.ts:109–152`).

## 7. Estimated Rust size

Application: **~10,800 source lines** (owned TS totals 10,?; measured files above sum to approximately 11k). Tests: **not determinable from collected line counts**. Justification: preserve the current module boundaries and stage behaviors; Rust may be more verbose for typed orchestration and subprocess handling.
