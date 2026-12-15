# State-feedback survey

Scope: `src/state/**`, `src/feedback/**`, `src/scan/**`, `src/fix/**`; reference checkout branch `rust-rewrite`. Source facts are current-code observations, not inferred completion claims. Line counts use `wc -l`; line references below refer to this checkout. No source files were changed; no tests/builds run. `AGENTS.md` directs preservation of finding/fingerprint and `rule_id` formats, CLI events/exit codes, DB/sandbox boundaries, and runtime prompt sourcing (`AGENTS.md:10-28,32-34,55-76,90-103`).

## 1. Module inventory

Key symbols are selected exported API, not an exhaustive member listing.

### `src/state`

| File (lines) | Responsibility; exported symbols |
|---|---|
| `src/state/db.ts` (6322) | SQLite schema/migrations and persistent state operations; `StateDb`, state and scan/feedback/run/TUI types, `defaultStatePath`, `findingFingerprint` (`:136-733,736,5592-5617`). |
| `src/state/retention.ts` (290) | Artifact-retention schema, availability, pruning and compaction; `RetentionPolicy`, `createRetentionTables`, `assertArtifactAvailable`, `pruneArtifacts`, `compactDatabase` (`:3-32,138,273`). |
| `src/state/subscription.ts` (514) | Shared subscription admission/cooldown coordination; `SubscriptionCooldown`, `SubscriptionLimitError`, `SubscriptionCoordinator` (`:11-16,124`). |
| `src/state/subscription-barrier.ts` (98) | Cross-process subscription barrier file; `readSubscriptionBarrier`, `writeSubscriptionBarrier` (`:23,54`). |

### `src/feedback`

| File (lines) | Responsibility; exported symbols |
|---|---|
| `src/feedback/classify.ts` (244) | Feedback classification, learning extraction, diff-touch and directive parsing; `Classification`, `LearningCandidate`, `classifyBatch`, `extractLearningCandidate`, `regexClassify`, `parseFencedJson`, `lineTouched`, `diffTouchesOriginalLine`, `directiveScope` (`:9-28,59-244`). |
| `src/feedback/command-delivery.ts` (332) | Replay-safe command response delivery; `CommandDeliveryOptions`, `commandDeliveryDelay`, `commandReplyMarker`, `markedCommandReply`, `deliverCommand` (`:24,41-56,141`). |
| `src/feedback/command-executor.ts` (927) | PR command authorization/execution/recovery orchestration; `CommandReviewIntent`, options/result, `processPrCommands`, `processPrCommand`, `recoverCommandDelivery` (`:86-164,258,668`). |
| `src/feedback/command-host.ts` (132) | Host adapter wiring command execution; `CommandHostInput`, `buildCommandHost`, re-export `reviewModelOverrides` (`:12,32`). |
| `src/feedback/command-reactions.ts` (500) | Add/complete/remove/recover command reactions; `addCommandEyes`, `completeCommandReactions`, `removeCommandEyes`, `recoverCommandEyes` (`:158,258,474,486`). |
| `src/feedback/commands.ts` (62) | `@revu` command grammar, bounds and digest; `CONTROL_COMMANDS`, `COMMANDS`, `parseCommand`, `isCommandReply`, `questionRefusal`, `commandDigest` (`:3-9,17-60`). |
| `src/feedback/finding.ts` (36) | Convert/select open review-thread findings; `findingFromThread`, `selectOpenThreadFindings` (`:7,28`). |
| `src/feedback/run.ts` (2) | Public façade re-exporting `FeedbackOptions`, `FeedbackResult`, `runFeedback` (`:1-2`). |
| `src/feedback/threads.ts` (737) | Feedback collection, classification, learning/outcome persistence and thread lifecycle; `FeedbackResult`, `FeedbackOptions`, `runFeedback`, `isRevuAuthored`, `findingFromThread` (`:31-65,565,690`). |
| `src/feedback/triage.ts` (363) | TUI finding triage, learning proposal and recovery/undo; `TriageOutcome`, deps/input types, `proposeReject`, `applyTriage`, `undoLastTriage`, `recoverTriage` (`:15-45,81-107`). |
| `src/feedback/trust.ts` (87) | Actor normalization/trust and command authorization; `normalizeLogin`, `isRevuAuthored`, `isTrustedActor`, `isPrivilegedActor`, `isSpendTrustedActor`, `authorizeCommand` (`:12-49`). |

### `src/scan`

