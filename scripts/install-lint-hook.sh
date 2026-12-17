#!/bin/sh
# Explicitly install a copy without changing Git configuration or other hooks.
set -eu

root=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd -P)
cd "$root"

die() { printf '%s\n' "$*" >&2; exit 1; }

status=0
git config --get core.hooksPath >/dev/null || status=$?
[ "$status" = 1 ] || die 'core.hooksPath is configured or unreadable; integrate scripts/pre-commit manually. No hooks changed.'
common=$(git rev-parse --git-common-dir)
hooks=$common/hooks
target=$hooks/pre-commit
source=$root/scripts/pre-commit
mkdir -p -- "$hooks"

if [ ! -e "$target" ] && [ ! -L "$target" ]; then
    tmp=$(mktemp "$hooks/.revu-pre-commit.XXXXXX")
    trap 'rm -f -- "$tmp"' EXIT
    trap 'exit 130' INT
    trap 'exit 143' TERM
    cp -- "$source" "$tmp"
    chmod 755 "$tmp"
    # link(2) installs the complete executable atomically, without clobbering
    # a concurrent installation or treating a destination directory specially.
    if link "$tmp" "$target" 2>/dev/null; then
        printf 'Installed lint hook: %s\n' "$target"
        exit 0
    fi
fi

if [ ! -L "$target" ] && [ -f "$target" ] && [ -x "$target" ] && cmp -s "$target" "$source"; then
    printf 'Lint hook already installed: %s\n' "$target"
else
    die "Cannot install pre-commit hook at $target; integrate scripts/pre-commit manually. No hooks changed."
fi
