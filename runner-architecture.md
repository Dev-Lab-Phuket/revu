# Spec: runner architecture

Status: the Rust binary uses Direct as its sole/default runner. Legacy OpenCode
configurations require the explicit migration in §11.8. Historical phase
records and TypeScript source references below belong to the archived rollout;
see [the Rust engineering brief](docs/rust-rewrite/BRIEF.md) for the current workspace.

Historical private evaluation details omitted. Retained limitations and gates are
not synthetic measurements or a new claim of live recall, cost or backend acceptance.

## 1. Goals

Revu must run well for three audiences:

| Audience | Pays with | Default backend |
| --- | --- | --- |
| Local operators | API usage | direct runner |
| Open-source users | Their own API key, or a local model | direct runner via OpenRouter or any OpenAI-compatible endpoint |
| Commercial or hosted API deployments | Operator/customer API keys | direct runner via direct provider endpoints; not subscription auth |

Requirements that follow from that table:

1. **API use requires a configured endpoint, model routes and its API key.**
   No subscription or OpenCode install is required. Owner-local subscription
   setup is optional (§9.1).
2. **Revu owns the context.** The system prompt, tool set and cached
   prefix are revu's. No harness-injected prompts or tool schemas.
3. **Transports share one runner contract**, so usage, budgets and caches remain consistent across configured endpoints.
4. **Subscription access is a DirectRunner transport, not a harness adapter.** The owner-local OpenAI Codex transport is shipped; stopped/deferred harness spikes remain recorded in §9 and §11.

## 2. Historical starting point (before the rollout)

- **`Runner` interface** (`src/runner/runner.ts`):
  - input: `run(RunOptions)`, where `RunOptions` has `agent`, `prompt`,
    `cwd`, `model`, `variant`, `cacheKey`, `timeoutMs`, `maxTurns`,
    `finalizeOnLimit`, `signal`, `telemetry`;
  - output: a `RunResult` with `text`, `usage` (input / cache_read /
    cache_write / output / reasoning / turns), `application_prompt`,
    `first_step_usage`, `tool_evidence`, `steps`, `usageComplete`,
    `timed_out`, `finalized_after_cap`;
  - failures throw `RunFailure`, which carries a partial result;
  - `check()` feeds `revu doctor`.
