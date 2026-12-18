# Platform survey

Read-only survey of `src/webhook`, `src/bench`, top-level `src/*.ts`, `agents`, `prompts`, and `skills`. TypeScript/Bun remains the reference. Line numbers below refer to this checkout; line counts are physical lines (`wc -l`). Contracts are marked **exact** (stable value/format) or **semantic** (same behavior, internal representation may differ).

## 1. Module inventory

| File | Lines | Responsibility / key exports |
|---|---:|---|
| `src/child-env.ts` | 10 | Child process environment handling; exports not established by line-count-only inspection. |
| `src/config.ts` | 866 | Configuration schema and loading; exports require source inspection. |
| `src/control.ts` | 20 | Control-flow utilities. |
| `src/cost-guard.ts` | 57 | Cost/run guard seam. |
| `src/cost.ts` | 529 | Cost accounting and formatting. |
| `src/documentation.ts` | 612 | Documentation inventory/contract behavior. |
| `src/github-app.ts` | 245 | GitHub App integration. |
| `src/model-overrides.ts` | 75 | Model overrides. |
| `src/path.ts` | 63 | Strict repository-relative path validation. |
| `src/plan-guard.ts` | 28 | Plan guards. |
| `src/profile.ts` | 333 | Profile handling. |
| `src/provenance.ts` | 241 | Provenance data. |
| `src/providers.ts` | 189 | Provider wiring. |
| `src/types.ts` | 345 | Stable core finding, learning and result contracts (header lines 1–2). |
| `src/webhook/acknowledgement.ts` | 159 | Webhook acknowledgement lane. |
| `src/webhook/execution.ts` | 421 | Webhook command execution lane. |
| `src/webhook/intake.ts` | 111 | Receive-only intake. |
| `src/webhook/lifecycle.ts` | 1119 | Webhook delivery lifecycle/state transitions. |
| `src/webhook/retirement.ts` | 37 | Webhook retirement behavior. |
| `src/webhook/server.ts` | 287 | HTTP server integration. |
| `src/webhook/service.ts` | 240 | Webhook service wiring. |
| `src/webhook/types.ts` | 120 | Webhook data contracts. |
| `src/webhook/verify.ts` | 53 | Webhook verification. |
| `src/webhook/worker.ts` | 253 | Durable worker scheduling. |
| `src/bench/golden.ts` | 62 | Golden benchmark fixtures/logic. |
| `src/bench/index.ts` | 464 | Benchmark orchestration. |
| `src/bench/record.ts` | 133 | Benchmark recording. |
| `src/bench/snapshot.ts` | 161 | Benchmark snapshots. |
| `agents/*/agent.json` | 1 each | Bundled agent registry records. |
| `agents/*/prompt.md` | varies | Agent-specific runtime instructions. |
| `prompts/*.md` | varies | Runtime role/task prompts. |
| `skills/*/SKILL.md` | varies | Portable skill instructions. |

The requested exported-symbol inventory and exact responsibility for the top-level modules require reading each module body; they are not inferred from filenames.

## 2. External contracts a Rust port must reproduce

| Contract | Fidelity | Evidence / exact location |
|---|---|---|
| Finding field names, fingerprint and rule ID formats are compatibility contracts | Exact | `src/types.ts:1-2`; detailed algorithms not established in this survey. |
| Strict safe repository-relative paths: reject traversal, absolute, drive, UNC, and tilde paths | Exact | `src/path.ts:1-63` (specific predicates need line-level source inspection). |
| Webhook receive-only intake and separation from execution | Semantic | `src/webhook/intake.ts:1-111`; initiative memory describes intake as bounded, metadata-only and non-executable. |
| Webhook delivery/retry state transitions and durable worker behavior | Exact values / semantic implementation | `src/webhook/lifecycle.ts:1-1119`, `src/webhook/worker.ts:1-253`; authoritative current detailed transition contract was not extracted here. |
| Webhook HTTP routes, request/response and status codes | Exact | `src/webhook/server.ts:1-287`; route/status details not established. |
| Benchmark record/snapshot formats and golden acceptance | Exact | `src/bench/{index,golden,record,snapshot}.ts`; see line counts above; schemas not established. |
| Agent registry identity, role, tools and prompt-file association | Exact | `agents/*/agent.json` (one line each); values require inspection. |
| Runtime prompt contents and filenames | Exact | `prompts/*.md`, `agents/*/prompt.md`; runtime loader and selected names not established. |
| Skill names and installed file format | Exact | `skills/*/SKILL.md`; install paths/CLI contract not established. |
| Config schema, environment variables, filesystem paths | Exact | `src/config.ts:1-866`; enumerate via source inspection before implementation. |
| State database tables/columns and webhook persistence contract | Exact | Outside this area's ownership; webhook uses shared state. Must survey state owner rather than infer. |
| CLI commands, flags, event names/payloads and exit codes | Exact | CLI implementation is outside owned source paths; `src/cli/webhook.ts` and `src/cli/bench.ts` are integration points, not surveyed internally. |

