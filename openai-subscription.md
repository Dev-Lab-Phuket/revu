# Spec: OpenAI (ChatGPT) subscription support

Status: G2 auth and G3 Phase 3 transport shipped (§§4–9/10.2–10.3), now native in the Rust binary.
Build with `cargo build --release --locked -p revu`; the default binary includes this transport.
DirectRunner is the sole/default runner. Native OAuth and Responses SSE run inside it;
revu retains registry prompts/tools, loop, sandbox, budgets, evidence, stable-tool
finalization with execution disabled, telemetry and guards.
G3 includes shared concurrency/cooldown, explicit one-hop admission-only fallback,
actual endpoint signatures/billing, notional subscription accounting and guarded owner
diagnostics. The availability tradeoff is deliberate: no active-task switch or replay.
Live §3 results remain unknown; the owner authorized conservative correctable defaults,
not backend acceptance or Phase 4 benchmark parity.
Agents may perform owner-local subscription inference and necessary token refresh using
the saved host-trusted auth_file when explicitly authorized by the owner’s task; routine
calls within that scope need no per-call cost approval. Tests and CI never perform live
inference or OAuth calls. Interactive login, account changes, or credential changes beyond
necessary token refresh require explicit owner direction. Configured cost/run/quota/
concurrency/cooldown guards remain binding; no unlimited spend or automatic --force.
Task authorization does not permit unrelated accounts/actions, paid fallback, secrets in
logs, or changes to immutable tool scope/read-only reviewer boundaries.
Phase 4 owner bench remains separate scoped work and is not shipped. Phase 5 setup
documentation is shipped; see [the setup guide](docs/openai-subscription-setup.md).
No Pi/Codex/OpenCode harness, implicit paid fallback or hosted/multi-user use.

Historical private evaluation details omitted. No synthetic measurements replace
those records; benchmark and unknown backend-acceptance caveats remain binding.

This plan replaces the stopped Codex CLI adapter direction without weakening its
harness-isolation restrictions. The G1 checker is archived with the TypeScript
reference; it is not live evidence. See `docs/ROADMAP.md`.

## 1. Goal and approach

Let the owner run reviews on a ChatGPT Plus/Pro subscription instead of
per-token API billing. Every runner guarantee stays in force: registry
prompts, registry tools only, weighted budgets, the sandbox, tool evidence,
the finalizer, usage accounting and cache identity.

### Native transport, not an agent harness

`openai-codex` runs inside `DirectRunner`, beside `openai-compatible` and
`anthropic`. In `crates/revu-engine/src/runner/`, `codex_auth.rs` and `codex_oauth.rs`
handle PKCE login with a loopback callback, and `codex_refresh.rs` coordinates
refresh. `codex_adapter.rs` builds native Responses requests and `codex_sse.rs`
validates the bounded server-sent event stream. Revu builds every instruction
and tool definition from its registry and tool layer and owns the loop, budget
and finalizer. There is no transport SDK, credential discovery or agent harness.
The same runner contracts apply to all transports.

### Constraints

- **Local and owner-only.** This uses the owner's own subscription, from the
  owner's machine. It must never run for anyone else (§8).
- **Unofficial access.** This is not an official OpenAI API, so it can break
  or be restricted at any time. When it fails, it must fail clearly. It
  never falls back to a paid API endpoint silently.

## 2. Current behaviour this spec builds on

- **`DirectRunner`** (`crates/revu-engine/src/runner/direct.rs`) owns the loop,
  tools, budget meter, evidence, finalizer, retries and usage mapping. Transports
  use the common request/outcome contract and sanitized error classes.
- **Endpoints** are configured under `[engine.direct.endpoints.<name>]`,
  discriminated by `transport`. Models map to endpoints through
  `[engine.direct.models]`.
- **Signatures and cache identity** come from
  `DirectRunner.signature(model, agent)`. Each transport contributes its
  name, its endpoint host and model, and its capabilities.
- **Not usable:** the Codex CLI adapter (Phase 5) is blocked, and Phase 6
  (Claude subscription) is deferred.

## 3. Integration checks and evidence limits

The TypeScript G1 checker is archival. Its owner-local runtime and backend
questions remain open wherever there is no recorded live result. Verify the
native request, OAuth and stream contracts offline, and use only the guarded
owner diagnostics in §7 for live setup checks. A successful short probe does
not demonstrate full review acceptance. Never publish request bodies, tokens
or account details.

