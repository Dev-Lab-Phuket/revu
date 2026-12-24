# Invoked under the replay harness with a child-owned HOME and repository.
set -eu
export PULL_FIXTURE="$HOME" PATH="$HOME/bin:/usr/bin:/bin" TMPDIR="$HOME/tmp"
export GIT_AUTHOR_NAME=Fixture GIT_COMMITTER_NAME=Fixture
export GIT_AUTHOR_EMAIL=fixture@example.invalid GIT_COMMITTER_EMAIL=fixture@example.invalid
export GIT_AUTHOR_DATE=2026-01-01T00:00:00Z GIT_COMMITTER_DATE=2026-01-01T00:00:00Z
mkdir -p "$HOME/bin" "$TMPDIR" "$HOME/team/decisions"
cp "$1" "$HOME/bin/gh"
chmod 700 "$HOME/bin/gh"
git init -qb main
git remote add origin https://github.com/owner/repo.git
if [ "$5" = graph ] || [ "$5" = graph-stages ]; then
  printf 'export function baseSymbol() {}\n' > api.ts
else
  printf 'first line\nvalue: 0\nlast line\n' > source.txt
fi
git add .
git commit -qm base
base=$(git rev-parse HEAD)
if [ "$5" = graph ] || [ "$5" = graph-stages ]; then
  if [ "$5" = graph-stages ]; then
    printf 'export function prSymbol() {} // revu-fixture-mcp-text\nexport function anotherSymbol() {}\n' > api.ts
  else
    printf 'export function prSymbol() {}\n' > api.ts
  fi
else
  printf 'first line\nvalue: 7\nlast line\n' > source.txt
fi
git commit -qam head
head=$(git rev-parse HEAD)
printf '{"number":7,"baseRefName":"main","baseRefOid":"%s","headRefName":"topic","headRefOid":"%s","author":{"login":"fixture-author"},"headRepository":{"name":"repo","nameWithOwner":"owner/repo"},"headRepositoryOwner":{"login":"owner"},"isCrossRepository":false,"isDraft":false,"state":"OPEN"}\n' "$base" "$head" > "$HOME/pr.json"
printf '[{"model":"fixture-decision","question":"gate","options":["full","light","skip"],"instructions_version":"%s","temperature":1}]\n' "$3" > "$HOME/team/decisions/calibration.json"
cat > "$HOME/team/config.toml" <<EOF
[review]
profile = "quick"
escalate_on_risk = false
gate = "off"
[profiles.quick]
verify = true
[context]
provider = "git"
[memory]
provider = "file"
[hindsight]
enabled = false
[documentation]
enabled = false
[models]
correctness = "fixture/reviewer"
correctness_tests = "fixture/reviewer"
verifier = "fixture/reviewer"
[engine.direct.endpoints.fixture]
transport = "openai-compatible"
base_url = "http://127.0.0.1:$2/v1"
[engine.direct.models]
"fixture/reviewer" = "fixture"
[decisions]
backend = "laya-http"
url = "http://127.0.0.1:$2"
[decisions.gate]
mode = "active"
EOF
if [ "$5" = graph ] || [ "$5" = graph-stages ]; then
  mkdir -p "$HOME/analyzer/dist/cli" "$HOME/analyzer/dist/core/lbug" "$HOME/linked"
  cp "$6" "$HOME/analyzer/dist/cli/index.js"
  printf '{"name":"gitnexus","version":"1.6.12"}\n' > "$HOME/analyzer/package.json"
  printf '// offline schema\n' > "$HOME/analyzer/dist/core/lbug/schema.js"
  python=$(python3 -I -S -c 'import sys; print(sys.executable)')
  ln -s "$python" "$HOME/bin/node"
  chmod 700 "$HOME/analyzer/dist/cli/index.js"
  ln -s "$HOME/analyzer/dist/cli/index.js" "$HOME/bin/gitnexus"
  git -C "$HOME/linked" init -qb main
  printf 'prSymbol();\n' > "$HOME/linked/linked-consumer.ts"
  git -C "$HOME/linked" add linked-consumer.ts
  git -C "$HOME/linked" commit -qm linked
  cat > "$HOME/bin/rg" <<'EOF'
#!/bin/sh
case "$*" in
  *prSymbol*) test -f linked-consumer.ts && printf './linked-consumer.ts:1:prSymbol();\n' ;;
  *) exit 1 ;;
esac
EOF
  chmod 700 "$HOME/bin/rg"
  sed 's/provider = "git"/provider = "gitnexus"/; s/verify = true/verify = false/; s/mode = "active"/mode = "off"/' "$HOME/team/config.toml" > "$HOME/team/graph.toml"
  printf '\n[[repos]]\npath = "%s"\nlinked = ["%s"]\n[[repos]]\npath = "%s"\n' "$(pwd -P)" "$HOME/linked" "$HOME/linked" >> "$HOME/team/graph.toml"
  if [ "$5" = graph-stages ]; then
    touch "$HOME/allow-post"
    mkdir -p .gitnexus
    printf '// trusted fixture; only the pinned analyzer may run\n' > .gitnexus/run.cjs
    sed -e 's/gate = "off"/gate = "on"/' -e '/^\[review\]/a\
walkthrough = true\
reviewers = ["correctness"]\
samples = 1\
verify = true
' -e 's/verify = false/verify = true/' -e '/^\[models\]/a\
gate = "fixture/reviewer"
' -e '/^\[documentation\]/{n;s/enabled = false/enabled = true/;}' "$HOME/team/graph.toml" > "$HOME/team/stages.toml"
    if [ "$#" -gt 6 ]; then
      exec "$4" "$7" --config "$HOME/team/stages.toml" pr 7 --post --quiet --output-format stream-json
    fi
    exec "$4" --config "$HOME/team/stages.toml" pr 7 --post --quiet --output-format stream-json
  fi
  exec "$4" --config "$HOME/team/graph.toml" pr 7 --dry-run --output-format stream-json
fi
exec "$4" --config "$HOME/team/config.toml" pr 7 --dry-run --output-format stream-json
