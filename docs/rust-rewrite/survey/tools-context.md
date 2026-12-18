# tools-context survey

Read-only survey of `src/tools`, `src/context`, `src/memory`, and `src/vcs`. Lines below refer to the TypeScript reference implementation in this checkout. No tests/builds were run.

## 1. Module inventory

| File | Lines | Responsibility; key exported symbols |
|---|---:|---|
| `src/tools/budget.ts` | 33 | Weighted tool budget/exhaustion latch; `BudgetMeter`, `BUDGET_EXHAUSTED`. |
| `src/tools/edit.ts` | 197 | Host-scoped fixer mutation; `createEditTool`, `validWriteScope`, `EditResult`. |
| `src/tools/evidence.ts` | 136 | Sanitized, bounded tool-call evidence/targets; `EvidenceRecorder`. |
| `src/tools/git.ts` | 195 | Fixed-allowlist read-only Git tool; `createGitTool`, `GitResult`. |
| `src/tools/gitnexus.ts` | 242 | GitNexus impact/context agent tools, trusted config and bounded result; `gitnexusImpact`, `gitnexusContext`. |
| `src/tools/index.ts` | 9 | Public barrel exports tools modules. |
| `src/tools/path.ts` | 57 | Canonical worktree/path containment and ignore checks; `canonicalWorktreeRoot`, `resolveToolPath`. |
| `src/tools/policy.ts` | 82 | Ignore-pattern normalization, offered-tool filtering, trusted/bound GitNexus policy; `normalizeToolPolicy`, `offeredTools`, `trustedGitNexusConfig`, `boundGitNexusConfig`, `TOOL_LAYER_VERSION`. |
| `src/tools/process.ts` | 98 | Bounded child process, timeout/abort/output handling; `runProcess`, `ProcessResult`. |
| `src/tools/read.ts` | 238 | Bounded line and declaration readers; `readFile`, `readSignatures`. |
| `src/tools/search.ts` | 335 | Sandboxed grep/glob/list tools; `createSearchTools`, `grep`, `glob`, `list`. |
| `src/tools/types.ts` | 27 | Tool/context/config type contract; `ToolContext`, `ToolDefinition`, `GitNexusToolConfig`. |
| `src/context/git.ts` | 425 | Git-derived risk/caller evidence and excerpts; `GitContextProvider`, `hasUnaccountedGitNexusHunkRows`. |
| `src/context/gitnexus-response.ts` | 25 | Extract JSON prefix from GitNexus text; `jsonPrefix`. |
| `src/context/gitnexus-snapshot-diagnostics.ts` | 62 | Snapshot phase timing/diagnostics; `SNAPSHOT_PHASES`, `SnapshotDiagnostics`, `snapshotTimings`. |
| `src/context/gitnexus-snapshot-process.ts` | 174 | Snapshot child process lifecycle; `SnapshotCommand`, `SnapshotProcess`, `runSnapshotProcess`, `SnapshotCleanupError`. |
| `src/context/gitnexus-snapshot-progress.ts` | 140 | Parse/report analyzer progress; `SnapshotProgress`, `snapshotProgressStream`. |
| `src/context/gitnexus-snapshot-session.ts` | 225 | Snapshot MCP session lifecycle; `SnapshotSession`, `snapshotMcpSession`. |
| `src/context/gitnexus-snapshot.ts` | 1,110 | Isolated PR-head graph preparation, provenance validation/cache identity/session binding; `SNAPSHOT_LIMITS`, `snapshotEnvironment`, `resolveSnapshotAnalyzer`, `prepareGitNexusSnapshot`, snapshot types. |
| `src/context/gitnexus.ts` | 1,088 | GitNexus context provider and MCP JSON-RPC transport; `GitNexusContextProvider`, `withMcpSession`, `decodeBounded`, `McpCall`. |
| `src/context/linked.ts` | 421 | Bounded linked-checkout consumer evidence; `collectLinkedTargets`, `linkedConsumers`, `LinkedEvidence` and caps. |
| `src/context/provider.ts` | 47 | Context-provider interface and UTF-8 output cap; `ContextProvider`, `boundProviderText`, `PROVIDER_READ_CAP_BYTES`. |
| `src/context/qmd.ts` | 216 | Optional bounded QMD search evidence; `qmdEvidence`, `qmdQuery`, `runQmd`, QMD limits/types. |
| `src/memory/file.ts` | 103 | File-backed learning/outcome memory and in-memory outcome store; `FileMemoryProvider`, `InMemoryOutcomeStore`. |
| `src/memory/hindsight.ts` | 396 | Hindsight HTTP client, recall/retention contracts; `HindsightClient`, `HindsightMemoryProvider`, `RecallHit`, `RecallResult`, `HindsightApiError`. |
| `src/memory/learnings.ts` | 611 | Strict YAML learning store, SQLite-backed mutation coordination, hashes/locks; `LearningStore`, `learningRecordHash`, `encodeRepoKey`, `canonicalLearningPath`, strict parsers. |
| `src/memory/provider.ts` | 43 | Memory-provider contract; `MemoryProvider`, retention context/result, `recallQueryCap`. |
| `src/vcs/gh.ts` | 1,833 | GitHub `gh` CLI / GraphQL VCS implementation; `GhVcsProvider`, `ALL_THREADS_QUERY`. |
| `src/vcs/provider.ts` | 441 | Provider-neutral PR/review/thread/issue/write contracts and render helpers; `VcsProvider`, `PrRef`, `PrInfo`, `ReviewPostOptions`, markers/body helpers. |