| File (lines) | Responsibility; exported symbols |
|---|---|
| `src/scan/apply-resolution.ts` (114) | Resolve scan finding lifecycle against current tree; `ScanResolutionApplyResult`, `resolveAndApplyScanFindings` (`:7-18`). |
| `src/scan/codeowners.ts` (133) | Bounded CODEOWNERS load/parse/match and safety validation; limits, `CodeownersRule`, `Codeowners`, `loadCodeowners`, `parseCodeowners`, `matchCodeowners`, `isSafeRepoPath`, `validOwner` (`:4-25,51-95`). |
| `src/scan/git-reader.ts` (86) | Exact tree snapshot and Git blob reads; `ScanTreeSnapshot`, `prepareScanTreeSnapshot`, `scanTreeSnapshot`, `scanBlobReader` (`:6-47`). |
| `src/scan/issues.ts` (462) | Scan issue projection/reconciliation and managed marker/body; limits/interfaces, `reconcileScanIssues`, `canonicalScanIssueRepo`, `scanIssueMarker`, `hasScanIssueIdentity`, `scanIssueManagedBody` (`:4-55,112-131`). |
| `src/scan/ownership.ts` (163) | CODEOWNERS/blame/fallback ownership resolution; `OwnerResolution`, `ResolveOwnershipOptions`, `resolveOwnership`, `parseBlameOwner` (`:10-45,80`). |
| `src/scan/persist.ts` (238) | Assemble and commit persistent scan write plans and issue sync; state/input/options/result types, `persistScanFindings` (`:14-57`). |
| `src/scan/renames.ts` (139) | Determine path fates from Git rename data; `ScanPathFate`, `scanPathFates`, `parseScanPathFates` (`:9-16,93`). |
| `src/scan/resolve.ts` (225) | Map findings through blobs/line changes; blob and resolution types, `scanBlobMapper`, `resolveScanFinding`, `resolveScanFindings` (`:6-47,144`). |

### `src/fix`

| File (lines) | Responsibility; exported symbols |
|---|---|
| `src/fix/agent.ts` (65) | Fixer prompt/agent turn budget and invocation; `FIXER_MAX_TURNS`, `FixerRunMetadata`, `RunFixerOptions`, `fixPrompt`, `runFixer` (`:6-28`). |
| `src/fix/diff.ts` (192) | Validate proposed changed files and mint bounded immutable write scope; `DENIED_PATH`, `FixFile`, `FixDiffResult`, `inspectFixDiff`, `trackedEntry`, `safePath`, `prepareWriteScope` (`:7-25,129-170`). |
| `src/fix/identity.ts` (44) | Deterministic safe branch/commit identity; `FixBranchNameInput`, `fixBranchName`, `fixCommitMessage`, `safeGitBranch` (`:4-30`; receipt hash `:42-44`). |
| `src/fix/plan.ts` (83) | Turn findings into fix targets/prompt plan; `FixTarget`, `FixPlan`, `buildFixPlan` (`:4-18`). |
| `src/fix/publish.ts` (235) | Prepare and publish commit/PR changes with abort controls; `PublicationAborted`, publication types, `publishPreparedFix` (`:9-35`). |
| `src/fix/run.ts` (329) | Fix command orchestration, validation, verification and publication; `FixCommandInput`, `FixCommandResult`, `runFixCommand`, `composeFixPrompt` (`:15-53,240`). |
| `src/fix/verify.ts` (95) | Run bounded validation of a prepared fix; `FixVerifyResult`, `FixVerifyOptions`, `runFixVerify` (`:6-18`). |

## 2. External contracts a Rust port must reproduce

Exact = value/byte/field compatibility; semantic = implementation may differ while behavior is preserved. CLI registration is in sibling `src/cli`; cited only for exposed area contracts.

