# Opt-in local documentation-contract review

`LocalReviewOptions.docsContract` defaults off and is programmatic only. It accepts
branch mode with an active correctness reviewer, without exact chunks. A bounded
selector joins added present-tense prose claims to changed source candidates, then
appends one ordinary documentation chunk and one correctness task after planning
(and after each gate replan). No evidence means no task, not known-correct.

Selection is deterministic: four documents, 200 added lines, 32 claims, 12 terms
per claim / 128 total, 12 source hunks, 4096 bytes per hunk / 16 KiB total. Head
structure reads are regular UTF-8 files capped at 256 KiB and bound to the trusted
reviewed Git blob (SHA-1 or SHA-256) plus every new-side selected hunk row. Dirty,
missing or mismatched structure is explicitly incomplete (`structure_unverified`,
with `claim_head_mismatch` when applicable). Hunk-local fallback admits only hunks
starting at line one with no detected row mismatch; mid-file opening state is unknown and skipped.
Fences, front matter, HTML comments, headings, historical files and future sections
are excluded. Present-tense claims about releases/history are not future claims.
Repository selection classifications override path heuristics.
English lexical matches are candidates, never proof. Omissions remain explicit.
Structural evidence comes from positioned CommonMark/GFM mdast parsing using exact
`mdast-util-from-markdown` 2.0.3, `mdast-util-gfm` 3.1.0 and
`micromark-extension-gfm` 3.0.0 pins (both syntax and mdast extensions enabled).
Original source rows, not rendered/reconstructed text, retain claim coordinates.
ATX/Setext headings use visible inline text excluding HTML; ancestry is scoped to
actual quote containers, including lazy continuations, and inherited exclusions.
Lists and link/image/URL/table rows stay nonreportable. Single-line code spans
retain historical identifier eligibility only alongside ordinary visible prose;
code-only rows and all rows touched by multiline code spans stay nonowned.
Initial YAML/TOML metadata is space-masked without changing UTF-16 offsets or
newlines; unterminated metadata fails closed. No metadata interpretation is done.
Before synchronous parsing, all inputs (including fallback) are capped at 256 KiB.
An iterative validation pass limits the entire AST to 8192 node visits; exhaustion,
invalid positions or parse/traversal exceptions discard all eligibility and report
explicit omissions. This bounds traversal, not synchronous parser execution time.
CommonMark can end a block HTML/list earlier than the previous conservative policy.
Within that AST container, otherwise eligible adjacent prose is withheld until an
untouched blank source row, with `markdown_adjacent_structure` incompleteness.
This deliberate ownership restriction is not a second comment/fence recognizer.
A separate quote container does not inherit adjacency suppression. Supported AST
inline HTML/code ranges replace old same-line-only/ambiguous-comment workarounds.
During whole-tree validation, any parser-produced HTML node whose last comment
opener lacks a following close suppresses all ownership from that node’s start
through the document remainder, with one `markdown_unterminated_comment` omission.
Raw paragraph closers do not restore ownership, even after a blank/container exit.
This is conservative fail-closed policy, not browser/sanitizer HTML semantics.
Raw HTML interpretation beyond parser ranges (including script/style/pre/textarea
semantics) is unsupported; no separate raw-source HTML recognizer is maintained.
Additional scan bounds are 256 original source hunks / 256 KiB, and 32 KiB per
documentation hunk / 128 KiB per selected document. Oversized source hunks become
deterministic whole-line new-side windows, each at most 4096 UTF-8 bytes. Windows
retain absolute coordinates and added/context markers, omit deletions, and are
explicitly partial, not full files. Single oversized lines are skipped whole.
Only emitted window bytes participate in lexical matching; windowing/omissions
mark coverage incomplete. The 12-item / 16 KiB emitted evidence cap is unchanged.

Only matched added claim lines are owned. Documentation hunks are context; source
evidence is untrusted and nonreportable. The normal correctness runner, tools,
limits, repair, verifier, schema and filters remain in force. Ownership is gated
before deduplication and again by attributed finding ID after verification,
including partial and verify-off paths.
When ordinary and contract contributors merge under one final finding ID, any
contract contribution conservatively applies claim-only post-verifier ownership
to the merged finding. This can suppress an ordinary relocation outside claims.

Domain-separated identity binds selection, owned coordinates, structure mode,
omissions, stopwords and the dedicated prompt. Shared prompt/registry digests and
default-off bytes remain unchanged. Only the synthetic task is excluded from local
cache; ordinary caching stays active. Counts include the task before admission.
Before dispatch, conservative uncached input pricing adds ceil(contract + doc
bytes / 3) times the effective review turn limit. Subscription real spend is zero.
Unknown contract pricing explicitly refuses when max_cost_usd is configured,
without erasing a known review estimate or changing global guard null semantics.
This uses existing accounting-incomplete guard refusal semantics: persisted
status refused, exit 2, zero dispatched inference, and no --force bypass.
Gate pre-admission reserves gate tasks plus one contract task, not all uncached
review work. Initial contract-bearing inventory gets a no-write recordability
preflight before gate spend (also before dispatch with gate off/shadow): bounded
construction, artifact availability, run identity, and absence of an existing input.
This is not a reservation or a guarantee of a later disk write. Gate replanning
may change the final inventory, and availability/storage may race the preflight.
Post-review guards use measured accounting without adding this surcharge again.
Actual accounting remains runner-measured, never replaced by this estimate.

The final replanned inventory includes the synthetic documentation chunk and is
written once through the existing immutable store before reviewer dispatch.
A final construction/write failure retains measured gate spend and blocks reviewers.
If inventory storage is unavailable or recording fails, refuse before reviewer
dispatch rather than running an unrecorded synthetic task.
Its reserved domain-prefixed identity explicitly returns "documentation-contract rerun unsupported":
contract evidence is not silently discarded in a rerun. No CLI/config/PR expansion,
new agent or service, or recall improvement is claimed. Offline mocked
tests establish selection, delivery and host enforcement only.
