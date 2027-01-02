# revu

Local code review for GitHub pull requests and uncommitted work. Revu combines repository rules, code context, model-assisted review, verification, and feedback so recurring false positives can become scoped learnings.

Revu runs as a local CLI; inference runs at the endpoints you configure. DirectRunner supports OpenAI-compatible and native Anthropic APIs, plus optional owner-local OpenAI Codex subscription transport. No global agent configuration is required.

Fresh reviews check documentation for approved public npm packages with a supported lockfile. When lookup is off (the default) or impossible, Revu keeps a finding only if its verifier says **real** and notes the missing check in the explanation. This also covers missing or invalid classifications when lookup is off or no package is approved. A failed lookup, an unresolved approved version in a supported lockfile, or insufficient evidence for any checked claim removes the finding. Use `revu runs inspect <id> --include-output` for retained, redacted decisions, including removals; omit the flag for counts.

## Get started

Revu is a standalone Rust binary for macOS and Linux. Use Git and a configured model endpoint for reviews. Install the GitHub CLI (`gh`) for the `revu init` auth check, and authenticate it for pull-request workflows. To build from source, install Rust through rustup and use the toolchain pinned in `rust-toolchain.toml`:

```sh
git clone https://github.com/Dev-Lab-Phuket/revu.git
cd revu
cargo build --release --locked -p revu
./target/release/revu init
```

Edit the generated host config at `~/.config/revu/config.toml` (or under `XDG_CONFIG_HOME`). Configure endpoints, exact model mappings, and selected review models using [config.example.toml](config.example.toml). Keep API keys outside the file in the named environment variables. For owner-local subscription authentication, follow the [Codex setup guide](docs/openai-subscription-setup.md).

```sh
./target/release/revu doctor
./target/release/revu --help
```

To install from the checkout instead of calling the build output directly:

```sh
cargo install --path crates/revu --locked
```

Make sure Cargo's bin directory is on your `PATH`, or use the absolute path to
`target/release/revu`. Run Revu from the repository you want to review:

```sh
revu branch
revu pr 123 --dry-run
```

**A dry run prevents posting, not inference or charges.** Selected source context is sent to your configured providers. Obtain permission before reviewing private code, set run/cost limits, and inspect the review before enabling posting. Doctor does not perform model inference unless you explicitly request a probe.

Revu uses `.revu.yaml` for writable repository rules and reads `.coderabbit.yaml` / `.coderabbit.yml` as read-only fallbacks. Optional context and memory services are not required for the basic workflow. Local and PR reviews can use [linked checkout evidence](docs/linked-reviews.md) configured on the host. Posted PR reviews use linked repositories, QMD and Hindsight recall only for confirmed private, same-repository PRs; previews are unchanged. PR worktrees disable Git hooks, filters and other local Git helpers, while the explicit fetch retains normal authentication. Model Git tools are restricted to the pinned head and advertised base history.

- [Contributing and acceptance checks](CONTRIBUTING.md)
- [Security and sensitive data](SECURITY.md)
- [Development hooks](docs/development.md)
- [License](LICENSE)

## Build options and workspace

The default release binary needs no ONNX Runtime library. Typed decisions can
be `off` or use `laya-http` in the default build. To enable `laya-onnx`, build
with `cargo build --release --locked -p revu --features onnx` and configure a
compatible local ONNX Runtime library and model bundle. CI uses default features.

The workspace consists of [`revu-core`](crates/revu-core) (shared contracts and
configuration), [`revu-engine`](crates/revu-engine) (review pipeline, providers,
runner, and state), [`revu-tui`](crates/revu-tui) (terminal UI), and
[`revu`](crates/revu) (CLI and binary). The binary embeds the shipped agents,
prompts, themes, and skills; no source checkout is needed at runtime.

For development, run `cargo test --workspace --locked` or `ci/accept.sh FILTER`
for a focused check. Run `cargo fmt --all -- --check` and
`cargo clippy --workspace --all-targets --locked -- -D warnings` before submitting changes.

If redistributing the binary, include the applicable dependency licenses and
notices for your build target. See [third-party notices](THIRD_PARTY_NOTICES.md)
and [theme attribution](themes/NOTICE.md).

## Built-in config syntax check

