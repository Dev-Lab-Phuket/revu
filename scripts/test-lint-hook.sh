#!/bin/sh
# Standalone fixture; also exercised by the Rust cutover inventory test.
set -eu
source_root=${1:-$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd -P)}
fixture=$(mktemp -d "${TMPDIR:-/tmp}/revu-hook-test.XXXXXX")
trap 'rm -rf -- "$fixture"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
fixture=$(CDPATH='' cd "$fixture" && pwd -P)
export HOME=$fixture/home XDG_CONFIG_HOME=$fixture/config XDG_DATA_HOME=$fixture/data
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null
repo=$fixture/'repo with spaces'
linked=$fixture/'linked worktree'
mkdir -p "$HOME" "$repo/scripts"
cp "$source_root/scripts/pre-commit" "$source_root/scripts/install-lint-hook.sh" "$repo/scripts/"
git -C "$repo" init -q --initial-branch=fixture
git -C "$repo" -c user.name=Fixture -c user.email=fixture@example.invalid commit -qm fixture --allow-empty
hooks=$repo/.git/hooks
installed=$hooks/pre-commit
printf 'preserve this hook\n' > "$hooks/post-checkout"

install() { /bin/sh "$1/scripts/install-lint-hook.sh"; }
refuses() {
    if install "$repo"; then
        printf 'unexpected hook installation success\n' >&2
        exit 1
    fi
}
printf 'unknown hook\n' > "$installed"
refuses
[ "$(cat "$installed")" = 'unknown hook' ]
rm "$installed"
ln -s "$fixture/missing" "$installed"
refuses
[ -L "$installed" ]
rm "$installed"
mkdir "$installed"
refuses
rmdir "$installed"
(export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=other-hooks; refuses)
[ ! -e "$installed" ]

cd "$fixture"
install "$repo"
install "$repo"
[ -x "$installed" ]
cmp "$installed" "$source_root/scripts/pre-commit"
[ "$(cat "$hooks/post-checkout")" = 'preserve this hook' ]
git -C "$repo" worktree add -qb linked "$linked"
mkdir "$linked/scripts"
cp "$repo/scripts/"* "$linked/scripts/"
install "$linked"
if git -C "$repo" config --get core.hooksPath; then exit 1; fi

mkdir "$fixture/bin"
cat > "$fixture/bin/cargo" <<'EOF'
#!/bin/sh
case "$*" in
    'fmt --all -- --check') status=${FMT_STATUS:-0} ;;
    'clippy --workspace --all-targets --locked -- -D warnings') status=${CLIPPY_STATUS:-0} ;;
    *) exit 99 ;;
esac
printf '%s: %s\n' "$PWD" "$1"
exit "$status"
EOF
chmod +x "$fixture/bin/cargo"
export PATH=$fixture/bin:/usr/bin:/bin
for tree in "$repo" "$linked"; do
    cd "$tree/scripts"
    expected=$(printf '%s: fmt\n%s: clippy\n' "$tree" "$tree")
    actual=$(/bin/sh "$installed")
    [ "$actual" = "$expected" ]
    status=0
    result=$(FMT_STATUS=7 /bin/sh "$installed") || status=$?
    [ "$status" = 7 ] && [ "$result" = "$tree: fmt" ] || exit 1
    status=0
    CLIPPY_STATUS=8 /bin/sh "$installed" >/dev/null || status=$?
    [ "$status" = 8 ] || exit 1
done
