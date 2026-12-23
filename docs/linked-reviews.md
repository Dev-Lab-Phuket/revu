# Linked checkout evidence

Set `linked` on a `[[repos]]` entry in trusted host configuration. Each path must
refer to another configured checkout. Revu searches those local checkouts for
consumers of changed API targets; it does not fetch or review their PRs, grant
reviewer tools access to them, or make changes to them.

For a PR review that may post, Revu uses linked checkout evidence, QMD and Hindsight recall only when GitHub confirms the base repository is private and the head belongs to that same repository. Other posted reviews omit these sources and do not reuse preview caches or verifier memos. Local reviews and unpublished previews are unchanged.

Local and PR reviews use the invoking checkout's canonical root, even when run
from a subdirectory. An exact configured checkout entry wins, including an
empty `linked` list. Otherwise a linked worktree can use only the linked paths
of its configured primary checkout. Revu requires reciprocal registration in
that primary's Git worktree registry; it does not fall back for stale,
ambiguous, or unverified checkouts. The configured primary's `.git` may be a
symlink to its Git directory, but a registered worktree path cannot authorize
another checkout through a symlink. The registry query is limited to two seconds,
256 KiB of standard output, and 16 KiB of standard error. If it fails or exceeds
any limit, Revu searches no inherited links and reports worktree verification as
unavailable. If the registration is stale, ambiguous, or does not match, Revu
also searches nothing and reports that the registration was not verified.
This does not change which checkout is reviewed or which profiles, rules, or
permissions apply.

Local and PR text output identifies each linked repository by its position and
safe basename, for example `Linked repository #2 (graphql-gateway)`. Basenames
longer than 64 bytes or containing anything other than ASCII letters, digits,
periods, underscores, or hyphens are omitted; the ordinal still appears. Revu
never prints checkout paths or command errors in these status lines. It reports
retained matches (including zero), partial evidence with its main cause, or a skip
or failure reason, including when review results are reused from cache. If a run
guard refuses a PR review with a nonempty diff before context is collected, the
linked search does not run and no linked status is printed. A later refusal can
still follow a completed search and its status. These labels and outcomes
are not part of reviewer evidence, cache identity, JSON, or streamed events.

The search is advisory and textual. Revu considers the first eight configured
entries in order, skipping repeated paths to the same checkout. It searches up to
25 targets and retains at most five matches per target per checkout, 20 per
checkout, and 60 total. Routes and identifiers each get half the available
checkout slots, with unused slots going to the other kind. Each checkout's
search is bounded to five seconds and 256,000 output bytes; in mixed searches
the HTTP pass can spend at most half of each budget, leaving capacity for
identifiers. If one pass fails, results from
the other pass remain available as partial evidence. HTTP candidate validation
opens at most 256 script files and reads at most 1 MiB per checkout. A literal
argument in a multiline call is reported at the verified search hit on the
argument line. The reviewer prompt's linked evidence is capped at 8,000 bytes;
match details are dropped before checkout details and changed targets. Empty, trivial, and targetless
diffs do not trigger a linked search. A zero count does not prove that there are
no consumers.

Target discovery uses only filtered diff hunks. GraphQL discovery includes
queries, mutations, and subscriptions and carries selection and argument
context across adjacent visible hunks of the same file,
separately for the old and new versions. Missing lines can change that context,
so a disconnected hunk may miss fields unless it shows a new definition. Script
calls and tagged templates split across hunks may also be missed. JavaScript
regex literals are recognized in common expression positions. Regex literals
immediately after unbraced `if` or `while` headers and absolute URLs with
bracketed IPv6 hosts or uppercase schemes are not recognized. In `.jsx` and
`.tsx`, discovery skips text in simple tags and fragments but still scans their
braced children; complex tag attributes and incomplete markup are heuristic
limits. This is not a full script parser.
