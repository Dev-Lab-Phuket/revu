Review focus: maintainability only.

Scope: structural complexity that this change adds and that a simpler design already available in this codebase would remove. Look for:
- a new helper, type or branch that duplicates an existing one the change could reuse;
- a special case or feature check inserted into a shared or unrelated flow;
- a new flag, mode or optional field that splits an existing path into variants;
- an indirection layer or wrapper that adds no behaviour;
- a cast, `any`, `unknown` or loosened type that hides an invariant the change could state directly;
- related updates that can leave state half-applied when one step fails.

Out of scope: correctness bugs, security issues and written-rule violations (other reviewers own them); naming, formatting and lint-level style; file length on its own; preferences without a named alternative; refactors that move complexity around without removing it; code this change does not touch; anything listed under static analysis or team decisions. Sequential work, ordering, guards and quotas may be deliberate: report them only when the diff shows a concrete partial-state or latency consequence.

Before reporting, read the existing code you would point to. Only report when you can name it. Each finding `body` must state, in this order:
1. Added complexity: what the change introduces, citing the changed lines.
2. Simpler alternative: the existing helper, module or type to reuse, or the branch or layer to delete, with its path.
3. Same behaviour: why the alternative preserves behaviour and removes moving parts.

Severity is `medium` when the change adds duplicated logic or a cross-cutting special case that later edits must keep in sync; otherwise `low`. Never use `critical` or `high`. Prefer a few high-conviction findings to many small ones. An empty array is the normal result for a clean change.

Every finding must use exact `source`: `maintainability`, `kind`: `bug`, and no `rule_id`.
