# IO survey

Scope: `src/input/**`, `src/output/**`, `src/ask/**`; reference checkout on `rust-rewrite`. Source contracts below are current code, not proposals. Line numbers refer to this checkout. No test/build run. `AGENTS.md` governs behavioral compatibility; its central contracts include stable Finding/fingerprint and `rule_id` formats, runner signatures, CLI events/exit codes, state DB/sandbox boundaries, and read-only reference investigation (root `AGENTS.md:1-153`).

## 1. Module inventory

Line count is `wc -l`. Responsibilities/symbols are compact summaries; key exports shown, not exhaustive for large type families.

### Input

| File (lines) | Responsibility; key exports |
|---|---|
| `src/input/chunk-cache.ts` (869) | Chunk-cache identity, validation, anchors/rebasing; `chunkCacheKey`, `chunkCacheKeyComponents`, `hunkContentHash`, `validateCachedGroupCorrespondence` (139-199, 540). |
| `src/input/chunk.ts` (1286) | Deterministic review chunking, attribution and rerun manifests; `chunkReviewInput`, `chunkRules`, recorded-input serializers/digests and reconstruction (247, 643-792, 1164-1186). |
| `src/input/declarations.ts` (216) | Lightweight declaration parsing and stable IDs; `parseDeclarations`, `declarationId` (40, 212). |
| `src/input/docs-contract-markdown.ts` (189) | Markdown prose-line extraction; `markdownProseLines` (11). |
| `src/input/docs-contract.ts` (592) | Documentation contract selection, task validation, estimates; `selectDocsContract`, `docsContractOwns`, `appendDocsContract`, `validateDocsContractTask` (228-545). |
| `src/input/docs-drift.ts` (700) | Documentation-change projection and finding gates; `projectDocumentationClaims`, `selectDocumentationProjections`, `prepareChunkDocumentation`, `gateDocumentationFinding`, rendering/parsing helpers (181-662). |
| `src/input/git.ts` (1449) | Git diffs, worktrees, snapshots and reviewed source; `prepareHeadWorktree`, input preparers, `parseUnifiedDiff`, `loadReviewedSources`, `git` (51-177, 579, 663, 1340). |
| `src/input/pack.ts` (988) | Prompt/context assembly, stable digests and bounded rendering; `framedDigest`, `promptDigest`, `prepareInputPack`, `assembleInputPack`, `wholeComparisonPack`, `inputPackCacheParts`, rendering helpers (30-56, 85-157, 243, 887-978). |
| `src/input/pr.ts` (389) | PR input/worktree preparation; `preparePrInput` (54). |
| `src/input/producer-consumer.ts` (556) | Producer/consumer prompt pair formatting; `producerConsumerPrompt`, `renderProducerConsumerPairs` (5-16). |
| `src/input/reviewed-source.ts` (71) | Validate reviewed source against diff; `validatesReviewedSource` (10). |
| `src/input/scan.ts` (240) | HEAD scan file/chunk selection; `prepareScanInput`, `scanReviewChunks`, `scanChunkId` (25, 115, 190). |
| `src/input/selection.ts` (367) | Ignore/config path selection and classification; `effectiveReviewIgnore`, `selectReviewInput`, `classifyFile`, `detectTrivialChange` (77-166). |

### Output and ask

