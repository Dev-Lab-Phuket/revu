# Hindsight run diagnostics

`revu runs inspect <run-id>` adds a `memory_diagnostics` object to the existing
schema-1 JSON. It reads the selected run's local checkpoints, even when the event
listing is capped. No Hindsight request is made by inspection, and
`--include-output` is not required for these counts.

| Field | What it counts |
| --- | --- |
| `recall.selected_queries` | Distinct queries selected for recall (at most eight), before requests fan out by source. |
| `recall.review`, `recall.developer` | Per source: `attempted_requests` counts dispatch attempts, not selections or requests that never reached dispatch. `returned_hits` counts result rows in recognizable successful responses before parsing or ranking; it can count the same memory more than once. `usable_hits` counts hits remaining after validation, ranking, caps, and current TUI filtering, before prompt rendering. |
| `reviewer` | `fresh_submissions` counts initial reviewer submissions with evidence of dispatch. `rendered_hits` counts the memories included in those submissions by source, not unique memories across the run. Cache reuse, pre-dispatch failures, and repair attempts do not contribute. Initial attempts with uncertain dispatch are reported separately as `uncertain_submissions`; their rendered hits are not added. |
| `retention` | Late PR outcome-delivery counts: `attempted`, `retained`, `failed`, `uncertain`, and `skipped`. An uncertain delivery is not a confirmed write or evidence that a retry is safe. Delivery is best effort: outcomes left over from a failed, partial or interrupted run are not queued for a later one. Standalone feedback reports its own retention counts; they are not added to a PR review's inspection. |

`0` means a recorded count of zero; `null` means not observed or unavailable.
Legacy, disabled, or skipped runs may lack checkpoints, as can interrupted runs.
An absent source is not evidence that a query returned no hits. Partial runs can
have counts for only some sources or stages; recorded totals cover only observed
work and do not prove every selected query was attempted. Corrupt checkpoints
are not reconstructed. Counts saturate at 1,000,000 and are not evidence of model
coverage, finding quality, or whether a reviewer acted on a memory.

The new diagnostics store only bounded numbers under fixed field and source
labels. They do not store or display content, queries, bank names, checkout paths,
credentials, or memory or receipt identifiers. Checkpoints are not emitted in
review NDJSON, replayed, or displayed in the inspection lifecycle listing, and
they do not consume public event sequence numbers. These guarantees
apply to diagnostics, not to the data sent to Hindsight for recall or retention,
or to other inspection sections such as explicitly requested retained responses.
