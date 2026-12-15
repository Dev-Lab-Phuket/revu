# SQLite compatibility checks

- Offline: `cargo test --locked -p revu-engine --test base_state_compat`. The checked-in inventory covers input `user_version` 0–32. Foundation files come from `history/legacy.ts`; `capture-versions.ts` fills the gaps using TypeScript-created foundation inputs, source-derived changes and the unmodified TypeScript migration oracle. These are representative migration inputs, not databases recovered from real releases.
- TypeScript → Rust operations: `bun parity/state/verify/capture-operations.ts` regenerates the operation fixtures; the Rust integration tests read them without Bun. Only implicit wall-clock PR and finding timestamps are omitted; run timestamps are injected and compared.
- Rust → TypeScript: `bun parity/state/verify/reverse.ts` runs the explicit Rust exporter and checks the schema and persisted Rust rows through the unchanged TypeScript `StateDb`. It requires working Rust and Bun installations; launch, open and comparison failures are errors.

All scripts use disposable, script-owned state paths. No ambient Revu database or network is needed.
