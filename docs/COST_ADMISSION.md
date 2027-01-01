# Cost admission completeness

This note describes the guard-hardening implementation on the in-progress branch.
Implementation and focused tests are offline-reviewed, not merged or live-accepted.
Authoritative cost context: [DESIGN §§14m.C–E and 14u.D](DESIGN.md) and
[openai-subscription.md §4.3](../openai-subscription.md#43-usage-and-cost).
The frozen DESIGN sections are unchanged; this note details current admission.

## OpenAI-compatible measured totals

- Valid nonnegative integer prompt and completion totals establish `usageComplete`; optional cache/reasoning details are tracked separately by `usageDetailsComplete` (`usage_detail_complete` on persisted instances/stage attempts).
- Supplied cache must not exceed prompt, and reasoning must not exceed completion; malformed/missing totals or impossible supplied details remain incomplete. Anthropic and native Codex completeness are unchanged.
- Unknown cache is charged conservatively at full configured input price; known cache uses its configured rate, constrained to `cached_input <= input`. Reasoning shares the output price. These configured-price amounts are conservative accounting, not exact invoices. Missing prices still remain incomplete.
- Unknown breakdowns are unavailable in human cache metrics, not measured zero; first-turn cache reads are omitted when unknown. Gate, equivalence, status and finite spending-guard semantics are unchanged.

## Review admission

- `selectCostGuard` accepts optional `measuredCostComplete`: absent preserves
  initial planning, not an assertion of measured completeness. Missing initial
  history alone does not refuse admission or imply that inference cost is zero.
- Revu records a reason and cautious token estimate for each request with missing
  counts when the transport reports the gap. With `review.max_cost_usd`, limits
  compare measured spend plus priced gap estimates. Estimates are not measurements
  and never change measured cost or its completeness. An uncovered metered gap
  still refuses further model stages before the `--force` shortcut, with
  `reason: "cost"` and `accountingIncomplete: true`.
- Complete zero is admissible at a zero review cap; equality is admissible.
  Numeric review refusal remains strict `>`; daily closure remains `>=`.
  Legacy `--force` bypasses numeric review-cost and planned-run-size refusals,
  not observed incompleteness or daily closure. Cost precedes size when both fail.
- Historical estimates retain exact reviewer/model matching, repository scope,
  and medians from up to 20 matching task instances in completed runs, multiplied
  by runnable fresh counts. Eligible complete priced usage remains usable;
  positive fully priced subscription lower bounds remain eligible without
  upgrading completeness. Unpriced/unmeasured history supplies no estimate.
- Continuation guards retain measured spend plus available remaining-work
  estimates. The explicit existing **post-review missing-price compatibility
  skip** remains: unpriced models on that path omit the observed-completeness
  check and measured-cost admission, rather than declaring accounting complete.

## Cumulative accounting and refusal

- PR/local checkpoints rebuild cumulative totals from distinct reviewer and
  stage attempts, including gate, documentation, verifier and PR fix-check work
  where applicable; they never sum successive cumulative snapshots. Failed
  attempts and their lower bounds survive retries and later successful attempts.
- Refusal stops subsequent stages/publication, exits 2, persists `refused` when
  state is enabled, and emits one terminal event with retained usage, billing
  components, completeness and executed counts. Abort/fatal precedence remains.
- Before the first model-capable stage, control flow proves no inference occurred:
  initial PR/local refusals and preparation failures persist complete-zero cost
  and zero usage. The poller’s separate deterministic oversized-summary row also
  records complete zero. Once model execution may have started, existing attempt
  accounting remains authoritative; status, empty instances, and zero counters
  never upgrade unknown or incomplete spend. Historical rows are not rewritten.
- Covered terminal producers: PR initial refusal and pre-stage failure/abort;
  local initial/planning refusal, preparation failure/abort, and trivial-change
  completion (including partial static checks); poll oversized-summary publication
  and publication failure; ask refusal, preparation failure and pre-run abort.
  Ask uses its runner-call lifecycle flag: zero attempts is complete zero even
  without model pricing, while a started call without telemetry remains incomplete.
  Ask refusal results agree with their complete-zero stored receipts. Local/PR
  abort cleanup preserves lifecycle-proven zero if primary finalization fails;
  model-started failures remain conservative.
  Local trivial completion explicitly finalizes its real status and retains any
  preceding gate accounting instead of falling through to abort cleanup.
- Later PR/local refusals, trivial PR fix-check/documentation work, ordinary
  completion/posting and failures after a model-capable stage retain cumulative
  stage accounting. State `finishRun`, `abortRun`, and successful-post adapters
  cannot prove model-free execution themselves and do not default unknown cost
  to zero. Scan runs use the local producer; no additional run producers exist.
- Logical planned counts include skipped/reused identities exactly once;
  runnable/chargeable counts stay separate. Deferred work is not executed work.
  PR results expose optional `refusalReason: "cost" | "size"`; structured refusal
  metadata, not diagnostic text, identifies cost refusal to the poller.

## Daily snapshot and polling

- The daily guard reads all run statuses plus recorded command amounts for the
  normalized repository since UTC midnight.
  Metered cost must be measured or fully covered by priced estimates. A missing
  run cost without component accounting, zero counters or empty instances do not
  prove zero inference.
- Empty history is complete zero. Recorded commands retain their amount-only
  contract; pending receipts/missing rows do not establish unrecorded zero spend.
- With a daily cap, initial and dynamic command/automatic-review admission require
  covered accounting and measured plus estimated spend below the cap. An uncovered
  gap still closes the limit. Feedback and CI resync continue;
  deferred heads remain eligible. Typed cost refusals neither become oversized-PR
  summaries nor suggest force; explicit size and legacy size-shaped results remain
  compatible. No daily cap adds no completeness gate.
- Admission is snapshot-based, not a reservation system or concurrency guarantee.
  Subscription costs are configured-price notional lower bounds, not actual
  dollars charged or measured subscription allowance consumption.
