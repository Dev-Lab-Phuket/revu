# Operator runbook: isolated hosted PR review

`revu-hosted` is a separate, manually invoked controller for allowlisted,
open, same-repository GitHub pull requests. It does not invoke the local `revu`
CLI, find a checkout, or load local Revu or GitHub CLI credentials. Existing
`revu` polling and webhook commands remain **trusted-local only**.

**Rollout gate:** qualify the production launcher on the exact dedicated Linux
Docker host and preloaded worker image before enabling real reviews. Offline
fixtures are not evidence of containment, live provider compatibility, review
recall, or publication acceptance.

CI runs the qualification on a GitHub-hosted Ubuntu VM when the launcher, the
worker or their build inputs change. This is regression evidence, not
qualification of an operator's own host. Nested or restricted hosts where runc
cannot create device nodes, such as OrbStack Linux machines, are refused.

## Build and qualify

1. On Linux, build the controller with
   `cargo build --release --locked -p revu-hosted`. Non-Linux workspace builds
   are for offline testing only; hosted review refuses to run there before
   opening hosted state or initializing GitHub authentication.
2. From the same trusted revision, build a statically linked Linux worker for
   the daemon's architecture using the [worker packaging](../packaging/hosted-worker).
   Do not copy a native workspace test build into the image. Have a trusted
   operator preload the exact image with its local repository digest. A tag or
   a bare image ID is not accepted. Neither Revu nor qualification pulls images.
3. Use one controller on a dedicated idle Linux host with a local Docker daemon
   at `/var/run/docker.sock` and a trusted Docker CLI at `/usr/bin/docker` or
   `/usr/local/bin/docker`. Treat daemon access as privileged; do not share it
   with repositories, users, workloads or another controller.
4. On that host, set `IMAGE` to the preloaded `repository@sha256:<digest>` and
   run `sh ci/hosted-containment.sh "$IMAGE"`. The harness uses dummy source and
   a host marker, not credentials, model requests or publication. An unavailable
   daemon, image or control is not a pass. Do not enable hosted mode until it
   passes; rerun after changes to the host, daemon, launcher or image.

The launcher requires a fresh non-root worker with no networking, host mounts,
Docker socket or inherited credentials, a read-only root, dropped capabilities,
no new privileges and bounded CPU, memory, PIDs, scratch, I/O and time. Maximum
configured limits are 2 CPUs, 1 GiB RAM, 64 PIDs, 128 MiB scratch and 15 minutes
per job. Unsupported containment, lost Docker access, or unconfirmed cleanup
fails the review; there is no host fallback.

## Provision private controller state

Under a dedicated Unix service account, use an absolute directory under a
trusted parent. All component paths must exist and contain no symlinks. Create
an initially empty, service-account-owned state directory (`0700`) and owned
regular config and key files (`0600`, no hard links). Keep credentials out of
checkouts, environment variables, command lines, source bundles and the image.
Do not share the hosted state directory with another controller or local Revu.

Configure a GitHub App installation for the exact stable numeric repository ID.
The App needs metadata and contents read, and pull requests read for previews
or write where publication is allowed. Set an explicit allowed installation ID,
repository ID and `owner/name`. The controller issues a short-lived token scoped
to that repository and mode, and uses only `https://api.github.com`.

Example `/srv/revu-hosted/hosted.toml` (replace the synthetic values):

```toml
enabled = true
state_dir = "/srv/revu-hosted/state"
worker_image = "revu-worker@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
allow_post = false

[github]
app_id = 9
private_key_file = "/srv/revu-hosted/github-app.pem"

[inference]
endpoint = "https://metered.example.invalid/v1/chat/completions"
api_key_file = "/srv/revu-hosted/inference.key"
model = "operator-approved-model"
per_run_microusd = 2000000
daily_microusd = 10000000
input_microusd_per_million_tokens = 2000000
output_microusd_per_million_tokens = 8000000

[[repositories]]
installation_id = 123
repository_id = 456
slug = "owner/repo"
allow_post = false
```

