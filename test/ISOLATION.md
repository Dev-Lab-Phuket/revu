# Test isolation and concurrent production activity

Run focused tests with `bun run test test/state-isolation.test.ts test/phase5-cli.test.ts`.
Routine offline tests do not require stopping production polling, reviews, or the TUI.
No live inference or OAuth is part of these regressions.

## Attributable guarantees

- `preload.ts` creates a disposable sandbox per preload lifetime before imports,
  redirects `HOME`, `XDG_CONFIG_HOME`, `REVU_STATE_PATH`, and `TMPDIR`, and
  rejects escaped environment paths at teardown. It removes only its own sandbox.
- `helpers/isolation.ts:testChildEnv` restores these four defaults on every call
  (including when parent environment variables were temporarily changed). Explicit
  fixture overrides must stay inside the current test sandbox. A relative state
  override is retained solely to test production config rejection.
- `assertOwnedTestPath` checks explicitly declared test-resource paths, resolving
  existing ancestors to reject symlink escapes before the caller opens a resource.
  Explicit test-owned temporary SQLite paths remain supported.
- `startIsolatedTestChild` owns a distinct child directory and direct process. Its
  disposal kills/reaps only that child and removes only that directory, including
  on abort. It is not a descendant process-group supervisor.
- Regressions use synthetic production DB/WAL/SHM sentinel files, never actual
  user state. Rejected owned-child access leaves those sentinels unchanged; a
  separate simulated writer may update synthetic production resources concurrently.

## Limits

These are test-harness boundaries, not an OS filesystem sandbox or global SQLite
interceptor. Arbitrary raw SQLite/FS calls or manually spawned processes bypassing
these helpers are not intercepted. The path check is not atomic with a later open
against malicious concurrent symlink replacement. Tests must keep explicit paths
owned and children hermetic; new child helpers must preserve all four variables.

The preload no longer snapshots or fingerprints the actual user database, SQLite
sidecars, or host-wide `revu-*` temporary entries. Such deltas cannot distinguish
production polling, independent tests, and test escapes; they are not proof of a
test violation and must not be hard test failures. No global review lock or runtime
scheduler changes are implied. Bun preload teardown is not a suite-global hook.

Historical quiet-baseline acceptance records in DESIGN §14 and older evidence
notes describe the prior guard, not an operational prerequisite for routine tests.
