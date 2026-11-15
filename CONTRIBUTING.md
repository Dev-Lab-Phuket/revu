# Contributing to Revu

Revu is a Bun and TypeScript CLI. Start with the README for setup and `docs/DESIGN.md` for the architecture and behavioral contracts. Keep changes small enough to review and include regression tests for changed behavior.

## Development

Use the Bun version pinned in `.github/workflows/` and install dependencies with the lockfile:

```sh
bun install --frozen-lockfile
bun run dev -- --help
bun run typecheck
bun run lint
bun run test
bun run build
```

Use `bun run test test/example.test.ts` for focused checks. The supported test script uses file isolation and a single worker because integration tests manipulate process state. Plain `bun test` is not the acceptance command. Tests must use the preload's isolated `HOME`, configuration, temporary directory, and `REVU_STATE_PATH`; never read or modify a contributor's real state or credentials. Mock provider, GitHub, OAuth, and model boundaries. CI must not run live inference or authentication.

See [Development checks](docs/development.md) for the optional local lint hook. Installing it is explicit; dependency installation must not change Git hooks.

## Changes and review

- Work on a feature branch. Explain the behavior, risk, and validation in your pull request. Do not include unrelated formatting or generated local tooling state.
- Preserve finding identifiers, fingerprints, configuration compatibility, usage/cost accounting, CLI events and exit codes unless the change explicitly addresses their contracts.
- Keep model prompts in `prompts/` and the bundled registry. Do not load a developer's global agent configuration at runtime.
- Preserve sandbox, ignore policy, immutable tool scopes, host-trusted routing, and read-only reviewer/verifier boundaries. Only the fixer may receive edit permissions.
- Use newly authored synthetic fixtures. Do not submit private repository code, provider transcripts, real credentials, account identifiers, or third-party material without compatible permission and attribution. Label synthetic provenance accurately.
- Record checks actually run and their limitations. Passing mocked tests does not establish live backend compatibility or measured review quality.

Revu's completed non-posting self-review is a maintainer PR gate after opening a PR and after each change to its head; see `AGENTS.md`. This is a separate authorized operation that can incur model charges; contributors should not supply credentials or bypass cost/run guards to satisfy it. A refused, partial, failed, aborted, or timed-out run is not a completed review.

## Security and license

Report sensitive issues through the process in [SECURITY.md](SECURITY.md), not a public reproduction containing secrets or private source. Contributions must be compatible with the [MIT license](LICENSE); retain required notices for third-party material.