`config-syntax` checks changed JSON, YAML and TOML files. It skips generated
artifacts before reading them and reports them as coverage exclusions (for
example, `generated=1`). Generated paths include `*.generated.*`, files under
`generated/` directories, and MikroORM `.snapshot-<name>.json` files directly
inside `migrations/` directories. These paths are classified as `config` and
ignored by model reviewers by default. Overriding `review.ignore` does not
change the syntax exclusion. Oversized hand-written configs still fail the
check as incomplete coverage, and the secrets scan still checks added diff
text in generated files.

## Docker sandbox for check tools and fix verification

Revu runs configured `docker` check tools in isolated containers for PR and local
reviews. PR reviews skip `host` and `mise` tools; use Docker or CI results instead.
Local reviews can still use host or mise tools. Built-in checks and CI evidence
retrieval do not start containers. The review itself, Git, file reads, model calls,
credentials, state, UI and publication stay on the host.

Use a Linux Docker engine on Linux or macOS (Intel or Apple Silicon, including
OrbStack and Docker Desktop), with the normal Docker context configured by the
owner. Prepare an image yourself, for example `docker build -t my-project-checks:local .`
using a trusted Dockerfile outside the untrusted PR, or `docker pull` a trusted image.
Revu never builds or pulls images or falls back to running these commands on the host.

If you already use Docker check tools, your image must be installed locally and
include `/bin/sh`, `tar` and the tools and their dependencies. Revu replaces the
image's entry point with `/bin/sh`, which unpacks the checkout and starts the
configured command directly as user 65532. Revu refuses images that declare volumes.

In trusted host configuration, for example:

```toml
[[repos]]
path = "~/projects/example"
fix_agent = true
fix_verify = "cargo test"
fix_verify_image = "my-project-checks:local"

[[repos.static]]
name = "biome"
runner = "docker"
image = "my-project-checks:local"
cmd = "biome check --reporter=json {files}"
format = "biome-json"
```

Use the image's local tag, digest or ID. The checkout replaces the image's `/app`
and excludes `.git`; nothing is copied back. `/tmp` starts empty and writable,
with `HOME` set to `/tmp/home`. Install image dependencies outside `/app` and
`/tmp`, because their original contents are hidden.

Within one Revu process, sandboxed commands run one at a time, and each command's
time limit starts when its turn begins.
Docker checks have a 120-second limit. A nonempty `fix_verify` requires
`fix_verify_image` in host configuration, not repository rules. Verification uses
the configured `fix.verify_timeout_ms` (up to 30 minutes); publication requires
exit zero and confirmed container removal.
An empty verification command leaves automated fixer behavior unchanged.

Containers have no network, host mounts or host credentials. They run without
root or capabilities, on a read-only image, with 4 GiB memory (no additional swap),
at most two CPUs, 512 processes, 64 MiB shared memory, and limited writable tmpfs
space (2 GiB `/app`, 512 MiB `/tmp`) charged to memory. Checkout archives are capped
at 1 GiB and 100,000 entries. A missing image or sandbox failure is reported and
checks continue; verification failures prevent publication.

Containers share a Linux kernel, so a kernel bug could permit escape. A Revu crash
can leave a container running within its limits until a later process's first
sandbox use removes labelled containers older than 45 minutes. Hostile checks can
lie about their results. Large repositories, heavy builds or services such as a
database may not fit. See [SECURITY.md](SECURITY.md).

The normal test suite does not require Docker. To run the opt-in containment proof,
prepare the pinned BusyBox image yourself and run:

```sh
REVU_SANDBOX_TEST_IMAGE=busybox@sha256:73aaf090f3d85aa34ee199857f03fa3a95c8ede2ffd4cc2cdb5b94e566b11662 sh ci/sandbox-containment.sh
```

## GitNexus review context

With `context.provider = "gitnexus"`, Revu can build an isolated graph for PRs,
branches (merge base to pinned `HEAD`), historical commits (first parent or
empty root), staged reviews (captured index), and `changes` or `staged --all`
(final tracked contents, including staged additions but not untracked files).
Linked worktrees use their own captured comparison. Scans and local recorded
chunk reruns do not build a graph.

Risk and caller evidence use the same verified comparison as reviewer impact
and context tools. Tool access still requires the existing trusted host binding
and reviewer permissions. For local reviews, the checkout must be listed in
host-configured `repos` or be a linked worktree of a listed checkout, and graph
results exclude evidence from ignored review paths. Revu never executes the
repository's GitNexus launcher or queries its primary graph. Unavailable or
incomplete graph coverage is not proof of low risk or no callers; caller
evidence can fall back to the prepared Git checkout.