Use only an operator-controlled, metered API route with trusted usage reporting.
There is no subscription, fallback, ambient credentials or proxy, redirect, or
URL supplied by the PR. Use the exact completion URL and model. Set `model` to
the exact name the endpoint returns, not an alias that resolves to a dated
snapshot. The controller rejects a reply with a different name and treats it as
missing usage, so the ledger blocks further spend until you reconcile with the
provider out of band.

Set the positive integer rates conservatively, including any applicable
reasoning and cache charges; one dollar is 1,000,000 microusd. The illustrative
caps and rates above are not pricing advice. If the conservative worst-case
reservation cannot fit, the controller refuses inference. A preview sends the
verified diff to the configured endpoint and can incur charges; approve this
use of private code.

## Run and interpret

```sh
./target/release/revu-hosted --config /srv/revu-hosted/hosted.toml \
  --installation-id 123 --repo-id 456 --repo owner/repo --pr 42
```

There is no publication without all three opt-ins: global `allow_post`, the
matching repository's `allow_post`, and `--post` on the invocation. In that mode
the controller posts at most one `COMMENT` on the exact reviewed head, after
successful worker cleanup, complete accounting and verification, a fresh
installation and open same-repo base/head check, and a reload of operator
publication policy after the intent is committed. A policy refusal or an expired
job deadline before dispatch withdraws the intent; if withdrawal cannot be
confirmed, treat publication as uncertain and do not retry. There are no inline
comments, suggestions or approvals.
The preview prints only controller-rendered verified findings on independently
scoped changed head lines, or states that there were none in scope. An error is
not a clean review.

GitHub does not atomically compare and write the review. The PR can change after
the final check; `commit_id` keeps the comment tied to the reviewed head. Never
blindly rerun a timed-out, interrupted, or otherwise unconfirmed write. Check
GitHub from a trusted operator channel against the persisted intent. If GitHub
confirmed publication but the local receipt could not be saved, do not retry.
An attempted head or an unresolved write to the same PR blocks posting before
the worker starts, even after restart; preview is still available subject to the
spend ledger. A failed stdout write is not proof that GitHub did not receive the
comment; when the write was confirmed, the error on stderr names the published
review. On missing usage, overrun or interrupted accounting, stop and reconcile
with the provider out of band; the ledger blocks further spend even at UTC
midnight. Do not delete, move, replace
or reset the state directory to bypass a refusal. There is no automatic replay
or built-in repair command. If cleanup fails or the controller crashes, stop
and reconcile the dedicated daemon before retrying. Startup recovery can remove
a listed orphan, but cannot detect a create request still pending at the daemon.
There is no persistent retry lockout after an unconfirmed create, and an empty
container listing is not proof that it is safe to resume.

## Scope and limitations

- Regular UTF-8 text additions, modifications and deletions only. CRLF and ASCII
  control characters other than tabs and line feeds are unsupported. Paths must
  use unambiguous relative ASCII components. A comparison must be complete and
  consistent, with at most 250 compared commits, 100 changed files, 32 MiB decoded
  source and a 512 KiB diff; endpoint and reservation limits can be stricter.
  Forks, renames, copies, binary and special files, mode-only changes,
  unsupported layouts and truncated evidence are refused. An executable-bit
  change alongside a text edit is accepted but not shown to the reviewer. No checkout, repository instructions or arbitrary path
  reads.
- Bundled, tool-free review and verification use only the verified diff. Output
  has bounded plain-text fields. Candidates the verifier did not confirm are
  dropped; a confirmed finding with unsafe text or an unsupported location fails
  the review, and its measured spend still counts. The
  recognizable-secret check is not comprehensive secret detection; do not use
  this mode for source you cannot share with the trusted model endpoint.
- No webhooks, polling, automatic triggers, fixer, static subprocesses, linked
  evidence, GitNexus, MCP, custom tools or external integrations in hosted mode.
- See the [approved design](plans/hosted-pr-review-isolation.md) for details.
