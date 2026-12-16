use rusqlite::params;

use crate::input::{
    recorded_input::{RecordedRunInput, parse_recorded_run_input, recorded_run_input_digest},
    rerun::{RerunManifestV2, RerunManifestV3, reconstruct_inline_chunk, rerun_manifest_v3_digest},
};
use crate::output::protocol::{EventKind, valid_run_id};
use crate::state::db::{events::OutputEventPage, transactions::RunRecord};

use super::*;

pub(super) struct Facts {
    pub run: Value,
    pub snapshot: Value,
    pub overlaps: Vec<Value>,
    pub diagnosis: Value,
}

pub(super) fn facts(
    db: &StateDb,
    repo: &str,
    repo_key: &str,
    run_id: &str,
    commit: &str,
    location: MissLocation<'_>,
) -> Result<Facts, LearningError> {
    location.validate()?;
    if !valid_run_id(run_id) || !snapshot::sha(commit) {
        return Err(invalid("invalid run id or immutable head"));
    }
    let run = db
        .get_run(run_id)
        .map_err(invalid)?
        .filter(|run| run.repo == repo_key)
        .ok_or_else(|| invalid("saved run repository mismatch or unavailable"))?;
    if !matches!(run.mode.as_str(), "pr" | "branch" | "commit") {
        return Err(invalid(
            "misses require an immutable PR, branch or commit run",
        ));
    }
    if run.status == "running" {
        return Err(invalid("running runs cannot accept missed findings"));
    }
    let mut cursor = 0;
    let mut event_bytes = 0usize;
    let mut events = Vec::new();
    loop {
        let page = db
            .list_output_events(
                run_id,
                OutputEventPage {
                    after: Some(cursor as f64),
                    limit: Some(1000.0),
                },
            )
            .map_err(invalid)?;
        if page.is_empty() {
            break;
        }
        if events.len() + page.len() > 10_000 {
            return Err(invalid("saved events capped"));
        }
        for row in page {
            if row.sequence != cursor + 1 || row.event.run_id() != run_id {
                return Err(invalid(
                    "incomplete saved final finding inventory; matching terminal run/count required",
                ));
            }
            row.event.validate().map_err(invalid)?;
            cursor = row.sequence;
            let encoded = row.event.to_json();
            event_bytes = event_bytes.saturating_add(encoded.len());
            if encoded.len() > crate::output::protocol::MAX_OUTPUT_EVENT_BYTES
                || event_bytes > 64 * 1024 * 1024
            {
                return Err(invalid("saved events capped"));
            }
            if matches!(
                row.event.kind(),
                EventKind::RunStarted
                    | EventKind::RunCompleted
                    | EventKind::RunFailed
                    | EventKind::FindingAdded
                    | EventKind::TaskCompleted
            ) {
                events.push((
                    row.event.kind(),
                    serde_json::from_str::<Value>(&encoded).map_err(invalid)?,
                ));
            } else {
                events.push((row.event.kind(), Value::Null));
            }
        }
    }
    let Some((EventKind::RunStarted, start)) = events.first() else {
        return Err(invalid(if events.is_empty() {
            "saved events unavailable"
        } else {
            "saved immutable head mismatch"
        }));
    };
    if start["head_sha"] != commit
        || events
            .iter()
            .filter(|(kind, _)| *kind == EventKind::RunStarted)
            .count()
            != 1
    {
        return Err(invalid("saved immutable head mismatch"));
    }
    let mode = start["mode"].as_str().unwrap_or_default();
    if start["repo"] != repo_key
        || !(mode == run.mode || (mode == "commit" && run.mode == "branch"))
    {
        return Err(invalid("saved run identity mismatch"));
    }
    if mode == "pr" && start["scope"] != "full" {
        return Err(invalid(
            "incomplete incremental PR comparison; use a saved full PR run",
        ));
    }
    let emitted: Vec<_> = events
        .iter()
        .filter(|(kind, _)| *kind == EventKind::FindingAdded)
        .map(|(_, event)| &event["finding"])
        .collect();
    let incomplete = || {
        invalid("incomplete saved final finding inventory; matching terminal run/count required")
    };
    let Some((EventKind::RunCompleted, terminal)) = events.last() else {
        return Err(incomplete());
    };
    if !matches!(run.status.as_str(), "completed" | "partial")
        || terminal["status"].as_str().unwrap_or("completed") != run.status
        || events
            .iter()
            .filter(|(kind, _)| matches!(kind, EventKind::RunCompleted | EventKind::RunFailed))
            .count()
            != 1
        || run.metrics.findings_n.map(|n| n as u64) != Some(emitted.len() as u64)
        || natural(&terminal["stats"]["findings_n"]) != Some(emitted.len() as u64)
    {
        return Err(incomplete());
    }
    let overlaps = overlaps(db, &run, &emitted, location)?;
    let tasks = events
        .iter()
        .filter(|(kind, event)| {
            *kind == EventKind::TaskCompleted && event["reviewer"] != "verifier"
        })
        .map(|(_, event)| event);
    let diagnosis = diagnosis(db, repo, &run, start, tasks.collect(), location)?;
    Ok(Facts {
        run: json!({"mode": mode, "pr": run.pr, "head_sha": commit, "status": run.status}),
        snapshot: snapshot::read(repo, commit, location)?,
        overlaps,
        diagnosis,
    })
}

