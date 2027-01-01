#!/bin/sh
# Closed offline environment shared by the TypeScript capture and Rust replay.
set -eu
assets=$1
port=$2
scenario=$3
shift 3
export PULL_FIXTURE="$HOME"
export PATH="$HOME/bin:/usr/bin:/bin"
export TMPDIR="$HOME/tmp"
export GIT_ALLOW_PROTOCOL='' GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_TERMINAL_PROMPT=0
export GIT_AUTHOR_DATE=2026-01-01T00:00:00Z GIT_COMMITTER_DATE=2026-01-01T00:00:00Z
mkdir -p "$HOME/bin" "$TMPDIR"
cp "$assets/gh" "$HOME/bin/gh"
chmod 700 "$HOME/bin/gh"
git init -qb main
git config user.name Fixture
git config user.email fixture@example.invalid
git remote add origin https://github.com/owner/repo.git
printf 'first line\nvalue: 0\nlast line\n' > source.txt
if [ "$scenario" = trivial-static ]; then
  printf '{\n  "dependencies": {\n    "fixture": "1.0.0"\n  }\n}\n' > package.json
  printf '{"name":"fixture","lockfileVersion":3,"packages":{"":{"dependencies":{"fixture":"1.0.0"}}}}\n' > package-lock.json
fi
if [ "$scenario" = early-fix-refusal ] || [ "$scenario" = late-fix-refusal ]; then
  printf 'flagged\n' > deleted.txt
fi
if [ "$scenario" = stable-suggestion ] || [ "$scenario" = head-race ]; then
  printf 'reviews:\n  request_changes_workflow: true\n' > .revu.yaml
fi
git add .
git commit -qm base
base=$(git rev-parse HEAD)
if [ "$scenario" = hostile ] || [ "$scenario" = hostile-ask ]; then
  . "$assets/hostile.sh"
else
case "$scenario" in
  trivial) printf 'first line\n    value: 0\nlast line\n' > source.txt ;;
  trivial-static)
    printf '{\n  "dependencies": {\n    "fixture": "2.0.0"\n  }\n}\n' > package.json
    printf '{"name":"fixture","lockfileVersion":3,"packages":{"":{"dependencies":{"fixture":"2.0.0"}}}}\n' > package-lock.json ;;
  *) printf 'first line\nvalue: 7\nlast line\n' > source.txt ;;
esac
case "$scenario" in
  early-fix-refusal|late-fix-refusal) rm deleted.txt ;;
  unsafe-static) printf '#!/bin/sh\nprintf ran > "%s/static-executed"\n' "$HOME" > local-lint; chmod +x local-lint ;;
  stable-suggestion|head-race) printf 'reviews:\n  request_changes_workflow: false\n' > .revu.yaml ;;
esac
git add -A
git commit -qm head
head=$(git rev-parse HEAD)
fi
printf '{"number":7,"baseRefName":"main","baseRefOid":"%s","headRefName":"topic","headRefOid":"%s","author":{"login":"fixture-author"},"headRepository":{"name":"repo","nameWithOwner":"owner/repo"},"headRepositoryOwner":{"login":"owner"},"isCrossRepository":false,"isDraft":false,"state":"OPEN"}\n' "$base" "$head" > "$HOME/pr.json"
printf 'dirty caller contents\n' > source.txt
case "$scenario" in post|post-dry|no-op|fresh|partial-post|cancel-post|continuity-race|ci-summary-race|non-ci-summary-race|stable-suggestion|head-race|unverified-post|trivial-static|early-fix-refusal|late-fix-refusal|hostile) touch "$HOME/allow-post" ;; esac
case "$scenario" in
  partial-post) touch "$HOME/fail-sticky" ;;
  cancel-post) touch "$HOME/cancel-post" ;;
  head-race) printf '{"number":7,"baseRefName":"main","baseRefOid":"%s","headRefName":"topic","headRefOid":"%s","author":{"login":"fixture-author"},"headRepository":{"name":"repo","nameWithOwner":"owner/repo"},"headRepositoryOwner":{"login":"owner"},"isCrossRepository":false,"isDraft":false,"state":"OPEN"}\n' "$base" "$base" > "$HOME/pr-later.json" ;;
esac
review_overrides=''
case "$scenario" in
  verify-cap) review_overrides=$(printf 'verify = true\nmax_planned_runs = 3') ;;
  stable-suggestion|head-race|late-fix-refusal|early-fix-refusal) review_overrides='verify = true' ;;
