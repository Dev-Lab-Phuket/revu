# Offline pipeline captures

From the real pipeline worktree, install the pinned dependencies if absent with `bun install --frozen-lockfile`. Generate into new paths:

```sh
bun parity/pipeline/capture.ts local /path/to/new-local.json
bun parity/pipeline/capture.ts local-variants /path/to/new-local-variants.json
bun parity/pipeline/capture.ts pr /path/to/new-pr.json
bun parity/pipeline/capture.ts enabled /path/to/new-pipeline-enabled.json
```

The capture rejects dirty TypeScript reference paths. Each case has a private child environment and an owned ephemeral loopback model listener. The PR setup uses the existing recording `gh` fixture, with no Git remote protocol enabled. Capture normalizes owned fixture paths, v4 UUIDs, event/report timestamps and measured durations; it preserves event order, findings, stage counts, model request classes, and posted bodies.

Replay does not run Bun. The enabled fixture is recorded in `crates/revu/tests/golden/pipeline-enabled.json`. Local runs a shadow typed gate decision, model gate, inventory and verified qualification, equivalence, and walkthrough. PR uses the same inventory, verification, equivalence, and walkthrough handoff with a pinned fake analyzer, linked checkout, and recording `gh`. Replay compares ordered stage/run events, selected task and outcome payloads, findings, exit codes, walkthrough rows, request classes, and exact review and sticky bodies after substituting full and abbreviated run IDs.

```sh
ci/accept.sh pipeline_local -p revu --test golden
ci/accept.sh pipeline_pr -p revu --test golden
```
