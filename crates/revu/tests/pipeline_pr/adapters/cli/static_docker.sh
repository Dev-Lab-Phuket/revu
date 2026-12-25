#!/bin/sh
# Fake the Docker client, not the static stage. All fixture state is outside
# the reviewed checkout and no real Docker process is ever invoked.
set -eu
state=${0%/*}
id=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb
printf '%s\n' "$*" >> "$state/docker-calls"
case "$1 $2" in
  'info --format')
    printf '%s\n' 'linux true true true true true 8 ["name=seccomp,profile=builtin"]' '2000-01-01T01:00:00Z';;
  'image inspect')
    printf '%s\n' '{"Id":"sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","Config":{}}';;
  'container create')
    shift 2
    while [ "$#" -gt 0 ]; do
      case "$1" in
        --name) shift; printf '%s\n' "$1" > "$state/docker-name";;
        revu-started-*) printf '%s\n' "$1" > "$state/docker-marker";;
      esac
      shift
    done
    printf '%s\n' "$id";;
  'container start')
    [ "$6" = "$id" ] || exit 99
    /bin/cat > /dev/null
    /bin/cat "$state/docker-marker" >&2
    /bin/cat "$state/docker-report"
    printf '%s\n' 'untrusted stderr' >&2
    exit 1;;
  'container inspect')
    printf '%s\n' '{"Running":false,"OOMKilled":false,"ExitCode":1,"Error":""}';;
  'container ls')
    if [ -f "$state/docker-name" ]; then
      case "$6" in
        label=io.revu.sandbox=1) printf '%s %s\n' "$id" "$(/bin/cat "$state/docker-name")";;
        "id=$id") printf '%s\n' "$id";;
        *) exit 99;;
      esac
    fi;;
  'container rm')
    [ "$6" = "$id" ] || exit 99
    /bin/rm -f "$state/docker-name";;
  *) exit 99;;
esac
