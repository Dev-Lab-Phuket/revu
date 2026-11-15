# Bounded lifecycle recall regression

This note records generic regression intent, not a private review transcript or
live recall result. Public fixtures must be independently synthetic; do not retain
client source, source patches, review bodies, identifiers or private provenance.

## Contract and rationale

Extend the existing lifecycle/error-flow lens with failure then retry/re-entry
and poisoned once-cache tracing. A cached failed asynchronous initialization may
prevent retry; intentional terminal failure is not automatically a bug. Preserve
original error propagation while checking whether a later call can recover.

For dependency setup and test helpers, explore direct imports against the owning
package manifest. Do not install dependencies or perform a broad dependency audit.
Preserve seven lenses, schema, read-only permissions, budgets, routing and defaults.

## Evidence limits

Prompt/provenance tests establish offline contracts only. Missing task prompts or
tool transcripts cannot reconstruct reviewer exploration. A summary-only finding
is not an inline thread; a marker is not a comment ID. Selected golden datasets
must disclose their scope and synthetic assumptions. Different reviewed snapshots
cannot establish same-snapshot misses. No executable reproduction, live recall
improvement, exhaustive precision/recall or CodeRabbit parity is claimed here.
Full acceptance and required non-posting self-review remain separate gates.
