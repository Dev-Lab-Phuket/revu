# Codex milestone acceptance

## Integrated paths

- The Rust `DirectRunner` uses native OAuth and bounded Responses SSE under explicit, host-provided owner-local authority. Codex uses the same run deadline, finalizer, tool dispatch budget, evidence recorder, and usage accumulator as the API transports. Endpoint timeouts are distinct from run limits; a run-limit finalizer keeps tool definitions stable with execution disabled. A cancelled stream retains measured tokens without counting a completed turn.
- Codex shares the bounded transport backoff with API routes. It respects the retry opt-out and bounded Retry-After, publishes exhaustion before releasing the request lease, and never switches an active run. Fresh admission may freeze an explicit one-hop fallback; the notice is visible before dispatch and both success and failure record the source alias and actual endpoint billing.
- An explicit cache key controls the request body and both session headers. The first completed native turn records its own cache reads separately from cumulative and partial usage. Credential forms are prepared once per task and reused for response and header inspection.
- `revu auth` and the Codex portion of `revu doctor` use shared trusted-config loading. The doctor probe requires an explicit endpoint, `--deep`, owner opt-in, and a non-CI process; it drains cancellation and never retries inference or falls back. Subscription polling runs its blocking scans off the async executor. Synchronous route freeze performs a single non-waiting probe and fails closed on contention.
- Removed duplicate finalizer startup and auth-provider validation. Offline runner tests cover retry, exhaustion, and fallback; auth and doctor tests check refusals without side effects.

## Cutting pass

- Credential mutation, coordinator bootstrap, and subscription slots share one SQLite lock implementation, inode reservation, sidecar validation, and private file helpers. Mutation no longer inspects the contents of its lock-only table beyond the reference's SQLite open and acquisition checks; subscription state still validates its schema and singleton. The on-disk names and formats are unchanged.
- Removed the extra recovery branch for a failed transactional slot update, the unused SSE diagnostic accessor, redundant byte-cap and panic guards, the doctor cooldown wrapper, duplicate probe setup and preflight, and the Codex-specific acceptance-script dispatch. The separately invoked auth CLI tests remain in the workspace suite.
- The integrated SSE history test now splits a frame across HTTP chunks and checks the method, replacing the redundant chunk-forwarding test. Mutation exclusion stays in the auth parity driver, which uses the actual Rust mutation implementation; the duplicate coordinator scenario and its raw SQLite child actions were removed.
- GitNexus indexes the primary checkout, not these Rust worktree changes. Its TypeScript coordinator graph reports critical impact (seven direct callers and seven processes); Rust callers were checked in the worktree. SQLite interoperability and readback were tested in both runtime directions.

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
| `cargo fmt --all -- --check` | 0 | No format drift. |
| `cargo clippy --workspace --all-targets --locked -- -D warnings` | 0 | No Clippy errors. Cargo reports existing unused manifest dependencies for the TUI scaffold. |
| `cargo test --workspace --locked` | 0 | 178 passed, 0 failed, 6 existing ignores. |
| `git diff --quiet 9edfdfb HEAD -- src test package.json bun.lock bunfig.toml tsconfig.json biome.json .github/workflows/lint.yml scripts agents prompts themes skills` | 0 | Protected reference unchanged at HEAD; the same comparison against the working tree also passed. |
| `ci/accept.sh codex_auth` | 0 | 14 passed. |
| `ci/accept.sh codex_sse` | 0 | 11 passed; chunk forwarding is covered by the integrated history test. |
| `ci/accept.sh codex_admission` | 0 | 9 passed. |
| `ci/accept.sh auth_offline -p revu --test golden` | 0 | Offline golden passed. |
| `ci/accept.sh auth_ -p revu --test codex_auth_cli` | 0 | 3 passed. |
| `ci/accept.sh direct_identity` | 0 | 6 passed, including the API signature vectors. |
| `ci/accept.sh direct_transports` | 0 | 18 passed. |
| `ci/accept.sh direct_sandbox` | 0 | 24 passed. |
| `ci/accept.sh direct_lifecycle` | 0 | 26 passed. |
| `git diff --check` | 0 | No whitespace errors. |
| `PYTHONDONTWRITEBYTECODE=1 python3 parity/codex/mixed-runtime/run.py all` | 0 | Golden, coordinator readback, cross-process slots, and crash barrier passed. |
| `PYTHONDONTWRITEBYTECODE=1 python3 parity/codex/auth/run.py` | 0 | Auth records, shared mutation lock, and fake-server two-process refresh passed. |

## Stack and size

The port uses reqwest/rustls, Tokio, and bundled SQLite. The binary enables Tokio's signal handling for guarded doctor cancellation; the engine's controlled-clock support remains test-only.

Added lines relative to `9088c21`, excluding manifests and parity orchestration scripts. Test additions include the handwritten golden case descriptor and Rust and TypeScript mixed-runtime fixture children; generated golden output is separate.

| Crate | Application | Tests | Generated |
| --- | ---: | ---: | ---: |
| `revu-core` | 0 | 0 | 0 |
| `revu-engine` | 4,829 | 2,315 | 0 |
| `revu` | 636 | 230 | 2 |
| `revu-tui` | 0 | 0 | 0 |
| **Total** | **5,465** | **2,545** | **2** |
| Budget | 5,500 | 4,800 | — |

The cutting pass removed 284 application and 69 test additions. Both totals are below budget.
