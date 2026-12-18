# Prevent overlapping duplicate review findings

This historical plan uses TypeScript source paths from the [archived reference](../rust-rewrite/BRIEF.md). Use the current Rust checks below for follow-up work.

[DESIGN §43](../DESIGN.md#43-evidence-backed-duplicate-finding-foundation)
is authoritative. Delivery separates dormant host foundation, bounded equivalence
execution and shared PR/local accounting. Independent review-body presentation is
covered by §42; do not implement a second presentation slice.

## Problem and rationale

Distinct fingerprints and nearby anchors can describe one causal defect. Exact
fingerprint or numerical-location merging alone cannot safely distinguish
paraphrases from independent bugs. Use bounded verifier-assisted equivalence
followed by deterministic host grouping, not broad fuzzy-text/proximity merging.
Reuse the read-only verifier; add no reviewer, dependency, public Finding field,
replacement fingerprint or migration in this slice.

## 1. Synthetic regression fixtures

Use independently authored synthetic findings and source: five constructed
findings can represent three issue groups. Kind/rule/severity/confidence,
verification decisions, contributor metadata and supplied pair judgments are
explicit test assumptions, not recovered production facts. Conditional replay
proves host selection, inline mapping and matching summary counts only; it does
not establish historical gate eligibility, original task payload sufficiency,
model accuracy or live recall.

## 2. Prepare bounded candidate pairs

After fresh and cached findings converge and documentation qualification completes, prepare pairs with these initial gates:

- Both are independently verified real reviewer findings; no unsure/unverified or static/risk merging.
- Exact same repository-relative file.
- Valid source anchors within 12 lines.
- Equal kind and equal rule_id, including both absent.
- At most 20 pairs per run, five pairs per request, four requests per run.
- Stable content/anchor order, never random IDs or completion order.
- Incomplete or oversized evidence retains both findings.

These gates bound candidate selection; none proves equivalence. Do not automatically merge based on title/token similarity.

## 3. Execute a narrow equivalence task

Add a dedicated Markdown prompt using the configured verifier model and existing read-only agent. Supply both findings, separate suggestions, and bounded source context. Use strict internal responses containing a host-assigned pair ID, `same | different | unsure`, and a bounded reason.

Return same only if both findings describe the same triggering condition and causal defect, and one correction resolves both without an additional independently required change. Shared symptoms with different causes, different objects/branches, separately required corrections, and incompatible remedies without evidence of equivalence are different.

Unknown IDs, duplicate or missing responses, malformed output, timeout, refusal, uncertainty, and truncation retain both findings.

G2 single-attempt execution disables transport retries explicitly (`transportRetries: false`), in addition to one turn and no finalizer/repair. This also disables reactive Codex authentication redispatch; ordinary runner callers retain their existing retry defaults. DirectRunner-backed offline regressions cover retryable HTTP 429/503, network failure and request timeout on both API transports, plus terminal Codex authentication rejection. No live inference is used.

Use a post-reconstruction task rather than piggybacking on verification: fresh verifier batches do not necessarily contain both findings, and cached findings bypass fresh verification.

## 4. Group deterministically in the shared filter

The model supplies pair judgments; the filter owns grouping and output eligibility.

- Preserve legacy exact-fingerprint deduplication.
- Replace unconditional same-location merging of distinct reviewer fingerprints with evidence-backed equivalence.
- Sort inputs deterministically. Add a member only if every pair connecting it to existing group members is affirmatively same. Missing decisions prohibit joining.
- Do not use transitive connected components: A~B and B~C do not establish A~C.
- Prefer an inline-eligible representative, then highest severity, highest confidence, then existing stable content/anchor tie-breakers.
- Keep the representative body, suggestion, fingerprint, and verification evidence unchanged. Do not synthesize an unverified combined explanation or suggestion.
- Preserve internal member fingerprints and contributor identities. Keep custom-agent branding only when all contributors agree.
- Do not sum seen_in blindly; preserve representative counts unless unique contributor accounting prevents sample overlap inflation.
- Apply routing, summary counts, and caps after grouping.

### Suppression

Prepare equivalence candidates only after learning exceptions, explicit rejected fingerprints, and existing open-location suppression. A rejected member must not cause a differently fingerprinted finding to be rejected through similarity.

After grouping, suppress the current group if any present member fingerprint is already posted; otherwise post only its representative.

## 5. Cache, state, accounting, and failure behavior

- Use the same post-reconstruction path for PR and local reviews.
- Keep raw verified cache entries, not merged presentation output. No chunk-cache format change or database migration is proposed.
- Do not cache pair decisions initially; recompute on reconstructed candidates.
- Verifier prompt changes use existing registry/signature invalidation machinery. Recheck actual signature consequences during implementation.
- Include equivalence requests in cumulative admission, estimates, usage, events, cancellation, and actual-cost accounting.
- All-cache runs may incur bounded equivalence work; expose this truthfully.
- When verification is disabled, skip semantic merging.
- Guard refusal or optional equivalence failure retains verified findings and reports duplicate checking as incomplete. Never bypass guards or claim a clean deduplication result.

### Current G3 implementation

G3 activates the shared evidence coordinator in PR and local output after canonical cache reconstruction and documentation qualification. Raw cache proposals remain independent. Optional reservation is up to four requests within remaining run capacity, not a reason to refuse mandatory review; reconstructed batch counts replace it, and each dispatch rechecks cumulative actual attempts plus remaining batches, observed cost completeness and historical estimates. A zero cost budget admits no optional inference. Unknown prices/usage stay incomplete; abort and fatal guard failures propagate with partial accounting and existing no-post barriers. Duplicate-check stats expose status, candidate/selected/omitted pairs, requests, judgments, merged count and bounded host reasons. Historical alternate-only identity and live accuracy remain explicitly unsolved; offline affirmative fixtures prove plumbing only.

G3 remediation regressions exercise the actual PR and local entry points with constructed five-to-three judgments, final posted representative metadata/summary counts, positive optional-cost and run-limit stops between batches, pending walkthrough cost reservation, unknown partial usage, and abort/fatal terminal-event plus persisted-cost reconciliation. Source windows use the effective normalized runner ignore policy, including repository additions and directory patterns. Canonical eligibility rebinding and cache filtering use precomputed exact-content lookup keys rather than nested serialization scans. These are offline host-plumbing checks, not model-accuracy evidence; full-suite/publication gates remain script-owned.

### Explicit limits

Without persistent semantic aliases, a later run containing only a previously unposted alternate fingerprint may repost the issue. Current-group suppression does not solve historical semantic identity. Durable aliases require separate rejection, resolution, and changed-defect lifecycle rules.

Legacy exact-fingerprint collisions can already collapse distinct findings, including in review fan-out (`src/stages/review.ts:2403–2408`). Changing that identity contract is outside this slice.

## 6. Independent review-body improvement

Preserve DESIGN §42’s submitted-review aggregate fix prompt: final normalized inline-batch count, bounded copyable prompt, review info and omission disclosures. Do not replace it with a count-only sentence, duplicate it or change authentication/App identity. Supply final `plan.inline` representatives, not raw equivalence members.

Historical comment mutation and App identity changes remain out of scope.

## Implementation sequence and ownership

1. **Isolate and specify — implementer:** use the dedicated feature branch/worktree, preserve unrelated work, read DESIGN in full and respect ROADMAP boundaries. Never add new work under frozen §14.
2. **Fixtures and host grouping — implementer:** add independently synthetic source/finding fixtures; preserve the external filter entry point and test supplied pair judgments before inference integration.
3. **Equivalence execution — implementer:** add a small module under `src/stages/`, a prompt under `prompts/`, and a task-header mode in `agents/verifier/prompt.md`; leave verifier tools read-only. Add strict response validation and mocked runner tests.
4. **Shared integration — implementer:** wire post-reconstruction paths in `src/cli/pr.ts` and `src/cli/local.ts`; update admission/accounting helpers and `src/plan-guard.ts`; verify `src/cli/local-cache.ts` persists raw findings. Keep `src/output/github.ts` a mapper.
5. **Presentation slice:** preserve DESIGN §42’s renderer and posting integration, with no additional presentation slice.
6. **Risk review — Oracle:** assess grouping, trust boundaries, suppression, state/cache behavior, accounting, and evidence limitations.
7. **Acceptance — validation owner:** reconcile the focused/full evidence path and final results without public private-source evidence.

## Acceptance and evidence path

| Claim/scenario | Required evidence | Owner |
| --- | --- | --- |
| Synthetic duplicates collapse; independent issue survives | Offline fixture replay with supplied affirmative judgments yields three selected findings and inline comments with matching summary | Implementer / validation |
| Input evidence is sufficient | Inspect the bounded synthetic task payload for both causal relationships and remedies without truncation | Parent / Oracle |
| Distinct issues survive | Negative fixtures: same line with distinct fingerprints; close anchors with different remedies; similar language and independent causes | Implementer |
| Candidate scope stays bounded | Different file/rule/kind and static/risk findings do not become pairs; caps enforced | Implementer |
| Uncertainty is safe | Different, unsure, missing, malformed, timeout/refusal outcomes retain both | Implementer |
| Determinism | Reversed order and random IDs yield identical candidate order, grouping, representatives, counts | Implementer |
| No transitive overmerge | A~B, B~C, A!=C never collapses all three | Implementer / Oracle |
| Suppression remains correct | Posted nonrepresentative suppresses current group; rejected/learning-suppressed members do not propagate rejection | Implementer / Oracle |
| Cache parity | Fresh/fresh, fresh/cache, all-cache reconstruction yield equivalent grouping inputs/output given the same judgments | Implementer |
| Repeated run behavior | Identical run containing posted representative does not repost; alternate-only limitation remains explicit | Implementer |
| Accounting and guards | Caps, abort, timeout and refusal preserve truthful usage and verified findings; no guard bypass | Implementer / Oracle |

Mocked judgments prove plumbing and deterministic grouping, not model accuracy. Actual paraphrase recognition requires a separately authorized bounded evaluation using positive and negative fixtures. Do not perform live evaluation during planning or CI. Model variability means deterministic grouping is conditional on the supplied judgments, not a promise of identical live model responses.

Validation ownership: focused coordinator/cache/protocol tests and the larger focused matrix are run in the writer worktree. Full-suite/build, independent review, Git change analysis, publication and head-specific self-review remain workflow-script gates, not claims established by the conditional replay. QMD has no indexed documents.

Required workflow checks:

- GitNexus impact analysis before editing; report HIGH/CRITICAL and resolve UNKNOWN rather than treating it as low risk.
- Focused tests with `ci/accept.sh FILTER`, then the Rust workspace checks in [Development checks](../development.md).
- GitNexus change analysis before committing, with complete/non-truncated evidence.
- Oracle review.
- Once a future PR exists, completed Revu dry-run self-review immediately after opening and after every head-changing push. Refused/partial/failed reviews do not satisfy the gate. No --force bypass.

## Decision before implementation

Implementation/publication authority comes from the current task, not this historical plan. Live accuracy evaluation requires separate authorization. Offline five-to-three acceptance is conditional host plumbing with synthetic eligibility and supplied judgments, not original production eligibility or model accuracy.