Source total: 9,009 lines / 28 files (`wc -l src/tools/*.ts src/context/*.ts src/memory/*.ts src/vcs/*.ts`).

## 2. External contracts a Rust port must reproduce

Top 12 contracts; *exact* means preserve externally observed spelling/value/bytes, *semantic* means preserve behavior while implementation may differ.

1. **Sandboxed reads and path policy — exact semantics.** `src/tools/path.ts:19-49` rejects absolute, backslash, control, parent and `.git` segments, ignored paths, unresolved/out-of-root paths, and returns canonical repository-relative slash paths. `src/tools/read.ts:9-12,14-25,55-62,85-90` defines `read_file(path,start_line?,end_line?)` and `read_signatures(path)`, max 400 lines/256 KiB/2,000 chars per line, exact truncation notice; result shape at `src/tools/read.ts:33-53`.
2. **Only immutable fixer write scope can mutate — exact.** `src/tools/edit.ts:12-22,28-43,45-81,83-96` strict input `{path,old_text,new_text}`, error enum, exact frozen root/files/mode/permissions validation and one-file allowlist; only exact unique old-text replacement, limits and atomic temp+rename at `src/tools/edit.ts:123-186`. Runtime boundary “edit_file only” and read-only agents: `AGENTS.md:55-61`.
3. **Tool names/policy and weighted budget — exact.** Tool identifiers include `read_file`, `read_signatures`, `grep`, `glob`, `list`, `git`, `gitnexus_impact`, `gitnexus_context`, `edit_file`; definitions in `src/tools/read.ts:55-91`, `src/tools/search.ts:52-53,124-131`, `src/tools/git.ts:33-40`, `src/tools/gitnexus.ts:39-59`, `src/tools/edit.ts:83-91`. Budget exhausted payload exactly `{ok:false,reason:"budget exhausted"}` and latch semantics in `src/tools/budget.ts:1-31`. Policy removes `write_file`, expands `gitnexus` only under trusted config: `src/tools/policy.ts:61-67`.
4. **Search/Git allowlist and output bounds — exact behavior.** Search invokes `rg --json --no-config --hidden --context 2 --color never` with `--` separator and exclusions (`src/tools/search.ts:11-21,70-91`); caps 100 matches, 200 paths, 50k visited, 256 KiB, 10s (`src/tools/search.ts:11-15`). Git only allows host-provided subcommands and validated flags/pathspecs, with no ext-diff/textconv (`src/tools/git.ts:33-81,97-179`).
5. **Tool evidence digest and ordering — exact bytes/value.** SHA-256 hex over UTF-8 stable JSON of input, with recursively sorted object keys and array order retained (`src/tools/evidence.ts:40-53,127-136`); input byte count is UTF-8 bytes. Name normalization maps `read_file→read`, `edit_file→edit` (`src/tools/evidence.ts:11-13,67-71`). Evidence cap/detail/target truncation is exact (`src/tools/evidence.ts:11-12,40-63`); provenance schema owned cross-area (`src/provenance.ts`, not surveyed).
6. **GitNexus agent tool schema and response — exact.** Impact accepts symbol, optional file, direction `upstream|downstream` default upstream, depth 1–3 default 2; context accepts name/optional file (`src/tools/gitnexus.ts:10-37`). Calls use `impact` arguments `target,direction,maxDepth,limit=20,summaryOnly=true` or context `name,include_content=false`, plus path (`src/tools/gitnexus.ts:78-88,110-118`). JSON response object keys recursively sort, output capped at 16 KiB (`src/tools/gitnexus.ts:204-231`).
7. **Private GitNexus snapshot identity/cache — exact.** SHA-256 of `JSON.stringify(value)` (`src/context/gitnexus-snapshot.ts:127`); binding identity keys/order are `version,sourceRepo,headSha,treeOid,analyzerIdentity`, cache identity hashes that object (`src/context/gitnexus-snapshot.ts:949-964`). Compatibility and metadata digest inputs at `src/context/gitnexus-snapshot.ts:614-630`; source blob is Git object hash over `blob ${byteLength}\0` + bytes, SHA-256 for 64-char head otherwise SHA-1 (`src/context/gitnexus-snapshot.ts:549-554`). Snapshot caps and isolated env/path set: `src/context/gitnexus-snapshot.ts:21-29,134-174`; Graph manifest/storage files `storage/gitnexus.json`, `registry/registry.json` checked at `src/context/gitnexus-snapshot.ts:581-597`. Analyzer compatibility pins GitNexus 1.6.12/schema 4 (`src/context/gitnexus-snapshot.ts:191-211,603-625`).
8. **QMD command, normalized JSON and digest — exact.** Runs `qmd search <query> --json -n 5`, 2s timeout, 16 KiB raw output, 1,000-byte query and 8,000-byte evidence (`src/context/qmd.ts:4-9,28-48,60-68,70-80`). Normalized hits sorted/deduped and limited; digest SHA-256 of `JSON.stringify({hits})` (`src/context/qmd.ts:167-194,46-48`). Fail-open unavailable behavior (`src/context/qmd.ts:43-57`).
9. **Learning YAML file shape/path/hash — exact.** YAML top-level list, max 1,000,000 UTF-8 bytes; repo mode path `<repo>/.revu/learnings.yaml`, user mode `<configHome>/revu/learnings/<encoded-owner~repo>.yaml` (`src/memory/learnings.ts:29-39,79-90`). `Learning` required fields/allowed enums validated at `src/memory/learnings.ts:413-435`; record hash is SHA-256 of JSON object with fixed keys/order and explicit null defaults (id,kind,scope,pattern,rule_id,aliases,statement,source{pr,thread,author,origin},hits,last_hit,created): `src/memory/learnings.ts:459-482`. Repo key encoding uses URI encoding and replaces `%2F` with `~`: `src/memory/learnings.ts:385-393`.
10. **SQLite learning mutation coordination — exact schema/semantics; not memory DB schema.** This area imports Bun SQLite at `src/memory/learnings.ts:1`; schema/table/columns are not declared in that file’s inspected region, and current authoritative DB schema lives cross-area in `src/state/db.ts` (not surveyed). Do not infer or substitute schema; retain existing injected state/transaction/locking behavior. `LearningStore` path and mutation API: `src/memory/learnings.ts:74-90`.
11. **Hindsight HTTP and bank identity — exact.** Review bank is `review::<owner>__<repo>` and only this form validates (`src/memory/hindsight.ts:117-120,286-288`); base URL defaults `http://localhost:8888`, token `HINDSIGHT_API_TOKEN` fallback, caps/timeouts and query limit at `src/memory/hindsight.ts:31-33,92-116,144-169`. Request endpoints `/health`, `/v1/default/banks/{id}/profile`, `/memories/recall` (`src/memory/hindsight.ts:122-143,163-168`); response cap 512,000 bytes and malformed/timeout status semantics (`src/memory/hindsight.ts:260-277,290-311`). No CLI command/event/exit-code contract is owned in these modules.
12. **GitHub marker/provider contracts — exact.** Hidden comments end with `<!-- revu:<40-hex fingerprint> -->`; summary marker `<!-- revu:summary -->`, ack/still-present recognized; body cap 60,000 (`src/vcs/provider.ts:1-2,47-53`). `VcsProvider` method and payload shapes include PR/thread/write/annotation/issues at `src/vcs/provider.ts:61-77,117-174,227-298`; `GhVcsProvider` is the first implementation (`src/vcs/gh.ts:127-134`). GitHub mutation/write semantics include `beforeWrite`/abort and typed `VcsWriteNotDispatched` (`src/vcs/provider.ts:20-33`).

