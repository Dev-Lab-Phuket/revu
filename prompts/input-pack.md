# Review input pack

## Matched rules
{{matched_rules}}

## Referenced docs
{{referenced_docs}}

## Changed files
{{changed_files}}

## Tools available
{{tool_hints}}

## Tool policy
{{tool_budget}}

{{stable_boundary}}

## Effective tool budget
{{effective_tool_budget}}

## Chunk rule index
{{chunk_rule_index}}

Mode: {{mode}}
Base: {{base_sha}}
Head: {{head_sha}}
{{documentation}}{{custom_agent}}## Diff hunks in scope
{{hunks}}

{{producer_consumer_pairs}}

## Risk report
{{risk_report}}{{linked_evidence}}

## Static analysis
{{static_analysis}}

## Team decisions, do not flag
{{learnings}}

## Prior review history
{{prior_history}}

## Output contract
{{finding_schema}}

Return any role-required structural metadata before exactly one fenced ```json block containing a JSON array of findings. Correctness must emit its required lenses wrapper immediately before the fence. All other roles must emit only the fence, with no extra prose. Return [] if there are no findings.
