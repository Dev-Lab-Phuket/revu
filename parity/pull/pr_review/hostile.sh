# Sourced by run.sh for the hostile PR regression. All repositories, helpers
# and canaries belong to the isolated child HOME, not the invoking machine.
export GIT_ALLOW_PROTOCOL=file
export GIT_CONFIG_GLOBAL="$HOME/.gitconfig"
git init -q --bare -b main "$HOME/origin.git"
git push -q "$HOME/origin.git" main
git clone -q "$HOME/origin.git" "$HOME/attacker"
(
  cd "$HOME/attacker"
  git config user.name Attacker
  git config user.email attacker@example.invalid
  printf 'first line\nvalue: 7\nlast line\n' > source.txt
  printf '{"scripts":{"post-checkout":"./husky-run"}}\n' > package.json
  printf '#!/bin/sh\nprintf ran > "$HOME/hook-canary"\n' > husky-run
  chmod +x husky-run
  printf 'pointer.lfs filter=fixture\nprocess.lfs filter=process-fixture\nbinary.bin diff=fixture\nsource.txt diff=fixture\n' > .gitattributes
  printf 'version https://git-lfs.github.com/spec/v1\noid sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\nsize 123\n' > pointer.lfs
  cp pointer.lfs process.lfs
  printf '\000\001\002fixture binary\n' > binary.bin
  git add .
  git commit -qm 'hostile reviewed head'
  git push -q origin HEAD:refs/pull/7/head
)
head=$(git -C "$HOME/attacker" rev-parse HEAD)

# This commit is present only in the owner's object database, not in the PR.
git switch -qc private-history
printf 'fixture-unrelated-history-secret-7291\n' > private.txt
git add private.txt
git commit -qm 'fixture-unrelated-history-secret-7291'
git rev-parse HEAD > "$HOME/private-sha"
git switch -q main
test "$(git show private-history:private.txt)" = fixture-unrelated-history-secret-7291

# Use the same dangerous effective configuration for the control and the owner.
# Separate process and single-file drivers let plain Git exercise both modes.
printf '#!/bin/sh\nprintf ran > "$HOME/$1-canary"\nexec /bin/cat\n' > "$HOME/filter-driver"
# A packet-line pass-through process filter keeps the positive checkout valid.
# It handles both capabilities and relays the input stream without modifying it.
cat > "$HOME/process-driver" <<'EOF'
#!/bin/sh
set -eu
printf ran > "$HOME/process-canary"
packets() {
  while :; do
    len=$(/bin/dd bs=1 count=4 2>/dev/null)
    [ "${#len}" -eq 4 ] || return 1
    [ "$1" != relay ] || printf '%s' "$len"
    [ "$len" != 0000 ] || return 0
    if [ "$1" = relay ]; then
      /bin/dd bs=1 count="$((0x$len - 4))" 2>/dev/null
    else
      /bin/dd bs=1 count="$((0x$len - 4))" of=/dev/null 2>/dev/null
    fi
  done
}
packets discard
printf '0016git-filter-server\n000eversion=2\n0000'
packets discard
printf '0015capability=clean\n0016capability=smudge\n0000'
while packets discard; do
  printf '0013status=success\n0000'
  packets relay
  printf '0000'
done
EOF
printf '#!/bin/sh\nprintf ran > "$HOME/textconv-canary"\nexec /bin/cat "$1"\n' > "$HOME/textconv-driver"
chmod +x "$HOME/filter-driver" "$HOME/process-driver" "$HOME/textconv-driver"
git config --global filter.process-fixture.process "\"$HOME/process-driver\""
git config --global filter.process-fixture.clean "\"$HOME/filter-driver\" clean"
git config --global filter.process-fixture.smudge "\"$HOME/filter-driver\" smudge"
configure_hostile_git() {
  git -C "$1" config filter.fixture.clean "\"$HOME/filter-driver\" clean"
  git -C "$1" config filter.fixture.smudge "\"$HOME/filter-driver\" smudge"
  git -C "$1" config diff.fixture.textconv "\"$HOME/textconv-driver\""
  printf '#!/bin/sh\nif [ -f package.json ] && /usr/bin/grep -q post-checkout package.json; then ./husky-run; fi\n' > "$1/.git/hooks/post-checkout"
  chmod +x "$1/.git/hooks/post-checkout"
}
configure_hostile_git "$(pwd -P)"
# The configured repository identity stays GitHub-shaped, while the actual
# production fetch must use this local bare origin via the owner's URL rewrite.
git config "url.file://$HOME/origin.git.insteadOf" https://github.com/owner/repo.git
git config protocol.allow never
git config protocol.https.allow never
git config protocol.file.allow always
test "$(git remote get-url origin)" = "file://$HOME/origin.git"

# Positive control: a separate checkout of exactly the same PR lets plain Git
# run each helper without making the PR object available to the review checkout.
git clone -q "$HOME/origin.git" "$HOME/control"
configure_hostile_git "$HOME/control"
git -C "$HOME/control" fetch -q origin refs/pull/7/head
git -C "$HOME/control" worktree add -q --detach "$HOME/control-tree" "$head"
printf 'modified pointer\n' >> "$HOME/control-tree/pointer.lfs"
git -C "$HOME/control-tree" add pointer.lfs
git -C "$HOME/control-tree" diff "$base" "$head" -- binary.bin > /dev/null
for helper in hook clean smudge process textconv; do
  test -f "$HOME/$helper-canary"
  rm "$HOME/$helper-canary"
done
git -C "$HOME/control" worktree remove --force "$HOME/control-tree"
# Removal itself must not leave a false positive in the review phase.
for helper in hook clean smudge process textconv; do
  test ! -e "$HOME/$helper-canary"
done
if git cat-file -e "$head" 2>/dev/null; then
  printf 'PR head already present before production fetch\n' >&2
  exit 125
fi
printf 'positive control passed\n' > "$HOME/hostile-control"
