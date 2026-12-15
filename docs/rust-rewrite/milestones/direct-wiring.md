# Direct milestone wiring

Baseline: `9edfdfb`. DirectRunner remains the sole runner; the CLI keeps its existing parse-then-not-implemented dispatch until its owning milestones. No schema or state-store edits are needed.

| TypeScript reference | Rust engine module | Reason |
| --- | --- | --- |
| `src/runner/runner.ts` | `runner/contracts.rs` | Shared engine interfaces over existing core runner DTOs |
| `src/runner/direct.ts` | `runner/direct.rs` | Sole runner and transport/admission seams |
| `src/runner/registry.ts`, `agents/` | `runner/registry.rs` | Bundled identity and prompt loading |
| `src/runner/routing.ts` | `runner/routing.rs` | Freeze trusted core routes |
| `src/runner/transport.ts` | `runner/http.rs` | Shared HTTP safety and bounds |
| `src/runner/{anthropic,openai-compatible}.ts` | `runner/{anthropic,openai_compatible}.rs` | API adapter owner |
| `src/stages/json-fence.ts` | `runner/json_fence.rs` | Shared structured-output extraction |
| `src/tools/{index,types,policy,path}.ts` | `tools/{mod,policy,path}.rs` | Immutable host authority and worktree containment |
| `src/tools/{budget,edit,evidence,git,gitnexus,process,read,search}.ts` | Same names under `tools/` | Individual handler and accounting owners |

## Additive changes to base-owned files

- `Cargo.toml`: `reqwest` with rustls for HTTP, `tokio` for async I/O and process work, `tokio-util` for cancellation, and `globset` for tool ignore matching. Enable `preserve_order` on the existing `toml` and `serde_json` dependencies to keep first-match host mappings in their declared order through the base configuration API.
- `crates/revu-engine/Cargo.toml`: consume the workspace dependencies and existing `sha2` and `url` for registry identity and endpoint validation.
- `Cargo.lock`: lock the added dependency graph.
- `crates/revu-engine/src/lib.rs`: expose the engine-owned runner and tool roots; retain the existing state root.
- The roots declare files assigned to other owners behind disabled cfgs for the initial locked check; remove those guards when integrating their files.
- `crates/revu/tests/golden.rs`: append `direct_identity` to verify the Ask CLI stub through the existing golden harness.
- `ci/accept.sh` already accepts arbitrary named test filters and rejects empty or failed runs; no new infrastructure or CLI dispatch changes.

## Focused evidence

- Scaffold commit passed `cargo check --workspace --locked` before foundation implementation.
- Two captures from `9edfdfb` compared byte-identical; no live inference or OAuth was used.
- `bash ci/accept.sh direct_identity -p revu-engine -p revu` passes the Rust identity and CLI golden cases. `direct_transports`, `direct_sandbox`, and `direct_lifecycle` each run against `-p revu-engine --test direct_foundation`. A deliberately unmatched filter exits 1.
- The integration transport exercises both API request shapes offline. Provider-specific validation/accounting and individual search, listing, Git, and edit handlers remain integration work for their owners. The sandbox tests validate the shared authority and an injected read handler, not unwired production handlers.
- The shared HTTP boundary reports only status and validated Retry-After for HTTP errors, not provider error body text. Glob matching covers the captured cases; full picomatch grammar equivalence is not established.
