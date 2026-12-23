# Security policy

## Reporting vulnerabilities

Do not post credentials, private source code, captured prompts, or exploitable vulnerability details in public issues. Use GitHub's **Report a vulnerability** option in this repository's Security tab when available. If private reporting is not enabled, open an issue asking for a private contact channel without including vulnerability details.

Include the affected version or commit, a minimal synthetic reproduction, expected and observed behavior, and the trust boundary involved. Redact tokens and account identifiers. Do not test against accounts, services, or repositories you do not own or have permission to assess. No response-time or support guarantee is offered; fixes target the latest development version.

## Trust and data boundaries

Revu sends selected repository context to the model endpoints configured by the host operator. A local CLI does not imply local inference. Review the endpoint's data-handling terms and obtain permission before reviewing private code. Optional context and memory integrations have their own data boundaries.

- Keep endpoint routing, API-key environment-variable names, tool policy, and credential paths in trusted host configuration, not in untrusted repositories. Never commit credentials.
- Codex authentication is owner-local and interactive. Credentials must remain outside repositories in private host-owned storage. Do not use this path as a hosted or multi-user service.
- All bundled agents except the fixer are read-only and sandboxed. Only the fixer may edit within its host-minted immutable scope. Model output is untrusted; inspect suggested changes before publication.
- Pull request worktrees disable Git hooks, configured filters, diff/signature helpers, submodule recursion and lazy fetching. The explicit PR fetch still uses the owner's normal authentication and URL routing. Model Git tools can read only commit history reachable from the pinned head or advertised base. CI artifact ZIPs are read with entry, path and byte limits; local checks are not executed on PRs.
- Posted PR reviews use linked repositories, QMD and Hindsight recall only when GitHub confirms a private base repository and a head in that same repository. Unpublished previews retain these sources. Configured fixer verification commands are refused until a sandbox exists; Revu returns a fix prompt instead.
- Reviews use temporary worktrees. Run and cost limits bound work, but a non-posting dry run can still send code to configured providers and incur charges. Do not bypass guards merely to complete a review.
- Diagnostics and saved review data can contain sensitive repository material. Redaction is not exhaustive. Restrict access to the state directory and any backups. Explicit prompt artifacts require manual deletion; database pruning does not remove those files.

See the README for credential setup, diagnostics, retention, and optional integrations. Never attach your real state database or authentication files to an issue.
