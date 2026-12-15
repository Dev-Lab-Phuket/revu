# SQLite history fixtures

From the project root, run `bun parity/state/history/capture.ts` and `bun parity/state/history/legacy.ts`. The first opens a fresh file through TypeScript `StateDb.open` and extracts its ordered schema statements and columns. The second builds historical database shapes in Bun SQLite using the SQL in `test/state.test.ts` (v1/v2/v7/v10/v11/v13) or corresponding downgrades of a TypeScript-created current file (v16 onward). It records the original pre-upgrade binary and selected upgraded rows and index names from TypeScript. These are reproducible representative inputs, not recovered databases from historical releases.

For the reverse direction, run `bun parity/state/verify/reverse.ts`. It seeds a script-owned Rust database with run, PR and finding records and checks that the TypeScript loader reads them.

All provider-free capture I/O uses explicitly passed, script-owned state paths. No released or ambient state database is read. Rust tests copy the fixtures before opening them and do not invoke Bun. Current fixtures and the captured fresh DDL come from the unchanged TypeScript reference at `9edfdfb`.
