# Runner survey

Read-only survey of `src/runner` on `rust-rewrite`. Lines refer to the surveyed checkout. `AGENTS.md` was read; its current contracts are reflected below.

## 1. Module inventory

Line counts are `wc -l`; key exports are determined by source inspection. Codex details are inventory-level only; sibling survey owns protocol/OAuth contracts.

| File | Lines | Responsibility / key exports |
|---|---:|---|
| `src/runner/anthropic.ts` | 191 | Native Anthropic request transport; `completeAnthropic` (L50). |
| `src/runner/assets.d.ts` | 4 | Asset module declarations. |
| `src/runner/codex-auth-lock.ts` | 432 | Codex auth lock; `bun:sqlite` backed. Sibling-owned detail. |
| `src/runner/codex-auth.ts` | 275 | Owner-local auth orchestration; `CodexAuth`, `CodexAuthTask`. Sibling-owned detail. |
| `src/runner/codex-capabilities.ts` | 288 | Model/capability definitions. Sibling-owned detail. |
| `src/runner/codex-credentials.ts` | 372 | Credential storage and validation. Sibling-owned detail. |
| `src/runner/codex-isolation.ts` | 385 | Worker-isolated calls; `isolatedCodexInference`, `isolatedCodexOAuth`. |
| `src/runner/codex-lifecycle.ts` | 171 | Subscription/auth lifecycle. Sibling-owned detail. |
| `src/runner/codex-oauth-worker.ts` | 108 | OAuth worker entry point. |
| `src/runner/codex-raw-response.ts` | 677 | Raw response parsing/errors. Sibling-owned detail. |
| `src/runner/codex-retained-response.ts` | 212 | Retained response handling. Sibling-owned detail. |
| `src/runner/codex-route.ts` | 219 | Codex routing and admission. Sibling-owned detail. |
| `src/runner/codex-sdk.ts` | 27 | Pinned SDK loading. |
| `src/runner/codex-secrets.ts` | 126 | Secret detection/redaction. Sibling-owned detail. |
| `src/runner/codex-transport-worker.ts` | 108 | Codex transport worker entry point. |
| `src/runner/codex-worker-protocol.ts` | 285 | Worker messages/schema. Sibling-owned detail. |
| `src/runner/decision-factory.ts` | 80 | Selects Laya decision client; `createDecisionClient`, `closeDecisionClients`. |
| `src/runner/decision-onnx.ts` | 275 | Optional local ONNX decisions; `LayaOnnxDecisionClient`. |
| `src/runner/decision.ts` | 207 | Decision client/HTTP implementation; `DecisionClient`, `LayaHttpDecisionClient`. |
| `src/runner/direct.ts` | 1625 | Main bounded model execution, tool loop, retries, finalization, usage and signatures; `DirectRunner`, `defaultDirectRunnerOptions`. |
| `src/runner/laya-bundle.ts` | 258 | Laya bundle validation/loading; `verifyLayaBundle`. |
| `src/runner/laya-protocol.ts` | 75 | Laya question/answer conversion. |
| `src/runner/openai-codex.ts` | 254 | Codex protocol projection; sibling-owned detail. |
| `src/runner/openai-compatible.ts` | 224 | OpenAI-compatible request and response normalization; `complete`. |
| `src/runner/optional-module.ts` | 23 | Optional module availability helper. |
| `src/runner/process.ts` | 158 | Bounded child-process execution. |
| `src/runner/registry.ts` | 87 | Bundled agents, schema and digest; `loadAgentRegistry`, `registryDigest`. |
| `src/runner/routing.ts` | 18 | Constructs sole `DirectRunner`; `createRunner`. |
| `src/runner/runner.ts` | 370 | Runner contract, usage/evidence/failure types and helpers; `Runner`, `RunOptions`, `RunResult`, `RunFailure`. |
| `src/runner/transport.ts` | 149 | Shared bounded HTTP transport, endpoint validation, redaction; `MAX_RESPONSE_BYTES`. |

## 2. External contracts a Rust port must reproduce

Twelve highest-priority contracts; other operational details remain discoverable in the cited sources. Labels: **exact** means byte/value identity; **semantic** means same observable behavior/meaning.

