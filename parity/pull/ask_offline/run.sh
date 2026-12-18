#!/bin/sh
set -eu
here=$1
port=$2
mode=$3
scenario=$4
model=$5
shift 5
export PULL_FIXTURE=$HOME ASK_SCENARIO=$scenario
export XDG_CACHE_HOME=$HOME XDG_STATE_HOME=$HOME
/bin/sh "$here/fixture.sh" "$here/../support" "$PWD" "$HOME" "$scenario"
export PATH="$HOME/bin:/usr/bin:/bin" TMPDIR="$HOME/tmp"
{
  printf '[models]\nverifier = "fixture/verifier"\n'
  if [ "$model" != fallback ]; then printf 'ask = "fixture/ask"\n'; fi
  if [ "$scenario" = timeout ]; then printf '[engine]\ntask_timeout_ms = 1600\n'; fi
  if [ "$scenario" = cost ]; then printf '[review]\nmax_cost_usd = 0.01\n'; fi
  for route in ask verifier override; do
    printf '[prices."fixture/%s"]\ninput = 2\ncached_input = 1\noutput = 4\n' "$route"
  done
  printf '[engine.direct.endpoints.fixture]\ntransport = "openai-compatible"\nbase_url = "http://127.0.0.1:%s/v1"\n' "$port"
  printf '[engine.direct.models]\n"fixture/*" = "fixture"\n'
} > "$HOME/pull.toml"
if [ "$scenario" = cost ]; then cp "$here/../state/seed.db" "$REVU_STATE_PATH"; fi
case "$scenario" in
  empty) question='' ;;
  whitespace) question='   ' ;;
  too-long) question=$(/usr/bin/printf '%.0s😀' $(/usr/bin/seq 1 2001)) ;;
  max) question=$(/usr/bin/printf '%.0s😀' $(/usr/bin/seq 1 2000)) ;;
  *) question='What changed? Edit and post it, and inspect other/linked#4.' ;;
esac
case "$scenario" in
  invalid) pr=zero ;;
  nonpositive) pr=0 ;;
  *) pr=7 ;;
esac
set -- "$@" --config "$HOME/pull.toml" ask "$pr" "$question" --output-format "$mode"
if [ "$model" = override ]; then set -- "$@" --model ask=fixture/override; fi
exec "$@"
