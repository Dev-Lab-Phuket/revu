# Codex milestone acceptance

## Integrated paths

- The Rust `DirectRunner` uses native OAuth and bounded Responses SSE under explicit, host-provided owner-local authority. Codex uses the same run deadline, finalizer, tool dispatch budget, evidence recorder, and usage accumulator as the API transports. Endpoint timeouts are distinct from run limits; a run-limit finalizer keeps tool definitions stable with execution disabled. A cancelled stream retains measured tokens without counting a completed turn.
- Codex shares the bounded transport backoff with API routes. It respects the retry opt-out and bounded Retry-After, publishes exhaustion before releasing the request lease, and never switches an active run. Fresh admission may freeze an explicit one-hop fallback; the notice is visible before dispatch and both success and failure record the source alias and actual endpoint billing.
- An explicit cache key controls the request body and both session headers. The first completed native turn records its own cache reads separately from cumulative and partial usage. Credential forms are prepared once per task and reused for response and header inspection.
- `revu auth` and the Codex portion of `revu doctor` use shared trusted-config loading. The doctor probe requires an explicit endpoint, `--deep`, owner opt-in, and a non-CI process; it drains cancellation and never retries inference or falls back. Subscription polling runs its blocking scans off the async executor. Synchronous route freeze performs a single non-waiting probe and fails closed on contention.
- Removed duplicate finalizer startup and auth-provider validation. Replaced the policy-only retry assertions with offline runner tests for retry, exhaustion, and fallback. Superseded auth and doctor stub expectations now check real refusal behavior without side effects.

## Known limits (shared with TypeScript)

- OAuth login accepts `expires_in: 0` and can replace existing credentials with an already-expired record; reactive/proactive refresh refuses an expired replacement (`src/runner/codex-auth.ts:133–145,201–214` and the pinned OAuth login implementation).
- Credential acquisition takes the cross-process mutation lock before checking freshness, including already-fresh tokens (`src/runner/codex-auth.ts:173–198`).
- Contended slot admission reopens and validates existing SQLite coordination files on a 25 ms poll, including the 32-slot publication scan; Rust offloads its asynchronous polling scans (`src/state/subscription.ts:43–67,138–164,396–475`).

## Scope limits

- Tests use fake loopback HTTP and isolated credential/state paths. No live OAuth, production inference, subscription entitlement, backend tool acceptance, provider-side cache behavior, or recall was validated.
- Codex-specific doctor diagnostics are wired; the rest of doctor and review CLI execution remain outside this milestone. There is no separately runnable native port of the TypeScript developer checker (`scripts/check-openai-codex.ts`). Its owner observations, sampling modes, and live acceptance are not inferred from the fixture results.
- The native compatibility revision intentionally invalidates old Codex route caches once. The OpenAI-compatible and Anthropic signature fixtures still match the reference bytes.

## Check receipts

| Command | Exit | Evidence |
| --- | ---: | --- |
| `cargo check --workspace --all-targets --locked` | 0 | All targets compile. |
| `cargo fmt --all -- --check` | 0 | No format drift. |
| `cargo clippy --workspace --all-targets --locked -- -D warnings` | 0 | No Clippy errors. Cargo reports existing unused manifest dependencies for the TUI scaffold. |
| `cargo test --workspace --locked` | 0 | 179 passed, 0 failed, 6 existing ignores. |
| `git diff --quiet 9edfdfb HEAD -- src test package.json bun.lock bunfig.toml tsconfig.json biome.json .github/workflows/lint.yml scripts agents prompts themes skills` | 0 | Protected reference unchanged at HEAD; the same comparison against the working tree also passed. |
| `ci/accept.sh codex_auth` | 0 | 14 passed. |
| `ci/accept.sh codex_sse` | 0 | 12 passed. |
| `ci/accept.sh codex_admission` | 0 | 9 passed. |
| `ci/accept.sh auth_offline -p revu --test golden` | 0 | Offline golden passed. |
| `ci/accept.sh direct_identity` | 0 | 6 passed, including the API signature vectors. |
| `ci/accept.sh direct_transports` | 0 | 18 passed. |
| `ci/accept.sh direct_sandbox` | 0 | 24 passed. |
| `ci/accept.sh direct_lifecycle` | 0 | 26 passed. |
| `git diff --check` | 0 | No whitespace errors. |
| `PYTHONDONTWRITEBYTECODE=1 python3 parity/codex/mixed-runtime/run.py all` | 0 | Golden, coordinator readback, slots, crash barrier, and mutation exclusion passed. |
| `PYTHONDONTWRITEBYTECODE=1 python3 parity/codex/auth/run.py` | 0 | Auth records, shared mutation lock, and fake-server two-process refresh passed. |

The Rust symbols are absent from the primary GitNexus index; worktree callers were confirmed directly rather than interpreting unknown impact as zero. No commit or remote operation was performed.

## Stack and size

The port uses reqwest/rustls, Tokio, and bundled SQLite. The binary enables Tokio's signal handling for guarded doctor cancellation; the engine's controlled-clock support remains test-only.

Added Rust source lines relative to `9088c21`, excluding generated fixtures, manifests and scripts. The standalone mixed-runtime child is included as engine test code.

| Crate | Application | Tests |
| --- | ---: | ---: |
| `revu-core` | 0 | 0 |
| `revu-engine` | 5,102 | 2,293 |
| `revu` | 647 | 229 |
| `revu-tui` | 0 | 0 |
| **Total** | **5,749** | **2,522** |
| Budget | 5,500 | 4,800 |

The 249 application lines above estimate are in the integrated native implementation, whose transport framing, private-store checks, and crash-safe SQLite coordination replace the SDK-dependent design. Test additions remain below budget.
