#!/bin/sh
case "$1:$2" in
  api:graphql) /bin/cat >/dev/null; /bin/cat "$(/usr/bin/dirname "$0")/threads.json" ;;
  *) printf 'unexpected gh command: %s\n' "$*" >&2; exit 1 ;;
esac
