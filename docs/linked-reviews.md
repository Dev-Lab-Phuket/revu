# Linked checkout evidence

Set `linked` on a `[[repos]]` entry in trusted host configuration. Each path must
refer to another configured checkout. Revu searches those local checkouts for
consumers of changed API targets; it does not fetch or review their PRs, grant
reviewer tools access to them, or make changes to them.

Local and PR reviews use the invoking checkout's canonical root, even when run
from a subdirectory. An exact configured checkout entry wins, including an
empty `linked` list. Otherwise a linked worktree can use only the linked paths
of its configured primary checkout. Revu requires reciprocal registration in
that primary's Git worktree registry; it does not fall back for stale,
ambiguous, or unverified checkouts. The configured primary's `.git` may be a
symlink to its Git directory, but a registered worktree path cannot authorize
another checkout through a symlink. If the registry query fails or exceeds its
two-second or 256 KiB output limit, Revu searches no inherited links and reports
worktree verification as unavailable when it would otherwise search them.
This does not change which checkout is reviewed or which profiles, rules, or
permissions apply.

Local and PR text output identifies each linked repository by its position and
safe basename, for example `Linked repository #2 (graphql-gateway)`. Basenames
longer than 64 bytes or containing anything other than ASCII letters, digits,
periods, underscores, or hyphens are omitted; the ordinal still appears. Revu
never prints checkout paths or command errors in these status lines. It reports
retained matches (including zero), partial evidence, or a skip or failure reason,
including when review results are reused from cache. These labels and outcomes
are not part of reviewer evidence, cache identity, JSON, or streamed events.

The search is advisory and textual. Revu searches up to eight linked checkouts
and 25 targets, retains at most five matches per target per checkout, 20 per
checkout, and 60 total. Each search is bounded to five seconds and 256,000 output
bytes; the reviewer prompt has a separate evidence size limit. Empty, trivial,
and targetless diffs do not trigger a linked search. A zero count does not prove
that there are no consumers.