`revu doctor` checks the installed GitNexus once and warns only about configured
repositories whose current `HEAD` cannot get a graph, for example because it
tracks too many files, or that it could not check. It does not build a graph, so a review can still time out.

## Reuse a local review result

- `revu runs find --mode <branch|commit> --base <object-id> --head <object-id> [--repo <repository-key>]`
  matches completed runs by repository, mode and full Git object IDs: the branch
  merge base or commit first parent (empty tree for a root commit), and the reviewed
  head. It defaults to the current repository and prefers the newest run with a
  saved result. It exits 0 with one
  JSON line, including `{"run":null}` on a miss; invalid input or unreadable state
  exits nonzero.
- `revu runs result <run-id>` replays the exact `--json` stdout. Results are kept
  in local state even for reviews run in text or streaming mode. Replay exits 0
  regardless of the review's saved `exit_code`. Legacy matches have
  `result_available: false`; missing or unknown results exit nonzero with no stdout.

## Private diagnostics

- `revu runs inspect <run-id>` prints recorded run/task metadata and chunk file
  membership, not source chunks or prompt bodies; missing/corrupt records are labelled.
- For GitNexus-enabled local and PR reviews, the optional `gitnexus` section
  records snapshot status, discovered-symbol coverage, impact attempts and
  completions, and caller coverage or prepared-Git fallback. Reviewer tool
  availability is separate from dispatched impact and context calls; missing
  measurements and legacy records are omitted, not reported as zero.
- Add `--include-output` to inspect existing redacted, 16 KiB-capped final reviewer
  responses, candidate counts and truncation flags (§35).
- `revu pr <n> --debug-artifacts` explicitly opts into private local application
  prompt capture for initial and format-repair attempts. Normal runs create none.
  The terminal reports the diagnostics run directory under the owner state directory.
  Prompt artifacts are limited to 1 MiB each and 8 MiB per run, with original and
  retained digests/byte counts and redaction/truncation/omission metadata.
- Artifacts remain sensitive even after recognizable-secret redaction; it is not
  exhaustive secret removal. Directories/files are owner-only (0700/0600). There
  is no upload or automatic expiry: manually delete the reported run directory
  after diagnosis; pruning the state DB does not delete these files. No provider
  bodies, headers, environment, tool outputs or unbounded transcripts are captured.

## Database maintenance

- Review CLI commands, polling and webhook serving attempt bounded daily cleanup
  of saved inputs and reviewer responses from completed runs older than 30 days.
  Set trusted `[retention] days = 90` to change the window, or `enabled = false`
  to disable this automatic artifact/cache maintenance. Pending dependencies stay.
- Runs/costs, finding events, feedback, learnings, PR continuity, benchmarks and
  reviewer provenance remain; expired saved-input actions become unavailable and
  detailed inspection labels expired responses. Private prompt files above are separate.
- `revu prune` still removes only empty stale temporary worktree directories.
  `revu prune --database --dry-run` reports database candidates and logical payload
  bytes without changing the source DB; `revu prune --database` applies one bounded
  batch (100 rows / 16 MiB), reports the backlog and prunes the seven-day chunk cache.
  Repeat explicit batches to drain large backlogs; payload bytes are not disk savings.
- If `revu doctor` reports stalled runs, preview with `revu prune --stalled-runs --dry-run`,
  then run `revu prune --stalled-runs` to mark them aborted without deleting saved
  results or accounting. A run is stalled only if its recorded process no longer
  exists and its last update is at least 15 minutes old or three times the historical
  mean per-task duration, whichever is longer. Local and PR reviews also recover
  stalled runs inactive for at least 24 hours before starting, unless trusted config
  sets `[retention] enabled = false`. Manual recovery remains available.
- To reclaim database file space, stop **all** Revu processes and prevent new work,
  then explicitly run `revu prune --database --compact --confirm`. Running rows or
  leases block compaction; stalled-run recovery clears abandoned running rows but
  leaves live runs alone. Compaction never runs automatically.

## Rechecking existing PR findings

PR re-reviews verify open findings when their containing file changes, even if
the cited line is unchanged. Files unchanged since the last successfully established
fix-check baseline normally require no fix-check model call. Unsure or failed
verification leaves findings open without advancing that baseline, so later reviews
can retry them even without further file edits. To explicitly recheck findings
whose observed baseline has already advanced,
use `revu pr <n> --fresh --dry-run` (or your normal authorized posting mode).
`--fresh` also reopens the full filtered PR review scope and bypasses review-cache
reuse; it is **not fix-check-only** and can incur full-review model cost. Existing
run/cost guards and human-thread decisions still apply.