1. **Runner API/accounting — semantic.** `RunOptions`, `RunResult`, `RunUsage`, `PartialRunResult`, `ToolEvidence`, failures and `Runner` methods including `run`, `signature`, `executionSignature`, `freezeRoutes`, `billingForModel`, `check`: `src/runner/runner.ts:18-74,98-147,307-370`. Preserve measured usage vs estimates, partial usage, timeout/cap and actual-route billing.
2. **Tool authority and bounds — semantic.** Immutable host-minted `WriteScope`, only fixer can write; max file size 1,048,576 bytes; finalizer keeps stable tool definitions but disables execution: `src/runner/runner.ts:18-30`; `src/runner/direct.ts:92-104` and finalizer logic in `src/runner/direct.ts:~` (not fully enumerated here); `AGENTS.md:55-57`. Exact finalizer implementation range not established in this compact survey.
3. **Registry names/schema/assets — exact values, semantic validation.** Seven registry agents reviewer/verifier/gate/fix-verifier/fixer/classifier/ask; strict JSON definition fields `name,tools,git_allow,writes,output,finalizer`; assets imported from `agents/<name>/{agent.json,prompt.md}`: `src/runner/registry.ts:2-16,18-44,70-87`. Prompt frontmatter is stripped for runtime prompt; raw prompt/definition UTF-8 bytes retained.
4. **Registry digest/cache identity — exact.** `registryDigest` calls `framedDigest("agent-registry", ordered UTF-8 promptBytes and definitionBytes)`; excludes ask except ask-specific digest: `src/runner/registry.ts:60-68`; implementation of `framedDigest` is in cross-area `src/input/pack.ts` (not independently surveyed). Preserve existing identities.
5. **Routing/config contract — semantic.** Direct is sole/default runner, models/endpoints from trusted config; missing endpoint/model fails closed. Routing applies review ignore tool policy and constructs `DirectRunner`: `src/runner/routing.ts:1-18`; `src/runner/direct.ts:1608-1625`; `AGENTS.md:10,28,53-57`.
6. **Provider request protocols — semantic wire compatibility.** OpenAI-compatible and native Anthropic remain supported; endpoint auth comes from configured env variable; `src/runner/openai-compatible.ts:31-34`, `src/runner/anthropic.ts:50-57`, `src/runner/transport.ts:77-104`. Existing signatures must remain unchanged per `AGENTS.md:57`.
7. **Failure classifications — exact values.** Fatal codes `auth|exhausted|quota_uncertain|policy`; task reasons and transport codes are closed sets. Safe diagnostics expose classifications/status, not arbitrary exception text: `src/runner/runner.ts:135-147,177-235,237-305`.
8. **Usage/evidence privacy — semantic.** Usage fields include input/cache_read/cache_write/output/reasoning/turns; evidence records bounded tool input bytes/SHA-256, never tool output; ephemeral targets are not persisted/emitted: `src/runner/runner.ts:65-89,91-96,98-133,307-351`; `AGENTS.md:57`.
9. **Timeout, caps, retries and telemetry — semantic.** Configurable timeout/turn/tool budgets; callbacks retry, heartbeat, initial turn; partial telemetry survives timeout/cap: `src/runner/runner.ts:32-63`; implementation in `src/runner/direct.ts`. Exact retry/backoff constants not extracted in this survey.
10. **Endpoint fallback/billing/signatures — semantic with exact identity inputs.** Fallback requires explicit trusted config, visible labeling, actual selected endpoint signature and billing; never include account identifiers/credentials: `AGENTS.md:53-57`; result fields `backend,endpoint,provider,billing,fallback_from` at `src/runner/runner.ts:121-133,339-350`.
11. **HTTP bounds/security — exact bound, semantic enforcement.** `MAX_RESPONSE_BYTES = 8 * 1024 * 1024`; endpoint validation, proxy environment and bounded body handling: `src/runner/transport.ts:1,58-125`. Avoid leaking secrets in errors/logs.
12. **CLI commands/events, exit codes, state DB and runner-owned paths/env — not specified here.** CLI event/exit-code contracts and state schema are cross-area; runner’s own direct environment access includes configured `apiKeyEnv` in `src/runner/anthropic.ts:57` and proxy env in `src/runner/transport.ts:84-88`. Do not infer CLI/DB contracts from runner code. Codex auth file/protocol contract belongs to sibling survey.

## 3. npm packages and Bun built-ins