1. **State location and override:** `REVU_STATE_PATH` must be absolute; otherwise `~/.local/state/revu/state.db` (`src/state/db.ts:5592-5599`). Exact path/validation; tests use sandboxed `HOME` and `REVU_STATE_PATH`, never user DB (`AGENTS.md:73-76`).
2. **SQLite identity and concurrency:** SQLite state is migrated/versioned and schema verified; open enables foreign keys, `busy_timeout=5000`, WAL (`src/state/db.ts:739-752`; migration starts `:4395-4400`). Exact persisted schema/version/migration semantics; Rust must not invent incompatible tables.
3. **Core DB records:** `prs`, `findings`, `runs` declarations include PK/FK and columns (`src/state/db.ts:4397-4399`); scan identity is `(repo,fingerprint)`, original/current coordinates and lifecycle fields are represented by `ScanFindingInput/Row` (`:350-403`) and scan table migration (`:4563-4570`). Exact stored values/keys; code tables must be taken from all migrations, not only this excerpt.
4. **Finding fingerprint:** SHA-1 hex of NUL-joined `normRepo(repo)`, normalized `path(file)`, `rule_id || kind`, and normalized line text (`src/state/db.ts:5600-5617`, helpers `:5632-5637,5670-5673,5688-5691`). Exact; stable fingerprints must not be regenerated differently.
5. **Feedback command digest/grammar:** SHA-256 hex of raw comment body; recognized commands `review|ultrareview|ignore|fix|question`, 8192 UTF-8-byte body bound, 2000 Unicode-code-point question and 8000-byte constant (`src/feedback/commands.ts:3-9,17-60`). Exact digest and command values/bounds; parsing semantics as code.
6. **Scan issue identity and resolution:** managed marker identity and canonical repository/body generation are in `src/scan/issues.ts:112-151`; accepted SHA fingerprint marker constraints and reconciliation/update behavior `:55-110`; incomplete/unverifiable scans cannot close findings (source persistence path `src/scan/persist.ts:57-238`). Exact marker/fingerprint identity; semantic safety rule. (Check lines in current file for exact behavior.)
7. **CODEOWNERS behavior and bounds:** precedence, parsing, matching, safe paths, limits 3 MiB/10,000 lines/5,000 rules/100 owners/100 diagnostics (`src/scan/codeowners.ts:4-7,25-95`; ownership fallback in `src/scan/ownership.ts:45-79`). Exact precedence/output values and limits; semantic matching behavior.
8. **Fix branch identity:** SHA-256(comment_id) first 8 lowercase hex in generated `prefix/pr-{pr}-{head12}-{receipt}`; SHA must be 40 lowercase hex and branch validated (`src/fix/identity.ts:11-18,30-44`). Exact branch/commit text and hash inputs.
9. **Fixer/write safety:** fixer cap 40 turns and bundled `prompts/fix.md` (`src/fix/agent.ts:2,6-7,28-65`); only host-minted immutable `writeScope`, `edit_file` sole write tool (`AGENTS.md:55-56`). Exact tool authority/budget; semantic allowlist and filesystem checks (`src/fix/diff.ts:25-191`).
10. **Prompt files:** classification reads `prompts/classify-reply.md` and `prompts/extract-learning.md` (`src/feedback/classify.ts:1-3`); fixer reads `prompts/fix.md` (`src/fix/agent.ts:1-7`). Exact contents/assembly in runtime model input.
11. **Feedback trust and replay:** command authorization precedes receipt/reply effects (`src/feedback/commands.ts:17-24`; trust APIs `src/feedback/trust.ts:12-87`); command receipts/reactions and delivery recovery persisted by state/command modules (`src/state/db.ts:206-259`; `src/feedback/command-delivery.ts:41-56,141-332`; `src/feedback/command-executor.ts:164-257,668-927`). Exact markers/status identifiers; semantic retry ordering and idempotence.
12. **Scan settings and run surface:** `revu scan` options and exit/event interface are owned by sibling `src/cli/scan.ts`/`src/cli/index.ts`, not surveyed here; current scan contract states plain scan stateless/cache-disabled, persistence opt-in, and DB persistence failure fatal after report. Exact flags/events/exit values cannot be fully determined from owned paths; inspect CLI/output survey before porting. Scan uses shared `runs` records, not a dedicated `scan_runs` table (`src/state/db.ts:4399`; scan persistence APIs in `src/scan/persist.ts:14-238`).

## 3. npm packages and Bun built-ins

