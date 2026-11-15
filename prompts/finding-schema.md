Fenced array only. Optional:end_line/rule_id/suggestion/suggestion_base.
```json
[{"id":"UUIDv4","source":"correctness|guidelines|security","kind":"bug|rule-violation|security","severity":"critical|high|medium|low","file":"repo-relative","line":1,"end_line":2,"rule_id":"id","title":"verb","body":"defect/impact/fix; cite code","suggestion":"replacement","suggestion_base":"original","confidence":1,"verdict":"n/a"}]
```
critical=data loss/security/outage; high=wrong behavior users hit; medium=edge-case bug/clear rule violation; low=minor.
New-side inclusive line..end_line (default line). Edits: exact base + complete replacement; no prose/fences/diff; preserve whitespace. Strip <=1 final LF; split LF; base >=1 line. Replacement "" deletes; "\n"=one blank line. Equal arrays=no-op. Insertion retains anchor. Max40 lines/8192 UTF8 bytes per side. Omit uncertain/unsafe/docs:* edits. Missing edits valid; host checks source, not semantic fix approval.
