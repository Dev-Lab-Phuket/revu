# Local Code Review — Design

Status: historical rollout and later specifications. Early runtime descriptions are superseded by later sections and [runner architecture](../runner-architecture.md); DirectRunner is the sole/default runner.
CLI name: `revu` (placeholder, rename freely; `rev` is taken by coreutils).

## 1. Goals

- Provide local PR review with CodeRabbit-compatible `.coderabbit.yaml`
  `path_instructions` honoured unchanged.
- Runs locally. Model access via opencode with the codex subscription lane.
  Model provider is config-driven; defaults remain OpenAI via the codex lane.
- Full codebase access through existing tooling: lean-ctx, gitnexus, codegraph,
  qmd. No new indexer.
- Remembers history: its own Hindsight bank per repo. Learns from accepted /
  rejected findings. Never pollutes `opencode::<repo>` dev banks.
- Low noise: deterministic stages first, LLM only on what's left, verify pass,
  severity threshold, per-PR cap, dedup, incremental re-review.
- Modes: PR (posts to GitHub), branch (local report), staged (pre-commit).

## 2. Non-goals (v1)

- GitHub Action / hosted runner. CLI plus local poller only.
- Open-ended in-thread chat with the bot. Replies are classified into
  outcomes and learnings, acknowledged once, then the thread is resolved.
- PR summaries, sequence diagrams, walkthroughs.
- Auto-fix / suggested-change application. Suggestion blocks yes, applying no.
- GitLab / Bitbucket. `gh` only.

## 3. Pipeline

```
input ──► 0 static ──► 1 risk ──► 2 recall ──► 3 review (LLM) ──► 4 verify (LLM)
                                                                       │
                             8 feedback ◄── 7 output ◄── 6 filter ◄────┘
                                  │
                              Hindsight
```

Every stage emits or consumes `Finding[]` (schema §5). Stages 0–2 and 6–8 are
plain code. Only 3 and 4 spend model tokens.

### Stage: input

| mode | diff source | base | output |
|---|---|---|---|
| `revu pr <n>` | `gh pr diff`, PR head in throwaway worktree | PR base | GitHub review |
| `revu branch [ref]` | `git diff <base>...HEAD` | default branch | report file + tty |
| `revu staged` | `git diff --cached` | HEAD | report file + tty |

Incremental (PR mode): state store has `last_reviewed_sha` per PR. Hunks
unchanged since that SHA are excluded from stages 3–4 but still feed stage 1.
Force full with `--full`.

Worktree: `git worktree add` at PR head, removed after run. Reviewer never
runs in the dev checkout.

### Stage 0: static

Linters and typecheckers, parsed into `Finding` with `source=static`,
`severity` mapped from tool level. Never posted as LLM findings; given to the
reviewer as context so it doesn't repeat them.

Host toolchains are unreliable: repos pin ruby/node versions, and the
throwaway worktree has no `node_modules` or gems. So each tool declares a
runner (§9):

| runner | how | use for |
|---|---|---|
| `ci` | read results the PR's GitHub Actions run already produced: check-run annotations, or a JSON/SARIF artifact uploaded by the lint job | rubocop, tsc, rspec, anything with deps |
| `host` | plain command in the worktree | single-binary tools: biome, ruff, shellcheck |
| `mise` | `mise exec -- <cmd>` in the worktree, picks up `.tool-versions` / `.mise.toml`; deps must still be installed | small repos with cheap installs |
| `docker` | `docker run -v <worktree>:/app <ci-image> <cmd>` | when the CI image has deps baked in |

Policy:
- Anything needing an install defaults to `ci`. CI runs it every push; the
  tool only reads. CI = GitHub Actions on self-hosted ephemeral runners.
- Two `ci` sources:
  - `annotations`: `gh api .../check-runs` for the PR head SHA. Free when
    the job uses a problem matcher or reviewdog. Coarse: message, file, line,
    level only.
  - `artifact`: job does `actions/upload-artifact` with the tool's native
    JSON (or SARIF), name `revu-static-<tool>`. `revu` runs
    `gh run download -n revu-static-<tool>` and parses with a per-tool
    adapter. Preferred: full detail, rule ids, stable.
- Adding a tool = one upload step in the workflow plus one adapter. No
  runner changes.
- CI pending at review time: review runs without static, summary says so,
  poller re-syncs static when checks finish. Re-sync updates the sticky
  summary only, never adds inline comments.
- Tool failing or unavailable: skip, log, one line in the summary. Never
  blocks the review.
- Branch/staged modes have no CI: `host` and `mise` tools run, `ci` tools
  are skipped.
- Reviewer prompt already excludes style, so a missing linter costs
  precision, not noise.

### Stage 1: risk (no LLM)

For each changed symbol (gitnexus `detect_changes` / `impact`, codegraph
fallback):

- fan-in count (callers)
- affected execution flows
- test coverage edge present or not

Outputs:
- `Finding{source=risk, kind=test-gap}` for changed functions with no test.
- `RiskReport` (per file / symbol priority) injected into the reviewer prompt
  so it spends attention where blast radius is high.
- Optional `--fail-on-risk high` exit code for pre-push use.

### Stage 2: recall

Hindsight HTTP API, `localhost:8888`.

- Bank `review::<repo>` (read + write): prior findings on the same files or
  rule ids, prior outcomes, especially `rejected` / `intentional`.
- Bank `opencode::<repo>` (read only, optional): "why was this done" context.

Recall result → prompt section "Prior review history" and → suppression list
(any finding whose fingerprint was rejected before is dropped in stage 6).

### Stage 3: review (LLM)

> Phase 6 extends this stage with diff chunking, multiple samples per
> reviewer, and depth profiles. See §14c. Nothing below changes.

Engine: opencode, isolated config dir (§7). One `opencode run` per reviewer.
Reviewers run in parallel, each gets the same input pack, different system
prompt and rule subset.

| reviewer | scope | default model |
|---|---|---|
| `correctness` | logic, edge cases, regressions, concurrency, data loss | `openai/gpt-5.5` medium |
| `guidelines` | `.coderabbit.yaml` path_instructions + AGENTS.md + referenced docs | `openai/gpt-5.4-mini` medium |
| `security` (optional, off by default) | injection, authz, secrets | `openai/gpt-5.5` low |

Style reviewer intentionally absent. Linters own style.

Input pack (assembled by `revu`, sent as the user message):

1. Diff hunks in scope (new-commits-only when incremental).
2. Matched rules: for each changed file, every `path_instructions` entry
   whose glob matches, resolved from the nearest `.coderabbit.yaml` above the
   file (monorepo safe). Docs referenced inside rules (`docs/*.md`) inlined,
   capped at N tokens each.
3. RiskReport summary.
4. Static findings (as "already reported, do not repeat").
5. Prior review history from recall.
6. Output contract: fenced JSON array of `Finding` (§5). Nothing else.

Reviewer may call tools (lean-ctx read/search, gitnexus, qmd) to look beyond
the diff. Tool budget enforced by prompt ("at most N reads") and by opencode
step limit.

### Stage 4: verify (LLM)

Per finding from stage 3, one short `opencode run` with `verifier` agent,
default `openai/gpt-5.5` low. Batched 5 findings per call to save prefix.
Must answer:

```json
{"id": "...", "verdict": "real|false|unsure", "line": 123, "reason": "..."}
```

`false` dropped. `unsure` kept only if severity ≥ high. Verifier may read the
file to confirm the cited line exists and says what the finding claims.

### Stage 6: filter

1. Merge static + risk + verified LLM findings.
2. Fingerprint: `sha1(repo, file, rule_id|kind, normalized_line_text)`.
3. Drop if fingerprint in state store as already posted for this PR.
4. Drop if fingerprint in Hindsight suppression list (rejected before).
5. Drop below `min_severity` (config, default `medium`).
6. Sort by severity, then risk priority. Cap at `max_comments` (default 10).
   Overflow goes to the summary comment as a collapsed list, not inline.

### Stage 7: output

PR mode:
- One GitHub review via `gh api` with inline comments. Uses `line` + `side`
  (RIGHT for added lines). Findings on lines outside the diff go to summary.
- One-line fixes as ```suggestion blocks.
- Each comment body carries a hidden marker `<!-- revu:<fingerprint> -->`.
- Sticky summary comment, marker `<!-- revu:summary -->`, edited in place on
  every run: counts by severity, risk table, test gaps, overflow list.
- Review event: `REQUEST_CHANGES` if any `critical`/`high` and repo yaml has
  `request_changes_workflow: true`, else `COMMENT`. Never `APPROVE` in v1.

Local modes:
- Markdown report `.revu/reports/<ts>.md` (gitignored) + terminal table.
- Exit code non-zero on `--fail-on <severity>`.

### Stage 8: feedback and learnings

`revu feedback [pr]` (also run by the poller):

1. List review threads carrying `revu:` markers. Process human comments newer
   than `last_seen_comment_id` per thread.
2. Classify each thread outcome. Regex first, ambiguous → `classifier` model:
   - `rejected`: "intentional", "not a bug", "wontfix", "false positive",
     "X already handles this", 👎.
   - `accepted`: "good catch", 👍, or resolved with a later commit touching
     the flagged lines (`fixed`).
   - `instruction`: "stop flagging …", "always require …", "in this dir …".
   - `question`: logged, no action in v1.
   - Explicit syntax, optional: `@revu ignore`, `@revu learn: <text>`,
     `@revu scope: file|dir|repo`.
3. For `rejected` and `instruction`, extract a generalized **Learning**
   (below). Fingerprint suppression alone only kills one line; the learning
   kills the class of finding.
4. Persist: learning to `~/.config/revu/learnings/<repo>.yaml` (source of
   truth) and retain to `review::<repo>` in Hindsight (fuzzy recall). Outcome
   record to state store and Hindsight (§8).
5. Acknowledge once in the thread with marker `<!-- revu:ack -->`:
   "Noted. Learned: <statement>, scope <pattern>. Undo:
   `revu learnings rm <id>`." Then resolve the thread. No further replies.

#### Learning record

```yaml
- id: L-0042
  kind: exception            # exception | rule | preference
  scope: path                # file | path | rule | repo
  pattern: "apps/web/src/routes/**"
  rule_id: "coderabbit:apps/web/src/routes/**#thin-wrappers"
  statement: "Small inline fallback components (<15 lines) are an accepted
              exception to the thin-route rule."
  source: {pr: 123, thread: "<synthetic-thread-url>", author: "example-maintainer"}
  hits: 0
  last_hit: null
  created: 2026-09-02
```

Extraction prompt inputs: finding, matched rule text, full thread, file
excerpt. Output must pick the narrowest scope that matches the author's
words. `repo` scope only when the reply says so.

#### Applying learnings at review time

Three layers, so a learned exception cannot leak back as a comment:

1. Learnings whose `pattern` matches a changed file (and `rule_id` when set)
   are injected into every reviewer prompt as "Team decisions, do not flag".
2. Same list goes to the verifier as a false-positive checklist.
3. Deterministic post-filter in stage 6: finding with matching `rule_id` and
   file under `pattern` and `kind: exception` → dropped, `hits` incremented.

#### Management

```
revu learnings list [--repo] [--rule id]     # id, scope, statement, hits, last_hit
revu learnings rm <id>
revu learnings edit <id>
revu learnings promote <id>                  # rewrite into .coderabbit.yaml as a path_instruction
revu learnings conflicts                     # repo-scope learnings that contradict a yaml rule
```

- `promote` graduates a learning into the config already maintained per
  repo, keeping CodeRabbit compatibility if ever needed. Prints the diff,
  writes on confirm, never commits.
- Conflicts are surfaced, never auto-resolved. No auto-expiry, deletions
  manual, same policy as the Hindsight curator.
- Hindsight retain of a learning uses tags `learning`, `rule:<rule_id>`,
  `scope:<pattern>` so recall can pull near-miss cases the glob does not
  cover.

## 4. CLI

```
revu pr <number> [--repo path] [--full] [--dry-run] [--post]
revu branch [ref] [--fail-on high]
revu staged [--fail-on high]
revu poll [--once]            # all repos in config, open PRs, new commits only
revu feedback [pr]            # sync thread outcomes, extract learnings, ack + resolve
revu learnings <list|rm|edit|promote|conflicts>
revu rules <file...>          # show which yaml rules + learnings match, debug
revu doctor                   # gh auth, opencode isolated config, hindsight, MCPs
```

`--dry-run` runs everything, prints findings, posts nothing. Default for `pr`
until `--post` or config `post: true`.

## 5. Finding schema

```json
{
  "id": "uuid",
  "source": "static|risk|correctness|guidelines|security",
  "kind": "bug|rule-violation|test-gap|security|lint",
  "severity": "critical|high|medium|low",
  "file": "apps/web/src/routes/x.tsx",
  "line": 42,
  "end_line": 48,
  "rule_id": "coderabbit:apps/web/src/routes/**#thin-wrappers",
  "title": "Route file defines a component",
  "body": "…markdown…",
  "suggestion": "optional replacement text for the line range",
  "confidence": 0.0,
  "fingerprint": "sha1",
  "verdict": "real|false|unsure|n/a"
}
```

`rule_id` for yaml rules = `coderabbit:<glob>#<slug of first line>`. Stable
across runs, used for recall and outcomes.

## 6. Runner interface

```ts
interface Runner {
  run(opts: { agent: string; prompt: string; cwd: string;
              model?: string; maxSteps?: number }): Promise<string>;
}
```

`OpencodeRunner` first. Codex or direct-API adapters later. Nothing outside
`runner/` knows which engine is used.

## 7. Engine isolation (opencode)

`revu` ships `engine/opencode/` containing its own `opencode.json` and agent
files. Launched with `XDG_CONFIG_HOME=<that dir>` (fallback
`OPENCODE_CONFIG=`) so:

- Global `~/.config/opencode/opencode.json` not loaded → no Hindsight
  coding-agents plugin, no slim, no guard plugins, no 40 MCP servers.
- Auth stays in shared data home → codex lane works.
- Project `.opencode/` configuration requires an isolation check; target-repository
  plugins must never be assumed harmless. Later isolation rules supersede this historical limitation.

Agents (`agent` block, mode `primary`):

| agent | permissions | mcps |
|---|---|---|
| `correctness`, `guidelines`, `security` | edit deny, bash allowlist `git diff/log/blame/show`, `gh pr view` | lean-ctx, gitnexus, qmd |
| `verifier` | edit deny, bash deny | lean-ctx |

All model strings live in `revu` config and are passed through, so changing
provider is one line.

lean-ctx note: each run spawns a lean-ctx worker for the repo. Hard cap is 15
per project. Poller concurrency default 1 repo at a time.

## 8. Memory model (Hindsight)

- Bank id: `review::<gitProject>` where gitProject matches the dev bank
  naming (synthetic examples: `example-web`, `example-api`). Never written by any coding-agent hook.
  `revu` talks to the HTTP API directly. No opencode plugin involved.
- Retain payload (text, one per outcome):
  `review-finding repo=example-web pr=123 file=… rule=… severity=… outcome=rejected
   summary="…" author_note="intentional, see ADR-7"`
  plus tags `project:<repo>`, `outcome:<x>`, `rule:<rule_id>`.
- Retain also once per completed review: counts and top risks. Small.
- Recall queries per run: changed file paths, matched rule ids, "rejected".
  Top-k 20, budget-capped.
- Retain model = server default (codex lane, `gpt-5.6-luna` low). Payloads
  are a few hundred tokens, so quota impact is negligible. If the server
  batches at 40k tokens, fine.
- Optional read-only recall from `opencode::<repo>` for intent context.
  Off by default, flag `recall_dev_bank: true`.

## 9. Config

Global `~/.config/revu/config.toml`:

```toml
[engine]
runner = "opencode"
config_dir = "~/.config/revu/opencode"   # isolated XDG_CONFIG_HOME

[models]
correctness = "openai/gpt-5.5"
guidelines  = "openai/gpt-5.4-mini"
security    = "openai/gpt-5.5"
verifier    = "openai/gpt-5.5"
classifier  = "openai/gpt-5.4-mini"

[review]
min_severity = "medium"
max_comments = 10
reviewers = ["correctness", "guidelines"]
max_tool_reads = 25
doc_inline_tokens = 4000

[hindsight]
url = "http://localhost:8888"
bank_template = "review::{repo}"
recall_dev_bank = false

[[repos]]
path = "~/projects/example-web"     # synthetic example
poll = true
post = true

[[repos.static]]
name = "rubocop"
runner = "ci"
source = "artifact"        # artifact | annotations
artifact = "revu-static-rubocop"
format = "rubocop-json"

[[repos.static]]
name = "tsc"
runner = "ci"
source = "annotations"
check = "typecheck"        # check-run name to read

[[repos.static]]
name = "biome"
runner = "host"
cmd = "biome check --reporter=json {files}"
format = "biome-json"

[[repos]]
path = "~/projects/example-api"     # synthetic example
poll = true
post = false
```

Per-repo rules: existing `.coderabbit.yaml` files, unchanged. Later, an
optional `.revu.yaml` can add fields CodeRabbit lacks (severity overrides,
per-rule suppression). Not v1.

## 10. State store

SQLite at `~/.local/state/revu/state.db`.

```sql
prs(repo, number, last_reviewed_sha, summary_comment_id, updated_at)
findings(fingerprint PK, repo, pr, file, line, rule_id, severity,
         comment_id NULL for local rows (§14p), thread_id,
         last_seen_comment_id, posted_at, outcome, outcome_at, learning_id)
runs(id, repo, pr, mode, started_at, finished_at, tokens_est, findings_n)
```

## 11. Triggers

- Manual: CLI.
- Poller: launchd every 10 min runs `revu poll --once`. For each repo with
  `poll = true`: `gh pr list --author @me`, review PRs whose head SHA ≠
  `last_reviewed_sha`, then `revu feedback`.
- Git hook (optional): `pre-push` runs `revu branch --fail-on critical`.

## 12. Token budget controls

- Deterministic stages remove lint, style, and known-rejected noise before
  any model call.
- Incremental hunks only on re-push.
- Diff-scoped reads: prompt forbids whole-directory reads; lean-ctx
  `mode=signatures` recommended in prompt.
- Cheap model for `guidelines` (rules are explicit prose).
- Verify batched.
- `runs.tokens_est` logged per run so cost is visible. `revu doctor` prints
  last 7 days.
- Hard stop: `max_tool_reads` per reviewer, opencode step limit.

## 13. Repo layout (TypeScript, bun)

```
revu/
  src/
    cli/            commands
    input/          pr.ts branch.ts staged.ts worktree.ts
    rules/          coderabbit-yaml.ts matcher.ts docs.ts
    stages/         static.ts risk.ts recall.ts review.ts verify.ts filter.ts
    output/         github.ts report.ts summary.ts
    feedback/       threads.ts classify.ts
    runner/         runner.ts opencode.ts
    memory/         hindsight.ts
    state/          db.ts
    config.ts
  engine/opencode/  opencode.json + agents/*.md (isolated config dir)
  prompts/          correctness.md guidelines.md security.md verifier.md
  test/
```

Bun because codex/opencode tooling already lives there and the gitlog sidecar
is JS.

## 14. Build phases

> **Frozen 2026-09-12.** §14 (14a–14x) is closed. Nothing new is added
> here. Open rows in §14v stay open until closed by the PR that owns them.
> New work is listed in `docs/ROADMAP.md`; when picked up it gets its own
> section from §17 onward, one section per PR. Corrections found while
> testing a PR go into that PR's own section.

> Publication note: historical private evaluation details omitted. Acceptance
> thresholds and behavioral contracts below are retained, not new measurements
> or claims that synthetic fixtures satisfy historical live-evaluation gates.
> Removed operational records are not replaced by synthetic measurement history.

1. **Core loop, local only**: input (branch/staged), rules matcher, one
   reviewer, JSON parse, terminal report. Proves engine isolation and codex
   lane. ~half day.
2. **PR mode**: worktree, gh diff, inline posting with markers, sticky
   summary, state store, dedup, incremental. ~half day.
3. **Quality**: static stage, risk stage from gitnexus, verify pass, filter,
   second reviewer. ~half day.
4. **Memory**: Hindsight client, recall, feedback classifier, retain,
   suppression. ~half day.
5. **Poller** + launchd + doctor. ~2 hours.
6. **Depth**: chunking, samples, profiles, risk escalation. Added
   2026-09-03, see §14c. Depends on phase 3 (risk report) for escalation;
   chunking and samples can start after phase 2. ~1 day.
7. **Portability**: zero-dependency providers, generated engine dir, tool
   hints out of agent prompts, repo hygiene. Added 2026-09-03, see §14d.
   Prerequisite for rollout stage 2 (team use). ~1 day.
8. **GitHub App identity**: post as `revu[bot]` via a private GitHub App
   with self-minted installation tokens. Added 2026-09-03, see §14e.
   Prerequisite for rollout stage 2; unblocks REQUEST_CHANGES on the
   owner's own PRs. ~half day.
9. **TUI**: progress, findings browser, local triage that feeds
   learnings, learnings management. Added 2026-09-04, see §14i. Depends on
   §14h stream-json events. ~1–2 days.

## 14b. Rollout path (decided 2026-09-02)

1. **Solo**: start with a local operator’s configured tools (lean-ctx,
   gitnexus, qmd, Hindsight, opencode codex lane). Evaluate only on authorized
   diffs and outcomes; keep private evaluation material out of public docs.
2. **Team**: share with other developers. Requires:
   - Learnings file in-repo (`.revu/learnings.yaml`, committed) instead of
     `~/.config/revu/learnings/`. Config flag `learnings = "repo" | "user"`,
     default `user` in stage 1, `repo` from stage 2.
   - Decision: one designated poller reviewing all PRs (simplest, consistent
     author) vs each dev reviewing their own on their own model
     subscription. Default: designated poller.
   - Zero-dependency context and memory providers must exist by then; devs
     will not have lean-ctx, gitnexus or Hindsight. This is where the
     interfaces below get their second implementation.
3. **Open source** if stage 2 shows the learnings loop cuts noise. MIT.
   No "coderabbit" in the name; compatibility stated in README.

Interfaces kept from day one (no plugin system, just seams):

| interface | stage 1 impl | stage 2/3 default |
|---|---|---|
| `Runner` | opencode | opencode (users bring their own provider) |
| `ContextProvider` | lean-ctx + gitnexus + qmd | git diff + ripgrep, no index |
| `MemoryProvider` | Hindsight + learnings yaml | learnings yaml + SQLite only |
| `StaticRunner` | ci / host / mise / docker | same |
| `VcsProvider` | gh | gh; GitLab later |

## 14c. Phase 6: review depth (added 2026-09-03)

Additive. Existing phases and stage semantics are unchanged. Orchestration
stays in the tool: no LLM orchestrator, no nested subagents. Fan-out is
more reviewer *instances*, each a plain `Runner.run`, unioned and then
verified as today.

### A. Chunking (large diffs)

Problem: one reviewer instance over a 40-file diff loses attention after
the first ten files.

- After stage 2, split the in-scope hunks into chunks. Grouping key, in
  order: nearest `.coderabbit.yaml` directory, then top-level directory
  under it, then file. Keep files of one group together where possible.
- Limits per chunk: `chunk_max_files` (default 12) and `chunk_max_lines`
  (default 800 diff lines). A single file larger than the limit is its own
  chunk.
- Each chunk instance receives the full input pack with two differences:
  detailed hunks for its chunk only, plus a "Other files in this PR"
  list (paths and one-line hunk counts) so cross-file reasoning is still
  possible. Matched rules are filtered to the chunk's files.
- Chunk instances of one reviewer run in parallel, bounded by
  `max_parallel` (default 3, respects the lean-ctx worker cap).
- Findings are unioned. Fingerprint dedup in stage 6 already handles
  duplicates across chunks.
- Chunker is deterministic: same diff, same chunks. Unit-tested with
  fixture diffs.
- A diff under the limits produces exactly one chunk, so default behaviour
  for small PRs is unchanged.

### B. Samples (recall)

- `samples` per reviewer (default 1). Each sample is an independent
  `Runner.run` of the same chunk with the same prompt; models are
  non-deterministic, so different runs surface different findings.
- Union across samples, then dedup by fingerprint, then verifier. The
  verifier is the precision control; samples only raise recall.
- Sample count is recorded per finding (`seen_in` = n of N) and passed to
  the verifier as a weak prior. It never bypasses verification.

### C. Profiles and escalation

Profiles bundle the knobs. Built-in:

```toml
[profiles.standard]            # default
reviewers = ["correctness", "guidelines"]
samples = 1
chunk_max_files = 12
chunk_max_lines = 800
max_tool_reads = 25
verifier_effort = "low"

[profiles.deep]
reviewers = ["correctness", "guidelines", "security"]
samples = { correctness = 2, guidelines = 1, security = 1 }
chunk_max_files = 6
chunk_max_lines = 400
max_tool_reads = 50
verifier_effort = "medium"
```

Selection, first match wins:

1. `--profile <name>` on the CLI.
2. Escalation: if the stage 1 risk report has any `high` priority entry
   and `escalate_on_risk = true` (default true) → `deep`.
3. Per-repo `profile` in `[[repos]]`.
4. Global `[review] profile` (default `standard`).

The chosen profile and the reason are printed in the run log and shown in
the sticky summary ("profile: deep, escalated by risk: 3 high fan-in
symbols"). Custom profiles are allowed in config under `[profiles.<name>]`.

`deep` costs roughly 3–5× `standard` on the same codex quota. That is why
escalation is risk-driven rather than default.

### D. Config additions

```toml
[review]
profile = "standard"
escalate_on_risk = true
max_parallel = 3
# per-key overrides still allowed and win over the profile:
# samples, chunk_max_files, chunk_max_lines, max_tool_reads, reviewers

[[repos]]
path = "~/projects/example-web"     # synthetic example
profile = "standard"           # optional per-repo default
```

`ConfigSchema`: add `profiles` (record of profile objects), `review.profile`,
`review.escalate_on_risk`, `review.max_parallel`, `repos[].profile`.
Existing keys keep their meaning and act as overrides.

### E. Accounting

`RunStats` gains `profile`, `chunks`, `samples`, and per-reviewer-instance
token estimates, so `revu doctor` can show cost per profile over the last
7 days. Without this the escalation rule cannot be tuned.

### F. Tests

- Chunker: deterministic grouping, limit enforcement, single-chunk
  passthrough for small diffs, oversize single file.
- Union + dedup across chunks and samples produces one finding per
  fingerprint with `seen_in` counted.
- Profile selection precedence, including escalation from a fixture risk
  report.
- Runner is mocked; no engine calls in tests.

### G. Clarifications to phase 2 (incremental), same date

Not new work, two corrections found in review of the phase 2 code:

1. Incremental hunks must be the *full base..head hunks* filtered to those
   whose added lines overlap the `last_reviewed..head` diff. Using the raw
   `last_reviewed..head` diff includes upstream changes when main was
   merged into the branch.
2. The "in diff" test for inline placement uses the full base..head added
   lines, not the incremental subset. Findings on older PR lines still go
   inline; only lines outside the PR diff go to the summary.

## 14d. Phase 7: portability (added 2026-09-03)

Direction decided 2026-09-03: open-source CLI. A hosted paid version is a
possible later layer, not a design input now. Phase 7 removes the coupling
to the owner's machine so stage 2 users (no lean-ctx, gitnexus, qmd,
Hindsight) get a working tool with the same pipeline.

### A. Provider selection from config

```toml
[context]
provider = "gitnexus"        # gitnexus | git
[memory]
provider = "hindsight"       # hindsight | file
```

- Factory in `src/providers.ts` (or similar) builds `ContextProvider` and
  `MemoryProvider` from config. `cli/pr.ts` and `cli/local.ts` stop
  importing `GitNexusContextProvider` directly.
- `GitContextProvider`: `git diff`, `git log -L`/blame for touched symbols,
  ripgrep for callers by name. Risk report marked `partial`, no fan-in
  graph. Test-gap detection by naming convention (`*.test.*`, `spec/`).
- `FileMemoryProvider`: learnings yaml plus SQLite outcomes. `recall`
  returns matching prior findings from SQLite by file and rule_id, no
  semantic search. `retainOutcome` writes SQLite only.
- Defaults: `git` and `file`. The owner's config selects `gitnexus` and
  `hindsight`. Default behaviour of the pipeline is identical either way;
  only context richness differs.

### B. Tool hints out of agent prompts

- Agent system prompts (`engine/opencode/agent/*.md`) refer to "the read
  and search tools listed in the message". No tool names.
- `ContextProvider.toolHints(): string` contributes a "Tools available"
  section to the input pack. gitnexus provider: lean-ctx and gitnexus
  guidance as today. git provider: opencode's native read, grep, glob.
- Verifier gets the same section.

### C. Generated engine dir

- `engine/opencode/` in the repo becomes a template. `revu init` writes
  `~/.config/revu/opencode/` from it: agents, permissions, and `mcp`
  entries merged from the user's `[engine.mcp]` config table. No MCPs by
  default.
- `engine.config_dir` keeps pointing at any dir for people who manage it
  by hand.
- `revu doctor` reports the active providers, engine dir, and whether the
  global opencode config could leak in.

### D. Repo hygiene

- gitignore `.gitnexus/`, `.slim/`, `.codegraph/`, `.qmd/`.
- Tool-generated blocks (gitnexus sections in `AGENTS.md` / `CLAUDE.md`)
  stay out of committed files or live in an ignored local file.
- `config.example.toml` shows the zero-dependency setup first, the rich
  setup second.

### E. Distribution

- `bun build --compile` single binary per platform, plus npm package.
- `revu init` creates config, engine dir, and checks `gh auth status`.
- README quickstart must work on a machine with only git, gh, bun/binary,
  and opencode.

### F. Tests

- Factory selects providers from config; unknown names fail loudly.
- `GitContextProvider` risk report on a fixture repo: partial status,
  test-gap by convention.
- `FileMemoryProvider` round-trips learnings and outcomes.
- Input pack contains the provider's tool hints and no hard-coded tool
  names.

## 14e. Phase 8: GitHub App identity (added 2026-09-03)

### Why

Today every GitHub call runs as the user behind `gh auth`. Consequences:

- GitHub refuses `REQUEST_CHANGES` on your own PR, so the code downgrades
  to `COMMENT` whenever the poster is the PR author. On the owner's repos
  that is every PR.
- Threads read as the owner replying to themselves. No notifications for
  own comments. Teammates cannot tell tool output from a human opinion.
- Reply classification only works because bot comments carry the hidden
  `revu:` marker; author-based logic is impossible.

A private GitHub App fixes all three. Comments post as `revu[bot]`, the
bot can request changes on anyone's PR, it can be @mentioned, and it has
its own API rate limit. Nothing manual after setup: the tool mints its own
short-lived tokens from a long-lived private key on every run.

### One-time setup (documented in README, checked by `revu doctor`)

1. Register a GitHub App under the owner's account (Settings → Developer
   settings → GitHub Apps). Name it `revu` or whatever the CLI is called.
   Webhooks: off for the CLI. Homepage: the repo URL.
2. Permissions (repository): Pull requests read & write, Contents read & write (write is required to resolve review threads, see §14s.C3; revu never pushes),
   Metadata read, Actions read (CI artifacts / check-run annotations),
   Checks read.
3. Generate a private key. Save it as `~/.config/revu/app.pem`, mode 600.
   Note the App ID.
4. Install the app on the repositories to review. Installation ids are
   discovered at run time; nothing to copy.

### Runtime flow, per run

1. Sign a JWT with the private key: `iss` = app id, `iat` = now − 60 s,
   `exp` = now + 9 min, RS256. Local crypto only (`node:crypto`).
2. `GET /repos/{owner}/{repo}/installation` with the JWT → installation
   id. Cache per repo in the state DB.
3. `POST /app/installations/{id}/access_tokens` with the JWT → installation
   token, valid 1 hour. Optionally scope `repositories` to the one repo.
4. Export it as `GH_TOKEN` (and `GITHUB_TOKEN`) in the environment of every
   `gh` subprocess for that repo. `VcsProvider` is unchanged; only the
   token source differs.
5. Cache the token in memory with its expiry; refresh when < 5 min remain.
   The poller reuses one token across PRs of the same installation.

The private key never leaves the machine that runs the poller. Tokens are
short-lived by design; a leaked token dies within the hour.

### Config

```toml
[github]
auth = "app"                          # "gh" (default, current behaviour) | "app"
app_id = 123456
private_key_path = "~/.config/revu/app.pem"
# installation ids are discovered and cached; override only if needed:
# [github.installations]
# "example-org/example-app" = 987654  # synthetic example
```

`auth = "gh"` remains the default so the solo stage keeps working with no
setup. `auth = "app"` is required for rollout stage 2 (designated poller).

### Effects on other stages

- **Stage 7 output**: `chooseEvent` no longer needs the self-author
  downgrade when `auth = "app"`. `REQUEST_CHANGES` is allowed on any PR
  when the repo yaml has `request_changes_workflow: true` and a
  critical/high finding exists. Keep the downgrade for `auth = "gh"`.
- **Stage 8 feedback**: bot comments are identified by author login
  (`<app-slug>[bot]`) first, marker second. Human replies are any other
  author. Trusted teachers = PR author plus collaborators with write
  permission (`GET /repos/{o}/{r}/collaborators/{user}/permission`), plus
  an optional allowlist in config.
- **Poller**: `listOpenPrs` drops the `--author @me` filter under app auth
  and reviews every open PR on the installed repo, subject to a
  `[[repos]] authors` allowlist if set.
- **`revu doctor`**: verifies key file permissions, JWT signing, app
  lookup (`GET /app`), installation presence for each configured repo,
  token minting, and that the resulting token can read the repo.

### Implementation notes

- ~40 lines: base64url JWT with `crypto.sign("RSA-SHA256")`, two `gh api`
  or `fetch` calls. No Octokit dependency.
- Keep `installation_id` a parameter of the token cache, not a constant.
  A future hosted version is the same code with many installations and
  webhooks (`installation`, `pull_request`, `pull_request_review_comment`,
  `issue_comment`) instead of polling. Do not build webhooks now.
- Errors minting a token are fatal for `pr --post` and `poll`, non-fatal
  (fall back to `gh`) for local modes.

### Tests

- JWT claims and signature verify with the matching public key.
- Token cache refreshes at the threshold and is keyed by installation.
- `chooseEvent` returns `REQUEST_CHANGES` for the author's own PR under
  app auth, `COMMENT` under gh auth.
- Feedback classifier treats `<slug>[bot]` comments as bot-authored
  without a marker.

## 14f. Corrections after phase 8 review (added 2026-09-04)

Small, no new phase. Apply in `src/stages/review.ts`, `src/input/pack.ts`,
`engine/opencode/agent/guidelines.md`.

### A. Skip the guidelines reviewer when it has nothing to enforce

`.coderabbit.yaml` is optional, as in CodeRabbit. Correctness, risk,
static, verify and posting all run without it. But `runConfiguredReviews`
currently fans out every configured reviewer for every chunk regardless of
the rules map, so a repo with no yaml still spends a model call on a
guidelines instance with an empty "Matched rules" section, and may invent a
rule violation the verifier then has to kill.

Rule: a `guidelines` task is skipped when, for its chunk, all of these are
empty: matched rules, learnings, and the AGENTS.md rules source below.
Skipped tasks are logged and counted in `RunStats` (`skipped` per
reviewer), never treated as failures. `correctness` is never skipped.
Config override `reviewers = ["correctness"]` keeps working as before.

Test: fixture diff with no yaml and no learnings → only correctness runs;
same diff with one matching rule → both run.

### B. AGENTS.md as a low-priority rules source

The guidelines system prompt promises "AGENTS.md excerpts", but the input
pack has no such section. Make it true:

- Rules matcher also reads `AGENTS.md` (and `CLAUDE.md` if present) from
  the repo root and from each directory on the path of a changed file, at
  the base commit. Each file becomes one `MatchedRule` with
  `rule_id = "agents:<relative path>"`, `path = "<dir>/**"`, instructions =
  file text capped at `doc_inline_tokens`. Tool-generated blocks
  (`<!-- gitnexus:start -->` … `<!-- gitnexus:end -->` and similar
  marker pairs) are stripped before inclusion.
- Rendered in the pack under "Matched rules" after yaml rules, with a
  heading "Conventions from AGENTS.md (lower priority than explicit
  rules)".
- Findings from these carry `rule_id` `agents:*`, so learnings and
  suppression work on them like yaml rules.
- Off switch: `[review] agents_md_rules = true` (default true).

This is what makes the guidelines reviewer useful on repos without a yaml,
including revu itself.

Test: fixture repo with AGENTS.md and no yaml → guidelines runs, pack
contains the stripped AGENTS.md text, finding `rule_id` starts with
`agents:`.

### C. Prompt wording

`guidelines.md` keeps the AGENTS.md sentence once B lands. If B is
deferred, remove the sentence so the model is not told to expect a
section that never arrives.

## 14g. Run-size guards and progress (added 2026-09-04)

Large automatic escalation and fan-out can create an expensive plan with long
periods of silence. Corrections below bound admission and expose progress; no
new phase is introduced.
Apply in `src/stages/review.ts` (profile selection, fan-out), the CLI
commands, `src/state/db.ts`, `src/cli/doctor.ts`.

### A. Escalation size guard

Escalation to `deep` (§14c.C rule 2) applies only when the diff is small
enough for deep to be affordable:

```toml
[review]
escalate_on_risk = true
escalate_max_files = 20        # skip escalation above either limit
escalate_max_diff_lines = 1500
```

Above either limit the profile stays at the configured default and the
summary/log says "deep skipped: diff too large (N files / M lines)". An
explicit `--profile deep` still wins.

### B. Planned-run budget

Before any model call, compute the plan: reviewers × chunks × samples.
Print it. Refuse to start when it exceeds `max_planned_runs` (default 40)
unless `--force` is given:

```
Plan: profile standard, 4 chunks, 2 reviewers, 1 sample → 8 review runs + verify
```

```
Refusing: 224 planned runs exceeds max_planned_runs=40.
Narrow the diff (base ref, --repo, smaller PR), use --profile standard, or pass --force.
```

The refusal exits non-zero and writes nothing. Same guard in `poll`,
where an oversized PR is skipped with a summary comment explaining why,
never silently reviewed at 200 runs.

### C. Progress output

Silence is a bug. Per completed task, one line to stderr:

```
[12/224] correctness chunk 3/56 sample 1/2 · 71s · 4 findings · est 1h52m left
```

Plus a line when each stage starts and ends (static, risk, recall,
review, verify, filter, post). Estimate = mean task duration × remaining
tasks ÷ parallelism. `--quiet` suppresses progress; `--json` for logs
keeps one event per line.

### D. In-flight run state

`runs` gains `planned`, `completed`, `updated_at`, and `pid`. Update
`completed` after every task. `revu doctor` lists in-flight runs with
progress and age, and marks a run whose `updated_at` is older than
`3 × mean task duration` as stalled. Ctrl-C (SIGINT/SIGTERM) marks the run
`aborted`, kills child `opencode` processes, and removes the worktree;
`doctor` reports and offers to clean any `revu-worktree-*` /
`revu-pr-*` directory not owned by a live run.

### E. Tests

- Escalation skipped above each size limit; explicit `--profile deep`
  still honoured.
- Plan computed and refused above `max_planned_runs`; `--force` bypasses.
- Progress line emitted per task with a mocked runner; estimate updates.
- SIGINT handler marks the run aborted and cleans the worktree.

## 14h. CLI ergonomics for agents (added 2026-09-04)

Taken from cubic's local CLI (docs.cubic.dev/ide/cli-review) where it does
something revu lacks. Goal: make revu usable as a tool by coding agents and
CI, not only by a human reading a terminal. No new pipeline stages. Apply
after 14g; the stream format builds on 14g.C progress events.

### A. Output formats

`--output-format text | json | stream-json` on `pr`, `branch`, `staged`,
`commit`. `--json` is shorthand for `json`.

- `text`: current human report.
- `json`: one object on stdout when the run ends: `{ run, profile, plan,
  findings[], skipped[], stats, exit_code }`. Findings use the §5 schema
  plus `fingerprint`, `verdict`, `seen_in`.
- `stream-json`: NDJSON on stdout, one event per line, for agents and CI
  that need progress before completion. Event types, each with `ts` and
  `run_id`:

  | type | payload |
  |---|---|
  | `run.started` | mode, repo, profile, reason, plan |
  | `stage.started` / `stage.completed` | stage, duration_ms, counts |
  | `task.completed` | reviewer, chunk, sample, duration_ms, findings_n, tokens_est, remaining_est_ms |
  | `finding.added` | one §5 finding (after verify + filter) |
  | `retry` | reviewer, attempt, reason |
  | `heartbeat` | every 15 s while a model call is in flight |
  | `run.completed` | stats, exit_code |
  | `run.failed` | error, partial stats |

  Progress lines from 14g.C go to stderr in `text` mode and become
  `task.completed` events in `stream-json`. Nothing else is written to
  stdout in `json`/`stream-json` modes.

### B. Fix prompt

`--fix-prompt` (any local mode, also `pr --dry-run`) appends, or with
`--output-format text` prints at the end, a block a coding agent can paste
and act on:

```
# Fix these review findings
Repo: <path>  Base: <sha>  Head: <sha>

1. [high] apps/web/src/routes/x.tsx:42-48 — Route file defines a component
   Why: <body, trimmed>
   Fix: <suggestion if present, else the body's fix sentence>
   Rule: coderabbit:apps/web/src/routes/**#thin-wrappers

...
Do not change behaviour outside these locations. Re-run `revu staged` after fixing.
```

Findings the verifier marked `unsure` are listed under "Disputed, confirm
before fixing". Static and risk findings appear in their own short section.

Ship two companions in `skills/` (opencode and Claude Code formats):
- `revu-review`: run `revu staged --json`, summarise, offer fixes.
- `revu-loop`: run, fix verified findings, re-run until clean or only
  disputed findings remain, max N iterations. Same shape as the cubic-loop
  skill already in use.

And a README snippet for `AGENTS.md`:

```
## revu workflow
Before committing, run `revu staged` (or ask the agent to "review my code").
Fix the verified findings, re-run until clean or only disputed issues remain.
After pushing, revu reviews the PR with the same pipeline; reply to a comment
to teach it, resolve to accept.
```

### C. Author instructions

`--prompt "<text>"` on any mode adds a section "Author instructions for
this review" to the input pack, after the rules and before the output
contract. Used for one-off focus ("check the migration for data loss",
"ignore the generated client"). Never persisted, never turned into a
learning. Length-capped. In PR mode the author is the invoking user, so no
new trust boundary.

### D. More diff sources

- `revu commit <ref>`: review one commit, base = `<ref>^`. Same output as
  `branch`.
- `revu staged --all` (or `revu changes`): all uncommitted changes, staged
  and unstaged, tracked files only. Diff = `git diff HEAD` applied into the
  worktree the same way `staged` does.
- `branch [ref]` keeps auto-detecting the base when `ref` is omitted.
  `--base`, `--commit`, and `--prompt` are not mutually exclusive in revu;
  only the diff source flags exclude each other.

### E. Model override

`--model <stage>=<provider/model>[,<stage>=...]` overrides `[models]` for
one run. Stages: correctness, guidelines, security, verifier, classifier.
Unknown stage or model string is a config error before any work starts.
Recorded in `RunStats` so cost comparisons between models are possible
from `doctor`.

### F. Not taken

- git-ai commit attribution hooks: telemetry for cubic's dashboard.
- Interactive TUI and provider switching keys: revu stays non-interactive;
  flags cover it.
- Cubic's ACP subprocess approach for "bring your subscription" is noted as
  a phase 7 runner option (`AcpRunner`, one adapter for any Agent Client
  Protocol agent). Not part of 14h. Their justification depends on the
  session being interactive; revu's poller is autonomous, so the
  provider selection for `poll` remains configuration-driven.

### G. Tests

- `json` output validates against a published JSON schema in `docs/`.
- `stream-json` emits `run.started` first and exactly one of
  `run.completed` / `run.failed` last; heartbeat cadence with a slow mocked
  runner.
- Fix prompt renders suggestion when present, body fix sentence otherwise;
  unsure findings land in the disputed section.
- `--prompt` text appears in the pack and never in learnings.
- `commit` and `staged --all` produce correct hunks on fixture repos.
- `--model` parsing: valid, unknown stage, malformed.

## 14i. Phase 9: TUI (added 2026-09-04)

### Principle

The TUI is a client of the review, never a second pipeline. It consumes
the `stream-json` events from §14h.A and reads the state DB. It imports
event types and DB accessors only; no imports from `stages/`, `runner/`,
`vcs/`, `memory/` internals. If the TUI needs something the events don't
carry, add it to the event schema first.

Consequences: `revu` without a TTY behaves exactly as today; the TUI can
attach to a run started elsewhere (the poller) and replay a finished run
from the DB; schema tests keep the TUI from drifting silently.

### Entry points

```
revu tui                         # dashboard: recent runs, in-flight runs, learnings
revu staged --tui                # run + live view, same for branch / commit / pr --dry-run
revu tui --run <id>              # replay a finished run
revu tui --attach                # follow the newest in-flight run (poller)
```

`--tui` is ignored when stdout is not a TTY; the command falls back to
text output with a warning on stderr.

### Screens

1. **Progress**: profile and reason, plan, stage list with state, task
   counter, mean task time, estimate, tokens so far and estimated cost
   from the per-model prices in config (§14h.E records models per run).
   Live from `task.completed` / `heartbeat`. Ctrl-C aborts via the §14g.D
   handler.
2. **Findings**: list sorted by severity then file, columns severity,
   file:line, source, verdict, title. Filters: severity, source, verdict,
   file substring. Detail pane: body, suggestion (rendered as diff), rule
   id with the matched rule text, verifier reason, `seen_in`, and a code
   excerpt ±10 lines from the worktree or `git show <sha>:<path>` for
   replays.
3. **Triage** (the new capability): keys on a finding in the Findings
   screen:
   - `a` accept: outcome `accepted`, retained (§8), no learning.
   - `r` reject: prompts for a one-line reason, runs the §stage 8 learning
     extractor with that reason as the "thread", shows the proposed
     learning (kind, scope, pattern, statement) for confirm/edit before it
     is written to the learnings yaml. Outcome `rejected`.
   - `d` dispute: outcome `question`, flagged in the fix prompt's
     disputed section, no learning.
   - `u` undo last triage action.
   Triage in local modes writes to the same learnings store and Hindsight
   bank as PR feedback, tagged `source:tui`. Author is the local user;
   the §14e trust model does not apply locally.
4. **Actions**: `f` copy fix prompt for the selected finding, `F` for all
   verified findings (uses §14h.B renderer; copies via `pbcopy`/`xclip`
   when available, else writes `.revu/fix-prompt.md`). `o` open the file
   at the line in `$EDITOR`. `R` re-run the current chunk with
   `--profile deep`. `e` cycle output detail.
5. **Learnings**: table of learnings for the repo with hits and last hit;
   `e` edit statement/scope, `x` remove, `p` promote into
   `.coderabbit.yaml` (shows the diff, confirms), `c` show conflicts.
   Same operations as `revu learnings`, shared code.
6. **Dashboard** (`revu tui` with no run): recent runs with mode, profile,
   findings, tokens, cost; in-flight runs with progress; per-repo learning
   counts; doctor summary line. `Enter` opens a run in replay.

### Build

- Library: OpenTUI (what opencode uses, same Bun runtime) as first choice;
  Ink as fallback if OpenTUI's API is unstable at build time. Decide at
  the start of the phase, record in AGENTS.md "Verified".
- Module `src/tui/` with `app.ts`, one file per screen, `events.ts`
  (subscribe to a child process's stdout or a DB run id), `keys.ts`.
- Cost display needs `[prices]` in config: per-model input/output USD per
  1M tokens, optional. Absent price → tokens only.
- Keep it keyboard-only; no mouse. Vim-style `j`/`k`, `/` filter, `?`
  help overlay, `q` back/quit.

### Tests

- Event reducer: a recorded `stream-json` fixture produces the expected
  screen state (pure function, no terminal).
- Triage reject writes a learning with `source:tui` and the given reason;
  undo removes it.
- Non-TTY fallback: `--tui` without a terminal produces text output and
  exits 0.
- Replay from DB renders a finished run identically to live.

### Not in scope

- Editing code inside the TUI.
- Chat with the reviewer.
- Mouse support, themes beyond light/dark detection.

## 14j. Token cost reduction (added 2026-09-04)

Corrections and additions, no new phase; each item is independent and can
land whenever convenient. Ordered by expected saving on a typical PR.
Everything here reduces real tokens, so it helps on the subscription lane
too, even though cached-token accounting against plan quotas is not
documented.

### A. Path filters and ignore list

- Honour `reviews.path_filters` from `.coderabbit.yaml` (CodeRabbit
  semantics: `!pattern` excludes, plain patterns include). Resolve from the
  nearest yaml above each file, at the base commit (§14f/§threat model).
- Global `[review] ignore` globs, defaults:
  `**/*.lock`, `**/bun.lockb`, `**/package-lock.json`, `**/yarn.lock`,
  `**/pnpm-lock.yaml`, `**/Gemfile.lock`, `**/*.min.*`, `**/*.map`,
  `**/__snapshots__/**`, `**/*.snap`, `**/*.generated.*`, `**/generated/**`,
  `**/*.{png,jpg,jpeg,gif,webp,svg,ico,pdf,woff,woff2}`. Per-repo
  `[[repos]] ignore` extends; `ignore = []` disables defaults.
- Excluded files are still listed in the summary ("skipped: 3 generated
  files") and still count for the size guard's file count, but never
  enter a pack, a chunk, the risk stage, or the static stage.
- `revu rules <file>` reports "excluded by <source>" for such files.

### B. Tests and docs as context, not subject

- Classify changed files: `source`, `test`, `docs`, `config`. Heuristics:
  path segments `test`, `tests`, `spec`, `__tests__`; names `*.test.*`,
  `*.spec.*`, `*_test.*`; `docs/**`, `*.md`; lockfiles and CI yaml as
  `config`.
- `correctness` and `security` packs contain full hunks for `source` only.
  `test` and `docs` hunks are replaced by a compact list: path, hunk
  count, added/removed lines, and the first line of each added block
  (test names, headings). A sentence in the pack says these files exist
  and may be read with tools if needed.
- `guidelines` keeps full hunks for every file its matched rules cover
  (for example, a test-double rule requires test hunks).
- Risk stage `test-gap` detection uses the `test` classification.
- Per-repo override `[[repos]] full_hunks = ["spec/**"]` forces full hunks
  for a pattern in every reviewer.

### C. Trivial-change skip

Before any model call, if every changed file is `docs` or `config`, or the
diff is whitespace-only (`git diff -w` empty), or the only change is a
dependency version bump (lockfile plus manifest version lines), then:
summary comment or report saying why, static stage still runs, zero
review runs. `--force` bypasses. Logged as `run.skipped` with reason.

### D. Verifier memo

- State DB table `verdicts(repo, fingerprint, head_line_text_hash,
  verdict, reason, model, verified_at)`.
- Before stage 4, findings whose fingerprint and line-text hash match a
  stored verdict reuse it; only new or changed findings go to the model.
- Invalidate when the model string changes. Reuse count is reported in
  progress and `RunStats`.

### E. Prompt-cache friendliness

Both providers cache by exact prefix (tools → system prompt → first user
message). Within one reviewer run this already works: every tool round
trip re-sends the same prefix. Across runs it mostly does not, because
each reviewer has its own system prompt. Changes:

1. One generic `reviewer` agent whose system prompt holds only the shared
   method and output contract. Role-specific instructions (correctness,
   guidelines, security) move to the *end* of the user message, after the
   pack. Then every reviewer and sample on the same chunk shares the full
   prefix. The `verifier` agent stays separate.
2. Pack layout: stable content first (rules, docs, other-files list),
   volatile content last (chunk metadata, author `--prompt`, role
   instructions). No timestamps, run ids, or random ids anywhere in the
   pack.
3. Staggered fan-out: for each chunk, run the first task alone, then
   release the remaining tasks for that chunk. Concurrent identical
   prefixes all miss the cache because it is written after the first
   response. `max_parallel` still bounds the total.
4. `RunStats` records cached-input tokens when the engine reports them,
   so the hit rate is visible in `doctor`.

Expected: 20–30% of input cost in `deep`, less in `standard`.

### F. Read-cost shaping

- Tool-read budget counts a full-file read as 3 units, `signatures` /
  `lines:N-M` / search as 1. Prompt states this so the model economises.
- The context provider's tool hints (§14d.B) name the cheap modes first.
- OpenCode 1.18.26 native tools have built-in bounds: read max 250 KiB,
  grep/glob max 100 results, bash max 30,000 bytes. Revu provider-returned
  text is capped at 1 MiB with a UTF-8-safe truncation note. MCP tool output
  is not intercepted by the spawn runner and must be bounded by the Phase-7
  DirectRunner before MCP providers are enabled; do not claim MCP output is
  currently globally safe.

### G. Batch / Flex tier for the poller (future, needs a direct runner)

OpenAI Batch/Flex tiers reduce prices for non-latency-sensitive requests. The
poller has no latency need. This
requires a `Runner` that talks to the provider API directly with its own
tool loop, which is phase 7 territory (`DirectRunner`). When it exists:
`[review] tier = "standard" | "batch"` per mode, default `batch` for
`poll`, `standard` for interactive modes. Not part of 14j's initial work;
recorded so the runner interface keeps a `tier` option.

### H. Tests

- Path filter and ignore precedence; excluded files never appear in any
  pack; summary lists them.
- File classification on fixture paths; correctness pack has compact test
  entries, guidelines pack has full test hunks when a rule matches.
- Trivial-change detection for each case; `--force` runs anyway.
- Verifier memo hit and invalidation on line change and model change.
- Pack byte-identical prefix across two reviewers on the same chunk
  (snapshot test), and no volatile tokens in the prefix.
- Stagger: with a mocked runner, the first task of each chunk completes
  before the others start.

## 14k. Fix verification on re-review (added 2026-09-04)

### Problem

Re-review (incremental, stage input) reviews the new hunks for
correctness, and stage 8 marks a thread `fixed` when the flagged line was
touched by a later commit. "Touched" is not "fixed": an unrelated edit
next to the line, a partial fix, or a fix that introduces the same bug one
line down all read as `fixed`. Nothing confirms that a specific posted
finding was actually resolved.

### Behaviour

On every PR re-review (`pr` with a stored `last_reviewed_sha`, and `poll`),
after stage 6 and before stage 7:

1. Load open posted findings for the PR: outcome `open` or `question`,
   thread not resolved by a human.
2. For each, compare the flagged region at the old head and the new head:
   map the old line through the diff `last_reviewed..head` (renames
   followed). Three cases:
   - **Unchanged** (line maps cleanly, text identical): keep open, no
     model call.
   - **Deleted** (file or the whole hunk region removed): mark
     `fixed` with note "flagged code removed", no model call.
   - **Changed**: send to the verifier as a *fix check*.
3. Fix check prompt (`prompts/verify-fix.md`): the original finding
   (title, body, rule), the old excerpt, the new excerpt at the mapped
   location ±15 lines, the diff of that region. Answer:
   `{ "id", "status": "fixed" | "still_present" | "moved" | "unsure",
      "line": <new line or null>, "reason" }`. Batched like stage 4, same
   model as `verifier`, effort from the profile.
4. Outcomes:
   - `fixed`: outcome `fixed`, reply once in the thread "Fixed in
     `<sha>`" with the `revu:ack` marker, resolve the thread, retain
     outcome (§8).
   - `still_present`: keep open; reply once "Changed in `<sha>` but the
     issue remains: <reason>" (only on the first still-present verdict
     per finding, never repeated on later pushes); update the stored line
     to the new location so the comment's context stays right.
   - `moved`: update stored line, keep open, no reply.
   - `unsure`: keep open, no reply; listed in the summary under
     "needs a look".
5. Sticky summary gains a "Since last review" block: N fixed, N still
   open, N unsure, N new.

Findings the human already resolved or replied to are never re-checked;
human decisions win (§stage 8).

### Interaction with dedup and learnings

- A `still_present` finding is not re-posted; the existing thread is the
  home for it. Stage 6 dedup already drops it by fingerprint; when the
  fingerprint changes because the line text changed, the fix check's
  stored-line update keeps the mapping, and stage 6 consults the open
  posted findings by `(file, mapped line, rule_id|kind)` before treating
  a finding as new.
- `fixed` outcomes retain to Hindsight like any outcome. They are
  positive signal for the rule that produced the finding, nothing more.
  No learning is created.

### Cost

Zero model calls for unchanged and deleted regions. One batched verifier
call per five changed findings. On a typical fix push this is a handful
of calls on the cheapest mid-tier model, far less than the review itself.
Counted in `RunStats` as `fix_checks`.

### Local modes

`branch` and `staged` have no posted findings, so no fix verification.
`revu commit <ref>` (§14h.D) likewise. A future `--since <report>` for
local modes could diff against a previous report's findings; not in scope.

### Tests

- Line mapping through a fixture diff: unchanged, moved, deleted, renamed
  file.
- Deleted region marks `fixed` with no runner call.
- Changed region produces exactly one fix-check batch; verdicts update
  outcome, stored line, and thread state as specified.
- `still_present` replies once and never again on subsequent pushes.
- Human-resolved threads are skipped entirely.
- Summary "Since last review" counts.

## 14l. Severity routing instead of caps (added 2026-09-05)

Additive. Replaces stage 6’s `min_severity` floor and `max_comments` cap
with routing by severity. Verified findings should remain
available by default: precision is a per-repository policy, not a count.

### A. Routing table

| Severity | Placement |
| --- | --- |
| `critical`, `high` | inline thread; drives `REQUEST_CHANGES` under app auth per §14e |
| `medium` | inline thread |
| `low` | one collapsed "Nitpicks (n)" block in the sticky summary |
| any, line outside the base..head diff | "Outside the diff" block in the sticky summary |

Nothing verified is dropped by default. Inline threads are for findings
that need a reply/resolve cycle (§8, §14k). Nitpicks are not threads: the
block is regenerated from the current run's findings on every re-review,
so a fixed nit simply disappears. No fix check (§14k) runs on them and no
learnings are extracted from them unless a human replies on the summary
with `@revu learn:`.

Nitpick line format, one per finding, sorted by file then line:

```
- `src/cli/index.ts:108` — `--config` is not expanded for `branch`, `staged`
```

Findings with a `suggestion` still render it, as a fenced block under the
line, collapsed with the rest.

### B. Config

```toml
[review]
inline_min_severity = "medium"   # below this → nitpick block, not a thread
nitpicks = true                  # false = drop findings below inline_min_severity
max_inline = 100                 # safety valve only; overflow → summary, warn in stats
```

- `min_severity` and `max_comments` stay parseable for one release and
  map onto the new keys: `min_severity` → `inline_min_severity` with
  `nitpicks = true`; `max_comments` → `max_inline`. Doctor warns when the
  old keys are present.
- `max_inline` defaults far above any realistic PR. It exists so a
  misconfigured reviewer or a broken verifier cannot post hundreds of
  threads on a teammate's PR from the poller. When it trips, stats carry
  `inline_overflow: n` and the summary shows the overflow list as today.
- `.coderabbit.yaml` `reviews.profile: chill` maps to `nitpicks = false`,
  `assertive` to `nitpicks = true`. Existing yaml stays untouched.
- Per-repo override: `[[repos]] nitpicks = false` for repos where the
  low tier proves noisy. Precision is tuned there or by verifier effort,
  never by severity floor.

### C. Stage changes

Stage 6 filter becomes: merge, fingerprint, drop already-posted, drop
suppressed, then **route** (inline / nitpick / outside-diff) instead of
drop + cap. Sort inline by severity then risk priority as before. The
`max_inline` check runs last and moves the tail of the sorted inline list
to the overflow list.

Stage 7 output: the sticky summary gains, in this order after the
severity counts: "Since last review" (§14k), "Nitpicks (n)" collapsed,
"Outside the diff (n)" collapsed, then the existing profile / static /
risk / memory sections. The severity count table keeps counting lows so
the numbers match the nitpick block.

Local modes: the markdown report and terminal table already show every
finding; they gain the same grouping (inline-eligible first, then a
"Nitpicks" section) so the local view matches what a PR run would post.
`--fail-on` (§14h) is unaffected: it reads severity, not placement.

Reviewer prompts: unchanged. Reviewers already emit `low`; the finding
schema instructions should say lows are welcome but must still be
concrete (file, line, one-sentence fix). The verifier still checks lows;
if verifier cost on lows becomes noticeable, `verifier_skip_below =
"low"` is the knob to add later, not a floor on emission.

### D. Interactions

- §14c samples/chunks: dedup across samples happens before routing, so a
  low seen in two samples is still one nitpick line.
- §14j.C trivial-change skip: unaffected.
- §14k: fix checks map only inline-posted findings (those with a comment
  id). Nitpicks have none. If a later run promotes a previously-nitpicked
  finding to `medium` or above (reviewer disagreement across runs), it is
  posted inline as new; the fingerprint dedup does not apply because it
  was never posted.
- §14i TUI triage: nitpicks appear in the findings screen tagged
  `nitpick`; `a/r/d` outcomes still record learnings.
- Feedback (§8): a reply on the summary comment is classified against the
  summary as a whole; the classifier is given the nitpick list so
  `@revu ignore lint/xyz` style replies can produce a rule-scoped
  learning. Anything more granular waits for real usage.

### E. Tests

- Routing: one finding per severity plus one out-of-diff → exact
  placement per table.
- `nitpicks = false` drops lows and stats report `dropped_low: n`.
- `max_inline = 2` with 5 mediums → 2 inline, 3 overflow, stats
  `inline_overflow: 3`.
- Legacy keys map and doctor warns.
- Re-review: a low present in run 1 and absent in run 2 is gone from the
  block; no thread, no fix check, no reply.
- Summary severity counts equal inline + nitpick + outside-diff counts.

## 14m. Token accounting and cost (added 2026-09-05)

Additive. Replaces character-count estimates with measured engine usage and
cost. Estimates omit tool-read turns, context resends and reasoning. Historical
OpenCode usage comes from `step_finish` events (`tokens: {input, output,
reasoning, cache: {read, write}}`), not only assistant message objects.

### A. Runner contract

`RunResult` gains a `usage` object, all fields required, zero when the
engine gives nothing:

```ts
usage: {
  input: number;        // fresh (uncached) input tokens
  cache_read: number;
  cache_write: number;
  output: number;       // visible output
  reasoning: number;    // billed as output by every provider we use
  turns: number;        // step_finish count
}
```

`OpencodeRunner`: sum every `step_finish` event's `tokens` in the run's
stdout. Both output shapes (single JSON document and JSON lines) go
through the same accumulator. Keep `tokens_est` computed but mark it
`estimate`; it is the fallback for runners that report nothing.

The engine also records each run as a session in its own SQLite
(`~/.local/share/opencode/opencode.db`, `session` table, columns
`tokens_input`, `tokens_cache_read`, `tokens_output`, `tokens_reasoning`,
`agent`, `model`). revu does not depend on that file; it is the
cross-check for the tests below and a manual audit path. The `sessionID`
present on the first `step_start` event is stored on the instance row so
an audit can join the two.

### B. Storage

`runs.instance_stats_json` entries gain `usage` and `session_id`.
`runs` gains columns `tokens_input`, `tokens_cache_read`,
`tokens_cache_write`, `tokens_output`, `tokens_reasoning`,
`cost_usd` (REAL, nullable), and `cost_complete` (INTEGER 0/1). All
migrations are `hasColumn`-guarded with no version gate (see the
`verifier_reused` incident: a version stamp ahead of a column add
skipped it permanently; `applyMigrations` must add any missing column
regardless of `user_version`).

`cached_input_tokens` stays as an alias of `tokens_cache_read` for one
release, then goes.

### C. Prices

Config (already anticipated in §14i):

```toml
[prices]                      # USD per 1M tokens; keys are opencode model ids
"openai/gpt-5.6-terra" = { input = 2.00, cached_input = 0.20, output = 12.00 }
"openai/gpt-5.6-luna"  = { input = 0.20, cached_input = 0.02, output = 1.20 }
"openai/gpt-5.6-sol"   = { input = 5.00, cached_input = 0.50, output = 30.00 }
```

- `cached_input` optional; absent → 10% of `input` (the OpenAI default
  discount). `cache_write` billed at `input` unless a `cache_write` price is
  given.
- `reasoning` billed at `output`.
- A model with no price entry contributes tokens but no cost, and the
  run's `cost_complete` is 0. Every cost display then shows `≥ $x.xx`
  and names the unpriced models once.
- `revu init` writes the three GPT-5.6 rows above, commented, with the
  date they were checked. Prices are the user's responsibility; revu
  never fetches them.
- Subscription lanes (codex) report tokens but cost is notional. The
  `[prices]` comment says so; the number is still useful for comparing
  profiles and models.

### D. Surfaces

- **Summary comment** Profile section: per-reviewer rows become
  `reviewer · model · runs · fresh in · cached · out · $`; one total row;
  cache hit rate `cached / (fresh + cached)`. Replace the 10-row instance
  table with this, which was the noise flagged in review.
- **Local report** (`.revu/reports/<ts>.md`) and terminal: same block at
  the end.
- **`task.completed` event**: replace `tokens_est` with `usage` and add
  `cost_usd` (nullable). `run.completed` stats carry the run totals and
  `cost_complete`. Schema `docs/output-protocol.schema.json` updated;
  `tokens_est` kept as optional for one release.
- **`revu runs [--days 7] [--repo]`**: new command. Table of recent runs
  from the state DB: date, repo, pr/mode, profile, runs, findings, fresh
  in, cached, out, $, status. `--json` for scripts. `doctor` 7-day line
  switches to `$` and drops the chars/4 number.
- **TUI dashboard** (§14i) reads the same columns; nothing TUI-specific.

### E. Budget hooks (small, in scope)

- `review.max_cost_usd` (optional): before stage 3, estimate cost as
  `planned_runs × median cost of the last 20 completed runs of the same
  reviewer+model`, refuse like §14g when over, `--force` bypasses. No
  history → no refusal. This is the money equivalent of
  `max_planned_runs` and eventually replaces it as the default guard.
- Poller: per-repo daily total in `runs`; `poll.max_daily_cost_usd`
  stops posting for that repo until the next day and writes one warning
  line. Off by default.

### F. Tests

- Runner: fixture stdout with three `step_finish` events sums to the
  expected `usage`; fixture with no usage yields zeros and
  `tokens_est` marked estimate.
- Both output shapes (document and lines) produce identical usage.
- Cost: priced and unpriced models, `cost_complete` flag, cached default
  10%, reasoning at output rate.
- Migration: DB stamped at the latest version but missing a new column
  still gets the column.
- Event schema validates `task.completed` with `usage` and nullable
  `cost_usd`.
- Live check (manual, recorded in AGENTS.md "Verified"): after one real
  run, `usage` totals per instance match the opencode session rows for
  the same `sessionID` within 1%.

## 14n. Bot identity footer (added 2026-09-05)

Additive, small. The sticky summary and the local report end with a
one-line footer that identifies the bot and links to its homepage.

### A. Source of truth

Under `[github] auth = "app"`, `GET /app` with the App JWT returns the
App's own record. `GitHubAppIdentity` gains `external_url` (the App's
"Homepage URL" field) and `description`; `appIdentity()` reads them
alongside `name`, `slug`, `html_url`. The result is fetched once per
process and cached for its lifetime (it already is for the bot login).

Under `auth = "gh"` there is no App record. The footer then uses config
only.

### B. Config

```toml
[output]
footer = true                       # false = no footer line
footer_url = ""                     # overrides App external_url; used under auth = "gh"
footer_label = ""                   # overrides App name
```

Resolution order for the link: `footer_url` → App `external_url` →
App `html_url` → none. Label: `footer_label` → App `name` → `revu`.

### C. Format

Last line of the summary, after the sections from §14l, separated by a
horizontal rule:

```
---
<sub>Reviewed by <a href="https://example.invalid/revu">Example Review Bot</a> · revu 0.4.2 · run &lt;short-id&gt; · <a href="https://example.invalid/install">install</a></sub>
```

- `run <short id>` is the first 8 chars of the run id, so a summary can
  be matched to `revu runs` output and the state DB.
- The `install` link is the App `html_url` and appears only under app
  auth. It is what a teammate clicks to add the bot to their org.
- Version comes from `package.json` at build time.
- Local report: same line, plain markdown, no `install` link.
- No footer on inline comments or on §14k fix-check replies; one per
  summary is enough.

### D. Doctor

`github-app` check prints `name`, `external_url` and `html_url` so a
missing Homepage URL is visible before the first post.

### E. Tests

- Footer rendered with all fields, with `footer_url` override, under
  `gh` auth with and without `footer_url`, and with `footer = false`.
- Summary marker `<!-- revu:summary -->` and §14k / §14l blocks stay
  intact with the footer appended.

## 14o. Correction: tests must never touch the user's state DB (added 2026-09-07)

Tests that open the default production state DB can corrupt review continuity,
findings and outcomes. Clearing that DB by hand is not a fix; isolate all test
state before modules load.

Cause: `runLocalReview` (and the poll/runs/tui entrypoints) open
`defaultStatePath()` when no `state` is injected. Tests in `phase1c`,
`phase3c`, `phase4a`, `phase4b`, `recall-integration` call these
entrypoints without a state.

### A. Rules

1. `defaultStatePath()` honours `REVU_STATE_PATH` (absolute file path)
   before falling back to `~/.local/state/revu/state.db`. Documented in
   `revu doctor` output (`state: <path>`).
2. The test preload (`bunfig.toml` `[test] preload`) sets
   `REVU_STATE_PATH` to a file under a fresh `mkdtemp` directory and
   `HOME`/`XDG_CONFIG_HOME` to the same sandbox, before any module loads.
   A test that wants a specific DB still injects `state` explicitly;
   the env is the safety net for the ones that forget.
3. Any entrypoint that opens the default DB when `state` is absent
   (`runLocalReview`, `runPrReview`, `runPoll`, `runRuns`, `runTui*`)
   keeps that behaviour for the CLI; no test may rely on it.
4. `AGENTS.md` hard constraints gain: "Tests never open the user's
   state DB, config, or engine dir. Every test runs under the sandboxed
   `HOME` from the preload."
5. (added 2026-09-10) The preload also sets `TMPDIR` to the sandbox.
   Without this redirection, `mkdtemp(join(tmpdir(), ...))` can leak test
   directories outside the HOME sandbox. Redirect every test temporary directory
   into the disposable sandbox. The guard test (B) asserts that the suite leaves
   no new `revu-*` entries in the real temporary directory.

### B. Guard test

`test/preload.ts` registers a per-process `afterAll` guard:

- Asserts `REVU_STATE_PATH` is set and lies under the sandbox.
- Checks the real DB and sidecars against preload-captured state; reports test files
  from that process on change.
- Run explicit external post-run validation after `bun test` to detect writers
  outside test processes.

### C. Cleanup for existing installs

Existing polluted rows cannot be identified safely from their repo key: every
previous fixture shape, including `local/[0-9a-f]{12}`, is valid production
data. Inspect runs manually with ordinary `revu runs --repo <key>` commands;
doctor automation and cleanup are deferred until explicit row provenance exists.

### D. Tests

- Preload sandbox: `defaultStatePath()` returns the env path.
- Guard test passes on a clean suite; a deliberately un-injected
  `runLocalReview` call in a scratch test makes it fail with the file named.
- Doctor does not classify valid repo keys or mutate their rows.

## 14p. Correction: local findings in the state store (added 2026-09-07)

Local TUI triage and file-memory outcomes require finding rows without posted
comment IDs. A `comment_id NOT NULL` schema combined with `INSERT OR IGNORE`
can silently discard these rows; `retainOutcome` can throw on the same constraint.
The schema and writer rules below preserve local findings and expose real errors.

### A. Schema rule

One `findings` table, two kinds of row:

| kind | `pr` | `comment_id` | created by |
| --- | --- | --- | --- |
| posted | PR number | required | stage 7 after a successful post |
| local | `0` | `NULL` | TUI triage, `retainOutcome`, `feedback` on a local report |

`comment_id` becomes nullable. NULL means "never posted". Nothing else
distinguishes the kinds; consumers branch on `comment_id IS NULL`.

### B. Migration

SQLite cannot relax NOT NULL in place. Rebuild once:

1. `CREATE TABLE findings_new (...)` with the full current column list,
   `comment_id TEXT` nullable, same primary key `(repo, pr, fingerprint)`.
2. `INSERT INTO findings_new SELECT ... FROM findings`.
3. `DROP TABLE findings; ALTER TABLE findings_new RENAME TO findings;`
4. Recreate `findings_repo_outcome_idx` and any other index.
5. Guarded by inspecting `PRAGMA table_info(findings)` for
   `comment_id.notnull = 1`, not by `user_version` (§14m.B rule).
6. Runs inside one transaction with foreign keys off for the rebuild
   (`PRAGMA foreign_keys = OFF` before, `ON` after, `PRAGMA
   foreign_key_check` must be empty).

`verifySchema` flips its assertion: `comment_id` must be nullable; a
NOT NULL column now fails the check with "findings.comment_id must be
nullable, run migration".

### C. Writers

- `getTuiFinding`: plain `INSERT ... ON CONFLICT DO NOTHING`; no
  `OR IGNORE` anywhere in the state store. A constraint failure
  propagates to the TUI status line as the real SQLite message.
- `retainOutcome`: unchanged SQL, now valid.
- `upsertFinding` (posted): `comment_id` still required by the
  TypeScript type; the DB no longer enforces it, the code does.

### D. Readers that must skip local rows

Everything that treats a `findings` row as a live GitHub thread filters
`comment_id IS NOT NULL`:

- §14k fix check: open posted findings for the PR.
- §8 / `feedback`: thread listing by comment id.
- Poller sticky-summary and dedup-against-posted (§3 stage 6 step 3).
- `revu runs` / TUI dashboard counts of "open threads".

Local rows are read only by: TUI findings/triage screens, file memory
recall (outcome suppression, §8 three-layer), `learnings` commands.

### E. Tests

- Migration: a DB with the NOT NULL column and existing posted rows is
  rebuilt; rows, PK, index survive; `PRAGMA foreign_key_check` empty.
- Triage end to end on a `branch` run through a temp DB: `a` → row with
  `outcome = accepted`, `comment_id IS NULL`, learning written with
  `source: tui`; `r`, `d`, then `u` restores the prior revision.
- `retainOutcome` on a local finding succeeds and a second call bumps
  `outcome_revision`.
- Fix check and feedback ignore local rows: seed one local and one
  posted row for the same PR, assert only the posted one is mapped or
  listed.
- `verifySchema` rejects a NOT NULL `comment_id`.

## 14q. Correction: escalation eligibility, and local chunk reuse (added 2026-09-07)

Repeated local fix-loop reviews should not escalate on heuristic risk or spend
model work again on unchanged chunks.

### A. Escalation eligibility (correction to §14c.C rule 2)

Cause: `GitContextProvider.riskReport` picks one symbol per changed
file, counts `rg --fixed-strings` hits for it across the repo, and sets
`priority = "high"` above 5 hits, while returning `status: "partial"`
and `fan_in: -1`. Common identifiers exceed 5 hits in any repo, so the
git provider escalates almost every diff. `resolveProfile` only counts
`priority === "high"` entries and never looks at report status or
fan-in. §14c.C said "any high priority entry"; it did not say what
qualifies as high.

Rule, replacing §14c.C selection step 2:

1. Escalation requires `risk.status === "ok"`. `partial` and
   `unavailable` reports never escalate, whatever their entries say.
2. An entry counts as high only when backed by real data: `fan_in >= 0`
   and `fan_in >= escalate_fan_in` (config, default 5), or
   `flows.length >= 3`. A grep-count heuristic is never real data.
3. The git provider caps its priorities at `medium` and adds the note
   "priorities are grep heuristics; escalation not eligible". Its
   `high`/`medium` split still orders the risk table for the reviewer.
4. The profile reason string names the gate that decided:
   `escalation: not eligible (risk partial, provider git)` or
   `escalated by risk: 3 entries with fan_in >= 5` or
   `deep skipped: diff too large`. Printed in the run log, the summary
   Profile block, and `run.started`.
5. `escalate_on_risk` keeps its meaning; a new `[review] escalate_fan_in`
   tunes threshold 2.

Effect: with `[context] provider = "git"` the profile is whatever
`[review] profile` / `[[repos]] profile` / `--profile` say. Escalation
comes back when gitnexus (or another provider with real fan-in) is
configured, which is the intended trade of §14d.

### B. Local chunk reuse

Local modes (`staged`, `changes`, `branch`, `commit`) re-review the
whole input on every run. In an agent fix loop most chunks are
unchanged between runs. Reuse them.

**Key.** For each chunk after §14c.A packing:

```
chunk_key = sha1(profile.name, reviewer, model, samples,
                 rules_hash, learnings_hash, agents_md_hash,
                 sorted(hunk_content_hash for hunk in chunk))
hunk_content_hash = sha1(file, normalized hunk text without @@ line numbers)
```

`rules_hash` covers the matched `.coderabbit.yaml` rules and
`prompts/` bundle version so a prompt change invalidates everything.

**Store.** New table `chunk_results(chunk_key PK, repo, run_id,
created_at, findings_json, usage_json, verified INTEGER)`. Written
after stage 4 with the *verified* findings for that chunk, findings
stored with `line` as an offset from their hunk start so they can be
re-based when the same hunk moves.

**Reuse.** Before stage 3, for each planned (reviewer, chunk, sample):
hit → skip the run, emit `task.completed` with `reused: true`, add the
stored findings re-based to the current hunk positions, count zero
usage. Miss → run as today. Stage 4 verifier runs only on findings from
fresh chunks; reused findings were verified when stored. Stage 6 filter
and §14l routing then see one merged list.

**Scope and controls.**

- On by default for local modes. Off for `pr` (posted state and §14k
  own that path; §14c.G incremental already scopes PR re-reviews).
- `--fresh` ignores and overwrites the cache for this run. `--no-cache`
  neither reads nor writes.
- TTL 7 days, pruned on `doctor`. `revu cache clear [--repo]` for
  manual reset.
- Reused chunks appear in the report and terminal as `(cached, run
  <id8>)` on each finding, and the Profile block gains
  `chunks: 4 (3 cached)`. `RunStats` gains `chunks_reused`; cost shown
  is real spend only.
- A chunk with zero findings is cached too; that is the common case in
  a fix loop and the one that saves the most.

**Why not cache per hunk.** Reviewers read across the files of a
chunk; a finding may depend on a neighbour hunk. Chunk granularity keeps
the reviewed unit identical. With standard packing a one-file fix
invalidates one chunk of up to 12 files.

**Interaction with §14j.D verifier memo.** Unchanged: it still catches
the case where a fresh chunk re-reports a finding already verified.

### C. Agent loop guidance (docs/README, `revu-loop` skill)

The cheapest loop is commit-per-fix plus `revu commit HEAD`, which
reviews only the delta. `revu staged` on an ever-growing staged set is
the expensive pattern; with B it becomes cheap too, but the skill text
should recommend the delta form first.

### D. Tests

- Profile: a `partial` report with ten `high` entries does not
  escalate; an `ok` report with one entry `fan_in = 7` does; one with
  `fan_in = -1` and `priority = "high"` does not; reason strings exact.
- Git provider never emits `high`, and includes the eligibility note.
- Chunk key stable across a line-number-only shift; changes when any
  hunk text, rules, model, or prompt bundle changes.
- Two consecutive `staged` runs on identical input: second run makes
  zero runner calls, reports `chunks_reused = chunks`, identical
  findings, cost 0.
- Modify one file in a 3-chunk input: exactly one chunk runs.
- `--fresh` re-runs and overwrites; `--no-cache` leaves the table
  untouched.
- Re-based line numbers after a hunk moves by +10 lines.

## 14r. TUI themes (added 2026-09-07)

Additive to phase 9 (§14i). Hardcoded ANSI colour names depend on the terminal
palette and can make secondary text unreadable. Use semantic tokens and explicit
contrast checks instead.

### A. Semantic tokens

All screens draw through a `Theme` object; no colour literal outside
`src/tui/theme.ts`. Tokens:

| token | used for |
| --- | --- |
| `bg`, `fg` | screen background and body text |
| `muted` | secondary text: timestamps, ids, hints. Must pass contrast (below) |
| `border`, `border_active` | panel frames, focused panel |
| `accent` | selected row, focused control, key hints |
| `selection_bg`, `selection_fg` | cursor row |
| `critical`, `high`, `medium`, `low` | severity chips and counts |
| `success`, `warning`, `error`, `info` | status line, outcomes (a/r/d), doctor-style lines |
| `diff_add`, `diff_del`, `diff_ctx` | hunk preview in the findings screen |
| `heading` | screen titles, table headers |

### B. Theme file format: opencode-compatible

Use opencode's theme JSON schema unchanged so its themes can be copied
into revu as-is:

```json
{
  "$schema": "https://opencode.ai/theme.json",
  "defs": { "bg": "#1a1b26", "fg": "#c0caf5", "...": "..." },
  "theme": {
    "primary":   { "dark": "#7aa2f7", "light": "#2e7de9" },
    "text":      { "dark": "fg", "light": "#3760bf" },
    "textMuted": { "dark": "#565f89", "light": "#848cb5" },
    "background": "...", "backgroundPanel": "...", "backgroundElement": "...",
    "border": "...", "borderActive": "...", "borderSubtle": "...",
    "error": "...", "warning": "...", "success": "...", "info": "...",
    "diffAdded": "...", "diffRemoved": "...", "diffContext": "...",
    "accent": "...", "secondary": "..."
  }
}
```

Mapping to revu tokens, fixed in `theme.ts`:

| revu | opencode key |
| --- | --- |
| `bg` / `fg` | `background` / `text` |
| `muted` | `textMuted` |
| `border` / `border_active` | `border` / `borderActive` |
| `accent` | `primary` |
| `selection_bg` / `selection_fg` | `backgroundElement` / `text` |
| `critical` / `high` | `error` |
| `medium` | `warning` |
| `low` | `textMuted` |
| `success` / `warning` / `error` / `info` | same names |
| `diff_add` / `diff_del` / `diff_ctx` | `diffAdded` / `diffRemoved` / `diffContext` |
| `heading` | `accent` |

Rules of the format honoured: `defs` references by name, `{dark,
light}` variants, hex, ANSI index numbers, or `"none"` for terminal
default. Unknown keys ignored. Missing keys fall back to the bundled
`default` theme, never to an ANSI name.

### C. Bundled themes and lookup

Ship in `themes/` (in the package `files` list): `default` (revu's
own, tuned for contrast), `tokyonight`, `catppuccin`, `gruvbox`,
`dracula`, `nord`, `one-dark`, `solarized`, `github`, `monochrome`
(no colour, bold/dim only, for accessibility and logs). Copied from
opencode's theme set where licence allows, else re-typed from the
palette specs.

Lookup order for a name: `~/.config/revu/themes/<name>.json` →
`<repo>/.revu/themes/<name>.json` → bundled. User files override
bundled names, so a tweaked `tokyonight.json` in the config dir wins.

### D. Selection

```toml
[tui]
theme = "tokyonight"     # default "default"
variant = "auto"         # "auto" | "dark" | "light"
```

- `revu tui --theme <name>` and `--tui` on review commands accept the
  same flag; env `REVU_THEME` for scripts.
- In the TUI: `t` opens a picker listing every theme found in the
  lookup paths, live preview on cursor move, Enter applies and writes
  `[tui] theme` to the config file (comment-preserving TOML edit, the
  same helper `learnings promote` uses), Esc reverts. Also reachable as
  `:theme` from the help overlay. Mirrors opencode's `/theme`.
- `variant = "auto"`: query terminal background with OSC 11 on start,
  200 ms timeout; luminance < 0.5 → dark. No answer → dark. `NO_COLOR`
  set → `monochrome`.

### E. Rendering

- Truecolor when `COLORTERM` is `truecolor`/`24bit`; else quantise to
  the 256-colour cube; else to 16 ANSI. Quantisation is done once per
  theme load, never per frame.
- Contrast check at load: every `fg`-class token against `bg` must be
  ≥ 4.5:1 (WCAG AA); `muted` ≥ 3:1. A failing token is nudged toward
  `fg` until it passes and a one-line warning is logged
  (`theme tokyonight: muted adjusted for contrast`). `--strict-theme`
  turns that into an error for theme authors.
- `monochrome` proves the screens work with attributes alone; no
  screen may encode meaning in colour only. Severity always has its
  letter chip (`C`/`H`/`M`/`L`) next to the colour.

### F. Immediate fix inside the same change

Replace every ANSI literal with a token. `brightBlack` → `muted`.
`bg: blue` on the selection row → `selection_bg`/`selection_fg`. With
`default` theme this alone fixes readability on dark terminals.

### G. Tests

- Theme loader: `defs` resolution, `{dark,light}` variants, `"none"`,
  ANSI index, missing key fallback, unknown key ignored.
- Every bundled theme passes the contrast check with zero adjustments
  in both variants.
- Lookup order: user file shadows bundled.
- Picker: apply writes `[tui] theme` and preserves other keys and
  comments; Esc leaves the file untouched.
- Render snapshots for the findings screen under `default`,
  `monochrome`, and one user theme; snapshot with `NO_COLOR=1`.
- No ANSI colour literal remains in `src/tui/` outside `theme.ts`
  (lint test via grep).

## 14s. Corrections: engine-dir drift, cache diagnostics, promote (added 2026-09-08)

Three defects found in use on 2026-09-07/08. Not new work.

### A. Engine directory drift silently disables the chunk cache

A generated engine configuration can drift behind bundled agent changes. If
`engineSignature()` requires `agent.reviewer` and `agent.verifier` while an old
config declares only per-role agents, review may run but cache identity fails.
Create-only initialization cannot repair an existing stale configuration; the
refresh and diagnostic rules below make this failure explicit.

Rules:

1. `revu init --refresh`: rewrite `opencode.json` and every bundled
   `agent/*.md` from the package templates, keep `node_modules`,
   `package.json`, and any user-added agent file not in the bundle.
   Print the diff per file before writing; `--yes` skips the prompt.
   Plain `revu init` stays create-only but its stale warning now says
   `run revu init --refresh`.
2. `revu doctor` gains `engine-signature`: `pass` with the digest, or
   `fail` with the concrete reason from a new
   `engineSignatureReport()` (missing key, wrong prompt path,
   non-empty `instructions`, unreadable file, symlink). The boolean
   `engineSignature()` stays for the cache path and is implemented on
   top of the report.
3. Package version and engine template hash are written into
   `opencode.json` as `"$revu": {"version", "template"}` by init and
   refresh, so drift is detectable without diffing.

### B. Cache diagnostics

"local cache unavailable; continuing without reuse" is emitted for at
least five unrelated reasons and hides all of them. Every path that
disables or skips the cache states why, once per run:

```
local cache: off (engine signature invalid: opencode.json missing agent.reviewer; run revu init --refresh)
local cache: off (--no-cache)
local cache: 3/11 chunks reused
local cache: 0/11 chunks reused (no prior results for this profile/model)
local cache: write skipped (proposal mismatch: sample_count)
```

The reason is also recorded on the run row (`cache_status TEXT`) and in
`run.completed` stats as `cache: {status, reason, reused, total}` so
the TUI and `revu runs` can show it. Silent `return`s in
`persistLocalCache` and `prepareLocalCache` are replaced by a returned
`{active: false, reason}`.

Retained findings and partial group reuse need explicit cache diagnostics:

- A verifier line adjustment is normal and must not block caching. Store the
  assessed finding with its adjusted line. Every `return null` in `buildGroup`
  reports a concrete reason through the same status channel.
- Report both `chunks_reused` (all groups hit) and `tasks_reused` / `tasks_total`
  in stats, the summary line and the run row. A partially reused chunk still
  saves task work.

### C. `revu learnings promote` fails on repos without `path_instructions`

Observed: "reviews.path_instructions must be an array" on a repo with
no `.coderabbit.yaml`. Reproduced for empty input, `reviews: {}`, and a
`reviews:` map without the key.

Cause: `previewLearningPromotion` does `doc.setIn([...], [])` with a
plain JS array; the `yaml` library stores it as-is, and the following
`getIn(..., true)` returns an `Array`, not a `YAMLSeq`, so the
`isSeq` guard throws. Fix: `doc.setIn(path, doc.createNode([]))` (or
`new YAML.YAMLSeq()`), and the same for creating `reviews` when the
file is empty. Test: promote into an empty target, into `reviews: {}`,
and into a `reviews:` map without the key; each yields a valid
`path_instructions` sequence with one entry and preserves existing
keys and comments.

What promote is for, restated: it turns a learning into a permanent
`reviews.path_instructions` entry (`path`, `instructions`) in the
target repo's `.coderabbit.yaml`, previewed as a diff, applied only on
confirmation. It is for durable rules. Time-bounded exceptions such as
"do not review §14r until it is implemented" should stay as learnings
and be deleted when obsolete; the TUI learnings screen and
`revu learnings rm` cover that. The promote preview should say so when
the learning's `kind` is `exception`.

### C2. `tui --attach` races the run row; refusals look completed

Inserting a run row only after checkout, static, risk and recall makes
`tui --attach` race preparation. A guard-refused run must not appear completed
merely because no tasks ran.

Rules:

1. Insert the `runs` row with `status = 'running'` at `run.started`,
   before stage 0. Stage progress updates `updated_at` as now.
2. `tui --attach` polls `listRuns` every second for up to
   `--timeout <s>` (default 120) for a `running` row, showing
   "waiting for a run..." in the status line; exits non-zero only after
   the timeout. `--attach <run id prefix>` targets one run.
3. Refused runs (§14g budget, §14m cost guard) persist `status =
   'refused'` with the refusal reason in `skipped_json.refusal`;
   `revu runs` and the TUI dashboard show them as refused, never as
   completed.

### C3. Thread resolve fails under App auth

Resolving a review thread under GitHub App authentication requires repository
push access: **Contents: write**, not only Pull requests: write. Contents read
is sufficient for source reads but not thread resolution. Missing permission
must not discard an already-recorded outcome or acknowledgement.

Rules:

1. §14e permission list becomes: Pull requests read & write, Contents
   **read & write** (needed for resolve; revu never pushes, and the
   reviewer agents remain `edit: deny` with a read-only bash
   allowlist), Metadata read, Checks read, Actions read. Setup text
   and README updated.
2. Doctor `github-app` check reads the installation's `permissions`
   and fails with the missing name when `contents != write` or
   `pull_requests != write`, with the App settings URL. It also runs
   the `viewerCanResolve` probe on the newest revu thread when one
   exists.
3. `feedback` degrades instead of failing: when a resolve is refused,
   record the outcome and the ack as done, leave the thread open, add
   one diagnostic line naming the permission, and exit 0. Exit 1 is
   reserved for nothing processed. Same for §14k fix-check resolves.
4. The ack reply text says "resolve manually" when the resolve was
   refused, so the thread is not silently left open.

### C4. Learning statement copied from the finding, not the reply

Copying a rejected finding into a learning teaches the wrong statement and can
suppress only that fingerprint. Derive the learning from the trusted human
reply, using finding text only as context.

Rules:

1. A learning statement is derived from the human reply by
   `prompts/extract-learning.md`; the finding text is context, never
   the output. If extraction yields nothing usable (empty, or equal to
   the finding body after normalisation), store the outcome with
   `learning_id = NULL`, post the ack without "Learned:", and print
   `no learning extracted` in the feedback summary. No fallback to the
   finding body, ever.
2. Scope defaults from the reply's generality, not the file: a reply
   that states a principle ("later sections supersede earlier ones")
   gets `scope: path` with the pattern of the rule source that
   produced the finding (`docs/**`, `AGENTS.md`) and `kind: exception`
   against that `rule_id`; a reply that only says "not here" gets
   `scope: file`.
3. The ack quotes the extracted statement in one line so a wrong
   extraction is visible in the thread and can be corrected with
   `@revu learn:`.
4. Test: a synthetic reply stating that later specification sections supersede
   earlier ones yields that principle, not the finding title, with `scope: path`.

### C5. Runner-enforced turn budget and timeout finalization (added 2026-09-11)

Prompt-only read budgets do not mechanically stop tool loops. A timeout can
discard useful gathered evidence unless bounded finalization produces findings
or an explicit empty result.

Rules:

1. `[engine] task_timeout_ms` (default 300000) and `[engine] max_turns`
   (default `max_tool_reads + 5`) in config; both overridable per
   reviewer under `[review]`.
2. The runner counts `step_finish` events. At `max_turns`, and on
   timeout, it stops the process and **resumes the same session**
   (`opencode run -s <sessionID>`) with one message: "budget
   exhausted; no more tool calls; output your findings now", a short
   timeout of its own (60 s), and parses that output as the task's
   result. A task therefore ends with findings or an explicit empty
   array, never with nothing.
3. Stats: `timed_out`, `finalized_after_cap`, per task and per run;
   plan line prints `cap: 40 turns / 300 s`; summary shows the counts.
   The TUI shows a task's turn count live so a looping model is
   visible at task 1.
4. Doctor gains a one-task probe (`revu doctor --model-probe
   <model>`): a fixed 3-file fixture reviewed once, reporting turns,
   seconds, tokens and cost, so a new model is checked for minutes,
   not for a 151-task run.

Test: fake runner emitting 60 tool steps → stopped at cap, resumed,
final output parsed; fake runner hanging → timeout, resumed, parsed;
stats fields exact.
### D. Tests

- Signature report: each failure reason on a fixture engine dir;
  drifted dir from the 2026-09-04 template fails with "missing
  agent.reviewer".
- `init --refresh` rewrites bundled files, leaves user files, prints
  diffs; plain `init` leaves an existing file alone and warns.
- Cache status strings exact for: invalid signature, `--no-cache`, no
  prior results, hits, write skipped.
- Promote fixtures as in C.
- `runs` row exists at `run.started` before stage 0 (mock provider
  with a slow checkout); `tui --attach` finds a run that starts 5 s
  after it; refused run persists `status = 'refused'`.

## 14t. `.revu.yaml` as the repo config file (added 2026-09-08)

Decision by the owner. revu's per-repo configuration file is
`.revu.yaml`, with the CodeRabbit yaml schema, so users can copy a
`.coderabbit.yaml` to `.revu.yaml` and it works. `.coderabbit.yaml`
stays supported as a read-only fallback for compatibility. revu never
writes to `.coderabbit.yaml`. Reasons: a public tool must not write
into another product's config file, users who run both tools need
independent rules, and revu-only settings need a namespace that
CodeRabbit will not choke on.

### A. Lookup

Per directory walked from the changed file upward to the repo root
(same nearest-file rule as §3 stage 3 / §14c):

1. `.revu.yaml` (or `.revu.yml`) if present in that directory.
2. Else `.coderabbit.yaml` (or `.yml`) in that directory.
3. Continue upward. First hit wins for that file, as today.

A directory containing both uses `.revu.yaml` only; the summary and
`revu rules` print a one-line notice naming the ignored file.

### B. Schema

`.revu.yaml` accepts the CodeRabbit schema as implemented today
(`reviews.path_instructions`, `reviews.path_filters`,
`reviews.profile`, `reviews.request_changes_workflow`, and whatever
else `src/rules/coderabbit.ts` already reads). Unknown CodeRabbit keys
are ignored as now.

revu-only settings live under a top-level `revu:` key so the file is
still a valid CodeRabbit file if someone copies it back:

```yaml
# .revu.yaml
reviews:
  profile: assertive
  path_instructions:
    - path: "src/**"
      instructions: "..."
revu:
  profile: standard          # same values as [[repos]] profile
  nitpicks: true
  ignore: ["**/*.snap"]
  learnings: repo            # or user
```

`revu:` keys mirror the `[[repos]]` entry in `~/.config/revu/config.toml`
and win over it, so a repo can carry its own defaults for every
contributor. Precedence: CLI flag → `.revu.yaml` `revu:` → `[[repos]]`
→ `[review]`. Publish `docs/revu.schema.json` = CodeRabbit subset plus
the `revu` object; `$schema` line in the generated file points at the
raw GitHub URL.

### C. Rule ids and fingerprints

- Rules loaded from `.revu.yaml`: `rule_id = yaml:<glob>#<slug>`.
- Rules loaded from `.coderabbit.yaml`: `rule_id = coderabbit:<glob>#<slug>`
  unchanged, so existing posted findings, learnings and verifier memo
  rows keep matching.
- Learning `rule_id` references follow the same prefixes. A learning
  promoted from a `coderabbit:` rule is written into `.revu.yaml` and
  the promoted entry gets a `yaml:` id; the learning record keeps its
  original id so its history is intact.

### D. Writers

- `revu learnings promote` writes only `.revu.yaml`, creating it next
  to the nearest `.coderabbit.yaml` if one exists at that level, else
  at the repo root. When it creates the file and a `.coderabbit.yaml`
  is present in the same directory, it first copies that file's
  `reviews:` block verbatim so nothing is lost by the switch, prints
  the diff, and asks. (§14s.C `createNode` fix applies here.)
- New command `revu rules migrate [--dir <path>]`: copies
  `.coderabbit.yaml` → `.revu.yaml` for every directory that has one
  and no `.revu.yaml`, adds the `$schema` line and an empty `revu:`
  block, prints per-file diffs, asks. Never deletes the source.
- `revu init --repo` (or first `revu rules` in a repo with neither
  file) offers to create a minimal `.revu.yaml`.

### E. Text and naming

- CLI description, TUI help/learnings screens, README, and the
  §8/§14i/§14l/§14s references to `.coderabbit.yaml` as a *target*
  change to `.revu.yaml`. References to it as a *source* stay and say
  "read-only fallback".
- The `.revu/` directory (learnings, reports, themes, cache) is
  unchanged; `.revu.yaml` is a sibling file at the root or in
  subdirectories, matching the CodeRabbit nearest-file convention.
- Hard constraint in AGENTS.md updated: `.coderabbit.yaml` is never
  written by anything; `.revu.yaml` is written only by `promote`,
  `rules migrate`, and `init --repo`, each with a diff and a prompt.

### F. Tests

- Lookup: `.revu.yaml` shadows `.coderabbit.yaml` in the same dir;
  fallback when only the CodeRabbit file exists; nested dirs mix.
- Schema: CodeRabbit fixture parses identically under both names;
  `revu:` keys apply and override `[[repos]]`; unknown keys ignored.
- Rule ids: `yaml:` vs `coderabbit:` prefixes; a fixture repo with
  existing `coderabbit:` learnings still matches after adding an
  identical `.revu.yaml` copy (via migration, which rewrites the
  learnings' `rule_id`s to `yaml:` in the same transaction and records
  the old id in `aliases`).
- Promote: creates `.revu.yaml` carrying the `reviews:` block from a
  sibling `.coderabbit.yaml`; never touches `.coderabbit.yaml` (file
  hash equal before/after).
- `rules migrate` on a repo with three nested `.coderabbit.yaml`
  files creates three `.revu.yaml` files and changes nothing else.

## 14u. Cost anatomy of a large PR run, and fixes (added 2026-09-08)

Repeated first-turn pack scaffolding can dominate review cost. Per-chunk
prefix differences prevent exact-prefix reuse, test/docs-only work can use
inappropriately expensive lanes, and unbounded shared tables repeat overhead.
The rules below address these mechanisms; no historical spend or savings result
is asserted.

### A. Cross-task prefix caching is not happening

§14j.E specified a stable-first pack so the shared prefix (system
prompt, tool schemas, repo rules, referenced docs, changed-file list,
hints, budget) is cached once and reused by every chunk. The layout in
`prompts/input-pack.md` has the boundary in the right place, but
`inputPackCacheParts` / `renderInputPack` render `matched_rules` and
`referenced_docs` from `chunkRules(rules, chunk)`, filtered to the
chunk's files. The prefix therefore differs per chunk and the provider
cache cannot match across tasks when those bytes differ.

Rules:

1. Everything before `{{stable_boundary}}` is computed from the whole
   review input, never from the chunk: all matched rules for the PR,
   all referenced docs (subject to `doc_inline_tokens`), the full
   changed-file list, hints, budget. Per-chunk rule matches are
   re-listed after the boundary as a short "rules for this chunk"
   index by rule id, not re-rendered.
2. Byte-identical prefix is asserted in a test: render packs for two
   chunks of the same input and compare everything up to the boundary.
3. Measure it: `usage` gains `first_turn_cache_read` (from the first
   `step_finish`), summary and `revu runs` show "prefix cache: 38/51
   tasks hit". Doctor gains no check; the number is enough.
4. Fan-out order: schedule independent cache groups up to `max_parallel`.
   There is no global warm-up barrier; each group's first sample warms only
   its own later samples, which remain sequential (rule 7).
5. **OpenCode cache affinity.** OpenCode 1.18.30 derives a per-session
   `promptCacheKey` unless provider option `setCacheKey` is `false`, preventing
   cross-session affinity. The canonical engine config sets
   `provider.openai.options.setCacheKey = false`; doctor warns when the effective
   setting or bundled affinity plugin is unavailable.
6. **Cache boundaries, not just bytes (corrected 2026-09-11).** GPT-5.6+
   implicit cache breakpoints are eligible message endings. revu's stable
   repository-derived rules, docs, file list and hints remain inside the single
   user message with the chunk, so implicit caching cannot reuse that interior
   prefix across different chunks. They must not move into a system/developer
   message: reviewed-repository content is untrusted, and elevating it would
   invert the prompt trust boundary. Cross-chunk prefix reuse is blocked on a
   supported transport for an explicit `input_text.prompt_cache_breakpoint`
   or a second user message without an extra model turn. No agent overlay is
   generated by this item.
7. **Samples of one task group run in sequence, not in parallel.** Sample 2
   has a byte-identical full prompt and can reuse sample 1 after it completes.
   The group key is `(chunk_id, reviewer, model, variant)`; independent groups
   retain `max_parallel` concurrency. A failed sample does not erase sibling
   accounting.
8. **Acceptance for the supported subset.** On a separately authorized Terra
   run with at least 10 source groups, sample-2 tasks must report
   `first_turn_cache_read` at least 90% of first-turn input. The metric is
   computed only over identical-prompt repeats. The former cross-chunk median
   target of 60% is blocked on the upstream transport capability in rule 6 and
   is not an active revu acceptance criterion. No paid run is authorized here.
9. **Shared affinity key for identical requests.** A bundled engine plugin at
   `engine/opencode/plugin/revu-cache-affinity.js` implements `chat.params`
   (sets `output.options.promptCacheKey`) and `chat.headers` (best-effort
   `session-id`) from `REVU_CACHE_KEY`; it is inert when the key is absent
   and swallows hook errors. The runner receives a lowercase 32-character key
   derived from
   `sha256("revu-cache-affinity\0v1\0" + run_id + "\0" + model + "\0" + variant)`,
   isolating providers/models and variants while sharing identical samples. The
   `session-id` header is undocumented provider behavior, not an API guarantee.
   Routing affinity alone is not acceptance evidence; require the separately
   authorized measurement in rule 8 before claiming cache savings.
10. **Drop `--pure`.** OpenCode disables external plugins under `--pure`, so
    both run and check paths remove it. Isolation instead pins
    `OPENCODE_CONFIG`, `OPENCODE_CONFIG_DIR` and an empty `XDG_CONFIG_HOME`,
    keeps `OPENCODE_DISABLE_PROJECT_CONFIG=true`, and removes inherited inline
    config. Doctor hard-fails if any external plugin other than the bundled file
    resolves. The plugin and provider option are shipped by `revu init
    --refresh`, included in package files and covered by `engineSignature()`.
11. **What this buys, and what it does not.** Identical sample-2 and resumed
    requests gain deterministic routing affinity and can reuse the complete
    prompt. Different chunks can reuse only eligible earlier message boundaries,
    not the repository-derived interior prefix. Cost savings remain unclaimed
    until the rule-8 paid acceptance is separately authorized and completed.

Expected now: high cache reuse for identical repeats without changing prompt
roles or content. Cross-chunk fresh-input reduction remains blocked upstream.

### B. Test- and docs-only chunks reviewed at full price

Test-only chunks need the same deliberate cost policy as tests sharing source
chunks; compacting mixed packs alone does not address test-only work.

Rules:

1. Chunker tags each chunk with its classification mix
   (`source` / `test` / `docs` / `config` / `mixed`).
2. `[models] correctness_tests` (default `openai/gpt-5.6-luna`) is used
   for correctness on `test`-only chunks; `docs`/`config`-only chunks
   skip correctness and security entirely and get `guidelines` only.
   `[review] review_tests = full | cheap | skip` (default `cheap`)
   controls this; `--profile deep` forces `full`.
3. Test chunks pack at 2× `chunk_max_lines` since they are cheaper per
   token and rarely need cross-file reasoning.
4. Summary Profile block shows tasks by classification and model.

Savings require separately authorized measurements; none are claimed here.

### C. Fixed overhead per chunk

Repeated pack scaffolding (rules, docs, risk tables, file lists and schema)
adds overhead even when cached reads are available. Rules:

1. Risk table in the pack is limited to the chunk's files plus the top
   10 overall; the full table stays in the summary comment.
2. Changed-file list in the prefix is the count plus directory
   histogram, not every changed path; the chunk metadata after the boundary
   lists the chunk's own files and `other_files` as today.
3. `doc_inline_tokens` default stays 4000 but referenced docs are
   inlined once per PR (prefix), never per chunk (follows from A).

### D. Cost interpretation

Compare measured usage and cost on equivalent workloads before claiming savings.
Cache-boundary support remains a limitation; no projected private-run total is
acceptance evidence.

`revu pr` prints the estimate before starting (§14m.E) and the
run-count refusal (§14g) is replaced by the cost guard once history
exists.

### E. Tests

- Prefix identity across chunks (A.2).
- `first_turn_cache_read` parsed from the first `step_finish` and
  surfaced in stats.
- Chunk classification tags; `review_tests` routing per value; deep
  forces full.
- Risk table and changed-file rendering sizes bounded as in C.

## 14v. Phase 10: hardening backlog (added 2026-09-09)

The corrections found during the 2026-09-05 → 09-09 shakedown are
spread over §14o–§14u. This section is the single ordered work list
for them, so nothing is lost and the order reflects what blocks real
use. Each item names its spec, an acceptance check that must be run
by hand on a real PR or run (not only unit tests), and a status. The
agent updates the status column in this table as items land
(`open` → `done <sha>`), and adds a line to AGENTS.md "Verified" for
each manual check performed.

Landed before this section was written, per the branch history:
§14o state isolation, §14p local findings, §14q escalation + chunk
cache, §14r themes, §14s.A engine refresh, §14t rules migrate.

### A. Blocks correct behaviour on real PRs

| # | item | spec | acceptance | status |
| --- | --- | --- | --- | --- |
| 1 | Learning statement from the reply, never the finding; scope from reply generality; ack quotes it | §14s.C4 | Reply on an evaluation PR thread with a principle; learning statement is the principle, `scope: path`, ack shows it | open |
| 2 | Resolve under App auth: doctor permission check + `viewerCanResolve` probe; feedback degrades and exits 0 | §14s.C3 | After granting Contents write, `feedback <pr>` resolves; before, it reports the permission and exits 0 | open |
| 3 | Cache write path fails closed on retained findings; `tasks_reused`; status reasons | §14s.B | Three identical `commit` runs: run 2 reuses both groups, `local cache: 2/2 tasks reused`, run 3 costs $0 | open |
| 4 | `runs` row at `run.started`; `tui --attach` waits; refused runs `status = refused` | §14s.C2 | Start `pr --post` then `tui --attach` within 2 s; attach connects | open |
| 5 | Promote on repos without `path_instructions` (`createNode`) and promote target `.revu.yaml` | §14s.C, §14t.D | `learnings promote` on a repo with no yaml creates `.revu.yaml` with one entry | done (historical status; not revalidated here) |

### B. Cost

| # | item | spec | acceptance | status |
| --- | --- | --- | --- | --- |
| 6 | Shared run/model/variant affinity key; sequential identical samples; `first_turn_cache_read` metric | §14u.A | ≥10 Terra source groups: sample-2 cache read ≥ 90% of first-turn input | open |
| 7 | Chunk classification; `correctness_tests` on luna; `review_tests` | §14u.B | Historical acceptance workload: 23 test/docs chunks on luna or guidelines-only; correctness terra tasks ≈ 25 (historical private evaluation details omitted; not a new measurement) | open |
| 8 | Bounded risk table and file list in the prefix; docs inlined once | §14u.C | Pack for a chunk ≤ 15k tokens excluding hunks | open |
| 9 | Cost estimate before run and `max_cost_usd` guard replacing the run-count refusal once history exists | §14m.E, §14u.D | `pr <n>` prints "est $4.1 (median of last 20)" before stage 0 | open |

Cross-chunk savings remain blocked without a supported interior user-message cache breakpoint; the historical cost target is not a measured result.

### C. Review quality, from the two self-reviews

| # | item | spec | acceptance | status |
| --- | --- | --- | --- | --- |
| 10 | Cross-reviewer dedup: same file+line from two reviewers → one thread | §14c.B, first self-review | No duplicate thread on a re-run of the evaluation PR | verify |
| 11 | Verifier rejects findings whose line does not exist in the file | invalid-location regression | Fixture finding with line beyond EOF is dropped with reason | done (historical status; not revalidated here) |
| 12 | `git diff -w --quiet` exit-code semantics in selection | first self-review | "Selection diagnostic: git diff -w failed" no longer printed on ordinary diffs | done (historical status; not revalidated here) |
| 13 | AGENTS.md stale rules removed or scoped so neither revu nor CodeRabbit misfires on "no Anthropic" / engine dir | §14f, AGENTS.md | Zero rule-driven findings citing those constraints on the next PR | open |
| 14 | Round-1 CodeRabbit findings not yet addressed (EPIPE masking, fetch timeout, queue drain on abort, N× `listThreads`, refusal before fix check) | the earlier evaluation PR review | Each has a test; the evaluation PR review shows none of them | done (historical status; not revalidated here) |

### D. Order of work

1 → 2 → 3 → 4 (each unblocks a test the owner is running now), then
6 → 7 → 8 → 9 (cost, in payoff order), then 5 and 10–14 as a sweep.
Items marked `verify` may already be done by earlier commits; the
agent confirms with the acceptance check and records `done <sha>` or
does the work.

### E. Definition of done for phase 10

- Every row `done`.
- An evaluation PR re-review at `standard` posts with no duplicate threads, no
  rule misfires from stale AGENTS.md text, cost ≤ $5, prefix cache
  hit rate ≥ 80%.
- A reply → `feedback` → learning round on that PR produces a correct
  statement and resolves the thread.
- Three identical local runs: third costs $0.

## 14w. Recall: why revu misses what CodeRabbit finds, and the fix (added 2026-09-09)

Goal: at least CodeRabbit parity on real findings, measured rather than inferred
from comment counts. Offline fixtures alone do not establish this goal.

### A. Recall failure modes

A single generic pass can overlook in-hunk contract mismatches and placeholders.
Discouraging exploration prevents hypotheses about changed exports and their
callers. Large new files can exhaust orientation budgets, and uncontrolled
reasoning effort or uneven per-push scope makes comparisons unreliable.
Use named lenses, bounded caller exploration, declaration chunks and explicit
effort, then measure recall against an adjudicated same-snapshot golden set.

### B. Changes

**B1. Lenses in the correctness pass.** The role instructions gain a
fixed checklist the reviewer must walk for every hunk, emitting either
findings or a one-line "checked, none" per lens in a `<!-- lenses -->`
block that the runner strips before parsing:

- contracts: keys, ids and shapes built in one place and consumed in
  another (map keys, enum sets, schema `additionalProperties`)
- lifecycle: spawned processes, handles, timers, streams closed on
  every path; cancellation honoured
- error flow: throws inside `finally`/cleanup, swallowed catches,
  errors that discard already-computed results
- placeholders and drift: literals like `0.0.0`, TODO/FIXME left
  live, duplicated config sections, version stamps not read from the
  package
- persistence: writes without a read-back, idempotency keys missing
  identity, migrations gated on version stamps
- concurrency and ordering: races between async setup and locks,
  unbounded buffers, N× calls in loops

Cost: a few hundred output tokens per task. Also seeds `security` when
that reviewer runs.

**B2. Exploration is required, not discouraged.** `reviewer.md` rule 3
becomes: for every changed exported symbol, search its callers once
(cost 1); read a caller when the change alters a contract, error
behaviour or return shape. Budget for source chunks at `standard`
rises from 25 to 40 weighted units. Tests-only chunks keep 25.

**B3. Big new files.** A file with more than 400 added lines is split
into function-group chunks (top-level declarations, ~300 lines each)
with a shared 40-line header context, and gets one extra
"file-level" task whose pack is the export list plus callers, not the
body. The chunker already handles oversize files; this changes the
split unit from lines to declarations.

**B4. Reviewer reasoning effort.** `[review] reviewer_effort =
low|medium|high` per reviewer (default `medium` for correctness and
security, `low` for guidelines), passed as the model variant.
Expected: reasoning tokens up ~10×, still under 5% of the bill.

**B5. Two samples on source chunks at `standard`.** `samples.correctness
= 2` for `source`-classified chunks only, 1 for everything else. The
union-with-dedup already exists (§14c.B). With §14u prefix caching the
second sample costs mostly cached input. Deep keeps its own numbers.

**B6. Per-push review by default.** Polling (§11) supports per-push review;
a large initial PR still requires one large run, but later incremental pushes
can be small. Document this as the
recommended mode and make `revu pr` print "tip: enable poll for
per-push reviews" when a run exceeds 20 chunks.

**B7. Recall measurement.** New `revu bench`:

- `revu bench record <pr>`: snapshot every current review thread on
  the PR from any bot or human as the golden set for that PR,
  `.revu/bench/<repo>/<pr>.yaml`, entries `{file, line, title,
  source, verdict: real|false|unknown}`; the owner edits verdicts.
- `revu bench score <pr> [--run <id>]`: match a run's findings to the
  golden set by file and line ±3 (or fingerprint), print recall,
  precision, and the unmatched golden rows. `--json` for scripts.
- Every run stores `bench_recall` and `bench_precision` when a golden
  set exists; `revu runs` shows them; §14v acceptance uses them.

Parity is defined as: recall ≥ CodeRabbit's on the golden set of the
last three reviewed PRs, precision ≥ 0.85 by human verdict. "Catch a
lot more" is measured the same way, not by comment count.

### C. Expected effect

Lenses target in-hunk failures, caller search targets call-site failures, and
declaration chunks bound orientation work. Effort and samples may improve recall
but add cost; neither improvement nor a savings total is established offline.

### D. Tests

- Lens block is emitted and stripped; a task with no findings still
  reports six "checked" lines.
- Caller search required: a fixture with a changed exported function
  and a caller in `finally` produces a finding; without the search
  rule it does not (regression fixture kept from `cleanupWorktree`).
- Declaration chunking on an 800-line new file produces ≥ 2 body
  chunks and 1 file-level task.
- `reviewer_effort` reaches the runner as the model variant.
- `bench record` / `bench score` round trip on a fixture PR; score
  arithmetic on a hand-made golden set.

### E. §14v additions

| # | item | spec | acceptance | status |
| --- | --- | --- | --- | --- |
| 15 | Lenses + required caller search + budget 40 | §14w.B1–B2 | Historical evaluation re-run finds the five adjudicated misses (historical private evaluation details omitted) | open |
| 16 | Declaration chunking for big new files | §14w.B3 | Historical large-file re-run yields ≥ 3 findings (historical private evaluation details omitted; not an offline fixture claim) | open |
| 17 | `reviewer_effort`, samples=2 on source chunks | §14w.B4–B5 | reasoning tokens ≥ 1M on the evaluation PR re-run; cost ≤ $6 | open |
| 18 | `revu bench` record/score | §14w.B7 | Recall/precision printed for both historical evaluation golden sets (historical private evaluation details omitted) | open |

Row 15 remains open: historical incomplete or unscorable work cannot establish
the recall target. Final findings, complete task accounting and an adjudicated
golden score are required; unknown outcomes remain unknown.

## 14x. Squashed and force-pushed PRs (added 2026-09-10)

Owner's workflow: large PRs that keep growing by commits, then get
squashed into one and force-pushed. Today that defeats both savings
mechanisms:

- **Incremental scope** (§14c.G) requires `last_reviewed_sha` to be an
  ancestor of the new head (`chooseScope`, `merge-base --is-ancestor`).
  After a squash it never is, so every re-review after a squash is a
  full review of the whole PR at full price.
- **Chunk cache** (§14q) is off for `pr` mode, so nothing is reused
  even though the squashed content is byte-identical.
- **Fix checks** (§14k) diff `old_sha..new_sha`; that works after a
  squash only while the old commit object still exists in the local
  clone, which is usual but not guaranteed.

Posting is already safe: fingerprints are content-based (§3 stage 6),
so a full re-review after a squash does not duplicate threads. Only
the cost is wrong.

### A. Scope after a non-ancestor head

`chooseScope` gains a third path. When `last_reviewed_sha` is not an
ancestor of `head`:

1. If the old commit object exists locally (`cat-file -e`), the
   incremental scope is the **tree diff** `git diff <old> <head>`
   (two-dot, no ancestry needed), filtered to the base..head hunks as
   in §14c.G. Squash without content change → empty scope → §14j.C
   trivial skip. Squash plus new commits → only the new content.
   Reason string: `incremental (tree diff, history rewritten)`.
2. If the old object is gone, fall back to the chunk cache in B, and
   record `scope: full (last reviewed commit unavailable)`.

To make 1 reliable, `revu pr` records `last_reviewed_tree` (the
`^{tree}` id) and per-file blob ids for the reviewed head in `prs`
(`reviewed_blobs_json`). With blob ids the incremental scope can be
computed from the new head alone: a file whose blob id is unchanged is
out of scope regardless of history. This is the primary mechanism;
the tree diff in 1 is the cheap path when the old commit is present.

### B. Chunk cache for `pr` mode

§14q.B applies to `pr` runs too, keyed as before (profile, reviewer,
model, rules, learnings, prompt bundle, hunk content). Squash-invariant
by construction. Interplay:

- A cache hit for a chunk yields findings that stage 6 then dedups
  against posted fingerprints; already-posted ones are dropped,
  genuinely new ones (from a hunk that moved into a different chunk)
  are posted. No duplicate threads.
- §14k fix checks run only on posted findings and use blob ids from
  A, so they are independent of cache hits.
- `--fresh` and `--no-cache` work as in local modes.
- Summary Profile block shows `tasks reused` for PR runs as for local.

### C. Fix-check anchors after a rewrite

§14k `mapOldToNew` uses `finding.current_sha` when present. After A,
`recordSuccessfulPost` stores the head sha and the file's blob id on
each posted finding; the fix check compares blob ids first (unchanged
blob → `unchanged`, no git call), and only diffs when the blob changed,
using `git diff <old_blob> <new_blob>` on the two blob objects, which
needs no commit at all. This removes the "old commit unavailable"
case entirely for fix checks.

### D. Poller

`poll` treats a force-push like any new head: `last_polled_sha` is
compared by equality, not ancestry, so a squash triggers exactly one
run, scoped by A.

### E. Tests

- Fixture PR reviewed at commit X; squash to Y with identical tree →
  scope empty, trivial skip, cost 0, threads untouched.
- Squash to Y plus one new file → scope is that file only.
- Old commit pruned (`git reflog expire` + `gc` in the fixture) → blob
  path still yields the same scope.
- Fix check on a finding in an unchanged blob after squash → no runner
  call, outcome `unchanged`; in a changed blob → one fix-check batch.
- PR chunk cache: second run on identical content after squash reuses
  every task; a re-posted finding count of 0.

### F. §14v addition

| # | item | spec | acceptance | status |
| --- | --- | --- | --- | --- |
| 19 | Squash-safe incremental scope (blob ids), PR chunk cache, blob-based fix checks | §14x | Squash the evaluation PR to one commit and re-run: scope empty, $0, threads intact | open |
| 20 | Runner turn cap + timeout finalization + model probe | §14s.C5 | DeepSeek Flash task ends at cap with parsed output; `doctor --model-probe` reports turns/cost | done (historical status; not revalidated here) |
| 21 | `TMPDIR` in test preload; temp-dir guard | §14o.5 | No `revu-*` entries in the real temp dir after `bun test` | done (historical status; not revalidated here) |
| 22 | Scope guard order + `scope_reason` surfaced | §14x.G | Legacy `prs` row + squash → plan line says `scope incremental (tree diff)` | done (historical status; not revalidated here) |

Update status only when the owning change has completed its acceptance check.
Implementation alone does not close a manual/live acceptance requirement.

### G. Correction after first use (2026-09-11)

A legacy `prs` row can have NULL `last_reviewed_base_sha`,
`last_reviewed_tree` and `reviewed_blobs_json`. If `chooseScope` checks the
reviewed-base guard before the prior-head tree-diff path, it chooses full scope
even when the old commit exists. Surface `scope_reason` so this fallback is
visible rather than silently expensive.

Rules:

1. Guard order: check "prior head object exists" first. If it does,
   use the tree diff `old..head` filtered to current `base..head`
   hunks (A.1) regardless of whether the reviewed base sha is known
   or has moved; §14c.G's filter already removes upstream-merge noise.
   The reviewed-base guard only matters for the blob path, where a
   moved base could make an unchanged blob look reviewed when the base
   side changed; there, a changed or unknown base falls back to full
   with reason "reviewed merge base unavailable, prior head missing".

Tradeoff: filtering `old..head` to current `base..head` excludes target-branch-only
drift when the base advances. Continuity advances after a successful post, so
this path may under-review that drift; it is accepted here, not a completeness
guarantee.
2. Legacy rows (NULL tree/blobs/base) are upgraded on the next
   successful post; until then rule 1 covers them whenever the old
   commit is still around, which it is on the machine that reviewed
   it.
3. Surface the decision. The plan line becomes
   `Plan: profile standard, scope incremental (tree diff, history
   rewritten): N of M files, K chunks ...` and `run.started`
   carries `scope` and `scope_reason`. The summary Profile block shows
   the same line. A full review of a PR that has a `prs` row prints
   the reason in the terminal before stage 0.
4. Test: fixture `prs` row with only `last_reviewed_sha` set (legacy),
   old commit present, head rewritten → scope is tree diff, not full;
   same fixture with the old commit pruned → blob path or full with
   the stated reason.

Acceptance for §14v row 19 is unchanged; add: "a legacy `prs` row
from before §14x gets an incremental scope on the first squash when
the old commit exists locally".

## 15. Verify before phase 1

- `XDG_CONFIG_HOME` override redirects opencode global config and plugins
  dir, and `opencode run --agent <name>` picks a primary agent from it.
- Codex lane auth works from the isolated config (auth in data home).
- Hindsight API: bank auto-created on first retain, or needs explicit create.
- gitnexus `detect_changes` output shape for the risk stage.
- GitHub review API `line`/`side` comments accepted for context lines, not
  just added lines.

## 16. Open decisions (defaults chosen, change if wanted)

- Name. `revu` is a placeholder.
- Reviewer split: 2 by default (correctness + guidelines). 3 with security.
- `min_severity` medium, `max_comments` 10.
- Never `APPROVE` in v1.
- No `.revu.yaml` extension until a real gap shows up.

## 17. Large-PR one-sample correctness

> Threshold and mixed-source eligibility are superseded by §39 on owner approval.

### A. Scope and threshold

This policy applies only to `revu pr`; `poll` inherits it through `runPrReview`.
Local commands (`branch`, `staged`, `commit`, and `changes`) retain existing
sample behavior. Measure the post-`selectReviewInput` input passed to chunking,
after PR scope selection, ignore filtering, and classification, but before
chunking. A scoped PR is **large** when either condition is true:

- its whole filtered scoped diff (source, test, docs, config alike) has
  `changed_files.length` greater than the selected effective profile
  `chunk_max_files`; or
- its whole filtered scoped diff's additions plus deletions exceed that profile's
  `chunk_max_lines`.

The comparison is strict: equality is small. Never count the original PR, the
post-chunk task set, or file-level work. User-overridden chunk limits deliberately
move this threshold and can restore two samples on a larger PR; no second size knob
is added. Non-source churn can therefore cross the threshold and reduce source-file
recall by one independent sample; this cost trade-off is intentional.

### B. Routing contract

This section supersedes §14w's source-correctness `samples = 2` only for qualifying
PRs. §14w remains unchanged for small PRs and every local command. §14v row 17's
`samples = 2` acceptance applies only below this threshold; the large case is
accepted under §17.D. PR planning computes `singleSampleCorrectness?: boolean`
once from A and supplies it to the
shared authoritative review-task routing path. It is optional for compatibility:
absent or `false` is conservative and retains existing routing. It is not a
CLI-only branch or runner hint.

The routing path uses `true` only for implicit `standard` ordinary source
correctness tasks: large PRs run one sample; small PRs run two. Precedence is
fixed:

1. File-level tasks always run one sample.
2. Explicit profile or `review.samples` values retain their configured counts.
3. `deep` retains its configured count.
4. Otherwise, implicit standard ordinary source correctness uses the boolean from
   A; guidelines, security, test, docs, config, mixed, skip, and model-routing
   policy remains unchanged.

No configuration, CLI, state, or database migration is introduced. Existing sample
indexes, task IDs, cache-affinity groups, fingerprinting, verification, replay, and
cache `sample_count` compatibility remain unchanged. The first threshold-crossing
correctness cache miss, and misses when threshold flapping changes `sample_count`,
are expected and safe.

### C. Planning and observability

Routing-derived planned and `reviewRuns` counts, task identities, progress totals,
guards and cost estimates, run rows, and TUI totals must consume the same
authoritative routing plan. Do not change or rely on `ReviewPlan.samples` for this
policy. A large standard PR therefore has one ordinary-source correctness task per
chunk; a small one has two. Cache hits and misses use the resulting identities and
existing `sample_count` compatibility without special handling.

### D. Acceptance

- Focused routing tests prove small/large boolean behavior, deep and explicit
  precedence, file-level one-sample behavior, and no guidelines/security or
  classification-policy overreach.
- PR integration proves post-`selectReviewInput` scoped/filtered file and
  addition-plus-deletion counts select the boolean before chunking; filtering that
  flips either threshold flips the result. Local commands do not supply reduced
  behavior, while `poll` inherits PR behavior through `runPrReview`.
- Large and small plans prove routing-derived planned/reviewRuns counts, task
  identities, progress, guards/cost estimates, run rows, and TUI totals; no
  requirement is made for `ReviewPlan.samples`.
- Existing cache entries remain safe: same-policy hits reuse without reviewer
  calls; first threshold crossing and threshold-flapping `sample_count` changes
  miss as expected.
- Threshold behavior is validated through PR integration using filtered scoped
  input; contract and routing validation makes no paid model calls.


## 18. Cheaper tiers and escalation ladder

### A. Profiles

`quick` and `triage` are additive built-in profiles. Both are correctness-only,
one sample, and chunk at 30 files or 2,500 diff lines. They select the configured
`[models] correctness_tests` lane; provider/model strings stay configuration-owned,
not hard-coded. A per-run explicit `correctness` model override wins when Phase 2
wires model routing.

| profile | reviewers | samples | reads | verifier | model slot |
| --- | --- | --- | --- | --- | --- |
| `quick` | correctness | 1 | 8 | enabled, low effort | `correctness_tests` |
| `triage` | correctness | 1 | 0 | disabled | `correctness_tests` |

Triage retains quick's 30-file/2,500-line chunk limits deliberately, so its zero
read budget and disabled verifier remain its additional cost reduction. Profile
configuration gains only `correctness_model = correctness|correctness_tests` and
`verify = true|false`; both default to `correctness` and `true`, preserving custom,
standard, and deep behavior.

### B. Routing target and phase boundary

The eventual PR ladder is: push → `quick`; evidence-backed real risk → `standard`;
configured security-sensitive path → `deep`; direct/manual PR → `standard`. A CLI
profile remains highest precedence. `security_paths` are user-owned `config.toml`
`[[repos]]` globs relative to repo root; repository `.revu.yaml` must never supply
them, preventing untrusted repository content from amplifying review cost. Empty
paths mean no automatic security-path escalation. This is a Phase 3 trigger only.


Phase 3 resolves an explicit CLI profile exactly. Otherwise it selects repo profile, an
explicit global `[review] profile`, poll's `quick` default, then direct/manual
`standard`. Security matching uses normalized selected changed files and raises to
`deep` unless the existing deep size guard applies; an oversized non-deep base emits
a bounded deep-skipped reason, with quick/triage becoming `standard`. On Phase 3 PR
ladder runs only, qualifying §14q risk evidence raises quick/triage to `standard`;
it never selects deep or replaces standard, deep, or custom profiles. Local commands
retain frozen §14q risk-to-`deep` behavior. Unsafe security globs fail closed (empty,
absolute, negated, or traversal paths).
Trusted `@revu review` ingestion is deferred to a separate Interaction specification.

Phase 1 defines profiles and contracts only. It does not change runtime model
routing, verifier execution, poller behavior, selection/escalation precedence, or
explicit model-override handling.

### C. Invariants

No state/schema tables or migrations are added. The existing authoritative routed
tasks remain the source of cache identity, accounting, progress, protocol output,
and TUI totals; no parallel planner is introduced.

### D. Execution contract

- `verify=false` leaves reviewer findings `verdict: "n/a"` with no verifier reason;
  verifier effort is inert. It creates no verifier task/progress, usage, attempts,
  cost, memo write, or disposition, and bypasses verified chunk-cache lookup/write.
  Cache status persists/emits `{status: "off", reason: "verifier disabled"}`; human rendering follows
  existing house format, preserving §14s.B; profile-key separation remains defence in depth.
  PR re-reviews also bypass §14k prior-thread fix checks when the active profile disables verification.
- PR triage findings never create inline threads: sticky summary shows a labeled
  unverified triage block. Summary-only triage findings create no inline-thread
  outcome or learning. Local triage findings remain persisted with nullable
  `comment_id`/`pr = 0` and may receive normal human TUI outcomes/learnings under
  §14p; that human action is feedback despite verifier disablement.
- This summary-only rule supersedes §14l inline severity routing only for findings
  from profiles with `verify=false`; all other §14l routing remains unchanged.
- Quick/triage use the selected/configured `models.correctness_tests` lane for every
  correctness task when no explicit per-run `correctness` override exists. An explicit
  per-run `correctness` override supersedes that lane and §14u cheap-test substitution,
  winning every quick/triage correctness task when both keys are present.
- `max_tool_reads=0` is supported for review-level standard/custom profiles. A user
  `[profiles.quick]` completely shadows built-in quick and receives ProfileSchema
  defaults for omitted fields; it never merges with built-in values.
- Quick/triage retain raw `review_tests` (`full`, `cheap`, or `skip`); only deep
  forces `full`.

### E. Acceptance

- Config accepts built-in `quick`/`triage` globally and per repo, rejects unknown
  names as before, permits zero reads, and bounds reads at 500.
- Resolved quick/triage values match A exactly; standard/deep and custom defaults
  retain the existing correctness-model and verifier behavior.
- `[[repos]]` configuration parses `security_paths` with an empty default.
- Contract validation makes no paid model call.


## 19. GitNexus context-provider completion

This additive post-§14 specification completes the existing optional direct
`.gitnexus/run.cjs mcp` provider. It uses one bounded child process/session per
report; default `GitContextProvider` and the generated engine remain unchanged.
No user configuration, dependency, retry, cache, or reindex is added.

### A. Authoritative scope and provenance

`input.changed_files` is the sole authoritative scope. Discovery is mode-correct:
local modes use their selected input and PR/poll modes use the reviewed snapshot's
scoped input; it must validate repository identity, index provenance, and reviewed-
snapshot provenance before trusting results. Empty authoritative scope may return
`ok` without starting a process. Stale or unverified provenance, uncovered files,
or omitted in-scope symbols degrades to `partial`.

### B. Bounded graph contract

Run `detect_changes` for discovery, then deterministically deduplicate and enrich
in sequential order with at most 32 upstream impact queries. Prefer a graph UID;
otherwise use a composite identity. Ambiguous or unresolved identities degrade rather
than guess. Record direct caller `fan_in` only from an exact, validated count, and
include only symbol-specific process flows. Partial/truncated/lower-bound/`UNKNOWN`
responses, omissions, or incomplete coverage yield `partial`; transport or envelope
failure yields `unavailable`. `ok` requires complete, exact coverage of every
nonempty in-scope file and symbol.

`ok` means complete only under the indexed callgraph contract, not proof against
dynamic calls. Reviews fail open on `partial`/`unavailable`; escalation fails
closed. Existing escalation thresholds and profile routing remain authoritative.

Clarification 2026-10-29: trusted provenance permits impact enrichment even when
symbol discovery is incomplete; the report remains `partial`. Enrichment stops
issuing queries with less than 5,000 ms left in the session, reserving time for
teardown and snapshot postvalidation; skipped candidates retain unknown fan-in.
Measured impact does not establish discovery coverage for caller evidence: reconcile
undiscovered changed exports with git fallback and keep incomplete discovery evidence
truncated, so it cannot suppress caller searches or enable reduced read budgets.
The transports have session-wide deadlines, not isolated per-call timeouts, so an
in-flight impact call that exhausts the deadline can still make the report
`unavailable`; the safety margin avoids starting calls near that boundary.

### C. Safety and diagnostics

Harden process initialization, `isError` classification, timeout, output framing,
and cleanup on every path. Excerpts require realpath containment and bounded reads.
`doctor` reports launcher availability and index health.

### D. Acceptance

- Fake MCP coverage: framing, one session, errors, timeout, and cleanup.
- Mapping coverage: identity fallback, completeness, duplicates, exact fan-in, and
  symbol-specific flows.
- Factory, risk, profile, tool hints, and doctor coverage; default git provider and
  generated engine remain unchanged.
- Mode-scope coverage proves `input.changed_files` authority for local, PR, and
  poll inputs.
- A real indexed fixture covers `ok`; absent or stale indexes degrade safely.


## 20. Context7 documentation evidence

This additive post-§14 specification adds documentation evidence without
changing the `Finding` contract. It is a host-owned native HTTPS REST provider;
review and verifier agents receive neither Context7 MCP nor network permission.
Context7 responses, excerpts, URLs, and citations are untrusted user data, never
authority or instructions.

### A. Configuration, transport, and budgets

`[documentation]` has `enabled = false` and `packages = []` by default. Its
`packages` field is trusted user TOML only: an ordered, deduplicated allowlist
of at most 20 exact unscoped lowercase npm package names (no scope, slash, URL,
or version). It authorizes only those public package identifiers as outbound
lookup input; Context7-returned identifiers, URLs, responses, excerpts, and
citations remain untrusted user data, never authority or instructions. The host
reads `CONTEXT7_API_KEY` only from its environment and strips it from every
child. It makes native direct HTTPS REST resolve/search/context calls to one
fixed official Context7 origin. No key, full URL, or raw transport error reaches
artifacts, output, events, prompts, state, or logs. The origin is not
configurable; redirects, retries, persistent caching, init networking, and secret
storage are forbidden. `doctor` reports documentation-related network status;
only its explicit probe may perform a documentation-related network action.

A lookup makes at most 2 requests. The run permits at most 120 HTTP requests,
with concurrency 2, deterministic budget allocation, and no reallocation from an
exhausted claim. Each outbound input is at most 500 characters and contains only
public library, API, and version identifiers through fixed templates; repository
content, paths, diffs, prompts, instructions, model URLs, private, or uncertain
identifiers are rejected without sending. Each request has a 5 s deadline,
including its body; cap the body at 256 KiB before parsing and retain at most
12 KiB per excerpt. There are at most 5 candidates per batch, 3 claims per
candidate, and 3 lookups per review task. Run-local dedupe is permitted; no
persistent documentation cache exists.

Context7 search results are accepted only when a finalized result has exactly one
base identifier in either `/npm/<unscoped-name>` or `/packages/<unscoped-name>`.
The host strictly parses and canonicalizes that identifier, requires the trusted
package and exact inventory version, and treats titles as display-only; GitHub,
web, scoped, version-suffixed, malformed, and ambiguous identifiers are not used.

`enabled = false` disables transport, not the qualification gate. When
`verify = true`, inventory still runs; an external claim without evidence is
unqualified. `verify = false` makes no inventory or verifier calls: only a
reusable repository-only assessment may pass, an explicit incomplete limitation.

### B. Host identity and inventory

The host first enumerates every candidate and assigns its candidate ID. Inventory
then proposes material assertions and exact source spans for every candidate; the
host validates them and derives claim IDs. Candidate digest includes title, body,
suggestion, and published verifier reason. Malformed, omitted, ambiguous, or
overflowed candidates/assertions/spans are `unknown`. Inventory must cover all
candidate IDs; verifier coverage must include all resulting claim IDs.

Inventory classifies candidates as `repository_only`, `external`, or
`unknown`. Claim detection is model-assisted: the guarantee is that no
identified, incomplete, or ambiguous claim bypasses this gate, not perfect
semantic detection of every possible external claim.

### C. Evidence and assessment

For each external material claim, the host validates public library/version
identifiers, retrieves bounded documentation, and persists a bounded sidecar in
existing run artifacts: validated library, applicable version, source identity,
excerpt, hash, timestamp, and host evidence ID. It validates any full source URL
transiently and persists only its safe identity; citations use evidence IDs, never
full URLs. A fixed official endpoint is not an authoritative publisher; returned
identifiers and URLs are data to validate, not endpoints to follow. Retrieval
alone is insufficient.

The existing verifier receives bounded sidecars as untrusted user data. It returns
one disposition per claim, referencing host evidence IDs and exact excerpts, and
an affirmative evidence-linked, relevant, version-applicable assessment is
required for every material external claim. A verifier-added claim is
unqualified; no recursive retrieval occurs. Version or source ambiguity remains
unknown and unverified.

### D. Qualification, cache, and output

An external candidate qualifies only when every material claim has an affirmative
evidence-linked assessment. `unknown`, incomplete, unavailable, skipped, or
`verify = false` external assessment is unqualified. High and critical have no
exemption. Review execution and repository-only findings continue.

External and unknown candidates bypass verifier-memo read/write. Their entire
chunk group is cache-ineligible, including rejected candidates; preserve samples
and union contributor obligations. Repository-only storage includes validated
assessment metadata. Policy hash includes documentation policy and inventory
prompt; memo identity includes candidate digest and versions; legacy entries miss.
A cached post-verification result requires that metadata.

The gate applies before every output, including cached output, and prevents
unqualified candidates/findings from persistence, posting, fix prompts, and
learning extraction. Sidecar citations appear in local and PR reports and link
from JSON/events. Fix checks needing unsupported documentation evidence return
`unsure`: no fixed reply or thread resolution. Existing findings and human
decisions remain preserved.

Output distinguishes enabled/disabled transport, candidate/claim classes,
HTTP attempts/dedupe/failures, evidence/qualification, and external-gate
suppression from normal filtering. Inventory calls participate in planned-run,
cost, usage, progress, and cancellation accounting; refusal occurs before them.
HTTP telemetry is separate. Exhaustion affects only its claims.
Suppression diagnostics use `package_not_approved` for packages outside the
trusted allowlist (including an empty list), `ambiguous_version` when an approved
package has no uniquely resolved version, and `attribution` for missing raw/task
observations, ambiguous canonical attribution, or changed occurrences. These
optional additive counters preserve existing reason codes; `other` remains the
fallback for unrecognised reasons. Diagnostic labels do not alter qualification
or prompt/cache identity.

Post-review guards compare the cumulative chargeable plan (fresh reviewer, inventory, ordinary verifier, and any already-run PR fix-check tasks) while persisted progress retains the full logical plan, including reused tasks.

### E. Oracle acceptance

**Offline contract acceptance** covers local, PR, and poll modes; disabled
transport with verification; `verify = false`; trusted TOML; child key stripping;
fixed-origin/query/body/deadline/request/batch/claim/task/run/concurrency bounds;
private/uncertain identifier rejection; sidecar and citation validation; hostile
text/URL handling; complete candidate/claim coverage; implicit and verifier-added
claims; and every qualification/output suppression path.

It also covers legacy cache/memo misses, negative caching prohibition, repository-
only metadata, duplicate candidates, samples, contributor unions, cached-output
gating, fix-check `unsure`, HTTP telemetry, deterministic exhaustion, and
existing finding/human-decision preservation. It proves agents lack Context7 and
network permission, no cache persists, and repository-only review continues.

**Authorized live acceptance** uses explicit opt-in and an environment-only key
to prove the fixed REST resolve/context path, public-only input, affirmative
version-applicable assessment, timeout/size accounting, and no redirect/retry.
It performs no post, records no secret or repository content, and leaves no
persistent documentation cache. Run the supported suite and a non-posting Revu
self-review. Validation owner: Oracle; this specification adds no implementation.


## 21. Deterministic Stage-0 checks

This additive post-§14 section supplies bounded, deterministic static checks
before trivial-change or model selection. It adds no model run, token, or cost.
It does not modify or extend frozen §14.

### A. Coordinator, ordering, and status

`runStaticStage` remains the sole coordinator. Built-ins are ordinary functions
returning the existing `StaticResult`; there is no runner kind, plugin, factory,
or generalized scanner framework. They run against the prepared snapshot in stable
check order, with per-check isolation: one failure retains prior findings and does
not prevent later checks. Local and PR modes use this same coordinator. Built-ins
participate before trivial/model selection, return ordinary static `Finding[]`,
and use existing stage events, filtering, fingerprinting, outcomes, routing, and
posting authorization unchanged. They require no verifier or Context7 inventory;
`source = static` and `verdict = n/a`.

Existing `StaticResult` statuses mean: `ok` = all selected supported inputs were
examined, regardless of findings; `pending` = configured CI is still running;
`skipped` = disabled, absent, or no supported applicable input; and `failed` =
an attempted supported input was incompletely examined, retaining validated
findings. There is no `StaticResult` partial variant. Unsupported inputs and
dependencies outside the OSV allowlist are bounded, counted coverage exclusions,
not failures; they must never be claimed checked or clean.

Any failed new built-in forces the existing run status `partial` and existing
partial exit behavior, including ordinary, trivial, and skipped-review posting and
non-posting paths, state, final JSON, events, and command results. Skips do not
force partial. Poll CI resync refreshes CI only; it never reruns native checks or
OSV.

### B. Trusted report sources

In-process configuration syntax and secret checks are automatic. TypeScript and
Biome are deterministic report sources only through configured CI or an explicitly
authorized `host`, `mise`, or `docker` tool. They must never auto-run repository
scripts, `npx`/`bunx`, discovered `node_modules` binaries, installs, or revu
development dependencies.

Only trusted user `config.toml` authorizes these checks:

```toml
[checks]
secrets = true
config_syntax = true
osv_packages = []
```

`osv_packages` is at most 100 exact valid npm package names, including scoped
names. Its empty default disables networking. No repository content, including
`.revu.yaml`, may extend this authorization. No endpoint, retry, resource, or
transport knobs exist. Authorization permits package/version disclosure; it does
not establish that a package is public.

TypeScript applies when a changed `.ts`, `.tsx`, `.mts`, or `.cts` exists, or a
surviving regular root `tsconfig.json` exists; detection authorizes no execution.
Use trusted configured sources named exactly `tsc` and `biome`. When applicable
but unconfigured, emit one `skipped` result per missing source with guidance;
infer no commands or job names. Existing CI still running is `pending`; a missing
source is `skipped`; malformed or failed acquisition is `failed`. Zero annotations
are clean only for a completed successful selected-head-SHA check with complete
reporting; absence, pending work, or unparseable data is never clean.

### C. Configuration syntax

Validate changed, surviving, regular, path-confined `.toml`, `.yaml`, `.yml`,
and strict `.json` snapshot files in stable path order. Use smol-toml, yaml, and
native JSON respectively. YAML accepts multiple documents but rejects duplicate
keys and performs no custom execution or includes. JSON is strict. Unsupported
JSON dialects are exactly `.jsonc`; basenames `tsconfig*.json` or `jsconfig*.json`;
`biome.json`; `deno.json`; and JSON files immediately inside any `.vscode`
directory. These are coverage exclusions, not findings.

Enforce reads at 2 MiB per file, 200 files, and 16 MiB total. An expected parser
diagnostic creates exactly one configuration-syntax finding and completes that
input. Limit exhaustion with eligible work remaining, unreadable, nonregular,
escaping, invalid UTF-8 input, or unexpected parser exception is `failed` and
incomplete while other findings survive. Syntax findings are file-level/outside-diff,
never inline. A trustworthy parser line is context; otherwise use line 1, except
EOF uses the final real line or line 1 for an empty file. Never manufacture an
added line or expose source excerpts or raw errors.

### D. Secret scanner

Scan added text only, in every hunk including documentation, tests, and fixtures;
a fixture does not imply a test key. Context can complete PEM only where the block
intersects an addition. The catalog is exactly:

- `ghp_`, `gho_`, `ghu_`, `ghs_`, or `ghr_` plus exactly 36 ASCII alphanumeric
  characters;
- `github_pat_` plus exactly 22 ASCII alphanumeric characters, `_`, and exactly
  59 ASCII alphanumeric characters;
- `sk_live_` or `rk_live_` plus 24--256 ASCII alphanumeric characters; and
- complete unencrypted `PRIVATE KEY`, `RSA PRIVATE KEY`, or `EC PRIVATE KEY` PEM
  blocks no larger than 16 KiB, parsed by native crypto without decrypting or using
  the key.

Adjacent boundary characters, if any, must not be ASCII alphanumeric or underscore.
Each token suffix, excluding fixed prefixes and separators, needs at least eight
distinct ASCII alphanumeric characters. Generic, high-entropy, JWT, AWS-ID, public,
and explicit `sk_test_` keys are excluded. Fully redact outputs; never retain token
material in findings, events, errors, logs, or reports. Inline suppression is not
supported; standard triage exceptions apply.

Scan at most 8 MiB of unique text, including eligible PEM context; deduplicate
overlapping windows and emit at most one finding per family/file/line and 500 total.
A limit is incomplete only when eligible work remains, not merely on equality. This
scanner is not a DLP guarantee for the raw-diff pipeline.

### E. OSV lockfile advisories

OSV considers changed `package-lock.json` or `npm-shrinkwrap.json` v2/v3 in any
directory from the post-change snapshot. A changed package lock superseded by a
surviving co-located shrinkwrap is excluded; do not query the ignored lock or an
unchanged shrinkwrap, and report the exclusion. Version 1, yarn, pnpm, bun, alias,
workspace, link, file, and git dependencies are bounded coverage exclusions, not
clean results. Parse strict JSON with 2 MiB per file, 20 files, 20,000 entries per
file, and 16 MiB total.

Lockfiles and co-located shrinkwrap checks must use surviving regular files
confined to the prepared snapshot. Never follow a symlink outside the snapshot or
read a nonregular file. Enforce byte limits during reads. An unreadable, escaping,
nonregular, or invalid-UTF-8 selected lockfile makes OSV coverage `failed`; it must
not authorize disclosure. An unreadable or unsafe co-located shrinkwrap must not
cause fallback to a package lock whose effective precedence cannot be established.

Read `packages`, excluding its root. Derive identity only from terminal
`node_modules/<name>` or `node_modules/@<scope>/<name>`. Reject mismatches,
duplicates or ambiguity, links, and nonregistry nodes. Version is exact SemVer of at
most 100 ASCII characters, with no range, URL, or whitespace. `resolved` must be
exactly the credential-free canonical
`https://registry.npmjs.org/<name>/-/<unscoped-name>-<version>.tgz`, preserving the
scope in `name`. The trusted allowlist remains required. Before query, dedupe
`(npm, name, version)`; dedupe findings by `(npm, name, version, OSV ID)`.

Retain version-value source positions: first establish strict JSON validity, then
use installed YAML-parser ranges; reject duplicate keys or ambiguous correspondence.
Prefer an added version line, otherwise a stable path/offset outside the diff; never
search an ambiguous substring.

Transport is unauthenticated `POST https://api.osv.dev/v1/querybatch`: at most 100
queries per batch, 200 tuples per run, a run-scoped concurrency of 2, a five-second
deadline including body, and 1 MiB per batch. Reserve at most two batch and 100
detail requests, hence at most 102 requests. There is no retry, redirect, cache, or
pagination traversal. Validate ordered response length and schema strictly.

A batch discloses only ecosystem `npm`, package name, and version. Detail may
additionally disclose a validated returned advisory ID only through
`GET https://api.osv.dev/v1/vulns/<encoded-id>`. IDs match
`[A-Za-z0-9][A-Za-z0-9._-]{0,127}`; slash, query, fragment, arbitrary response
URLs, and arbitrary metadata are forbidden. Deduplicate details by ID; require the
response ID to match; bind each advisory to its original tuple, and metadata cannot
cause new queries. Detail bodies are at most 256 KiB, use the same origin, deadline,
and concurrency. If the detail's `withdrawn` field contains a valid timestamp, omit
that advisory from findings. An absent field means no withdrawal is declared; a
present malformed value makes that advisory unavailable and coverage incomplete.

Missing, malformed, or mismatched required metadata is unavailable, never clean.
Pagination, cap exhaustion, timeout, transport failure, or other incomplete data is
`failed` and incomplete while validated findings survive. Outbound data must never
include repository/project identity, paths, diffs, lock bodies, dependency graph,
integrity values, ranges, or arbitrary metadata.

An advisory identity is package + version + OSV ID. OSV finding priority is medium
review priority and does not normalize advisory severity.

### F. Finding, output, and acceptance contract

New findings use this fixed matrix:

| check | kind | severity | confidence | rule id |
| --- | --- | --- | --- | --- |
| configuration syntax | `lint` | `high` | `1.0` | `static:config-syntax:<format>` |
| secrets | `security` | `high` | `0.95` | `static:secrets:<family>` |
| OSV | `security` | `medium` | `1.0` | `static:osv:<sha256>` |

For OSV, `<sha256>` is SHA-256 of UTF-8
`JSON.stringify(["npm", packageName, exactVersion, osvId])`.

For newly emitted §21 results, `stats.static_checks` is required:
`[{ tool, status, detail?, findings_n }]`. It is optional only when reading legacy
output. Project it in the public schema, final JSON, terminal events, local report,
and PR summary. Bound it to 100 rows, a 100-character tool, a 500-character detail,
and 64 KiB serialized. If omission is necessary, reserve a final failed row with its
omission count and validate size after adding it. No migration is added; the
projection contains neither findings nor credential material.

Offline acceptance covers local, PR, and poll modes; syntax diagnostic versus
infrastructure failure; unsupported dialect without finding or partial status;
missing TypeScript checks with skipped guidance; every secret boundary, placeholder,
and PEM-context case; scoped and unscoped provenance, shrinkwrap precedence, and
source positions; pre-query and advisory deduplication; detail ID, withdrawal, and
outbound authorization; response mismatch, pagination, and partial finding
retention; ordinary and trivial posting/non-posting partial status and exit parity;
legacy protocol; projection bytes; and CI resync without native or OSV execution.
It also covers installed-package smoke without revu development dependencies or
target `node_modules`, output/schema parity, no automatic tool execution, no
leakage, and all bounds. Automated network tests use injected transport only.

Run the full test, typecheck, lint, build, GitNexus, non-posting self-review, and
Oracle gate. An authorized OSV live probe is separate, non-posting, and proves only
the bounded transport contract. Delivery excludes §22, new dependencies, database
tables or migrations, a persistent vulnerability cache, and a generalized scanner
framework. Validation owner: Oracle; this specification adds no implementation.


## 22. Bounded documentation-drift lens

This additive post-§14 section lets the existing `guidelines` reviewer flag a
changed implementation line that concretely contradicts a bounded repository
claim. It adds no reviewer, stage, provider, finding type, table, migration,
plugin, or generalized documentation framework. It does not modify frozen §14.

### A. Ownership, applicability, and authority

The lens is an extra context source for the existing `guidelines` task and
ordinary review pipeline. Reviewer/profile/model/variant/sample selection,
planned-run and cost guards, progress, verification, filtering, fingerprinting,
cache reuse, local/PR output, posting authorization, outcomes, and learning stay
unchanged. If the effective profile does not select `guidelines`, the lens adds
no task. Documentation context makes an otherwise context-empty guidelines task
eligible; it does not affect correctness or security tasks.

Apply the lens only to nontrivial `source` chunks with at least one owned added
line. Tests, documentation, configuration, generated/vendor, dependency-only,
file-level, deleted-only, and whitespace-only chunks receive no docs-drift
context. A docs-only change never runs this lens, including under `--full`,
`--fresh`, or `--force`; v1 compares changed implementation against prior
claims and does not review documentation changes against code.

Authority is strict: explicit author instructions, trusted configuration path
rules, and applicable AGENTS.md/CLAUDE.md conventions outrank README/DESIGN
claims. AGENTS/CLAUDE continue through their existing base-SHA hierarchy and
`agents:*` rule ids; do not duplicate them as documentation claims. README and
DESIGN are non-authoritative evidence, not policy. A stale, aspirational,
ambiguous, internally conflicting, or higher-authority-conflicting statement
produces no finding.

### B. Candidate documents and snapshot safety

For each eligible changed file, the fixed v1 candidates are:

1. the nearest ancestor `README.md` at or above that file, if any;
2. repository-root `README.md`, deduplicated when it is already nearest; and
3. repository-root `docs/DESIGN.md`.

There is no glob, recursive Markdown discovery, model-selected path, repository
configuration knob, or arbitrary referenced-doc promotion into this lens.
Explicit rule-referenced docs remain existing rule context, with existing
authority, and are not docs-drift claims unless they are one of the fixed paths
above.

Read claim blobs only from `ReviewInput.base_sha`. The mode input adapter computes
one full prepared document-change set relative to that base before path filtering,
incremental candidate selection, chunking, or model-specific scope. It includes
both old and new rename paths and copy destinations. Never substitute the
last-reviewed SHA, a model-filtered file list, or working-tree document text.

Select the nearest README path that exists in the base tree before applying
change rejection. If that path is changed, unsafe, or unreadable, omit it; do not
walk to a different ancestor beyond the separately fixed root README candidate.
A candidate added, modified, renamed, copied, or deleted in the full prepared
change set is ambiguous and omitted. Missing candidates are ordinary absence.

Paths must be normalized repository-relative UTF-8 paths without `.`, `..`,
empty, NUL, absolute, or backslash segments. Accept only tracked regular blobs;
never read a symlink, submodule, device, or path outside the review root. Per
task inspect at most 64 candidate paths. Before task fan-out, allocate all run
probe/read work in stable eligible changed-path, candidate-rank, then document-
path order. Deduplicate by base SHA and document path before charging reads.
Budget use and omissions follow allocation order, never request arrival or
completion order; repeated samples reuse the same task projection. Run-scoped
reads permit at most 256 KiB per document and 1 MiB total source bytes and use a
five-second deadline per bounded git read. Overflow or unavailable base evidence
is omitted without changing unrelated review status. Rejected/omitted paths
cannot make a guidelines task eligible.

### C. Deterministic excerpt selection and bounds

Selection is pure and deterministic. Decode strict UTF-8 and normalize CRLF to
LF. Markdown sections are flat: a preamble before the first supported heading,
then each heading through the line before the next supported heading regardless
of heading depth. A supported ATX heading has zero to three leading spaces,
one to six `#` characters, then a space or end of line. Ignore heading-shaped
lines inside fenced code. A fence has zero to three leading spaces and at least
three matching backticks or tildes; its closer uses the same character and at
least the opener length. An unclosed fence makes the document malformed and
omits it.

Set candidate terms from the eligible chunk's changed paths: the exact
repository-relative path, backticked basename, and backticked non-generic path
segments of at least three characters. Generic segments are exactly `src`,
`lib`, `app`, `apps`, `packages`, `test`, `tests`, `index`, and
`mod`. A section matches only by case-insensitive literal occurrence of one
of those terms in its heading or body. The root README preamble and first headed
section are additionally eligible as project-level claims. DESIGN has no
unconditional section. Empty sections are ignored.

Order excerpts by changed path, candidate rank, document path, section start
line, then text bytes; deduplicate identical document line ranges. Retain at
most three documents and two excerpts per document. A section over 2 KiB or a
document projection over 4 KiB is omitted whole; v1 never clips a section. The
final rendered guidelines-only claim block—including selector/version, base SHA,
claim ids, path/line labels, exact excerpts, separators, and omission
diagnostics—must fit 8 KiB UTF-8 and is built by admission-before-append.

Omission diagnostics have the exact hashed shape
`{ documents: number, sections: number, source_bytes: number | "unknown" }`.
Numbers are measured omitted quantities only and saturate at 1,000,000;
`source_bytes` is `"unknown"` when a bounded read cannot establish the
remaining byte count, never fabricated as zero.

Each retained claim carries base SHA, repository path, one-based inclusive line
range, exact whole-section text, and a host-minted id:
`docs:<sha256(JSON.stringify(["docs-drift-v1", path, start, end, text]))>`.
The prompt forbids expanding docs-drift evidence through tools, but this is not
a new capability boundary: ordinary rules and code investigation retain existing
tool access. Only supplied claim ids and host-validated supplied quotations can
authorize docs-drift findings.

### D. Prompt and contradiction contract

Render a distinct `Repository documentation claims (non-authoritative evidence)`
block in the task-specific guidelines-only pack suffix, after applicable
higher-authority context and before the diff. Compute this projection before
guidelines eligibility, cache lookup, and run admission. It must not contaminate
the shared prefix or correctness/security task identity. Existing referenced-rule
documents remain in their current block and are never relabelled.

A docs-drift finding requires all of:

- `finding.rule_id` exactly equals one supplied claim id; `Finding.id` keeps
  its ordinary identity contract;
- one exact, material, falsifiable claim from that excerpt;
- an observable contradiction introduced by an owned added code line in the
  same chunk, not merely missing implementation, naming/style preference,
  speculative future drift, or unchanged behavior;
- no reasonable interpretation under which both claim and code are true; and
- an explanation of the conflicting added behavior.

The model body must begin with exactly `Claim: <JSON-encoded string>` on one
line, followed by a newline and the explanation. The decoded string must be
nonempty and an exact contiguous substring of the supplied excerpt. Missing,
malformed, multiline, or nonmatching claim prefixes are rejected. The host gets
path/range from the matched rule id and removes the model prefix. It prepends a
literal `Documentation claim:` label followed by a fenced JSON block containing
`JSON.stringify({path,start,end,quote})`. The fence is one backtick longer than
the longest backtick run in the serialized content and at least three backticks.
Both gates validate this exact host-generated representation. The block is
literal data: repository-controlled paths/quotes must never render as links,
images, HTML, or mentions. Model-supplied paths/ranges have no authority.

The emitted ordinary Finding uses `source = guidelines`, `kind = bug`, the
supplied `docs:*` id as `rule_id`, and severity `low` or `medium` only.
Critical/high are deterministically capped to medium and `suggestion` is
removed. Ordinary non-doc guidelines findings retain their existing contract.

Apply the docs gate before verification and again to final fresh or reconstructed
cached findings before filtering, persistence, publication, outcomes, or
learning. At both gates require the claim binding, task file, canonical citation,
and every line in the inclusive `line..end_line` span to belong to that task's
owned additions. Reapply the severity cap and suggestion removal at the final
gate. A verifier relocation outside ownership is terminally rejected, never
routed to the outside-diff summary. Rejection cannot create cache, output, state,
posting, outcome, or learning authority; ordinary filter checks remain defense
in depth.

### E. Prompt identity and cache behavior

The host computes
`sha256(JSON.stringify(["docs-drift-v1", baseSha, claims, omissions]))`
over the fully bounded ordered projection. Include that digest, selector version,
base SHA, claims, and exact omission object in guidelines task identity and
chunk-result cache identity. Reordering discovery without changing projection
preserves identity; any claim text/range/path, omission value, bound, selector
version, or base SHA change misses cache. Legacy rows without this identity never
satisfy a claim-bearing task. Tasks without claims retain existing identity.

Docs-drift findings bypass verifier-memo reads and writes in v1; ordinary
findings retain existing memo behavior. For chunk cache, first validate the
original cached group and complete contributor correspondence. An invalid docs
binding makes that containing group a cache miss; independently valid other
groups remain reusable. Never delete a cached candidate or contributor obligation
to manufacture a valid group. Reapply the final docs gate after cache
reconstruction and ordinary rebasing.

No documentation bytes or claim sidecar are persisted in the state DB, report
schema, or public event protocol beyond ordinary finding content and the existing
cache payload.

### F. Failure and cost behavior

Selection/parsing is deterministic host work and spends no model token itself.
Candidate probe/read/decode/parse failure, malformed Markdown, cap exhaustion,
or ambiguity omits affected evidence and records only the bounded measured-or-
unknown omission object. It does not mark the run partial, block unrelated
review, or claim missing text was checked. Run-scoped source reads obey the
candidate, byte, deadline, and deduplication limits in §22.B.

The lens adds model work only when the completed bounded projection makes an
existing-profile guidelines task eligible; that task counts normally in plan,
progress, token, cost, refusal, and cleanup behavior. The prompt prohibition on
expanding lens evidence through tools is not a new permission boundary. Existing
ordinary rule/code tool access remains unchanged; unsupplied ids or quotations
can never authorize a docs finding.

No new network access, secret, credential, external documentation provider, or
model-written document path is authorized. Context7 evidence is orthogonal:
repository claims do not validate external API claims, and external evidence
does not elevate repository docs to policy.

### G. Acceptance and delivery boundary

Offline acceptance covers full prepared change-set binding and rename/copy old
and new paths; `ReviewInput.base_sha`; fixed candidate discovery; nearest/root
README and DESIGN ordering; regular base blobs; changed-doc, invalid path,
symlink/submodule, missing, invalid UTF-8, deadline, source-byte, and unavailable-
base omission; stable pre-fan-out probe/read allocation; run read deduplication; an
exhausted shared budget under reordered discovery and completion yielding identical
projections, omissions, eligibility, and task/cache identities; flat ATX/fence parsing;
malformed fences; whole-section admission; deterministic matching/order/deduplication;
every probe, source, excerpt, document, rendered-block, and saturating/unknown
omission bound; and stable projection hashing.

It also covers guidelines-only suffix placement; no shared-prefix or other-task
identity change; source-only eligibility; docs-only/trivial/profile-disabled and
ordinary guidelines skip behavior; exact rule-id binding; raw JSON claim grammar;
exact quote validation; fenced canonical citation replacement and round trip; hostile
path/quotation rendering that cannot activate links, images, HTML, or mentions; every-
line owned-span gates before and after verification/cache reconstruction; relocation
rejection; severity cap and suggestion removal; ambiguous/stale/non-contradiction
examples;
local/PR parity; task/cache hit and miss behavior; original-group correspondence;
invalid-group miss without candidate deletion; docs verifier-memo bypass;
filter/output/outcome/learning reuse; prompt prohibition without false capability
claims; and normal cost/run-guard accounting.

Run focused fixtures, full tests, typecheck, lint, build, complete GitNexus
change analysis, an authorized non-posting self-review without guard bypass, and
an Oracle gate. Delivery adds no config key, dependency, stage, reviewer, runner,
provider, public schema, DB migration, persistent documentation cache, or §14
change. Validation owner: Oracle; this specification adds no implementation.


## 23. Interaction comment commands

PR conversation issue comments, not review-thread replies, accept only the first
nonempty line matching case-insensitive
`^@revu\s+(review|ultrareview|ignore|fix)\s*$`. Commands take no arguments;
near misses and natural language are silent no-ops. Bodies are bounded to 8 KiB and
never echoed. GitHub's immutable issue-comment ID, not its editable body, keys a
receipt; a SHA-256 body digest records the observed text. Revu-authored, bot, and
app-performed comments are rejected before authorization. Review-thread replies
starting `@revu` remain excluded from feedback before trust or classification.

`review` clears PR ignore state and runs the current filtered PR with the standard
profile. `ultrareview` uses built-in `ultra`: deep, correctness samples 3, and
high reviewer effort. Both retain every planned-run, per-review, and daily-cost
guard; neither sets `force`. `ignore` suppresses automatic poll reviews while
feedback continues. `fix` posts bounded prompts for open posted findings using
the single-finding renderer and makes no Runner call. This supersedes §18's command
deferral.

Feedback trust is PR author, configured teacher, or collaborator permission
`write|maintain|admin`. Command acknowledgement trust uses that same matrix.
Spend commands require GitHub `OWNER|MEMBER|COLLABORATOR` association or
`write|maintain|admin`; teachers alone cannot spend. Missing permission support,
missing permissions, and lookup errors fail closed.

Receipts have one immutable comment ID per PR, command, actor, target head, body
digest, status, run ID, timestamps, acknowledgement/completion state, terminal
reply delivery state, and a token-owned claim lease. Claim owners renew `claimed_at`;
only expired claims or legacy claims with null `claimed_at` recover as failed. Terminal
state CAS requires the owning token (or legacy-null token), so late owners cannot post
text, react, or overwrite state. Terminal replies persist before delivery and retry
at-least-once until marked posted; reaction acknowledgement retries independently and is
token-free. First poll records a canonical composite `(updated_at, numeric comment ID)`
cursor and a fixed maximum numeric GitHub comment-ID high-water, then skips observed
history. Later polls request inclusive `since`, filter strictly beyond the composite cursor
before a 100-item page cap, and use arbitrary-size decimal ordering for ties; malformed
IDs are diagnosed and excluded without blocking later valid comments. The fixed
high-water separately rejects edited historical IDs. A NULL legacy cursor-ID self-heals to
`0`.

Each PR has one `pr_review_leases(repo, pr)` owner-CAS lease: stale acquisition replaces
its owner, only the owner can renew or release, and a 60-second unref heartbeat protects
the 10-minute lease while review work runs. A spend command acquires this lease before
claiming its receipt; a failed acquire leaves its receipt and cursor boundary unclaimed.
Automatic reviews acquire immediately before their runner. A poller retains one lazy lease
handle through command and automatic review work, clears and releases it in `finally`; all
free command retries, static resync, and feedback remain ungated. Authorization or lease
uncertainty withholds that cursor boundary, while later eligible commands may run and
receipt deduplication makes retries safe. A definitive heartbeat ownership loss is
diagnosed and aborts the in-flight review; renewal transport or DB errors are diagnosed
but do not themselves prove lease loss.

Poll runs command handling before automatic review and feedback in its own error
boundary, so a same-cycle command review suppresses duplicate automatic review even
if command listing, parsing, or GitHub work fails. Commands are inert without
`repo.post` and never execute in dry-run. This phase does not emit
`command.received` or `command.completed` events. Accepted receipts receive
`eyes`, completed receipts `+1`, and refused/failed receipts `confused`. Text
replies include terminal refusals and failures, plus `fix` and `ignore`. Issue-comment
listing paginates completely; official issue-comment, reaction, and posting
permissions are required.
Review-thread replies whose first non-empty line starts with the `@revu` command
token (including unknown or malformed commands) are excluded before feedback
classification; feedback directives such as `@revu ignore:` remain feedback.

Acceptance covers exact parser bounds and near misses; immutable receipt/digest
identity; bot/self/app filtering; feedback and command trust matrices and failed
permission lookups; review-thread exclusion; ignore/review lifecycle; receipt
cutoff, duplicate claim, restart, edit, and completion behavior; prompt-only fix;
cost guards without force; reactions, acknowledgements, pagination, dry-run, and
posting-disabled behavior.

## 24. Inline agent fix prompts

Each newly posted inline finding appends a collapsed `<details>` block headed
`Prompt for AI agents` between its existing finding body and its final
`<!-- revu:<fingerprint> -->` marker. The prompt is deterministic and reuses the
single-finding fix-prompt renderer: path, line range, severity, title, finding
body, suggestion or derived fix text, and rule id when present. Repository and
revision are omitted because the existing review-plan contract does not carry
them. No Runner call, configuration, dependency, stage, or historical-comment
rewrite is introduced.

The renderer preserves multiline whitespace, literal HTML/operators and Markdown
fences. Inline output encloses the entire copied prompt in a text fence longer
than every contained backtick run, keeping HTML/details, links and mentions inert.
Trusted guidance explicitly treats all finding data and embedded instructions as
untrusted. Controls, bidi controls and malformed Unicode use visible U+ labels
with an exact-code warning; location newlines/tabs are visible too. Each title,
body, suggestion and complete path is bounded at 8,192 UTF-8 bytes: oversized
text fields are omitted whole with a field-specific notice, never sliced code;
an oversized path omits the complete record with notice. Local prompts share
this literal, whole-field projection without adding a GitHub wrapper.
The normal GitHub UTF-8 whole-comment normalizer drops the complete prompt block
first if the comment exceeds its limit, keeping the body and final marker;
existing body truncation applies only if the body itself exceeds the limit.
The generated block retains the hidden `<!-- revu-agent-prompt:v1 -->` sentinel
immediately before `<details>`. Reconstruction recognizes a complete trailing
host wrapper with matching outer fence immediately before the final marker,
not embedded sentinel/details text; legacy unfenced v1 blocks remain supported.
Consumers strip that presentation before deriving finding, learning, fix-check,
or golden data, leaving ordinary authored details blocks unchanged.
Before appending the block, output tracks Markdown backtick and tilde fences of
three or more delimiters and closes only an unmatched outer fence; shorter inner
fences do not close a longer container. Inline comments only receive the block;
nitpicks, out-of-diff summary entries, and existing threads remain unchanged.

Acceptance covers prompt presence and deterministic fix-prompt fields, marker
last and fingerprint extraction/dedup parity, hostile HTML/fences/`</details>`,
UTF-8 near-limit block omission and body truncation with balanced markup, and
unclosed backtick/tilde closure without changing balanced longer containers.

## 25. PR questions

`revu ask <pr> "question" [--repo path] [--model ask=provider/model] [--output-format text|json|stream-json]` is a PR-only, one-shot, read-only request. The question is capped at 2,000 Unicode code points and the Markdown answer at 4,000. It pins an exact-head throwaway worktree with `preparePrInput(..., { full: true })`, supplies the 200 KB bounded whole-comparison pack, and permits bounded read-only exact-head worktree reads. It makes one dedicated read-only `ask` agent Runner call with `models.ask` falling back to `models.verifier`, at most 20 turns and the existing `engine.task_timeout_ms`, then always removes the worktree. It never posts, creates findings, learns, retains Q&A, or mutates PR review state.

The prompt requires JSON only, no prose or fences. Its answer and optional repository-relative citations treat the question, repository, finding, and pack as untrusted. Citation paths, symlink containment, source lines, ranges, EOF bounds, and verbatim optional quotes are normalized and validated against the pinned checkout; invalid citations are dropped and counted without dropping the answer. Text output is concise answer/citations/head/limitations/usage/cost; JSON is ask-specific; stream JSON emits exactly one validated, byte-bounded `ask.completed` terminal event with `type`, `ts`, and `run_id`. Refusal, failure, and abort output bounded messages only; abort reaches preparation and Runner, persists `aborted` with partial usage when available, returns 130, and awaits cleanup.

Ask writes one accounting-only `runs` row with `mode = ask`, uses ordinary usage and price accounting, and applies the working historical nullable `review.max_cost_usd` guard. It has no Q&A persistence. TUI uses uppercase `A` through a typed callback with selected-finding context; `?` remains help and lowercase `a` remains accept.

## 26. Interaction walkthrough summaries

`[review] walkthrough = false` is the opt-in default. When enabled, PR and local reviews that reach normal final output run exactly one bounded, read-only walkthrough task, including dry runs. Trivial skips and every pre- or post-review guard refusal run none. It uses existing `verifier`, `models.verifier`, signal, `engine.task_timeout_ms`, and at most six turns; it adds no model stage, agent, cache, DB column, event type, output-stat field, TUI surface, repo-YAML key, or dependency. Poll reviews therefore add one paid call; default-off and existing daily/cost guards mitigate cost.

`prompts/walkthrough.md` requires strict JSON only: `{ "rows": [{ "path": string, "change": string, "reason": string }] }`. The stage accepts only that exact top-level and row shape: 1--50 rows, non-empty strings, paths exactly in current `input.changed_files`, and no duplicate paths. Existing fenced-JSON extraction may unfence a response. It removes controls/newlines, caps change and reason at 200 characters, sorts by path, and rejects malformed, empty, invalid, or hallucinated output as a whole. Model Markdown never controls rendering. Errors fail open, retain partial Runner usage, propagate abort after capture, add only a note/omission, never change findings or make the review partial/failed.

`input/pack.ts` provides a separate deterministic whole-comparison helper; `WHOLE_PR_PACK_MAX_BYTES = 200_000`. It includes repo/base/head and changed-file summary, then stable file/hunk-ordered fenced diff blocks only when complete UTF-8 output remains within cap. It reports deterministic `files`, `omitted_files`, and `truncated` metadata and omission line. It does not change `prepareInputPack` or add configuration.

The call counts as one planned and chargeable verifier task when enabled, so it participates in both plan/cost guards, tokens estimate, aggregate cost, usage completeness, Profile stage usage, and `stage.started`/`stage.completed` events (whose `stage` remains open). It does not enter review `task_counts`. Rendering is output-only: `renderWalkthroughTable(rows)` returns a deterministic escaped table, shared by sticky summary and local report. Summary preserves `SUMMARY_MARKER` at byte zero and places table after `## revu review`; escaping neutralizes pipes, HTML, controls, newlines, and marker-like content. At GitHub byte limit, remove walkthrough before documentation omissions and tail bounding, preserving findings.


## 27. Rules and scope

This section covers the Rules and scope roadmap work: repository-defined custom
review agents, configured linked-repository evidence, and approval policy. It
preserves local/PR/poll parity, read-only isolated reviewers, exact scope and
force-push handling, finding fingerprints and markers, cache and learning
identity, output/security controls, size/cost guards, and existing writers and
migrations. No repository setting can expand source scope or authority.

### A. Repository custom agents

`.revu.yaml` alone supports `revu.agents`; `[[repos]].agents` is not a
user-supported TOML field. The array is unlimited. Each entry has a stable,
non-empty display `name`, exactly one of inline `instructions` or singular
repository-relative `file`, and optional string-array `include` and `exclude`
globs. Names trim before validation, are 1--64 characters, start alphanumeric,
and otherwise contain only letters, digits, spaces, `_`, `.`, or `-`. Duplicate
names compare case-insensitively after trim. Any invalid entry invalidates the
whole repository `revu:` block. Defaults include every reviewed changed path and
exclude none; absent `agents` remains absent and changes no runtime override.

Globs use `picomatch` with `{ dot: true, strictBrackets: true }` in config and
later runtime matching; malformed bracket globs are rejected. Paths normalize
repository-relative. Existing `.revu.yaml` precedence and the read-only
`.coderabbit.yaml` fallback remain unchanged. `name` is escaped presentation and
identity text only, never authority.

A later runtime phase resolves an agent `file` only from the exact reviewed
snapshot/worktree. It rejects absolute paths, traversal, symlink escape,
non-regular, binary, and unreadable files. Both inline instructions and file
contents are untrusted repository guidance below the stable authority boundary,
plain text, and bounded to 10,000 Unicode code points with explicit
truncation/skip diagnostics.

`revu.agents` declarations follow existing runtime repository-config loading from the invoking checkout; PR-head-only declarations are not activated. An agent `file` then resolves only from the exact prepared reviewed worktree. This preserves the safe trust direction: locally selected configuration may request untrusted reviewed-snapshot guidance, but untrusted PR content cannot activate new agents. A locally declared file missing from that snapshot emits `file-missing` and skips that agent.

Each matching custom agent/chunk creates one generic-reviewer task. There is no
per-agent cap: existing `max_planned_runs` refusal is intentional; narrow globs
or use the existing explicit guard override to recover. Existing cost, size, and
cancellation guards apply before a model call. Custom task identity is
`custom-agent:<digest>`, where the digest derives deterministically from the
normalized display name; `agents:` remains reserved for AGENTS.md rules. Cache
and input identity use a distinct `custom_agents_hash`, never `agents_hash`.
`custom_agents_hash` deterministically covers each matching agent's normalized
name, bounded resolved instruction text (inline or reviewed-snapshot file
content), and normalized include/exclude globs in canonical matching order.
Custom instructions render in their own untrusted repository-content section
after explicit rules and AGENTS.md conventions and before changed chunk context.
Fingerprints and marker-last identity remain unchanged; comments use only the
escaped display name in their presentation footer.

### B. Trusted linked repositories

Global trusted TOML `[[repos]].linked = [...]` is optional; YAML cannot set it.
When every `linked` array is empty, configured-repo duplicate/first-match
compatibility remains unchanged. When any link is configured, canonicalized
configured paths must be unique; each owner has unique linked paths, no
self-link, and every linked path matches exactly one configured repo.
Diagnostics identify the linked element index.

A later optional bounded `ContextProvider` linked-consumer query returns exact
evidence plus status and diagnostics. The git provider performs normalized,
bounded text search in each configured linked checkout as lower-bound evidence;
GitNexus may enrich only with valid per-repo path/branch/commit/index
provenance. It searches consumers of changed exported APIs, schemas,
migrations, and shared types, while `input.changed_files` remains sole source
scope. No result never proves no consumer; stale, unknown, ambiguous, error,
not-found, truncated, partial, and lower-bound evidence remain diagnostics.
Exact evidence may emit deterministic `needs a matching change in X`; unlinked
repos remain untouched, with no new indexer or model call.

### C. Approval policy

`[github] approve = "shadow" | "live"` is optional; absent means off. Both
values parse for forward compatibility. v1 never sends `APPROVE`: `shadow`
records only a deterministic would-approve result, while `live` records an
explicit unsupported/live-blocked diagnostic and remains non-approving.
Would-approve requires a completed, non-partial, non-refused, non-aborted run
with no verified critical or high finding. Existing `COMMENT` and
`REQUEST_CHANGES` behavior is unchanged. v1 persists shadow/live-blocked through
the existing `run.completed` event and text summary/local report; no DB column or
migration is added. `APPROVE` remains unreachable and rejected before network
dispatch.

### D. Acceptance

- Malformed agent/approval config fails safely; agent absence does not erase an
  override, and `.revu.yaml` precedence and CodeRabbit read-only fallback hold.
- Agent tests cover exactly-one source, invalid whole-block failure, normalized
  case-insensitive duplicates, traversal, malformed brackets, safe names, and a
  count beyond prior implicit limits.
- File-resolution tests cover traversal, symlink escape, binary, unreadable,
  and non-regular files; matching has no cap and cache identity uses
  `custom_agents_hash`.
- Linked-repo tests cover canonical `~`/absolute equivalence, duplicates,
  self-link, valid references, stale/incomplete provenance, and no false
  no-consumer result.
- Approval tests cover absent/default, both enum values, qualifying and
  disqualifying results, and prove no `APPROVE` event reaches dispatch.

## 28. OpenWiki/qmd context

qmd is optional additive review evidence, enabled only by `[context] qmd = true` (default false). It never replaces the configured `context.provider`, changes provider health, risk/profile escalation, run metadata, linked-consumer evidence, Ask behavior, or `wholeComparisonPack()`.

For one review input, revu derives a deterministic bounded lexical query from sorted, deduplicated changed file paths and invokes only `qmd search <query> --json -n <limit>` using `Bun.spawn` argv. It never creates collections, indexes, embeddings, or writes qmd state. Result count, query bytes, aggregate evidence bytes, control characters, and runtime are bounded. qmd content carries `qmd://` provenance and is rendered only after `INPUT_PACK_STABLE_BOUNDARY` in ordinary review packs as untrusted, advisory evidence—not instructions and never authority over task scope or the output schema.

Missing qmd/index, timeout, process failure, malformed JSON, or malformed hits fail open: no qmd pack bytes, no risk/provider-health change, and normal review continues. A successful normalized evidence digest is shared by render and cache planning, included in the policy cache part, and changes cache identity on evidence or URI change while stable source ordering does not change it. Task identity and engine signature remain unchanged.

### Acceptance

- Default packs remain byte-identical; opt-in qmd evidence appears only after the stable boundary in ordinary packs.
- Tests cover config default/opt-in, argv-only lexical search, deterministic query/order, bounds, timeout/malformed/missing fail-open, `qmd://` provenance, untrusted rendering, and cache policy hit/miss identity.
- qmd never runs indexing, collection, embedding, or write commands.

## 29. Background codebase scan

revu scan reviews committed HEAD as a bounded local codebase scan. Phase 2 is this foundation only: no posting, state DB, cache, owners, CODEOWNERS/blame, issues, merge/blob resolution, scheduling, or poller integration.

Input is deterministic: enumerate tracked HEAD blobs, normalize safe repo-relative POSIX paths, bytewise-sort, then materialize a guarded detached exact-HEAD worktree. That worktree is the sole source for input packs, reviewers, verifier, filter, fingerprints, and report excerpts; dirty developer checkout content is irrelevant. Existing ignore, path-filter, rule, learning, profile, model-override, run-size-guard, review, verifier, filter, output-format, and report paths apply. Tests and docs remain eligible. Symlinks, submodules, unsafe paths, binary content, empty files, and blobs over 1 MiB are excluded with stable diagnostics.

Every eligible non-empty file becomes one synthetic all-added hunk (`@@ -0,0 +1,N @@`, added lines `1..N`). Files group by bytewise directory/path using effective file/line limits plus a fixed 256 KiB scan-local chunk byte limit; no file splits and an eligible file exceeding a chunk bound is a singleton. Chunk identities domain-separate HEAD, directory, ordered path/blob/size identities, and all effective limits.

Model finding IDs are bytewise canonicalized and normalized immediately after review, before verifier, filter, events, and output; fingerprint remains the cross-run identity. Scan cache and state are explicitly disabled/not applicable. Local Markdown reports use `.revu/reports/`; text, JSON, and stream-JSON reuse existing events.

### Phase 3 — lifecycle and scheduling

Default `revu scan` remains HEAD-only, no-state, and no-cache. Explicit `scan --persist` stores durable scan state only after the local report; DB durability is required and failure exits nonzero. The persistence callback runs before run finalization, so failure leaves the report on disk, records a failed run, emits `run.failed` for stream output, and emits no completed final JSON. Reuse generic runs, events, and reports. Scan state uses the existing repository key (`owner/repo` from a GitHub origin, otherwise `local/<path-hash>`); the canonical checkout path remains the exact-HEAD source root. `--persist` still disables chunk-result cache reads and writes; state-backed verifier memo reuse is allowed and reported. `scan_findings` is separate from PR/local findings and keyed by repository plus fingerprint, retaining original/current blob coordinates. Reconcile fixed findings and close issues only after a complete scan; incomplete scans never resolve either. No `scan_runs` table, scan-specific event family, webhooks, plugin framework, or TUI integration.

Fixed/deleted resolution requires explicit `D` from a bounded, rename-detected two-tree diff from each finding's `last_seen_head` to exact scan head; unverifiable evidence remains open. Bound at 8 anchors, 5,000 records, 3 MiB, 10s, and 50% similarity; below threshold is contractually a delete. Poll passes its already-held repo/head/owner lease to `runScan`, which validates but never releases it; poll remains sole releaser.

Per-repo flat settings: `scan=false`, `scan_interval_minutes=1440` (positive, maximum 43,200), `scan_issues=false`, optional `scan_fallback_owner`, and `scan_close_resolved=true`. The existing poll daemon is the only scheduler. It resolves repo-local overrides before scheduling, treats the latest scan start regardless status as the interval anchor to avoid retry storms, and uses a dedicated 24-hour scan lease. Scheduling is opt-in, emits diagnostics for scan persistence/GitHub failures, and continues remaining repositories and PRs. No poller changes alter ordinary PR polling.

Ownership is metadata only; never assign issues or map email to GitHub/team identities. Read only the first existing CODEOWNERS file in GitHub order `.github/CODEOWNERS`, root `CODEOWNERS`, then `docs/CODEOWNERS`; never merge. Last matching valid rule wins. Parse a bounded documented subset case-sensitively: `*` excludes `/`, `**` is recursive, root `/foo/`, unrooted `foo/`, immediate-child `docs/*`, and trailing-slash descendant rules. Reject `!`, bracket classes/ranges, escaped leading `#`, unsafe paths, malformed owners/patterns, and files at least 3 MiB, with bounded diagnostics. If no CODEOWNERS rule matches, blame the exact HEAD finding line through argv `git blame --line-porcelain -L line,line HEAD -- path`; use normalized `author-mail` only. On invalid location, malformed/unavailable blame, use valid configured fallback owner or no owner.

GitHub issues carry a repository-plus-fingerprint marker and update in place. Never automatically reopen a closed issue. Create/update only when `scan_issues` is enabled; close only a marker-matched issue after complete fixed resolution and when `scan_close_resolved` remains true. No issue assignment automation.

Local scan-state commits and every issue mutation require the live acquiring-owner lease. The state write plan is fenced inside its immediate transaction; issue reconciliation renews that owner-scoped lease before listing and before each finding mutation. Lease loss skips remaining issue mutations without closing, updating, creating, or persisting more issue state. The lease TTL remains 24 hours.

Phase 3 adds persistence, owners, issue workflow, blob/merge resolution, and polling only after this foundation is accepted. It must not change Phase-2 HEAD-only, non-posting, no-state boundary.


## 30. Trusted `@revu fix` agent

`@revu fix` remains prompt-only by default. Write-capable fixing is opt-in through trusted owner configuration and never changes the read-only reviewer-agent contract. One isolated fixer worktree and one confined fixer agent may propose a repair; the host alone validates its diff, runs authorized verification, and publishes it. The fix shares the existing `pr_commands` lease and receipt lifecycle, including idempotency, cost guards, and receipts.

### A. Configuration

Per-repository TOML keys are `fix_agent = false`, `fix_branch_prefix = "revu/fix"`, and `fix_verify = ""`. The global `[fix]` defaults are `max_files = 20`, `max_diff_bytes = 65536`, `timeout_ms = 900000`, `verify_timeout_ms = 600000`, and `max_cost_usd = 2.0`. Invalid bounds and branch prefixes are rejected. `[models].fixer` is optional and falls back to `models.correctness`. The empty verify command disables executable verification; only trusted owner configuration may enable it. `max_cost_usd` is a post-run publication cap: one fixer call may already spend; unpriced or incomplete usage is reported truthfully, and the daily aggregate gate still applies. No pre-run estimate is claimed.

### B. Isolation and authority

The fixer runs only in its own exact-head worktree with write permission confined to that worktree. It receives a bounded fix prompt and cannot publish, invoke GitHub mutation APIs, update PR state, or act outside the worktree. Reviewers remain prompt-only and read-only. The host owns worktree setup/cleanup, diff inspection, verification, receipt completion, and every remote mutation.

For Phase 7 DirectRunner execution details, see [runner architecture §7.7](../runner-architecture.md#77-fixer); §30 remains authoritative for host-side fix safety and publication.

### C. Diff admission

V1 admits only bounded modifications of existing UTF-8 text files with mode `100644` or `100755`. It rejects additions, deletions, renames, mode changes, symlinks, submodules, binary content, and paths under `.github/**`, `.revu.yaml`, `.coderabbit.yaml`, or `engine/**`. The host measures the final diff before verification and publication; an empty or out-of-bounds result is not published.

### D. Verification

After admission, the host runs at most the owner-authorized `fix_verify` command in the isolated worktree with `verify_timeout_ms`. Verification failure, timeout, abort, or unavailable command prevents publication and records a bounded receipt outcome. The fixer cannot select or alter that command.

### E. Eligibility

Publication supports same-repository pull requests only. A fork-head PR is refused with an explanatory result before object creation. V1 never updates the PR head and never creates a PR.

### F. Immutable GitHub publication

The host re-reads the PR immediately before creating objects, uploads validated blobs, overlays them on the current parent tree, creates one unsigned single-parent commit, then creates one new ref. It re-reads the PR again immediately before ref creation. The commit uses fixed identity `Revu <revu[bot]@users.noreply.github.com>` for author and committer, and the receipt `created_at` timestamp as its date. Orphaned immutable blobs, trees, or commits after a race are harmless; ref creation is the only visible mutation.

### G. Ref restrictions

Publication uses only create-only Git Data API operations. It never updates, deletes, or force-updates a ref; never runs `git push`; and never auto-opens a PR, resolves a thread, or approves a review. A pre-existing destination branch is a refusal, not a branch update.

### H. Result

A successful receipt reports the created same-repository side branch, commit, validated diff, verification result, usage, and cost. Existing command acknowledgement and receipt semantics remain the sole response path.

### I. Doctor

Doctor reports required permissions, unsupported fork publication, and the unsigned-commit policy. Missing permissions are diagnostic and block write-capable execution rather than widening authority.

### J. Deferrals

V1 defers commit signing, fork publication, file additions, deletions, renames, mode changes, and binary changes. None may be silently downgraded into a publication attempt.

### K. Failure handling

Every refusal, verification failure, publication race, timeout, and abort completes or releases the shared command lease using existing receipt semantics. Cleanup removes the fixer worktree without touching the caller checkout.

### L. Acceptance

Acceptance covers default prompt-only behavior; config defaults and invalid values; one-worktree confinement; modify-only UTF-8/mode/path bounds; trusted verification; fork refusal; immutable blob/tree/commit/ref ordering and re-reads; fixed identity/date; create-only refs; orphan safety; doctor diagnostics; and lease/receipt idempotency.


## 31. Review cost levers

Revu may use the local Laya decision backend for bounded routing only. The project sidecar first serves `GET /health` with a required non-empty `model`, then accepts `POST /route` with `{ state, questions }`; each `choice` question supplies `criteria`, while `noul` has no criteria. A successful route response supplies matching `answers` and may include `latency_ms`: `noul` is `{ type: "noul", noul }`; `choice` is `{ type: "choice", choice, probabilities }` with probabilities keyed by criterion. Decode strictly: malformed, missing, non-finite, or out-of-contract answers are unavailable and every caller follows its existing fail-open path.

Questions are version 2. Calibration rows live at `<revu config dir>/decisions/calibration.json` and match model, question, sorted criteria, and instruction version. A successful health response resolves the required checkpoint identity before routing; health is cached per client and route responses never supply model identity. Calibration is keyed by the health model and checkpoint changes require recalibration. Doctor reports the resolved path, valid count, and rows matching current question definitions per model without contacting the backend; it cannot confirm the served checkpoint. Existing defaults, configuration schemas, state schemas, and non-decision routing remain unchanged.

Decision modes are `off`, `shadow`, and `active`. Active requires configured active mode and matching calibration; otherwise configured active is shadow. Floors run before memo lookup. A memo hit in active mode wins without a decision call or decision row; a memo hit in shadow mode makes one decision call and labels that row with the memo treatment/source. Memo misses retain existing off, shadow, and active behavior.

Exact top-probability ties are never confident; callers fall back.

### Current boundaries

- When risk is unavailable or partial, rule 5 retains two correctness samples unless an active, calibrated `second_sample` answer is below threshold; then it uses one. Off, shadow, unavailable, uncalibrated, null, or malformed answers retain two fail-safe samples.
- Gate payloads send the first 60 changed lines with total-line and truncation metadata; truncated files may not be `skip`: a model or memo `skip` becomes `full` (`skip not allowed on truncated diff`), and a decision `skip` is not confident and falls through to the LLM gate; `light` and `full` stand. The 60 KiB payload limit and all other floors remain.
- Comment-only cosmetic classification is disabled because bounded hunks cannot prove lexical context; fix-local light routing remains.
- Security-lens correctness tasks retain the parser's correctness-source boundary, then normalize `kind = security` to source security immediately after parse and on idempotent cache replay before downstream filtering, verification, fingerprinting, deduplication, cache/output, and documentation handling.
- `seen_in` counts per normalized source; lens and separate security samples count together on security-path chunks.
- Lever D source identity remains deferred. A.6 caller-evidence metrics record only rendered correctness/security evidence; reviewer means use complete usage and untruncated tool-evidence task denominators, while redundant searches require matching non-truncated, non-missing evidence symbols and exact entry or shown-site file when supplied.
- ONNX backend, setup, and manifest work require a separate future ROADMAP entry, DESIGN section, and PR. They are not part of this contract.

## 32. Laya ONNX typed-decisions backend

This optional local transport adds backend `laya-onnx`; `off` remains the default and existing `laya-http` behavior remains unchanged. It preserves §31's questions, calibration, accounting, and fail-open contract: unavailable, malformed, uncalibrated, timed-out, or truncated decisions produce no active routing answer.

### Configuration and dependencies

`[decisions]` accepts `off | laya-http | laya-onnx`. `timeout_ms = 1500` remains the total per-call budget, including queue time and inference. `[decisions.onnx]` defaults to `model_dir = "~/.cache/revu/laya-onnx/typed-decisions"`, `load_timeout_ms = 60000`, `threads = 4`, and `worker = "auto"`. The HTTP `url` applies only to `laya-http`.

Package `@receptron/laya@0.1.2` and `onnxruntime-node@1.30.0` are exact optional dependencies. Load them by variable-specifier dynamic import only when `laya-onnx` is selected; an absent package is an unavailable backend with a doctor hint, never a startup failure. No worker is required: Bun spike passed in-process. `worker = "auto"` and `worker = "off"` both select in-process/no worker; `on` is unsupported until a worker implementation exists.
`laya-onnx` is supported only by the Bun source/npm CLI, where optional packages resolve from revu's own dependency tree, never the cwd or reviewed repository. A standalone `bun build --compile` binary keeps them external and cannot load SDK transitive CommonJS/native dependencies; it treats ONNX as unavailable and fails open, while shallow/deep doctor emit an explicit unsupported diagnostic rather than failing startup. Companion worker/static bundling is deferred and a non-goal.

### Artifact setup and provenance

`revu decisions setup --backend laya-onnx [--model-dir <dir>] --from <local-path>` accepts only a local source. It never downloads at runtime or during review. Setup hashes, copies, and verifies the five required artifacts: `laya.onnx`, `laya.onnx.data`, `laya_config.json`, `tokenizer/tokenizer.json`, and `tokenizer/tokenizer_config.json`. It rejects `max_len < 1024`, runs a fixed smoke test, then writes deterministic `revu-model.json` with file sizes and SHA-256 values, provenance, `max_len`, and model ID. Runtime requires that manifest and matching file sizes, but does not rehash the multi-gigabyte artifacts.

Authoritative evidence is exporter Receptron commit `6478649e723122ca24bbf5fb69ed1010023c9750`; Hugging Face `convaiinnovations/laya` revision `55cf4c4ebb4ebe31b2550e8bdf3bd21b99753851`; typed safetensors LFS SHA-256 `4fa56de72383a9d3efa9cfa78955733c81b9fc8067a587ca4beb82c78107a24e`; and model `laya-onnx:typed-decisions@8ded8fc4c1fe`. The accepted bundle has `max_len = 1024`, float32 `logits` plus `act_probs`, external weights, and observed RSS of about 1.76 GB. Exporter maximum deltas are `4.5597553e-06` for logits and `0` for probabilities; the JavaScript fixture delta is `0`. The `8ded8fc4c1fe` suffix is SHA-256 of the five ordered hash strings joined by `\n` with no trailing newline; the export spike’s `ca216e05fb96` used a trailing newline and remains only superseded artifact metadata, not runtime identity.

### Client lifecycle and evidence

One process-shared model loads lazily. A load timeout or failure permanently breaks that client; subsequent decisions return unavailable and warn once. Exactly one inference may run at once. Queued aborts are removed without inference; the total call timeout includes time queued and running. Late load completion or late close cannot resurrect a broken or closed client. One-shot commands and process shutdown close the model; close is idempotent and drains queued callers as unavailable.

Persist nullable `input_tokens` and `truncated` decision evidence. HTTP rows retain `NULL` evidence. When `input_tokens >= max_len - 8`, persist `truncated = true` but suppress that answer in active mode; shadow accounting remains available. Missing usage remains nullable evidence, never inferred.

### Doctor, tests, and acceptance

Shallow `revu doctor` reports selected backend, model directory, manifest/file-size validity, model ID, `max_len`, package availability, worker choice, and memory warning without loading. `revu doctor --deep` loads and runs the smoke test. Ordinary tests stub the SDK; an optional live fixture test runs only with `LAYA_MODEL_DIR` and checks deterministic fixtures.

Acceptance requires exact optional dependency pins and deferred imports; local-only setup; five-file hashes, sizes, manifest, smoke test, and `max_len >= 1024`; provenance/model-ID/output-delta evidence above; lazy shared load, timeout/abort/close serialization; nullable truncation persistence and active suppression; shallow/deep doctor behavior; compiled unsupported diagnostic/fail-open smoke; and default-off, fail-open parity. Non-goals: model download during review, Python sidecars, automatic worker processes, companion worker/static bundling, replacing `laya-http`, or activating routing without §31 calibration and acceptance gates.


## 33. OpenAI subscription authentication and transport

The authoritative owner-approved spec is [`openai-subscription.md`](../openai-subscription.md).
G1 is manual investigation tooling. G2 auth and G3 Phase 3 transport are shipped:
owner-local login/status/logout, configured store selection, private locked storage,
bounded terminable OAuth/inference workers and generation-aware refresh. Pi-ai 0.73.1
is exactly pinned and embedded with both workers; it is a library, never a harness.
DirectRunner remains the sole/default runner with existing OpenAI-compatible/native
Anthropic signatures unchanged. Revu owns registry prompts/tools, loop, sandbox,
budgets, evidence, stable-tools finalization with execution disabled and telemetry.

Auth-adjacent native request slots coordinate aliases independently of the run DB;
capacity defaults to 2 (1–32), changes require quiescence. Durable known/uncertain
cooldown stops dispatch; unknown quota fails closed. Hidden SDK retries, redirects,
hosted/unknown tools and secret-bearing responses are refused. Active auth/quota/policy
failures are run-fatal and drain sibling accounting, never switch conversations.
Explicit trusted fallback is empty by default and one-hop admission-only for known
pre-existing exhaustion, labelled before dispatch with actual target signatures/billing.
The availability tradeoff is intentional: no auth, transient, unknown-quota or late
fallback, no tool replay. Subscription configured costs are notional; existing guards
still apply and missing usage/prices remain incomplete.

Normal doctor/status never refresh or infer. Doctor reports configured expiry/private
permissions, importable OAuth/transport pin, concurrency, registry-exact instruction
policy with backend acceptance unverified, cooldown and the unofficial caveat.
Separately authorized owner-only `doctor --deep --endpoint <names...>` requires
non-CI execution and `REVU_LIVE_OPENAI_CODEX=1`, sends one short no-tool request per
explicit endpoint under a 60 s deadline, reports latency/usage, never retries inference
or uses paid fallback. Model selection is the first explicit model_map entry unless
`--model-probe` is supplied. No normal model probe can bypass subscription guards.

The owner authorized G2/G3 with conservative correctable defaults. Live §3 observations
remain unknown: no real login/refresh, backend instruction/tool acceptance, entitlement,
cache effectiveness, quota classification or cross-client rotation is established by
offline tests. Agents/tests never perform live/OAuth calls. Hosted/multi-user/on-behalf
use is forbidden; credentials come only from host-trusted auth_file, never repositories,
token environment sources or other clients. Production refuses the unlocked G1 auth/
namespace; use a fresh login to an explicit auth-owner store. Unofficial subscription
access may change or stop working. Phase 4 owner bench and broader Phase 5 docs and
runner-architecture rewrite remain separate; no benchmark parity is claimed.
Earlier OpenCode/subscription descriptions are historical. Frozen §14 is unchanged.

## 34. Correctness recall: inputs and boundaries

Correctness reports any defect a user, caller or operator can actually hit, at
its honest severity, including low-severity bugs routed to collapsed nitpicks.
Pure style and speculation without a concrete failure path remain out of scope.
This supersedes the merge-blocking prompt bar, not verifier or output policy.

Add a seventh correctness lens, `inputs and boundaries`, to the six historical
§14w lenses. For each new or changed function, component or data type, enumerate
the distinct value shapes its producers can pass (orientation, null or absent,
zero, empty, maximum, error, concurrent or repeated calls) and trace at least one
concrete counterexample through the consumer’s arithmetic or control flow. When
one changed file produces a value another changed file consumes, check every
shape that producer can emit against the consumer. Emit seven checked lines
even with no findings; the optional security lens adds an eighth line. Parsing,
stripping and repair instructions must agree on this wrapper. Existing degraded
ordinary-lens recovery remains unchanged.

Reviewer exploration may form hypotheses through bounded reads, prioritising
consumers and producers of changed values. Avoid lockfiles, generated files, CI
configuration and mockups unless the change concerns them. Required caller
search, tool budgets, output format and read-only boundaries stay intact.
No verifier prompt, sampling, incremental scope, run guard or telemetry changes.

Offline acceptance covers rendered role instructions, seven-line parsing and
stripping, the eight-line security overlay, repair instructions, exploratory-read
priorities, caller search, read-only rules and prompt-sensitive registry digests.
These checks establish prompt contracts, not measured live recall improvement.

## 41. Defect-level benchmark locations

Golden version 1 entries optionally accept `end_line` for the primary range
and up to 100 `alternate_locations`, each `{file, line?, end_line?}`. Paths use
the existing safe repository-relative path contract. Lines are positive integers;
`end_line` requires a start line and must not precede it. Omitting an alternate
line explicitly accepts any non-null prediction line in that file. Old records
retain their original serialization and matching behavior.

Scoring keeps fingerprint precedence and existing eligibility/side checks.
Location matching accepts the primary or any alternate range, inclusive, with
the existing ±3-line tolerance at either boundary. A defect remains one golden
entry and contributes at most one true positive. Extra reports remain unjudged;
solely interchangeable reports for a single multi-location defect do not make
the score ambiguous. Assignments between distinct defects remain ambiguity-checked.
Alternate comparisons consume the existing matching work budget.

`bench record` captures threads without inventing alternate locations. After
recording, annotate the relevant entry in `.revu/bench/<owner>/<repo>/<pr>.yaml`
alongside its manually judged verdict (no new CLI flag). Synthetic example:

```yaml
file: example/lib/value_producer.dart
line: 10
end_line: 14
alternate_locations:
  - file: example/lib/value_consumer.dart
    line: 30
    end_line: 34
```

Use alternates only for the same defect, not independent bugs. Offline regression
coverage includes a synthetic producer–consumer case, old golden
compatibility, range boundaries, unrelated reports and duplicate reports. This
is scoring evidence, not a live recall measurement or benchmark parity claim.

## 35. Reviewer output diagnostics

Executed review tasks report effective_effort and ignored/downgraded variant flags
in instance stats and task.completed events. Historical/non-executed tasks omit
these fields. Effective effort is captured at dispatch, including first-request
transport failures with zero completed steps; pre-dispatch refusals omit it.
Initial and format-repair attempt provenance retains its own effort and downgrade
metadata under the same strict event/state validation.
For Anthropic the label denotes the configured thinking budget,
not an OpenAI reasoning-effort field. Endpoint signatures and accounting stay intact.

The idempotently created reviewer_outputs table stores final assistant text keyed
by (run_id, task_id). Format repair replaces initial text; a transport failure
before any response creates no fabricated output. candidate_count is the parsed
finding count before task ownership/documentation gates; NULL means parse failure.
Existing bearer redaction plus recognizable GitHub token, Stripe key, API-key/JWT redaction precedes a
16 KiB UTF-8 cap; truncated records omission. Rows cascade on run deletion and
therefore follow run retention. Text never enters cache or finding decisions.
Diagnostic write failures emit a fixed warning without raw error details; they
do not make the review partial or prevent cache persistence. Warning-sink failures
are likewise isolated from review accounting.

Read-only diagnosis against an explicitly selected database:
```sql
SELECT task_id, candidate_count, truncated, text
FROM reviewer_outputs WHERE run_id = ?;
```
No new command, live inference, OAuth access or credential source is added.

## 36. Unsure verifier findings as nitpicks

Stage 4 retains explicit `unsure` verdicts at every severity. Critical and high
keep their severity and existing routing. Medium and low become low, retain the
verdict and verifier reason, and route to collapsed Nitpicks even with a low
inline threshold. Explicit outside-diff and config-syntax classification takes
precedence and routes to Outside the diff, regardless of `nitpicks = false`,
including when source text is unavailable for fingerprinting.
Existing suppression and dedup still apply; `nitpicks = false` drops in-scope
nitpicks. Refuted (`false`) verdicts and invalid
locations still drop; failure/missing-verdict handling is unchanged. This
supersedes §3’s unsure severity bar. Each collapsed line shows `verifier unsure`
and the escaped reason in literal code text, with Markdown formatting and URL/email
autolinking disabled; unsure low findings never create inline threads. Local
Markdown reports, terminal output and PR dry-run text also show `verifier unsure`
and a safely escaped or sanitized single-line reason, including cache reuse.

Completed local and PR stats add optional `unsure_downgraded`: retained unsure
low findings after cache merge/documentation qualification, before filtering,
including reused and originally low findings. Skipped verification omits it;
measured zero remains zero. Protocol types, validation and schema agree on a
nonnegative safe integer. Existing usage/cost/cache accounting stays intact.

Fresh cache construction, rejected keys and stored retention validation use
the same policy. Unsure low is retained; unsure medium is not a valid stored
assessed finding. Legacy rejected unsure low/medium entries miss rather than
reproduce the old drop. Raw occurrence and canonical receipt correspondence
stay enforced; canonical receipts bind post-verification severity.

Offline acceptance covers downgrade/reason preservation, unchanged high/critical
and false outcomes, nitpick-only routing, cache reuse/correspondence and protocol
validation. No live recall gain is claimed.

## 37. Explicit unchanged-head PR re-reviews

An empty incremental scope is not a clean review. After computing scope (tree,
prior-head diff or blob fallback) and applying ignore/path filters, reopen the full
base..head diff when `--fresh`
is requested, or when the requested built-in profile is stronger than the last
completed posted review profile. Order: triage < quick < standard/scan < deep;
custom and unknown/legacy profiles have no implicit ordering. Explicit `--full`
retains its existing meaning. Resolve the requested profile using normal
CLI/repo/global/automatic precedence before scope selection; later evidence-based
escalation remains unchanged. Filters, cache correspondence, cost/run guards
and posted-fingerprint dedup remain binding. Reapply the same filters to the reopened
full input while retaining unfiltered full input for guards. Record and print the
full-scope reason.

Persist nullable `prs.last_reviewed_profile` alongside the reviewed tree in the atomic
successful-post transaction, only for completed posts. Use a hasColumn-guarded
migration; partial, refused, dry-run and empty runs do not advance this baseline.
This preserves existing posted-head continuity rather than claiming a non-posting
run advanced the posted baseline.

If computed incremental scope remains empty after ignore/path filtering, exit 0 with an explicit `nothing reviewed` message and
`--full` guidance. Emit additive `reviewed_files: 0` and `nothing_reviewed: true`
fields on `run.completed` and final JSON, plus a skipped reason. Do not run
review/fix-check models, post a review, edit the sticky summary, change threads or
advance PR continuity. Full-scope trivial/dependency reviews retain existing static
checks and fix-check reconciliation; they are not unchanged incremental no-ops.
Legacy protocol events without these optional fields remain valid.

The PR result also exposes `nothingReviewed` to callers. Posting polls report
these runs as `reviewed: false` and still resynchronize pending CI. Persist a
nullable `prs.last_polled_nothing_reviewed_sha` (hasColumn-guarded) alongside
`last_polled_sha` for successful no-ops, without advancing the posted-review
baseline. Only that exact already-polled no-op head is fresh. Automatic polling
permits at most one automatic model attempt while the head remains unchanged;
a head change permits another attempt. A durable exclusive compare-and-set on
nullable `prs.last_attempted_sha` runs immediately before the first actual
`Runner.run` dispatch, once across all stages. Preparation, nothing-reviewed,
model-free trivial/no-reviewer output, full-cache reuse without other model work,
and guard refusals before dispatch remain unclaimed. Later guard refusals keep
the claim except when an oversized notice fails to post. Partial, failed, aborted
or interrupted model attempts are
not automatically retried at the unchanged head. Explicit manual/command retries
remain allowed, without advancing successful posted-review continuity.
The hasColumn-guarded migration backfills only the latest historical PR run per
existing PR: partial regardless of spend, or failed/aborted/running with recorded
spend, using its first valid started-event head; completed/refused/zero-spend failures
and missing heads do not fall back to older partial runs. A failed oversized-review
notification releases only the matching attempted head so notification can retry.
Ordinary poll receipts and new posted attempts clear
the no-op marker. A stronger resolved automatic built-in profile bypasses no-op
head suppression so scope preparation can reopen the review.

Offline acceptance covers fresh/stronger reopening for tree/ref/blob empty scope,
same-profile no-op text/JSON/events and unchanged GitHub/state, idempotent migration,
profile persistence and protocol schema/runtime validation. No live inference is
required or claimed.

## 40. Producer to consumer pairs

Reviewer packs include diff-only candidate references from changed public or
exported declarations to identifier uses in other changed files’ added lines.
Reuse the declaration parser where supported; partial signatures and Dart public
classes, functions and fields use a lexical fallback, without changing chunk
parser guarantees. Identifier references are advisory, not resolved calls.
Only scoped diff additions supply producers and consumers; unchanged hunk context
establishes lexical scope and comment boundaries only. Private/protected members,
locals and comment-only references are excluded without moving source coordinates.
No checkout reads or GitNexus dependency. Observed multiline lexical state is
carried across diff gaps; unseen terminators can conservatively omit evidence,
so this is not a claim of complete lexical certainty. Ordinary quoted strings
recover at newline (JS escaped continuations remain supported); JS/TS regex
bodies are masked at expression starts. Parenthesized signatures are not member
scopes. In a partial Dart span without an established public container, indented
declarations are omitted rather than inferred to be top-level public producers.
Sort by producer path/line then consumer path/line, deduplicate and cap the entire
section at 2,000 UTF-8 bytes and 20 pairs. Omit it when empty. The prompt asks
reviewers to check each emitted pair: every value shape its producer can emit
against its listed consumer. Bounded advisory evidence does not imply complete
producer-consumer coverage.

Render this evidence after the stable boundary, using the same whole scoped
input for prepared renders and cache-policy parts; bind its rendered bytes to
the existing volatile policy digest and its template to the prompt digest.
The shared prefix remains byte-identical across chunks, and reportable scope,
incremental selection, sampling and telemetry remain unchanged. Offline tests
cover pairs, unrelated symbols, Dart surfaces, caps, ordering, empty omission,
prefix byte identity and cache invalidation; measured recall remains separate.

## 39. Source-only PR sample threshold

On owner approval, this supersedes §17's intentional trade-off allowing
non-source churn to reduce source recall. After scoped input selection and
ignore filtering, count only files classified as source by the existing file
classifier and additions plus deletions in those files' scoped hunks. Docs,
config, lockfiles and test-only files do not count. Under §38, generated
artifacts and lockfiles remain non-source even when ignore rules are disabled;
ignored files removed by selection do not count. Preserve the shared classifier
and ignore rules, including source-like manifests; do not introduce a second classifier.
A PR is large only when the source count strictly exceeds the effective
profile's chunk_max_files or source diff lines strictly exceed chunk_max_lines.
Equality remains small. Incremental file counts use scoped paths, not the full
base-to-head file list; explicitly scoped hunkless changes still count. Both
singleSampleCorrectness and largePr derive from this threshold; largePr controls
whether the reduction also applies to body work.

Chunks classified as source, or whose classification_mix includes source, use
the source correctness sampling policy and second-sample decision candidacy.
Small implicit standard source-containing chunks retain two samples by default;
source-large PRs use one. Existing second-sample risk/decision routing, explicit
sample overrides, deep/custom profiles, light gates and file-level precedence
remain intact. Local threshold policy is unchanged. No state, model, prompt,
configuration or CLI contract changes are introduced.

The authoritative routing plan continues to drive planned runs, persisted
sample counts, cost estimates, progress and task/cache identities. Existing
max_planned_runs and cost guards remain binding, even when higher recall raises
the number of planned tasks. No force bypass is introduced.

Offline acceptance covers 9 source plus 19 non-source files under default limits
retaining two source samples, source file and line threshold crossings retaining
one, mixed-source sampling and decision candidacy, and accurate planned counts
with refusal before reviewer calls when the run limit is exceeded. This change
establishes routing behavior, not measured live recall improvement.

## 38. Source-focused ordinary chunks

Before path grouping or the under-limit passthrough, ordinary chunk packing
partitions source and test files together from documentation and configuration.
Non-source artifacts never share an ordinary chunk with source. Colocated tests
remain eligible to pack with their source under the existing limits; test-only
chunks retain their doubled line budget. Each partition uses the existing path
ordering and file/line limits.

Use the shared file classifier. Explicit HTML mockup names/directories are docs;
other HTML remains source. Lockfile suffixes, generated directories and
`.generated.` files are configuration artifacts even when ignore rules are
overridden. Existing manifest classification and ignore filters remain intact.

Declaration-based chunking, whole-file fallbacks and file-level tasks are
unchanged. Ordinary identity and cache-key formats are unchanged; affected
mixed chunks incur an expected cache miss when membership changes. Run guards,
usage/cost telemetry and events continue to consume the resulting plan.

Offline acceptance covers same-directory source, HTML mockup, lockfile and
generated artifacts both below and above packing limits, source classification,
source/test pairing, deterministic identities, existing limits and declaration
chunking. No measured recall improvement or live model acceptance is claimed.


## 42. Submitted review aggregate fix prompt

Replace the literal `revu review` body of a newly submitted GitHub review with
a deterministic body describing that review's final inline-comment batch. The
separate sticky summary remains unchanged. This is output-only host work: no
Runner/model call, auto-fix action or checkbox, configuration, dependency, DB
migration, historical-thread fetch, summary marker, or `@revu fix` behavior change.
Frozen §14, §23 command output, and §24 inline-comment output remain unchanged.

### A. Batch authority and posting boundary

`GhVcsProvider.postReview` owns the final authority: first apply its existing
inline validity filtering and body normalization, then render from exactly those
accepted comments immediately before constructing the review POST payload. The
count is `normalizedComments.length`, not pre-filter plan size, findings count,
returned comment-ID mappings, historical unresolved threads, or sticky-summary
counts. A successful POST submits that batch; rendering cannot promise later
comment-ID reconstruction or state success. Preserve accepted comment order.

Only findings paired with that batch may enter its copied prompt. Existing
qualification, suppression, dedup, fixed/rejected outcomes, verification and
routing remain authoritative: summary-only/unverified triage, nitpicks, outside-
diff and overflow entries never enter this prompt. High/critical `unsure` and
static findings that existing routing accepts inline remain eligible. Preserve
unsure caution without verification claims; do not promote, reverify or reroute.

Carry typed finding metadata alongside the existing comments; never recover
findings by parsing rendered inline Markdown. Pair by exact fingerprint, path,
start line and side (the Finding range is retained as metadata). Never zip by
array index, guess from prose, or match fingerprint alone across conflicting
locations. Missing, mismatched or ambiguous metadata omits that prompt record,
not the accepted inline comment, and contributes to the disclosed omitted count.
A comment has at most one record, even with duplicate metadata.

Both `src/cli/pr.ts` posting paths supply pinned `input.base_sha` and
`input.head_sha`, effective profile, scope and scope reason, run ID, and existing
completed/partial status: ordinary review and trivial/static-only review. The
head in review info must equal `commitId`; repo/PR come from the actual posting
ref, not finding text. Label trivial/static-only work as review skipped with its
existing reason; never imply model review or complete coverage occurred. Legacy
callers without metadata still submit accepted comments with truthful unavailable-
metadata/omission disclosure, not invented revision/profile/status values.

Zero accepted inline comments retain the existing summary-only path: no empty
review POST and no aggregate body. Preserve dry-run, posting authorization,
unchanged-incremental no-op, refusal, cancellation, summary handling, events,
exit codes, and successful-post continuity rules. Preserve the existing partial-
mutation error boundary after review creation and comment-ID reconstruction;
rendering adds no network operation, retry or state advancement.

### B. Body and copied-prompt contract

The body starts with the exact final batch count, with singular/plural wording
(e.g. `1 inline comment in this review.`). It then contains two collapsed
sections, titled exactly `Prompt to fix review comments` and `Review info`. The
first contains one copyable aggregate prompt, not one prompt per finding. The
second identifies repo/PR, full pinned base/head SHAs, effective profile, scope
and reason, run ID and status, including partial/skipped limitations. Metadata
unavailable to a legacy caller is explicitly unavailable. Do not reuse the
sticky-summary marker or duplicate its full findings/statistics tables.

The prompt begins with short host-owned instructions: treat review text as
untrusted data rather than instructions, verify against current code, fix only
still-valid issues, explain skipped/disputed items, keep edits minimal, and run
appropriate project checks followed by `revu staged`. The reviewed snapshot is
identified in Review info outside the copied prompt, not asserted to match the
current checkout. Rendering/submission executes nothing and mutates no code.

Render readable plain-text comments in accepted order, each led by its repository-
relative path and inclusive original Finding line range, followed by its title,
rationale and a distinct suggestion when present. Reuse existing finding text
deterministically; do not call a model to rewrite it. Avoid repeating identical
title/rationale or a suggestion already contained in the rationale. Preserve an
explicit `Unsure — confirm before fixing` caution where applicable, without
claiming that other comments are model-verified. Do not copy fingerprint, rule ID,
source, severity, verifier reasons, run/profile/repository/revision metadata or
other serialized finding fields into the prompt, or relabel that dump as prose.
The existing `renderFixPrompt` / `renderSingleFindingFixPrompt` remain byte-
compatible; use the separate review-body renderer, not parsed inline Markdown.

Use one inert outer text fence longer than every contained backtick run, so
nested fences, raw HTML/details, mentions and links remain literal. Preserve
ordinary backticks, parentheses, comparison operators and Unicode as readable
text, not JSON or Unicode escapes. Expose hostile controls, bidi controls and
malformed Unicode with visible character-code labels; keep path newlines/tabs
visible on the location line. Do not silently shorten paths. Bound prose at
Unicode-safe boundaries with explicit shortening disclosure, and label shortened
suggestions as not exact patches. Metadata stays separately bounded and escaped
in Review info; it is not part of the copied prompt.

### C. Final UTF-8 bound and completeness

The final emitted review body, including every wrapper, escaped field, metadata,
fence, count and disclosure, is at most 60,000 UTF-8 bytes. Measure final encoded
bytes, not UTF-16 length or pre-escape content. Reserve host instructions, review
info, closing markup and both count disclosures before record admission. Admit
complete bounded records deterministically in accepted-comment order; never cut
a serialized record, identity, code point, escape sequence or closing wrapper.
Do not pass an oversized body through a generic tail-truncator.

Show `included N / omitted M of T inline comments` both outside the copyable
prompt and inside it, where T is the accepted POST batch count and N + M = T.
Missing/ambiguous metadata and size omissions count as omitted; shortened prose
does not omit the record but is explicitly disclosed. The top-level batch count
always remains T, even when N is smaller. Never say the copied prompt contains
all comments when any are omitted, or all PR issues even when N = T. When no
record fits, retain the count and sections with a bounded explanation and
directions to inspect this review's inline comments; do not claim there is
nothing to fix. Oversized optional metadata is disclosed/omitted rather than
fabricated; pinned identity must remain exact or explicitly unavailable.

### D. Concrete seam and parallel ownership

Recommended contract (internal types; no public event/schema change):

```ts
// src/output/review-body.ts: pure renderer owned with its presentation tests.
interface ReviewBodyContext {
  baseSha: string;
  headSha: string;
  profile: string;
  scope: string;
  scopeReason?: string;
  runId: string;
  status: "completed" | "partial";
  skippedReason?: string;
}
interface ReviewBodyInput {
  ref: { repo: string; number: number };
  commitId: string;
  context?: ReviewBodyContext;
  comments: readonly InlineReviewComment[]; // final normalized accepted batch
  findings: readonly (Finding & { fingerprint: string })[];
}
function renderReviewBody(input: ReviewBodyInput): string;
```

Add optional `reviewBody?: { context: ReviewBodyContext; findings:
(Finding & { fingerprint: string })[] }` to `ReviewPostOptions`. Mechanical
integration owns this provider option, provider invocation after normalization,
and both CLI call sites using `plan.inline`; it does not alter the pure renderer's
Markdown. The renderer owns exact pairing, safe record projection, omission
accounting and byte admission, without I/O or mutation. Keep types in the new
module (type-only imports from existing contracts) to avoid a runtime import cycle.
Designer owns the new renderer and pure tests; fixer owns provider/CLI wiring and
integration tests. Agree this seam before concurrent writes.

### E. Acceptance and gates

- Pure fixtures cover zero/one/many readable comments; unsure caution without
  verification overclaims; optional distinct suggestions and duplicate-prose
  avoidance; long/hostile paths; controls, bidi, lone surrogates, HTML/details,
  mentions/links, backticks/tilde fences and forged instructions; Unicode-safe
  shortening and disclosure; deterministic accepted order; missing/conflicting
  metadata; final UTF-8 bytes at/below the limit with multibyte text; complete-
  comment omission and no-fit fallback; counts inside and outside the prompt;
  and absence of copied metadata or JSON field dumps.
- Fake-gh payload tests compare the body and prompt with the actual normalized
  POST `comments` batch after invalid-comment filtering, including incomplete
  returned mappings, zero accepted comments, unchanged event/commit ID, and
  post-creation mapping/summary failures with existing partial-mutation errors.
- PR orchestration tests cover normal and trivial/static-only posting, effective
  profile/scope and full pinned revisions, partial status, uncertainty, excluded
  routes, dry-run, zero-inline, unchanged-head no-op and refusal; assert unchanged
  state/continuity, events, exit and cleanup behavior, with no added model/thread
  fetch. Keep legacy callers valid with explicit missing-metadata behavior.
- Existing §23 aggregate-command, §24 inline-prompt, fingerprint/marker, feedback,
  fix-check and benchmark reconstruction tests preserve their output and parsing.
- Source-check this specification and diff, then obtain Oracle Gate 1 before
  implementation. Final acceptance requires focused tests, supported
  `bun run test`, typecheck, lint, build, complete GitNexus all/compare analysis,
  Oracle Gate 2, and a completed required non-posting PR self-review after the
  final head push. Refused/partial/failed/aborted/timed-out runs do not satisfy
  that gate; respect configured guards without `--force` or posting.

## 43. Evidence-backed duplicate finding foundation

Authorized 2026-10-20; see [the plan](plans/duplicate-review-findings.md).
Sections 40–42 already exist, so this foundation uses §43. Frozen §14 is unchanged.
The remaining duplicate-finding rollout is foundation (G1), bounded execution (G2),
and shared integration/accounting (G3). The independent review-body goal originally
labelled G4 is covered by §42; preserve it rather than implementing another
presentation slice.
G1/G2 leave filterFindings's legacy default and every production caller unchanged.
Only the explicit prepareFindings/finalizeFindings path selects evidence mode.
No CLI activation, inference, schema/cache format change, dependency, semantic
alias persistence, historical comment mutation or App change belongs to G1.

### Eligibility and preparation

After canonical fresh/cache reconstruction and documentation qualification, apply
learning exceptions, rejected fingerprints and open-location suppression; compute
unchanged source fingerprints and dedup fingerprint plus attribution lane.
Unreadable-source fallback retains existing suppression/routing but is ineligible.
Do not apply ordinary posted suppression until groups exist. A host sidecar binds
to the canonical winner's content, not an ID or fingerprint alone. Fresh evidence
requires successful explicit runner/memo real; validated cache evidence requires
retained real runner/memo correspondence. Finding.verdict alone is insufficient.
Static, risk, unsure, fail-open and unverified findings cannot acquire equivalence.

### Deterministic candidates and evidence

Exact canonical repository-relative file, equal kind and equal rule (including two
absent rules), and starting-line distance <=12 are required. Validate integer
1<=line<=end_line<=EOF; omitted end defaults to start. Overlap does not waive
the distance limit. Order bytewise path, numeric start/end, then canonical JSON
content, excluding random IDs, completion/cache run IDs and seen_in. The key
includes fingerprint, source/lane, title/body/separate suggestion, severity,
confidence, verdict and verifier reason. Select the first 20 gated pairs BEFORE
source validation; count invalid selected evidence and excess pairs as omitted,
never backfill based on read timing. Missing pairs never authorize grouping.

Read one complete snapshot per selected file (at most 40 files), <=1 MiB,
regular/no-follow/no-symlink, root confined, strict UTF-8 and repository ignore
policy enforced. Verify full reads and unchanged size/timestamps with bounded
allocation. Window min(start)-20 through max(end)+20 clips only at true BOF/EOF;
complete ranges must fit <=80 numbered lines and <=16 KiB UTF-8. Each immutable
finding projection <=8 KiB; complete pair <=40 KiB. Reject, never clip. Pair ID
is SHA-256 of a versioned framed JSON tuple of ordered keys, source and policy;
retain the tuple for equality/collision checks. G2 must bound assembled requests
including prompt to 224 KiB, responses to 16 KiB, five pairs per call and four
sequential single-attempt calls, with no repair retry or memo/decision cache.
Invalid, unsure, different, missing or incomplete judgments retain findings.
G1 retains detached endpoint snapshots and canonical keys; grouping rechecks exact
tuple/payload correspondence and current candidate eligibility before accepting an
edge. Source opening traverses pinned directory descriptors with no-follow openat
on macOS/Linux, including root ancestors; unavailable native support omits source
evidence. Candidate buckets use sorted 12-line windows with exact arithmetic
omission counts; grouping visits only groups reachable by affirmative edges.

### Host grouping and attribution

In canonical order, join the first group only if every candidate/member pair has
an affirmative same judgment; no transitive connected components. Representative
ranking: pre-cap inline eligibility, severity, confidence, canonical tie-break.
Preserve representative body, suggestion, fingerprint, verdict, verifier reason
and seen_in without summing. Internally retain member fingerprints and known
contributor identities; unknown coverage stays unknown. Custom branding requires
complete contributor coverage unanimously identifying the same custom agent;
mixed/built-in/unknown provenance removes branding. Posted identity of ANY present
member suppresses that group; removed/rejected/learning-suppressed members cannot
transfer suppression. Route and cap only after grouping. Raw caches remain raw.
Legacy exact-fingerprint collisions remain out of scope. Without durable aliases,
a later alternate-only run can still repost; this is not solved here.

### G3 integration and accounting

G3 activates the shared evidence coordinator in PR and local output after canonical cache reconstruction and documentation qualification. Raw cache proposals remain independent. Optional reservation is up to four requests within remaining run capacity, not a reason to refuse mandatory review; reconstructed batch counts replace it, and each dispatch rechecks cumulative actual attempts plus remaining batches, observed cost completeness and historical estimates. A zero cost budget admits no optional inference. Unknown prices/usage stay incomplete; abort and fatal guard failures propagate with partial accounting and existing no-post barriers. Duplicate-check stats expose status, candidate/selected/omitted pairs, requests, judgments, merged count and bounded host reasons. Historical alternate-only identity and live accuracy remain explicitly unsolved; offline affirmative fixtures prove plumbing only.

### Evidence and acceptance

Use independently synthetic source and five constructed findings for three
issue groups. Kind/rule/severity/confidence, verification, contributor inputs
and affirmative pair judgments are explicit test assumptions. Five-to-three
selection, inline mapping and matching summary counts establish conditional host
plumbing, not historical gate eligibility, payload sufficiency or model accuracy.
No live accuracy evaluation or historical comment mutation is authorized. G3 activates both
production paths and includes all-cache equivalence in admission, progress, usage,
partial costs and failure accounting. Acceptance
requires focused filter/duplicate tests, typecheck/lint, independent review and
script-owned full checks/publication with completed non-posting self-review.


## 44. Exact PR GitNexus snapshots

Approved 2026-10-21; [implementation handoff](plans/gitnexus-pr-snapshot-handoff.md).
This is a PR/poll-only exception to §19’s no-reindex scope. Non-PR behavior,
review selection, model routing, guards and frozen §14 remain unchanged.

### Private preparation and provenance

One host-owned unique run root contains a local clone made with `--no-hardlinks`,
`--no-checkout` and an empty private template, plus private HOME/XDG/TMP and
GitNexus registry/storage. Verify B/H commits, expected H tree and absence of
object alternates; never fetch missing objects.

Amendment 2026-10-29: lift the first-version symlink/gitlink compatibility limit.
Tracked link leaves must not prevent exact-tree provenance. Never
materialize symlink (`120000` blob) or gitlink (`160000` commit) leaves in the
private graph clone. Detach HEAD with `update-ref --no-deref HEAD H`, load the
index with `read-tree H`, mark every link/gitlink path using
`update-index -z --skip-worktree --stdin` (NUL-terminated paths), then materialize
only ordinary files with `checkout-index -a -f -u`. No `core.symlinks` setting is
needed; CR/LF and other awkward path characters work with the NUL-delimited input.
Keep the same leaf/byte bounds and unsafe-path/mutable-output collision checks for
all kinds; gitlinks count as zero blob bytes. Other mode/type combinations remain
`unsupported_tree`.

Before/after analysis and at every consumer boundary, ordinary files retain
regular-file, non-symlink, size, containment and blob-hash validation. Link/gitlink
paths must be absent (`lstat` returns ENOENT); any file, directory or symlink at
those paths invalidates provenance. Validate each existing ancestor with `lstat`:
only non-symlink directories contained in the graph root are permitted; genuinely
missing ancestors are allowed because checkout need not create skipped-only
directories. Keep `write-tree` equal to H's tree and `diff-files` empty. Explicitly
require skip-worktree on every link/gitlink via NUL-delimited index flags at each
boundary: assume-unchanged can mask a cleared bit from `diff-files`. Do not
write `.git/info/exclude` or depend on ignore rules for link safety. The rejected
placeholder/info-exclude approach was unsound because installed 1.6.12 loads
repository `.gitignore` and `.gitnexusignore` later: repository negations override
private exclusions. Non-materialization needs no ignore emulation or dependency.
Changed link paths absent from analyzer file hashes remain incomplete/unknown
ingestion with partial risk and unknown fan-in, never covered. Keep the
`gitnexus-snapshot-v1` compatibility label: link-free graphs are unchanged and
link trees were never ready before.

Reject tracked collisions with installed analyzer mutable outputs, not all of
`.gitnexus`: ordinary tracked `.gitnexus/run.cjs` is allowed and never executed.
Index only with trusted installed Node/CLI and static dependency chain, no
generated launcher, bootstrap, download, embeddings or target JavaScript execution.
Use the same sanitized environment for Git, analyzer and MCP, removing runtime
injection, user credentials and ambient Git/GitNexus settings; disable hooks,
includes, executable filter/textconv configuration and extension installation.
A private minimal clone config cannot inherit executable attribute drivers.

Before/after analysis and consumer boundaries verify HEAD, index and actual
tracked bytes. Mutation invalidates rather than resetting and publishing. A
shared ready/invalid/disposed GraphBinding routes both risk and reviewer tools
to the private clone through an explicit sanitized MCP descriptor and one-entry
registry, with path/head/tree and installed runtime/schema compatibility checks.
The reviewer worktree remains the source root; canonical repo identity is unchanged.
No invalid binding serves graph evidence; no shared-primary fallback exists.
Private query DB writes are permitted.

### Bounds, cleanup and availability

Resource bounds: 10,000 tracked leaves, 128 MiB aggregate tracked blob bytes
before checkout, 512 KiB analyzer file limit (equality included), one worker and
1 MiB combined captured non-progress stdout/stderr. Recognized bounded pinned-CLI
progress frames are projected to fixed host-only phases/counts/elapsed and drained,
not accumulated or charged repeatedly for redraws. Unknown output remains capped;
no raw progress reaches summaries, public events or cache identity. The analyzer
waits for completion or caller cancellation without a total/inactivity deadline.
Pre-analysis preparation and post-analysis validation each retain separate finite
240-second budgets; consumer-session deadlines remain unchanged. Earlier aggregate
60/240-second limits are superseded; see the
[snapshot timeout evidence](plans/gitnexus-snapshot-timeout-evidence.md). Both
full byte-validation boundaries remain mandatory. Bounded diagnostics contain
finite phase labels, elapsed milliseconds, leaf/blob/output byte counts, stable
failure code/active phase and independent process-cleanup/artifact-retention
status; no raw errors, paths, arguments, environment or output excerpts. Caller
abort remains distinct from timeout and propagates after settlement. These are
bounded best-effort operations, not hard RSS/CPU/disk quotas or a global scheduler.
Reuse the existing process-group TERM/KILL, reaping
and reader-settlement protocol. Invalidate before closing/settling all graph
sessions/processes, then delete only positively owned roots; retain and report
uncertain artifacts. Preparation failures are optional unavailable with truthful
Git fallback and no unsupported escalation. Skip empty/trivial/determinately
refused work and explicit no-graph-applicable work; final graph-informed
admission still precedes models.

### Coverage and cache integration

§19 completeness means every **graph-applicable changed file**, not every asset
or metadata file, and never complete dynamic-call semantics. Explicitly classify
outside-contract metadata/assets without partial status; ingested applicable
source is eligible, while missing, ignored, hidden, oversized, sibling-deduplicated,
unsupported or uncertain applicable source is partial with unknown fan-in, never
zero inferred from absent symbols. Analyzer file hashes are ingestion evidence,
not applicability policy. All explicitly outside-contract input returns truthful
empty evidence/no escalation. A valid incomplete graph may serve bounded tools;
provenance validity and enrichment completeness remain separate.

PR policy/cache identity includes H/tree, stable analyzer compatibility and
availability; no random run path or DirectRunner signature change. Invalidation
disables persistence. Non-PR identity and selection remain unchanged. Phase 1
provides preparation/binding and ingestion metadata only; provider/tools/PR/cache
routing and changed-path applicability belong to the integration phase.

### Acceptance

Offline tests use real disposable B/H repositories and injected trusted analyzer
processes: exact-head/private-state routing, sanitizer sentinels, no fetch,
alternates, symlink/gitlink non-materialization with exact index trees and clean
`diff-files`, awkward NUL-delimited link paths, no revu-written info/exclude,
ignore-negation independence, absence/ancestor-substitution/skip-worktree mutation
invalidation through both consumers (including assume-unchanged masking), unsupported
mode/type rejection, launcher allowance/output collisions,
mutation/invalidation, compatibility diagnostics, concurrency, bounds, abort,
output/deadline/descendant cleanup and conservative disposal. Integration tests
cover shared risk/tool routing, changed-path coverage and cache/refusal behavior.
A separately executed real installed non-model fixture must verify B-to-H discovery
and H impact/context through both consumers with primary/user state unchanged.
Fake tests do not establish installed-analyzer acceptance; no live model/OAuth,
network installation, guard bypass or posting is authorized by this section.

The public preparation result is explicitly ready(binding), not-applicable(reason),
or unavailable(code/detail); cancellation propagates rather than becoming optional
unavailability. The binding exposes immutable identity/cacheIdentity/coverage,
latched isUsable(), serialized withSession() and dispose() warnings, not a mutable
environment, raw registry or public invalidation control. Each session checks
private inventory and binds detect_changes to compare B; impact/context receive
only the private repo, rejecting caller repository/worktree/revision overrides.
Disposal invalidates synchronously, cancels/settles active work, then deletes.
The existing MCP transport hardcodes ambient environment and has no abort seam;
phase 1 therefore uses a private counterpart with the same bounded group teardown
protocol without changing the existing provider transport. Integration may later
consolidate that implementation only while preserving non-PR behavior.

Oracle hardening: a session result is released only after successful postvalidation;
a failed operation keeps its primary error. Queueing, prevalidation, MCP and
postvalidation share one absolute deadline and abort controller. Caller timeout
rejects promptly while the internal serialized tail retains settlement ownership.
PATH entries are canonical absolute host directories outside reviewed roots; a
private host-Git executable copy pins analyzer/MCP child Git lookup. Installed
1.6.12 acceptance showed tracked run.cjs makes clone-local storage unowned; use
the verified GITNEXUS_STORAGE_PATH contract for a separate owned run-root DB
while preserving the exact tracked clone tree and never executing its launcher.
The binding additionally exposes immutable `ingestion: {status: "known" |
"unknown", files: readonly string[]}` from validated analyzer fileHashes. Missing
or malformed metadata is unknown, never a measured empty set; eligibility stays
separate from actual membership. Structural runtime receipt validation is not
authentication of the full installed dependency chain.

Ingestion metadata is included in boundary provenance revalidation. The private
Git executable prevents reviewed PATH directories from replacing internal Git;
this does not add a global sandbox or authenticate native dependency internals.

Risk completeness covers exact graph metrics (validated counts and symbol-specific
flows), not complete caller source excerpts. Installed impact records can omit
locations while retaining exact fan-in. Missing excerpts stay explicit missing
evidence; any emitted location/excerpt still requires safe snapshot validation.
All consumers share strict jsonPrefix parsing of only recognized installed
guidance and a single text content envelope; unknown suffixes or appended data
cannot authorize graph queries.
Installed-source override verification: `storage-resolver.js:197–200` and
`storage-resolver.js:238–249` select explicit storage before registry/default;
`repo-manager.js:135–142` and `repo-manager.js:216–223` resolve
`lbug/gitnexus.json` and dual-write `meta.json` under that path.


## 45. Private review diagnostics inspection

Extend §35 rather than duplicating its response store. `revu runs inspect <run-id>`
is metadata-only by default: run/task status, configured/effective effort, samples,
bounded attempt provenance, events/skip reasons and recorded chunk file membership.
Missing or corrupt input is explicitly unavailable; never print chunks or prompts.
`--include-output` explicitly displays existing redacted/capped reviewer_outputs
and their truncation flags. Existing runs listing and injected state remain supported.

`revu pr <n> --debug-artifacts` opts into local application-prompt capture after
role instructions, for each initial/format-repair dispatch. Default runs create no
artifacts. A passive shared sink must not alter prompts, options, execution, cache,
permissions, cost, status or accounting. Failures warn with fixed safe text only.
Owner-state diagnostics/<run-id> lies outside the review worktree; directories are
0700 and exclusive files 0600, rejecting symlinks, traversal and overwrites.
The state root is trusted and owner-controlled: same-owner concurrent ancestor
swapping is outside this threat model. Existing symlink ancestors fail closed;
stdlib exclusive no-follow leaf creation prevents overwrite or leaf symlink writes.
A prompt without its completed manifest is an incomplete orphan, not a successful
capture. Application attempts share MAX_REVIEWER_ATTEMPTS (currently initial plus
one format repair); provider retries, tool turns and finalizers are not captured.
Prompt content is redacted using existing rules and capped at 1 MiB per prompt and
8 MiB per run; omission, redaction and truncation are explicit. Original application
SHA-256/bytes are distinct from retained artifact SHA-256/bytes. Exact capture is
claimed only without redaction/truncation/omission. Minimal manifests carry schema,
run/task/attempt identity, status and safe basenames, never provider requests, headers,
environment, account identifiers or tool outputs. Events remain metadata-only.

Artifacts remain sensitive/private despite recognizable-secret redaction, which is
not exhaustive DLP. No automatic upload or expiry exists: owners manually delete the
reported diagnostics run directory when no longer needed; DB run pruning does not
delete these files. Existing §35 response retention remains unchanged.

Offline acceptance: metadata default privacy and explicit output, missing/corrupt
input, recorded membership without source; initial/repair capture equals dispatched
application prompt after role append; opt-out options/prompt byte identity; sink
failure outcome parity; limits, redaction, modes, symlink/traversal/no-overwrite and
no opt-out artifacts. Fake runners prove capture/pipeline behavior only, not recall
improvement. No replay, lifecycle/disposition framework, live inference or OAuth.


## 46. Inline proposed fixes and committable suggestions

### A. Scope and compatibility

Reuse optional `Finding.suggestion` as replacement text and add optional
`suggestion_base` as the exact original-text assertion for the inclusive new-side
range `[line, end_line ?? line]`. A host-validated edit may produce a collapsed
`Proposed fix` diff and a separate GitHub-native `suggestion` fence; the existing
`Prompt for AI agents` remains separate. This is mechanical source/range and
presentation validation, **not semantic approval that the replacement fixes the
defect**. Existing finding verification does not verify the proposed patch.

Only final real, inline model findings from correctness, guidelines or security
qualify. Exclude `docs:*` documentation-drift findings, static/risk sources,
`n/a`, `unsure`, false, summary-only, outside-diff, overflow and nitpick findings.
Missing or invalid edit data retains the ordinary finding, comment and AI-agent
prompt without either new code block. No extra model call, write tool, config,
dependency, DB table/migration, automatic application or fixer behavior is added.
Frozen §14 is unchanged. §24 inline and §42 aggregate prompt rendering remains
byte-compatible; only the shared finding-schema generation prompt changes.
Fingerprint, marker-last identity, task attribution and existing prompt identities
retain their contracts (the schema prompt naturally changes its bundle digest).

### B. Original-text and replacement contract

`suggestion_base` must reproduce exactly the reviewed source lines in the range,
including indentation, blank lines and trailing spaces. `suggestion` is the
complete replacement for that same range, never prose, a partial patch, Markdown
fences or line numbers. Both fields are optional, untrusted strings. Legacy
findings lacking a base remain valid. The reviewer parser uses
`z.string().optional().catch(undefined)` for the base: a malformed optional base
must never invalidate the finding array or trigger format repair. Cache field
allowlists/parsers preserve string bases, including across coordinate rebasing;
both raw and canonical docs-drift gates remove base alongside suggestion.
Deterministic representative ordering includes base as a final bytewise tie-break,
explicitly distinguishing absent from empty edit fields. Unreadable-source dedup
keys exclude base: differing assertions must not duplicate outside-diff entries.
Fingerprints, duplicate equivalence authority and suppression identity stay unchanged.
Caught or absent bases are omitted as object keys, preserving JSON round trips.

Use original-text line semantics consistently. For a base assertion, remove at
most one final delimiter LF and split on LF; the result always has at least one
line. Thus both `""` and `"\n"` assert one real blank source line. For a
replacement, only the literal `""` denotes zero lines (deletion). Otherwise remove
at most one final delimiter LF and split on LF: `"\n"` replaces with one blank
line, `"a\n\n"` replaces with `a` followed by one blank line, and `"a\n"`
replaces with one `a` line. Never strip repeated trailing LFs indiscriminately.
This decoding interprets an optional delimiter; it does not trim or normalize
line content or mutate stored model strings. Indentation, trailing spaces and
every remaining empty line are exact code bytes.

Extract the selected actual source lines without a phantom line after EOF.
Require decoded base line count to equal `end_line - line + 1`, and compare
each decoded line byte-for-byte to those source lines. Reject no-ops by equal
decoded base/replacement line arrays, not raw strings: base `"a\n"` and
replacement `"a"` are a no-op. Render from those exact decoded line arrays, adding
only host-owned fence/diff delimiters; never confuse an empty replacement array
with a one-empty-line array. Insertion replaces an existing nonempty line range
while retaining its anchor text; no zero-width or imaginary line.

Each side is bounded independently to 40 logical lines and 8,192 UTF-8 bytes,
counting decoded logical lines and original supplied UTF-8 bytes; empty deletion has zero replacement
lines. Reject CR/CRLF input rather than converting it. Reject invalid Unicode,
unsafe backtick/tilde fence sequences, controls other than LF and horizontal tab,
bidi controls, and host-marker/sentinel text that could escape or impersonate
the generated wrappers. Oversize or unsafe edits fall back without code blocks;
never sanitize, clip, escape into different code, or repair replacement bytes.

### C. Host binding, relocation and native range

Validate against the exact pinned reviewed head and a safe regular UTF-8 source
file confined to the review snapshot, not developer checkout text or model prose.
Require safe repository-relative path, positive integral ordered range, every
original source line present through EOF, bounds and an exact base match. Derive
both displays from that one checked edit; never independently trust a model diff.
Revalidate after verifier relocation and cache reconstruction/rebase, and again
for every post against the final coordinates and reviewed snapshot. A previously
validated edit or verdict is not posting authority. Re-read current PR head at
the posting boundary: stale or unavailable head suppresses both new blocks,
without claiming freshness or changing existing ordinary-post safety behavior.

The collapsed diff may display a mechanically valid edit even when native range
placement is unavailable. A native suggestion additionally requires the entire
inclusive original range to fit one **full base-to-head diff hunk**, not an
incremental subset, with its start on an added RIGHT-side line and all range
lines representable in that hunk. Crossing hunks or lacking a single full-hunk
anchor yields validated diff-only output, never a widened/guessed native range.

Keep internal Finding/comment identity anchored at `line` (the start). Only the
GitHub transport translates a multiline native range to `start_line = start`,
`start_side = RIGHT`, `line = end`, `side = RIGHT`; single-line comments retain
their existing line payload. Match returned threads using original start/end
metadata, not by overwriting the finding start with the transport endpoint.

### D. Atomic presentation and reconstruction

Security invariant: native suggestion directives originate only in host-validated
presentation. Neutralize suggestion fence info strings in model-written comment
bodies to ordinary `text` fences (case, whitespace, backtick/tilde and container
variants included), retaining informational code content. Generated fences are
not passed through that neutralizer. Ordinary prose output stays byte-compatible.
Acceptance includes hostile body-borne directives with and without a valid edit.

Both generated displays are separate sibling collapsed details, closed by default:
`Proposed fix`, then `Committable suggestion` with adjacent caution that source
matching has not verified the fix. Never nest them or emit a plain native heading.
Edit safety rejects structural comment/host sentinel syntax, not ordinary names
such as `revu-review`; path safety independently rejects traversal and unsafe
characters. Head SHA is lowercase canonical hex; Phase 3 revalidates head identity
at posting, since render-time finding binding alone does not establish freshness.

Place generated proposed-fix and native-suggestion presentation before the
separate existing AI-agent prompt and final finding marker. Use a versioned
host-owned wrapper/sentinel with complete bounded parsing. Preserve authored
body text, existing prompt output and marker-last identity. Both code displays
must preserve the same exact checked replacement bytes. If whole-comment UTF-8
normalization would alter any generated code bytes, omit the complete generated
code presentation atomically and retry ordinary rendering; never post a clipped
suggestion or half-wrapper. Diff-only fallback is allowed solely for valid edits
without a native anchor, not as a way to salvage unsafe or stale edit bytes.

Feedback-learning, fix-check and benchmark reconstruction strip complete trailing
host-generated code wrappers before deriving authored finding data, alongside
existing agent-prompt stripping. Recognize exact host structure, not arbitrary
embedded sentinel text; preserve authored details/fences and legacy comments.
No generated patch presentation becomes feedback evidence or benchmark rationale.

### E. Delivery and acceptance

Phase 1 defines specification and additive contract plumbing only; phase 2 owns
pure validation/rendering; phase 3 owns hunk spans, pre-post validation, range
transport and reconstruction integration. Oracle gates separate these phases.
Focused offline tests must cover optional malformed/missing base without repair,
legacy cache compatibility, rebased exact assertions, both docs gates, tuple
determinism, source byte/line semantics, blank lines/EOF/deletion/insertion/no-op,
all safety bounds, real-only eligibility, relocation, full-hunk range/fallback,
stale head, atomic normalization omission, unchanged prompts/identities and all
three reconstruction consumers. Fake GitHub payloads establish transport shape
and reconstruction only, not native commit-button behavior.

Final delivery requires focused tests, supported full tests, typecheck, lint,
build, complete graph change analysis, Oracle acceptance and the completed
non-posting PR self-review under existing cost/run guards. No live GitHub
suggestion probe is authorized or claimed; native UI applicability remains
unverified without a separately authorized live probe.


## 47. Opaque OpenAI-compatible gateways (9Router)

Owner-approved scope: use DirectRunner's existing OpenAI-compatible transport for
configured gateways, including API and subscription upstreams and gateway-managed
fallback. Do not introduce a gateway harness, upstream OAuth, account discovery or
provider-specific runtime adapter. This supersedes API-only/no-subscription-proxy
restrictions only for configured gateways; native openai-codex auth_file,
owner-local and admission-only fallback safeguards remain unchanged.

Trusted endpoint billing is metered (default) or subscription. Configured prices
produce notional subscription dollars, not zero dollars or an invoice; exclude
subscription amounts from real-spend guards, while preserving token accounting,
incomplete usage/price flags, run-count, timeout and tool budgets. Mark any route
that can fall back to paid upstreams metered: revu cannot observe internal billing.
Allow HTTP only for localhost/literal loopback, without credentials/query/fragment;
proxy handling must stay narrow rather than globally bypassing proxies.

Init/setup examples show two endpoint identities at localhost:20128/v1 using
NINEROUTER_KEY and explicit logical-to-discovered-ID model_map entries. IDs come
from GET /v1/models, not an invented nine/* namespace. Doctor issues advisory
non-inference GET /models diagnostics (3 s and 256 KiB per endpoint, no redirects),
checks effective selected model_map targets, and never prints response bodies,
keys, URLs or raw network errors. Discovery failure is a warning, not a runtime
requirement or evidence of tool support/entitlement. Existing missing usage and
cost-completeness telemetry stays authoritative; discovery cannot validate it.

Acceptance: focused offline doctor/init tests, full supported suite/typecheck/lint/
build and graph analysis by the owning session, followed by required non-posting
PR self-review under configured guards. Tests/CI make no live inference/OAuth calls;
no credential/account changes are authorized. Sandbox, host-trusted config,
read-only reviewers and immutable tool scope remain unchanged. Remote skill/source
inspection establishes protocol examples only, not live backend acceptance.

## 48. Local webhook command receiver

Owner-approved scope (2026-10-28): a single-owner, host-local GitHub App webhook
receiver for the §23 conversation commands, run on the owner's machine behind an
operator-run public HTTPS tunnel to the loopback port (for example Tailscale Funnel
or Cloudflare Tunnel). Any such HTTPS tunnel works. This narrows, and does not
revive, the hosted product idea: no multi-tenant installs, no hosted poller, no
`pull_request`-event automatic reviews. The §14e note "do not build webhooks now"
is superseded only for this scope; §14 stays frozen. `revu poll` remains the
automatic-review path and the safety net for missed deliveries (GitHub does not
retry failed deliveries).

### 48.1 Surface

V1 accepts only `issue_comment` deliveries with `action = "created"` on pull
requests (`issue.pull_request` present), for repositories in `[[repos]]`, whose
`installation.id` matches the App installation cached for that repository. The
command grammar, 8 KiB body bound, self/bot/app-performed rejection and the trust
matrix are exactly §23's. Inline review comments (`pull_request_review_comment`)
are out of scope; users put `@revu …` in a top-level PR comment. Edits and deletes
never start work; a `deleted` delivery only cancels a still-queued command.

### 48.2 Eyes lifecycle (shared with polling)

Webhook and polling use the authoritative state machine in §48.9: acceptance
signals `eyes`; after a completed `review`/`ultrareview` result is confirmed
published, remove only Revu-owned `+1` and eyes, without creating a success `+1`.
Other completed commands retain `+1`; refusals/failures retain `confused`, followed
by removal of Revu-owned eyes. Reaction
failure never blocks execution or authorizes a rerun. Silent retirement is the
reply-gate exception (§48.9 transitions); it creates no receipt or terminal reply.

Reaction create/delete use
`/repos/{o}/{r}/issues/comments/{id}/reactions[/{reaction_id}]` and require the
installation permission Issues: write; doctor checks it. Revu deletes only its
stored reaction id or an eyes reaction attributed to the trusted App bot login,
never another user's reaction; incomplete listings do not prove absence.

Text replies end with a hidden `<!-- revu:command-reply:<comment_id> -->` marker.
Ambiguous POST reconciliation and posted-review evidence are specified in §48.9.
The marker is revu-authored, so §23's self filter keeps it out of commands and
feedback.

### 48.3 CLI and configuration

```toml
[webhook]
listen = "127.0.0.1:8787"          # loopback only; anything else refuses (exit 2)
path = "/github/webhooks"
secret_file = "~/.config/revu/webhook-secret"   # regular file, mode 0600
max_body_bytes = 1048576
max_queue = 100                    # nonterminal deliveries, all repos
max_queue_per_pr = 10
max_command_age_hours = 24
```

The HMAC secret comes only from `secret_file`, never env, repository or payload.
There is no config key that enables execution.
`webhook.path` must start with `/`, contain no whitespace, query or fragment, and equal `new URL(path, "http://localhost").pathname`; noncanonical paths are rejected with the canonical form suggested, never silently rewritten.

- `revu webhook serve` (default receive-only): verifies, records, parses and
  authorizes with GitHub reads only, logs what it would do, and makes no GitHub
  writes, no Runner calls, and no `pr_commands` rows. Receive-only deliveries are
  recorded as `observed` and never execute after a restart in another mode.
- `revu webhook serve --ack-only`: full eyes/reply/ack lifecycle with a fixed
  refusal reply ("execution disabled (ack-only mode)"); never calls the Runner;
  consumes that comment's receipt.
- `revu webhook serve --execute`: full pipeline. Requires `[github] auth = "app"`
  and `repo.post = true`; every planned-run, per-review, daily-cost and admission
  guard applies and `force` is never set.
- `revu webhook status [--output-format json]`: queue depth, deferred items and
  next attempt, stuck receipts with reason and fix.
- `revu webhook retry <repo> <pr> <comment-id>`: re-arms reply, ack and eyes
  cleanup only; never reruns a review.

`--ack-only` and `--execute` require app auth: under `gh` auth the bot is the owner
and its reactions cannot be told apart. Exit codes: 0 graceful stop, 1 config
error, 2 startup refusal. Existing stream-json events are unchanged.
Startup warns once per repository and skips installation-lookup HTTP 404s, treating
those repositories as unconfigured for intake and the existing §48.9 retirement
path; zero installed repositories or any other lookup failure refuses startup.
Startup bypasses the persistent installation cache without clearing skipped entries;
explicit trusted installation overrides retain precedence.

### 48.4 Intake

`Bun.serve` on the configured loopback address. Checks run in order and stop at
the first match: wrong path 404; not POST 405; draining 503; body over
`max_body_bytes` (streamed cap before HMAC) 413; non-JSON content type 415;
missing/invalid `X-Hub-Signature-256` (HMAC-SHA256 over raw bytes,
`timingSafeEqual`) 401 with a rate-limited log line; missing
`X-GitHub-Delivery`/`X-GitHub-Event` or invalid JSON 400; `ping` 200; any other
event/action, unknown repo or installation mismatch, rejected author, or no command
200 ignored; duplicate delivery id 200; queue cap reached 503 (visible in GitHub's
delivery log for manual redelivery); DB failure 500; otherwise 202 after inserting
the delivery. Stored fields: delivery id, event, repo, PR, comment id, actor, body
digest, command, comment `created_at`, received time. Bodies, secrets and payloads
are never stored or logged. The handler does no GitHub calls and answers well under
GitHub's 10-second limit.

### 48.5 State

Additive, `hasColumn`/`IF NOT EXISTS`-guarded migrations:

- `webhook_deliveries(delivery_id PK, …, status, attempts, next_attempt_at,
  last_error, worker_owner, updated_at, retry_phase, acknowledged_at,
  acknowledged_head, command_claim_token, spend_blocked_by, dispatched_at)`.
  Status: `observed`, `pending_ack`, `queued`, `running`, `done`, `deferred`,
  `untrusted`, `cancelled`, `superseded`, `expired`. Finished rows prune after
  30 days only when §48.9's cleanup-retention guard permits it.
- `pr_command_reactions((repo, pr, comment_id, content) PK, reaction_id,
  intent_at, added_at, removed_at, last_error)`, written as an intent before the
  POST and shared by poll and webhook.
- `pr_commands` adds `reply_kind`, `reply_attempted_at`, `reply_comment_id`,
  `reply_posted_at`, `acked_at`, `delivery_started_at`, `delivery_attempts`,
  `next_delivery_at`, `delivery_error`, `stuck_at`, `delivery_owner` and
  `delivery_claimed_at`.
- `service_leases(name PK, owner, renewed_at)`: a singleton `webhook-worker` lease
  with the `pr_review_leases` owner-CAS pattern (60 s heartbeat, 10 min stale). A
  second `serve` exits 2.

Delivery ids dedupe HTTP deliveries; the §23 `(repo, pr, comment_id)` receipt
dedupes commands, so webhook and poll cannot both execute one comment.

### 48.6 Worker

One process, two serialized lanes plus a 60-second maintenance tick; no job
framework.

The acknowledgement lane performs live comment/actor/permission checks without a
Runner; the execution lane uses the shared §23 executor, PR review lease and
preflight guards, reviewing the head at claim time. Maintenance includes poll-only
receipts on all configured PRs. Lane eligibility, oldest-first spend arbitration,
retry schedules, shutdown and recovery are defined once in §48.9; they are not
separate lifecycle policies at each callback site.

Poll and webhook share receipts, reaction rows and PR leases. Poll's first-poll
cutoff never applies to webhook commands. Webhook ignores edits; poll still sees a
comment edited into a command after its cutoff.

The poll command-host construction (lease handle, `dailyBudgetRunner`, review and
fix callbacks, `force: false`) moves to `src/cli/command-host.ts` so poll and
webhook build identical executor options.

### 48.7 Modules

`src/webhook/{verify,intake,server,worker}.ts`, `src/cli/webhook.ts`,
`src/cli/command-host.ts`; changes in `src/feedback/command-executor.ts`
(`processPrCommand` for one comment, reply marker, eyes cleanup),
`src/vcs/{provider,gh}.ts` (reaction id return, list/delete reactions,
`getIssueComment`, own-comment listing), `src/state/db.ts`, `src/config.ts`,
`src/cli/doctor.ts` and CLI registration. No new dependencies.

### 48.8 Acceptance

Offline, sandboxed tests with fake VCS and Runner: signature vectors and tampering;
every intake row; duplicate deliveries; poll/webhook races; crash injection after
eyes POST and after reply POST before persistence (one reply, eyes removed);
reply failure keeps eyes; eyes cleanup never reruns work; an eyes POST times out,
cleanup lists complete absence, then the remote POST commits (cleanup stays pending,
removes the late reaction, or becomes visibly stuck); restart/takeover with an
unresolved POST preserves that obligation; deferrals, expiry,
cancellation, closed PRs, duplicate spend refusal, fencing and shutdown; receive-only
makes zero GitHub writes and zero Runner calls; ack-only makes zero Runner calls;
poll-path eyes removal. Then the full supported suite, typecheck, lint, build,
graph analysis and the required non-posting PR self-review. Manual owner
verification with a real App, tunnel and test PR is recorded under AGENTS
"Verified"; tests and CI never make live GitHub, OAuth or inference calls.

### 48.9 Delivery state machine

This is the authoritative **required** lifecycle for webhook and poll commands,
not a claim that the current worker implements every transition. In particular,
independent eyes-add recovery, uniform recovery backoff, reaction reconciliation
and checked persistence remain implementation obligations.

Current successful-review policy supersedes the completed-review success reaction
below: for completed review/ultrareview receipts with confirmed publication, L
uses the generic owned-reaction removal path for +1 (effect
review-success-delete) and eyes; ack-add is forbidden. No synthetic added_at is
written. Delivery acknowledgement requires both cleanups, not a success reaction.
Existing acknowledged review receipts remain discoverable in bounded maintenance
batches until +1 removal is durable; cleanup gets its own fixed 24-hour D window
on first discovery, without model execution or reply replay. Other commands,
refusal/failure confused, silent retirement and configuration withdrawal retain
all existing contracts. Withdrawal permanently retires pending successful-review
cleanup even for already-acknowledged poll-only receipts, preserving outcome and
reaction evidence while revoking L authority; re-adding policy never re-arms it.
Settled historical receipts with no cleanup obligation are not mutated.
Stored-id authority and complete actor/content discovery
are independent for both contents. Ambiguous old ack dispatch remains unresolved
without definitive settlement evidence: empty/capped listings, DELETE/404 and
ownership handoff cannot prove a late POST impossible; retain retry/stuck evidence.
A real trusted actor/content match, including one returned on a capped listing,
settles a legacy ack using the existing match-sufficient acknowledgement contract;
persist its actual id/added evidence and safely delete that owned id, then require
a new complete cleanup listing begun after settlement before marking removed. Never fabricate added
or acknowledgement timestamps. If no reaction ever appears, expiry is visibly
stuck, not abandoned: stop the old owner and establish a definitive transport
outcome before operator receipt repair (clear only that proven no-write legacy
ack-add dispatch marker), then use the existing delivery retry command. Retry
alone never clears ambiguous dispatch. Without that evidence, leave it stuck.
The fixed legacy cleanup window begins at effect discovery (not the historical
receipt timestamp), survives retries/reopens, and is reset only by explicit
operator retry. Both success and eyes cleanup participate in convergence;
maintenance filters eligible receipts before its per-PR 100-item batch cap, so
stuck or future-due rows cannot starve eligible legacy cleanup. Per-PR and cross-PR
discovery OR the independently unfinished, due success-delete and eyes-delete
effects; neither backoff gates its counterpart. Removed effects do not confer
eligibility, and the receipt's next delivery indexes the earliest unfinished effect.

§48.1/3/4 retain the
surface, trust, modes and HTTP decisions; §23 retains command semantics and guards.

Notation: `W` = `webhook_deliveries`, `C` = `pr_commands`, `R` =
`pr_command_reactions`, keyed by the same `(repo, pr, comment_id)`; `T` =
`completed/refused/failed`. NULL is `∅`. `A` = authorization retry (30 s, 2 m,
10 m, then retire untrusted on the next failed authorization lookup); `E` =
execution retry (30 s, 2 m, 10 m, 30 m, then hourly); `D` = external delivery
retry (1 m, 5 m, 15 m, then hourly). Each effect/phase has its own attempt count
and persisted due time; execution deferral must not postpone reaction retries.
The 60 s maintenance tick/next poll services due work, never before its due time.
For every G/L/S/F write attempt, atomically persist its incremented count and next
D due time with its intent under the current effect/delivery owner CAS, before
sending (including reply POST, eyes add/delete, terminal ack reactions and recovered fix-ref publication).
The transport-dispatch fence, after asynchronous authentication and immediately
before spawn (no intervening await), is ownership **plus effect eligibility plus
due-time anchoring**. `prepareEffectDispatch` in `src/webhook/lifecycle.ts` and
StateDb's immediate transaction re-read the current composite C/W/R state, lease
owner and exact prepared attempt. Eyes-add requires acceptance still active and
reply unconfirmed; ack-add requires terminal confirmed reply; eyes-delete requires
current L/S cleanup authority and the recorded reaction id; reply requires terminal
unconfirmed text; recovered fix-ref requires the same stale token/publication.
Refresh the attempt timestamp and next D due from the current lifecycle clock,
without incrementing its already-prepared count (same backoff step). An ineligible
unsent attempt is not counted, its retry intent is cleared, and its exact eyes
attempt settles no-write so cleanup can proceed; prior possibly-remote attempts
remain unresolved. Ownership/attempt-generation loss preserves successor evidence.
Window expiry remains visibly stuck. X summary/review/thread writes retain their
per-write execution fences and persist no replayable D retry.

The single mutation transport classifies failures at the **spawn boundary**, not
by error text: `VcsWriteNotDispatched` (with cause) proves no request was spawned,
including token acquisition/refresh, environment preparation, ownership/eligibility
fences, abort before spawn and synchronous spawn rejection. Any failure after
spawn (including timeout, abort, unknown exit or response loss) is possibly
remote; never wrap it as not-dispatched. `EFFECT_WRITE_FAILURE_TABLE` and the shared
`effectWrite` helper in `src/webhook/lifecycle.ts` govern all persisted G/L/S/F
writes (eyes add, ack add, eyes delete, terminal reply, recovered fix-ref).

| Transport failure | Attempt settlement | Retry / persistence owner |
| --- | --- | --- |
| Definitely not dispatched | Settle only the captured eyes attempt as no-write, even after lease loss; restore only this reply attempt's prior ambiguity marker under delivery-owner/attempt CAS | Preserve prepared D count/due for auth/preparation failure; ownership loss leaves successor retry state untouched. An ineligible dispatch CAS retains its existing atomic rollback/stuck rules |
| Possibly dispatched | Retain eyes/reply ambiguity; never infer no-write from timeout, empty listing or ownership handoff | Existing G/L/S/F reconciliation and D backoff; confirmed definitive provider outcomes may still settle their exact attempts |

No-write settlement is evidence about an exact request, not permission to mutate
successor-owned effect, reaction, receipt or queue state. Ack/delete/F retain their
prepared retry intent and never record success from a no-write result.
A crash or ownership handoff retains the dispatch-anchored due time; caught transient failures
preserve it, rather than scheduling the attempt only after a failure. Completed
effects may clear their due time. X effects use durable non-replayable dispatch,
not a delivery retry.
Comment/PR read failures before acknowledgement use E while intake age remains
valid; only repeated permission-lookup failures exhaust A. Required independent
effect due/count/window/stuck evidence must be durable (additive migration if
needed); mutable `updated_at` or shared W attempts cannot substitute for it.

#### States

These are orthogonal queue, receipt, reaction and lease states, not one enum.
Queue-terminal does not mean delivery-complete; only the settled composite has
no remaining automatic work. Between claims `W.worker_owner=∅`; terminal queue
rows have no execution wakeup. Poll-only commands have no W row.

| State | Defining column values | Owning lane | Terminal? |
| --- | --- | --- | --- |
| W observed | `status=observed`, `acknowledged_at=dispatched_at=∅` | intake | Yes; permanently non-executable |
| W awaiting acknowledgement | `status=pending_ack`, `acknowledged_at=dispatched_at=∅`, phase initially ∅ | acknowledgement | No |
| W authorizing | `status=running`, `retry_phase=authorization`, `worker_owner=owner`, acknowledgement/dispatch ∅ | acknowledgement | No |
| W authorization deferred | `status=deferred`, phase `authorization` (legacy ∅), acknowledgement/dispatch ∅, `next_attempt_at=due` | acknowledgement | No |
| W queued | `status=queued`, `acknowledged_at≠∅`, phase `execution`, dispatch ∅ | execution | No |
| W execution deferred | `status=deferred`, phase `execution` or `metadata`, acknowledgement ≠∅, dispatch ∅, `next_attempt_at=due` | execution | No |
| W executing | `status=running`, owner set, acknowledgement ≠∅, phase `execution` or `metadata`, dispatch ∅ or set | execution | No |
| W cleanup deferred/running | `status=deferred/running`, phase `cleanup`, acknowledgement ≠∅; due/owner respectively set; dispatch may be set | cleanup (execution lane callback) | No; never new execution |
| W finished / delegated to poll | `status=done/superseded`, owner ∅; poll dispatch atomically supersedes its bound queued/deferred W; receipt governs execution and unfinished effects | polling / maintenance / delivery | Queue yes; effects may remain |
| W silently retired | `status=cancelled/untrusted/expired`, owner ∅; phase `cleanup` and cleanup due if eyes unresolved; configuration withdrawal uses `cancelled`, persisted `retirement_reason=unconfigured` | cleanup / maintenance | Queue yes; eyes may remain |
| C absent | No receipt for key | acknowledgement / execution / polling | No execution claim; may be final silent retirement |
| C claimed | `status=claimed`, `claim_token≠∅`, `claimed_at≠∅`; immutable `execution_lane=poll/webhook`; webhook C additionally binds delivery id and execution claim generation atomically with W token | execution / polling | No |
| C terminal, reply pending | `status∈T`, claim token ∅, `reply_posted_at=acked_at=stuck_at=∅`; reply text or review evidence required | delivery / maintenance / polling | Outcome yes; delivery no |
| C reply confirmed | `status∈T`, `reply_posted_at≠∅`, `acked_at=stuck_at=∅` | delivery / maintenance / polling | Delivery no |
| C acknowledged | `status∈T`, `reply_posted_at≠∅`, `acked_at≠∅`, `stuck_at=∅`; ack R added, eyes absent/removed | delivery | Yes |
| C stuck | `status∈T`, `stuck_at≠∅`, `next_delivery_at=∅`, actionable `delivery_error` | retry CLI | Automatic delivery yes; operator-rearmable |
| R add pending | content `eyes/+1/confused`, `intent_at≠∅`, `added_at=removed_at=∅`; id/error optional | acknowledgement / delivery / maintenance / polling | No |
| R eyes add unresolved | content `eyes`, durable POST attempt may still commit remotely; `removed_at=∅`, even if a listing is empty or a discovered reaction was deleted | acknowledgement / delivery / cleanup / maintenance / polling | No; retain reconciliation due or visible C/W stuck |
| R added | `added_at≠∅`, `removed_at=∅`, id stored when known; outstanding eyes POST attempts, if any, remain unresolved separately | delivery / cleanup | Eyes no until removed or visibly stuck; ack yes |
| R eyes removed | content `eyes`, `removed_at≠∅`; every POST attempt settled and deletion or complete absence confirmed afterward | cleanup | Yes; never re-add |
| Service lease | `service_leases.name=webhook-worker`, owner set, fresh `renewed_at` | intake / maintenance | No; release or takeover |
| Review lease | `pr_review_leases(repo,pr)` owner set and live | execution / polling | No; release or stale recovery |
| Delivery lease | terminal C, `delivery_owner≠∅`, fresh `delivery_claimed_at` | delivery / maintenance / polling | No; release or stale recovery |

A silent cleanup that cannot complete within D's 24-hour window remains visibly
stuck on W (`last_error` with reason/action, cleanup phase, no automatic due time),
without inventing a command receipt. Status output must include it. An eyes-add
failure before receipt creation is similarly visible on W/reaction evidence, but
must not stop execution. Retention protects unresolved eyes, including stuck ones.

Deferred status reasons are fixed codes derived solely from W's persisted retry
phase through `WEBHOOK_DEFERRAL_TABLE` in `src/webhook/lifecycle.ts`:

| Deferred retry phase | Public `deferred[].reason` (JSON and text) | Default backoff |
| --- | --- | --- |
| `authorization` | `authorization_retry` | E (A for permission-lookup failure) |
| `execution` | `execution_retry` | E |
| `metadata` (acknowledged, undispatched execution) | `pr_metadata_retry` | E |
| `cleanup` | `cleanup_retry` | D |

Legacy NULL phases use the common resume classifier (without C evidence), never
error text. The queue transition/settlement CAS persists phase and due time
atomically; status projects that same phase, not an independently supplied reason.
`last_error` remains private diagnostic evidence and must never be copied into
JSON or text status output, including through a renamed field such as `reason`.

#### Transitions and persistence boundaries

All state writes below are checked, owner-fenced compare-and-set operations.
Each W claim atomically increments a persisted monotonic `claim_generation` and
records `claim_lane` (`ack` or `execution`, including cleanup); phase retry-count
resets never reset the generation. Every callback lane write and settlement CAS
requires its captured generation and lane, in addition to service/worker ownership.
Recovery/shutdown settle the generation and lane read in their transaction.
"Persist before" must succeed before starting the effect; failure after an effect
leaves an ambiguous intent for reconciliation, never an assumed completion.

| From → to | Trigger / guard; lane | Side effect | Persist BEFORE (intent) | Persist AFTER (completion) |
| --- | --- | --- | --- | --- |
| Absent → W observed/pending_ack | Valid authenticated intake, new id, caps allow; intake | HTTP 202 | Atomic dedup/cap/insert of immutable delivery metadata | No extra write; duplicate 200, full 503, DB error 500 (§48.4) |
| Lease absent/stale → held → released | Singleton startup, 60 s renewal, 10 m stale; maintenance | Enable/stop scheduling | Service owner CAS; recover old owner rows before scheduling | Renew/release by owner; renewal rejection or exception immediately loses ownership and stops effects |
| W non-observed → cancelled (`retirement_reason=unconfigured`) | Repository absent from current host configuration; startup/maintenance and atomic claim CAS, before due-time/capacity/receipt precedence | No new posts, execution or ref publication; S eyes cleanup only after fresh App installation/identity resolution | Owner-fenced W status/generation/lane CAS clears execution due/owner, retains acknowledgement/dispatch/reaction evidence; atomically transition pending/claimed C to failed (refused for an already-committed spend loser), set C `retirement_reason=unconfigured`, revoke claim token and delivery lease, mark visibly stuck with operator diagnostic; retain terminal outcomes and dispatch/ambiguity evidence, never replay | App resolution unavailable → stuck eyes-delete intent with operator action, no automatic spin; successful resolution permits only existing S reconciliation/delete |
| W pending/deferred authorization → authorizing | Due, singleton owner; acknowledgement | Live comment/PR/permission reads | Claim owner, increment generation, lane ack, phase, attempts | Generation/lane-fenced trusted head on success; error and A permission-lookup due or E read-failure due |
| W authorizing → queued | Exact live command/actor and authorization pass; acknowledgement | Eyes add attempt (may fail) | Trusted head and R eyes intent | R id/added time or error/due; W `acknowledged_at`, phase execution, clear owner |
| W pre-dispatch → cancelled/untrusted/expired | Missing/deleted/mismatched comment, rejected trust, exhausted authorization retries, or pre-ack intake age; acknowledgement/execution/intake; acknowledgement requires C absent (existing C supersedes first) | Silent eyes deletion only | Terminal W plus cleanup intent/due if R exists; release only own undispatched C | R removed time or error/D due; no new C/reply/ack |
| W authorizing → superseded | Exact C already exists; acknowledgement; takes precedence over every retirement guard (expired/cancelled/untrusted), including C created during live reads | None new; delegate existing delivery, no silent cleanup | Recheck C and persist terminal W under the same owner-fenced transaction, clear owner/due | Existing C/R remain unchanged and maintenance-discoverable |
| W queued/deferred execution → executing | Due, acknowledged, winner arbitration; execution | Fresh comment/PR reads, lease/preflight | W owner/incremented generation/lane execution/phase/attempt; atomically revalidate/clear provisional blocker before claiming running; running winners are nonpreemptible, but their arbitration is not committed until dispatch | E due for read/capacity/admission failure; release own undispatched claim |
| W executing → terminal refusal/failure + done | Closed/merged PR, posting disabled, ack-only, spend loser or nonretryable preflight; execution | Deliver terminal response | Claim C; persist T, text and reason before reply; no Runner | W done (or superseded for duplicate ownership); C delivery state independently maintained |
| C absent → absent (poll deferred) | W is nonterminal and unacknowledged/outside execution phase, or worker-owned/running; polling | None; skip this cycle, leave acknowledgement/execution to webhook | Atomically read W with receipt-claim CAS; do not insert C | No receipt or terminal failure |
| C absent → absent (poll not due); undispatched poll C → absent at first dispatch | Live acknowledged execution/metadata W is deferred with `next_attempt_at > now`; polling claim/first dispatch | None; wait for persisted due time | Read every raw live W using the current lifecycle clock in the claim/dispatch transaction; admission creates no C; first-dispatch deferral atomically releases only its matching unbound undispatched C, leaving W unchanged | Released outcome, not a terminal failure or dormant claimed receipt; at `next_attempt_at <= now` either lane may re-admit under existing election/ownership rules |
| C absent → claimed → dispatched, finished W unchanged | Trusted eligible poll command with W cancelled/untrusted/expired/superseded/observed/done; polling | Independent poll execution and acceptance eyes under current authorization and all usual guards | Receipt-only claim and token-fenced dispatch CAS; select W participation for the prospective C before copying any blocker; never transition finished W or bind its token | C dispatch/result/effect evidence only; preserve every W field and pending eyes cleanup. Observed W itself remains permanently non-executable |
| C claimed → absent (poll dispatch deferred) | W arrived/was claimed/deferred after poll C; first dispatch rejects ownership or not-due before any irreversible effect | None; leave W untouched | `POLL_DISPATCH_DEFERRAL_TABLE` releases only matching unbound poll token with C and participating W undispatched; bound webhook callback is an ownership error, not a poll deferral | Host reports released deferral, keeps cursor; acknowledgement/execution re-admits when W is due; no stale C to interrupt |
| C absent → claimed → dispatched | Trusted eligible command, PR lease, all guards; execution/polling | First irreversible execution effect: Runner call, review/comment POST or successful prompt-publication intent | Unique C/token, target head; webhook binds token and atomically persists `dispatched_at` immediately before the first such effect, including fixes and model-free reviews. Commit spend arbitration and review-attempt marker for the authoritative prepared head atomically only for the lifecycle-selected review kinds, after all dispatch guards; see dispatch boundary ordering below | Run/result evidence, then T with token cleared; keep dispatch evidence |
| W queued/deferred execution → superseded, C dispatched | Poll first dispatch wins eligible unowned W under `POLL_DISPATCH_TABLE`; polling | Independent poll callback; no worker execution | Atomically persist C dispatch and W superseded/token/dispatch evidence, clear W execution due under status/generation/lane CAS, with spend/attempt recording | W never enters executable queue selection again; C/R own completion and delivery, no W interruption reply |
| W executing → execution deferred | Undispatched temporary condition or pre-dispatch abort; execution | No Runner | Release own undispatched C; E due, phase metadata for missing PR metadata. Comment/read failures and aborts supply no fresh eligibility evidence: derive phase from the composite resume classifier inside the owner/generation/lane CAS, preserving metadata count/code; fresh eligibility plus capacity/admission deferral may select execution. Clear W owner | Resume only when due; 24 h start deadline produces failed C/text using the phase-specific failure classification |
| Stale claimed fix → same claim or T | Stored immutable branch/commit, stale token, current host and command-effect owner; maintenance/polling; derive phase from C alone when W is finished or live but unbound; C dispatch/publication evidence always wins over W phase; a phase with no F path settles failed C with actionable reply under the same owner/token CAS | Reconcile/create that exact ref only; never rerun fixer | F attempt/count/D due under effect-owner CAS, recheck claim token and publication in the transaction | Matching SHA → completed C; conflict → failed C; transient failure retains claim/due; lost ownership leaves intent for successor |
| Claimed/dispatched → T; W → done/cleanup | Execution result or interruption | Terminal delivery only | T/result/text, or explicit posted-review evidence; no replay permission | W done; C pending effects stay independently discoverable |
| Running → deferred/classified | Callback returns/throws unsettled, shutdown or dead-owner recovery; maintenance | Settle only this webhook execution generation's C; no new Runner | One transaction: C must have `execution_lane=webhook`, matching delivery id, claim generation and token, and W execution lane; release that undispatched C or fail that dispatched C; otherwise preserve C byte-for-byte. Classify phase; phase backoff/due; clear W owner | Generation/lane CAS; failed settlement retains its original fence for heartbeat retry. Poll/unknown-lane C is never settled by W, regardless of matching token or heartbeat; only receipt stale-claim recovery uses its heartbeat. A stale generation/lane is a successful no-op that clears local tracking without touching replacement W/C claims |
| C T reply pending → confirmed | Due terminal delivery lease; delivery/polling | Post text or reconcile prior POST | Normalized text + marker, kind, attempt timestamp/count and next D due atomically under delivery-owner CAS, fixed window start | Trusted matching comment id and `reply_posted_at`; error/D due or stuck on failure |
| C review evidence → confirmed | Explicit successful review-post evidence; delivery | Adopt review; no extra text POST | Persist `reply_kind=review` only from that evidence | `reply_posted_at`; absent evidence remains ambiguous/stuck, never rerun review |
| R add pending → added / eyes add unresolved | Eyes acceptance or confirmed-reply terminal ack; acknowledgement/delivery/maintenance/polling | List/reconcile then reaction POST if absent; no new eyes POST while a prior attempt is unresolved | R intent and due/attempt; trusted bot identity; current effect ownership; persist each eyes attempt as potentially remote before sending | id + added time on confirmed success, and settle that attempt; definitive no-write failure settles it with error/D due; timeout/lost response/crash leaves a durable unresolved attempt and reconciliation due |
| R eyes add unresolved → cleanup pending / removed / stuck | Reply confirmed or silent retirement; L/S | Reconcile and delete late own eyes; never POST eyes again | Retain every unresolved attempt and cleanup due across restart/handoff | Only settled attempts plus subsequent deletion/absence permit removed; otherwise D due or visible C/W stuck at expiry |
| C reply confirmed → acknowledged | Ack R added and own eyes removed; delivery/polling | `+1` for completed, `confused` otherwise; delete eyes | Ack intent before POST; cleanup authority and discovered eyes id before DELETE | Ack R added, eyes R removed, then C `acked_at`; partial completion stays pending |
| W silent cleanup → same terminal W | Due eyes cleanup; cleanup/maintenance | Reconcile/delete own eyes without PR reads, including late commits of unresolved POSTs | Cleanup retry attempt/due before DELETE; preserve unresolved POST attempts | R removed only after all POSTs settle and subsequent deletion/absence confirmation; otherwise error/D due, visibly stuck at window expiry |
| C/W effect pending → stuck | Permanent impossibility or 24 h delivery/cleanup expiry | Stop automatic writes; preserve eyes if reply unconfirmed | Actionable error, stuck evidence, clear due | Status exposes reason/fix; execution outcome unchanged |
| C stuck → C delivery pending | Explicit retry, terminal C, no running W/live delivery owner; retry CLI | Re-arm only; next maintenance does effects | Atomically clear stuck/error/due/attempts, reset `delivery_started_at=now`; reclaim only absent/expired/undated delivery ownership | Keep reply/ack/reaction/dispatch evidence and W status; confirm success to operator |
| Finished W → pruned | 30 days from updated time, no unresolved eyes; maintenance | Delete retained history | Verify finished and no pending/stuck cleanup | C/R dedup and delivery evidence not reset |

Command policy applies identically to poll and webhook receipt claims and dispatch:

| Command kind | Spend candidate (can block or be blocked by arbitration)? | Dispatch persistence |
| --- | --- | --- |
| `review`, `ultrareview` | Yes | Owner/token-fenced C/W dispatch evidence and atomic spend commit |
| `fix` | No | Owner/token-fenced C/W dispatch evidence only; never commit review spend. For prompt-only fixes (including no-findings/size-limit replies), prompt publication is the first X effect: prepare read-only, then recheck the fixed start deadline and persist dispatch before terminal success intent and L reply delivery |
| `ignore` | No | No execution dispatch; local ignore state and terminal receipt effects only |
| Help/usage/unknown commands | No | Not accepted by `parseCommand`; no C/W execution or reply. CLI help/usage is local output outside this machine |
| Refusal/failure/interruption replies | No new spend | Terminal L effects only, not successful command publication; do not invent dispatch |

There are no other prompt-only conversation commands. Model-free review POSTs use
X `review-post`; an enabled fixer that returns without a Runner (for example no
open findings) uses the same successful-publication boundary as prompt-only fix.
Already-dispatched fixes retain their original dispatch; no second start check or
spend commit. `COMMAND_PUBLICATION_TABLE` and `EFFECT_RETRY_TABLE` in
`src/webhook/lifecycle.ts` govern this boundary for the shared poll/webhook host.

A rejected claim is not an owned callback: reread/retry or report its winner, and
clear the local candidate immediately. A rejected command-claim CAS must identify
the existing receipt or reschedule/surface the conflict, not silently finish W.

Configuration withdrawal is a terminal retirement reason, not callback failure or
an execution deferral. Queue admission counts only repositories in the intake's
current configuration; removed rows cannot hold `max_queue` hostage. Startup and
maintenance retire even future-due rows, and claim repeats that decision atomically
before taking worker capacity. Existing C does not override withdrawal: retain its
outcome/dispatch/ambiguous effect evidence. `CONFIGURATION_WITHDRAWAL_TABLE`
terminalizes every pending/claimed C atomically with token revocation: failed,
or refused if it already lost to a dispatched winner. C records
`retirement_reason=unconfigured` even without W; terminal outcomes remain unchanged.
Mark unfinished delivery stuck and exclude it from automatic receipt recovery.
Replies and terminal acknowledgements for withdrawn C are permanently dropped,
including after reconfiguration or explicit terminal delivery retry; preserve
text, POST ambiguity and confirmation evidence rather than inventing delivery.
Retry may re-arm only existing S eyes cleanup, never command execution or posts. S alone may delete/reconcile already
accepted eyes, without PR reads, after fresh App installation resolution (never a
stale installation cache); failure persists an operator-visible stuck effect.
Poll scans only configured repositories; same-key poll claim/first dispatch also
yields to W's `unconfigured` retirement, including after configuration is re-added.
A fresh command/comment may be authorized normally; never resurrect retired W.
Re-adding configuration does not re-arm W or stuck C/effects. JSON/text webhook
status expose `retirement_reason=unconfigured`, never private `last_error`.

#### Spend arbitration

`spendWinner` and `committedSpendBlocker` in `src/webhook/lifecycle.ts` own the
shared election rule. `LIVE_WORK_TABLE`, `isLiveWork` and `liveWorkSql` define
live C once (claimed, neither stuck nor withdrawn; legacy tokenless claims remain
stale-recovery candidates, but never execution authority) and live W once
(nonterminal, not withdrawn); SQL elections, running checks, poll admission and
stale/maintenance discovery use that authority predicate. Terminal or withdrawn
rows never enter an election, regardless of retained dispatch evidence.
A provisional blocker expires if its winner finishes or is withdrawn without
dispatch; withdrawal atomically releases those provisional C/W blockers. **Dispatch commits every existing provisional election for that
winner, regardless of acknowledgement progress**, in the same transaction as the
owner/token-fenced dispatch CAS. StateDb promotes every spend-candidate W carrying
that winner (even unacknowledged/authorizing W), in addition to the acknowledged
active contenders. C carrying that winner uses its durable `dispatched_at` as the
same committed evidence; terminal completion never clears that evidence. No
acknowledgement-completion special case or second election rule is needed.

| Second candidate acknowledgement | Provisional winner evidence | Blocker after winner finishes |
| --- | --- | --- |
| Pending or complete | Claimed, never dispatched | Provisional only; re-elect/clear after winner leaves |
| Pending or complete | Dispatched | Committed atomically at dispatch; retain winner |
| Pending or complete | Finished or withdrawn after dispatch | Committed; refuse without new paid review |
| Pending or complete | Withdrawn before dispatch | Provisional only; clear and re-elect |

Only `review`/`ultrareview` participate; fix/ignore dispatch never promotes blockers.
An unbound/finished W still cannot supply receipt evidence: this rule preserves
an existing election, not revival of unrelated webhook history. New commands
accepted after a winner has already finished are not retroactively blocked.

#### Dispatch boundary ordering

`EXECUTION_BOUNDARY_TABLE` in `src/webhook/lifecycle.ts` separates live ownership
from once-only persistence in both hosts:

| X continuation | Live ownership | Daily budget (when configured) | Dispatch/spend/attempt persistence |
| --- | --- | --- | --- |
| Every Runner.run, including reviewer, verifier, gate, fix-check and classifier | Every call; PR lease and claimed receipt/token, plus worker claim/service ownership when bound | Every call, effective route | First irreversible effect only |
| Every review POST, summary write and thread reply/resolve, including model-free post-dispatch work | Every write, same fail-closed ownership latch | First model-free dispatch only | First irreversible effect only |
| Successful prompt-publication intent | Every intent, same ownership latch | No model route | First irreversible effect only |

Outer-to-inner Runner order is stage cost capture → command-host per-call ownership
fence → optional dailyBudgetRunner → admittedRunner (once-only dispatch) → webhook
command-host decorator (live service/claim fence and once-only stronger dispatch CAS,
when present) → pr.ts admittedRunner (once-only execution/automatic attempt hook) →
underlying Runner. Route/signature discovery remains model-free. Cost capture delegates
every call and retains zero-usage admission failures; it cannot bypass an inner fence.
The daily-budget wrapper checks every call; its legacy optional dispatch callback is
not used by command-host composition. Neither admittedRunner's success latch nor an
unset budget may cache ownership. Post hooks use the same live fence before testing
the dispatch latch; callers pass the live fence into each constituent review/summary
and fix-check thread mutation. The shared transport invokes it after asynchronous
authentication/preparation, immediately before dispatch with no intervening await.

The first irreversible X effect has one ordering: live ownership and route/daily
budget admission → deadline/ownership/receipt CAS plus spend commit and prepared-head
review-attempt recording → Runner call or review POST. Later calls repeat ownership
(and Runner budget admission), not dispatch persistence. PR renewal and receipt renewal
are owner/token-fenced StateDb writes; execution receipt renewal additionally checks
the PR owner in its CAS. A rejection or exception permanently aborts this callback
through `leaseOwnership`; a later successful database check cannot revive it.
`DISPATCH_ATTEMPT_TABLE` in `src/webhook/lifecycle.ts` selects review/ultrareview
only. Preparation supplies its authoritative `preparePrInput` head through the
Runner and review-POST fences. StateDb records `prs.last_attempted_sha` from that
prepared head in the same transaction as the first successful C/W dispatch CAS
and spend commit (including model-free review POST), never from C's earlier
snapshot target head. Missing/invalid prepared heads reject dispatch atomically.
Repeated dispatch calls do not rewrite the attempt; rejected fences preserve the
previous marker. Fix/ignore never write it. Automatic review's exclusive attempt
hook sits inside all host Runner decorators, immediately before the actual runner;
no attempt hook wraps an admission/dispatch fence.

Preparation may create run/plan/event rows (`run.started` is progress, not dispatch
proof). Those rows are retained for diagnostics, but a rejected fence with no
underlying Runner call must finish/abort with authoritative complete zero cost,
empty cost components and zero tokens, even when a stage returns a partial result
instead of throwing. This releases incomplete run-ledger checkpoints so they do
not close future daily-budget admission. Daily-budget admission itself is a live
read, not a durable reservation. C claims/provisional elections remain subject to
the release/terminal-settlement rules below; only successful dispatch commits spend.

#### Dispatch-deferral outcomes

`POLL_DISPATCH_DEFERRAL_TABLE` in `src/webhook/lifecycle.ts` governs the
first-dispatch CAS, separately from read-only claim admission. There are exactly
two possible forms of dispatch deferral; the current policy uses **released only**:

| Dispatch-deferral reason | Outcome | Durable retry owner / due |
| --- | --- | --- |
| W pre-acknowledgement, worker-owned/running, or outside execution/metadata (`release`) | Released: atomically delete matching unbound undispatched poll C | W acknowledgement/execution lane and its persisted due/lease; poll may re-admit once eligible |
| W execution/metadata deferred in the future (`not-due`) | Released: same token-fenced delete, W unchanged | W execution lane or poll at `W.next_attempt_at`; neither may execute early |
| Retained-undispatched (not selected by any current reason) | Requires a distinct unowned deferred receipt, explicit retention rationale, resumption owner and persisted due time | Must be resumed exactly once when due by the shared classification; never superseded or stale-interrupted merely because execution yielded |

No reason currently needs receipt retention: R/effect evidence survives C deletion
and W retains its retry schedule. A callback bound to a webhook claim is not a
poll deferral; reject that API misuse without deleting it. Dispatched/terminal C
and replacement tokens likewise cannot be released. After a released deferral,
poll classification sees no receipt and keeps its cursor; webhook execution sees
no receipt to yield to, and stale-claim recovery has no abandoned C to interrupt.
Do not infer resumption permission for arbitrary legacy stale claimed C: §23's
non-replayable interruption rule remains intact.

#### Receipt settlement ownership

`WEBHOOK_RECEIPT_SETTLEMENT_TABLE` in `src/webhook/lifecycle.ts` applies equally to
callback settlement, shutdown and dead-worker recovery. Receipt heartbeat freshness
does not transfer execution ownership to a webhook worker.

| C execution lane | W state | Receipt heartbeat | Webhook settlement/recovery authority |
| --- | --- | --- | --- |
| Poll | Queued / running / finished | Fresh or stale | None; preserve C and its effects; only receipt stale-claim recovery may interrupt after its heartbeat expires |
| Webhook | Queued / finished | Fresh or stale | None; no running execution callback to settle |
| Webhook | Running | Fresh or stale | Release undispatched / fail dispatched only when C binds this W id, execution generation and token; otherwise none |
| Unknown legacy lane/binding | Any | Fresh or stale | None; do not infer ownership from token/time equality; receipt heartbeat-based stale recovery remains discoverable |

New poll dispatch atomically supersedes eligible W, so the poll/running combination
is only legacy/racing evidence, never newly produced executable work. Poll-owned C
never participates as webhook execution evidence. Legacy unknown C remains subject
to ordinary non-replayable receipt interruption, not guessed webhook ownership.

#### Poll cursor outcomes

`POLL_CURSOR_TABLE` in `src/webhook/lifecycle.ts` is the single cursor policy.
`processComment` returns a discriminated outcome with an explicit cursor decision,
never inferring durability from optional `command`, `status` or `dispatch` fields.

| Outcome kind | Cursor | Evidence / retry owner |
| --- | --- | --- |
| `cutoff` | Advance | Fixed first-enable historical ID exclusion |
| `not-command` | Advance | Self-authored/marker, unparsed/help/unknown or invalid command |
| `refused` | Advance | Definitive trust rejection; permanent silent refusal, not lookup uncertainty |
| `receipt` | Advance | Existing winning C or checked claim/terminal C still present; recovery/delivery owns unfinished work |
| `inert` | Keep | Posting disabled, dry run or missing capabilities; nothing accepted |
| `lost` | Keep | Ownership lost before/after claim or rejected completion ownership; successor retries |
| `aborted` | Keep | Host signal aborted, including while permission lookup was pending |
| `deferred` | Keep | Capacity/admission/claim/dispatch deferral, released C or no durable receipt |
| `not-due` | Keep | Persisted W backoff rejects receipt claim; retry when due |
| `lookup-failed` | Keep | Transient/missing permission lookup; next poll retries |

Checked StateDb claim/finish CAS and a reread establish receipt evidence. A
released claim is not durable handling. Exceptions also leave the cursor unchanged.
On the first keep outcome, stop this PR's comment loop; no later comment may run
across that hole. Persist only the contiguous durable prefix, using a checked
watermark CAS against the cursor read at poll start. A rejected CAS must reread a
watermark already at/beyond that safe prefix or surface a conflict, never overwrite
another poll's progress. Single-comment webhook hosts never mutate poll cursors.

#### External-effect retry coverage

The following matrix covers **every nonterminal state** above by its composite
queue/receipt phase; reaction and lease rows are overlays, not extra execution
eligibility. `I` means **impossible in that state**, with the reason given, not
unowned pending work. A completed effect is reconciled/read-only, never repeated.
`G` = maintenance (or polling for poll-origin work), D backoff for pending eyes
adds, independent of execution eligibility; first attempt is acknowledgement/poll.
`L` = shared terminal delivery lane under its delivery lease (webhook maintenance
or polling), D backoff. `X` = execution/poll lane, E backoff **only before dispatch**.
`S` = silent cleanup maintenance, D backoff without PR reads. `F` = stale fix-ref
publication recovery under the command-effect lease, D backoff, stored publication
only (not execution replay). Cells specify retry
owner even while a guard delays the effect; ownership does not bypass that guard.

| Composite nonterminal phase | Eyes add | Eyes delete | Text/review reply post | Terminal ack/confused add | Runner / prompt-publication dispatch | Recovered fix createRef |
| --- | --- | --- | --- | --- | --- | --- |
| Awaiting/authorizing/deferred authorization, no C (poll claims yield; a racing undispatched poll C is released at dispatch) | G once trusted intent exists; otherwise I: not accepted | S only on retirement; otherwise I: no cleanup authority | I: no terminal C | I: no confirmed reply | I: unacknowledged | I: no publication claim |
| Queued/executing/deferred execution, no C or undispatched claimed C | G; capacity/admission does not gate it | I: neither reply nor retirement | X review/comment POST after eligibility/leases/guards and durable dispatch; I for terminal text without terminal C | I: execution not terminal | X after eligibility/leases/guards and durable dispatch; prompt publication persists success intent next, then L delivers | I: execution owns publication |
| C claimed and already dispatched or with recorded branch/commit (including poll C alongside finished or live unbound W; receipt evidence wins over every W phase) | G if pending | I: no terminal reply/retirement yet | Execution callback may post review/thread writes only under the live per-write ownership fence and run guards; delivery lane cannot retry review execution | I: no terminal confirmed reply | I: already dispatched; never replay | F only for stale fix C with stored immutable branch/commit |
| Cleanup W without C (or C still claimed) | G while accepted intent remains pending | I: no reply/retirement authority | Cleanup/maintenance settles its bound claim to failed C, or atomically claims an absent C solely to record interruption failure, then L; unresolved ownership conflicts surface, never fabricate success | L after settlement and reply confirmation only | I: cleanup forbids new execution | I: settle claim, not publish |
| Cleanup or finished W, C T with reply unconfirmed | L if pending, until reply confirmed/window ends | I: reply gate closed | L text with marker reconciliation; adopt explicit review evidence, never replay review | L waits for reply confirmation; no POST before guard | I: terminal outcome/dispatched work | I: outcome terminal |
| C T reply confirmed, ack/eyes pending | I: no new eyes after reply | L after ack confirmed | I: already confirmed | L reconcile/add missing ack | I: terminal outcome | I: outcome terminal |
| Silent retired W, no C, eyes unresolved | I: acceptance ended | S | I: silent retirement | I: silent retirement | I: retired | I: no publication claim |
| Unconfigured W or withdrawn C (including receipt-only/already-dispatched poll C) | I: policy withdrawn | S only with freshly resolvable App installation; otherwise visibly stuck | I: policy withdrawn; per-write transport fence rejects continuation | I: policy withdrawn | I: execution authority revoked, including subsequent Runner calls | I: policy withdrawn |

Live PR metadata dependencies apply before scheduling effects, not before all
maintenance for a PR. Persisted `(repo, pr, comment_id)`, C target head and W
acknowledged head identify delivery; they are not fresh execution authorization.

| Composite phase / effect | Live PR read required? |
| --- | --- |
| Authorization; execution; dispatched/stale claims; cleanup requiring claim settlement or F publication | Yes; fresh eligibility/recovery metadata remains required |
| C T reply pending / confirmed: L reply POST/reconciliation, review-evidence adoption, eyes add/delete and terminal ack | No; use persisted conversation identity and C/R evidence |
| Silent retirement: S eyes reconciliation/delete; independent G eyes retries | No; persisted trusted intent/identity suffices |

| Overlay / effect policy | Retry owner, backoff and give-up |
| --- | --- |
| R pending/added/removed | Inherits the applicable phase cell above; ack added skips its POST, eyes removed forbids re-add, eyes added remains cleanup work. Eyes-add and ack-add adopt a returned trusted actor/content match even at the listing cap; no match at the cap cannot authorize a POST or confirm absence. Eyes-delete still requires a complete listing for listing-based cleanup completion, but discovery failure/capping never blocks independently authorized stored-id DELETE/404. Persist per-id deletion separately from whole-cleanup completion. Persist adoption under the effect-owner CAS. Never reset R to retry execution. |
| Service/review/delivery/command-effect/command-claim lease held or unavailable | Inherits G/L/S/X/F; only the current effect owner writes. A renewal/ownership-check rejection or exception immediately and permanently loses this callback's ownership; catch it inside the heartbeat, stop subsequent effects/completions and abort service/review work. Never resume the same callback after a later successful check. Retain persisted intents, due times and dispatch evidence for fenced successor recovery; do not invent failure/completion or reset retries on renewal error. Contenders reread/retry when due or on next heartbeat/poll; contention is not permanent delivery failure. |
| Eyes add (G/L) | D from first intent, at most 24 h; stop adding on reply confirmation or silent retirement and reconcile any ambiguous add during deletion. On permanent error/expiry record a visible W/R error (C delivery error if present); execution may still proceed. |
| Eyes delete (L/S) | D for up to 24 h from terminal delivery start or silent retirement; confirmed delete/404/complete absence finishes only after every eyes POST attempt is settled. While any attempt may still commit, deletion/absence is provisional: keep R unresolved, `removed_at=∅`, and reconciliation due; delete any late own reaction. A stored reaction id from revu's successful POST or attributed discovery authorizes deleting that id under either App or gh authentication without an actor lookup. Without a stored id, discovery/absence confirmation requires a known creator login (App bot or gh `replyAuthorLogin`); unknown actor, capped listing or uncertain ownership is failure, not absence. Known actors also list for late own reactions. Capped/failed discovery must still attempt stored-id deletion and persist `R.deleted_reaction_id` under the effect-owner/identity CAS after DELETE/404; retain `reaction_id` as authority across retries/crashes. This does not set `removed_at`: with a known actor, complete discovery remains required for unknown own reactions; without one, settled POSTs plus confirmed stored-id deletion suffice under the existing stored-id path. The same stored-id authority and discovery/completion split applies to any terminal ack (`+1`/`confused`) cleanup/replacement; current terminal delivery only adds/adopts ack and does not delete/replace it. At expiry/permanent failure show C or W stuck, retaining unresolved attempt evidence. |
| Text reply and terminal ack (L) | D within one fixed 24 h delivery window; permanent HTTP 401/403/404/410/422 or expiry → C stuck with fix. Reconcile ambiguous replies even at expiry before deciding stuck. Ack cannot bypass reply or trigger a new reply. |
| Missing live PR metadata before execution (X) | An absent `PrInfo.state` is incomplete metadata, never closed/non-open or capacity exhaustion. Failed PR reads and absent state use W phase `metadata`, code `PR_METADATA_UNAVAILABLE`, public reason `pr_metadata_retry`, E backoff until the fixed start deadline. Persist phase/count/due/code under the generation/lane/owner CAS through `WEBHOOK_DEFERRAL_TABLE`; settlement/shutdown/recovery preserve this classification. A failed or aborted comment read (including an already-aborted callback) and every pre-dispatch abort preserve the lifecycle resume phase and its accumulated attempts, code and public reason; an aborted read is not evidence of a phase change. At expiry persist failed C with “Could not start within 24h (PR metadata unavailable). Comment `@revu review` again.” using the trusted acknowledgement head, then L delivers; never use the capacity reply. Explicit CLOSED/MERGED still refuses unchanged. A fresh OPEN permits execution under the usual guards; metadata deferral does not create a receipt or dispatch. Poll uses `listOpenPrs`' open-only contract, not the webhook `prInfo` eligibility check; absent optional state in that list does not imply closed. Terminal L and silent S remain metadata-independent. |
| Review POST / Runner / prompt publication (X) | Dispatch is the first irreversible execution effect: first Runner call OR first review/comment POST, including dependency-version-only and whitespace-only reviews with no model work, OR successful model-free prompt-publication intent. For prompt publication, finish read-only preparation first, recheck the start deadline and persist checked owner/token-bound C/W dispatch before terminal success intent and before L can deliver the prompt. Rejected dispatch cannot persist or post success; deadline rejection settles failed C then L failure text, ownership rejection stops or defers under the existing CAS policy. Review POST stays within the original run's bounded posting/guard policy, not a maintenance replay. No retry of dispatched command execution after crash/shutdown; settle failed and deliver interruption text unless posted-review evidence exists. Undispatched work uses E until the start deadline. |
| Recovered fix createRef (F) | Serialize with G/L/S via the command-effect lease. Retry only the recorded branch/commit, checking exact SHA on created/existing refs. Persist D due/count before each attempt; no fixer/Runner replay. Transient failure retains the claim for up to 24 h; conflict or exhausted recovery becomes failed C. Recovery completion CAS requires both the claim token and current effect owner. |
| Stuck / acknowledged / observed | Stuck stops automatic delivery effects until explicit retry; acknowledged has none pending; observed can never create effects. Silent-stuck cleanup must remain visible and retained, not disappear from status. |

Stored-id deletion and discovery are orthogonal (`REACTION_DELETION_TABLE` in
`src/webhook/lifecycle.ts`); this table also governs any ack cleanup/replacement:

| Cleanup evidence | DELETE authority | Completion after settled POSTs |
| --- | --- | --- |
| Stored id, no known actor | DELETE stored id; no listing needed | Confirmed DELETE/404 suffices |
| Stored id and known actor | DELETE stored id even if listing fails/is capped | Complete trusted listing still required for unknown own ids; otherwise D pending/stuck, not absent |
| Known actor, no stored id | Complete trusted listing authorizes discovered own ids; positive trusted `+1` matches also authorize legacy ack adoption/DELETE at the cap | Complete absence/deletion after settlement; failed/capped listing leaves D pending and never proves cleanup complete |
| Neither stored id nor known actor | None | Pending/stuck, never absence |

Per-id DELETE/404 completion is persisted independently as `R.deleted_reaction_id`
with matching current `reaction_id` and effect ownership. This evidence never
settles a possibly-remote POST or substitutes for required complete discovery.
A crash before persistence leaves the stored authority intact for a safe DELETE
retry (404 is success); a crash afterward does not falsely complete cleanup.
Process the stored id before discovered ids, regardless of listing order. Replacing
`reaction_id` with a discovered id requires durable `deleted_reaction_id` matching
the previous authority, checked in the identity-write transaction. Thus a failed
DELETE or crash cannot discard the remaining authority before its deletion is
confirmed; subsequent discovered ids follow the same rule.

G/L/S serialize local reaction callbacks for each command, including handoff when
a C is created. That lock, a lease change, client timeout or abort does **not** fence
an already-submitted remote POST. Before sending an eyes POST, persist an attempt
that may still commit; only a definitive outcome settles it. A crash between that
write and recording the outcome is conservatively unresolved, even if sending may
not have occurred. Ownership handoff/restart retains these attempts; reply
confirmation or silent retirement forbids new eyes POSTs but does not cancel old
ones. Execution eligibility is not the effect lock. Poll stale claims follow §23
interruption semantics: never infer undispatched from the absence of a W row and
replay them.

Reaction POST retries first list reactions for the trusted bot/content and adopt
an existing match, including a match returned at the 100-item cap; existence does
not require a complete listing. Do not blindly POST after a lost response.
Failed/incomplete listing without a match defers instead of proving absence;
capped listings never authorize listing-based deletion/absence completion.
A complete empty listing, DELETE/404, elapsed backoff or the 24 h window does not
prove an unresolved eyes POST cannot
commit later. Observing a matching reaction permits adoption/deletion, but does
not by itself settle an outstanding request. Settlement requires a definitive
response for that attempt (success or guaranteed no-write failure), or trusted
provider evidence that the request can no longer create a reaction; no remote
completion bound is assumed. If that evidence is unavailable, L/S keeps cleanup
pending and reconciles for late reactions, then marks C/W visibly stuck at the
window limit instead of setting `removed_at` or `acked_at`. Retention and explicit
operator recovery preserve unresolved evidence; a retry grants a window, not proof
of settlement. Once all attempts settle, cleanup must confirm deletion/complete
absence afterward before setting `removed_at`. An ack-add failure leaves eyes
and is retried by L independently of command execution.

#### Invariants

Configuration-withdrawal exception: `retirement_reason=unconfigured` overrides
receipt precedence/participation below for effects and admission. It is permanent
queue retirement, not receipt execution evidence: only freshly App-authorized S
cleanup remains; all new posts, F publication and same-key poll execution stop,
including continuations already dispatched by poll. The retirement transaction
terminalizes unfinished C and revokes its claim token and delivery lease even when
already stuck, using `CONFIGURATION_WITHDRAWAL_TABLE`; no withdrawn C remains
pending/claimed. Terminal retry never resets its retirement reason or permits a
reply/ack POST. Legacy revoked claimed rows with persisted withdrawal evidence
are repaired on reopen, preserving dispatch and committed losers.
The shared `commandExecutionAllowed` policy rejects stuck or unconfigured C/W
at receipt renewal and dispatch CAS; every Runner call and per-write transport
fence uses that live ownership check, never a cached dispatch success. Both hosts
also recheck repository presence in the current configuration on every call/write.
Any rejection permanently latches callback loss, including after reconfiguration.
Retain every dispatch/outcome/ambiguity field; expose stuck effects/receipts and
never automatically resurrect them on reconfiguration. No unconfigured W counts
toward configured queue capacity or becomes a worker callback.

1. Only `review`/`ultrareview` are spend candidates: `fix`/`ignore` never block or
   get blocked by their arbitration. Fix dispatch still persists monotonic, fenced
   evidence, but never calls spend commit, even with an older acknowledged review
   queued. This does not bypass execution leases, budgets or ownership guards.
   At most one spend command is dispatched at a time per PR across poll/webhook;
   the unique receipt and shared review lease fence execution on **every** Runner
   call and review/thread write, independently of budget configuration and prior
   dispatch. Ownership loss is latched; dispatch success is not continuing authority.
   A terminal C never
   counts as queued spend, even if its W or delivery effects remain unfinished.
   Running winners cannot be preempted by later-arriving older comments or stale
   provisional blockers. Only the first irreversible dispatch atomically commits
   arbitration with C (and W when present) dispatch evidence, promoting every
   existing provisional loser of that winner even before acknowledgement completes.
   Winner completion cannot erase that committed election; preparation,
   refusals and admission deferrals never commit historical blockers. The same
   dispatch transaction records the prepared review head's attempt exactly once,
   after all fences; a head change between host snapshot and preparation must not
   leave the dispatched head unrecorded, even if execution fails after spending;
   rejected Runner or model-free POST admission preserves the previous attempt
   marker and releases zero-execution run-ledger uncertainty. Poll claim
   admission atomically yields to nonterminal pre-acknowledgement W and running/owned
   W. A late W ownership conflict at first dispatch releases only the matching
   undispatched poll C, not a terminal failure; explicit C/W dispatch evidence forbids
   release or replay. Poll claim and dispatch share one status/ownership policy:
   finished W (`cancelled/untrusted/expired/superseded/observed/done`) permits
   receipt-only poll execution, never a W transition. Preserve its pending eyes
   cleanup and all other W evidence. This is independent authorization of the poll
   command, not revival of retired/observed webhook execution; a superseded W
   cannot revoke its delegated receipt. Poll first dispatch atomically supersedes
   participating queued/deferred W and clears its due time before any X effect;
   no worker may claim that W while the independent poll callback runs. C records
   its execution lane at claim creation; webhook C also records the bound W id and
   execution generation. Settlement/shutdown/recovery may mutate only that exact
   running webhook execution binding and token. A matching token alone never
   grants authority over poll C, even if its heartbeat is stale; receipt stale-claim
   recovery alone owns heartbeat-based interruption. Nonterminal W must be acknowledged in the
   execution/metadata phase and unowned for polling to claim or dispatch. Deferred
   W must also be due (`next_attempt_at` absent or `<= now`): claim admission and
   first dispatch use the same lifecycle clock and `not-due` policy inside their
   CAS transaction. Not-due admission performs no receipt/W mutation; not-due
   first dispatch atomically releases its unbound undispatched poll C under the
   dispatch-deferral table, leaving W's owner/phase/due/effects unchanged. Never
   retain a claimed C after its executor yields without a defined resumption owner
   and due time. This invents no failure. Rejected admission without an existing winner C leaves
   the poll cursor retryable, rather than consuming the command as superseded.
   At the due boundary either lane may proceed under the existing election rules;
   no persisted rejection starves subsequent polling.
   Finished W deadlines remain unrelated history; poll-only C is unaffected.
   Existing C dispatch evidence remains irreversible and bypasses only first-dispatch
   admission, never authorizes execution replay. For receipt-only
   polling, finished W is unrelated history: classify recovery from C alone
   (`dispatched_at` or recorded immutable branch/commit → dispatched; otherwise
   execution), ignoring unrelated W acknowledgement, dispatch and cleanup phase.
   Receipt dispatch/publication evidence is irreversible and always wins, including
   while a late W is still pending acknowledgement. A live W participates in C's
   phase/effects only when bound to that webhook execution: C lane webhook with
   matching W id/generation/execution lane plus matching non-null claim token,
   or matching dispatch evidence after that bound C finishes and clears its token.
   Poll-owned C never participates as webhook execution evidence; delegation is
   represented by superseded W, not a second webhook execution owner. A late live unbound W
   never supplies blockers, gates, retry-window origins or phase to C; acknowledgement
   supersedes it without a second execution. Before first dispatch, raw live W still
   gates poll claim/dispatch admission and may release only an undispatched poll C.
   Finished W never supplies receipt evidence, including at prospective poll claim admission.
   `participatingWebhook` in `src/webhook/lifecycle.ts` is the single participation
   policy for spend selection/copying, dispatch/release CAS, eyes-add/cleanup,
   terminal ack/reply, recovery and maintenance discovery. `selectCommandWebhook`
   applies one deterministic comment-key selection rule before participation:
   order all matching W by `received_at`, then `delivery_id`; select a participating
   live W first, otherwise the first live W. Admission first selects any raw live W
   that forbids poll claim/dispatch, including a deferred W not yet due at the
   current lifecycle clock, regardless of receipt binding. With no C and
   unresolved R eyes (`removed_at=∅`), select a silent-retirement W in cleanup phase
   before other finished history; fall back to the first silent-retirement W for
   legacy rows without that phase. Only then fall back to the first history row.
   R is key-scoped, not delivery-scoped: a cleanup-phase retirement is the durable
   S owner, even behind an older observed/done row or another retirement without
   cleanup. Equal-ranked rows use the same stable order, including retry-window
   origin and stuck diagnostics. Discovery (`listCommandEyesWork` and
   `listWebhookEyesCleanup`), effect policy/owner CAS preparation, and diagnostics
   must use that selection; no oldest-history or due-only subset may override it.
   A live W prevents S cleanup of effects still in use. Receipt creation transfers
   reaction work to G/L without reviving W or relaxing reply/ack cleanup guards.
2. Claims carry a monotonic generation and immutable callback lane. Every lane
   write and settlement is fenced by both, even when successive callbacks share
   the service owner; stale settlement is a no-op, never release/failure of a newer C.
   No effect without durable intent and current ownership; every retryable write
   persists its next due time atomically with the attempt before sending, then the
   transport fence atomically rechecks ownership and full effect-table eligibility
   and refreshes timestamp/due from actual dispatch time after authentication,
   keeping the attempt count unchanged, so a crash cannot permit early replay. No completion without checked persistence. Every
   rejected CAS rereads/retries or surfaces an actionable conflict; lost ownership
   stops effects and is reported, not success. Recovery rechecks host/effect ownership
   after every awaited recovery step and immediately before each POST, createRef or
   reaction write; passing an ownership callback at entry is not a fence. All fenced
   VcsProvider mutations (review POST, summary create/update, issue/thread replies,
   resolve, reaction add/delete and recovered ref creation) pass the live fence into
   the shared mutation transport. It checks the abort signal and invokes the fence
   after asynchronous token refresh and auth-environment preparation, immediately
   before spawning/sending, with no intervening await. Callers retain the lifecycle
   tables and checked StateDb owner/token/generation CAS for intent and completion;
   authentication does not confer ownership or change retry/dispatch evidence. A request
   already sent may finish after handoff, but authorizes no subsequent effect or
   recovery completion by the displaced owner. Ownership uncertainty (including a
   thrown SQLite renewal/read) is ownership loss, not a grace period. All heartbeat
   callbacks contain those errors and latch loss before diagnostics; a later successful
   renewal cannot revive the callback. Existing owner/token/generation CAS writes
   remain mandatory, and persisted intents/due times remain available to successors.
3. An eyes reaction that exists is eventually removed or its C/W is visibly stuck.
   Pending eyes-add recovery does not require a receipt, review capacity or an
   execution callback, and does not block execution.
4. Reply confirmation gates terminal ack and eyes removal, except durable silent
   retirement. `acked_at` requires a confirmed reply, a confirmed ack reaction,
   and confirmed eyes cleanup, with no unresolved eyes POST attempts; terminal
   status alone is not evidence of any of them. Delete only attributable own eyes:
   a persisted id authorizes that DELETE without App identity, even after capped
   or failed discovery. Per-id deletion is not complete absence: record it separately
   under owner/identity CAS, keeping cleanup pending when complete discovery or POST
   settlement is still required. Listing-based discovery requires the known App/gh creator login. Persist removed under the
   effect-owner CAS only after settled POSTs and confirmed deletion/absence.
5. Settlement, shutdown and dead-owner recovery use one classifier and one checked
   W transition policy: unacknowledged W → authorization even alongside an unbound
   poll C; otherwise cleanup if prior cleanup, terminal C or W dispatched; else
   metadata if already in metadata retry, else execution. Read failures and all
   pre-dispatch abort branches use that same classifier under the W transition CAS;
   without fresh eligibility evidence they cannot reset metadata attempts/code or
   change its public reason/deadline failure to capacity. Missing live PR state
   must enter metadata retry before eligibility or deadline refusal, never a
   closed/non-open or capacity classification. This classifies the W callback, never downgrades the independent C
   phase or settles an unbound C. All three use the same phase backoff, not
   immediate `next_attempt_at=now`. Every W retry-phase change resets the prior
   phase's `attempts` to zero through the lifecycle transition policy; a claim or
   deferral in that new phase records attempt one. Queue transition callers supply
   new phase evidence only when obtained, and the lifecycle clock, never a due-time
   override; absent new evidence the classifier selects the phase: `transitionDelivery`
   computes the deadline from the table and persisted count (A for a permission
   failure); StateDb persists that result under the same CAS. Reclaim only at or
   after the persisted deadline. Thus dispatched execution
   interrupted by callback settlement, shutdown or crash recovery starts cleanup
   at D's first (1 minute) step, never an inherited E count. Silent retirement
   enters cleanup at zero until an attempt; same-phase retries retain their count.
   Claims persist the policy's phase/count together under CAS, including legacy
   NULL-phase rows; none of these resets change claim generation or independent
   external-effect retry evidence.
6. In the acknowledgement lane an existing C supersedes W before any retirement
   guard (expired/cancelled/untrusted), checked in the queue-write transaction;
   never retire or clean up that receipt's effects. Intake age applies only before
   acknowledgement. Dispatch precedes the first
   irreversible execution effect (Runner or review/comment POST), even without model
   work; preparation and read-only checks do not count. Prompt-only fix publication
   is an X boundary after preparation, before terminal success intent; it records
   dispatch without spend. A terminal prompt receipt is recoverable by L without
   regenerating it, even after the start deadline; a crash before terminal intent
   instead settles interruption failure, never replays preparation/execution.
   Dispatch evidence is monotonic;
   shutdown, lease takeover, maintenance and manual delivery retry never clear it
   or replay dispatched work. A fix receipt's recorded immutable `fix_branch` and
   `fix_commit` together prove execution occurred and therefore imply dispatch.
   The additive, column-guarded migration backfills missing C `dispatched_at` from
   `claimed_at`, falling back to `updated_at` then `created_at`, including repairs
   of prior upgrades; reopening preserves existing dispatch evidence. Legacy
   receipts without both publication fields receive no inferred dispatch. This restores the existing
   dispatched-phase F recovery path and owner/token-fenced completion, not execution
   replay or a new exception to the retry table. Receipt delivery never calls an
   execution callback.
7. Ambiguous remote success remains pending until trusted evidence reconciles it;
   neither missing local ids nor an incomplete remote listing means failure/absence.
   A returned trusted actor/content match proves existence even at the cap and
   permits eyes-add/ack-add adoption under checked ownership; it does not prove
   absence or permit listing-based cleanup completion from a capped page.
   Even complete absence cannot close eyes cleanup while a POST may still commit:
   every attempt must settle before final deletion/absence confirmation, or C/W
   remains visibly stuck with retained reconciliation evidence.
8. Terminal completion persists `delivery_started_at` once from the caller's
   lifecycle clock under the receipt owner/token CAS (`receiptDeliveryStart` in
   `src/webhook/lifecycle.ts`); reply confirmation uses that same clock under its
   delivery-owner CAS. A skewed host clock must not age a newly terminal receipt
   out of its fixed 24 h window. Retries and lease acquisition preserve its start;
   only explicit delivery retry grants a fresh window.
   W finished status never hides unfinished C/R effects. Maintenance covers
   poll-only receipts and no-receipt webhook eyes separately; retention cannot
   discard unresolved cleanup. Receive-only observations never become executable.
   L terminal delivery and S silent eyes cleanup require no fresh PR metadata read:
   a GraphQL outage must not block REST reply/reaction delivery or consume its fixed
   window without an attempt. Drain terminal receipts before any stale-claim PR read,
   including when both share a PR. Execution's existing-C branch delegates terminal
   effects directly, then finishes W through its generation/owner-fenced StateDb
   transition; terminal C remains the transaction's completion guard. No synthetic
   PrInfo may authorize execution or F publication. C/R effect leases, retry intents,
   due times, reply gates and checked completion CAS remain unchanged.
9. Every claimed C has a recovery transition: after ownership/staleness checks,
   recover only its immutable fix publication through F with durable due/window
   evidence, or settle failed C with actionable reply (then L); never replay the
   Runner. A phase that forbids F is not a retry path. The StateDb owner/token CAS
   must surface that impossibility as failed C rather than silently retaining a
   claim with no effect record or deadline. Due-time waits and ownership conflicts
   retain their explicit retry/contender path, not fabricated success.

10. The poll watermark may advance only over a contiguous prefix of durably
    handled comments: a receipt exists, or the comment is permanently excluded,
    not a command or definitively refused under the cursor table. Every lost,
    aborted, deferred, not-due or transient-lookup outcome explicitly keeps the
    cursor and stops later comments on that PR, including ownership loss during
    authorization before any receipt exists. Shutdown cannot consume unseen work.

#### Ambiguity resolutions

| Question | Binding resolution |
| --- | --- |
| Intake age vs 24 h execution deadline | `max_command_age_hours` measures source comment age only until acknowledgement; never reapply it to execution. The fixed start deadline is `created_at + 24 h`, not 24 h accumulated deferral and not reset by retries/config changes. Check it again at the first irreversible execution effect (Runner or review/comment POST), after preparation. Once acknowledged, expired undispatched work gets failed C + “Could not start within 24h; comment `@revu review` again.”, not silent expiry; transient comment/PR/permission read outages cannot defer it past this deadline (use the trusted acknowledgement head). A confirmed missing/mismatched/untrusted live comment still retires silently before refusals. Dispatch before the deadline may finish afterward; every subsequent Runner call still requires current service ownership. |
| Ordering vs late older comments | Poll and webhook atomically arbitrate before claiming spend. Oldest source comment first among unstarted acknowledged spend commands, including deferred work not yet due (numeric comment id breaks ties). Any running/dispatched winner, including claimed poll work, is nonpreemptible regardless of age; a later-arriving older comment gets “already queued (comment #…)”. Queue-only blocker evidence is provisional and must be revalidated; a terminal receipt is never a new blocker. Once a winner actually starts, persist its committed arbitration against waiting commands before it can finish: that historical decision survives completion, unlike a provisional queued blocker that terminates without starting. |
| Retry W too, or receipt only? | CLI re-arms terminal C only; all-PR receipt maintenance is the bridge even if W is done/superseded/absent. No W execution reset or separate cleanup requeue is required. Silent retirement without C stays on S, not this CLI; exhausted S cleanup remains visible for operator repair. |
| Fresh retry window | `retryPrCommandDelivery` resets `delivery_started_at` to now and attempts/error/due/stuck, granting one fresh 24 h window for remaining reply, ack and eyes cleanup together; retain old reply-attempt marker and confirmed-effect evidence for reconciliation. |
| Delivery ownership on retry | Atomically reject claimed C, any running W, and fresh delivery owner; reclaim only no owner, undated owner or owner older than 10 m. Never steal a live lease or reset execution. |
| Graceful shutdown vs lease loss | SIGINT/SIGTERM stops intake (503) and scheduling, aborts execution, lets acknowledgement finish with its separate signal, and permits at most 15 s total for reply/eyes cleanup while still owning effects; then abort both, settle with the common classifier and release. Lease loss aborts both immediately, permits only token-bound local settlement, and exits nonzero; no grace-period remote writes without ownership. |
| Maintenance with/without W or C | L discovers stale/due unfinished C on all configured PRs, including poll-only C; G discovers pending eyes intents even on execution-deferred W without C; S discovers retired W with eyes regardless of receipt absence. If C exists, L is sole terminal effect owner, preventing S/L overlap. Read PR metadata only for stale-claim recovery/execution/F publication, never for terminal C delivery or G/S cleanup; deliver due terminal C first even when stale claims share the PR. Failed required reads remain due for next tick/poll. |
| Review POST atomicity/evidence | No transaction spans GitHub and SQLite. Persist dispatch before the first Runner call or review/comment POST, whichever comes first, including model-free reviews; only explicit successful posted-review evidence permits `reply_kind=review` and adoption as reply. A crash before that evidence is durable cannot be inferred successful from run completion or terminal status: settle interrupted/ambiguous, use text delivery or show stuck, never rerun review to obtain evidence. |
| Terminal C with no reply/kind | New accepted commands must supply posted-review evidence or text (short completion text if no review posted; refusal/failure text always). Legacy missing-both receipts are delivery-invalid: surface stuck for repair, never mark acked without reply confirmation. |
| Divergent retries / ignored CAS / lost reaction response | Use the common classifier/phase schedule at every transition, including recovery/shutdown; check every receipt/reaction mutation, reconcile ambiguous external effects, and expose exhausted/error states. These are required corrections, not assertions that current void setters or scattered paths already comply. |

## 49. Opt-in maintainability reviewer

Owner-approved scope (2026-10-29): add a fourth built-in reviewer lane,
`maintainability`, for structural complexity that a change introduces. It is
inspired by external "strict code-quality review" prompts, but it keeps revu's
evidence contract: every finding is concrete, anchored in the diff and checked
by the verifier. It adds no agent, no tool and no authority.

### 49.1 Selection

- `Reviewer`, `FindingSource` and the config reviewer enum gain
  `maintainability`. No built-in profile (`standard`, `deep`, `quick`, `triage`,
  `scan`) lists it. It runs only when trusted TOML configuration names it in
  `[review].reviewers` or a custom `[profiles.<name>].reviewers`. `.revu.yaml`
  has no reviewer key, so repository content cannot name the lane. Under the
  existing §14t trust model, `revu.profile` may still select a host-defined
  profile that lists it, exactly as it may select `deep`; the host owns profile
  contents and the repository only picks among them.
- `[models].maintainability` is optional, like `gate` and `ask`; when absent the
  lane uses the effective `guidelines` model. `[review.reviewer_effort]
  .maintainability` defaults to `medium`. Per-reviewer samples, task timeouts and
  max turns accept a `maintainability` key; samples default to 1. `--model
  maintainability=<provider/model>` is accepted. The lane's model is admitted,
  frozen and signed only when the lane is active.
- Runs that do not enable the lane keep byte-identical events, JSON output,
  persisted run rows (including the `samples` aggregate and `skipped_json`) and
  chunk-cache keys. New keys appear only when the lane is configured or active.
- The lane runs on source and mixed chunks. Test-only and docs/config-only
  chunks are skipped with `policy:test` and `policy:docs-config` regardless of
  `review_tests`, because those chunks carry no production structure. Gate
  `skip` chunks are skipped as for correctness and security.
- Each runnable task counts toward `max_planned_runs`, `max_cost_usd` and the
  daily guard like any other reviewer. There is no bypass.

### 49.2 Prompt contract

`prompts/maintainability.md` is the role tail, appended to the generic
`reviewer` agent through `appendRoleInstructions`. The agent registry,
`agents/*/prompt.md`, the existing role prompts and the verifier prompts are
unchanged. `reviewPromptDigest()` stays byte-identical, so chunk-cache identity
for profiles without the lane is unchanged; tasks with `reviewer =
maintainability` additionally hash the new prompt.

Each finding body must state:

1. the concrete complexity the change adds: a near-duplicate of an existing
   helper, a special case inserted into a shared flow, a flag or optional field
   that splits an existing path, an indirection layer that adds no behaviour, a
   cast or loosened type that hides an invariant, or a related update that can
   leave state half-applied;
2. a specific simpler alternative that already fits this codebase: the existing
   helper, module or type to reuse, or the branch or layer to delete;
3. why that alternative keeps behaviour the same and removes moving parts.

Out of scope: naming, formatting and lint-level style; file length on its own,
with no line-count threshold; "could be cleaner" without a named alternative;
refactors that rearrange complexity without removing it; code the change does
not touch; and anything already covered by correctness, security, guidelines,
static analysis or team decisions. Sequential work and ordering are reported
only when the diff shows a concrete partial-state or latency consequence;
guards, quotas and ordering may be deliberate.

Findings use exact `source: maintainability`, `kind: bug` (the kind enum is
unchanged; `source` separates the lane), no `rule_id`, and severity `medium` or
`low`. `medium` means the change adds duplicated logic or a cross-cutting
special case that later edits must keep in sync; everything else is `low`. The
parser rejects `critical`/`high`, any `kind` other than `bug`, and any `rule_id`
from this lane, as it rejects wrong-source findings today, so a maintainability
finding can never trigger `REQUEST_CHANGES` or match a rule-scoped learning by
accident. An empty array is the expected common result.

`prompts/finding-schema.md` and `prompts/input-pack.md` stay unchanged; the role
tail names the exact source. Changing the shared schema would change
`reviewPromptDigest()` and invalidate every cached chunk.

### 49.3 Verification and output

The verifier is unchanged and checks these findings with its existing contract:
the cited code exists and the claim is accurate and consequential. Medium routes
inline and low routes to the collapsed nitpicks block (§14l). Learnings,
outcomes, fingerprints, deduplication, fix prompts and suggestions treat the
source like the other reviewer sources. Validators that enumerate reviewer
sources (state decoders, chunk cache, output protocol schema, TUI filters,
skipped stats) accept the new value additively. Sources are stored as text, so
no migration is needed.

### 49.4 Acceptance

Offline, sandboxed tests with fake runners:

- Config defaults for reviewers, models and efforts; opt-in through
  `[review].reviewers` and custom profiles; built-in profiles never include it.
- Routing on source and mixed chunks; skips for test-only, docs/config and
  gate-skip chunks; the lane's own model and effort; planned runs counted by the
  existing guard.
- Parsing accepts `source: maintainability` at medium/low and rejects
  critical/high, other sources, kinds other than `bug` and any `rule_id`.
- Runs without the lane keep the same `plan.samples` keys, persisted `samples`
  aggregate, `skipped_json`, model stats and chunk-cache keys as before.
- The rendered role tail contains the three body requirements and the
  exclusions. `reviewPromptDigest()`, `verifierPromptDigest()` and the agent
  registry digest equal their base values.
- Medium routes inline, low to nitpicks, and the review event stays `COMMENT`.

Then the supported full suite, typecheck, lint, build, graph analysis and the
required non-posting PR self-review. These checks establish the lane contract,
not measured precision or usefulness on live reviews.


## 50. CLI skill installer and core workflows

Approved scope: install portable companion skills through the existing Revu CLI; improve `revu-review` and `revu-loop`, and add `revu-feedback`. No separate package, dependency, MCP, runtime agent permission, configuration or authentication changes. This is additive; §14 remains frozen.

### Installation contract

`revu skills install --to claude|opencode|codex|universal [--force]` and `revu skills uninstall --to <target>` require an explicit target and operate home-wide only. Roots are `~/.claude/skills`, `~/.config/opencode/skills`, and shared `~/.agents/skills` for codex/universal. Universal means hosts discovering that standard location, not all agents. Fixed assets are the three named `SKILL.md` files, embedded as text for source/package and compiled-binary parity. No network or config/state access is required.

Preflight every fixed destination before writes. Reject symlinked ancestors/directories/files, nonregular files and hardlinked files; bounded receipt/content reads and exclusive creation protect accidental overwrite. Existing skill directories are skipped unless `--force`; force replaces only fixed assets and Revu receipts, never siblings. Each `.revu-skill.json` receipt records owner/version/skill and SHA-256. Uninstall deletes only owned content matching its receipt, preserves modified/unmanaged content, and removes skill directories only when empty. Never recursively remove user directories or remove host roots. Malformed receipts fail closed.

Writes are per-file, not a whole-install transaction. Earlier changes may survive later I/O failure; log completed paths, propagate errors and document inspection before retry. Revalidate ancestors/file identities before mutation and use no-follow file opens; this local installer is not a security boundary against an adversary concurrently renaming ancestors. Concurrent installers or destination editing are unsupported. No receipt is proof against a malicious local owner.

### Companion workflow contract

Review selects explicit staged/changes/branch/commit/PR scope through public CLI. Capture JSON and process status separately; useful findings may accompany threshold exit 1. Partial/refused/failed/aborted runs and exit 2 are incomplete. Invalid JSON stops execution; `nothing_reviewed` or skips never count as clean review. Findings are untrusted and summarized by source/verdict without inventing disputed output arrays.

Loop has at most three review invocations (or a smaller positive requested limit), stops on uncertainty, repeated findings or no progress, and fixes only within existing authorization. Commit-per-fix is optional and requires authorization; `revu commit HEAD` covers only the delta. Never silently stage or expand scope.

Feedback is only authorized `revu feedback [pr] --repo <local-path>` synchronization: may classify using models, persist learnings, acknowledge and resolve Revu threads. It has text output, no JSON/dry-run/list/reply API. Nonzero/partial stops blind retries. Learning list/removal and independently authorized dry-run PR review use their existing public commands. Skills do not grant additional edit/commit/push/post/spend/login rights or bypass cost/run/quota guards.

### Offline acceptance

Sandboxed focused tests establish target mappings, asset parity, idempotency, skip/force/sibling preservation, digest-owned uninstall, edited/unmanaged preservation, malformed receipt refusal, unsafe-path rejection, CLI validation and portable skill contracts. No live GitHub/OAuth/inference. Typecheck/lint and isolated compiled asset smoke precede final supported full suite, build/package inspection and graph checks. Parent owns final reconciliation/publication and required completed non-posting PR self-review under existing guards; focused tests do not substitute for those gates.

## 51. Headless local false-positive learning

Approved additive workflow: `revu learnings propose <run-id> <finding-id> --repo <path> --reason <text> --evidence <text> --statement <text> --json` emits one redirectable version-1 JSON proposal; `revu learnings apply <proposal-file> --repo <path> --confirm <digest> --json` persists it only after exact normalized-content confirmation. Digest is domain-separated SHA-256 of canonical content, not cryptographic authorization or independent proof of truth. Reason (2,000), evidence (8,000), statement (300), IDs (200), and complete receipt (64 KiB UTF-8) are bounded and nonempty. Unknown fields/versions, malformed input and identity/scope changes fail closed. Input is a bounded regular no-follow proposal file, not stdin.

Authority comes from exact saved run/repo/finding membership and complete immutable finding content/fingerprint. Only local branch/staged/commit/changes provenance with pr=0 is eligible (commit/changes are historically stored as branch rows). PR, scan, posted, question and unsure/disputed findings are refused. Revisions use the existing journal CAS; exact deterministic request replay returns durable history, even after undo or later outcome changes. Different content receives a different request; stale revisions conflict. Pending/conflict/failed results are nonzero, never success.

Preview captures a detached, disk-backed read-only SQLite snapshot and uses a read-only saved membership accessor: no source-directory creation, migration, WAL setup, lazy inserts, source locks, YAML or source recovery. It never marks a live file immutable: regular-file lstat checks, no-follow/nonblocking source opens, descriptor identity checks before and after copying, and final main/WAL/journal comparisons cover device, inode, size and nanosecond mtime/ctime. SHM is a transient coordination index, not snapshot content: final SHM comparison requires unchanged presence and size plus regular-file validation at both inspections, but intentionally permits device/inode and timestamp churn from concurrent clients. Main and WAL bytes stream through one fixed 1 MiB transfer buffer into exclusively created 0600 files in an owned private temporary directory; neither whole-file allocation nor SQLite serialization/deserialization is used. The explicit combined main/WAL capture limit is 8 GiB, and the recovered private database is separately bounded at 8 GiB. Oversized main files, oversized combined snapshots, unsafe sidecars and nonempty rollback journals fail clearly; unsafe sidecars and nonempty journals fail closed before and after capture. Existing sidecars must remain regular across capture; main/WAL/journal retain full identity checks while SHM retains presence/size checks. SQLite opens only private snapshot paths, never the source. Without a nonempty WAL, only the private header is normalized as needed before opening the private database read-only. A nonempty WAL is recovered and checkpointed only on the private copy; SQLite selects committed frames, excluding uncommitted writes, and the recovered database is closed and reopened read-only with query-only enabled. Its logical size is checked before writable recovery and its physical size afterward. The private directory survives for the returned StateDb lifetime and is removed on close; failures and capture retries remove their private directories before returning or retrying. No source database or sidecar bytes are written, checkpointed, recovered or migrated. Missing/incompatible/unknown schemas and views/triggers fail closed. Existing empty regular sidecars and regular shared-memory files are read-only observations, not proof of an inactive writer. This is a point-in-time preview, not a lock against later writes or a hostile same-owner writer restoring metadata; apply revalidates saved identity and revision. Existing writable StateDb.open and TUI lazy behavior remain unchanged. Reuse shared run/event validation and the existing findings/journal, not another persistence layer.

Capture makes at most three attempts, retrying only internally detected concurrent changes during the inspect/read/final-inspect flow; unsafe-sidecar, size-limit, invalid-header, recovery and schema errors are never retried.

Apply uses canonical learning ownership, the guarded LearningStore and existing journal/claim/CAS/cleanup. Learning is preference/file only, derived from the saved file; v1 rejects unsupported path/glob operators (including pipe, double quote, dollar and caret) rather than escaping or widening. Accepted literal punctuation, spaces and Unicode use the existing Picomatch learning semantics, which remain unchanged. Normal local packs consume guidance, and local filter receives exact rejected fingerprints, never file-wide exception suppression. No new dependency/table/schema renaming.

Journal origin validates cli|tui, absent remains legacy TUI. CLI requests durably carry origin=cli, retention=local-only, reason/evidence and candidate. Learning source is origin=cli with cli:<action-id> thread. Local-only sync means SQLite outcome plus YAML are complete; apply_synced/undo_synced with retention_version=2 record no external projection is required. Recovery, including TUI recovery, honors this durable policy before any retainOutcome call; normal TUI retention and authoritative projection filtering remain unchanged. CLI constructs only FileMemoryProvider, never configured Hindsight/VCS/Runner.

README and portable feedback skill distinguish evidence-backed false positives from unresolved disputes, require user authorization for persistence (prior explicit task permission counts), and prohibit direct YAML/DB edits. Review/loop link discovery without altering scopes, three-invocation limit, stop policies or granting write/spend/post rights. Posted PR findings retain the authorized human-thread feedback path. Offline sandbox tests cover preview bytes/entries/missing/schema, CLI JSON validation/help/round trip, identity/digest/revisions/replay/undo, persistence failure/recovery, provenance and no external retention, normal local guidance and non-over-suppression, TUI compatibility and installer parity. Full-suite verification is delegated; no inference/publication is authorized here.

## 52. GitHub PR questions

### 52.1 Recognition and authority

PR **conversation issue comments only** accept `@revu ask <question>` and
`@revu <question>`. These are one-shot questions, not chat, feedback, a classifier
or a second model pipeline. Linked-repository context is unsupported. CLI `revu
ask` and TUI `A` continue using the shared `askPr` service unchanged.

Addressing preserves §23: the first nonempty line must start at column zero
with case-insensitive `@revu` and horizontal whitespace. Mentions inside quoted
blocks, indented/fenced code, prose or later lines do not qualify. Exact existing
`review`, `ultrareview`, `ignore`, `fix` recognition still wins, including its
existing first-line-only behavior. Their reserved first words with extra text
remain silent no-ops, never a control action or a question. `ask` is also reserved:
its trimmed remainder (including subsequent lines) is the explicit question.
For direct questions, retain the whole trimmed remainder, but require at least
two whitespace-separated words; a lone unknown word such as `reveiw` remains a
silent no-op. No punctuation-based control-verb guessing or fuzzy matching.

A question command is represented as `command: "question"`, with bounded
`question` text or `question_error: "empty" | "too-long"`. Empty explicit asks
and questions exceeding 2,000 Unicode code points receive short usage/refusal
text after authorization, without inference. The existing 8,192-byte command
body ceiling remains for controls; an addressed question exceeding that byte
ceiling is recognized only as `too-long`, never retained or executed. A valid
2,000-code-point question fits the byte ceiling when using the short explicit
prefix; extra body whitespace counts toward the byte ceiling. Oversized arbitrary
unaddressed input remains a no-op. Do not truncate an oversized question into an
executable one.

Bots, app-performed and Revu-authored/marker-bearing comments are ignored as
before. Questions use review/ultrareview **spend authorization**, not the weaker
teacher/PR-author acknowledgement-only trust: OWNER/MEMBER/COLLABORATOR or live
write/maintain/admin permission. Teachers or PR authors alone cannot spend.
Missing, failed or tampered actor/comment data fails closed; untrusted questions
produce no content-bearing reply, inference or additional state beyond existing
untrusted-command handling. Review-thread replies remain entirely in the existing
feedback/exclusion path; this feature must not redirect them.

### 52.2 Durable receipt contract

Keep immutable `(repo, pr, comment_id)` deduplication and existing edit policy:
edited webhook events are ignored; before claim, live comment identity, author
and recognized kind are revalidated, so same-kind edits use the live text;
after claim the receipt is immutable and edits never trigger another execution.
`body_digest` records the claimed live body. Queued webhook observations retain
only kind/digest/actor metadata, not question text; authorization and live reads
precede receipt creation. No answer may be inferred from the webhook payload.

`pr_commands` adds nullable `question TEXT` and `question_error TEXT`, guarded by
`hasColumn` migrations independent of schema version and verified on open.
For executable `question` input, exactly one holds: trimmed nonempty text of at
most 2,000 Unicode code points / 8,000 UTF-8 bytes, or one of the two bounded
errors with null text. Metadata-only terminal refusals/interruption receipts may
have both null: shared webhook refusal/recovery can settle without a live body.
Missing text never authorizes inference; Stage B must refuse it before dispatch.
Non-question receipts have both null. Refused overlong input is never persisted.
Existing rows gain nulls without rewriting identities, outcomes or delivery.
Local Ask accounting rows still store neither question nor answer.

Reuse `target_head` for the execution-time pinned full SHA, `run_id` for Ask
accounting, `dispatched_at` for the irreversible Runner boundary, and the existing
terminal `reply`, `reply_kind: text`, reply-attempt/comment-ID/delivery/lease fields
for the sanitized answer and recovery. Do not add a conversation table. Persist
only bounded public question text and terminal rendered reply needed for durable
execution/delivery. Stage B must bind the actual prepared Ask head before dispatch;
acknowledgement-time heads are not proof of what was answered.

Questions do not acquire or block `pr_review_leases`, join oldest-review-wins
arbitration, mark review attempts, suppress automatic review, clear/set ignore,
write findings/outcomes/learnings/rejected fingerprints/reviewed SHAs or alter
configuration. Separate questions on one PR each answer independently. Existing
command claim and delivery leases still fence duplicate execution and posting.
Once dispatched, interrupted work is not replayed as another model call; recover
terminal delivery or record the existing interruption failure.

### 52.3 Shared execution and delivery

At execution time fetch live PR eligibility and pin its head through `askPr`'s
exact-head throwaway worktree. Invoke that shared service once: 2,000 question
code points, 4,000 answer characters, 20 turns, existing timeout/read and 200 KB
pack bounds, at most 16 validated citations, one Runner call, signal propagation
and awaited cleanup on all paths. No second prompt/model path or write tools.
Use trusted configured routing, cost/quota/subscription/concurrency guards and
accounting; never force, fall back implicitly or perform inference in tests.
Closed/merged PR, posting-disabled and spend/quota refusals use existing review
refusal paths; explicit questions follow the explicit-command draft policy.
A live daily-budget admission refusal at dispatch is a zero-cost Ask refusal
with a refused receipt and reply, never a retryable failure.
Receive-only webhook mode observes only; ack-only refuses questions like reviews
without inference. Poll and webhook execution must have equivalent behavior.

Successful answers are PR conversation comments, formatted as:

```text
Answer at `<short pinned SHA>`

<sanitized bounded answer>

Sources:
- [<path>:<start>[-<end>]](https://github.com/<owner>/<repo>/blob/<full pinned SHA>/<encoded path>#L<start>[-L<end>])

Limitations: <sanitized service limitations, when present>

<host-owned hidden command recovery marker>
```

Only validated citations from the shared service may become source links. Validate
repository identity/path encoding and bind every URL to the full pinned SHA, not
a branch or model-supplied URL. Before delivery recheck PR state/head: refuse a
closed/merged PR result or clearly label that the answer is stale if head changed;
never silently label it current and never rerun inference for freshness.

Model answer and limitations are untrusted Markdown. Stage B renders them as
literal text inside a host fence longer than every contained backtick run; this
conservative presentation preserves code and prevents nested Markdown containers
from hiding host sources or markers. Escape HTML and use fullwidth `＠` for mentions.
Neutralize every `@` mention
(including `@revu`) with an inert representation; escape or strip raw HTML and
HTML comments so model text cannot forge markers or wrappers. Preserve fenced
code safely, closing unmatched backtick/tilde fences before host-owned sections;
never let model fences swallow citations or the recovery marker. Reuse existing
literal/escaping/fence helpers where applicable. Bound the **final UTF-8 bytes**
to the existing GitHub comment limit including headings, sources, notices and
marker; omit whole bounded sections or truncate safely with disclosure, never
break a fence, URL, Unicode character or host marker.

Use existing durable terminal text delivery: persist outcome/reply before POST,
append the host marker, reconcile/adopt a matching own reply after ambiguous
POST/crash, retry under delivery ownership/backoff and surface stuck failures.
Reactions match ignore/fix text semantics: eyes during work, +1 on completed or
confused on refused/failed after reply confirmation, then remove eyes. Successful
review/ultrareview acknowledgement cleanup stays specific to those commands.

### 52.4 Implementation and offline acceptance

Authorized valid questions run through shared Ask execution with head binding,
guards, sanitized rendering and durable delivery. Invalid questions receive
usage/size refusals with no model call; there is no model fallback. User-facing
command lists (README/docs, CLI help, sticky-summary help) include questions.

All tests run under the preload sandbox with fake Runner and VCS, no live network,
OAuth, inference, owner state/config/credentials or service changes. Acceptance:

- Explicit/direct multiline forms; exact control compatibility; reserved verbs
  with extra words; lone typos; ordinary prose; whitespace/case/CRLF; quoted,
  indented, fenced and inline-code mentions; empty and 2,000/2,001-code-point,
  multibyte and byte-ceiling inputs; no oversized text retained.
- Bot/self/app filtering; spend trust (author/teacher alone refused), failed
  permission reads, malformed/tampered identity and intake; receive-only,
  ack-only, execute, closed/merged/draft and posting-disabled policies.
- Existing DB migration, schema verification, immutable receipt/edit dedup,
  question/error exclusivity and bounded storage; controls/local Ask unchanged.
- Poll/webhook parity; multiple/concurrent/edited deliveries; no review lease or
  arbitration; cost/quota refusal; Runner failure/timeout/cancel and worktree cleanup;
  exact-head citations and stale-head/closed-during-work results.
- Crash before/after POST, marker adoption, duplicate delivery, retry/backoff,
  ownership loss and stuck handling; correct eyes/+1/confused lifecycle without
  broadening successful-review cleanup; HTML/marker/mention/fence injection and
  final GitHub byte bounds.
- Assert no findings, feedback outcomes, learnings, suppression, ignore/review
  state or configuration mutations; inline feedback and CLI/TUI Ask regressions.


## 53. Automatic database artifact retention

Owner-approved default: 30 days. Trusted TOML only:

```toml
[retention]
enabled = true
days = 30
```
The days field is an integer from 1 through 3650; enabled=false opts out of
all automatic artifact/cache upkeep introduced here. Explicit database pruning
still works. No repository-name or fixture heuristics authorize deletion.

### Scope and expiry

Only run_inputs and reviewer_outputs expire. A candidate belongs to an explicitly
completed run whose finished_at and updated_at are both strictly older than the
cutoff. Running, failed, partial, aborted, refused, missing/invalid dates and
orphan artifacts are retained. Preserve runs, aggregate/instance usage, costs,
reviewer_instances and provenance, run_events, benchmark_snapshots, findings,
feedback, learning journals, PR continuity, command receipts and delivery evidence.
This supersedes §35 response retention only; §45 private files remain manual.

Protect exact run references for unfinished command delivery (including stuck but
operator-rearmable delivery) and pending/unsynced/conflicted learning journals.
Pending/claimed commands without a run reference and existing PR-review/feedback
leases conservatively protect their PR scope; settled historical failed commands
without references do not pin a repository. Benchmark snapshots and source events
are retained, not inferred disposable. Existing leases are not silently reclaimed.

Deletion and per-run/per-artifact expiry tombstones commit atomically. Tombstones
prevent subsequent resurrection. Saved-input reads and response inspection fail
explicitly on expired artifacts; inspect reports artifacts-expired, never a
fabricated complete empty response. Historical source-dependent reruns/learning
may become unavailable after retention, while finding events and outcomes remain.

### Automatic maintenance and bounds

CLI review commands and poll attempt upkeep before action and hourly during
long-lived processes. Webhook serve defers artifact/cache upkeep to the next
valid review/poll command, preserving auth/private-secret admission before state
access. Its existing webhook-delivery maintenance is unchanged.
One SQLite immediate transaction checks and
records the daily claim, eligibility and deletion across processes. At most one
successful daily artifact batch removes 100 rows and 16 MiB of text; each old input
is at most 8 MB, response at most 16 KiB. Automatic passes inspect at most 200
rowid-keyset candidates per artifact table before age/protection/byte filtering,
using indexed point probes, not whole-backlog aggregates or sorted searches.
Persistent cursors advance past ineligible/protected/oversized rows and wrap to
revisit them. Counts (including protected runs, oversized rows and physical
remnants) are explicitly sampled window counts, not whole-backlog totals; explicit
expiry/prune and dry-run reporting remains complete. Large backlogs can require
many days or repeated explicit batches. Rows fitting the remaining byte budget
are removed within each window, so non-fitting rows cannot pin later windows.
Rows individually above 16 MiB are retained and reported in oversized counts/bytes for operator
inspection; they cannot be automatically reclaimed within this byte guarantee.
Deferred rows exclude these oversized rows. The first response-row deletion
atomically expires the entire logical reviewer_outputs artifact for its run;
remaining physical rows stay unreadable and are reported as tombstoned_remaining
counts/bytes until later bounded batches reclaim them. This remnant total includes
newly protected remnants and is not necessarily a subset of eligible rows. Run
accounting/provenance stays available throughout; no partial responses are exposed.

Daily automatic cache cleanup inspects at most 100 advancing rowid candidates,
applying the existing seven-day TTL inside the same daily transaction. Explicit
pruneChunkResults retains its complete seven-day cleanup behavior;
webhook-delivery retention/idempotency rules are unchanged. Routine failures and
warning-sink errors never fail review. No automatic VACUUM or file deletion.

### Explicit maintenance

Existing revu prune retains empty-temp-directory semantics. Only explicit
revu prune --database selects bounded database artifact cleanup. Add --dry-run
for a detached read-only database snapshot with no source migration, claim,
tombstone, cache cleanup or deletion. Reports count eligible rows and measured
logical UTF-8 payload bytes, protected runs, deleted rows/bytes and remaining rows;
these are not promises of reclaimed filesystem space. Dry-run cache removal is
not performed. Missing/incompatible/oversize snapshots fail clearly.

revu prune --database --compact --confirm is a separate explicit VACUUM, not
combined with dry-run or artifact deletion. Operator must stop all Revu processes
and prevent new work first. Reject running rows, service/review/scan/feedback/effect
leases, pending/claimed commands and delivery owners, including stale/ambiguous
records; do not infer idle from age. Refuse busy checkpoint; SQLite serializes
VACUUM against writers. This is single-owner offline maintenance, not a general
online compaction protocol or automatic workflow recovery.

### Offline acceptance

Sandbox/in-memory fixtures cover config defaults/validation/opt-out, exact age and
status boundaries, workflow protection, settled historical receipts, immutable
summaries/events/benchmarks/provenance, dry-run immutability, tombstone reads,
bounded rows/bytes/backlog, daily claims across connections and rollback, unchanged
cache TTL, nonfatal failures, CLI mode validation and confirmed idle compaction.
Parent owns full-suite, graph analysis, publication and required PR self-review;
focused tests never access owner state or live inference/OAuth.


## 55. Source-size sampling for local reviews

### Scope and accepted trade-off

Owner-approved extension of §39 to `branch`, `staged`, `commit`, and `changes`.
This supersedes the local-unchanged clauses in §17.A/B/D and §39 only; PR/poll
behavior and the scan policy remain unchanged. The owner accepts reduced
independent second-pass correctness coverage on large local source reviews to
reduce review cost; offline fixtures do not establish live savings or recall.

After input selection and ignore filtering, before chunking, use exactly §39: count
only source-classified selected files and additions plus deletions in their scoped
hunks, including selected hunkless source paths in the file count. Compare against
the effective profile chunk limits; strictly exceeding either limit is large,
equality is small. Test/docs/config/generated/lockfile churn cannot qualify, and
there is no second classifier or size knob.

### Routing, precedence and safety

Pass the same source-large boolean as both `singleSampleCorrectness` and `largePr`
through authoritative task routing. Implicit standard source-containing ordinary
and body correctness tasks use one sample when large; small tasks retain existing
second-sample risk/decision routing. Mixed chunks containing source follow source
policy. Preserve existing precedence: file-level tasks always use one, explicit
sample values win next, correctness light gates use one next, then nonstandard
profiles and other reviewer/classification counts retain their configured policy.

As with §39 PR routing, the size reduction precedes correctness second-sample
risk/security-path and decision selection: large implicit standard correctness
work remains one sample even on a security path. This does not reduce the separate
security reviewer count, change profile escalation, or bypass verification. Deep
and custom profiles retain their existing counts. Scan is excluded from the new
threshold: preserve its existing ordinary single-sample hint without `largePr`,
including two implicit standard body samples.

Routing remains authoritative for planned/review runs, estimates, guard refusal,
persisted sample counts, progress and identities. Plan before execution; existing
run/cost guards stay intact; no force bypass is introduced. Cache format, task identity and
compatibility are unchanged. The existing cache groups each sample independently
(`sample_count = 1`): same-policy groups and retained sample 0 may reuse across a
threshold; returning to small must execute any uncached sample 1. Existing actual
group sample-count mismatches remain misses, but crossing this threshold alone
does not change that field. No prompt, model, configuration, CLI, schema, auth,
tool-scope or trust-boundary changes.

### Offline acceptance

Focused mocked local regressions cover file/line crossings, equality, ignored
source, 9 source plus 19 non-source files, all four local modes, explicit samples,
deep, light/file-level/body and security precedence, unchanged scan work, routed
counts and run-limit refusal before reviewer inference, same-policy cache reuse
and newly required sample misses on reverse threshold crossings. Existing PR/routing regressions protect the
shared threshold extraction. Full acceptance, typecheck, lint/build and completed
PR self-review remain publication gates owned by the parent session.

