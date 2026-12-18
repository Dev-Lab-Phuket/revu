#!/bin/sh
set -eu
case " $* " in
  *" show "*".revu.yaml "*)
    if [ ! -e "$FIXTURE_ROOT/.revu.yaml" ]; then
      printf 'revu:\n  ignore: [sample.ts]\n' > "$FIXTURE_ROOT/.revu.yaml"
    fi
    ;;
esac
exec "$REAL_GIT" "$@"
