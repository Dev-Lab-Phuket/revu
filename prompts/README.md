# prompts/

Runtime prompt fragments assembled by `revu` into the user message. Agent
system prompts live in `agents/*/prompt.md` (loaded by the bundled agent registry).

| file | used by | purpose |
|---|---|---|
| `input-pack.md` | all reviewers | section order and headings for the assembled message (DESIGN stage 3) |
| `finding-schema.md` | reviewers | JSON contract for `Finding` output |
| `verify-batch.md` | verifier | wraps up to 5 findings per call (DESIGN stage 4) |
| `classify-reply.md` | classifier | thread reply → outcome (DESIGN stage 8) |
| `extract-learning.md` | classifier | rejected/instruction thread → Learning record |

All stubs. Keep them as markdown, load at runtime, never inline in TS.

Convention files may use `<!-- review-exclude:start -->...<!-- review-exclude:end -->` to keep implementation-agent instructions out of extracted review conventions. The marked text remains available to implementation agents reading the source, but is not a reviewer rule source.