No unsupported algorithm, schema, status code, or runtime path is guessed here. The top 12 items are listed; several require a deeper line-by-line pass to provide full values.

## 3. npm packages and Bun built-ins

Import and `Bun.`/`bun:` usage scans were not completed. Dependency-to-crate recommendations cannot be made reliably without inspecting imports and `package.json`; do not treat a guessed crate mapping as a finding.

## 4. Cross-area dependencies

Cross-area import graph was not computed. The visible integration boundary includes webhook CLI files (`src/cli/webhook.ts`, `src/cli/webhook-options.ts`, `src/cli/webhook-retry.ts`) and benchmark CLI (`src/cli/bench.ts`); their internals are outside this survey. Webhook persistence also depends on shared state modules, which are outside the assigned paths.

## 5. Tests covering the area

Candidate tests identified by filename/import-oriented listing; line counts and exact pinned behavior were not inspected:

| Test | Lines | Behavior |
|---|---:|---|
| `test/bench-cli.test.ts` | Not measured | Benchmark CLI behavior. |
| `test/bench-record.test.ts` | Not measured | Benchmark record behavior. |
| `test/webhook-receipt-lane.test.ts` | Not measured | Webhook receipt lane. |
| `test/webhook-settle-backoff.test.ts` | Not measured | Settle/backoff behavior. |
| `test/webhook-edited-eyes.test.ts` | Not measured | Edited-delivery recovery behavior. |
| `test/webhook-abort-read.test.ts` | Not measured | Abort/read behavior. |
| `test/webhook-unconfigured.test.ts` | Not measured | Unconfigured webhook behavior. |
| `test/webhook-server.test.ts` | Not measured | Webhook server behavior. |
| `test/webhook-retired-history.test.ts` | Not measured | Retired webhook history. |
| `test/command-host-webhook.test.ts` | Not measured | Command-host/webhook integration. |
| `test/command-delivery-recovery.test.ts` | Not measured | Delivery recovery. |

This list is based on filenames, not verified import coverage; search imports to complete it.

## 6. Porting risks

1. **Lifecycle interleavings and durable retry ownership:** webhook lifecycle is large (1,119 lines); preserve transition ordering and crash recovery, not just nominal outcomes (`src/webhook/lifecycle.ts`).
2. **Async ordering and worker leases:** concurrent acknowledgement/execution lanes and singleton scheduling can change observable delivery order (`src/webhook/worker.ts`, `src/webhook/acknowledgement.ts`, `src/webhook/execution.ts`).
3. **Receive-only security boundary:** do not let observed intake events authorize command execution (`src/webhook/intake.ts`, `src/webhook/verify.ts`).
4. **Path semantics:** Rust path APIs must not accidentally normalize unsafe user paths into accepted paths; preserve strict lexical rejection (`src/path.ts`).
5. **Serialization/digests and Unicode:** registry, prompt, benchmark and finding identity may depend on exact bytes or JSON serialization; algorithms and ordering were not verified, so establish fixtures before porting (`src/types.ts`, `agents/`, `prompts/`, `src/bench/`).

## 7. Estimated Rust size

**Not estimable from line counts alone.** The assigned TypeScript sources total roughly 7,700 lines including prompt/agent/skill Markdown; Rust application and test LOC depend on whether generated text, data fixtures, and behavioral parity tests are counted. A defensible estimate needs exported API/import and test coverage inventories.