#!/bin/sh
set -eu
[ "${GH_HOST:-}" = github.com ]
[ "$1" = api ]
shift
method= endpoint= title= body=
while [ "$#" -gt 0 ]; do
  case "$1" in
    --method) method=$2; shift ;;
    repos/*) endpoint=$1 ;;
    title=*) title=${1#title=} ;;
    body=*) body=${1#body=} ;;
    -f) ;;
    *) exit 94 ;;
  esac
  shift
done
printf '%s\n' "$method" >> gh.calls
case "$method:$endpoint" in
  GET:repos/fixture/local-review/issues\?*) printf '[]\n' ;;
  POST:repos/fixture/local-review/issues)
    [ "$title" = 'Scan handoff fixture' ]
    printf '%s\n' "$body" > gh.issue-body
    printf '{"number":41,"title":"Scan handoff fixture","body":"","state":"open","html_url":"https://github.com/fixture/local-review/issues/41","updated_at":"2026-01-01T00:00:00Z"}\n'
    ;;
  *) exit 95 ;;
esac
