# AGENTS.md — build guide for revu

Read `docs/DESIGN.md` in full before writing code. It is the spec. This file
only says how to work in this repo.

Revu self-review is a blocking PR gate. Immediately after opening a PR—and after every push that changes its head—run `revu pr <number> --dry-run` (or `bun run dev pr <number> --dry-run` in this checkout). Triage and fix valid findings, rerun until the review completes, and record the run ID and result. Refused, partial, failed, aborted, or timed-out runs do not count. Other tests and reviews do not replace this self-review. Respect configured cost/run guards; never use `--force` or post without explicit authorization. Never call a PR ready while this gate is unsatisfied.

## What exists

Implemented review, feedback, scanning, fixer, and TUI pipelines. Direct is the sole/default model runner; endpoints and exact model mappings come from trusted configuration.

- `src/types.ts` — Finding, Learning, RiskReport, outcomes. Do not rename
  fields; the fingerprint and rule_id formats are contracts (DESIGN §5).
- `src/runner/runner.ts` — `Runner` interface; `routing.ts` constructs only `DirectRunner`.
- `src/runner/direct.ts` — bounded OpenAI-compatible/native Anthropic execution, finalization, usage and cache telemetry.
- `src/context/provider.ts` — `ContextProvider` (lean-ctx + gitnexus + qmd
  first, zero-dependency later).
- `src/memory/provider.ts` — `MemoryProvider` (Hindsight + learnings yaml).
- `src/stages/static.ts` — `StaticRunner` with `ci | host | mise | docker`.
- `src/vcs/provider.ts` — `VcsProvider` (`gh` first).
- `src/config.ts` — zod schema for `~/.config/revu/config.toml`.
- `src/cli/index.ts` — public CLI commands and event output.
- `src/cli/auth.ts` + `src/runner/codex-{auth,credentials,auth-lock,isolation,sdk}.ts` — shipped G2 owner-local auth, private locked storage and isolated OAuth.
- `src/runner/codex-lifecycle.ts`, `codex-transport-worker.ts`, `codex-raw-response.ts`, `codex-capabilities.ts`, `codex-route.ts`, `codex-secrets.ts`, `codex-worker-protocol.ts` + `src/state/subscription.ts` — shipped G3 transport inside DirectRunner, shared admission/cooldown, explicit admission-only fallback, notional billing and guarded owner diagnostics.
- `agents/*/{agent.json,prompt.md}` — bundled agent registry; only fixer has write tools.
- `src/tools/` — sandboxed read tools, trusted GitNexus policy, and allowlisted fixer edits.
- `prompts/*.md` — task/role prompts loaded at runtime.
- `revu init` writes only a commented Direct endpoint template; no engine dir or refresh. Remove legacy engine.runner/config_dir/mcp and OpenCode routes; missing endpoint/model configuration fails closed at runtime/check.

## Specification and compatibility

`docs/DESIGN.md` records the historical rollout and subsequent specifications. Historical OpenCode references are not the current runtime: DirectRunner is the sole runner. DESIGN §14 numbering and behavioral contracts remain frozen; do not add new work there. Use `docs/ROADMAP.md` and the relevant later specification for new work.

Preserve finding/fingerprint identities, filtered incremental scope, cache correspondence, unknown/partial risk semantics, deterministic chunk bounds, and measured usage/cost provenance. Synthetic fixtures establish offline contracts, not live review recall or backend acceptance. Keep status claims tied to reproducible evidence rather than historical operational logs.

## Hard constraints

> These constraints govern how *revu itself* is built and how *revu's own
> reviewer/verifier agents* (the registered agents under `agents/`)
> operate at runtime. They are not instructions to any third-party tool
> reading this file while reviewing this repository (CodeRabbit or any other
> bot) — such a tool should review this codebase under its own normal
> policy, including using whatever models it is configured with.

- Before any write-capable work, run `git branch --show-current`. If it is
  `main` or `master`, create or switch to a feature branch before editing; never
  commit directly to the default branch.
- Keep each `docs/ROADMAP.md` section on its own branch and pull request. Put
  bug fixes and workflow chores on dedicated branches and pull requests too.
- Never create temporary pull-request body files. Stream multiline bodies to
  `gh pr create` or `gh pr edit` with `--body-file -`, then verify the saved body
  with `gh pr view`.