**Runtime files/env discovered:** `.gitnexus/run.cjs` is the trusted legacy launcher path (`src/tools/policy.ts:69-76`); prompts/agent registry are not directly read by these modules, and are owned cross-area (`AGENTS.md:25-27,55-56`). Hindsight token env `HINDSIGHT_API_TOKEN` is read at `src/memory/hindsight.ts:115`. Snapshot child env variables are enumerated at `src/context/gitnexus-snapshot.ts:134-174`. Other environment/config paths for providers are wired outside this area; no claim made here.

## 3. npm packages and Bun built-ins

Package inventory is from `package.json:43-54`; imports/usages below were searched within owned sources.

| Package / built-in | Use here | Suggested Rust equivalent |
|---|---|---|
| `zod` (`package.json:54`) | Strict runtime tool input/response-shape validation: `src/tools/read.ts:3,14-28`, `src/tools/gitnexus.ts:3,16-30`, `src/vcs/gh.ts:2`. | `serde` + `serde_json` with explicit validators; `schemars` only if schema emission needed. |
| `picomatch` (`package.json:51`) | Ignore/glob semantics with `dot:true,strictBrackets:true`: `src/tools/path.ts:3,10,24`, `src/tools/search.ts:3,199-202`, `src/tools/policy.ts:3,7,43`. | `globset` (verify compatibility; do not assume picomatch parity). |
| `yaml` (`package.json:53`) | Parse/stringify learning files: `src/memory/learnings.ts:6,35-39`. | `serde_yaml` or `saphyr`; verify ordering/format compatibility. |
| `node:crypto` | SHA-1/SHA-256 and random UUID: `src/context/gitnexus-snapshot.ts:1`, `src/tools/evidence.ts:1`, `src/memory/hindsight.ts:1`, `src/memory/learnings.ts:2`, `src/vcs/gh.ts:1`. | `sha1`, `sha2`, `uuid` crates. |
| Node filesystem/path/os built-ins (`node:fs`, `node:fs/promises`, `node:path`, `node:os`, `node:string_decoder`) | Canonical path/symlink checks, atomic writes, bounded stream decoding, temp dirs: imports across owned modules e.g. `src/tools/path.ts:1-2`, `src/tools/read.ts:1-2`, `src/context/gitnexus-snapshot.ts:2-4`. | Rust stdlib plus `cap-std`/`rustix` as needed for capability-safe filesystem operations. |
| `bun:sqlite` | Learning coordination DB integration: `src/memory/learnings.ts:1`. | `rusqlite` (or `sqlx`); match existing database contract and busy handling. |
| `Bun.spawn` | Bounded subprocess execution and MCP/QMD/Git process management: `src/tools/process.ts:19-26`, `src/context/gitnexus.ts:431-438`, `src/context/qmd.ts:77`; snapshot process helpers `src/context/gitnexus-snapshot-process.ts:27-30`. | `tokio::process` with explicit pipe draining, timeout, cancellation and process-group cleanup. |
| `Bun.file`, `Bun.env`, `Bun.which`, `Bun.sleep`, `Bun.hash` | File reads (`src/context/git.ts:227`, `src/context/gitnexus.ts:367`), env/path lookup (`src/context/gitnexus-snapshot.ts:135,178-180`), sleep (`src/memory/learnings.ts:340`), marker suffix hash (`src/vcs/gh.ts:1686`). | std filesystem/env/process + `tokio::time`; `Bun.hash` algorithm unspecified here—must characterize before porting, or avoid substituting a different hash if marker IDs are durable. |
| `fetch` / Web APIs | Hindsight HTTP transport, abort and bounded response (`src/memory/hindsight.ts:30,106,260-277`). | `reqwest` + `tokio_util::sync::CancellationToken`. |
| No npm runner package in owned modules | GitNexus MCP implemented over child process/stdio; QMD and GitHub `gh` CLIs invoked as subprocesses. | No crate replacement: preserve protocols via process/JSON implementations. |