| Dependency / builtin | Use in runner | Suggested Rust equivalent |
|---|---|---|
| `zod` (`registry.ts:1`, `openai-compatible.ts:1`, Codex worker protocol) | Strict runtime input/response schemas | `serde` + `validator` or explicit `serde` validation |
| `picomatch` (`direct.ts:3`, `codex-route.ts`) | Glob/model/repository matching | `globset` |
| `@mariozechner/pi-ai` (`codex-*`, `openai-codex.ts`) | Owner-local OAuth/transport only; sibling scope; pinned 0.73.1 in `package.json:44` | No direct Rust library prescribed; preserve protocol behind explicit transport boundary |
| `@receptron/laya` optional (`decision-onnx.ts`) | Optional decision API (dependency declared `package.json:67`) | Existing local decision protocol; crate choice undetermined |
| `onnxruntime-node` optional (`decision-onnx.ts`) | Optional ONNX runtime (`package.json:68`) | `ort` (Rust ONNX Runtime binding), subject to compatibility validation |
| Bun `bun:sqlite` (`codex-auth-lock.ts:1`) | Auth-lock persistence; sibling survey detail | `rusqlite` or `sqlx` SQLite |
| Node built-ins: `node:crypto`, `fs`, `path`, `os`, `worker_threads`, `perf_hooks`, `util` | Hash/UUID, files/paths, worker isolation, time, strict equality | Rust std plus `sha2`, `uuid`, `tokio`, `subtle`/explicit equality as needed |
| Fetch/AbortController/URL globals (`transport.ts`, providers) | Async bounded HTTP and cancellation | `reqwest` + `tokio`, cancellation token |

No `Bun.` global usage was established by the source search. Bun test/build tools are not runner runtime contracts.

## 4. Cross-area dependencies

Runner imports from `src/config.ts`, `src/input/selection.ts`, `src/input/pack.ts`, `src/state/subscription.ts`, `src/tools/*`, `src/model-overrides.ts`, `src/types.ts`, `src/stages/json-fence.ts`, and `src/child-env.ts`. See import lines in `src/runner/direct.ts:4-22,49-57`, `routing.ts:1-5`, `codex-route.ts:4-7`, `codex-secrets.ts:1`, `process.ts:1`.

Other source areas import runner components, particularly CLI auth/runner orchestration and stages; exact reverse-import inventory was not exhaustively established. CLI owns commands/events/exit codes, state owns durable DB schema, tools own sandbox and tool policy, input owns pack/digests; these internals are outside this area.

## 5. Tests covering the area

Tests importing `src/runner/*` are the coverage criterion. A complete exhaustive list and per-test line counts were not collected in the available compact inspection; confirmed examples:

| Test | Lines | Behaviour |
|---|---:|---|
| `test/openai-codex-transport.test.ts` | not counted | Codex request projection/transport; imports `codex-capabilities.ts` and `openai-codex.ts` at L2-3. |
| `test/anthropic.test.ts` | not counted | Native Anthropic transport (inferred from filename; contents not inspected). |
| `test/decision.test.ts` | not counted | Decision runner behavior (inferred from filename; contents not inspected). |
| `test/codex-credentials.test.ts` | not counted | Credentials (inferred from filename; contents not inspected). |

The imports/line counts of all covering tests remain undetermined; no test suite was run.

## 6. Porting risks

1. **Execution ordering and accounting:** asynchronous tool calls, retry/finalizer sequencing, cancellation, and “first completed turn” usage ordering must match `src/runner/direct.ts` and `src/runner/runner.ts:65-74,315-339`.
2. **Security boundaries:** configured endpoint credentials, safe diagnostics, immutable write scope, read-only roles, disabled finalizer execution, fallback labels and actual route identity; `AGENTS.md:53-57`.
3. **Unicode and digests:** hash raw UTF-8 prompt/definition bytes, not normalized text; evidence byte counts/SHA-256 and truncation boundaries need byte semantics (`src/runner/registry.ts:70-81`, `src/runner/runner.ts:76-89`).
4. **Subprocess/HTTP bounds:** cancellation, reaping, response-size bounds and preserving typed failure cause/classification need deliberate Rust async/process handling (`src/runner/process.ts`, `src/runner/transport.ts:1,104-149`).
5. **Path/glob/config fidelity:** home expansion, platform-specific paths, ignored paths/globs and endpoint fallback precedence can diverge; `src/runner/routing.ts:13-16`, `src/runner/direct.ts:1608-1625`, `src/runner/decision-factory.ts:78`.

JSON object ordering/floating-point formatting algorithms were not determined from this inspection; preserve provider wire compatibility and explicit byte formats rather than assuming Rust defaults match JavaScript.

## 7. Estimated Rust size

**Application: 8,000–13,000 lines; tests: 5,000–9,000 lines.** Runner spans 8,000+ TypeScript lines including Codex transport/auth, optional decision clients, and direct execution, and a Rust port must retain protocol, security, accounting, and failure-path coverage rather than translate syntax mechanically.
