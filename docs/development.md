# Development checks

Use the toolchain pinned in `rust-toolchain.toml`:

```sh
cargo fmt --all -- --check
cargo clippy --workspace --all-targets --locked -- -D warnings
cargo test --workspace --locked
cargo build --release --locked -p revu
ci/accept.sh release_smoke -p revu --test release_smoke
# Optional: explicitly install a local lint hook
sh scripts/install-lint-hook.sh
```

The installer adds only a local `pre-commit` hook in Git's shared common-directory
hooks folder. It works from any current directory when invoked with its path and
covers all linked worktrees. It does not set `core.hooksPath` or touch any other
hook. Re-running accepts an identical executable hook. An unknown hook (including
a copy of the older hook), a symlink, or a configured `core.hooksPath` is refused;
follow the manual-integration instructions. To uninstall, remove only the
installed hook after confirming it matches `scripts/pre-commit`.

The hook runs formatting checks and Clippy from the committing worktree's root
and does not auto-fix, stage, stash, or run model reviews. It checks the working
tree rather than an isolated index snapshot. The shared copy also runs on older
branches, which may not have the Cargo workspace. Git's `--no-verify` option
bypasses any local hook; it does not bypass CI.

CI runs format, Clippy, and workspace tests on Linux and macOS with locked
Cargo dependencies and default features (`onnx` is opt-in). CI has read-only
repository permissions and no saved checkout credentials or supplied secrets. Tests use mock model/OAuth boundaries and
isolated state. Administrators must configure required checks separately.

The installer and hook can be exercised with disposable Git repositories and
fake Cargo, without installing anything into your checkout:

```sh
sh -n scripts/pre-commit
sh -n scripts/install-lint-hook.sh
sh scripts/test-lint-hook.sh
```

## Opt in to developer memory during reviews

Add the binding to your **host Revu `config.toml`**, not to the reviewed repository:

```toml
[hindsight]
enabled = true
recall_dev_bank = true

[[hindsight.dev_bank_bindings]]
path = "/absolute/canonical/path/to/original/checkout"
repo = "owner/repo"
bank = "opencode::explicit-bank-id"
```

Use the physical checkout root (no symlink, relative path, or `~`). A
checkout's single local GitHub origin must agree with the configured repository;
service reviews also require the independently admitted repository to agree.
Do not repeat a checkout binding. A copied checkout, invalid or conflicting
binding, or missing identity uses only the review bank. PR and TUI reviews use
the original checkout identity, not the detached review worktree. Revu does not
read OpenCode configuration or mutate developer banks.

Recall keeps the existing file, rule, and hunk queries. At most two of the eight
queries can gain bounded labels from selected added declarations and scoped risk
evidence. Recalled records are untrusted reviewer context, not rules or findings.