No `bun:` imports/usages beyond `bun:sqlite` and Bun globals listed above were found in the owned paths.

## 4. Cross-area dependencies

- **Imports from other src areas:** tools → `src/fix/diff.ts`, `src/runner/runner.ts`, `src/input/declarations.ts`, `src/provenance.ts`, `src/child-env.ts` (`src/tools/edit.ts:6-9`, `src/tools/read.ts:4-6`, `src/tools/evidence.ts:2-9`, `src/tools/process.ts:1`). Context → `src/types.ts`, `src/input/chunk.ts`, `src/runner/process.ts`, `src/path.ts`, `src/child-env.ts` (`src/context/gitnexus.ts:5-12`, `src/context/linked.ts:1-3`, `src/context/provider.ts:3-5`). Memory → `src/types.ts`, `src/config.ts` (`src/memory/learnings.ts:7-8`). VCS → `src/output/*`, `src/types.ts`, `src/path.ts`, `src/runner/process.ts`, `src/scan/issues.ts`, `src/child-env.ts` (`src/vcs/gh.ts:3-8`, `src/vcs/provider.ts:4-8`).
- **Consumers from other src areas:** context/memory/VCS are wired by `src/providers.ts:2-13`; `src/cli/pr.ts`, `src/cli/local.ts`, `src/cli/doctor.ts` (`src/cli/pr.ts:6-8,26-27`, `src/cli/local.ts:4-5,39-40,127`, `src/cli/doctor.ts:8,13,45`); stages/input/output/feedback/state/webhook/scan/ask/bench consume provider interfaces (examples `src/stages/risk.ts:1`, `src/stages/recall.ts:2-3`, `src/input/pr.ts:8`, `src/feedback/threads.ts:5-6,25`, `src/state/db.ts:44`, `src/webhook/service.ts:11`). Tools are consumed by `src/runner/direct.ts:20-22` and `src/runner/routing.ts:3`; GitNexus tools also import context transport (`src/tools/gitnexus.ts:4-5`).
- CLI event names, exit codes, finding/fingerprint identity, state DB complete schema, runtime registry/prompt loading, and runner signatures belong to sibling survey areas; they are not re-surveyed here.