| Package/API | Use and source evidence | Suggested Rust equivalent |
|---|---|---|
| `bun:sqlite` | `Database` state access/migrations/transactions (`src/state/db.ts:1,736-752`; `src/state/retention.ts:1`) | `rusqlite` with bundled SQLite only if deployment requires it; preserve SQLite semantics. |
| `yaml` | Persisted learning/config data parsing in DB (`src/state/db.ts:7`; actual use should be checked near call sites) | `serde_yaml` or maintained YAML parser; match accepted subset. |
| `zod` | Classifier response schema validation (`src/feedback/classify.ts:1,113-124`) | `serde` plus explicit validation / `validator`. |
| `node:crypto` | SHA-1/SHA-256 and UUIDs (`src/state/db.ts:2`; `src/feedback/commands.ts:1`; `src/fix/identity.ts:1`) | `sha1`, `sha2`, `uuid` crates. |
| Node `fs`, `fs/promises`, `path`, `os`, `perf_hooks` | State file safety/default path, locking/barrier, fix path checks and scan config reads (`src/state/db.ts:3-6`; `subscription.ts:2`; `subscription-barrier.ts:12-13`; `src/fix/diff.ts:1-2`; `src/scan/codeowners.ts:1-2`) | Rust stdlib plus `rustix`/`cap-std` for no-follow/capability filesystem operations. |
| `Bun.spawn`, `Bun.concatArrayBuffers`, `TextDecoder` | Blame subprocess and UTF-8 output assembly (`src/scan/ownership.ts:96,143`); original-line diff subprocess (`src/feedback/classify.ts:125-165`) | `std::process::Command` / `tokio::process`; explicit bounded byte buffers and UTF-8 decoding. |
| `node:crypto.randomUUID` | IDs for feedback command receipts/actions (`src/feedback/command-delivery.ts:1`, `command-executor.ts:1`, `command-reactions.ts:1`, `threads.ts:1`) | `uuid`. |
| `picomatch` / `yaml` for scan | No direct import found in `src/scan`; CODEOWNERS has in-house matching (`src/scan/codeowners.ts:51-95`). | No package port needed absent additional callers. |

No other npm package imports were found in owned source. `commander` is CLI-layer and not imported by this area.

## 4. Cross-area dependencies

Imports from this area to sibling `src` directories (internals not surveyed):

- `src/state` → `src/bench`, `src/cost`, `src/feedback`, `src/input`, `src/memory`, `src/output`, `src/provenance`, `src/runner`, `src/types`, `src/webhook` (`src/state/db.ts:15-125`); subscription files → `src/runner` (`src/state/subscription.ts:7-9`, `subscription-barrier.ts:14`).
- `src/feedback` → `src/cli`, `src/config`, `src/cost`, `src/fix`, `src/input`, `src/memory`, `src/model-overrides`, `src/output`, `src/runner`, `src/stages`, `src/state`, `src/types`, `src/vcs`, `src/webhook` (`src/feedback/*.ts` imports; e.g. `threads.ts:3-29`, `command-executor.ts:3-30`, `triage.ts:8-13`).
- `src/scan` → `src/child-env`, `src/diff`, `src/input`, `src/state`, `src/types`, `src/vcs` (`src/scan/*.ts` imports; e.g. `persist.ts:1-13`, `resolve.ts:1-4`, `issues.ts:1-2`).
- `src/fix` → `src/control`, `src/cost`, `src/input`, `src/output`, `src/runner`, `src/types`, `src/vcs` (`src/fix/*.ts` imports; e.g. `run.ts:1-11`, `diff.ts:1-4`, `agent.ts:1-4`).

Other source areas importing owned modules:

- `src/cli` orchestrates state, feedback and scan and exposes fix/feedback commands; examples `src/cli/feedback.ts`, `src/cli/scan.ts`, and state impact graph. `StateDb` has very broad callers: GitNexus impact reports 175 upstream symbols, 95 direct callers, 27 processes, risk `CRITICAL` (analysis target `StateDb`, base checkout index; use as an impact warning, not exhaustive dependency list).
- `src/stages` imports state and fix verification; `src/memory` imports state/learning paths; `src/webhook` and `src/tui` depend on state/feedback command lifecycle; these areas are cross-area consumers only and are not surveyed internally.

## 5. Tests covering the area

The following primary direct suites import owned modules by filename or test subject. Counts are `wc -l`; not every indirect caller test is listed. These file imports and lengths were checked; no tests executed.