1. **Runtime.** Native OAuth login and refresh, with bounded and cancellable HTTP.
2. **Instructions.** The request contains exactly the registry instructions;
   backend acceptance remains unverified.
3. **Tools.** Check that only Revu's supplied tools appear and a call/result
   round trip works. A no-tools diagnostic is separate from production finalization.
   Stop and report if the backend adds tools Revu did not pass.
4. **Tool schemas.** Check the existing JSON Schema shapes in native requests.
5. **Usage.** Distinguish measured input, cache, output and reasoning from unknowns.
6. **Caching.** Check measured cached input across stable prefixes; do not infer a hit.
7. **Models.** Check exact account entitlement and supported reasoning levels independently of catalog presence.
8. **Limits.** Distinguish a transient `Retry-After` from subscription exhaustion (§6.3).
9. **Refresh-token rotation.** It remains unverified whether refreshing signs out other clients (§5.2).

## 4. Transport: `openai-codex`

### 4.1 Config

```toml
[engine]
default_backend = "direct"

[engine.direct.endpoints.chatgpt]
transport = "openai-codex"
auth_file = "~/.config/revu/auth-owner/openai-codex.json"   # explicit safe production store
max_concurrency = 2           # parallel requests to this endpoint, all runs combined
request_timeout_ms = 300000
reasoning_effort = true
# Optional: map revu ids to the subscription backend's model ids
# model_map = { "openai/gpt-5.6-terra" = "<codex model id>" }

[engine.direct.models]
"openai/**" = "chatgpt"
```

- The `transport` variant has no `base_url` or `api_key_env`. Revu fixes the
  Codex backend origin and takes credentials only from the trusted `auth_file`.
- The strict schema retains `auth_file = "~/.config/revu/auth/openai-codex.json"`
  as its default, but production deliberately refuses that unlocked G1 checker
  namespace. Set an explicit private host-owned path, such as the
  `auth-owner/openai-codex.json` path above; no credentials are imported,
  migrated, or silently redirected. Auth commands with no configured Codex
  endpoints retain G2's separate `auth-owner` default. Configured stores are
  selected by `--endpoint` when login/logout would otherwise be ambiguous;
  status enumerates distinct stores without refresh or network calls.
- `reasoning_effort` defaults to false; the example opts in. Model mappings
  are exact and catalog membership does not establish subscription entitlement.
- Catalog compatibility exception (overlay v1): the retained sanitized authenticated
  HTTP 200 catalog receipt (`subscription-model-discovery/receipt.json`) advertises
  `gpt-6-astra`, `gpt-5.6-sol`, `gpt-5.6-terra` and `gpt-5.6-luna`.
  `gpt-6.1-sol` was added to the same overlay on owner direction (2026-10-17);
  its catalog visibility remains to be confirmed by a live probe outside tests.
  Only an own exact concrete `model_map` entry enables these exact backend IDs
  (for example `"openai/gpt-5.6-luna" = "gpt-5.6-luna"`); no suffix/family guessing.
  Revu uses a closed native model catalog and overlay, with fixed Codex
  provider/API/origin, text-only request policy, and opt-in low/medium/high
  reasoning only. Advertised xhigh stays ignored. Entitlement, backend tool
  acceptance, token limits and pricing remain unknown. No output-limit option
  is sent. Revu usage, configured prices and incomplete notional guards remain
  authoritative. Overlay signatures include their version/provenance/text/limit
  policy and never contain account/auth/timestamp data.
- `max_concurrency` is enforced by shared request slots (§6.1), below
  `[review] max_parallel`.

### 4.2 Requests

- **Message mapping.** Responses `instructions` are the registry prompt;
  input carries the user pack, assistant turns and tool results; the tool
  list is exactly the agent's tool map.
- **Finalizer.** Production finalization retains stable tool definitions with
  execution disabled. A no-tools owner diagnostic does not replace that contract.
- **Reasoning effort.** `variant` maps to supported native effort when
  `reasoning_effort = true`. Otherwise report `variant_ignored`.
- **Streaming.** Assemble a response from bounded native SSE, with the 8 MiB
  response bound and existing deadlines. Cancellation stops collection and
  releases resources. No redirects or hidden retries.
- **Errors.** Map native failures to the existing sanitized transport outcomes
  so retry, finalization and partial accounting retain their contracts.

### 4.3 Usage and cost

