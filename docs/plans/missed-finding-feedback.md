# External missed-finding feedback

## Purpose and authority

Capture a genuine operator-verified external miss against an immutable saved review,
retain its original evidence, and optionally add narrow positive review guidance.
This is not model retraining, automatic bot ingestion, equivalence checking, causal
diagnosis or measured recall improvement. External titles, references and evidence
are operator assertions, never trusted bot instructions. No reference is fetched.

## Commands

- `learnings propose-miss RUN --repo PATH --file FILE --line N [--end-line N] --commit SHA --source coderabbit|human|other --external-ref URL_OR_ID --title TEXT --reason TEXT --evidence TEXT [--statement TEXT] [--stage context|reviewer|verifier|filter|unknown] [--distinct ID]... --json`
- `learnings apply-miss PROPOSAL_FILE --repo PATH --confirm DIGEST --json`
- `learnings list-misses --repo PATH --json`

Proposal emits JSON only and writes nothing. The caller saves the complete successful
envelope, inspects it and confirms its exact digest before apply. Missing statement
means record-only. Stage is stored as `operator_hypothesis`, not a host conclusion.
Nearby saved `finding.added` locations and same-repository/PR posted findings require
the exact set of repeatable `--distinct` IDs. Overlap is the same path within the
proposed range plus/minus three lines; posted state checks both original and current
coordinates, across all outcomes (including accepted, rejected and fixed). The ID is
the saved event finding ID when that fingerprint has an event, otherwise the posted
fingerprint itself. A shared fingerprint produces one entry, retaining both event
and posted provenance. Entries bind the event coordinates and the currently saved
posted original/current coordinates and outcome; apply recomputes them and refuses
relevant drift. These are current coordinates, not historical original-snapshot
certainty or an equivalence proof; supplied evidence records a human assertion of
distinctness. Unrelated posted findings do not block proposals. Incremental or
unknown-scope PR runs and running runs remain refused. Distinct IDs are sorted by
UTF-8 bytes, independent of locale.

The saved final finding inventory must be complete: exactly one matching terminal
run.completed event, last in the saved stream, with the saved run ID, final status
(completed or partial) and findings_n matching the finished state row and retained
finding.added count. Every finding requires a valid unique ID and fingerprint and
bounded location. Missing/dropped/oversized events, duplicate or partial identities,
missing/mismatched terminals and failed/aborted runs are refused, even if the state
row says completed. Partial runs qualify only with this complete final inventory.
Apply repeats this boundary through missFacts. Counts and identities establish
recorded inventory coverage, not defect equivalence or historical posted semantics;
no new journal exists to recover lost events or prove more than the saved protocol.

## Identity and bounds

Version 1 strict proposals bind canonical repository path/key, run ID, saved mode, PR,
head SHA and status, external reference/title/source, new-side location, redacted
excerpt and blob OID, reason/evidence, distinct finding IDs/fingerprints, diagnosis,
and optional exact-file `rule` candidate. Digest is SHA-256 over
`revu-missed-finding-v1\0` followed by canonical JSON without the digest field.
The old false-positive proposal schema and digest are unchanged.

Only saved PR/branch/commit modes with the exact supplied immutable head qualify.
Staged/changes/scan are refused. Snapshot reads use fixed read-only Git argv, literal
validated paths and SHA identities, no checkout source or VCS/model provider. Only
regular executable/non-executable blobs qualify, not symlinks or submodules. Source
is UTF-8, nonbinary and at most 1 MiB; excerpt at most 12,000 characters. Lines must
exist. Complete recorded chunk diffs, when available, constrain the new-side range
for files present in those chunks; old-side-only/outside-hunk ranges are refused.
A file absent from complete retained chunks may be recorded as out-of-scope, but
this does not prove absence from the original unfiltered diff. Missing artifacts
do not invent scope from the checkout.

Proposal files are bounded regular no-follow/nonblocking reads, maximum 64 KiB.
Proposal acceptance reserves exact UTF-8 bytes for pretty proposal JSON/newline,
the compact committed envelope, and the shared pretty pending serializer; apply
uses that same pending serializer before any guidance mutation.
Stored committed records retain their historical proposal/compact-record bounds
without requiring a new reservation envelope. A legacy near-limit proposal may
remain listable but fail new apply/reapply admission under the pending bound.
Text and literal identities use existing bounded validators; unsafe/glob paths are
refused rather than widened. At most 10,000 saved events are read in 1,000-event
pages; incomplete identity evidence fails closed. Listing accepts at most 1,000
strict digest-named records and enumerates at most 2,000 total entries. Only regular
files with the exact atomicWriteText temporary-name shape are skipped; unknown
entries, symlinks and corrupt records are refused.
Listing selects the repository key, including validated records from other canonical
checkout paths with that key (clones/worktrees). Apply still requires the exact
canonical checkout path bound into the proposal.