| Test file (lines) | Behavior pinned |
|---|---|
| `test/state.test.ts` (4592) | DB state lifecycle, schemas, transactions and persistence. |
| `test/database-retention.test.ts` (488) | Artifact retention and compaction. |
| `test/state-isolation.test.ts` (208) | Repository/state isolation. |
| `test/state-readonly-snapshot.test.ts` (275) | Safe read-only DB snapshots. |
| `test/state-fix-migration.test.ts` (120) | Fix state schema migration. |
| `test/state-fix-recovery.test.ts` (100) | Fix recovery state transitions. |
| `test/state-effect-retry.test.ts` (156) | Durable effect retry. |
| `test/state-command-delivery.test.ts` (264) | Command delivery state. |
| `test/state-command-maintenance.test.ts` (236) | Command maintenance. |
| `test/state-command-withdrawal.test.ts` (320) | Command withdrawal state. |
| `test/subscription-barrier.test.ts` (71) | Cross-process subscription barrier. |
| `test/feedback.test.ts` (2232) | Feedback lifecycle, learning/outcome recording and replay behavior. |
| `test/feedback-classify.test.ts` (333) | Classification, extraction, scope and touched-line behavior. |
| `test/feedback-vcs.test.ts` (928) | Feedback VCS integration and trusted thread behavior. |
| `test/commands.test.ts` (120) | Command grammar, limits and digest. |
| `test/triage.test.ts` (343) | Triage proposals, apply/undo and recovery. |
| `test/command-executor.test.ts` (1817) | PR command authorization and execution. |
| `test/command-executor-delivery.test.ts` (880) | Command delivery idempotence/retry. |
| `test/command-delivery-recovery.test.ts` (609) | Command recovery after interrupted delivery. |
| `test/command-host.test.ts` (153) | Command host wiring. |
| `test/command-lifecycle-acceptance.test.ts` (903) | End-to-end command lifecycle contracts. |
| `test/scan-cli.test.ts` (703) | Scan command behavior (CLI boundary). |
| `test/scan-state.test.ts` (438) | Scan DB lifecycle/state identity. |
| `test/scan-persist.test.ts` (1055) | Atomic persistence and scan lifecycle. |
| `test/scan.test.ts` (248) | Scan preparation/chunk behavior. |
| `test/scan-issues.test.ts` (566) | Issue marker/reconciliation behavior. |
| `test/scan-ownership.test.ts` (261) | CODEOWNERS/blame ownership. |
| `test/scan-resolution.test.ts` (223) | Finding resolution mapping. |
| `test/scan-resolution-apply.test.ts` (201) | Applying resolutions to persisted findings. |
| `test/scan-renames.test.ts` (169) | Rename/path-fate parsing. |
| `test/scan-git-reader.test.ts` (64) | Exact tree/blob reader. |
| `test/fix-agent.test.ts` (110) | Fixer invocation/limits. |
| `test/fix-diff.test.ts` (193) | Safe diff and write-scope validation. |
| `test/fix-plan.test.ts` (141) | Fix planning. |
| `test/fix-run.test.ts` (730) | Fix orchestration outcomes and accounting. |
| `test/fix-publish.test.ts` (328) | Publication and abort behavior. |
| `test/fix-verify.test.ts` (103) | Fix validation subprocess. |
| `test/fixcheck.test.ts` (2646) | Adjacent staged fix-check integration (not `src/fix` module tests). |

Additional state consumers are numerous (DB impact analysis); tests not exhaustively mapped by filename. Full source/test line totals cannot be reliably attributed to the direct tests alone.

## 6. Porting risks

1. **Database migration compatibility and serialization:** large evolving migration chain, WAL/busy behavior, transactions, JSON/YAML payloads and legacy layouts must remain readable (`src/state/db.ts:739-752,4395-4715`; `src/state/retention.ts:23-44`).
2. **Durable async ordering/idempotence:** feedback persists receipts/effects around external VCS calls; recover/lease/ack ordering and retry boundaries are observable (`src/feedback/threads.ts:65-200`; `command-delivery.ts:141-332`; `command-executor.ts:164-257,668-927`).
3. **Path and symlink safety:** state snapshots, fixer write scope and scan CODEOWNERS/source reads rely on no-follow checks, repo-relative validation, realpath and allowlists (`src/state/db.ts:755-774`; `src/fix/diff.ts:25-191`; `src/scan/codeowners.ts:84-110`).
4. **Unicode vs bytes and subprocess streams:** command-body bytes differ from question code-point limits (`src/feedback/commands.ts:7-9,23-48`); scan blame and feedback diff invoke subprocesses and decode bounded output (`src/scan/ownership.ts:96-143`; `src/feedback/classify.ts:125-165`).
5. **Hash and persisted JSON fidelity:** fingerprint/command/fix identity hashes depend on exact normalized strings, separators, bytes, and casing (`src/state/db.ts:5600-5617`; `src/feedback/commands.ts:60-62`; `src/fix/identity.ts:11-18,42-44`). JSON key order, omitted/null distinctions, and Unicode normalization can invalidate identities.

## 7. Estimated Rust size

- **Application:** approximately 12,000–15,000 Rust lines. Owned TypeScript is 13,249 lines; SQLite state and safety-heavy scan/fix logic dominate, while stronger types may offset but not remove detailed contract handling.
- **Tests:** approximately 10,000–15,000 Rust lines. The directly identified suites above total 21,544 TypeScript lines; Rust fixtures can reduce boilerplate, but migration, retry, path safety, and identity regression cases remain substantial.