fn natural(value: &Value) -> Option<u64> {
    let n = value.as_f64()?;
    ((0.0..=9_007_199_254_740_991.0).contains(&n) && n.fract() == 0.0).then_some(n as u64)
}

fn identity(value: &Value) -> Result<&str, LearningError> {
    value
        .as_str()
        .filter(|id| {
            !id.is_empty()
                && id.trim() == *id
                && id.encode_utf16().count() <= 200
                && !id.chars().any(char::is_control)
        })
        .ok_or_else(|| invalid("invalid saved finding identity"))
}

fn overlaps(
    db: &StateDb,
    run: &RunRecord,
    emitted: &[&Value],
    location: MissLocation<'_>,
) -> Result<Vec<Value>, LearningError> {
    let mut ids = BTreeSet::new();
    let mut by_fingerprint = BTreeMap::new();
    let mut result = BTreeMap::new();
    let first = location.line.saturating_sub(3);
    let last = location.end() + 3;
    for finding in emitted {
        let id = identity(&finding["id"])?;
        let fingerprint = identity(&finding["fingerprint"])?;
        let file = identity(&finding["file"])?;
        let line = natural(&finding["line"])
            .filter(|line| *line > 0)
            .ok_or_else(|| invalid("invalid saved finding range"))?;
        let end_line = finding
            .get("end_line")
            .map(|n| {
                natural(n)
                    .filter(|end| *end >= line)
                    .ok_or_else(|| invalid("invalid saved finding range"))
            })
            .transpose()?;
        let loc = MissLocation {
            file,
            line,
            end_line,
        };
        if !ids.insert(id) || by_fingerprint.insert(fingerprint, (id, loc)).is_some() {
            return Err(invalid("ambiguous saved finding identities"));
        }
        if file == location.file && line <= last && loc.end() >= first {
            result.insert(fingerprint.to_owned(), json!({"id": id, "fingerprint": fingerprint, "emitted": loc.json(), "posted": null}));
        }
    }
    if let Some(pr) = run.pr.filter(|_| run.mode == "pr") {
        let mut query = db.connection().prepare(
            "SELECT fingerprint, file, line, current_path, current_line, CASE outcome WHEN 'resolved' THEN 'fixed' ELSE outcome END\n             FROM findings WHERE repo = ?1 AND pr = ?2 AND comment_id IS NOT NULL\n             AND ((file = ?3 AND line BETWEEN ?4 AND ?5) OR (current_path = ?3 AND current_line BETWEEN ?4 AND ?5))\n             ORDER BY fingerprint LIMIT 1001"
        ).map_err(invalid)?;
        let rows = query.query_map(params![run.repo.to_lowercase(), pr, location.file, first, last], |row| {
            Ok((row.get::<_, String>(0)?, json!({
                "file": row.get::<_, String>(1)?, "line": row.get::<_, i64>(2)?,
                "current_path": row.get::<_, Option<String>>(3)?, "current_line": row.get::<_, Option<i64>>(4)?,
                "outcome": row.get::<_, Option<String>>(5)?,
            })))
        }).map_err(invalid)?;
        for row in rows {
            let (fingerprint, posted) = row.map_err(invalid)?;
            if let Some(entry) = result.get_mut(&fingerprint) {
                entry["posted"] = posted;
            } else {
                let emitted = by_fingerprint.get(fingerprint.as_str());
                let id = emitted.map_or(fingerprint.as_str(), |(id, _)| *id);
                result.insert(fingerprint.clone(), json!({"id": id, "fingerprint": fingerprint, "emitted": emitted.map(|(_, loc)| loc.json()), "posted": posted}));
            }
        }
    }
    let mut values: Vec<_> = result.into_values().collect();
    values.sort_unstable_by(|a, b| a["id"].as_str().cmp(&b["id"].as_str()));
    if values.len() > 1000 || values.windows(2).any(|pair| pair[0]["id"] == pair[1]["id"]) {
        return Err(invalid("ambiguous saved findings"));
    }
    Ok(values)
}