| File (lines) | Responsibility; key exports |
|---|---|
| `src/output/custom-agent-footer.ts` (36) | Attribution/footer normalization; three `render/stripCustomAgent*` functions (12-24). |
| `src/output/debug-artifacts.ts` (143) | Bounded debug prompt/run artifact sink; `createDebugArtifactSink` (70). |
| `src/output/documentation.ts` (585) | Documentation output validation and rendering; `validateDocumentationOutput`, `documentationOutput` (93, 230). |
| `src/output/fix-prompt.ts` (159) | Fix-prompt formatting and prose comparison; `renderFixPrompt`, `renderSingleFindingFixPrompt`, `containsProse` (18-121). |
| `src/output/github.ts` (43) | GitHub review-plan construction; `buildGithubReviewPlan` (12). |
| `src/output/protocol.ts` (896) | Text/JSON/stream event protocol, validation, sinks; `OUTPUT_FORMATS`, `OutputEvent`, `finalJson`, `serializeFinalJson`, `validateOutputEvent`, `JsonEventSink` (42-64, 257, 399-415, 734, 833). |
| `src/output/question.ts` (82) | Ask question/answer text formatting; `questionText`, `renderQuestionAnswer` (6, 25). |
| `src/output/report.ts` (290) | Markdown report and terminal presentation; `writeMarkdownReport`, `renderReport`, `renderTerminal` (26, 65, 109). |
| `src/output/review-body.ts` (208) | PR review-body construction; `renderReviewBody` (148). |
| `src/output/stored-event.ts` (6) | Stored event type; `StoredOutputEvent` (3). |
| `src/output/suggestion-source.ts` (167) | Safely read source and prepare inline suggestions; `readSuggestionSource`, `prepareInlineSuggestions` (15, 110). |
| `src/output/suggestion.ts` (187) | Suggestion validation and GitHub suggestion rendering; `validateSuggestion`, `suggestionMatches`, `renderSuggestion` (78-155). |
| `src/output/summary.ts` (872) | PR summary/footer, static/cache/profile and billing renderers; `SUMMARY_MARKER`, `renderPrSummary`, `renderFooter`, `renderProfile`, cache diagnostics (21, 84, 313, 568, 650-731). |
| `src/ask/service.ts` (595) | Bounded read-only PR Q&A, citations and response parsing; `askPr`, `parseAskResponse`, `validateAskCitations` (81, 323, 350). |

## 2. External contracts a Rust port must reproduce

“Exact” means externally pinned values/bytes/fields; “semantic” allows implementation differences while preserving behavior. More detail/limits are in cited source; CLI wiring is outside ownership but included where it exposes this area.

1. **Ask CLI:** `revu ask <pr> <question>`, `--output-format text|json|stream-json`; interaction/help says one-shot, read-only, 2,000 Unicode code points, no linked repositories (`src/cli/index.ts:236-245`). Exact command/flags; semantic execution.
2. **Ask output:** terminal `ask.completed` event and payload are declared/built/validated at `src/output/protocol.ts:257-388,637-649` and `src/cli/ask.ts:74-120`; text/JSON/stream output and 262,144-byte event cap at `src/output/protocol.ts:42-64,399-411`. Exact event name, field/value schema and cap; rendered prose semantic unless tests pin it.
3. **Ask limits and citation safety:** max turns 20, question 2,000, answer 4,000, citations 16 (`src/ask/service.ts:21-24`); path/realpath/stat citation validation (`src/ask/service.ts:350-595`). Exact limits; semantic safety behavior.
4. **Prompt files at runtime:** `prompts/ask.md` (`src/ask/service.ts:4`); `prompts/finding-schema.md`, `prompts/input-pack.md` (`src/input/pack.ts:5-6`); `prompts/docs-contract.md` (`src/input/docs-contract.ts:5`); `prompts/producer-consumer.md` (`src/input/producer-consumer.ts:1`). Exact prompt content/ordering where included in model input.
5. **Pack format and digest:** pack constants include author-instruction max 2,000, volatile marker `<!-- revu:volatile -->`, histogram buckets 20, risk top entries 10, whole-comparison cap 200,000 bytes (`src/input/pack.ts:25-28,150`). `framedDigest(domain, components)` and `promptDigest(...bytes)` define digest entry points (`:30-54`); cache components at `:216-323`. Exact framing/inputs are implementation-specific; preserve value-for-value; inspect these functions when porting.
6. **Chunk/rerun persisted formats:** recorded input version 2, max 8 MiB, manifests and versioned schemas (`src/input/chunk.ts:8-9,101-148`); serialization, digest/ref and manifest digest functions at `:714-792,1164-1186`. Exact version/fields/digest outputs; no inferred schema beyond source.
7. **Chunk cache identity:** format version 2, component construction and key/bucket; hunk hash and documentation binding (`src/input/chunk-cache.ts:17,98-139,164-199`). Exact key inputs/encoding and cache correspondence must match source; do not substitute task ordinal/temp path without evidence (`:199-250`).
8. **Selection config formats:** review-ignore defaults and `.revu.yaml` resolution/selection; `picomatch` and YAML are used (`src/input/selection.ts:1-5,62-140`). Exact accepted config/schema behavior; paths must preserve filtering semantics.
9. **Git input/worktree contract:** input modes, snapshots, cleanups, diff parsing and object reads (`src/input/git.ts:51-498,579-662,978-1407`); `Bun.spawn` used for bounded Git subprocesses (`:1016,1124,1192,1291,1347`). Semantic behavior, exact parsed data/cleanup safety; subprocess/env/output bounds must match.
10. **Review and report file formats:** Markdown report and stable review body/suggestion formats (`src/output/report.ts:26-108`, `src/output/review-body.ts:148-208`, `src/output/suggestion.ts:144-187`); PR summary marker `<!-- revu:summary -->` (`src/output/summary.ts:21`). Marker and suggestion syntax exact; other wording semantic except tests.
11. **Suggestion source safety:** repo-relative path validation and source reading (`src/output/suggestion-source.ts:15-98`, `src/output/suggestion.ts:78-160`). Exact accepted path/line rules and GitHub suggestion format; unsafe paths must fail before read.
12. **State/DB/env/exit codes:** this area imports `StateDb` only in `src/ask/service.ts:17`; persistence schema/ownership belongs to `src/state` and is not specified here. Ask CLI maps errors/results to process exit status in `src/cli/ask.ts:130-177`, registered at `src/cli/index.ts:236-247`; exact code values should be taken from those branches, not inferred. No area-specific environment variables identified in these files.