## Diagnosis limits

Diagnosis is deterministic proposal-time evidence. It records run status/cost
completeness, yes/no/unknown recorded chunk membership and matching recorded task
failures/timeouts/caps when available. Missing/corrupt/expired chunk metadata is
unknown, never inferred zero. Per-chunk skipped counts remain unavailable/null.
Retained candidate counts and literal path mentions are observations only when
all matching tasks have bounded retained outputs; missing or truncated coverage
remains unknown. Neither counts nor mentions establish defect equivalence or cause.
The original diagnosis stays in the record if retention later expires artifacts.
Task aggregates require a complete identity-bearing review completion-event inventory,
with unique task IDs and progress positions covering the saved tasks_total. Bounded
instance statistics alone never prove completeness. Legacy/missing identities,
inconsistent totals or expired/capped event coverage leave task aggregates and output
coverage unknown. In a complete modern inventory, omitted timeout/cap flags mean false
(the producer emits true-or-absent); missing task metadata does not mean false.

## Apply and persistence

Apply verifies digest, exact confirmation and canonical repository binding. A strictly
bound committed record replays before live state revalidation, even if saved artifacts
expire or posted outcomes later change; it does not recreate removed guidance. New
records revalidate saved run/head/status, snapshot blob/excerpt, supplied location and
posted-overlap identities using a fresh read-only state snapshot after lock waits.
There are no state migrations, triage operations, finding outcome changes or
rejected-fingerprint mutations. No model, GitHub, Hindsight or network construction
is involved.

All cooperating applies serialize through a repository-key record-directory lock,
then the existing learning mutation lock. The record-lock key is a sibling of the
record directory, so its SQLite bookkeeping is never enumerated as evidence. New
records reserve their digest path durably before guidance installation using a strict
`{version:1,status:"pending",proposal,reserved_at}` envelope. Committed envelopes and
digest identities are unchanged; pending is never committed evidence. Listing keeps
`records` committed-only and reports additive `pending` entries. Both count toward
1,000 slots; new reservations need two free directory entries, retries one, within
the 2,000-entry cap including atomic temporary files. Identical pending retries
revalidate and adopt/install guidance before replacing the same path with a committed
record. Replay syncs the directory under lock and never recreates guidance. Sync
failures retain the existing uncertain-outcome error contract. No evidence is evicted
and reservations have no automatic expiry/deletion; abandoned reservations and crash
temps can exhaust capacity. Legacy full unreserved half-applies refuse safely until
capacity is available; unlimited retry liveness is not promised. These locks do not
synchronize independent state writers/manual edits or make learning and record
persistence one transaction.

Persist `<state-db-parent>/missed-findings/<encoded-repo-key>/<digest>.json` with
proposal, `learning_id` and `applied_at`; the learning ID is non-null exactly when
the proposal has a candidate, without requiring that learning to still exist.
Injected state requires its explicit path, used for the fresh persisted snapshot.
The existing state DB parent is canonicalized with realpath; host parent symlinks
(including macOS /var and dotfile parents) are allowed. Only feature-owned
missed-findings/key directory components reject symlinks; records use bounded
no-follow reads and atomic writes. The existing canonical learning lock controls
learning-store paths. Optional learning uses existing store policy, canonical sequential
IDs, `source.thread = miss:<digest>`, local author, CLI origin and actual PR number
(or zero for local runs). Adopt an identical half-applied learning by thread after
a crash before record persistence. Conflicting behavior fields or source identities
fail closed.
The result includes version, committed status, replay, learning ID/null, record path,
digest and exit code. JSON errors use the existing CLI error envelope and nonzero exit.

Crash window: learning persistence and record persistence are not one transaction.
After a crash before the record is written, retry adopts the identical surviving
learning. If an operator manually removes that learning before retry, the absent
record cannot distinguish removal from never-written guidance, so retry can recreate
it. Stop retrying that proposal after such manual removal. Once a record exists,
replay does not resurrect removed guidance.

Positive rules are review/verifier context, not exceptions or deterministic filters.
Matching guidance may activate the guidelines reviewer and change cache keys and
cost. The optional learning may live in repository storage when that is the existing
host-selected policy. Regression records live outside the checkout by default, but
follow the parent of `REVU_STATE_PATH`. An in-checkout state path also places records
inside the checkout; keep the state path outside it when evidence must remain private.

## Evidence and deferrals

Synthetic offline regressions establish host contracts only, not live recall or
backend acceptance. Final full acceptance, typecheck/lint/build and mandatory Revu
self-review belong to the lead validation/publication workflow.

Deferred: automatic bot import/fetch, model equivalence/causal diagnosis, golden
conversion, replay, Hindsight retention, broader scopes, mutable-worktree runs,
TUI and record editing/removal.
