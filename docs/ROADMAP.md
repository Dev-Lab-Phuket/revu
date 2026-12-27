# Roadmap

Ideas and features that are **not** part of the current PR. Each entry is a
pointer, not a design. When one is picked up it gets its own spec section
(§17 onward in `docs/DESIGN.md`), its own branch and its own PR. Corrections
found while testing a PR go into that PR's section, not here.

`docs/DESIGN.md` §14 is frozen as of 2026-09-12. Open rows in §14v stay
open there until closed; nothing new is added to §14.

## Correctness recall

- **External missed-finding feedback ([current spec](plans/missed-finding-feedback.md)).**
  Offline operator-confirmed immutable-run evidence records, optional exact-file positive
  guidance, explicit unknown diagnostics; no automatic bot import or live recall claim.

- **Private diagnostics inspection (§45).** Metadata-first `runs inspect` reuses §35
  responses; explicit PR `--debug-artifacts` captures bounded private redacted
  application prompts per attempt. No replay or measured recall claim.
- **Evidence-backed duplicate findings (§43).** G1–G3 rollout: dormant
  fixture/host foundation, bounded execution, shared PR/local accounting integration.
  Independent review-body presentation is already covered by §42. Synthetic
  eligibility and affirmative fixture judgments establish host plumbing only,
  not live accuracy or authority to mutate historical comments.

- **Defect-level benchmarks (§41).** Optional alternate locations let one
  producer–consumer defect match either file without double-counting; manual
  golden annotations and an independently synthetic producer–consumer case make
  scoring testable offline, without claiming live review recall.

- **Source-only sample threshold (§39).** Non-source churn no longer reduces
  source correctness samples; mixed chunks containing source share the source
  policy, with routing-derived estimates and existing run/cost guards intact.

- **Source-focused ordinary chunks (§38).** Pack source and colocated tests
  separately from docs/config artifacts before path grouping, preserving limits,
  declaration tasks and identity formats; offline regression coverage only.

- **Explicit unchanged-head re-reviews (§37).** Reopen empty PR scope for
  `--fresh` or a stronger profile; otherwise report nothing reviewed and preserve
  existing GitHub output. Persist the completed posted review profile. Poll no-op
  heads once without suppressing pending-CI resync, stronger automatic profiles or
  retries of partial reviews; filtered-empty incremental scopes reopen under the same
  fresh/stronger-profile rules and otherwise preserve output.

- **Unsure verifier nitpicks (§36).** Retain unsure medium/low candidates as
  labelled low-severity nitpicks, with cache parity and additive outcome stats.
  Explicit outside-diff classification takes precedence over nitpick routing,
  including without usable source text or a fingerprint. Collapsed PR reasons
  render literally without Markdown formatting or URL/email autolinking.
  Local reports, terminal output and PR dry-run text retain the uncertainty reason.
  Critical/high unsure and refuted outcomes stay unchanged; offline coverage
  establishes policy, not measured live recall.

- **Reviewer output diagnostics (§35).** Bounded redacted final responses and
  pre-gate candidate counts, plus effective endpoint effort, support offline
  miss diagnosis without paying for another model run, including first-dispatch
  failures and initial/repair attempt effort; retained text redacts recognizable
  GitHub tokens and Stripe keys. Diagnostic write failures warn without degrading
  review completion or cache persistence.

- **Inputs and boundaries (§34).** Report concrete defects at any severity and
  prioritise bounded producer–consumer exploration, with a seventh correctness
  lens for value shapes and counterexamples. Offline prompt-contract coverage
  accompanies this change; live recall measurement remains separate.