## 3. npm packages and Bun built-ins

| Dependency/use | Evidence | Suggested Rust equivalent |
|---|---|---|
| `picomatch` glob matching for ignore/path selection | `src/input/selection.ts:1,77-140`; package version `package.json:51` | `globset` |
| `yaml` parsing repository config | `src/input/selection.ts:2,77-140`; package version `package.json:53` | `serde_yaml` or maintained YAML crate; verify compatibility with project schema |
| `mdast-util-from-markdown`, `mdast-util-gfm`, `micromark-extension-gfm` parse GFM markdown prose | `src/input/docs-contract-markdown.ts:1-3`; versions `package.json:48-50` | `pulldown-cmark` with GFM options/extensions; verify AST/prose parity |
| `node:crypto` hashing/UUID, Node fs/path/os built-ins | Imports in `src/input/*`, `src/output/*`, `src/ask/service.ts:1-4` | Rust std filesystem/path/process plus `sha2`/`hex` and `uuid` crates as needed |
| `Bun.spawn` for git subprocesses | `src/input/git.ts:28,1016,1124,1192,1291,1347`; `src/input/pr.ts:286` | `std::process::Command` / async process runtime |
| `bun:ffi` `dlopen` for suggestion-source system call | `src/output/suggestion-source.ts:31-35` | Prefer standard file-descriptor APIs (`rustix`/`nix`) with equivalent no-follow/safe-read semantics |
| `commander` CLI dependency is present but not imported by this area | `package.json:46`; command registration in `src/cli/index.ts:236-245` | `clap` (CLI layer, outside this area) |

## 4. Cross-area dependencies

- `src/ask` imports `config`, `control`, `cost`, `cost-guard`, `model-overrides`, `path`, `providers`, `runner`, `state`, `types`, `vcs`; also `src/input/{git,pack,pr}` (`src/ask/service.ts:5-19`).
- `src/input` imports `types`, `context`, `memory`, `rules`, `stages`, `path`, `child-env`, `profile`, `vcs`, and output suggestion types (`src/input/*.ts` imports, especially `git.ts:5-10`, `pack.ts:7-23`, `pr.ts:4-8`). Internal input modules are interdependent.
- `src/output` imports `types`, `cost`, `memory`, `runner`, `stages`, `vcs`, `provenance`, `control`, and input chunk types; ask result is imported by `output/question.ts` (`src/output/protocol.ts:1-40`, `question.ts:1-3`). Internal output modules depend on one another.
- Other areas importing this area include `src/cli` (ask/input/output entry points), stages (pack/chunk/docs helpers), `src/feedback`, `src/state`/`src/bench` (serialized input/cache), and `src/tui` through CLI ask/output protocol. Cross-area import graph is not exhaustively mapped.

## 5. Tests covering the area