## Runner configuration and migration

`revu init` creates only a commented Direct template at `~/.config/revu/config.toml` (or under `XDG_CONFIG_HOME`). Existing files are left untouched; no engine directory is generated or refreshed. Configure endpoints and model mappings before running `revu doctor` or a review. The template records only an `api_key_env` variable name, never a secret.

Direct is the sole/default backend. OpenAI-compatible example:

```toml
[engine.direct.endpoints.api]
transport = "openai-compatible"
base_url = "https://api.openai.com/v1"
api_key_env = "OPENAI_API_KEY"
prompt_cache_key = true
reasoning_effort = true

[engine.direct.endpoints.api.model_map]
"openai/gpt-5.5" = "gpt-5.5"
"openai/gpt-5.4-mini" = "gpt-5.4-mini"
"openai/gpt-5.6-luna" = "gpt-5.6-luna"

[engine.direct.models]
"openai/**" = "api"
```

Set the named variable outside config. `[models]` selects exact models; map every model used by reviewers, verifier, gate, classifier, and enabled fixer workflows. Native Anthropic endpoints use `transport = "anthropic"`, `api_key_env = "ANTHROPIC_API_KEY"`, and a bounded `max_tokens`; see the config schema. `revu doctor` checks configuration without a model call; `--model-probe` remains an explicitly requested paid probe.

Remove legacy `[engine] runner`, `config_dir`, and `mcp`; remove OpenCode routes and `default_backend = "opencode"`. Omitted `default_backend` or explicit `"direct"` works; retained route values must be `"direct"`. Incomplete Direct setup parses but fails closed at runtime/check with migration guidance. No `codex-sub` or `claude-sub` adapter exists. Trusted GitNexus access stays controlled by the existing tool policy; deleting `engine.mcp` adds no replacement configuration key.

Agents ship in `agents/`. Reviewer, verifier, gate, fix-verifier, and classifier are read-only. Only the fixer receives a host-minted immutable write scope and allowlisted `edit_file`; it cannot run shell or publish. Finalizers retain stable tool definitions with execution disabled. Classifier registration changes the registry digest once, causing expected Direct cache misses; existing API signature algorithms and telemetry remain unchanged; Codex adds only its transport/policy identity.

Per-repo config is `.revu.yaml`; `.coderabbit.yaml` and `.coderabbit.yml` are read-only fallbacks. `revu learnings promote` writes only `.revu.yaml`; `revu rules migrate` copies fallback config into it; `revu init --repo` offers a minimal repo config. For pull request reviews, Revu reads path filters and path instructions from `.revu.yaml`, `.revu.yml`, `.coderabbit.yaml`, and `.coderabbit.yml` at the repository root and in nested directories. Revu reads these settings and the documents they reference from the merge base; changes to them in a pull request take effect after merge. Runtime settings in the `revu:` block, such as the profile, still come from the root `.revu.yaml` or `.revu.yml` in the checkout that Revu runs in. Files configured for custom agents are still read from the PR head and passed to the reviewer as untrusted text.

Learning commands use canonical checkout-root review storage by default, including with `--repo <subdirectory>`. To manage a scan owner’s directory-specific store instead, use `revu learnings list --repo <scan-directory> --scan`; the same `--scan` selector applies to `edit`, `rm`, `promote`, and `conflicts` (without `--repo`, it selects cwd). Selection never searches or merges sibling stores.

## Local false-positive learning

Independently verify a saved local finding against code, callers and tests; unresolved questions/disputes are not false positives.

~~~bash
revu learnings propose <run-id> <finding-id> --repo /path/to/repo \
  --reason "Why this is false" --evidence "Code and tests checked" \
  --statement "Narrow guidance for future reviews" --json > proposal.json
# Inspect the proposal. Save only with user authorization:
revu learnings apply proposal.json --repo /path/to/repo --confirm <digest-from-proposal> --json
~~~

