# Wire — event stream and presentation

TypeScript at `9edfdfb` is the reference. The Rust port exposes offline engine APIs; it does not enable Rust review/Ask CLI handlers, run a model, or post to a provider. The wire milestone reuses core findings, accounting, and `RunUsage`; live runner, dispatch, and admission logic belong to later milestones.

## Source map and handoff

Rust output paths below are relative to `crates/revu-engine/src/output/` unless qualified.

| TypeScript reference | Rust destination |
| --- | --- |
| `src/output/protocol.ts` | `protocol.rs`, `protocol/{ordered,validation}.rs`: final JSON, ordered sink, lifecycle and validation |
| `src/output/stored-event.ts`, event storage in `src/state/db.ts` | `stored_event.rs`, `state/db/events.rs`: ordered replay and SQLite persistence on the existing schema |
| `src/output/report.ts` | `report.rs`: Markdown, terminal text, and descriptor-relative report I/O |
| `src/output/summary.ts` | `summary.rs`, `cost_cache.rs`: sticky summary, static-section refresh, footer, walkthrough, cost and cache displays |
| `src/output/github.ts`, render/marker helpers in `src/vcs/provider.ts` | `github.rs`, `comment_body.rs`: inline plans, identities and byte limits; no provider calls |
| `src/output/review-body.ts`, `src/output/fix-prompt.ts` | `review_body.rs`, `fix_prompt.rs`: submitted-batch metadata and finding/action prompts |
| `src/output/question.ts`, Ask result in `src/ask/service.ts` | `question.rs`, `revu_core::output::wire`: pinned citation rendering and shared result/citation DTOs |
| `src/output/suggestion.ts`, `src/output/suggestion-source.ts` | `suggestion.rs`, `suggestion_source.rs`: validation, descriptor-safe source and revision-bound fallback |
| `src/output/custom-agent-footer.ts`, `src/stages/approval.ts` | `custom_agent_footer.rs`, `approval.rs`: attribution and approval previews |
| `src/output/debug-artifacts.ts` | `debug_artifacts.rs`: bounded, redacted diagnostic artifacts |
| `src/output/documentation.ts`, pure identity helpers from `src/stages/documentation.ts` | `documentation.rs` and its children: bounded projection, receipt validation, identities and rendering |

- Call `JsonEventSink::for_format` and `attach_state` to record history in all presentation modes. Only `stream-json` writes NDJSON. The attachment flushes pending events in sequence and permanently disables persistence after its first append failure. `StateDb::list_output_events` returns `stored_event::StoredOutputEvent`; `serialize_event_replay` uses the same event encoding as the live sink. No migration was needed.
- Call `build_revision_bound_review_plan` with the pinned checkout, current head, and blob identities. A stale head or unreadable source suppresses the suggestion rather than the comment. `rustix` pins and opens path components without following symlinks; `sha1` and `sha2` verify Git blob identities. `jsonschema` is an engine test dependency only.
- Local reports and PR summaries share cost/cache rows and escaping. Final JSON, NDJSON, replay, and receipt digests share JavaScript number spelling; cost guard messages and billing/cache presentation share decimal rounding. Ask events and Markdown rendering share one result and citation type.
- The cutting pass removed the Rust-only pending queue cap and stream-only constructor, suggestion read/index cache, sticky summary template and byte-offset bookkeeping, repeated diagnostic file preflights and unsupported platform stubs, and duplicate tests. Ordered late attachment, the per-event persistence bound, and disable-on-append-failure remain. Suggestion preparation reads and validates each candidate as in TypeScript, retaining descriptor traversal, mutation checks, and blob identity binding.
- The ordered JSON visitor still preserves insertion order and JavaScript's numeric-key order. `serde_json`'s `float_roundtrip` feature replaces the local number lexer; the feature was checked against the installed pinned source because Context7 was unavailable. Documentation projection retains a bounded prefix without repeatedly serializing the entire inventory.

## Verification

| Check | Result |
| --- | --- |
| `cargo fmt --all` and `cargo fmt --all -- --check` | Exit 0. |
| `cargo clippy --workspace --all-targets --locked -- -D warnings` | Exit 0; Cargo still reports pre-existing unused manifest dependencies at future crate boundaries. |
| `cargo test --workspace --locked` | Exit 0; 117 passed, 4 ignored, 0 failed. The four ignored tests are unchanged subprocess or interoperability entry points. |
| `git diff --quiet 9edfdfb -- src test package.json bun.lock bunfig.toml tsconfig.json biome.json .github/workflows/lint.yml scripts agents prompts themes skills` | Exit 0. |
| `ci/accept.sh wire_protocol` | Exit 0; 16 passed. |
| `ci/accept.sh wire_comments` | Exit 0; 18 passed. |
| `ci/accept.sh wire_diagnostics` | Exit 0; 14 passed. |
| `bun parity/verify/wire-events.ts` | Exit 0; each runtime read the other's events, including sequence, pagination, byte order and numeric boundaries. |
| `git diff --check` | Exit 0. |

The [TypeScript capture](../../../parity/capture/wire/README.md) ran twice with `LC_ALL=en_US.UTF-8 TZ=UTC`; both output trees matched the repository fixture tree byte-for-byte. Cargo reads `crates/revu/tests/fixtures/wire/` directly, without Bun or temporary expected-output paths. The comment checks consume the report, summary, inline plan, review body, both refresh sections, and Unicode length vectors. Fixture I/O failures name the required path; byte mismatches name the fixture and first differing byte. With each fixture group temporarily withheld, its acceptance filter exited 101 and reported the missing fixture path. An empty acceptance filter exited 1. All fixtures were restored.

These checks are offline. The date and collation vectors cover common ISO/RFC and ASCII/selected Latin cases, not JavaScript's entire permissive `Date.parse` or ICU collation behavior. They do not establish live backend acceptance or end-to-end Rust CLI parity.

## Size against plan

Added lines against base `ac2971b`. Inline Rust test modules are counted as tests; generated fixtures are separate.

| Crate | Application | Tests | Generated fixture lines |
| --- | ---: | ---: | ---: |
| `revu-core` | 159 | 0 | 0 |
| `revu-engine` | 6,087 | 349 | 0 |
| `revu` | 0 | 3,116 | 165 |
| `revu-tui` | 0 | 0 | 0 |
| **Total** | **6,246** | **3,465** | **165** |

The estimate was 4,300 application / 3,800 test lines. Application code is 1,946 lines over: runtime schema checks and ordered replay, bounded byte-exact report and comment rendering, receipt validation and projection, and private diagnostic and descriptor-safe source I/O are separate parity contracts. The 17 generated fixtures total 11,147 bytes.