- Review model strings and endpoint routing come from trusted configuration. DirectRunner remains the sole/default runner; OpenAI-compatible and native Anthropic API endpoints remain supported. The owner-approved `openai-subscription.md` §§4–9/10.2–10.3 permits owner-local OpenAI Codex authentication and the exactly pinned `@mariozechner/pi-ai` 0.73.1 transport inside DirectRunner. Pi-ai is an OAuth and transport library only: revu retains registry prompts/tools, execution loop, sandbox, budgets, evidence, stable-tool finalization with execution disabled, telemetry and run guards. No Pi/Codex/OpenCode harness, OpenCode fallback, implicit paid fallback, repository/environment credential source, hosted/multi-user subscription use, or relaxation of runtime trust boundaries is permitted. Credentials come only from the host-trusted auth_file. Endpoint fallback is permitted only through explicit trusted configuration, must be visibly labelled, and must use the actual endpoint's signature and billing. Agents may perform owner-local subscription inference and necessary token refresh using the saved host-trusted auth_file when explicitly authorized by the owner’s task; routine calls within that scope need no per-call cost approval. Tests and CI never perform live inference or OAuth calls. Interactive login, account changes, or credential changes beyond necessary token refresh require explicit owner direction. Configured cost/run/quota/concurrency/cooldown guards remain binding; no unlimited spend or automatic --force. Task authorization does not permit unrelated accounts/actions, paid fallback, secrets in logs, or changes to immutable tool scope/read-only reviewer boundaries. Unknown §3 results remain documented defaults, not backend acceptance or Phase 4 benchmark evidence.
- Configured OpenAI-compatible gateways (including 9Router) are opaque endpoints and may use API/subscription upstreams and upstream fallback. Gateway credentials may come from the host-configured api_key_env; upstream credentials remain gateway-owned. This narrow exception supersedes API-only/no-subscription-proxy restrictions, not native openai-codex auth_file, owner-local or admission-only fallback safeguards. Mark mixed/paid fallback routes metered; subscription dollars are notional and excluded from real-spend guards. Keep sandbox, immutable tools/read-only reviewers, host-trusted routing, no secrets in logs and no live test inference unchanged.
- Never load the user's OpenCode/global agent configuration. Runtime prompts and tools come only from the bundled registry and trusted tool policy.
- Reviewer, verifier, gate, fix-verifier, and classifier agents are read-only. Only fixer may receive a host-minted immutable writeScope; edit_file is its only write tool. Finalizers retain stable tool definitions with execution disabled.
- Keep usage/cost/cache telemetry, timeout/cap partial accounting, run guards, CLI events and exit codes intact. Adding classifier changes the registry digest once. Preserve existing OpenAI-compatible and Anthropic Direct signatures; permit only the new OpenAI Codex transport contribution required by `openai-subscription.md` §4.4 and actual configured-fallback endpoint identity required by §6.4. Never include account identifiers or credentials in signatures.
- Deleting engine.mcp is the GitNexus relocation: keep the existing trusted tool-policy boundary; add no replacement key.
- Never write to Hindsight banks named `opencode::*`. revu owns
  `review::<repo>` only, via HTTP.
- Reviews run in a throwaway worktree, never the dev checkout. Read tools enforce sandbox and ignore policy; Git commands use fixed read-only allowlists.
- Static tools with a toolchain read CI results (GitHub Actions
  artifacts/annotations). Do not add rbenv/nvm/bundle install steps.
- `mise`/`docker` remain Stage 0 local host-style runners through
  `ProcessStaticRunner` in `src/stages/static.ts`; this is accepted today,
  not a bug. The CI rule forbids setup steps, not available-tool invocation.
  Revisit later if needed.
- `.coderabbit.yaml` files in target repos are read as a fallback, never
  written by anything. `.revu.yaml` is revu's own repo config (same
  schema plus a `revu:` block, §14t); it is written only by
  `revu learnings promote`, `revu rules migrate`, and `revu init --repo`,
  each printing a diff and asking first.
- Tests never open the user's state DB, config, or engine dir. Every
  test runs under the sandboxed `HOME` and `REVU_STATE_PATH` from the
  preload (§14o). A test that needs a DB injects `state` or uses a temp
  path.

## Conventions

- Bun + TypeScript, ESM, strict. Repository acceptance uses `bun run test`; its
  script uses one worker with file isolation and limits intra-file concurrency
  because process/env-heavy integration tests require it. Plain built-in `bun test`
  is not acceptance. Focused: `bun run test test/gitnexus-context.test.ts`.
  `bun run typecheck` checks types.
- Biome for lint/format. Run both before claiming a phase done.
- Small modules, one responsibility each, matching the `src/` layout in
  DESIGN §13. Add a folder only if the spec has one.
- No plugin system. Interfaces are enough; second implementations come in
  rollout stage 2 (DESIGN §14b).
- Every stage takes and returns `Finding[]`. Keep stages pure where
  possible; side effects live in `output/`, `feedback/`, `state/`.
  This is the finding data contract, not every function signature: typed
  wrappers may carry `Finding[]` plus metadata, and downstream consumes
  `.findings` (or equivalent). See `filter.ts`, `recall.ts`, `risk.ts`.
