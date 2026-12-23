# Hindsight review memory

By default, Revu uses local file memory and sends no Hindsight requests.
To enable Hindsight review memory, set both in your host `config.toml`:

```toml
[memory]
provider = "hindsight"  # defaults to "file"

[hindsight]
enabled = true         # defaults to true
```

Selecting `file` or setting `enabled = false` turns off all Hindsight access.
Revu uses only its own review bank for the repository under review. An absent
review bank is normal and returns no hits or warning. Recall drops scores
below 0.7, including hits without a numeric score. Recalled records are
untrusted reviewer context, not rules or findings.

## Data sent to your Hindsight server

Memory requests target the repository's review bank (identified by its bank name).
If configured, the server's bearer token is sent in the authorization header.

- **Recall:** up to eight queries (500 UTF-16 units each) and a result limit.
  Queries contain selected changed file paths, matched rule IDs, bounded hunk
  snippets and, where available, declaration, symbol and flow labels.
- **Bank setup:** the bank name, fixed mission ("Store revu review outcomes for
  this repository.") and fixed skepticism, literalism and empathy values (1).
- **Verified fixes and authorized feedback:** outcome, file and line, rule ID
  (or finding kind), finding title (200 UTF-16 units), optional durable
  instruction (300) and classification note (400), followed by the explanation
  (800). The explanation can quote short pieces of reviewed code. Recognizable
  secrets are redacted before truncation; file and rule are bounded to 100 units
  each. The request also contains outcome, file and rule tags, a deterministic
  operation ID and `sync: true`. A verified fix has no note or instruction.
- **TUI outcome records:** the existing format retains the outcome, file and
  line, rule (or kind), title and body, plus action, run, target fingerprint,
  author, apply/undo phase and retention version in the record and tags.
  The record is still capped at 2000 UTF-16 units.

Saved fix and feedback records never include suggested patches, generated agent
prompts, verifier reasoning, raw replies, acknowledgements or thread transcripts.
Revu does not upload diffs or source files as separate payloads, local learning
stores, developer bank contents or model credentials. Set `memory.provider = "file"`
or `hindsight.enabled = false` to turn Hindsight off entirely.

## Run diagnostics

`revu runs inspect <run-id>` adds a `memory_diagnostics` object to the existing
schema-1 JSON. It reads the selected run's local checkpoints, even when the event
listing is capped. No Hindsight request is made by inspection, and
`--include-output` is not required for these counts.

| Field | What it counts |
| --- | --- |
| `recall.selected_queries` | Distinct queries selected for recall (at most eight), before requests are sent. |
| `recall.review` | `attempted_requests` counts dispatch attempts, not selections or requests that never reached dispatch. `returned_hits` counts result rows in recognizable successful responses before parsing or ranking (a missing bank counts as zero); it can count the same memory more than once. `usable_hits` counts hits remaining after validation, ranking, score filtering, caps, and current TUI filtering, before prompt rendering. |
| `reviewer` | `fresh_submissions` counts initial reviewer submissions with evidence of dispatch. `rendered_hits.review` counts the memories included in those submissions, not unique memories across the run. Cache reuse, pre-dispatch failures, and repair attempts do not contribute. Initial attempts with uncertain dispatch are reported separately as `uncertain_submissions`; their rendered hits are not added. |
| `retention` | Late PR outcome-delivery counts: `attempted`, `retained`, `failed`, `uncertain`, and `skipped`. An uncertain delivery is not a confirmed write or evidence that a retry is safe. Delivery is best effort: outcomes left over from a failed, partial or interrupted run are not queued for a later one. Standalone feedback reports its own retention counts; they are not added to a PR review's inspection. |

`0` means a recorded count of zero; `null` means not observed or unavailable.
Legacy, disabled, or skipped runs may lack checkpoints, as can interrupted runs.
Absent counts are not evidence that a query returned no hits. Partial runs can
have counts for only some stages; recorded totals cover only observed
work and do not prove every selected query was attempted. Corrupt checkpoints
are not reconstructed. Counts saturate at 1,000,000 and are not evidence of model
coverage, finding quality, or whether a reviewer acted on a memory.

The diagnostics store only bounded numbers under fixed field labels. They do
not store or display content, queries, bank names, checkout paths,
credentials, or memory or receipt identifiers. Checkpoints are not emitted in
review NDJSON, replayed, or displayed in the inspection lifecycle listing, and
they do not consume public event sequence numbers. These guarantees
apply to diagnostics, not to the data sent to Hindsight for recall or retention,
or to other inspection sections such as explicitly requested retained responses.