- **Opt-in maintainability reviewer ([§49](DESIGN.md#49-opt-in-maintainability-reviewer)).**
  A fourth built-in lane, selected only by explicit reviewer configuration, for
  structural complexity a change introduces. Findings name a concrete simpler
  alternative that already fits the codebase and are capped at medium, so they
  never request changes. Default profiles, prompts and signatures are unchanged.
- **Structural review recall.** The maintainability lane inventories the concepts
  a change adds and reports root design causes instead of local symptoms, and
  cross-file findings about one design choice reach the equivalence check. The
  correctness contracts lens compares shipped interfaces with the base version.
  Malformed finding ids and single bad verifier rows no longer discard valid
  findings. The lane stays opt-in and never requests changes.
- **Producer to consumer pairs (§40).** Bounded diff-only identifier references
  connect changed public declarations to other changed files’ added lines,
  including Dart, without relying on a fresh GitNexus index. The evidence stays
  after the stable cache boundary and participates in volatile cache identity.

## Cost

- **Usage telemetry completeness ([§54](DESIGN.md#54-usage-telemetry-completeness)).** Independent cache availability, bounded usage-field presence diagnostics and effective routed plan counts; conservative pricing and sampling policy unchanged. Dedicated branch `fix/review-cost-cache-diagnostics`.
- **Local source-size sampling ([§55](DESIGN.md#55-source-size-sampling-for-local-reviews)).** Extend §39 to branch/staged/commit/changes on dedicated `feat/local-source-sample-threshold`; owner accepts reduced independent second-pass coverage. Preserve scan, explicit/profile precedence, routed guards and cache compatibility; separate from telemetry §54.
- **Automatic database artifact retention ([§53](DESIGN.md#53-automatic-database-artifact-retention)).** Daily bounded 30-day saved-input/response expiry, workflow protection, durable summaries/events/benchmarks preserved, database dry-run and explicit idle-only compaction. Dedicated branch `feat/database-artifact-retention`; no fixture-name cleanup or automatic VACUUM. `revu prune --stalled-runs` (preview with `--dry-run`) clears abandoned running rows that block compaction without touching live runs. Review startup also recovers stalled runs inactive for at least 24 hours unless `retention.enabled = false`.
- **Opaque 9Router gateway (§47, current feature/9router-gateway).** OpenAI-compatible API/subscription upstreams and gateway fallback, explicit metered/subscription billing, bounded model discovery and setup examples; native Codex safeguards stay separate.
- **OpenAI subscription support (G2/G3 shipped).** Owner-local auth and Phase 3
  transport inside DirectRunner, shared concurrency/cooldown, explicit admission-only
  fallback, notional accounting and guarded doctor diagnostics are shipped.
  [`openai-subscription.md`](../openai-subscription.md) §10 records the waived,
  unestablished Phase 4 benchmark gate and shipped Phase 5 setup docs. Live §3
  observations remain unknown; conservative defaults are not backend acceptance,
  benchmark parity or permission for tests to perform live calls.

## Local decision model (Laya)

Laya (`convaiinnovations/laya`, Apache-2.0) answers typed questions (`noul`,
`choice`, `score`) with calibrated probabilities in one ~20 ms forward pass,
locally, no quota. The project sidecar contract is `GET /health` for its required model, then `POST /route {state, questions}`;
revu follows the bounded `/health` + `/route` contract in DESIGN §31 and fails open when
the sidecar is down or unsure. The base checkpoint is near chance zero-shot, so
each item is a fine-tune on labels revu already produces, measured with `revu bench` before it is switched on. The typed-decisions ONNX backend, setup, and manifest work are specified in DESIGN §32 and tracked by dedicated PR `roadmap-32-typed-decisions-onnx`. Order:

- **Reply classifier swap.** `src/feedback/classify.ts` picks open /
  accepted / fixed / rejected / instruction / question with an LLM
  `classifier` agent and a regex fallback. A six-way `choice` over a short
  comment; keep the regex as the fallback tier. Labels: past classifications
  in Hindsight and the bench threads. Lowest risk, first proof.
- **Verifier gate.** Stage 4 spends one gpt-5.5 call per five findings.
  `noul` "is this finding real" on finding text plus its hunk; auto-drop
  confident false, auto-keep confident real, send only the middle band to the
  LLM verifier. Labels: the verifier's own verdicts corrected by feedback
  outcomes. Bench precision/recall with and without the gate is the go/no-go.
- **Profile escalation.** Today `deep` is chosen only on high fan-in from
  stage 1. `choice` over PR title, description, file list and the risk summary
  picks triage / quick / standard / deep for the escalation ladder above.
  Label: PRs that produced accepted high or critical findings should have
  been deep; PRs with no findings could have been quick.
- **Severity recalibration.** Stage 6 orders and caps on reviewer-guessed
  severity. A `score` fitted on acceptance history reorders what makes
  `max_comments`. Easy A/B in bench.
- **Learning-extraction gate.** `noul` "is this reply a teachable rule"
  before the `extract-learning` call. Small.

Not a fit: approval policy. "Safe to approve" stays with the LLM and a human.


## Interaction

- **GitHub PR questions ([§52](DESIGN.md#52-github-pr-questions)).**
  Explicit `@revu ask <question>` and directly addressed multiword questions reuse
  bounded read-only `askPr`, pinned-head citations and durable text delivery.
  Recognition, bounded execution and sanitized durable answer delivery share polling
  and webhook guards; offline acceptance covers replay without inference. Dedicated branch `feat/github-pr-questions`; no linked-repository chat.

- **Headless local false-positive learning ([§51](DESIGN.md#51-headless-local-false-positive-learning)).**
  Read-only saved-finding proposals and explicitly confirmed journal-backed apply;
  exact-file preferences, CLI provenance and durable local-only retention. Dedicated
  branch `feat/headless-false-positive-learning`; no inference or PR feedback bypass.

- **Inline proposed fixes and committable suggestions ([§46](DESIGN.md#46-inline-proposed-fixes-and-committable-suggestions)).**
  Exact-original assertions bind bounded replacements to the reviewed source;
  host-checked diffs and native suggestions remain separate from agent prompts.
  Mechanical validation is not semantic fix approval; no live UI probe is claimed.

- **Submitted review fix prompt (§42; `feat/review-fix-prompt`).** Replace the
  bare GitHub review body with its exact normalized inline-batch count, one
  collapsed copyable aggregate fix prompt and collapsed review info. Bound final
  UTF-8 bytes and disclose record omissions; preserve sticky summary, existing
  inline/command prompts, routing and posting lifecycle. Specification first;
  Oracle Gate 1 precedes implementation.

- **CLI skill installer and core workflows ([§50](DESIGN.md#50-cli-skill-installer-and-core-workflows)).**
  Home-wide CLI-only installation for Claude Code, OpenCode and Codex/universal
  agents; bounded review/fix skills and authorized Revu feedback synchronization.
  Dedicated branch `feat/skill-installer`; no MCP/config/auth changes.

- **Local webhook command receiver ([§48](DESIGN.md#48-local-webhook-command-receiver)).**
  Single-owner `revu webhook serve` on loopback behind an operator-run tunnel
  (Tailscale Funnel). Signed `issue_comment` deliveries for `@revu` commands on
  PR conversations get an App-owned eyes reaction on receipt, removed only after
  the reply is confirmed; polling commands share the same lifecycle. Receive-only
  by default, `--ack-only` without inference, `--execute` opt-in under all guards.
  Not the hosted product.

## Background

- **Codebase scan.** `revu scan`: reviewer over the whole tree in directory
  chunks with a `scan` profile, same verifier, `scan_findings` table, report
  plus optional GitHub issues, owner attribution via CODEOWNERS or blame,
  auto-resolve on merge using §14x blob ids, scheduled by the poller.
- **Wiki as context.** Consume the existing OpenWiki/qmd index as a context
  provider rather than building a wiki.

## Cross-repository coordination

- **Coordinated linked pull requests.** When reviewing a PR, discover companion
  PRs in configured linked repositories. Explicit cross-repository PR references
  are authoritative; exact head-branch matches are a bounded fallback, with no
  fuzzy title or author matching. Add matched PR diffs and provenance as advisory
  linked evidence without widening review scope. Resolve each companion repository's
  review rules from its own `.revu.yaml` or `.coderabbit.yaml` fallback, never from
  the workspace config. Surface ambiguity, unavailable providers and truncation
  instead of treating them as no match.

## Hosted product (idea only)

Multi-tenant App, per-org quotas, hosted poller, billing. Not being pursued;
kept so the open-source CLI's provider and state seams stay hostable.
