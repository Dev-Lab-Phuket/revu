# Verify fixes

Repo: {{repo}}
Old: {{old_sha}}
New: {{new_sha}}

## Candidates
{{candidates_json}}

## Documentation inventory
{{documentation_json}}

For every candidate, decide whether original issue is fixed, still present, moved, or unsure. Ground each status and reason in that candidate's old and new excerpts only; return unsure when available repository evidence cannot support a conclusion, including when external documentation would be needed. Never invent affirmative external support. For external support, use only the exact linked host evidence shown in the documentation inventory and reference every supplied claim/evidence ID. Return exactly one fenced JSON array. Each item must include exact input "id", "status", "line", "reason", "reason_source", "evidence_claims", and one documentation entry per exact candidate_id/group_id with each supplied claim assessed as affirmative, negative, or unknown. Negative/unknown assessments must omit evidence. Unavailable documentation must be assessed unknown. Cover each input id exactly once.
