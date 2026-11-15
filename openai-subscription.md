# Spec: OpenAI (ChatGPT) subscription support via pi-ai

Status: G2 auth and G3 Phase 3 transport shipped (§§4–9/10.2–10.3), 2026-10-14.
DirectRunner is the sole/default runner. Exactly pinned pi-ai 0.73.1 provides only
isolated OAuth/transport; revu retains registry prompts/tools, loop, sandbox, budgets,
evidence, stable-tool finalization with execution disabled, telemetry and guards.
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
harness-isolation restrictions. G1 remains manual investigation tooling, not live evidence.
Registered in `docs/DESIGN.md` §33 and `docs/ROADMAP.md`.

## 1. Goal and approach

Let the owner run reviews on a ChatGPT Plus/Pro subscription instead of
per-token API billing. Every runner guarantee stays in force: registry
prompts, registry tools only, weighted budgets, the sandbox, tool evidence,
the finalizer, usage accounting and cache identity.

### Use pi-ai as a transport, not Pi as a harness

**What pi-ai is.** `@mariozechner/pi-ai` is the LLM library underneath the
Pi coding agent. It lists OpenAI Codex (ChatGPT Plus/Pro subscription,
OAuth) as a supported provider. Login and token refresh are exposed through
`@mariozechner/pi-ai/oauth`, which works in Node but not in browsers.
Requests go to ChatGPT's own backend in Responses-API form.

**Why not the Pi CLI.** Running the Pi coding agent (`pi`) would bring back
the Phase 5 problem: the harness sends its own system prompt and tools.

**The design.** Use pi-ai as a new **transport inside the existing
`DirectRunner`**, beside `openai-compatible` and `anthropic`:

- revu keeps building every request: system prompt from the registry, tools
  from the tool layer, its own loop, budget and finalizer;
- pi-ai only supplies authentication and the wire format for the
  subscription backend.

The runner contract tests then apply unchanged.

### Constraints

- **Local and owner-only.** This uses the owner's own subscription, from the
  owner's machine. It must never run for anyone else (§8).
- **Unofficial access.** This is not an official OpenAI API, so it can break
  or be restricted at any time. When it fails, it must fail clearly. It
  never falls back to a paid API endpoint silently.

## 2. Current behaviour this spec builds on

- **`DirectRunner`** (`src/runner/direct.ts`) owns the loop, the
  tools (`src/tools/`), the budget meter, evidence, the finalizer, retries
  and usage mapping. Transports are `openai-compatible.ts` and
  `anthropic.ts`, sharing errors and helpers from `transport.ts`.
- **Endpoints** are configured under `[engine.direct.endpoints.<name>]`,
  discriminated by `transport`. Models map to endpoints through
  `[engine.direct.models]`.
- **Signatures and cache identity** come from
  `DirectRunner.signature(model, agent)`. Each transport contributes its
  name, its endpoint host and model, and its capabilities.
- **Not usable:** the Codex CLI adapter (Phase 5) is blocked, and Phase 6
  (Claude subscription) is deferred.

## 3. Integration checks (first PR; nothing user-visible)

Feasibility is not in question. Pi and several other clients already run
ChatGPT subscriptions with their own system prompts and their own tools. A
current example request to the Codex backend carries a custom
`"instructions"` field and nothing Codex-specific. So this phase does **not**
decide whether to build. It pins down the details pi-ai and the backend
expose, so that §4–§7 match reality.

Use a script under `scripts/check-openai-codex.ts` and the owner's
subscription. Record the answers in the PR description. Capture request
bodies only through pi-ai's own hooks, with tokens redacted.

1. **Runtime.** `@mariozechner/pi-ai`, pinned to an exact version, imports
   and runs under the Bun version revu uses, including `loginOpenAICodex`
   and `getOAuthApiKey` (refresh).