## 5. Tests covering the area

Direct imports of owned implementation files were used to select focused tests. Counts are `wc -l` source lines.

| Test | Lines | Behavior pinned |
|---|---:|---|
| `test/tools/conformance.test.ts` | 134 | Shared tool contract, result/evidence shape, budgets. |
| `test/tools/edit.test.ts` | 309 | Frozen write scope, safe paths, exact replacement, errors/atomic behavior. |
| `test/tools/evidence-parity.test.ts` | 165 | Evidence normalization, digest and cross-tool parity. |
| `test/tools/git.test.ts` | 288 | Git argument allowlist, pathspecs, output and failure behavior. |
| `test/tools/gitnexus-bound.test.ts` | 98 | Bound graph policy and GitNexus tool restrictions. |
| `test/tools/gitnexus.test.ts` | 234 | Tool inputs, trust, bounded MCP response/errors. |
| `test/tools/policy.test.ts` | 97 | Ignore normalization and offered tool filtering. |
| `test/tools/read.test.ts` | 212 | Safe bounded file/signature reads, ranges, UTF-8, errors. |
| `test/tools/runner-architecture-phase-2-foundation.test.ts` | 160 | Tool context, path security, process bounds/evidence foundation. |
| `test/tools/search.test.ts` | 251 | Grep/glob/list filtering, symlinks, caps and aborts. |
| `test/gitnexus-bound-context.test.ts` | 286 | Bound provider result/provenance behavior. |
| `test/gitnexus-context.test.ts` | 1,708 | GitNexus context, transport, provider limits/errors. |
| `test/gitnexus-snapshot-live.test.ts` | 257 | Live snapshot behavior (test file is potentially environment-dependent; not run). |
| `test/gitnexus-snapshot-measure.test.ts` | 80 | Snapshot measurement. |
| `test/gitnexus-snapshot-progress.test.ts` | 167 | Snapshot process progress stream. |
| `test/gitnexus-snapshot.test.ts` | 2,007 | Snapshot isolation, validation, cache identity, lifecycle. |
| `test/linked-context.test.ts` | 460 | Linked-checkout context evidence. |
| `test/qmd-context.test.ts` | 280 | QMD query/result bounds, normalized digest/fail-open behavior. |
| `test/hindsight-projection.test.ts` | 201 | Hindsight projection/state integration. |
| `test/hindsight.test.ts` | 313 | HTTP recall/retention, IDs, limits/failures. |
| `test/learnings.test.ts` | 487 | Learning YAML validation, store, mutation/hash behavior. |
| `test/providers.test.ts` | 321 | Provider construction and provider contracts. |
| `test/feedback-vcs.test.ts` | 928 | GitHub VCS threads/comments/write handling. |
| `test/gh-app-vcs.test.ts` | 294 | GitHub App VCS behavior. |