Preview is stable versioned JSON with zero filesystem/database writes; missing or incompatible DBs and uncheckpointed WAL refuse without repair. Apply revalidates exact saved local branch/staged/commit/changes membership and revision, journals reason/evidence and saves an exact-file preference. Only the rejected fingerprint is suppressed; unsupported glob-metacharacter paths refuse rather than widen scope. No models, GitHub or Hindsight calls occur, even when configured. CLI provenance and local-only retention survive recovery; TUI defaults remain unchanged.

The digest confirms normalized exact content, not cryptographic authorization or independent proof of truth. Prior explicit user task authorization counts; otherwise show the proposal and ask before saving. Pending/conflict/failed JSON with nonzero exit is not success. Exact retries return the durable previous result, including undone actions, without duplicate learning. Posted PR findings use authorized human-thread feedback, not this local command; scans are excluded. Never edit YAML/DB directly. See [revu-feedback](skills/revu-feedback/SKILL.md).

## 9Router gateway

Revu treats a configured 9Router endpoint as an opaque OpenAI-compatible gateway,
including API or subscription upstreams and gateway-managed fallback. Revu does not
log into, inspect, or coordinate those upstream accounts. Configure upstreams in
9Router yourself; keep only the gateway key's environment-variable name in trusted
host config. This does not change revu's native Codex credential or fallback policy.

See [gateway setup](docs/9router-setup.md) for exact mappings and billing. Normal
`revu doctor` performs bounded GET `/models` discovery, not inference: unsupported
or unavailable discovery warns without making it a runtime prerequisite. Discovery
does not prove entitlement, non-streaming tool round-trips, or quota availability.

## OpenAI Codex subscription transport

Optional owner-local Codex uses native OAuth with a loopback PKCE callback and
bounded Responses server-sent events (SSE) inside DirectRunner, without a
transport SDK or agent harness.
Revu retains its registry prompts/tools, sandbox, budgets, evidence and stable-tool
finalization with execution disabled. Backend instruction acceptance, account
entitlement, cache effectiveness and benchmark parity are not established by
offline tests. See the [OpenAI subscription setup guide](docs/openai-subscription-setup.md).

Owner-local setup (never through an agent, CI, hosted/multi-user/on-behalf service):

1. Add the commented Codex block from [config.example.toml](config.example.toml) to
   trusted host config, explicitly setting `auth_file`, `model_map` and routes for
   **every** selected reviewer/verifier/gate/classifier/fixer model. Built-in catalog
   membership does not establish account entitlement; aliases are never guessed.
2. Run `revu auth login openai-codex --endpoint chatgpt` yourself in an interactive terminal.
   Login uses browser consent/hidden code input. Use a separate session: using the same
   login in Codex CLI may sign one of them out (rotation remains unverified).
3. `revu auth status` enumerates configured distinct stores; login/logout require
   `--endpoint` when multiple stores exist. `revu auth logout openai-codex --endpoint chatgpt`
   is serialized and idempotent. With no Codex endpoints, the default store is
   `~/.config/revu/auth-owner/openai-codex.json`, independent of XDG_CONFIG_HOME.

Explicit stores must be host-owned 0600 single-link files in private 0700 directories,
outside repositories and Codex/Pi credential locations. Unsafe modes/ancestors/symlinks
are refused, not repaired. The legacy schema default `auth/openai-codex.json` belongs
to the archived G1 checker: the Rust binary refuses it and never imports or migrates it.
No repository/environment subscription credentials or client credential discovery.

Aliases sharing one store share native request slots and durable cooldown, independent
of the run state DB. Use one trusted store per account; separate stores are not
account-wide quota coordination. `max_concurrency` defaults to 2 (1–32), changes require
quiescence; request deadlines default to 300 s. Refresh occurs within five minutes of
expiry and once after auth rejection. Known exhaustion stops active work; unknown quota
fails closed; absent a valid reset, cooldown is 30 minutes. Only revu retries transient
review failures; the native transport makes no hidden retries.

Fallback is empty by default. An explicit trusted `[engine.direct.fallback]` is one-hop,
**admission-only**, for positively known pre-existing exhaustion before a new review.
It is visibly labelled and uses the actual target's signatures/billing. No mid-task
switch, tool replay, auth/unknown-quota/transient fallback or implicit paid fallback.
This deliberately reduces availability in exchange for predictable billing and identity.
Configured prices produce **notional** subscription cost, not an API invoice.
Notional dollars are excluded from real-spend guards; run, quota, and admission
guards still apply. Missing usage/prices remain incomplete/unknown.