2. **Instructions.** Record what pi-ai sends as `instructions` when given
   revu's registry prompt, and confirm it carries no extra text.
   - If this pi-ai version prepends anything (older Codex-backend clients
     injected Codex's instructions), set the request field directly if
     pi-ai allows it. Otherwise record the injection and surface it in
     `revu doctor`.
   - This is a note-and-handle item, not a stop condition.
3. **Tools.**
   - The request carries only the tools revu passes.
   - Tool calls round-trip: call → revu executes → result → next turn.
   - A turn can be sent with no tools, for the finalizer.
4. **Tool schemas.** pi-ai types tool parameters as TypeBox. Can revu pass
   its existing JSON Schemas directly (TypeBox output is JSON Schema), or
   does it need a thin adapter?
5. **Usage.** Which per-request fields exist: input, cached input, output,
   reasoning.
6. **Caching.** Turn 2 onwards and a second sample with the same prefix
   show cached input. Record which pi-ai option (session id or
   `prompt_cache_key`) is needed.
7. **Models.** The ids the owner's plan accepts; whether pi-ai's model
   registry knows them or a custom model descriptor is needed; and whether
   reasoning effort can be set.
8. **Limits.** What a rate limit looks like (status, `Retry-After`), and
   what "usage limit reached for this period" looks like, so they can be
   told apart (§6.3).
9. **Refresh-token rotation.** Does a revu refresh sign out the Codex CLI
   or `pi` CLI on the same account? This decides the warning in §5.2.

The only stop condition: if item 3 shows the backend adding tools revu
didn't pass, stop and report. Everything else adjusts the implementation.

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

- The new `transport` variant has no `base_url` or `api_key_env`.
  pi-ai owns the endpoint and the credentials come from `auth_file`.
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
  The pinned SDK catalog stays unchanged; the worker uses the same closed lookup.
  Descriptors use name=id, fixed Codex provider/API/origin and text-only adapter
  policy, with opt-in low/medium/high reasoning only. Advertised xhigh stays ignored.
  Entitlement, backend tool acceptance, token limits and pricing remain unknown.
  Overlay `contextWindow=0`/`maxTokens=0` are inert UNKNOWN structural SDK
  sentinels, not provider maxima, local ceilings or actual token bounds: the pinned
  full-stream path does not use them; no output-limit option is sent. SDK cost zeros
  neutralize SDK money only; Revu usage/configured prices/incomplete notional guards
  remain authoritative. Only overlay signatures add version/provenance/text/limit
  policy; other models' identities are unchanged, without account/auth/timestamp data.
- `max_concurrency` is enforced by a per-endpoint semaphore in the runner.
  Subscription limits are per account, so this sits *below*
  `[review] max_parallel`.

### 4.2 Requests

- **Message mapping.** revu's message list maps to pi-ai's context:
  - system prompt = the registry prompt, or per §3.2;
  - messages = the user pack, assistant turns and tool results;
  - tools = exactly the tool map for the agent.
- **Finalizer.** Production finalization retains stable tool definitions with
  execution disabled, matching `DirectRunner`. §3.3 deliberately tests a G1
  no-tools continuation for compatibility, not the production runtime
  finalizer contract.
- **Reasoning effort.** `variant` maps to pi-ai's reasoning option when
  `reasoning_effort = true`. Otherwise `variant_ignored`.
- **Streaming.** If pi-ai only streams, consume the stream internally and
  return one response. Enforce the same response-size bound as
  `transport.ts` (8 MiB) and the same timeouts.
- **Errors.** Every pi-ai error maps onto the existing `Transport*Error`
  types, so retry, finalizer and partial-result handling stay as they are.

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

  `revu runs` shows `notional` beside the cost. Cost guards
  (`max_cost_usd`, `max_daily_cost_usd`) keep working on notional cost,
  because they protect quota as well as money. Missing usage fields remain
  incomplete; configured prices on measured fields still yield a notional
  lower bound. Completed subscription tasks with a positive, fully priced
  lower bound contribute to historical run-budget estimates. Local and PR
  post-review guards include measured spend plus any available remaining-task
  estimate, and refuse when measured spend alone exceeds the limit even if
  there is no remaining-task history. Unpriced or unmeasured subscription
  history does not create an estimate; post-review run guards retain the existing
  missing-price skip. Completeness flags are never upgraded.

### 4.4 Signature

The transport's signature contribution is:

- the transport name `openai-codex`;
- the pinned pi-ai version;
- the backend model id;
- capabilities (`reasoning_effort`, whether instructions are injected per
  §3.2);
- the registry digest and tool layer version, as for other transports.

The account id is **not** included: switching accounts on the same plan
must not invalidate caches.

## 5. Authentication

### 5.1 Commands

G2 auth and G3 configured store selection are shipped. Without configured endpoints,
commands use `~/.config/revu/auth-owner/openai-codex.json`, independent of XDG_CONFIG_HOME.
Status enumerates distinct configured trusted stores without SDK calls; login/logout
require `--endpoint <name>` when multiple stores exist. Unknown providers fail clearly.
Login requires an interactive owner terminal outside CI; logout is serialized/idempotent.

- `revu auth login openai-codex` runs pi-ai's OAuth login (browser PKCE)
  and writes credentials to `auth_file`.
- `revu auth status`: per provider, logged in or not, token expiry, and a
  masked account id (last 4 characters). It never prints tokens.
- `revu auth logout openai-codex` deletes the credentials file.

### 5.2 Storage

G1 retains its manual-only `~/.config/revu/auth/openai-codex.json` store. Production
reserves/refuses that unlocked namespace and uses `auth-owner` instead; no automatic
import or migration occurs. Obtain a fresh owner login, never copy checker tokens.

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
  retried in a loop.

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
- Every isolated attempt has a single-use physical fetch fuse; no hidden SDK retries.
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

G3 doctor reports the exact/importable OAuth and transport SDK pin, configured auth
presence/expiry and owned 0700/0600 permissions, max_concurrency, registry-exact
instruction policy (backend acceptance explicitly unverified), durable cooldown,
and "unofficial subscription access; may change or stop working". Optional missing,
expired or unsafe auth warns without breaking API-only setup. Normal doctor/status
never refresh or infer; SDK inspection is import-only. SIGINT/SIGTERM during import
inspection drains the worker and cancels doctor (exit 130/143).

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
after successful refresh, without double-counting the original request. Tests use fake SDK only.

## 8. Local-only guard

- **Owner-only.** The `openai-codex` transport is refused whenever revu
  runs on behalf of someone other than the logged-in owner. Today that is
  never the case, but the check exists for any future hosted or multi-user
  mode: such a mode must set a flag that this transport rejects.
- **Never committed.** Credentials can't come from repo files or
  environment variables. Only `auth_file` is accepted, so a repo config
  can't supply a token.

## 9. Tests

Normal checker and transport behavioral tests use an injected/stubbed pi-ai
SDK, with no network access and no real credentials. The dedicated offline
`test/openai-codex-pin.test.ts` instead imports the real installed pinned SDK
and OAuth exports and inspects package metadata, export resolution, and static
provider/model registries. It makes no requests, accesses no credentials, and
invokes no login, refresh, or other authentication operations. Missing or
mismatched required runtime dependencies or exports fail normally; these
checks are never skipped or replaced with fake imports.

- **Runner contract.** The transport passes the shared runner contract
  suite (`test/runner-contract/`): registry prompt, registry tools only,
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
- **Concurrency:** the semaphore caps parallel requests across tasks.
- **Limits:**
  - 429 is retried;
  - usage-limit exhaustion is fatal, marks the endpoint, and is respected by
    poll;
  - there is no implicit fallback;
  - an explicit fallback is used and labelled.
- **Cost:** costs are marked notional, and guards still apply.
- **Manual live integration check (optional, later phase):** runs outside the
  automated test suite and never in CI; requires explicit authorization in the
  owner’s task, `REVU_LIVE_OPENAI_CODEX=1`, and the owner’s saved login. It sends
  one small reviewer task through the full loop with one tool call and checks
  the result.

## 10. Phases

1. **Integration checks** (§3): script plus findings in the PR, with no
   production changes.
2. **Auth (G2 shipped):** the `revu auth` commands, credential storage,
   bounded OAuth/refresh services and locking, and local doctor auth checks.
   Authentication only; no subscription review dispatch or backend acceptance.
3. **Transport (G3 Phase 3 shipped):** `openai-codex` inside `DirectRunner`, strict
   endpoint/model config, isolated bounded requests, native shared slots/cooldown,
   fatal limit handling, explicit admission-only fallback, actual endpoint identity,
   persisted usage/notional billing and guarded owner doctor probes. Offline runner
   contract and compiled stub tests are acceptance, not live §3 evidence.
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

- **Claude subscriptions.** pi-ai also supports Anthropic OAuth. Anthropic
  bills third-party harness use of subscriptions as extra usage, so this
  spec does not add it.
- **GitHub Copilot and other OAuth providers** in pi-ai.
- **Using the Pi CLI as a harness.**
- **Hosted or multi-user use of subscription auth**, which §8 forbids.

## 12. Notes for the implementer

- **Pin `@mariozechner/pi-ai` to an exact version.** Its OAuth flows track
  a private backend, so treat upgrades as deliberate changes. In G3 the
  version contributes to the Codex transport signature; G2 authentication
  leaves existing API Direct signatures/cache identity unchanged.
- **Reuse, don't fork:**
  - the `DirectRunner` loop, tools, budget, evidence, finalizer and retry
    logic;
  - the `transport.ts` error types and `redact`.
- **No paid or live calls in CI.** The integration checks and the bench use
  subscription quota and require explicit owner task authorization under the policy above.
- **Phase 2 authorization:** the owner authorized proceeding without live §3
  answers, using conservative correctable defaults (loopback OAuth, separate-session
  rotation warning, exact SDK pin and fail-closed isolation). Unknown observations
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
Both metadata types are informational only, dropped before the SDK, counted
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
The event is informational only: it is dropped before SDK delivery, remains
subject to existing stream/frame limits, and is rejected after terminal. It
cannot change calls, usage, or terminal state. All other unknown events and
fields remain rejected; tool acceptance and the closed diagnostic vocabulary
are unchanged. No raw event name, payload, or event-name hash is logged.

Capability-policy and signature inputs remain unchanged: this exception only
discards bounded transport information and adds no response or tool capability.
The offline regression establishes compatibility with this source-defined
event, not live Codex backend acceptance or proof that `keepalive` caused the
reported intermittent failures.
