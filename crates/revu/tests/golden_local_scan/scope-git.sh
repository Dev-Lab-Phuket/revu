#!/bin/sh
set -eu
fixture_root=${0%/*}/repo
case " $* " in
  *" show "*".revu.yaml "*)
    if [ ! -e "$fixture_root/.revu.yaml" ]; then
      printf 'revu:\n  ignore: [sample.ts]\n' > "$fixture_root/.revu.yaml"
    fi
    ;;
esac
export GIT_ALLOW_PROTOCOL=''
exec /usr/bin/git "$@"