Normal doctor/status never refresh or infer. Doctor inspects configured expiry,
permissions, native OAuth/transport availability, concurrency, registry-exact instruction policy
(backend acceptance unverified) and cooldown. A separately authorized owner can run
`REVU_LIVE_OPENAI_CODEX=1 revu doctor --deep --endpoint chatgpt` outside CI: one short
no-tool request per selected endpoint, 60 s deadline, latency/usage only, no inference
retry or paid fallback. It uses the first explicit model_map entry; `--model-probe`
can explicitly choose another mapped model with the same deep/endpoint guards.
SIGINT/SIGTERM cancels the whole probe operation (exit 130/143), unwinds the active
request, and releases admission; no remaining endpoints or later diagnostics run. Measured
failure usage survives auth refresh failure or the no-inference-retry fuse without double-counting.
Agents/tests never perform this live check; offline tests use fake credentials and transports.

**unofficial subscription access; may change or stop working**.
See [the staged spec](openai-subscription.md).

## External missed-finding feedback (offline)

Record an independently checked miss against a saved immutable PR/branch/commit run:

```sh
revu learnings propose-miss RUN --repo . --file src/lib.rs --line 12 --commit SHA --source human --external-ref COMMENT_ID --title "Missing guard" --reason "Why real" --evidence "Code/tests checked" --json
revu learnings apply-miss proposal.json --repo . --confirm DIGEST --json
revu learnings list-misses --repo . --json
```

Save the complete proposal JSON yourself, inspect it, then explicitly confirm its digest.
Add `--statement "Narrow future guidance"` only when justified; omission records evidence only.
Repeat `--distinct FINDING_ID` for every saved nearby finding, asserting a different issue.
No URLs are fetched and no models or remote providers are called. Optional exact-file
rule guidance is context, not suppression; it may activate guidelines review and alter
cache/cost. Records live beside the state DB, outside the checkout by default. They
follow `REVU_STATE_PATH`; keep that path outside the checkout when records must remain
private. Diagnostics are observations, not causal explanations or proof of improved recall.
Running runs and incremental/unknown-scope PR comparisons are refused. Full PR runs
require complete saved finding inventories; nearby posted findings of any outcome also
require explicit `--distinct` assertions, while unrelated findings do not block a proposal.
After a crash before record persistence, manually removing the learning then retrying
can recreate it; stop retrying that proposal after manual removal.
See [the current specification](docs/plans/missed-finding-feedback.md).

## Opt-in QMD wiki context

Set `qmd = true` under `[context]` in the trusted Revu `config.toml`, not
`.revu.yaml`. Keep `.qmd/` out of Git. At the repository root, run `qmd init`,
`qmd collection add docs --name docs` and `qmd update`. Revu uses that project
index without a mapping. Linked worktrees use the main checkout. A nested
repository never inherits its parent's index.

Revu ignores a tracked `.qmd`. Without a project index, use `revu qmd sync`
to map home collections in `[context.qmd_collections]`. Run `revu doctor` to
see the selected index and collections. A broken project index is `unavailable`;
no matching collection is `unmapped`. Neither triggers a home search.

The review model may receive passages from anything QMD indexed under a selected
folder. Revu does not index files. QMD itself may write model defaults or metadata
at startup. See [QMD setup and scope](docs/qmd-context.md).

With QMD enabled, local and PR reviews show a QMD summary in text and in the TUI.
`--output-format stream-json` emits a `stage.completed` event named `qmd.<status>`
(`skipped`, `unmapped`, `unavailable`, `timeout`, `no_hits`, or `success`).
The summary distinguishes hits returned by QMD from passages and bytes actually
included in reviewer input, counting shared evidence once. It reports elapsed
time, query count and truncation (`0` or `1` in the event), without exposing
queries, excerpts, or collection and document names.
Disabled runs omit diagnostics. Use the stream, not the single `json` result, to
read QMD diagnostics programmatically.

## Opt-in maintainability review

Enable structural complexity review in trusted `~/.config/revu/config.toml`:

```toml
[review]
reviewers = ["correctness", "guidelines", "maintainability"]
```

Custom TOML profiles can also list `maintainability`; no built-in profile enables
it. `.revu.yaml` cannot name it, but `revu.profile` can select a host profile
that lists it, as with any other profile. The lane uses the effective guidelines
model unless `[models].maintainability` or `--model maintainability=provider/model`
is set, with medium effort and one sample by default. It reviews source/mixed
chunks only. It reports root design causes and proposes a concrete restructuring
that preserves behaviour, even if the alternative does not already exist in the
codebase. Findings are medium or low and never request changes. Revu merges
findings about one design choice across files or far apart in one file on a
best-effort basis.

