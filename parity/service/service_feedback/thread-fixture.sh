#!/bin/sh
# Local PR and GraphQL fixture used by both CLI implementations.
set -eu
export PATH="$REVU_SERVICE_FIXTURE/bin:/usr/bin:/bin"
mkdir -p "$REVU_SERVICE_FIXTURE/bin"
/usr/bin/git init -q -b main
/usr/bin/git remote add origin https://github.com/owner/repo.git
printf 'base\n' > sample.rs
/usr/bin/git add sample.rs
/usr/bin/git -c user.name=Fixture -c user.email=fixture@example.invalid commit -qm base
/usr/bin/git rev-parse HEAD > "$REVU_SERVICE_FIXTURE/base"
printf 'candidate\n' > sample.rs
/usr/bin/git add sample.rs
/usr/bin/git -c user.name=Fixture -c user.email=fixture@example.invalid commit -qm head
/usr/bin/git rev-parse HEAD > "$REVU_SERVICE_FIXTURE/head"
cat > "$REVU_SERVICE_FIXTURE/bin/gh" <<'GH'
#!/bin/sh
set -eu
root=$REVU_SERVICE_FIXTURE
case "$1:$2" in
pr:view)
    printf '{"number":7,"baseRefName":"main","headRefName":"topic","baseRefOid":"%s","headRefOid":"%s","author":{"login":"author"},"isCrossRepository":false,"isDraft":false,"state":"OPEN"}\n' "$(cat "$root/base")" "$(cat "$root/head")" ;;
pr:checkout)
    /usr/bin/git worktree add --detach -- "$8" "$(cat "$root/head")" ;;
api:repos/owner/repo/collaborators/reader/permission|api:--method)
    case "$*" in *collaborators/reader/permission*) printf '%s\n' '{"permission":"read"}' ;; *) exit 97;; esac ;;
api:graphql)
    request=$(cat)
    case "$request" in
    *addPullRequestReviewThreadReply*)
        printf '%s\n' "$request" > "$root/reply-request.json"
        id=$(printf '%s\n' "$request" | tr -d '\n' | sed -E 's/.*"clientMutationId"[[:space:]]*:[[:space:]]*"([^"]+)".*/\1/')
        printf '{"data":{"addPullRequestReviewThreadReply":{"clientMutationId":"%s"}}}\n' "$id" ;;
    *resolveReviewThread*) touch "$root/resolved"; printf '%s\n' '{"data":{"resolveReviewThread":{"thread":{"isResolved":true}}}}' ;;
    *) cat "$root/thread.json" ;;
    esac ;;
*) exit 97 ;;
esac
GH
chmod 700 "$REVU_SERVICE_FIXTURE/bin/gh"
