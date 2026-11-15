# Development checks

Use Bun **1.4.4** (the version pinned in the GitHub Actions workflows):

```sh
bun install --frozen-lockfile
bun run lint
bun run typecheck
bun run test
bun run build
# Optional: explicitly install a local lint hook
bun scripts/install-lint-hook.mjs
```

The explicit installer installs only a local `pre-commit` hook in Git's shared
common-directory hooks folder. It works from any current directory when invoked
with the installer's path, and one installation covers all linked worktrees.
It never sets `core.hooksPath` and leaves post-checkout/post-merge/post-commit
and every other hook untouched. Re-running accepts only an identical hook;
an unknown hook, symlink, or configured `core.hooksPath` causes a refusal rather
than an overwrite. Follow the printed manual-integration instructions if refused.
To uninstall, remove only the installed `pre-commit` file after confirming it
still matches `scripts/pre-commit`; do not remove the hooks directory.

The hook runs `bun run lint` from the committing worktree's root, checking all
`src` and `test` working-tree files without auto-fixing, staging, stashing or
running model reviews. Unstaged changes can therefore fail the check; partially
staged files are not checked as an isolated index snapshot. Each worktree needs
its own installed dependencies, and Bun must be available on Git's PATH.
The shared hook is a copy and runs on every commit in every linked worktree,
including older branches. A branch without a working `lint` script (or its
dependencies) fails the hook: add a working script and install its dependencies,
or explicitly use `git commit --no-verify` when intentionally committing there.
Rerun the installer after deliberate hook changes (review/remove the old copy
first if it differs).

GitHub Actions checks lint, types, tests and build on pull requests and pushes with
a frozen dependency install, read-only repository permission and no saved checkout
credentials or supplied secrets. CI tests use mocked model/OAuth boundaries and
isolated state. Blocking merges requires repository administrators to require the
checks separately; workflow files do not configure branch protection. Local hooks
can be bypassed with Git's standard `--no-verify`; CI is an independent check.

Focused hook checks (no dependency install or model calls):

```sh
sh -n scripts/pre-commit
node --check scripts/install-lint-hook.mjs
node --test scripts/lint-hook.test.mjs
```
