# Decisions parity vectors

Regenerate from the repository root with `bun parity/capture/decisions.ts` after a frozen-lockfile install. The script uses the unmodified TypeScript decision client, bundle installer, canonical state/calibration helpers, state writer and CLI. The sidecar uses a fake fetch and the bundle uses synthetic text artifacts and a fake smoke test; neither runs inference. The fixture database is compacted after all IDs and times are fixed.

- `sidecar.json`: ordered request messages and health/route responses with the typed result.
- `bundle.json` and `bundle-manifest.json`: artifact bytes, file digests, manifest bytes and model IDs.
- `state.json`: canonical state, calibration and UTF-8 boundary cases.
- `seeded.db`: TypeScript-produced state used by the Rust state and JSONL tests; this includes intentional invalid and excluded decision rows.