- **The only backend** is `OpencodeRunner`. It spawns `opencode run --agent
  <name>` against an isolated config in `~/.config/revu/opencode`.
  - Agents: `reviewer`, `verifier`, `gate`, `fix-verifier`, and `fixer`,
    which writes files.
  - Each agent's prompt is `engine/opencode/agent/<name>.md`. Its tools are
    restricted only through `permission` in `opencode.json`. The reviewer's
    bash is limited to `git diff|log|blame|show` and `gh pr view`.
  - When the turn cap is reached or the task times out, the same session is
    resumed with a finalizer prompt ("budget exhausted; no more tool calls;
    output your findings now").
- **Tool evidence** is parsed from OpenCode events. Tool names are
  normalized: `read`, `grep`, `glob`, `list`, `*_ctx_search`,
  `gitnexus_impact`, `gitnexus_context`, and so on. Only paths and symbols
  are kept as input detail. Lever A's metrics and redundant-search counting
  depend on this format.
- **Engine signature** (`engine-signature.ts`) hashes the OpenCode config
  files. It is part of cache identity and the gate's memo.
- **Config:**
  - `[engine] runner` accepts only `"opencode"`;
  - `[engine] mcp` holds OpenCode MCP config;
  - `[models]` uses OpenCode `provider/model` ids;
  - `[prices]` is keyed by those same ids.
- **Read budgets** are enforced by prompt instruction plus `maxTurns`, not
  counted in code.

## 3. Architecture

```
stages ──► create_runner ──► DirectRunner
                                ├─ transport: openai-compatible
                                ├─ transport: anthropic
                                └─ transport: openai-codex
```

- **`create_runner`** in `crates/revu-engine/src/runner/direct.rs` constructs only
  `DirectRunner`, which implements `Runner`. Trusted model-to-endpoint mappings
  select the transport. The optional [native Codex transport](openai-subscription.md)
  uses loopback PKCE OAuth and bounded Responses SSE. Its explicitly configured,
  admission-only endpoint fallback is not a fallback to another runner.
- **The revu agent registry** (§5) supplies every runtime agent's prompt, tool set and output contract.
- **The revu tool layer** (§6) provides the path sandbox, budget accounting and evidence recording used by Direct.

## 4. Configuration

```toml
[engine]
default_backend = "direct"          # optional; Direct is the only accepted value

# Optional compatibility routes may contain only "direct".
# Endpoint selection uses engine.direct.models below.
[engine.routes]
"openai/*"    = "direct"
"anthropic/*" = "direct"
"deepseek/*"  = "direct"

[engine.direct]
# Named endpoints. API keys are read from the named environment variable,
# never stored in config.
[engine.direct.endpoints.openrouter]
transport = "openai-compatible"
base_url  = "https://openrouter.ai/api/v1"
api_key_env = "OPENROUTER_API_KEY"
# model id prefix → endpoint model name mapping (optional; default strips nothing)
provider_pin = { "deepseek/*" = ["DeepSeek"] }   # OpenRouter provider routing

[engine.direct.endpoints.deepseek]
transport = "openai-compatible"
base_url  = "https://api.deepseek.com"
api_key_env = "DEEPSEEK_API_KEY"

[engine.direct.endpoints.anthropic]
transport = "anthropic"
base_url = "https://api.anthropic.com/v1"
max_tokens = 20000
api_key_env = "ANTHROPIC_API_KEY"

# Which endpoint serves which models (first match wins).
[engine.direct.models]
"deepseek/*"  = "deepseek"
"anthropic/*" = "anthropic"
"*"           = "openrouter"
```

Rules:

- **Migration.** Remove engine.runner, engine.config_dir, engine.mcp, and OpenCode defaults/routes. Legacy settings fail with migration guidance. engine.direct remains optional at parse time; missing endpoints/model mappings fail closed at runtime/check.
- **Base URLs.** Only `https://` is allowed, except literal loopback
  `http://` URLs for local models (Ollama, vLLM, LM Studio).
- **Model ids** stay in revu's `provider/model` form. Each endpoint maps
  them to its own model name: OpenRouter takes the id as-is, and native
  providers drop the prefix. A per-endpoint `model_map` table handles
  exceptions.
- **`[prices]`** stays keyed by revu model id. When an endpoint reports a
  per-request cost (OpenRouter does), record it as `cost_reported`
  alongside the computed cost, and prefer it in accounting.
- **`revu doctor`** uses the network-free Direct runner check to validate model mappings and required API-key environment variables without revealing values. `--model-probe` remains an explicitly requested model call; it is not part of the default check.

## 5. Agent registry

### 5.1 Definitions

A new directory, `agents/`, holds one directory per agent: `reviewer`,
`verifier`, `gate`, `fix-verifier`, `fixer` and the read-only, tool-free `classifier`. Each contains:

- `prompt.md`: the system prompt, moved from `engine/opencode/agent/*.md`;
- `agent.json`:

```json
{
  "name": "reviewer",
  "tools": ["read_file", "read_signatures", "grep", "glob", "list", "git", "gitnexus"],
  "git_allow": ["diff", "log", "blame", "show"],
  "writes": false,
  "output": "findings",
  "finalizer": "budget exhausted; no more tool calls; output your findings now"
}
```

`output` is one of `findings` (the lenses wrapper plus a JSON block, as
today), `verdicts`, `gate`, `fix` or `text`.

- `gh pr view` is not a reviewer tool; required PR metadata is supplied in the pack.
- `fixer` alone has `writes: true`, and Direct requires its immutable host-minted write scope before offering `edit_file`. All other registered agents are read-only.

### 5.2 Registry digest

The registry has a digest: a framed hash of every `prompt.md` and
`agent.json`. It replaces the prompt-file part of the engine signature for
every backend (§8).

### 5.3 Historical OpenCode freeze (removed in Phase 8)

The following describes the transitional Phase 1 freeze. Phase 8 removed the OpenCode assets, engine signature and drift test; registry asset/read-only checks remain.

- **Seeding.** The registry prompts are copied once from
  `engine/opencode/agent/*.md` when `agents/` is created.
- **Freeze.** From then on, `engine/opencode/` is frozen: no prompt or
  permission edits.
- **Drift test.** A test compares each registry `prompt.md` with its frozen
  OpenCode counterpart and fails if they differ. A prompt change therefore
  has to be made in both places, or not at all, while both backends run.
  This keeps bench comparisons fair.
- **Engine signature.** `engine-signature.ts` keeps validating the frozen
  files, unchanged. It's deleted together with OpenCode.

## 6. Tool layer

### 6.1 Tools

`src/tools/` implements each tool as `{ name, schema, weight, run(input,
ctx) }`. `ctx` carries the worktree root, the budget meter, the evidence
recorder and the abort signal.

| Tool | Input | Weight | Notes |
| --- | --- | --- | --- |
| `read_file` | path, start_line?, end_line? | 3 whole file, 1 with a range | at most 400 lines per call; longer reads are cut with a notice |
| `read_signatures` | path | 1 | declarations from `input/declarations.ts` |
| `grep` | pattern, path?, glob? | 1 | ripgrep; at most 100 matches, each with ±2 lines |
| `glob` | pattern | 1 | at most 200 paths |
| `list` | path | 1 | one level |
| `git` | subcommand from `git_allow`, args | 1 | runs with no shell and a fixed argv; refs and paths validated |
| `gitnexus_impact` / `gitnexus_context` | as today | 1 | via the existing client in `context/gitnexus.ts` |
| `edit_file` | path, old_text, new_text | 1 | Phase 7 fixer only; immutable host scope and replace-once precondition (§7.7) |

These weights match the ones in the read budget that the pack already
describes to the model.

### 6.2 Sandbox

- Every path is resolved with `realpath` and must stay inside the task's
  `cwd`. Symlinks that escape are refused.
- `.git/` internals are refused, apart from what the `git` tool itself
  reads.
- The tools never read files named by the ignore lists in the review
  config.
- There is no network access. The one exception is the GitNexus MCP
  client, which already runs locally.

### 6.3 Budget

- The meter charges each call's weight. Once the budget is used up, tool
  calls return a fixed "budget exhausted" result and are not run.
- The runner then forces the finalizer turn (§7.4). This is the first
  backend where the budget is enforced in code, not just requested in the
  prompt.

### 6.4 Evidence

Every call is recorded as a `ToolEvidence` entry, in exactly today's format:
the normalized name, status, input bytes and hash, and the path or symbol
detail within the existing bounds.

Evidence names map one to one onto today's names. `read_file` is recorded as
`read`, and `grep` as `grep`, so Lever A's metrics, redundant-search counting
and read-target classification work unchanged.

## 7. Direct runner

### 7.1 Loop

```
messages = [system(prompt.md), user(pack)]
for turn in 1..maxTurns:
    response = transport.complete(messages, tools(agent), cache hints, variant)
    record usage
    if response has tool calls:
        if budget exhausted: break
        run tools (in order, sequentially), append results
        if budget exhausted: break
        continue
    return response text
on cap, timeout or exhausted budget: one finalizer turn with tools disabled
```

- **Parallel tool calls.** When the model requests several in one turn,
  they run sequentially in the order given. Each is charged against the
  budget, and once it's exhausted the rest get the "budget exhausted"
  result.
- **Timeouts.** `timeoutMs` covers the whole run. Each request also has its
  own timeout, default 120 s. Retries are only for 429, 5xx and network
  errors: up to 3, with exponential backoff and jitter, respecting
  `Retry-After`. Retries do not count as turns.
- **Aborts.** An abort stops the in-flight request and throws `RunFailure`
  with the usage recorded so far.

### 7.2 Transports

**`openai-compatible`.** This covers OpenRouter, OpenAI, DeepSeek and local
servers.

- Chat Completions with `tools` and `tool_choice: "auto"`; `tool_choice:
  "none"` on the finalizer turn.
- **Caching:** send `prompt_cache_key` when the endpoint accepts it (OpenAI
  and OpenRouter), set to revu's existing `cacheKey`. Keep the cached prefix
  byte-identical: system prompt, then tool definitions in a fixed order,
  then the pack's stable part up to the stable boundary.
- **Provider pinning:** for OpenRouter, send its provider-routing preference
  from `provider_pin` with fallbacks disabled, so cache hits and quality
  don't vary between runs.
- **Usage:** read `usage.prompt_tokens`, `completion_tokens`,
  `prompt_tokens_details.cached_tokens` and
  `completion_tokens_details.reasoning_tokens` where present. Missing
  fields count as 0, with `usageComplete = false`.
- **Effort:** map `variant` (`low` / `medium` / `high`) to the endpoint's
  reasoning-effort parameter where the model supports one. Otherwise ignore
  it and record `variant_ignored`.

**`anthropic`.** Messages API with native tool use.

- **Caching:** put explicit cache breakpoints after the system prompt plus
  tool definitions, and after the pack's stable prefix. That's two of the
  available breakpoints.
- **Usage:** map `input_tokens`, `cache_read_input_tokens`,
  `cache_creation_input_tokens` and `output_tokens`.
- **Effort:** map `variant` to extended-thinking budgets per model where
  supported.
- **Before building it,** check whether Anthropic's OpenAI-compatible
  endpoint supports cache control. If it does, this transport can wait.

### 7.3 Output

- For agents whose output is `findings`, `verdicts` or `gate`, request
  structured output with revu's JSON schema, when the endpoint and model
  support it. Keep the current parsers as the fallback, and use them
  always when structured output isn't available.
- The lenses wrapper for correctness becomes a `lenses` field in the
  structured schema. It's rendered back into today's text form, so
  `parseFindings` stays the single parser.

### 7.4 Finalizer

On a turn cap, a timeout or an exhausted tool budget, send one more request:

- the conversation so far, plus the agent's finalizer text as a user
  message;
- tools disabled;
- a cap-triggered finalizer runs until the later of the task deadline and
  60 s from finalization; a timeout-triggered finalizer gets a fresh 60 s.
  The configured per-request timeout still applies.

Set `finalized_after_cap` or `timed_out` as OpenCode does today.
`finalizeOnLimit: false` throws instead, as it does today.

### 7.5 Results

`RunResult` is filled exactly as the OpenCode backend fills it:

- `application_prompt` is the digest of the user message;
- `first_step_usage` is the first turn's usage;
- `steps` equals the number of turns;
- `sessionId` is a revu-generated run id.

New optional fields:

- `backend`: `"direct"`;
- `endpoint`: the endpoint name;
- `provider`: what the endpoint reported;
- `cost_reported`: if present.

### 7.6 Secrets

- API keys come only from environment variables named in config.
- Keys are never logged or stored, and never sent anywhere except their
  own endpoint.
- The child-env sanitizer already strips secrets from spawned processes.
  The direct runner spawns nothing except `git` and `rg`, both with
  sanitized environments.

### 7.7 Fixer

The authority and tool contracts below remain current. OpenCode compatibility/default statements describe Phase 7 only; Phase 8 supersedes them with Direct-only runtime and runtime/check mapping validation (§11.8).
Phase 7 permits only the exact registered `fixer` to use DirectRunner's
write capability. This is lower authority than OpenCode's existing edit
permission: existing allowlisted text files only, one bounded replacement
per call, no shell or publication authority. OpenCode remains the default
and its permissions, prompts and execution path remain unchanged.

#### 7.7.1 Host capability

`runFixCommand` alone mints a structured immutable per-run capability
(`RunOptions.writeScope` or equivalent) from the prepared exact-head
worktree and selected fix plan allowlist. It contains the canonical root,
exact relative paths, tracked modes `100644`/`100755`, and a fixed host
max-file-byte limit of 1 MiB. It is not model input or configurable policy.
Never parse or infer authority from prompt, registry, model output or cwd.

Reuse/export `DENIED_PATH`, `safePath` and `trackedEntry` from
`src/fix/diff.ts`; do not duplicate admission policy. Scope entries must
be allowlisted existing tracked regular files admitted by those helpers;
record their checked existing permission bits alongside the tracked mode.
Scope root is `realpath(prepared.cwd)`; Direct preflight requires
`realpath(RunOptions.cwd)` exactly equal, including macOS tmp symlinks.
Refuse a writes agent without valid scope, scope on an agent without the
edit tool, or canonical root/cwd disagreement before any provider request.
The scope is frozen for the run, not widened after a tool call.
Direct accepts write authority only for the exact registered `fixer`;
bypassing routing cannot authorize another write agent.
OpenCode ignores `writeScope`; its path remains behaviorally byte-identical.

#### 7.7.2 Replace-once tool

`edit_file {path, old_text, new_text}` is the concrete Phase 7 capability,
replacing the earlier `write_file` shorthand, not a full-file write API.
All three fields are required strings; extra fields are refused.
`old_text` is non-empty and must occur exactly once in the current file
(including overlapping matches). Zero/multiple matches are stale-content
refusals. This precondition reduces model elision and accidental overwrite.

Before filesystem access, the exact model path must byte-match a scope
entry without normalization. Reject absolute paths, `./`, `..`, backslash,
control characters, `.git`, denied, ignored and unallowlisted paths. Then
require realpath equality with the scoped root/path and lstat regular,
non-symlink status. The exec bit `0o100` must match the tracked mode;
setuid/setgid/sticky must be clear. Preserve other permission bits and
require the existing permissions to match the scope's recorded permissions.

Existing bytes must decode as fatal UTF-8 without dropping a BOM; old/new
text must be well-formed Unicode and NUL-free. Existing content is also
NUL-free. Each old/new encoded string is capped at 64 KiB; existing and
resulting files are capped at the fixed 1 MiB host limit. Exceeding either
byte cap returns `FILE_TOO_LARGE`. Preserve every
byte, newline, BOM and CRLF outside the exact replacement. No binary
editing, newline normalization or implicit path/text repair.
Read at most the host file limit plus one byte and refuse excess before
decoding; a stat size check alone is not a bounded read.

#### 7.7.3 Atomic replacement

Threat model: one sequential writer and no concurrent untrusted process;
no descriptor-relative/inode scheme. Use a same-directory temp opened
with `O_CREAT|O_EXCL|O_WRONLY`; add `O_NOFOLLOW` where available, while
`O_EXCL` is the required guarantee. Explicitly chmod the temp to the
target's existing `st.mode & 0o777`, already checked against scope, then
write the bounded replacement. Immediately before rename, re-lstat the
target: changed type/mode/size since read returns `STALE_CONTENT`. Check
abort, then rename over the target. Remove the temp on error/abort.
Never modify an existing inode in place: rename leaves any hardlinked
external inode intact. No target create/delete/rename or mode change;
temp/rename are implementation mechanics only. A valid no-op returns
`changed: false` without touching mtime. No fsync is required: the worktree
is disposable and host gates alone authorize publication.

#### 7.7.4 Results, budgets and finalizer

Only `edit_file`'s own results are `{ok: true, changed: boolean}` or
`{ok: false, error: CODE}`. Its codes are `PATH_DENIED`, `CONTENT_INVALID`,
`FILE_TOO_LARGE`, `STALE_CONTENT`, `IO_FAILED` and `ABORTED`. Do not return
content, errno, absolute paths or secrets. Schema rejection, budget
exhaustion, unknown-tool, call-cap and thrown-error handling retain the
existing shared DirectRunner outputs unchanged.

Use existing `ToolEvidence`: name `edit`, status, standard `input_bytes`/
`input_sha256`, and `input.path` as the only input detail. Old/new text
never enters `input`; fixer evidence is neither persisted nor emitted.
Weight is 1 with the existing meter and 32-call/turn cap; no write counter.
`runFixer` currently has no finite `toolBudget`: the actual write bound is
40 turns × 32 calls plus per-file/scope caps, not a finite meter limit.

Reviewer/read-only agents never receive `edit_file`. As for every Direct
finalizer, fixer finalizer requests keep the stable tool definitions but disable
tool selection; returned tool calls cannot execute. Provider
request retries cannot replay already-applied tools: append each result
once before another request; retry that request, not the tool batch.

#### 7.7.5 Historical Phase 7 routing and identity

Use existing first-matching model route/default rules, not new config:

| Agent | Selected backend | Phase 7 result |
| --- | --- | --- |
| Exact registered `fixer` | OpenCode | unchanged OpenCode safety path |
| Exact registered `fixer` | Direct, model resolves | Direct with valid host scope |
| Exact registered `fixer` | Direct, model unresolved | fail closed; no silent fallback |
| Exact registered `fixer` | future subscription adapter (historical proposal only) | proposed OpenCode fallback; removed in Phase 8, not current Codex transport behaviour |
| Unknown, classifier, any other `writes: true` agent | any | OpenCode |
| Other registered read-only agent | any | existing routing unchanged |

Explicit/direct-selected resolution failure is not adapter fallback.
Existing configurations whose effective fixer model
(`models.fixer ?? models.correctness`) already routes Direct will move the
fixer to Direct in Phase 7; the PR must call out this compatibility change.
When any repo has `fix_agent = true`, config validation stops exempting
fixer endpoint mapping: a missing mapping is a config error. When no repo
enables `fix_agent`, validation remains unchanged.
Doctor reports the resolved fixer backend. Direct fixer signature remains
null: no fixer result cache. The fixer tool-list change changes the
registry digest once; accept one-time Direct reviewer/verifier/gate cache
misses. OpenCode engine signature and cache identity remain unchanged.

#### 7.7.6 Host gates and boundaries

DESIGN §30 remains authoritative for exact-head worktree isolation, real
filesystem diff admission, trusted owner verification, cost cap, snapshot
rechecks, immutable publication, receipt-before-ref ordering, leases,
recovery and cleanup. These gates do not move into the model tool.
Failure, abort or timeout prevents publication, even if finalization yields
text. Caller checkout is never written. `fix_agent = false` remains
prompt-only; existing configuration defaults remain unchanged.
A successfully cap-finalized fixer still requires host admission; turn-cap
finalization alone is not a publication refusal.

Non-goals: generic writes framework; adapter writes; other write agents or
classifier routing; create/delete/rename/mode/binary changes; patch/diff
input; multi-file transactions; model shell, verification, publication,
state or PR access; new config; silent fallbacks; fixer result cache or
evidence persistence; OpenCode permission/prompt changes; fork support;
OpenCode removal.

`edit_file` path resolution uses DirectRunner's existing `ToolPolicy`
ignore check; `runFixCommand` needs no separate per-repo ignore plumbing.
`agents/fixer/prompt.md` remains byte-identical under the drift test;
`edit_file` guidance lives in the tool description.

## 8. Cache and signature identity

- **Direct signature.** `signature(model, agent): Promise<string | null>` binds the registry digest, agent and offered read-tool surface, normalized tool policy, transport and configured endpoint/model identity. Existing transport-specific signature algorithms remain unchanged; Phase 8 classifier registration changes the registry digest once. Fixer signatures remain null because fixer results are not cached.
- **Cache keys.** Reviewer/verifier cache pairs use exact Direct signatures. Gate memo uses the gate model/agent signature; verifier memo hashes the exact model and signature. Missing signatures fail closed; there is no engine-directory fallback.
- **Run records.** Runs and reviewer instances record `backend` and
  `endpoint`. `revu runs` shows the backend next to the model.

## 9. Historical subscription adapter spikes (stopped/deferred)

No subscription harness adapter was built. The separate OpenAI Codex transport has shipped inside DirectRunner; it does not use the Codex CLI or Pi harness. The candidate contracts, spike questions and results below preserve the rollout history (§11.5–§11.6).

### 9.1 OpenAI Codex subscription transport and historical `codex-sub`

Current implementation and policy are defined in [openai-subscription.md](openai-subscription.md).
For login, trusted config, limits and the unofficial-access caveat, use the
[OpenAI subscription setup guide](docs/openai-subscription-setup.md). G2 auth and G3
transport are shipped inside DirectRunner. Phase 4 owner benchmarks are not shipped;
live §3 observations remain unknown. There is no implicit paid fallback or OpenCode
fallback. Explicit fallback is admission-only under that contract.

The closed model overlay accepts `gpt-6.1-sol`, `gpt-6-astra`, `gpt-5.6-sol`,
`gpt-5.6-terra` and `gpt-5.6-luna` only through own exact `model_map` entries.
`gpt-6.1-sol` was added on owner direction (2026-10-17), with catalog visibility
still awaiting a live probe outside tests; the other IDs have catalog-receipt
evidence only. Entitlement, tool acceptance, limits and prices remain unknown.

The following questions belong to the stopped harness-adapter spike, not the shipped
transport. Its candidates were Pi or OpenAI's Codex CLI/SDK:

1. Is there a scriptable mode that yields final text and per-turn usage?
2. Can revu supply its own system prompt, and restrict tools to revu's
   read-only set, or supply revu's tools directly?
3. What is the first-turn input size with revu's tools only? Measure it
   and compare with the direct runner.
4. Does prompt caching work across turns and samples?
5. Can tool calls be observed well enough to emit `ToolEvidence`?

The historical stop rule was: if 2 or 5 failed or could not be established with
bounded evidence, the adapter could not meet the contract and the spike stopped
with a report.

#### 9.1.1 Spike result (2026-10-02)

The harness-adapter spike stopped without an adapter. It did not establish
strict registry-only tool offering, complete repository-instruction isolation,
first-turn usage comparability, controlled repeated-sample caching or a
same-run/turn finalizer with tool execution disabled. Aggregate usage and
observable tool events alone cannot satisfy those contracts.

Listed-but-refused tools do not satisfy §10 item 8. Unresolved isolation or
tooling limitations are not proof of impossibility and must not justify weaker
sandbox permissions. This historical stopped path is distinct from the shipped
owner-local library transport in [openai-subscription.md](openai-subscription.md);
no historical live operational result is asserted here.
No `src`/config/routing changes. Reconsider only with pinned harness proof
of request-level prompt/tool isolation and a tools-disabled finalizer. OpenCode
was the fallback at the time; Phase 8 removed it. The shipped Codex transport
uses the separate contract linked in §9.1.

### 9.2 `claude-sub`

The Claude Agent SDK. The same five questions, plus:

6. Which usage pool SDK calls draw from on the owner's plan: plan limits,
   Agent SDK credit, or extra usage. Record what the usage page shows
   after a test run.

`revu doctor` states whichever pool that is.

#### 9.2.1 Spike result (2026-10-02)

Stopped before install, live call, credential access or usage-page
inspection. Official Anthropic sources retrieved 2026-10-02:

[Agent SDK overview](https://code.claude.com/docs/en/agent-sdk),
**Get started**:

> Unless previously approved, Anthropic does not allow third party developers to offer claude.ai login or rate limits for their products, including agents built on the Claude Agent SDK.

[Legal and compliance](https://code.claude.com/docs/en/legal-and-compliance),
**Authentication and credential use**:

> Developers building products or services that interact with Claude’s capabilities, including those using the Agent SDK, should use API key authentication through Claude Console or a supported cloud provider.

§9.2 names an Agent SDK subscription adapter; §9.3 permits the harness's
own login and no Revu OAuth. The cited docs restrict third-party products
but do not decide Revu's local owner-operated wrapper/adapter
classification; open-source publication alone does not establish it. No
clearly permitted Agent SDK subscription-auth path was established for
Revu. An API-key/provider SDK backend is not `claude-sub`; the existing
direct runner Anthropic API transport already covers Claude API access.

- **Q1–Q5, finalizer: NOT EVALUATED.** Documentation describes controls,
  but no request-level verification was performed. No technical
  feasibility or infeasibility claim is established.
- **Q6: NOT RECORDED.** No run or usage-page inspection; the pool is
  unknown.

The official legal page says an end user signing into unmodified Claude
Code with their own subscription is not prevented, and separately sets
product/service conditions. Revu's local-wrapper classification remains
unresolved; Claude Code CLI is not the named Agent SDK candidate. CLI
wrapping is neither established as prohibited nor approved here.

**Decision:** policy applicability unresolved; implementation deferred,
not shown technically infeasible. No dependency, adapter, config, routing,
doctor or default changes. Reconsider with written Anthropic
confirmation/approval for this specific local use or published SDK
subscription support, then the full §9.2 spike and an owner-authorized
pool check.

### 9.3 Historical rules for both harness spikes

- The proposed adapters used the harness's own login, not Revu OAuth. The
  shipped OpenAI transport instead uses native loopback OAuth and Revu-owned
  private credentials under [openai-subscription.md](openai-subscription.md) §5.
- Adapters are refused in any mode that serves someone other than the
  logged-in user. There's no such mode today; this is a guard for a future
  hosted mode.

## 10. Backend contract and conformance tests

A shared suite, `test/runner-contract/`, runs against every backend.

- **Fake models:**
  - the direct runner is tested against a local fake HTTP server that
    scripts responses for both transports;
  - adapters are tested against a stub harness process;
  - OpenCode is tested against its existing fake-spawn seam.
- **Required behaviour:**
  1. the agent's prompt comes from the registry, and no other system text
     is added. Checked for the direct runner; adapters report whatever
     injection they can't avoid;
  2. only the agent's registry tools are offered;
  3. the path sandbox refuses escapes, `.git/` internals and ignored files;
  4. the budget is charged by weight; once exhausted, tools are refused
     and the finalizer runs;
  5. tool evidence is emitted in today's format and names;
  6. usage is mapped, and `usageComplete` is false when anything is
     missing;
  7. turn cap, timeout and abort behave like today's, including
     `RunFailure` partials;
  8. the finalizer turn has tools disabled and sets the right flags;
  9. retries happen on 429, 5xx and network errors, but not on 4xx;
  10. the signature is stable, and changes when the registry or endpoint
      model changes;
  11. no secret appears in results, errors, logs or state.
- **Parser parity:** the same scripted model output parses to identical
  findings through every backend.

## 11. Phases

1. **Registry and routing.**
   - Add `agents/`, seeded from the current OpenCode prompts, plus the
     drift test (§5.3).
   - Add `RoutingRunner` with OpenCode as the only backend.
   - Add backend signatures.
   - There is no behaviour change. OpenCode's files are untouched, so its
     engine signature, and therefore existing caches, stay valid.
2. **Tool layer.** Add `src/tools/` with the sandbox, budget meter,
   evidence recorder and conformance tests. It isn't used by any backend
   yet.
3. **Direct runner, `openai-compatible` transport.** Routable, off by
   default. Owner bench (§12).
4. **`anthropic` transport**, if the check in §7.2 shows it's needed.
5. **`codex-sub` adapter spike (stopped).** No harness adapter shipped (§9.1.1).
   The separate OpenAI Codex transport is covered by [openai-subscription.md](openai-subscription.md).
6. **`claude-sub` adapter spike**, then the adapter if the spike passes
   and the owner wants it.
7. **Fixer on the direct runner** (`edit_file`, §7.7).
   - One Phase 7 branch/PR: specification is commit 1; implementation
     follows later in that same PR after orchestrator/Oracle approval.
   - Before any code commit, reindex GitNexus and run upstream impact for
     `DirectRunner.run`, `RoutingRunner.select`, `offeredTools`, `runFixer`
     and `inspectFixDiff`; report callers, processes and risk. Unresolved
     impact is not an all-clear.
   - Required acceptance matrix (fake providers, no paid calls in tests):

     | Area | Required evidence |
     | --- | --- |
     | Routing/defaults | exact fixer Direct/OpenCode/adapter resolution; unresolved Direct fails closed; existing Direct-routed effective fixer models move Direct and PR calls it out; missing fixer endpoint mapping is a config error iff any repo enables fix_agent; otherwise validation/defaults unchanged; unknown/classifier/other writes stay OpenCode; read-only routing and doctor backend |
     | Authority | host-only immutable scope; missing/invalid scope, canonical root mismatch and scope without edit tool refuse before requests; noncanonical cwd/macOS tmp symlink accepted on canonical equality; caller cwd cannot grant authority |
     | Tool surface | reviewers never offered edit; finalizer keeps stable tool definitions with tool selection disabled and cannot execute returned calls; adapters receive no write authority |
     | Paths | every absolute/dot/dot-dot/backslash/control/git/denied/ignored/unallowlisted rejection; existing ToolPolicy ignore check; byte-exact scope match, realpath/lstat/mode and pre-rename type/mode/size stale refusals |
     | Content/precondition | fatal UTF-8, malformed Unicode, NUL and all byte caps; zero/multiple/overlapping old-text matches; exact BOM/CRLF/newline preservation |
     | Atomicity | exec-bit and existing-permission preservation, including 0664/0775 fixtures; special-bit refusal; hardlink rename safety; no-op mtime; injected open/chmod/write/rename errors and abort leave target intact and no temp; O_EXCL required, O_NOFOLLOW where available |
     | Results/evidence/budget | edit_file-only fixed vocabulary and unchanged shared schema/budget/unknown-tool/call-cap/thrown-error outputs; existing ToolEvidence name/status/input_bytes/input_sha256/input.path, no old/new input or fixer evidence emission/persistence; no content/secrets/errno/absolute paths in results; weight 1, 40 turns × 32 calls plus file/scope caps, no assumed finite toolBudget |
     | Integration/host | admitted successful repair and cap-finalized fixer still passing host admission; host rejects out-of-scope/invalid diff; trusted verification, cost/snapshot/publication/receipt/lease gates unchanged |
     | Lifecycle/retries | provider retries apply edits exactly once; failure/timeout/abort/nonretryable 4xx prevent publication, clean worktree/temp and preserve caller checkout |
     | Compatibility/cache | fix_agent false/prompt-only unchanged; fixer prompt drift bytes unchanged, edit guidance only in tool description; OpenCode ignores scope with unchanged behavior/signature/cache; null Direct fixer signature; one-time registry digest change and Direct cache misses |

   - Acceptance requires the matrix plus DESIGN §30 host acceptance,
     focused and repository checks, Oracle approval and current-head Revu
     self-review. Paid/model measurements require owner authorization.
8. **OpenCode removal (Phase 8 / §11.8).** Owner authorizes Direct as the sole/default API backend; no codex-sub or claude-sub adapter. Phase 7 already provides Direct fixer authority.

   **Phase 8 quality-gate waiver:** only the recall/precision exit gate was
   waived. It was not met: incomplete/unscorable comparisons and goldens lacking
   human-adjudicated real findings cannot establish parity. Safety, testing,
   accounting and migration requirements remain mandatory. No passing quality
   benchmark or new paid-run authorization is asserted here.

   The removal PR:
   - constructs DirectRunner only, registering a read-only, tool-free classifier;
   - accepts omitted/default_backend=direct and Direct-only routes; rejects engine.runner, config_dir, mcp, OpenCode default/routes with actionable migration guidance;
   - keeps engine.direct optional at parse time but fails closed at runtime/check when endpoints/models are absent; includes classifier in model-mapping checks;
   - deletes src/runner/opencode.ts, engine-signature.ts, engine/opencode assets/plugins, overhead measurement, and dedicated tests; retargets shared safety coverage;
   - removes engine generation/refresh and OpenCode doctor checks; init creates a commented API-key-environment-name-only Direct template;
   - preserves finalizer stable tool definitions with execution disabled, timeout/cap partial accounting, telemetry/run guards, immutable fixer writeScope/edit_file-only access, read-only agent enforcement, and CLI contracts;
   - uses exact Direct model/agent signatures for gate, verifier memo, and reviewer/verifier cache pairs. Classifier registration changes the registry digest once; no other Direct signature algorithm changes.

   Removing engine.mcp is the GitNexus relocation. The existing trusted tool policy remains authoritative; add no replacement key.

## 12. Bench and acceptance

Each phase that adds a backend requires an authorized adjudicated golden set,
running the same models and profile, against OpenCode:

| Metric | Acceptance |
| --- | --- |
| Bench recall | not lower than OpenCode |
| Bench precision | not lower than OpenCode, and at least 0.85 |
| First-turn input tokens | reported; expected to be much lower on the direct runner |
| Mean turns per correctness task | reported |
| Cache-read share of input | reported |
| Cost per PR (real or notional) | reported |
| Failures and retries per run | not higher than OpenCode |

Live benchmarks require explicit operator authorization. Owner-local subscription
transport consumes quota; configured dollar costs are notional, never actual spend.

## 13. Out of scope

- **A hosted service.** It needs process-level sandboxing (containers or
  microVMs), multi-tenant key handling, and running as a GitHub App
  service. The direct runner and tool sandbox are prerequisites for it,
  not the whole of it.
- **Rewriting prompts for specific models.** The registry has one prompt
  per agent. Per-model prompt variants come later, if bench results call
  for them.
- **Cross-chunk batching** (one request for several chunks). It could come
  later, on the direct runner only.

## 14. Notes for the implementer

- **One phase per PR**, in the §11 order.
- **Phase 8 requires explicit legacy-config migration (§11.8).** Earlier phases preserved existing configurations. Tests use fake HTTP providers and stub harnesses; no paid/model calls.
- **Resolve first and report:**
  1. whether any agent prompt depends on `gh pr view` (§5.1);
  2. per endpoint, which of `prompt_cache_key`, structured output and
     reasoning effort are supported for the models in the owner's config.
     Record this in a support table in the PR;
  3. Anthropic OpenAI-compatible cache control (§7.2);
  4. the adapter spike questions (§9).
- **Existing pieces to reuse:**
  - `context/gitnexus.ts` for the GitNexus tools;
  - `input/declarations.ts` for signatures;
  - `provenance.ts` for evidence validation and bounds;
  - `child-env.ts` for spawning `git` and `rg`.
- **Keep working notes current** in `.slim/deepwork/`, per phase.
