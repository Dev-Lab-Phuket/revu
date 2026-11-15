# Laya fixtures

Captured 2026-09-25 from the trusted literal-loopback sidecar at `127.0.0.1:7791`. Health reported model `convaiinnovations/laya/typed-decisions` under the project contract: `GET /health`, then `POST /route`.

Fixtures contain public synthetic request states, real sidecar answers, and capture timestamps. No sidecar version is claimed because health exposed none.

To recapture, start a local literal-loopback sidecar and run:

`LAYA_URL=http://127.0.0.1:7791 bun scripts/capture-laya-fixtures.ts`

Before committing recaptured fixtures, reviewers must inspect them for secrets and provenance. Tests never call a live sidecar.