fn diagnosis(
    db: &StateDb,
    repo: &str,
    run: &RunRecord,
    start: &Value,
    tasks: Vec<&Value>,
    location: MissLocation<'_>,
) -> Result<Value, LearningError> {
    let refs = start["rerun"]["chunks"]
        .as_array()
        .map_or(&[][..], Vec::as_slice);
    let mut complete = !refs.is_empty();
    let mut recorded = BTreeSet::new();
    let mut matching = BTreeSet::new();
    let mut in_diff = false;
    let mut inputs: BTreeMap<String, Option<RecordedRunInput>> = BTreeMap::new();
    for entry in refs {
        let chunk = match natural(&entry["version"]) {
            Some(3) => (|| {
                let entry: RerunManifestV3 = serde_json::from_value(entry.clone()).ok()?;
                if entry.digest != rerun_manifest_v3_digest(&entry.input_ref, &entry.chunk_id) {
                    return None;
                }
                let input = inputs
                    .entry(entry.input_ref.clone())
                    .or_insert_with(|| {
                        let payload = db
                            .get_run_input_payload(&run.id, &run.repo, &entry.input_ref)
                            .ok()??;
                        let input = parse_recorded_run_input(payload.as_bytes()).ok()?;
                        (input.repo == run.repo
                            && recorded_run_input_digest(&input).ok()? == entry.input_ref)
                            .then_some(input)
                    })
                    .as_ref()?;
                let chunk = input
                    .chunks
                    .iter()
                    .find(|chunk| chunk.chunk.id == entry.chunk_id)?;
                Some((
                    chunk.chunk.id.clone(),
                    chunk.chunk.files.clone(),
                    chunk.source.hunks.clone(),
                ))
            })(),
            Some(2) => (|| {
                let entry: RerunManifestV2 = serde_json::from_value(entry.clone()).ok()?;
                reconstruct_inline_chunk(&entry, repo).ok()?;
                Some((entry.chunk.id, entry.chunk.files, entry.source.hunks))
            })(),
            _ => None,
        };
        let Some((id, files, hunks)) = chunk else {
            complete = false;
            continue;
        };
        if files.iter().any(|file| file == location.file) {
            matching.insert(id.clone());
        }
        recorded.insert(id);
        in_diff |= hunks.iter().any(|h| {
            h.file == location.file
                && location.line >= h.new_start
                && location.end() < h.new_start.saturating_add(h.new_lines)
        });
    }
    if complete && !matching.is_empty() && !in_diff {
        return Err(invalid("location is not in the recorded new-side diff"));
    }
    let membership = if !matching.is_empty() {
        "yes"
    } else if complete {
        "no"
    } else {
        "unknown"
    };
    let total = run.metrics.tasks_total.unwrap_or(0) as u64;
    let mut task_ids = BTreeSet::new();
    let mut completed = BTreeSet::new();
    let known = complete
        && total > 0
        && total == tasks.len() as u64
        && tasks.iter().all(|task| {
            task["task_id"]
                .as_str()
                .is_some_and(|id| !id.is_empty() && task_ids.insert(id))
                && task["chunk_id"]
                    .as_str()
                    .is_some_and(|id| recorded.contains(id))
                && matches!(
                    task["kind"].as_str(),
                    Some("ordinary" | "body" | "file-level")
                )
                && natural(&task["completed"])
                    .is_some_and(|n| (1..=total).contains(&n) && completed.insert(n))
                && natural(&task["total"]) == Some(total)
        });
    let selected: Vec<_> = tasks
        .into_iter()
        .filter(|task| {
            task["chunk_id"]
                .as_str()
                .is_some_and(|id| matching.contains(id))
        })
        .collect();
    let known = known && !selected.is_empty();
    let count = |flag: &str| known.then(|| selected.iter().filter(|t| t[flag] == true).count());
    let failures = count("failed");
    let mut candidates = None;
    let mut mentions = None;
    if known
        && let Ok(rows) = db.list_reviewer_outputs(&run.id)
        && rows.len() <= 1000
    {
        let selected_ids: BTreeSet<_> = selected
            .iter()
            .filter_map(|task| task["task_id"].as_str())
            .collect();
        let outputs: Vec<_> = rows
            .iter()
            .filter(|row| selected_ids.contains(row.task_id.as_str()))
            .collect();
        if outputs.len() == selected.len() && outputs.iter().all(|row| !row.truncated) {
            candidates = outputs.iter().try_fold(0_i64, |sum, row| {
                sum.checked_add(row.candidate_count.filter(|n| *n >= 0)?)
            });
            mentions = Some(outputs.iter().any(|row| row.text.contains(location.file)));
        }
    }
    let indicator = if membership == "no" {
        "out-of-scope"
    } else if run.status != "completed" {
        "incomplete-run"
    } else if failures.is_some_and(|n| n > 0) {
        "task-failure"
    } else if mentions == Some(true) {
        "mentioned-in-output-not-final"
    } else if candidates == Some(0) {
        "no-recorded-candidate"
    } else {
        "unknown"
    };
    Ok(json!({
        "indicator": indicator, "in_recorded_scope": membership, "cost_complete": run.metrics.cost_complete == Some(true),
        "matching_task_failures": failures, "timed_out": count("timed_out"), "capped": count("finalized_after_cap"),
        "skipped": null, "retained_candidates": candidates, "output_mentions_path": mentions,
        "limitations": "Recorded observations only, not causal diagnosis or equivalence proof. Operator asserts distinctness using supplied evidence. Out-of-scope means absent from retained chunks, not proof of absence from the original unfiltered diff. Missing, corrupt, capped or expired metadata is unknown. Per-chunk skipped counts are unavailable. Candidate counts cover matching retained tasks, not candidate equivalence; a path mention proves neither coverage nor a missed final finding. External source text is an operator assertion, never trusted bot instructions."
    }))
}
