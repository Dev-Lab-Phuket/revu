#!/bin/sh
# Shared TypeScript/Rust local fixture; only child-local files and loopback.
set -eu
setup=$1
base=$2
port=$3
command=$4
shift 4
/bin/sh "$setup"
printf 'export const value = 3;\nexport const other = 4;\n' > sample.ts
git add sample.ts
mkdir -p "$HOME/team/decisions"
printf '[{"model":"fixture-decision","question":"gate","options":["full","light","skip"],"instructions_version":"2","temperature":1}]\n' > "$HOME/team/decisions/calibration.json"
sed -e "s|@ENDPOINT@|http://127.0.0.1:$port/v1|" -e '/^\[documentation\]/{n;s/enabled = false/enabled = true/;}' "$base" > "$HOME/team/fixture.toml"
printf '\n[review]\ngate = "on"\nwalkthrough = true\nsamples = 1\nreviewers = ["correctness"]\nverify = true\n[decisions]\nbackend = "laya-http"\nurl = "http://127.0.0.1:%s"\n[decisions.gate]\nmode = "shadow"\n' "$port" >> "$HOME/team/fixture.toml"
exec "$command" "$@" --config "$HOME/team/fixture.toml" staged --profile standard --no-cache --quiet --output-format stream-json
