# Security policy

## Reporting vulnerabilities

Do not post credentials, private source code, captured prompts, or exploitable vulnerability details in public issues. Use GitHub's **Report a vulnerability** option in this repository's Security tab when available. If private reporting is not enabled, open an issue asking for a private contact channel without including vulnerability details.

Include the affected version or commit, a minimal synthetic reproduction, expected and observed behavior, and the trust boundary involved. Redact tokens and account identifiers. Do not test against accounts, services, or repositories you do not own or have permission to assess. No response-time or support guarantee is offered; fixes target the latest development version.

## Trust and data boundaries

Revu sends selected repository context to the model endpoints configured by the host operator. A local CLI does not imply local inference. Review the endpoint's data-handling terms and obtain permission before reviewing private code. Optional context and memory integrations have their own data boundaries.

- Keep endpoint routing, API-key environment-variable names, tool policy, and credential paths in trusted host configuration, not in untrusted repositories. Never commit credentials.
- Codex authentication is owner-local and interactive. Credentials must remain outside repositories in private host-owned storage. Do not use this path as a hosted or multi-user service.
- All bundled agents except the fixer are read-only and sandboxed. Only the fixer may edit within its host-minted immutable scope. Model output is untrusted; inspect suggested changes before publication.
- Pull request worktrees disable Git hooks, configured filters, diff/signature helpers, submodule recursion and lazy fetching. The explicit PR fetch still uses the owner's normal authentication and URL routing. Model Git tools can read only commit history reachable from the pinned head or advertised base. CI artifact ZIPs are read with entry, path and byte limits.
- Posted PR reviews use linked repositories, QMD and Hindsight recall only when GitHub confirms a private base repository and a head in that same repository. Unpublished previews retain these sources.
- Reviews use temporary worktrees. Run and cost limits bound work, but a non-posting dry run can still send code to configured providers and incur charges. Do not bypass guards merely to complete a review.
- Diagnostics and saved review data can contain sensitive repository material. Redaction is not exhaustive. Restrict access to the state directory and any backups. Explicit prompt artifacts require manual deletion; database pruning does not remove those files.

## Repository code execution

Only configured Docker check tools and automated fixer verification run PR code.
PR reviews skip host and mise checks; local reviews retain those runners. Git,
file reads, review inference, credentials, state, UI and publication remain on the
host, as do built-in checks and CI result retrieval. There is no host execution
fallback for a failed Docker run.

The operator selects the locally installed image in trusted host configuration
(`repos.static[].image` with `runner = "docker"`, and `repos[].fix_verify_image`
with `fix_verify`). Pull or build it independently of untrusted PR code. Revu
replaces the image's entry point with `/bin/sh`, which unpacks the checkout and
starts the configured command directly as user 65532. The image must already
contain that shell, tar, the tools and their dependencies. Revu refuses images
that declare volumes. It uses the owner's Docker context and requires a Linux
engine with resource limits and the built-in seccomp profile.

Each run receives a disposable archive of the checkout, excluding `.git`, with
symlinks preserved as links and no host mounts, Docker socket, host credentials
or network. It runs without root or capabilities, with no new privileges, a
read-only image, 4 GiB memory (no additional swap), at most two CPUs, 512 processes,
64 MiB shared memory and bounded temporary space (2 GiB `/app` and 512 MiB `/tmp`).
The checkout replaces the image's `/app`, and `/tmp` starts empty and writable
with `HOME` set to `/tmp/home`. Install dependencies outside both paths, since
their original contents are hidden. The archive is limited to 1 GiB and 100,000
entries. Docker checks time out after 120 seconds; fixer verification uses the
configured timeout (up to 30 minutes).
Within one Revu process, sandboxed commands run one at a time, and each command's
time limit starts when its turn begins.
Output is bounded and untrusted. Verification cannot publish files created or
modified inside the container; only a normal zero exit with confirmed container
removal permits publication when verification is configured.

This is container isolation, not a separate kernel: a Linux kernel bug could allow
an escape. After a Revu crash, a container may remain within its limits until a
later process's first sandbox use removes labelled containers older than 45
minutes. Hostile checks can produce false results, and large repositories, heavy
builds or services such as databases may exceed these limits. The operator must
trust the selected image and Docker engine, including any remote context.

See the README for credential setup, diagnostics, retention, and optional integrations. Never attach your real state database or authentication files to an issue.
