#!/bin/sh
# Run only in a new, empty, child-owned repository directory.
set -eu
export GIT_AUTHOR_NAME='Revu Fixture' GIT_AUTHOR_EMAIL=fixture@example.invalid
export GIT_COMMITTER_NAME="$GIT_AUTHOR_NAME" GIT_COMMITTER_EMAIL="$GIT_AUTHOR_EMAIL"
export GIT_AUTHOR_DATE=2025-01-02T03:04:05Z
export GIT_COMMITTER_DATE="$GIT_AUTHOR_DATE"
git init -q -b main --template=
git remote add origin https://github.com/fixture/local-review.git
printf 'export const value = 1;\n' > sample.ts
git add sample.ts
git -c commit.gpgsign=false commit -qm base
git checkout -qb feature
printf 'export const value = 2;\n' > sample.ts
git add sample.ts
git -c commit.gpgsign=false commit -qm feature
printf 'export const value = 3;\n' > sample.ts
git add sample.ts
printf 'export const value = 4;\n' > sample.ts
