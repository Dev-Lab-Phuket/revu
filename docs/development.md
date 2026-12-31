# Development checks

Use the toolchain pinned in `rust-toolchain.toml`:

```sh
cargo fmt --all -- --check
cargo clippy --workspace --all-targets --locked -- -D warnings
cargo test --workspace --locked
cargo build --release --locked -p revu
# Save the release binary before Cargo can relink it for the tests.
cp target/release/revu target/release/revu-smoke
REVU_RELEASE_SMOKE_BINARY="$PWD/target/release/revu-smoke" \
  ci/accept.sh release_smoke -p revu --release --test release_smoke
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

CI runs format, Clippy, workspace tests, the named acceptance inventories, and
the release build and smoke test on Linux and macOS with locked Cargo dependencies
and default features (`onnx` is opt-in). A separate RustSec advisory check runs
on dependency or advisory configuration changes and daily. CI has read-only
repository permissions and no saved checkout credentials or supplied secrets.
Tests use mock model/OAuth boundaries and isolated state. Administrators must
configure required checks separately.

The installer and hook can be exercised with disposable Git repositories and
fake Cargo, without installing anything into your checkout:

```sh
sh -n scripts/pre-commit
sh -n scripts/install-lint-hook.sh
sh scripts/test-lint-hook.sh
```

## Opt in to review memory

In your **host Revu `config.toml`**, set `[memory] provider = "hindsight"`
and leave `[hindsight] enabled = true`. See [Hindsight](hindsight.md)
for the configuration and diagnostics.