- **Usage mapping (native policy v2).** Revu reads native inclusive input
  `input_tokens` (I), `input_tokens_details.cached_tokens` (C),
  `input_tokens_details.cache_write_tokens` (W), inclusive output
  `output_tokens` (O), and `output_tokens_details.reasoning_tokens` (R).
  Measured counters must be nonnegative safe integers, C+W <= I and R <= O.
  Normalize `RunUsage` as input=I-C-W, cache_read=C, cache_write=W,
  output=O-R, reasoning=R; complete buckets sum to I+O without an additive
  write charge. All five measurements (including explicit zeros), a complete
  stream and successful attempts are required for completeness; total_tokens
  is not required. Missing counters remain unknown, never measured zero.
  If I, C or W is missing, ordinary input is zero: an unallocatable inclusive
  residual must not be priced as measured ordinary input. Individually measured
  C/W survive. Incomplete normalized counters are conservative lower bounds and
  do not preserve an unallocatable inclusive total; output/reasoning semantics
  are unchanged. Null or otherwise invalid present counters fail closed.
  Native field/partition evidence: official Codex revision
  [7c152d4 responses.rs](https://github.com/openai/codex/blob/7c152d468447244583f5013887a4bc1371cf1f4c/codex-rs/codex-api/src/sse/responses.rs#L118-L156),
  with I=100/C=40/W=60/O=10/R=5 tested at lines 868–891. This conditional
  normalization does not establish that live backend responses contain W,
  Phase 4 parity, or actual subscription dollar spend. Measured token counts
  and configured notional prices do not measure remaining subscription allowance
  or establish the provider's actual allowance consumption or dollar billing.
- **Cost.** Record cost as **notional**:
  - computed from `[prices]` when the owner provides them;
  - marked `billing: "subscription"` on the run and reviewer instances.

  `revu runs` shows `notional` beside the cost. Real-spend guards
  (`max_cost_usd`, `max_daily_cost_usd`) exclude identified subscription dollars;
  metered routes, including an explicit metered fallback, retain their actual
  spend treatment. Run, quota, concurrency and cooldown guards still apply.
  Missing usage fields remain incomplete; configured prices on measured fields
  still yield a notional lower bound. Cost reporting does not upgrade usage
  completeness or establish the amount of remaining subscription allowance.

### 4.4 Signature

The transport's signature contribution is:

- the transport name `openai-codex`;
- the revu-owned compatibility revision `revu-codex-responses:1`;
- the backend model id and capabilities, including `reasoning_effort` and
  the registry-exact instruction policy;
- the registry digest and tool layer version, as for other transports.

`CODEX_COMPATIBILITY_REVISION` in `crates/revu-engine/src/runner/codex_capabilities.rs`
replaces the retired transport version in the existing `sdk` signature field.
The field name is retained for compatibility; it is not an SDK dependency or
the Cargo package version. The Rust cut accepts one cache miss for Codex routes
only. Existing cache rows are not migrated or purged; OpenAI-compatible and
Anthropic signatures stay byte-identical, including when they are configured
fallback targets. Account IDs and credentials are never included.

## 5. Authentication

### 5.1 Commands

G2 auth and G3 configured store selection are shipped. Without configured endpoints,
commands use `~/.config/revu/auth-owner/openai-codex.json`, independent of XDG_CONFIG_HOME.
Status enumerates distinct configured trusted stores without network calls; login/logout
require `--endpoint <name>` when multiple stores exist. Unknown providers fail clearly.
Login requires an interactive owner terminal outside CI; logout is serialized/idempotent.

- `revu auth login openai-codex` runs native loopback OAuth login (browser PKCE)
  and writes credentials to `auth_file`.
- `revu auth status` reports login state and token expiry offline. It never
  prints account identifiers or tokens.
- `revu auth logout openai-codex` removes local credentials only. It does not
  revoke the upstream session, even on a repeated logout.

### 5.2 Storage

The archived G1 checker used `~/.config/revu/auth/openai-codex.json`. The Rust
binary refuses that unlocked namespace; use a private `auth_file`, such as the
`auth-owner` path above. An existing safe production credential file can be
used in place with the same JSON format and permissions; there is no automatic
import or migration. Never copy checker or other clients' tokens.

- **File.** The credential file is revu's own. It is created with mode
  `0600` inside a `0700` directory. revu refuses to read it when it's
  group- or world-readable, with a message saying how to fix that.
- **Never logged.** Tokens never appear in logs, run records, errors,
  telemetry or tool output. The transport's errors are passed through
  `redact` with the current access token.
- **Isolation.** revu does **not** read or write the Codex CLI's or the
  `pi` CLI's credential files. While §3.9 is unknown, assume refresh-token
  rotation may log other clients out; `revu auth login` always warns: "log in with a separate
  session; using the same login in Codex CLI may sign one of them out".

### 5.3 Refresh

G2 ships the generation-aware refresh service; G3 uses it in the request lifecycle.
Normal status/doctor never invoke it. Only explicitly authorized deep probes may
refresh under the same auth/admission/deadline policy. The shipped lifecycle is:

- **Timing.** Refresh happens before a request when the access token
  expires within 5 minutes, and once after any auth failure (401/403).
- **Locking.** Refresh is serialized across processes with a lock file
  beside `auth_file`, because `revu poll` and a local run can overlap. The
  new credentials are written atomically: write a temp file, fsync, then
  rename.
- **Failure.** A failed refresh is fatal for the run, with the message
  "ChatGPT login expired; run `revu auth login openai-codex`". It is never
  retried in a loop. A validated rotation is saved even if the caller cancels.
  If saving fails, the task stops and asks the owner to check private storage
  and sign in again. Before rename, the old record remains and may be stale;
  after rename, the new record may be visible without confirmed durability.
  There is no automatic recovery from that failure.

## 6. Runtime behaviour

### 6.1 Concurrency

G3 uses native SQLite request-slot locks adjacent to canonical auth_file, shared
across aliases/processes independently of REVU_STATE_PATH. max_concurrency defaults
to 2 (integer 1–32); capacity changes require quiescence. Crash releases native locks;
a suspended holder is never reclaimed by PID/TTL guesses. Waiting counts against the
task deadline, not turns. Use one trusted store per account: separate stores cannot
coalesce account-wide quota.

### 6.2 Retries

- **Retried:** HTTP 429 with a short `Retry-After`, 5xx and network
  errors, handled with the existing retry policy.
- **Fatal:** auth failures after one reactive refresh attempt (separate from early refresh).
- Every native request attempt dispatches at most once; no hidden HTTP retries.
  Owner deep probes never retry inference, including after auth rejection.

### 6.3 Usage-limit exhaustion

A "usage limit reached" response (shape per §3.8):

- is **fatal for the run**, not retried;
- marks the endpoint *exhausted* until the reset time it reports, or for 30
  minutes when none is given;
- makes `revu poll` skip reviews for models routed to an exhausted
  endpoint, with the diagnostic `subscription limit reached; resets at …`;
- **never** falls back to another endpoint automatically. Falling back would
  silently turn a subscription run into a paid one.

### 6.4 Fallback

Fallback to another endpoint happens only if configured explicitly:

```toml
[engine.direct.fallback]
chatgpt = "openai"
```

G3 fallback is empty by default, one-hop and admission-only: positively known,
already-persisted exhaustion may select an explicitly configured target before a
new review/cache lookup. Effective routes are frozen, visibly labelled before
dispatch and recorded in summaries/runs with actual endpoint signatures and billing.
It never switches an active conversation or replays tools. Auth errors, uncertain
quota, transient failures and safety/deadline/budget failures are not triggers.
This intentionally trades availability for predictable billing and cache identity.
Deep doctor probes never use fallback.

## 7. Doctor

Doctor reports native OAuth/transport availability, configured auth presence/expiry
and owned 0700/0600 permissions, max_concurrency, registry-exact instruction policy
(backend acceptance explicitly unverified), durable cooldown, and "unofficial
subscription access; may change or stop working". Optional missing, expired or
unsafe auth warns without breaking API-only setup. Normal doctor/status never
refresh or infer.

A separately authorized owner-local `doctor --deep --endpoint <names...>` outside CI
requires `REVU_LIVE_OPENAI_CODEX=1`; absent opt-in/selection diagnoses without dispatch.
It sends one short no-tool request per explicit selected Codex endpoint under a 60 s
deadline and existing auth, admission and redaction policy, reports latency/usage,
never retries inference or chooses paid fallback. The first explicit model_map entry
is used unless `--model-probe <provider/model>` selects another catalog-resolved model.
Ordinary --model-probe cannot dispatch subscription requests. SIGINT/SIGTERM cancels
the whole probe operation (exit 130/143): drain the active lifecycle and release its
lease before propagating cancellation, with no remaining endpoints or later diagnostics.
Measured failure usage survives failed reactive refresh or the single-inference fuse
after successful refresh, without double-counting the original request. Tests use fake transports only.

## 8. Local-only guard

- **Owner-only.** The `openai-codex` transport is refused whenever revu
  runs on behalf of someone other than the logged-in owner. Today that is
  never the case, but the check exists for any future hosted or multi-user
  mode: such a mode must set a flag that this transport rejects.
- **Never committed.** Credentials can't come from repo files or
  environment variables. Only `auth_file` is accepted, so a repo config
  can't supply a token.

## 9. Tests

Run `cargo test --workspace --locked`, or use `ci/accept.sh codex_sse -p revu-engine`
for focused stream checks. Native transport and OAuth tests use recorded payloads,
injected fakes or disposable loopback servers. They use no
live providers, real credentials or live login, refresh or inference. Catalog
and route identity tests pin compatibility independently of any owner account.

- **Runner contract.** The transport shares the Direct runner contract:
  registry prompt, registry tools only,
  sandbox, budget, evidence names, usage mapping, cap/timeout/abort, a
  finalizer retaining stable tool definitions with execution disabled, matching
  `DirectRunner`, retries, signature stability, and no secrets in
  any output.
- **Auth:**
  - login writes `0600` credentials;
  - doctor and status never print tokens;
  - an unsafe file mode is refused;
  - refresh happens before expiry and after a 401;
  - two processes refreshing concurrently refresh once, with a single
    atomic write;
  - a failed refresh gives the fatal message.
- **Concurrency:** shared slots cap parallel requests across tasks and processes.
- **Limits:**
  - 429 is retried;
  - usage-limit exhaustion is fatal, marks the endpoint, and is respected by
    poll;
  - there is no implicit fallback;
  - an explicit fallback is used and labelled.
- **Cost:** subscription cost is marked notional and excluded from real spend.
  Run, quota and admission guards still apply.
- **Manual live integration check (optional, later phase):** runs outside the
  automated test suite and never in CI; requires explicit authorization in the
  owner’s task, `REVU_LIVE_OPENAI_CODEX=1`, and the owner’s saved login. It sends
  one small reviewer task through the full loop with one tool call and checks
  the result.

## 10. Phases

1. **Integration checks** (§3): the original preparatory checker is archived;
   live observations not established at the time remain unknown.
2. **Auth (G2 shipped):** the `revu auth` commands, credential storage,
   bounded OAuth/refresh services and locking, and local doctor auth checks.
   Authentication only; no subscription review dispatch or backend acceptance.
3. **Transport (G3 Phase 3 shipped):** `openai-codex` inside `DirectRunner`, strict
   endpoint/model config, isolated bounded requests, native shared slots/cooldown,
   fatal limit handling, explicit admission-only fallback, actual endpoint identity,
   persisted usage/notional billing and guarded owner doctor probes. Offline Rust
   runner, stream, auth and CLI tests are acceptance, not live §3 evidence.
4. **Phase 4 benchmark acceptance is not established.** An authorized adjudicated
   golden set should compare the subscription transport with an API endpoint in
   the same model family: recall, precision, turns/task, cached share, failures
   and wall time. The original pass/fail gate was waived, not demonstrated.
5. **Phase 5 docs (shipped):** [docs/openai-subscription-setup.md](docs/openai-subscription-setup.md)
   covers login, config, limits and the unofficial caveat. [runner-architecture.md](runner-architecture.md)
   §9.1 points to this contract and the setup guide.

### Phase 4 evidence limits

The pass/fail benchmark rule was waived, not met or failed. No recall/precision
parity or same-family transport control is established here. Incomplete arms
remain unscored, not zero-quality; sparse or non-exhaustively adjudicated goldens
cannot establish general recall. Offline transport tests do not resolve unknown
§3 backend acceptance, entitlement, instruction/tool support or quota behavior.

For future authorized measurements, precision counts all predictions, including
unsure, in its denominator. Distinguish prediction-level counts from unique
defects. Report reviewer turns separately from auxiliary stages, cached-input
share as `cache_read/(input+cache_read)` rather than a cache-hit rate, and summed
completion times separately from campaign elapsed time. Missing usage/cost stays
incomplete and lower-bounded; subscription dollars remain notional.

Unknown documentation claims remain fail-closed suppressions, not automatically
task failures. A successful transport retry does not make unmeasured usage zero
or complete. These accounting and qualification requirements remain intact;
private benchmark logs and operational history are not public acceptance evidence.

## 11. Out of scope

- **Claude subscriptions**, GitHub Copilot and other OAuth providers.
- **Using the Pi CLI as a harness.**
- **Hosted or multi-user use of subscription auth**, which §8 forbids.

## 12. Notes for the implementer

- **Treat private backend changes as deliberate compatibility changes.** Keep
  the revu-owned Codex revision stable unless request/response behavior changes
  incompatibly. Do not change API Direct signatures or cache identity.
- **Reuse, don't fork:** the `DirectRunner` loop, tools, budget, evidence,
  finalizer, retry logic and sanitized transport error mapping.
- **No paid or live calls in CI.** The integration checks and the bench use
  subscription quota and require explicit owner task authorization under the policy above.
- **Phase 2 authorization:** the owner authorized proceeding without live §3
  answers, using conservative correctable defaults (loopback OAuth, separate-session
  rotation warning and fail-closed isolation). Unknown observations
  remain unknown, not backend acceptance; later transport policies must stay
  correctable and Phase 3 retains separate scope/acceptance. Owner evidence may
  refine these defaults; it never relaxes registry/tool/trust boundaries.
- **Keep working notes** in `.slim/deepwork/openai-subscription.md`.

### Wire-policy refinement v1

Source pinned on 2026-10-16: [openai/codex responses.rs](https://github.com/openai/codex/blob/a45b8ccb016fb74f63a6bc29e701568e387cbe38/codex-rs/codex-api/src/sse/responses.rs),
commit `a45b8ccb016fb74f63a6bc29e701568e387cbe38` (committer date 2026-10-16T04:42:32Z).
`process_responses_event` lines 497–508 treats `codex.response.metadata`
and `response.metadata` as unhandled informational events. Accessors at
195–265 read headers (model and turn state), metadata (verification,
moderation and safety buffering), and top-level `safety_buffering`.
Revu's strict shape requires type to be one of those two event names and
permits only optional string response_id, nonnegative safe-integer
sequence_number, plain-object headers and metadata, and boolean, null or
plain-object safety_buffering. Source lines 160–175 define type, headers,
metadata and safety_buffering; lines 178–182 accept any JSON safety_buffering
value, while fixtures at 1904–1914 exercise false, an object and null. Revu
intentionally rejects other JSON forms. Fixtures at 1681–1686 and 2012–2017
supply string response_id and integer sequence_number (these two fields are
not declared in the Rust struct). These are bounded Revu checks, not a claim
that the official client enforces this strict shape.
Both metadata types are informational only, dropped before response assembly, counted
against existing limits, and never accepted post-terminal. They cannot change
calls, terminal state or usage. Custom tool input delta/done and
`responsesapi.websocket_timing` remain rejected; no tools or WebSocket support
is added. The capability policy and signature inputs are unchanged.

The closed `protocol_event` vocabulary is
`response.custom_tool_call_input.delta`, `response.custom_tool_call_input.done`,
`responsesapi.websocket_timing`, `response.*.delta`, `response.*`, `codex.*`,
`other` and `missing`, only for protocol/sse-event-type failures. No raw event
name, truncated provider text or event-name hash is emitted.
This is source evidence for a refinement, not live backend acceptance or a
reconstruction of any failed provider request.


### Wire-policy refinement v2: transport keepalive

Source verified on 2026-11-01: [openai-node ResponseAccumulator.ts](https://github.com/openai/openai-node/blob/dac03680ad3ac920032e27d5743d046a03171a8c/src/lib/responses/ResponseAccumulator.ts),
commit `dac03680ad3ac920032e27d5743d046a03171a8c`. Its
`ResponseKeepAliveEvent` declares exact type `keepalive` and required numeric
`sequence_number`; the accumulator handles it without changing response state.
The [upstream regression test](https://github.com/openai/openai-node/blob/dac03680ad3ac920032e27d5743d046a03171a8c/tests/lib/ResponseAccumulator.test.ts#L132-L143)
asserts the returned snapshot is the same object with unchanged contents.

Revu accepts only `{ type: "keepalive", sequence_number: n }`, with exactly
those two keys and a required nonnegative safe integer `n`. These bounds are
Revu's stricter policy, not bounds established by the upstream numeric type.
The event is informational only: it is dropped before response assembly, remains
subject to existing stream/frame limits, and is rejected after terminal. It
cannot change calls, usage, or terminal state. All other unknown events and
fields remain rejected; tool acceptance and the closed diagnostic vocabulary
are unchanged. No raw event name, payload, or event-name hash is logged.

Capability-policy and signature inputs remain unchanged: this exception only
discards bounded transport information and adds no response or tool capability.
The offline regression establishes compatibility with this source-defined
event, not live Codex backend acceptance or proof that `keepalive` caused the
reported intermittent failures.
