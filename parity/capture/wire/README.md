# Wire fixtures

Run from the repository root. Capture imports the unchanged TypeScript implementation; it does not run the CLI, open a database, or call a provider. On a clean checkout, install the locked dependencies first.

```sh
bun install --frozen-lockfile
first=$(mktemp -d)
second=$(mktemp -d)
trap 'rm -rf "$first" "$second"' EXIT
LC_ALL=en_US.UTF-8 TZ=UTC bun parity/capture/wire/capture.ts "$first"
LC_ALL=en_US.UTF-8 TZ=UTC bun parity/capture/wire/capture.ts "$second"
diff -r "$first" "$second"
```

Omit the destination to refresh `crates/revu/tests/fixtures/wire/` once both captures agree. Keep raw bytes, including the final NDJSON newline and the absence of newlines in compact JSON. The golden tests read the expected bytes directly and do not launch Bun. Tests that exercise report or diagnostics I/O should use `TestContext` with explicit paths and avoid modifying the test process environment.

- `protocol/`: final JSON, ordered NDJSON, replay envelopes, byte-size input. The stage-count keys distinguish numeric-key ordering, insertion order, and lexical sorting.
- `comments/`: timestamped report, report ignore file, sticky summary, both static-section refreshes, inline comments and their suggestion input, aggregate body, and Unicode length cases. The walkthrough distinguishes locale collation from ordinal sorting; question truncation counts code points while GitHub comment truncation counts bytes.
- `diagnostics/`: redacted prompt and manifest, projected documentation receipt with linked evidence, and decimal/partial billing strings. The report also captures cache percentage and prefix-cache counts.
