# Stages parity

`capture.sh BASELINE OUTPUT [CASE]` is the capture entry point. It accepts only a checkout at `9edfdfb73dab85e739a73b6014fbc1b9e6d36574` with no tracked changes to protected TypeScript paths. Capture runs with isolated HOME, XDG paths, config and state, UTC, and no provider credentials. Cases must use pure stage functions or deterministic fake providers/Runner callbacks; no GitHub, OSV, or live inference. `capture.ts` disables `fetch` as an additional guard.

## Capture and repeat

Run from the real `rust-stages` worktree. Before running **any** parity script, if the pinned checkout does not have `node_modules/`, run `bun install --frozen-lockfile` there. Setup/capture are separate from Rust acceptance; normal tests do not run Bun.

```sh
reference=/absolute/path/to/pinned/checkout
scratch=$(mktemp -d "$TMPDIR/revu-stages.XXXXXX")
bash parity/stages/capture.sh "$reference" "$scratch/first.json"
bash parity/stages/capture.sh "$reference" "$scratch/second.json"
cmp "$scratch/first.json" "$scratch/second.json"
cmp "$scratch/first.json" parity/stages/support/foundation.json
```

When intentionally updating a capture, run the same entry point with the fixture path as output. `foundation` captures prompt byte digests, rendered pack bytes and boundary, gate diff/prompt and verifier task hashes, static evidence/projection and a parsed walkthrough. Pass `pack-review` or `verify-filter` as the final argument for those lanes. Other lane cases use `support/<case>.ts` exporting `capture({ reference, load })`, where `load` imports a pinned module relative to `src/`. Check in capture outputs and associated lane tests. Do not normalize exact bytes or hashes.

If the built-in shell is denied, use lean-ctx `ctx_shell`. For a long check, create a scratch script under `$TMPDIR` that runs the command from the real worktree, redirects stdout/stderr into a log and writes the exit status to a separate file; launch it in the background and use `sleep 100` between status-file checks. The scratch script must not edit project files; invoke capture into a scratch output when using that procedure.

## Rust acceptance

Use public crate modules and `mod support { pub mod stages; }` for the reusable offline `FakeRunner`. Name tests with `stages_pack_review`, `stages_gate_verify`, `stages_static`, or `stages_documentation_equivalence`. Run `ci/accept.sh FILTER` in the real worktree (zero matches are an error). Foundation coverage is narrower than lane parity: the foundation validates shared inputs/types/assets/persistence; lane tests compare their ported behavior to captures.

## Rust-to-TypeScript state readback

Run only with a new disposable fixture directory, never with an existing or real database. `StateDb` in the pinned TypeScript checkout reads the Rust-written memos and run provenance; read-only SQLite separately verifies the normalized reviewer-instance rows (the reference has no public reader for that table).

```sh
REVU_STAGES_FIXTURE_DIR="$scratch" cargo test -p revu-engine --locked --test stages_foundation_state stages_reverse_write_fixture -- --ignored --exact
bash parity/stages/capture.sh "$reference" "$scratch/rust-stages-fixture.sqlite" reverse-state
```

Only the lead may push. No lane may create or update remote branches.