esac
case "$scenario" in
  early-fix-refusal) review_overrides=$(printf '%s\nmax_planned_runs = 3' "$review_overrides") ;;
  late-fix-refusal) review_overrides=$(printf '%s\nmax_cost_usd = 0.1' "$review_overrides") ;;
  usage-gap-over) review_overrides=$(printf 'gate = "shadow"\nmax_cost_usd = 0.25') ;;
  usage-gap-under|usage-gap-unpriced) review_overrides=$(printf 'gate = "shadow"\nmax_cost_usd = 1.0') ;;
esac
gate_model=''
case "$scenario" in usage-gap-*) gate_model='gate = "fixture/reviewer"' ;; esac
cat > "$HOME/config.toml" <<EOF
[engine]
task_timeout_ms = 15000
[review]
profile = "quick"
escalate_on_risk = false
$review_overrides
[memory]
provider = "file"
[hindsight]
url = "http://127.0.0.1:$port"
[documentation]
enabled = false
[output]
footer = false
[models]
$gate_model
correctness = "fixture/reviewer"
correctness_tests = "fixture/reviewer"
verifier = "fixture/reviewer"
[engine.direct.endpoints.fixture]
transport = "openai-compatible"
base_url = "http://127.0.0.1:$port/v1"
[engine.direct.models]
"fixture/reviewer" = "fixture"
"fixture/override" = "fixture"
EOF
case "$scenario" in
  trivial-static|ci-summary-race|non-ci-summary-race)
    printf '\n[[repos]]\npath = "%s"\n[[repos.static]]\nname = "fixture-ci"\nrunner = "ci"\nsource = "annotations"\ncheck = "fixture-ci"\n' "$(pwd -P)" >> "$HOME/config.toml" ;;
  unsafe-static)
    printf '\n[[repos]]\npath = "%s"\n[[repos.static]]\nname = "fixture-local"\nrunner = "host"\ncmd = "./local-lint"\nformat = "sarif"\n' "$(pwd -P)" >> "$HOME/config.toml" ;;
  approval|unverified-post) printf '\n[github]\napprove = "shadow"\n' >> "$HOME/config.toml" ;;
  usage-gap-under|usage-gap-over)
    printf '\n[prices."fixture/reviewer"]\ninput = 1\noutput = 100\n' >> "$HOME/config.toml" ;;
esac
if [ "$scenario" = post-dry ] || [ "$scenario" = no-op ]; then
  printf '\n[[repos]]\npath = "%s"\npost = true\n' "$(pwd -P)" >> "$HOME/config.toml"
fi
if [ "$scenario" = stream-live ]; then
  mkfifo "$HOME/events"
  (
    IFS= read -r line
    printf '%s\n' "$line" > "$HOME/first-event.tmp"
    mv "$HOME/first-event.tmp" "$HOME/first-event"
    printf '%s\n' "$line"
    /bin/cat
  ) < "$HOME/events" &
  exec > "$HOME/events"
fi
if [ "$scenario" = early-fix-refusal ] || [ "$scenario" = late-fix-refusal ] || [ "$scenario" = rejected ]; then
  cp "$assets/../pr_fixcheck/gh" "$HOME/fixcheck-gh"
  touch "$HOME/allow-effects"
fi
case "$scenario" in
  early-fix-refusal|late-fix-refusal|rejected|ci-summary-race|non-ci-summary-race)
    : > "$HOME/needs-seed"
    i=0
    until [ -f "$HOME/seeded" ]; do
      [ "$i" -lt 300 ] || exit 126
      sleep 0.05
      i=$((i + 1))
    done ;;
esac
command=$1
shift
if [ "$1" = ts ]; then
  shift
  entry=$1
  shift
  if [ "$scenario" = no-op ] || [ "$scenario" = fresh ]; then
    "$command" "$entry" --config "$HOME/config.toml" pr 7 --post --quiet > "$HOME/seed-out" 2> "$HOME/seed-err"
    mv "$HOME/writes" "$HOME/seed-writes"
  fi
  exec "$command" "$entry" --config "$HOME/config.toml" "$@"
fi
shift
if [ "$scenario" = no-op ] || [ "$scenario" = fresh ]; then
  "$command" --config "$HOME/config.toml" pr 7 --post --quiet > "$HOME/seed-out" 2> "$HOME/seed-err"
  mv "$HOME/writes" "$HOME/seed-writes"
fi
exec "$command" --config "$HOME/config.toml" "$@"
