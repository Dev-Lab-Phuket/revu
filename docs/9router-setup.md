# 9Router gateway setup

9Router is an opaque OpenAI-compatible gateway, not a revu runner or harness.
Configure upstream API/subscription accounts and fallback in 9Router's dashboard,
not revu. Revu sends its existing non-streaming Chat Completions/tool loop to the
host-trusted gateway; upstream routing, quotas and billing are gateway-owned.
Native `openai-codex` credential isolation and admission-only fallback are separate.

## Configure

Start with the [Rust binary setup](../README.md#get-started). Use the installed
`revu` binary for the diagnostics below.

Set `NINEROUTER_KEY` outside the configuration file (Dashboard → Keys). Never
commit keys or upstream credentials. An unauthenticated local gateway may omit
`api_key_env`; an explicitly configured variable must be set. Use HTTPS for remote
gateways; HTTP is only allowed for localhost/literal loopback. Proxy bypass must
stay scoped to the loopback gateway; do not globally disable a corporate proxy.

Example trusted host TOML (merge, do not duplicate existing tables):

```toml
[engine.direct.endpoints.ninerouter_api]
transport = "openai-compatible"
base_url = "http://localhost:20128/v1"
api_key_env = "NINEROUTER_KEY"
billing = "metered"
[engine.direct.endpoints.ninerouter_api.model_map]
"gateway/api" = "openai/gpt-5"

[engine.direct.endpoints.ninerouter_subscription]
transport = "openai-compatible"
base_url = "http://localhost:20128/v1"
api_key_env = "NINEROUTER_KEY"
billing = "subscription"
[engine.direct.endpoints.ninerouter_subscription.model_map]
"gateway/subscription" = "mycodex"

[engine.direct.models]
"gateway/api" = "ninerouter_api"
"gateway/subscription" = "ninerouter_subscription"

[models]
correctness = "gateway/subscription"
correctness_tests = "gateway/subscription"
guidelines = "gateway/subscription"
security = "gateway/subscription"
verifier = "gateway/subscription"
classifier = "gateway/subscription"
gate = "gateway/subscription"
ask = "gateway/subscription"
```

These are examples, not guaranteed inventory: `openai/gpt-5` is the upstream skill's
example, and `mycodex` is a user-defined combo name. GET `/v1/models` and use exact
`data[].id` values from **your** configured gateway, including combo IDs. There is
no required `nine/*` prefix. Set every enabled stage and, if enabled, `models.fixer`
to a logical ID routed by `engine.direct.models`; `model_map` translates that ID
exactly, without changing the model string supplied by the gateway.

## Billing and diagnostics

- `billing = "metered"` is the default and counts toward real-spend guards.
- `billing = "subscription"` keeps token usage and configured-price **notional**
  dollars, excluded from real-spend guards; it does not mean $0, known quota or a
  verified invoice. Configure `[prices]` for logical IDs for comparisons.
- A combo that can fall back to a paid API must be marked metered. Revu cannot
  distinguish upstream accounts/costs inside an opaque gateway or reconcile bills.
- Run-count, tool, timeout and other safety guards remain in force. Missing usage
  or prices retain existing incomplete/unknown telemetry; neither discovery nor
  notional pricing can reconstruct missing provider usage.
- Model discovery within `revu doctor` only makes GET `/models` requests, never
  inference; doctor also performs its existing configuration, auth and service checks.
  Discovery is bounded to 3 seconds and 256 KiB
  per endpoint, redirects refused. Missing/invalid discovery or absent mapped
  targets warn; ordinary compatible endpoints need not expose discovery. Keys,
  response bodies and raw network errors are not printed.
  Discovery uses the runtime URL, HTTPS-auth and exact loopback NO_PROXY policy.
  It checks configured stage strings plus exact model_map keys whose first matching
  route selects this endpoint; it does not expand arbitrary profile/CLI overrides.
- Discovery is not an inference/tool/entitlement test. Revu needs non-streaming
  assistant `tool_calls` and subsequent `role=tool` round-trips; support varies by
  upstream/combo. No live inference or credential changes were used to validate
  this setup. Tests use fake transports, never gateway accounts.

## Protocol evidence (2026-10-26)

The upstream [entry skill](https://github.com/decolua/9router/blob/master/skills/9router/SKILL.md)
documents localhost:20128, bearer keys, exact discovered IDs and combos. The
[chat skill](https://github.com/decolua/9router/blob/master/skills/9router-chat/SKILL.md)
shows `POST /v1/chat/completions` with `stream:false` and automatic combo fallback.
Upstream `open-sse/handlers/chatCore/nonStreamingHandler.js` normalizes
`message.tool_calls`; `open-sse/translator/formats/openai.js` preserves tool-call
messages. This establishes source-level protocol support, not live acceptance for
all providers, models or dashboard configurations. Pin/recheck your gateway version.