Direct/primary tests below exercise the owned modules. Line counts are exact from `wc -l`; descriptions indicate the contract area from test names/imports, not a claim that each test exhaustively covers the module.

| Test file (lines) | Behavior pinned |
|---|---|
| `test/ask-agent.test.ts` (121) | Ask agent/tool wiring. |
| `test/ask-cli.test.ts` (208) | Ask CLI modes and output. |
| `test/ask-lifecycle.test.ts` (668) | Ask lifecycle and terminal outcomes. |
| `test/ask-service.test.ts` (113) | Ask service response flow. |
| `test/ask-validation.test.ts` (220) | Ask question/citation validation. |
| `test/input-git.test.ts` (873) | Git parsing, inputs, worktree safety. |
| `test/input-pack.test.ts` (1432) | Pack rendering, ordering, budgets/digests. |
| `test/input-selection.test.ts` (402) | Ignore, classification and trivial changes. |
| `test/chunk.test.ts` (717) | Chunk ownership/bounds and rerun manifests. |
| `test/chunk-cache.test.ts` (610) | Cache identity/correspondence/rebase. |
| `test/declarations.test.ts` (228) | Declaration parsing and IDs. |
| `test/docs-contract.test.ts` (1217) | Documentation contracts/tasks. |
| `test/docs-drift.test.ts` (446) | Documentation projection/gating. |
| `test/output-documentation.test.ts` (485) | Documentation output validation/rendering. |
| `test/output-protocol.test.ts` (1981) | Event schema, serialization and sink bounds. |
| `test/fix-prompt.test.ts` (257) | Fix prompt exact content/ordering. |
| `test/report-render.test.ts` (262) | Report/terminal rendering. |
| `test/review-body.test.ts` (272) | PR review body rendering. |
| `test/suggestion.test.ts` (358) | Suggestion validation/rendering. |
| `test/summary.test.ts` (1384) | Summary/footer/stats rendering. |
| `test/producer-consumer.test.ts` (1147) | Producer/consumer prompt pairing. |
| `test/reviewed-source.test.ts` (190) | Reviewed-source validation. |

Other import-based related tests exist (for example `test/scan.test.ts`, `test/local-cache.test.ts`, `test/github-questions-render.test.ts`); list above is the direct suite subset, not every transitive consumer.

## 6. Porting risks

1. **Git subprocess discipline:** `Bun.spawn` paths, sanitized env, bounded output/time, binary stdout and cleanup are safety contracts (`src/input/git.ts:5,1016-1407`; `src/input/pr.ts:286`). Rust process handling must preserve kill/reap/error distinctions.
2. **Path/symlink safety:** citation and suggestion reads use repo-relative checks, realpaths and file metadata (`src/ask/service.ts:350-595`; `src/output/suggestion-source.ts:15-98`). Unicode and platform-specific absolute/drive/UNC paths can diverge.
3. **Bytes vs Unicode counts:** ask question limit is Unicode code points, whereas prompt/artifact and event caps are bytes (`src/ask/service.ts:21-24`; `src/output/protocol.ts:64`; `src/output/debug-artifacts.ts:16-18`). Rust string scalar counting and UTF-8 byte limits must remain distinct.
4. **Canonical digest inputs:** framed hashes, cache keys, recorded input and manifests depend on exact field ordering/framing/serialization (`src/input/pack.ts:30-54`; `src/input/chunk.ts:714-792`; `src/input/chunk-cache.ts:139-250`). JSON/YAML key order and omitted/null distinctions can invalidate persisted cache data.
5. **Output rendering/float formatting:** summary/report/suggestion text is user-visible and often snapshot-pinned; cost money formatting and event validation/caps are explicit (`src/output/summary.ts:84-84,313-368,731-872`; `src/output/protocol.ts:399-415,734-896`). Preserve rounding, ordering, newline and Unicode behavior.

## 7. Estimated Rust size

- **Application:** ~11,000 Rust lines. The owned TS source totals 12,334 lines; allow moderate reduction from stronger types while retaining parsing, safe Git I/O, deterministic rendering, cache schemas and protocol validation.
- **Tests:** ~8,000 Rust lines. The listed direct tests total 13,591 TS lines; Rust test fixtures/helpers should reduce duplication but exact-format and boundary contracts warrant substantial regression coverage.