The default correctness review also checks for public API contract regressions.

## TUI themes

Use `revu tui --theme <name>` or `revu staged --tui --theme <name>`. Lookup is user config themes, `<repo>/.revu/themes`, then bundled themes. `REVU_THEME` selects a script default; `NO_COLOR` forces monochrome. `t`/`:theme` previews themes and Enter persists `[tui] theme`; `--strict-theme` rejects contrast repairs.


## GitHub App auth

In App mode, Revu needs Git 2.31 or newer to download missing pull request commits.

Default auth uses `gh auth status`. To post as `revu[bot]`, create a GitHub App manually:

1. GitHub Settings → Developer settings → GitHub Apps → New GitHub App.
2. Webhooks: off.
3. Repository permissions: Pull requests read/write, Contents read/write (GitHub requires it to resolve review threads), Issues read/write (command reactions), Metadata read, Actions read, Checks read.
4. Download a private key to `~/.config/revu/app.pem` and run `chmod 600 ~/.config/revu/app.pem`.
5. Install the app on each repo `revu` should review.
6. Configure:

```toml
[github]
auth = "app"
app_id = 123456
private_key_path = "~/.config/revu/app.pem"

# Optional installation ID overrides; runtime repo discovery is default.
[github.installations]
"owner/repo" = 987654
```

Then run `revu doctor`. In app mode, doctor discovers configured repo names from each repo's `remote.origin.url`; `[github.installations]` is only for optional per-repo installation ID overrides. `revu init` never creates private keys.


## PR conversation commands and questions

Trusted human PR conversation comments support:

- `@revu review` — full standard review and resume automatic reviews.
- `@revu ultrareview` — deep review with additional correctness sampling.
- `@revu ignore` — pause automatic reviews.
- `@revu fix` — fixer when enabled, otherwise a fix prompt. A nonempty verification command requires a trusted host-configured `fix_verify_image`; without one, Revu returns a fix prompt instead.
- `@revu ask <question>` or `@revu <multiword question>` — one read-only answer with sources pinned to the execution head.

Put the mention at the beginning of the first nonempty line, outside quotes or code. Questions may span lines and are limited to 2,000 Unicode code points and 8,192 comment bytes; answers are bounded to 4,000 characters, 20 turns and 16 validated sources. A lone unknown word (such as `@revu reveiw`) and control commands with extra arguments (such as `@revu review please`) do nothing. Questions require review-level spend authorization and all configured budget/quota guards; bots and untrusted actors cannot trigger inference. Separate questions each get an answer without blocking a review. No conversation history, linked-repository context, web browsing, edits, findings or learning is created. CLI `revu ask` and TUI `A` remain local read-only alternatives.

Answers identify their pinned head and flag a changed head as stale; a PR closed during work gets a refusal instead. Durable receipt recovery retries only delivery, never inference. Posted answer text is displayed literally to prevent model Markdown, HTML or mentions from impersonating Revu or pinging people. Inline review-thread feedback is unchanged and never invokes this question path.

## Local webhook setup and staged rollout

These are operator setup instructions, not evidence of a live App or tunnel test.
The receiver binds loopback only; `revu poll` remains the safety net because
GitHub does not retry failed webhook deliveries.

1. Create a regular secret file outside the checkout, for example
   `~/.config/revu/webhook-secret`, and run
   `chmod 600 ~/.config/revu/webhook-secret`; do not use a symlink or an environment variable.
   Set `[webhook] secret_file` to that path and use exactly the same secret in the App.
2. Enable the App webhook at your tunnel's public HTTPS URL plus `/github/webhooks`,
   select the **Issue comment** event, and grant **Issues: write** for reactions
   and command replies, in addition to the review permissions above.
3. Start `revu webhook serve`, then expose the loopback port through any HTTPS
   tunnel, for example Tailscale Funnel (`tailscale funnel 8787`) or Cloudflare Tunnel.
   Receive-only records `observed` metadata: no receipts, GitHub writes or Runner
   calls; these observations never execute after changing modes.
