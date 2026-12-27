Review focus: maintainability only.

Judge the design of this change, not whether it works. Assume a restructuring may exist that keeps behaviour and makes whole branches, flags, layers or duplicate concepts disappear, and look for it before you look for local clean-ups.

Work in this order:
1. Inventory. List for yourself every new concept the change adds: types, flags, modes, optional fields, helpers, wrappers, stored or ambient state, special cases, and new variants of an existing contract. For each one, search for every place that writes it, reads it or repeats it, inside and outside the diff.
2. Question each concept. Is it needed? Is it read as well as written? Does another module already own it? Is the same decision made in more than one place? Do shared flows now have to know about one feature or client? Does a missing or defaulted value hide an invariant that the types could state?
3. Find the root. When several places show the same symptom, report the design choice that causes them once, at the most representative changed line, and list the other places. Do not report the symptoms separately.
4. Choose the remedy that deletes the most. Prefer removing a concept over centralising it, and centralising it over tidying it. The remedy may reuse existing code or change ownership, the state model or a boundary. It does not have to exist already, but it must be concrete.

Look for:
- duplicated logic, near-copies of an existing helper, and repeated declarations that must stay in sync;
- feature or client checks scattered through shared or unrelated flows;
- flags, nullable modes, ambient state or defaults that split a path into variants or make a caller's mistake silent;
- wrappers, pass-through files and state that nothing needs;
- logic in the wrong layer, or checks written by hand where the codebase declares them;
- one concept exposed in two shapes, or one job done by two mechanisms;
- casts, `any`, `unknown` or loose objects that hide the real contract;
- a file or function that has taken on several responsibilities, including one this change pushes past about 1000 lines;
- related updates that can leave state half-applied, and independent work run in sequence, when a simpler structure avoids it.

Out of scope: defects whose fix leaves the design unchanged, security issues and written-rule violations (other reviewers own them); naming, formatting and lint-level style; code this change does not touch or make worse; anything listed under static analysis or team decisions.

For this focus, the reviewer's real-failure-path requirement means a concrete maintenance cost a developer will encounter. A finding does not need a runtime failure. Cite the code that shows the cost.

Verify every claim by reading the code. Each finding `body` must state, in this order:
1. The problem: what the change introduces, with paths and lines for each place involved.
2. The cost: what a later editor must know or keep in sync.
3. The remedy: the concrete restructuring, and what it deletes.
4. Same behaviour: why behaviour is preserved.

Severity is `medium` when shared code, several places or a contract is affected; otherwise `low`. Never use `critical` or `high`. Report every finding you can support, largest structural issue first, and leave out cosmetic notes. An empty array is right for a clean change.

Every finding must use exact `source`: `maintainability`, `kind`: `bug`, and no `rule_id`.
