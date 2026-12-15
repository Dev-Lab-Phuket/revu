# Configuration parity vectors

Run `bun parity/vectors/config/capture.ts` from the workspace root. This extends the host-only T6 vectors captured by `bun parity/capture/config.ts` with filesystem discovery and composed YAML cases. Capture calls the unchanged TypeScript loaders in a disposable HOME, XDG and working directory; `ci/accept.sh base_config` uses the static fixtures, with no Bun or host configuration.

The comparison replaces the disposable root with `<sandbox>`. Host failures compare the parse/validation boundary plus the stable strict key and path or Revu-owned diagnostic, not dependency-specific wording. The generated vector keeps the full reference error for inspection. For YAML read/schema failures, compare the diagnostic prefix and order rather than dependency-specific suffixes. Ignored path notices, the unknown-profile error, resolved values, and input files are compared exactly after sandbox relocation.

## Links for the [T12 matrix](../../../docs/rust-rewrite/base-config-matrix.md)

Cases live in [`composed.json`](composed.json); the first row runs in `base_config_typescript_discovery_paths`, the remaining vector rows in `base_config_typescript_composed_settings`. The full-object `missing-default` and `configured-host-schema` vectors compare every emitted host field, with absent fields remaining absent. Specific invalid bound coverage is not exhaustive.

| T12 matrix rows | Vector cases or focused regression |
| --- | --- |
| Root discovery | `paths` (six path-only cases, including empty HOME and XDG); `missing-default`, `home`, `xdg-over-home`, `explicit-over-xdg`, `explicit-missing-no-fallback`, `bad-toml` |
| Legacy review fields; override metadata; profiles | `explicit-over-xdg`, `configured-host-schema` |
| Review evidence, policy, budgets, reviewer maps, sampling and chunks | `missing-default`, `configured-host-schema`, `explicit-over-xdg` |
| Repositories and static runners | `configured-host-schema` (linked paths, authors, runners), `yaml-precedence`; [canonical links and routing regressions](../../../crates/revu-core/tests/foundation_config.rs#L130) |
| Repo YAML `revu` | `yaml-precedence`, `yaml-yml-fallback`, `yaml-coderabbit-only`, `yaml-missing-block`, `yaml-null`, `yaml-scalar`, `yaml-empty-object`, `yaml-unknown-only`, `yaml-invalid-syntax`, `yaml-invalid-schema`, `yaml-unknown-profile`, `yaml-read-failure` |
| Repo YAML agents | `yaml-agents`, `yaml-agents-strict`; exact glob grammar is not established by these vectors |
| Strict engine/Direct, endpoints, model/fallback maps and all three transports | `configured-host-schema`, `direct-valid`, `direct-unknown-key`, `direct-legacy-engine`, `direct-missing-model-target`; [focused URL/auth/fallback regressions](../../../crates/revu-core/tests/foundation_config.rs#L130) |
| Retention, context, memory | `missing-default`, `configured-host-schema`, `strict-retention` |
| Documentation, checks, webhook and GitHub | `missing-default`, `configured-host-schema` |
| Output, TUI, models and prices | `missing-default`, `configured-host-schema`, `explicit-over-xdg`, `yaml-precedence` (built-in price key replaced, others retained) |
| Decisions, fix, poll, Hindsight | `missing-default`, `configured-host-schema` |
