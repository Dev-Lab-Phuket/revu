# Snapshot preparation latency and cancellation rationale

[DESIGN §44](../DESIGN.md#44-exact-pr-gitnexus-snapshots) is authoritative. This
note preserves the generic timeout, diagnostics and validation contract without
private workload measurements or operational logs. Historical private evaluation
details omitted; no synthetic timing, count or performance history replaces them.

## Phase policy

Analyzer duration varies with repository shape and host load; a short aggregate
deadline can expire during otherwise valid indexing. The original policy therefore
let analysis wait for completion or caller cancellation, without a deadline. The
Rust implementation differs: it stops analysis after 240 seconds. Pre-analysis
preparation and post-analysis validation have separate 240-second budgets.
Consumer-session deadlines remain unchanged. This is a latency policy, not an
indexing-throughput improvement or a hard CPU/RSS quota.

Keep one analyzer worker, tracked-leaf/blob/file bounds and both full tracked-byte
validation boundaries. Never replace content validation with stat/index-only
checks. Optional unavailability retains truthful Git fallback, unknown metrics
and no unsupported escalation; it never falls back to the shared primary graph.

## Output and diagnostics

Drain and discard everything the analyzer prints, and record only its byte count.
It is progress, not graph evidence, and grows with the repository, so it never
rejects a snapshot. The analysis deadline bounds a runaway analyzer, and the graph
is accepted only through its validated metadata. The tracked-file listing and
analyzer metadata also grow with the repository: the leaf limit bounds their
entries, and a separate 16 MiB limit bounds their memory. All other Git output
keeps the shared 1 MiB cap. No raw output, paths, arguments, environment or
exceptions enter structured details, public events, summaries or cache identity.
Retained positively owned paths may reach operator-only cleanup warnings, not
public route diagnostics. Warning-sink failures must not mask the primary
operation error or cancellation.

Failure classification preserves the actual rejection (including output limits),
not elapsed time observed after teardown. Actual deadline rejections remain
timeouts; caller abort remains abort. Process settlement and artifact retention
are independent outcomes. Invalidate, settle process groups/readers, then delete
only positively owned roots; retain and report uncertain artifacts.

## Acceptance and limits

Use disposable synthetic base/head repositories with private HOME/XDG/TMP, graph,
registry and storage roots. Fake-process tests cover phase failure, progress
framing, byte accounting, cancellation, descendant cleanup, diagnostic-sink
failures and provenance invalidation. A real installed non-model fixture must
separately establish exact-head discovery and both consumer paths, including full
pre/post byte validation and disposal without changing primary/user state.

Run measurements serially with isolation tests: concurrently created measurement
roots can legitimately trip real-temp guards. Application-cache-cold runs do not
prove physically cold disks or a cause for host contention. Incomplete output
counts remain unavailable, never measured zero. Offline fixtures do not establish
installed-analyzer acceptance, live recall, or performance under every future
load. No live model/OAuth, network installation, posting or guard bypass is
authorized by this rationale.
