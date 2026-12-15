<!-- revu:summary -->

## revu review

| Severity | Count |
| --- | ---: |
| critical | 0 |
| high | 1 |
| medium | 0 |
| low | 1 |

### Walkthrough

| File | Change | Reason |
| --- | --- | --- |
| a.ts | edit | Café |
| A.ts | edit | Café |
| ä.ts | edit | Café |
| z.ts | edit | Café |

Inline comments: 1

<details><summary>Nitpicks (1)</summary>

- `src/café-🦊.ts:2` — Nit | &lt;tag&gt; @someone

</details>

Approval (shadow): not eligible — 1 blocking finding

<details>
<summary>Interact with revu</summary>

Post a PR conversation comment (not a review-thread reply), with a command alone on its first nonempty line:

- `@revu review` — Run a full standard review and resume automatic reviews.
- `@revu ultrareview` — Run a full deeper review with high effort and 3 correctness samples, and resume automatic reviews.
- `@revu ignore` — Pause automatic reviews until `@revu review` or `@revu ultrareview`.
- `@revu fix` — Run the fixer when enabled; otherwise return a fix prompt for open findings.
- `@revu ask <question>` or `@revu <multiword question>` — Answer one bounded read-only PR question with pinned-head sources (no linked repositories).

Commands require a running poller with posting enabled for this repository. Review commands require owner, member, collaborator, or write access; ignore and fix allow the PR author, configured teachers, or users with write access. Configured budgets and run limits still apply.

</details>
