#!/bin/sh
set -eu
support=$1
port=$2
binary=$3
shift 3
export XDG_CACHE_HOME="$HOME" XDG_STATE_HOME="$HOME" PULL_FIXTURE="$HOME"
export GIT_AUTHOR_DATE=2026-01-01T00:00:00Z GIT_COMMITTER_DATE=2026-01-01T00:00:00Z
mkdir "$HOME/bin"
cp "$support/gh" "$HOME/bin/gh"
chmod 700 "$HOME/bin/gh"
# Rust Git sanitizes GIT_* variables; also fail closed at the test executable.
cp "$support/git" "$HOME/bin/git"
chmod 700 "$HOME/bin/git"
export PATH="$HOME/bin:/usr/bin:/bin"
git init -q -b main
git remote add origin https://github.com/owner/repo.git
git -c user.name=Fixture -c user.email=fixture@example.invalid commit -q --allow-empty -m base
printf '%s\n' '[models]' 'ask = "fixture/ask"' '[engine.direct.endpoints.fixture]' \
    'transport = "openai-compatible"' "base_url = \"http://127.0.0.1:$port/v1\"" \
    '[engine.direct.models]' '"fixture/ask" = "fixture"' > "$HOME/pull.toml"
exec "$binary" --config "$HOME/pull.toml" "$@"
