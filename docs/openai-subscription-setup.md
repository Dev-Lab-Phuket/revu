# OpenAI Codex subscription setup

The `openai-codex` transport runs reviews using the owner’s ChatGPT Plus/Pro subscription. The standalone Rust binary implements loopback PKCE OAuth and bounded Responses server-sent events (SSE) natively, without a transport SDK or agent harness. DirectRunner retains its prompts, tools, sandbox, budgets and finalizer.

**unofficial subscription access; may change or stop working**

Use this only on the owner’s machine, for that single user. It is not an official OpenAI API. A successful login or catalog entry does not establish model entitlement or backend instruction acceptance. Phase 4 owner benchmarks have not shipped. See [the design contract](../openai-subscription.md) for scope and evidence limits.

## Prerequisites

- The Rust `revu` binary. From the checkout use `cargo install --path crates/revu --locked`, or build with `cargo build --release --locked -p revu` and use the absolute path to `target/release/revu` in the commands below.
- The owner’s ChatGPT subscription, a browser for consent and an interactive terminal outside CI for login.
- Trusted host config and a private credential path outside repositories and Codex/Pi credential locations.
- Exact model IDs the account can use. Revu does not guess aliases.

Hosted, multi-user and on-behalf use is not supported. Repository files and environment variables cannot supply subscription credentials. Revu does not discover or import Codex CLI or Pi credentials. Claude subscriptions are not supported. Tests and CI must never make live inference or OAuth calls.

## 1. Configure an endpoint

1. Edit trusted host config, normally `~/.config/revu/config.toml`. Do not put endpoint config in `.revu.yaml`: `docs/revu.schema.json` describes repository YAML, not global TOML. Use the global `--config <path>` option if host config lives elsewhere.
2. Add this minimal endpoint and exact route. Merge tables into existing config rather than duplicating them. Routes in `[engine.direct.models]` use the first match, not the most specific match. Put exact subscription routes before overlapping wildcard routes such as `"openai/**" = "api"` in the linked example, or replace or narrow those wildcard routes. Appending an exact route after that wildcard leaves the model on the paid API endpoint.

   ```toml
   [engine.direct.endpoints.chatgpt]
   transport = "openai-codex"
   auth_file = "~/.config/revu/auth-owner/openai-codex.json"
   model_map = { "openai/gpt-5.5" = "gpt-5.5" }

   [engine.direct.models]
   "openai/gpt-5.5" = "chatgpt"
   ```

3. Check selected models in `[models]`. This example routes only `openai/gpt-5.5`; it is not a complete multi-model review configuration. Add exact `model_map` entries and routes for every model used by enabled reviewers, verifier, gate, classifier and fixer workflows. See [config.example.toml](../config.example.toml) for the wider configuration.

This endpoint has no `base_url` or `api_key_env`. Credentials come only from `auth_file`. DirectRunner remains the sole/default runner; there is no `codex-sub` harness adapter.

### Overlay models

Alongside its built-in model catalog, Revu accepts the exact overlay IDs `gpt-6.1-sol`,
`gpt-6-astra`, `gpt-5.6-sol`, `gpt-5.6-terra` and `gpt-5.6-luna`. Each requires
an own exact `model_map` entry, for example
`model_map = { "openai/gpt-6.1-sol" = "gpt-6.1-sol" }`, plus a matching endpoint
route and role selection in `[models]`. Reasoning supports low/medium/high only
when `reasoning_effort = true`; unknown neighbouring IDs are refused.

`gpt-6.1-sol` was added on owner direction (2026-10-17); its catalog visibility
is not yet confirmed by a live probe outside tests. The other overlay IDs came
from a retained authenticated catalog receipt. Neither source establishes
entitlement, tool acceptance, token limits or prices. Revu’s configured
notional prices and guards remain authoritative.

### Credential location and permissions

Set `auth_file` explicitly. The historical schema default, `~/.config/revu/auth/openai-codex.json`, was used by the archived G1 checker and is refused by the Rust binary. It is never imported or migrated. You can keep an existing safe production `auth_file` in place when upgrading. Without configured Codex endpoints, auth commands use `~/.config/revu/auth-owner/openai-codex.json`, independent of `XDG_CONFIG_HOME`.

The file must be current-user-owned, single-link and regular, with mode exactly `0600`. Its leaf directory must be current-user-owned with mode `0700`. Ancestors must be non-symlink directories owned by the current user or root, without group/world write access. Unsafe metadata is refused, not repaired. Login creates private storage. Do not copy tokens from another client or the G1 checker. Tokens are not printed in logs or status output.

## 2. Log in yourself

Run these steps yourself in an interactive owner terminal, not through an agent or CI.

1. Start login for the configured endpoint:

   ```sh
   revu auth login openai-codex --endpoint chatgpt
   ```

2. Complete browser consent. If the callback is unavailable, the terminal offers hidden authorization-code/redirect input. Use a separate session: using the same login in Codex CLI may sign one of them out. Refresh-token rotation between clients remains unverified.
3. Inspect the saved login:

   ```sh
   revu auth status openai-codex --endpoint chatgpt
   ```

   Status reports login state and expiry offline. It does not show account identifiers or tokens, refresh tokens, or make network requests. `revu auth status` lists distinct configured stores. Login/logout require `--endpoint` when multiple stores make selection ambiguous.
4. To remove local credentials later:

   ```sh
   revu auth logout openai-codex --endpoint chatgpt
   ```

   Logout is serialized and idempotent. It removes local credentials only and does not revoke the upstream session.

