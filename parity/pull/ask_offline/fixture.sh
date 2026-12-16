#!/bin/sh
# Called only in an isolated fixture; no network Git protocols are allowed.
set -eu
support=$1
repo=$2
export PULL_FIXTURE=$3
mkdir -p "$repo" "$PULL_FIXTURE/bin" "$PULL_FIXTURE/tmp"
export PATH="$PULL_FIXTURE/bin:/usr/bin:/bin"
export GIT_ALLOW_PROTOCOL='' GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_TERMINAL_PROMPT=0
export GIT_AUTHOR_DATE=2026-01-01T00:00:00Z GIT_COMMITTER_DATE=2026-01-01T00:00:00Z
cp "$support/git" "$PULL_FIXTURE/bin/git-base"
cp "$(dirname "$0")/git" "$PULL_FIXTURE/bin/git"
cp "$(dirname "$0")/gh" "$PULL_FIXTURE/bin/gh"
chmod 700 "$PULL_FIXTURE/bin/git" "$PULL_FIXTURE/bin/git-base" "$PULL_FIXTURE/bin/gh"
cd "$repo"
git init -q -b main
git config user.name Fixture
git config user.email fixture@example.invalid
origin=repo
if [ "${4:-}" = cost ]; then origin=pull; fi
git remote add origin "https://github.com/owner/$origin.git"
printf 'start\nbase\n' > source.txt
git add source.txt
git commit -qm base
base=$(git rev-parse HEAD)
printf 'start\npinned evidence\nhttps://github.com/other/linked/blob/main/private.txt\n' > source.txt
ln -s source.txt inside
ln -s ../../outside.txt escape
case "${4:-}" in
  wide) /usr/bin/yes 'wide comparison input' | /usr/bin/head -n 12000 > wide.txt ;;
  raw-limit) /usr/bin/yes 'oversized Git comparison input' | /usr/bin/head -n 40000 > huge.txt ;;
  bounds)
    # Citation candidates use redundant ./ prefixes to cross the path limit
    # without requiring a physical file near the platform's PATH_MAX.
    printf 'deep\n' > deep
    printf 'deep\n' > deepx
    printf 'deep\n' > deepxx
    /usr/bin/printf '%.0s😀' $(/usr/bin/seq 1 500) > quote.txt
    printf '\r\ntext\tend\n' >> quote.txt ;;
  citation-safety)
    bad=$(printf 'control\033name.txt')
    printf 'evidence\n' > "$bad"
    ln -s "$bad" control-alias
    printf 'not a valid citation path\n' > '..\source.txt'
    git add -- "$bad" control-alias '..\source.txt'
    ;;
esac
case "${4:-}" in
  bytes|citation-safety)
    # Put large sources in the comparison base so only source.txt is diffed.
    for i in 0 1 2 3 4; do
      dd if=/dev/zero of="bytes-$i" bs=1048576 count=2 2>/dev/null
    done
    cp bytes-0 too-big
    printf x >> too-big
    git add bytes-* too-big
    git commit -qm 'base evidence supplies bounded bytes'
    base=$(git rev-parse HEAD) ;;
esac
git add .
git commit -qm head
head=$(git rev-parse HEAD)
printf '{"number":7,"baseRefName":"main","baseRefOid":"%s","headRefName":"topic","headRefOid":"%s","author":{"login":"fixture"},"isCrossRepository":false,"isDraft":false,"state":"OPEN"}\n' "$base" "$head" > "$PULL_FIXTURE/pr.json"
printf 'start\nnewer evidence\n' > source.txt
printf 'available only on newer revision\n' > newer.txt
git add source.txt newer.txt
git commit -qm newer
printf 'dirty caller contents\n' > source.txt
printf 'outside contents\n' > "$PULL_FIXTURE/tmp/outside.txt"