These 24 direct-import tests total 9,757 lines. Additional indirect consumers may test VCS/context/memory through imported CLI/stage modules; exhaustive test coverage by transitive imports is not asserted.

## 6. Porting risks (top 5)

1. **Filesystem containment/races:** canonicalization, symlink rejection, ignore patterns, exact write-scope membership, file mode checks and atomic rename are security contracts (`src/tools/path.ts:19-49`, `src/tools/edit.ts:45-81,103-122,131-185`). Rust path normalization alone is insufficient; use no-follow/open semantics and preserve pre/post checks.
2. **Subprocess lifecycle / async ordering:** outputs must be drained concurrently, bounded, cancellation-aware, and children reaped; QMD TERM→100ms→KILL (`src/tools/process.ts:27-67`, `src/context/qmd.ts:103-123`), MCP serial calls and cleanup/process-group behavior (`src/context/gitnexus.ts:430-477,527-544`). Snapshot binding serializes sessions through a promise tail and validates both before/after (`src/context/gitnexus-snapshot.ts:956-1007,1073-1093`).
3. **UTF-8/Unicode byte-vs-character distinctions:** read/evidence/QMD caps are byte-based while some string limits use Unicode code points/UTF-16 units (`src/tools/read.ts:140-223`, `src/tools/evidence.ts:47-53,127-136`, `src/context/qmd.ts:60-67,205-215`, `src/memory/learnings.ts:484-493`). Avoid Rust `.chars()` substitutions where byte limits or JS slicing semantics are observable.
4. **JSON canonicalization/hash identity:** evidence and snapshot hashes rely on exact JavaScript `JSON.stringify` key insertion/sorting, null/default handling, and UTF-8 bytes (`src/tools/evidence.ts:127-136`, `src/context/gitnexus-snapshot.ts:127,949-964`, `src/memory/learnings.ts:459-482`). Rust serializer escaping/number formatting/order may differ; define canonical encodings and golden tests.
5. **External format/float/subprocess compatibility:** YAML serialization and picomatch glob behavior may differ; Hindsight ranking sorts floating scores with text/id tie-breakers (`src/memory/hindsight.ts:337-352`), while GitHub marker IDs use unspecified `Bun.hash` (`src/vcs/gh.ts:1686`). Pin format and hashing outputs before claiming parity.

## 7. Estimated Rust size

**Application: ~7,500–10,000 Rust LOC; tests: ~5,000–7,000 LOC.** Justification: 9,009 TS source lines include substantial interface/types and cross-area integration; a Rust port can consolidate type declarations but must explicitly implement security boundaries, provider protocols, subprocess control, and async lifecycle, with focused contract tests rather than mirroring every TS line.
