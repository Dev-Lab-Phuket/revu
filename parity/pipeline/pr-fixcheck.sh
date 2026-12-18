# Shared setup for the historical fix-documentation capture and replay.
set -eu
assets=$1
port=$2
shift 2
export PULL_FIXTURE="$HOME" PATH="$HOME/bin:/usr/bin:/bin" TMPDIR="$HOME/tmp"
export GIT_AUTHOR_NAME=Fixture GIT_COMMITTER_NAME=Fixture
export GIT_AUTHOR_EMAIL=fixture@example.invalid GIT_COMMITTER_EMAIL=fixture@example.invalid
export GIT_AUTHOR_DATE=2026-01-01T00:00:00Z GIT_COMMITTER_DATE=2026-01-01T00:00:00Z
mkdir -p "$HOME/bin" "$TMPDIR"
cp "$assets/gh" "$HOME/bin/gh"
chmod 700 "$HOME/bin/gh"
git init -qb main
git remote add origin https://github.com/owner/repo.git
printf 'export const value = 0;\n' > api.ts
git add api.ts
git commit -qm old
old=$(git rev-parse HEAD)
printf 'export const value = 1;\n' > api.ts
git commit -qam head
head=$(git rev-parse HEAD)
printf '{"number":7,"baseRefName":"main","baseRefOid":"%s","headRefName":"topic","headRefOid":"%s","author":{"login":"fixture-author"},"isCrossRepository":false,"isDraft":false,"state":"OPEN"}\n' "$old" "$head" > "$HOME/pr.json"
cat > "$HOME/threads.json" <<'EOF'
{"data":{"repository":{"pullRequest":{"reviewThreads":{"pageInfo":{"hasNextPage":false},"nodes":[{"id":"thread-1","isResolved":false,"viewerCanResolve":true,"path":"api.ts","line":1,"comments":{"pageInfo":{"hasNextPage":false},"nodes":[{"id":"comment-1","body":"Historical issue\n\n<!-- revu:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa -->","createdAt":"2026-01-01T00:00:00Z","path":"api.ts","author":{"__typename":"Bot","login":"revu[bot]"}}]}}]}}}}}
EOF
cat > "$HOME/config.toml" <<EOF
[review]
profile = "quick"
escalate_on_risk = false
reviewers = ["correctness"]
samples = 1
verify = true
delta_classes = false
walkthrough = false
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
base_url = "http://127.0.0.1:$port/v1"
[engine.direct.models]
"fixture/reviewer" = "fixture"
EOF
: > "$HOME/needs-seed"
# Both replay harnesses own and reap this process under an outer watchdog.
until [ -f "$HOME/seeded" ]; do
  sleep 0.05
done
exec "$@" --config "$HOME/config.toml" pr 7 --dry-run --quiet --output-format stream-json