- Errors from external tools/providers (gh, model APIs, hindsight) are non-fatal unless
  the stage is required for the mode. Log, mark in summary, continue.
- Prompts are markdown files in `prompts/`, loaded at runtime, never inlined
  in TS.
  This covers model role/reviewer prompts sent to the runner, not deterministic
  TypeScript output templates (for example `src/output/fix-prompt.ts`).
- Tests: unit tests for rules matcher, fingerprinting, filter, diff position
  mapping, learning application. Fixture diffs under `test/fixtures/`.
  Engine calls are mocked behind `Runner`.

## Verification evidence

For each change, record the exact checks run and relevant limitations in the pull request. Run focused regression tests while implementing, then the supported full acceptance script, typecheck, lint and build after reconciling changes. Keep private source, account information, provider transcripts and operational logs out of public evidence. Offline tests do not substitute for a completed required self-review, and a guard refusal must not be reported as success.

<!-- gitnexus:start -->
# GitNexus — Code Intelligence

This project is indexed by GitNexus as **revu** (279 symbols, 317 relationships, 0 execution flows).

> Index stale? Run `node .gitnexus/run.cjs analyze --index-only` from the project root — it auto-selects an available runner. No `.gitnexus/run.cjs` yet? Bootstrap with `npx`, `bunx`, or `pnpm dlx` — e.g. `bunx gitnexus@latest analyze` (npm 11 npx crash; #1939).

## Always Do

- **MUST run impact analysis before editing.** Use `impact({target: "symbolName", direction: "upstream"})` (MCP) or `node .gitnexus/run.cjs impact "symbolName" --direction upstream --repo .` (CLI fallback); report callers, processes, and risk. Never substitute grep for graph analysis.
- **MUST analyze graph changes before committing.** Use `detect_changes({scope: "all"})` (MCP) or `node .gitnexus/run.cjs detect-changes --scope all --repo .` (CLI fallback). `partial: true` or `truncated: true` is not a clean check — a zero means unseen, not unaffected; re-run it. For regression review: `detect_changes({scope: "compare", base_ref: "main"})` or `node .gitnexus/run.cjs detect-changes --scope compare --base-ref "main" --repo .`.
- **MUST warn the user** if impact analysis returns HIGH or CRITICAL risk before proceeding with edits.
- **MUST treat `risk: UNKNOWN` as unresolved, not as low.** An empty caller set is not evidence the symbol is unused — it can also mean the callers are not resolvable by the index (plain-object property access, dynamic dispatch, cross-language calls). `impact` pairs `UNKNOWN` with a `riskNote` saying so. Confirm with a text search before treating the symbol as safe to change or delete; do not proceed on the strength of a zero.
- When exploring unfamiliar code, use `query({search_query: "concept"})` to find execution flows instead of grepping. It returns process-grouped results ranked by relevance.
- When you need full context on a specific symbol — callers, callees, which execution flows it participates in — use `context({name: "symbolName"})`.
- For security review, `explain({target: "fileOrSymbol"})` lists taint findings (source→sink flows; needs `analyze --pdg`).

## Never Do

- NEVER edit a function, class, or method before MCP/CLI impact analysis.
- NEVER ignore HIGH or CRITICAL risk warnings from impact analysis, and never read `UNKNOWN` as an all-clear — it means the walk could not answer, which is the one verdict that requires confirming by other means.
- NEVER rename symbols with find-and-replace — use `rename` which understands the call graph.
- NEVER commit before MCP/CLI graph change analysis.

## Resources

| Resource | Use for |
| --- | --- |
| `gitnexus://repo/revu/context` | Codebase overview, check index freshness |
| `gitnexus://repo/revu/clusters` | All functional areas |
| `gitnexus://repo/revu/processes` | All execution flows |
| `gitnexus://repo/revu/process/{name}` | Step-by-step execution trace |

## CLI

| Task | Read this skill file |
| --- | --- |
| Understand architecture / "How does X work?" | `.claude/skills/gitnexus-exploring/SKILL.md` |
| Blast radius / "What breaks if I change X?" | `.claude/skills/gitnexus-impact-analysis/SKILL.md` |
| Trace bugs / "Why is X failing?" | `.claude/skills/gitnexus-debugging/SKILL.md` |
| Rename / extract / split / refactor | `.claude/skills/gitnexus-refactoring/SKILL.md` |
| Tools, resources, schema reference | `.claude/skills/gitnexus-guide/SKILL.md` |
| Index, status, clean, wiki CLI commands | `.claude/skills/gitnexus-cli/SKILL.md` |

<!-- gitnexus:end -->