During authorized review requests, credentials refresh within five minutes of expiry and once after authentication rejection. Failed refresh stops the run; it is not retried in a loop.

## 3. Set limits and prices

- `max_concurrency` defaults to `2`, with integer range `1`–`32`. Aliases and processes sharing canonical `auth_file` share request slots and durable cooldown, independently of the run state database. Use one trusted store per account; separate stores do not coordinate account-wide quota.
- Change capacity only when requests are quiescent. Admission wait counts against the task deadline, not turns.
- `request_timeout_ms` defaults to `300000` (300 seconds). `reasoning_effort` defaults to `false`.
- HTTP 429 with a short `Retry-After`, server 5xx and network errors use revu’s existing retry policy. There are no hidden HTTP retries.
- A recognized usage-limit response is fatal for the current run and not retried. The endpoint stays exhausted until its reported reset, or for 30 minutes without a valid reset. `revu poll` skips reviews routed to exhausted endpoints. Unknown quota fails closed.

Subscription cost is **notional**. Configured token prices are not an API invoice, actual subscription dollar spend or a measurement of remaining allowance. `revu runs` shows `notional` beside cost. Missing usage or prices remain incomplete/unknown.

Optional price and guard example (illustrative values, not provider prices or defaults):

```toml
[prices."openai/gpt-5.5"]
input = 0.3
cached_input = 0.1
output = 1.0
cache_write = 0

[review]
max_cost_usd = 5

[poll]
max_daily_cost_usd = 20
```

Prices use USD per million tokens. `input` and `output` are required for an explicit price entry; `cached_input` and `cache_write` are optional. The guards apply to real spend, such as usage on a metered fallback, not to notional subscription dollars. Run, quota, and admission guards still apply. Incomplete usage does not become complete just because prices are configured.

## Explicit fallback only

Fallback is empty by default. There is no implicit paid fallback. To opt in deliberately, configure a target endpoint in trusted host config and add:

```toml
[engine.direct.fallback]
chatgpt = "api"
```

`api` must already be a configured endpoint. Fallback is one-hop and **admission-only**: positively known, persisted exhaustion can select the target before a new review/cache lookup. It is visibly labelled before dispatch and recorded in summaries/runs with the actual target’s signature and billing. For example, the route diagnostic is `explicit fallback: openai/gpt-5.5: chatgpt → api (pre-existing subscription exhaustion; target billing applies)`. An API target uses API billing; subscription login does not pay for it.

There is no active-task switch or tool replay. Auth failures, uncertain quota, transient errors and safety/deadline/budget failures do not trigger fallback. Deep doctor probes never fall back.

## 4. Check setup with doctor

1. Run normal checks:

   ```sh
   revu doctor
   ```

2. Read Codex auth and endpoint diagnostics. They check credential presence/expiry, private permissions, native OAuth and transport availability, concurrency, instruction policy and durable cooldown. Backend instruction acceptance remains unverified. Normal doctor does not refresh credentials or run inference. Optional auth problems warn without breaking API-only setup.

A live check is separate and consumes subscription quota. Only an explicitly authorized owner should run it outside CI:

```sh
REVU_LIVE_OPENAI_CODEX=1 revu doctor --deep --endpoint chatgpt
```

It sends one short no-tool request per selected endpoint with a deadline of at most 60 seconds, shortened by configured task or request timeouts. It reports latency and usage, without inference retries or fallback. It uses the first explicit `model_map` entry unless `--model-probe <provider/model>` selects another catalog-resolved model. Ordinary `--model-probe` cannot dispatch subscription requests. A successful probe is not Phase 4 benchmark evidence.

## Troubleshooting

- **`Codex login requires an interactive owner terminal outside CI`:** run login yourself in a real terminal outside CI.
- **`Multiple Codex auth stores configured; select --endpoint for login/logout`:** select the configured endpoint with `--endpoint`.
- **`Unknown openai-codex endpoint; select a trusted configured --endpoint`:** use an endpoint name from trusted host config.
- **“ChatGPT login expired; run `revu auth login openai-codex`” or `Codex request auth`:** authentication could not be recovered. Check private storage and log in again yourself, selecting the endpoint if needed.
- **`Codex request exhausted` or `subscription limit reached; resets at …`:** wait for the reset. The failed run does not resume through another endpoint.
- **`Codex request quota_uncertain`:** inspect doctor’s cooldown diagnostic. Do not bypass it by deleting locks or changing stores.
- **`Codex request policy`, `Codex request protocol`, `Codex request size` or `Codex request redirect`:** the response failed a safety/protocol boundary. Inspect sanitized diagnostics. Do not relax tool isolation or add implicit fallback.
- **`Subscription max_concurrency change requires quiescence; active requests hold slots`:** wait for active requests to finish before changing capacity.

For unsafe-storage diagnostics, verify ownership before changing modes. Expected modes are `0700` for the private directory and `0600` for the file. Choose a canonical private path if ancestors, symlinks, hard links or reserved locations are unsafe. Revu does not repair these automatically. Do not delete active locks. For expired or invalid credentials, obtain a fresh owner login rather than copying client tokens.

The native OAuth callback uses `127.0.0.1`. Login failures identify stages such as callback-host preflight, browser-handoff or storage-save. Retry in an interactive owner terminal after checking that stage. Never paste tokens or authorization codes into logs or issue reports.