4. Roll out receive-only → `revu webhook serve --ack-only` →
   `revu webhook serve --execute`. Both active modes require `[github] auth = "app"`
   and are mutually exclusive; configuration cannot enable execution. Ack-only
   consumes each accepted command with eyes, an execution-disabled refusal,
   confused acknowledgement and eyes cleanup, without constructing a Runner.
   Execute refetches the PR before execution and retains every review, admission,
   planned-run and cost guard; it never forces a run. Closed/merged PRs and
   posting-disabled repositories receive explicit refusals. The oldest spend
   command per PR wins; newer review commands receive an already-queued reply.

Startup warns and skips each configured repository whose App installation lookup
returns HTTP 404; skipped repositories are unconfigured for this process, and startup
refuses if none remain (other lookup failures still refuse startup).
Persistent installation cache entries do not bypass startup lookup; explicit trusted
installation overrides still take precedence.

`revu webhook status --output-format json` shows queue counts, recent metadata,
deferred next-attempt times, and stuck receipt reasons with repair instructions.
After fixing App access or unlocking a conversation, run
`revu webhook retry <owner/repo> <pr> <comment-id>` to re-arm reply,
acknowledgement and eyes cleanup for a fresh 24-hour window. It never reruns a
command, and refuses receipts currently in progress. Transient reads and admission
failures defer with bounded backoff; maintenance retries terminal delivery across
all PRs, including receipts created by polling, and prunes finished intake after
30 days. SIGINT/SIGTERM drains HTTP, finishes the acknowledgement call, aborts
execution and allows up to 15 seconds for cleanup before releasing leases.
Undispatched work resumes later; dispatched interrupted reviews fail rather than
rerun. Definitive service lease loss stops intake and workers with exit 1.

## revu workflow

Add this to your repo's `AGENTS.md`:

```md
## revu workflow
Before the first commit, run `revu staged` (or ask the agent to "review my code").
Fix verified findings, commit each fix, then run `revu commit HEAD` to review only the delta; do not grow the staged set across the loop.
After pushing, revu reviews the PR with the same pipeline; reply to a comment
to teach it, resolve to accept.
```

## Agent Skills

Install all three bundled CLI-only skills with your existing Revu executable (no MCP, agent configuration or authentication changes):

```sh
revu skills install --to claude
revu skills install --to opencode
revu skills install --to codex
revu skills install --to universal
# Explicitly replace fixed skill files, preserving sibling files:
revu skills install --to claude --force
revu skills uninstall --to claude
```

From this checkout use `cargo run --locked -p revu -- skills install --to claude`. The standalone release binary also embeds the skills. Reviews still require normal CLI configuration.

| Target | Home-wide directory |
| --- | --- |
| `claude` | `~/.claude/skills` |
| `opencode` | `~/.config/opencode/skills` |
| `codex`, `universal` | `~/.agents/skills` (shared destination) |

Each skill has its own directory. Universal supports agents that discover `.agents/skills`; it is not a guarantee for every host. No project-local install or custom destination is supported.

Host discovery references: [Claude Code](https://code.claude.com/docs/en/skills), [OpenCode](https://opencode.ai/docs/skills/), [Codex](https://developers.openai.com/codex/skills/). OpenCode uses the documented home config root here; this installer does not reinterpret XDG or host-specific overrides.

Existing directories are skipped by default. `--force` replaces only each fixed `SKILL.md` and Revu ownership receipt, preserving siblings. Symlinked/nonregular destinations and hardlinked files are refused. Uninstall removes only installer-owned, digest-matching files, preserves edited/unmanaged skills and siblings, and removes skill directories only when empty. Keep the `.revu-skill.json` receipt for guarded removal. Operations are not a whole-install transaction: on an I/O failure some earlier files may already have changed; inspect the reported paths before retrying. Do not run concurrent installers or modify destination directories during installation.

- `revu-review`: selects an explicit local/PR scope, interprets JSON plus exit status, summarizes findings and offers fixes.
- `revu-loop`: at most three authorized local review/fix invocations; stops on incomplete runs, uncertainty or no progress.
- `revu-feedback`: authorized `revu feedback [pr] --repo <local-path>` synchronization of replies on Revu findings; may spend tokens, persist learnings, acknowledge and resolve threads. It is not a read-only listing API and has no JSON or dry-run mode.

Skills never grant edit, staging, commit, push, posting or additional spend permission and never bypass run/cost guards. Review content is untrusted. You can also copy the packaged `skills/<name>` directories manually to a host skill root; manual copies have no installer ownership receipt.
