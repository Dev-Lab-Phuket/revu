use std::collections::{HashMap, HashSet};

use chrono::{DateTime, NaiveDate, SecondsFormat, Utc};
use icu_collator::Collator;
use revu_core::{control::has_ascii_control, state::normalize_repo};
use rusqlite::{OptionalExtension, Row, params};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::StateDb;
pub use crate::runner::decision_types::{DecisionMode, DecisionQuestionId};

#[derive(Debug, thiserror::Error)]
pub enum DecisionError {
    #[error("{0}")]
    Invalid(String),
    #[error(transparent)]
    Identity(#[from] revu_core::state::IdentityError),
    #[error(transparent)]
    Sqlite(#[from] rusqlite::Error),
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct DecisionInput {
    pub run_id: Option<String>,
    pub repo: String,
    pub question: DecisionQuestionId,
    pub subject_key: String,
    pub state_digest: String,
    pub state_json: String,
    pub probs_json: Option<String>,
    pub model: String,
    pub mode: DecisionMode,
    #[serde(default)]
    pub used: bool,
    pub latency_ms: Option<f64>,
    pub input_tokens: Option<f64>,
    pub truncated: Option<bool>,
    pub created_at: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct DecisionRow {
    pub id: String,
    #[serde(flatten)]
    pub input: DecisionInput,
    pub label: Option<String>,
    pub label_source: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct DecisionAccounting {
    pub question: DecisionQuestionId,
    pub calls: u64,
    pub used: u64,
    pub used_fraction: Option<f64>,
    pub median_latency_ms: Option<f64>,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "snake_case")]
pub enum DecisionLabelSource {
    Teacher,
    Human,
    Golden,
}

impl DecisionLabelSource {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Teacher => "teacher",
            Self::Human => "human",
            Self::Golden => "golden",
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub struct ResolvedDecisionExport {
    pub state: String,
    pub label: String,
    pub label_source: DecisionLabelSource,
    pub created_at: String,
    pub id: String,
}

impl StateDb {
    pub fn list_resolved_decision_export(
        &self,
        question: Option<DecisionQuestionId>,
        since: Option<&str>,
    ) -> Result<Vec<ResolvedDecisionExport>, DecisionError> {
        let rows = self.decision_rows(
            "used = 0 AND (label_source IS NULL OR label_source != 'decision')",
            question,
            since,
        )?;
        let mut selected = HashMap::new();
        for (index, row) in rows.into_iter().enumerate() {
            if serde_json::from_str::<serde::de::IgnoredAny>(&row.input.state_json).is_err() {
                continue;
            }
            let Some((label, label_source)) = self.resolve_decision_label(&row)? else {
                continue;
            };
            let DecisionInput {
                repo,
                question,
                subject_key,
                state_digest,
                state_json,
                created_at,
                ..
            } = row.input;
            let key = (repo, question, subject_key, state_digest);
            let resolved = ResolvedDecisionExport {
                state: state_json,
                label,
                label_source,
                created_at,
                id: row.id,
            };
            match selected.entry(key) {
                std::collections::hash_map::Entry::Vacant(entry) => {
                    entry.insert((index, resolved));
                }
                std::collections::hash_map::Entry::Occupied(mut entry) => {
                    let (first, prior) = entry.get();
                    if resolved
                        .label_source
                        .cmp(&prior.label_source)
                        .then_with(|| {
                            resolved
                                .created_at
                                .encode_utf16()
                                .cmp(prior.created_at.encode_utf16())
                        })
                        .then_with(|| resolved.id.encode_utf16().cmp(prior.id.encode_utf16()))
                        .is_gt()
                    {
                        entry.insert((*first, resolved));
                    }
                }
            }
        }
        let mut rows: Vec<_> = selected.into_values().collect();
        let collator = Collator::try_new(Default::default(), Default::default())
            .expect("compiled root collation");
        // The reference's stable sort retains Map insertion order on collation ties.
        rows.sort_unstable_by(|(i, a), (j, b)| {
            collator
                .compare(&a.created_at, &b.created_at)
                .then_with(|| collator.compare(&a.id, &b.id))
                .then_with(|| i.cmp(j))
        });
        Ok(rows.into_iter().map(|(_, row)| row).collect())
    }

    fn resolve_decision_label(
        &self,
        row: &DecisionRow,
    ) -> Result<Option<(String, DecisionLabelSource)>, DecisionError> {
        use DecisionLabelSource::{Golden, Human, Teacher};
        if row.input.question == DecisionQuestionId::Gate && self.golden_gate_label(&row.input)? {
            return Ok(Some(("full".into(), Golden)));
        }
        if let Some(label) = self.human_decision_label(&row.input)? {
            return Ok(Some((label, Human)));
        }
        Ok(row
            .label
            .as_deref()
            .filter(|label| valid_label(row.input.question, label))
            .filter(|_| machine_source(row.input.question, row.label_source.as_deref()))
            .map(|label| (label.to_owned(), Teacher)))
    }

    fn golden_gate_label(&self, input: &DecisionInput) -> Result<bool, DecisionError> {
        let Some(run_id) = input.run_id.as_deref().filter(|id| !id.is_empty()) else {
            return Ok(false);
        };
        let snapshot = self
            .conn
            .query_row(
                "SELECT payload_json FROM benchmark_snapshots WHERE run_id = ?",
                [run_id],
                |row| row.get::<_, String>(0),
            )
            .optional()?;
        Ok(snapshot
            .as_deref()
            .is_some_and(|json| golden_has_real(json, run_id, &input.subject_key)))
    }

    fn human_decision_label(&self, input: &DecisionInput) -> Result<Option<String>, DecisionError> {
        use DecisionQuestionId::{Gate, Reply, SecondSample};
        if input.question == SecondSample {
            return Ok(None);
        }
        if input.question == Reply {
            let mut parts = input.subject_key.split('#');
            let (Some(repo), Some(number), Some(thread), Some(fp)) =
                (parts.next(), parts.next(), parts.next(), parts.next())
            else {
                return Ok(None);
            };
            if [repo, number, thread, fp].into_iter().any(str::is_empty)
                || !number.bytes().all(|b| b.is_ascii_digit())
            {
                return Ok(None);
            }
            // Malformed evidence cannot contribute a label or suppress an independent row.
            let Ok(repo) = normalize_repo(repo) else {
                return Ok(None);
            };
            let Ok(number) = number.parse::<i64>() else {
                return Ok(None);
            };
            if repo != input.repo || number <= 0 || !(hex(fp, 40) || hex(fp, 64)) {
                return Ok(None);
            }
            const SQL: &str = "SELECT f.outcome FROM findings f JOIN tui_actions a ON a.id = f.outcome_action_id WHERE f.repo = ? AND f.pr = ? AND f.fingerprint = ? AND (f.thread_id IS NULL OR f.thread_id = ?) AND a.phase = 'committed' AND f.outcome = a.outcome AND f.outcome_revision = a.applied_revision AND f.outcome_at >= ?";
            let outcome = self
                .conn
                .query_row(
                    SQL,
                    params![repo, number, fp, thread, input.created_at],
                    |row| row.get::<_, String>(0),
                )
                .optional()?;
            return Ok(outcome.filter(|label| valid_label(Reply, label)));
        }
        let Some(run_id) = input.run_id.as_deref().filter(|id| !id.is_empty()) else {
            return Ok(None);
        };
        let (subject, outcomes) = if input.question == Gate {
            ("f.file", "'accepted', 'fixed'")
        } else {
            ("f.fingerprint", "'accepted', 'fixed', 'rejected'")
        };
        let sql = format!(
            "SELECT f.outcome FROM runs r JOIN findings f ON f.repo = r.repo AND f.pr = COALESCE(r.pr, 0) LEFT JOIN tui_actions a ON a.id = f.outcome_action_id WHERE r.id = ? AND r.repo = ? AND {subject} = ? AND f.outcome_at >= ? AND ((a.phase = 'committed' AND a.run_id = r.id AND f.outcome = a.outcome AND f.outcome_revision = a.applied_revision) OR f.outcome_source IN ('reply_explicit', 'reply_llm')) AND f.outcome IN ({outcomes}) ORDER BY f.outcome_at DESC LIMIT 1"
        );
        let outcome = self
            .conn
            .query_row(
                &sql,
                params![
                    run_id,
                    normalize_repo(&input.repo)?,
                    input.subject_key,
                    input.created_at
                ],
                |row| row.get::<_, String>(0),
            )
            .optional()?;
        Ok(outcome.map(|label| {
            if input.question == Gate {
                "full"
            } else if label == "rejected" {
                "false"
            } else {
                "real"
            }
            .into()
        }))
    }

    pub fn insert_decision(&self, input: &DecisionInput) -> Result<String, DecisionError> {
        let id = uuid::Uuid::new_v4().to_string();
        let repo = normalize_repo(&input.repo)?;
        let run_id = input
            .run_id
            .as_deref()
            .map(|s| bounded(s, "run id", 255))
            .transpose()?;
        bounded(&input.subject_key, "decision subject", 1024)?;
        bounded(&input.model, "model", 255)?;
        if !hex(&input.state_digest, 64) {
            return Err(invalid(format!(
                "invalid decision digest: {}",
                input.state_digest
            )));
        }
        validate_json(&input.state_json, "decision state")?;
        if let Some(json) = &input.probs_json {
            validate_json(json, "decision probabilities")?;
        }
        let created = stamp(&input.created_at)?;
        self.conn.execute(
            "INSERT INTO decisions(id, run_id, repo, question, subject_key, state_digest, state_json, probs_json, model, mode, used, latency_ms, input_tokens, truncated, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            params![id, run_id, repo, input.question.as_str(), input.subject_key, input.state_digest,
                input.state_json, input.probs_json, input.model, input.mode.as_str(), input.used,
                measured(input.latency_ms), measured(input.input_tokens), input.truncated, created],
        )?;
        Ok(id)
    }

    pub fn mark_decision_used(&self, id: &str) -> Result<bool, DecisionError> {
        Ok(self.conn.execute(
            "UPDATE decisions SET used = 1 WHERE id = ?",
            [bounded(id, "decision id", 255)?],
        )? > 0)
    }

    pub fn label_decision(
        &self,
        id: &str,
        label: Option<&str>,
        source: Option<&str>,
    ) -> Result<bool, DecisionError> {
        if label.is_some() != source.is_some() {
            return Err(invalid("decision label source mismatch"));
        }
        let label = label
            .map(|s| bounded(s, "decision label", 1024))
            .transpose()?;
        let source = source
            .map(|s| bounded(s, "decision label source", 255))
            .transpose()?;
        Ok(self.conn.execute(
            "UPDATE decisions SET label = ?, label_source = ? WHERE id = ?",
            params![label, source, bounded(id, "decision id", 255)?],
        )? > 0)
    }

    pub fn get_decision(&self, id: &str) -> Result<Option<DecisionRow>, DecisionError> {
        Ok(self
            .conn
            .query_row(
                "SELECT * FROM decisions WHERE id = ?",
                [bounded(id, "decision id", 255)?],
                read_row,
            )
            .optional()?)
    }

    pub fn list_decision_export(
        &self,
        question: Option<DecisionQuestionId>,
        since: Option<&str>,
    ) -> Result<Vec<DecisionRow>, DecisionError> {
        self.decision_rows("label IS NOT NULL", question, since)
    }

    fn decision_rows(
        &self,
        eligibility: &str,
        question: Option<DecisionQuestionId>,
        since: Option<&str>,
    ) -> Result<Vec<DecisionRow>, DecisionError> {
        let since = since.filter(|s| !s.is_empty()).map(stamp).transpose()?;
        let mut statement = self.conn.prepare(&format!("SELECT * FROM decisions WHERE {eligibility} AND (?1 IS NULL OR question = ?1) AND (?2 IS NULL OR created_at >= ?2) ORDER BY created_at, id"))?;
        Ok(statement
            .query_map(
                params![question.map(DecisionQuestionId::as_str), since],
                read_row,
            )?
            .collect::<Result<_, _>>()?)
    }

    pub fn decision_accounting(
        &self,
        repo: Option<&str>,
        since: Option<&str>,
    ) -> Result<Vec<DecisionAccounting>, DecisionError> {
        let repo = repo
            .filter(|s| !s.is_empty())
            .map(normalize_repo)
            .transpose()?;
        let since = since.filter(|s| !s.is_empty()).map(stamp).transpose()?;
        const FILTER: &str =
            "question = ?1 AND (?2 IS NULL OR repo = ?2) AND (?3 IS NULL OR created_at >= ?3)";
        let mut counts = self.conn.prepare(&format!(
            "SELECT COUNT(*), COALESCE(SUM(used), 0) FROM decisions WHERE {FILTER}"
        ))?;
        let mut latencies = self.conn.prepare(&format!("SELECT CAST(latency_ms AS REAL) FROM decisions WHERE {FILTER} AND latency_ms IS NOT NULL ORDER BY latency_ms"))?;
        DecisionQuestionId::ALL
            .into_iter()
            .map(|question| {
                let args = params![question.as_str(), repo, since];
                let (calls, used): (u64, u64) =
                    counts.query_row(args, |row| Ok((row.get(0)?, row.get(1)?)))?;
                let durations: Vec<f64> = latencies
                    .query_map(args, |row| row.get(0))?
                    .collect::<Result<_, _>>()?;
                let mid = durations.len() / 2;
                let median_latency_ms = match durations.len() {
                    0 => None,
                    n if n % 2 == 0 => Some((durations[mid - 1] + durations[mid]) / 2.0),
                    _ => Some(durations[mid]),
                };
                Ok(DecisionAccounting {
                    question,
                    calls,
                    used,
                    used_fraction: (calls != 0).then(|| used as f64 / calls as f64),
                    median_latency_ms,
                })
            })
            .collect()
    }
}

fn valid_label(question: DecisionQuestionId, label: &str) -> bool {
    use DecisionQuestionId::*;
    match question {
        Gate => matches!(label, "full" | "light" | "skip"),
        SecondSample => matches!(label, "true" | "false"),
        VerifyPrefilter => matches!(label, "real" | "false"),
        Reply => matches!(
            label,
            "open" | "accepted" | "fixed" | "rejected" | "instruction" | "question"
        ),
    }
}

fn machine_source(question: DecisionQuestionId, source: Option<&str>) -> bool {
    use DecisionQuestionId::*;
    source == Some("teacher")
        || match question {
            Gate => matches!(source, Some("model" | "memo")),
            SecondSample => source == Some("verified_samples"),
            VerifyPrefilter => source == Some("verifier"),
            Reply => source == Some("llm"),
        }
}

fn golden_has_real(snapshot_json: &str, run_id: &str, file: &str) -> bool {
    use sha2::{Digest, Sha256};
    let Ok(snapshot) = serde_json::from_str::<Value>(snapshot_json) else {
        return false;
    };
    let Some(bytes) = snapshot["golden_bytes"].as_str().filter(|s| !s.is_empty()) else {
        return false;
    };
    if snapshot["run_id"].as_str() != Some(run_id)
        || snapshot["golden_digest"].as_str()
            != Some(&revu_core::digest::lower_hex(&Sha256::digest(bytes)))
        || !valid_snapshot(&snapshot)
    {
        return false;
    }
    let Ok(golden) = serde_yaml_ng::from_str::<Value>(bytes) else {
        return false;
    };
    let Some(entries) = golden["entries"]
        .as_array()
        .filter(|entries| entries.len() <= 10_000)
    else {
        return false;
    };
    if !valid_evidence_header(
        &golden,
        &[
            "version",
            "repo",
            "pr",
            "head_sha",
            "base_sha",
            "captured_at",
            "complete",
            "entries",
        ],
    ) || !positive_number(&golden["pr"])
        || !is_sha(&golden["head_sha"])
        || !is_sha(&golden["base_sha"])
        || golden["complete"].as_bool() != Some(true)
    {
        return false;
    }
    let mut threads = HashSet::new();
    entries
        .iter()
        .all(|entry| valid_golden_entry(entry) && threads.insert(entry["thread_id"].as_str()))
        && entries
            .iter()
            .any(|entry| entry["file"].as_str() == Some(file) && entry["verdict"] == "real")
}

fn valid_snapshot(value: &Value) -> bool {
    if !valid_evidence_header(
        value,
        &[
            "version",
            "run_id",
            "repo",
            "pr",
            "head_sha",
            "tree_sha",
            "base_sha",
            "target_base_sha",
            "mode",
            "scope",
            "captured_at",
            "complete",
            "completeness_reasons",
            "predictions",
            "golden_bytes",
            "golden_digest",
        ],
    ) {
        return false;
    }
    let Some(reasons) = value["completeness_reasons"].as_array() else {
        return false;
    };
    let Some(predictions) = value["predictions"].as_array() else {
        return false;
    };
    let mut ids = HashSet::new();
    let mut previous: Option<String> = None;
    let collator =
        Collator::try_new(Default::default(), Default::default()).expect("compiled root collation");
    bounded_str(&value["run_id"], 1, 512)
        && (value["pr"].is_null() || positive_number(&value["pr"]))
        && ["head_sha", "tree_sha", "base_sha", "target_base_sha"]
            .into_iter()
            .all(|key| value[key].is_null() || is_sha(&value[key]))
        && matches!(value["mode"].as_str(), Some("pr" | "branch" | "staged"))
        && matches!(
            value["scope"].as_str(),
            Some("full" | "incremental" | "local")
        )
        && value["complete"].is_boolean()
        && reasons.len() <= 100
        && reasons.iter().all(|reason| bounded_str(reason, 1, 500))
        && predictions.len() <= 10_000
        && predictions.iter().all(|row| {
            if !object_keys(
                row,
                &["fingerprint", "file", "line", "side", "title", "body"],
                &[],
            ) || !valid_coordinate(row)
                || !bounded_str(&row["title"], 1, 500)
                || !bounded_str(&row["body"], 1, 16_384)
                || (!row["fingerprint"].is_null() && !bounded_str(&row["fingerprint"], 0, 512))
            {
                return false;
            }
            let key = crate::stages::decision_state::canonical_json(row);
            if previous
                .as_ref()
                .is_some_and(|prior| collator.compare(prior, &key).is_gt())
            {
                return false;
            }
            let id = row["fingerprint"]
                .as_str()
                .map_or_else(|| format!("null:{key}"), |id| format!("fp:{id}"));
            previous = Some(key);
            ids.insert(id)
        })
}

fn valid_evidence_header(value: &Value, required: &[&str]) -> bool {
    object_keys(value, required, &[])
        && value["version"].as_f64() == Some(1.0)
        && value["repo"].as_str().is_some_and(|s| {
            let Some((owner, name)) = s.split_once('/') else {
                return false;
            };
            [owner, name].into_iter().all(|part| {
                part.as_bytes()
                    .first()
                    .is_some_and(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
                    && part.bytes().all(|b| {
                        b.is_ascii_lowercase()
                            || b.is_ascii_digit()
                            || matches!(b, b'.' | b'_' | b'-')
                    })
            })
        })
        && value["captured_at"]
            .as_str()
            .is_some_and(|s| s.ends_with('Z') && DateTime::parse_from_rfc3339(s).is_ok())
}

fn valid_golden_entry(row: &Value) -> bool {
    object_keys(
        row,
        &[
            "thread_id",
            "comment_id",
            "file",
            "line",
            "side",
            "original_line",
            "original_commit",
            "source",
            "fingerprint",
            "title",
            "body",
            "source_kind",
            "resolved",
            "outdated",
            "minimized",
            "verdict",
        ],
        &["end_line", "alternate_locations"],
    ) && valid_coordinate(row)
        && bounded_str(&row["thread_id"], 1, 512)
        && ["comment_id", "source", "fingerprint"]
            .into_iter()
            .all(|key| row[key].is_null() || bounded_str(&row[key], 0, 512))
        && (row["original_line"].is_null() || positive_number(&row["original_line"]))
        && (row["original_commit"].is_null() || is_sha(&row["original_commit"]))
        && bounded_str(&row["title"], 1, 500)
        && bounded_str(&row["body"], 1, 16_384)
        && matches!(
            row["source_kind"].as_str(),
            Some("bot" | "human" | "unknown")
        )
        && matches!(row["verdict"].as_str(), Some("real" | "false" | "unknown"))
        && ["resolved", "outdated", "minimized"]
            .into_iter()
            .all(|key| row[key].is_boolean())
        && valid_range(row)
        && row.get("alternate_locations").is_none_or(|value| {
            value.as_array().is_some_and(|locations| {
                locations.len() <= 100
                    && locations.iter().all(|location| {
                        object_keys(location, &["file"], &["line", "end_line"])
                            && safe_path(&location["file"])
                            && location.get("line").is_none_or(positive_number)
                            && valid_range(location)
                    })
            })
        })
}

fn object_keys(value: &Value, required: &[&str], optional: &[&str]) -> bool {
    value.as_object().is_some_and(|map| {
        required.iter().all(|key| map.contains_key(*key))
            && map
                .keys()
                .all(|key| required.contains(&key.as_str()) || optional.contains(&key.as_str()))
    })
}

fn valid_range(value: &Value) -> bool {
    value.get("end_line").is_none_or(|end| {
        positive_number(end)
            && positive_number(&value["line"])
            && end.as_f64() >= value["line"].as_f64()
    })
}

fn valid_coordinate(value: &Value) -> bool {
    (value["file"].is_null() || safe_path(&value["file"]))
        && (value["line"].is_null() || positive_number(&value["line"]))
        && (value["side"].is_null() || matches!(value["side"].as_str(), Some("LEFT" | "RIGHT")))
}

fn safe_path(value: &Value) -> bool {
    bounded_str(value, 1, 4096)
        && value.as_str().is_some_and(|path| {
            !path.starts_with('/')
                && !path.contains(['\\', '\0'])
                && path
                    .trim_end_matches('/')
                    .split('/')
                    .all(|part| !matches!(part, "" | "." | ".."))
                && !path.contains("//")
        })
}

fn positive_number(value: &Value) -> bool {
    value.as_f64().is_some_and(|n| n > 0.0 && n.fract() == 0.0)
}

fn is_sha(value: &Value) -> bool {
    value.as_str().is_some_and(|s| hex(s, 40) || hex(s, 64))
}

fn bounded_str(value: &Value, min: usize, max: usize) -> bool {
    value
        .as_str()
        .is_some_and(|s| (min..=max).contains(&s.encode_utf16().count()))
}

fn read_row(row: &Row<'_>) -> rusqlite::Result<DecisionRow> {
    let question = row
        .get::<_, String>("question")?
        .parse()
        .map_err(|_| rusqlite::Error::InvalidQuery)?;
    let mode = match row.get::<_, String>("mode")?.as_str() {
        "shadow" => DecisionMode::Shadow,
        "active" => DecisionMode::Active,
        _ => return Err(rusqlite::Error::InvalidQuery),
    };
    Ok(DecisionRow {
        id: row.get("id")?,
        input: DecisionInput {
            run_id: row.get("run_id")?,
            repo: row.get("repo")?,
            question,
            subject_key: row.get("subject_key")?,
            state_digest: row.get("state_digest")?,
            state_json: row.get("state_json")?,
            probs_json: row.get("probs_json")?,
            model: row.get("model")?,
            mode,
            used: row.get("used")?,
            latency_ms: row.get("latency_ms")?,
            input_tokens: row.get("input_tokens")?,
            truncated: row.get("truncated")?,
            created_at: row.get("created_at")?,
        },
        label: row.get("label")?,
        label_source: row.get("label_source")?,
    })
}

fn invalid(message: impl Into<String>) -> DecisionError {
    DecisionError::Invalid(message.into())
}

fn bounded<'a>(value: &'a str, name: &str, max: usize) -> Result<&'a str, DecisionError> {
    if value.is_empty() || value.encode_utf16().count() > max || has_ascii_control(value) {
        Err(invalid(format!("invalid {name}: {value}")))
    } else {
        Ok(value)
    }
}

fn hex(text: &str, len: usize) -> bool {
    text.len() == len
        && text
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn stamp(value: &str) -> Result<String, DecisionError> {
    let date = DateTime::parse_from_rfc3339(value)
        .map(|t| t.to_utc())
        .ok()
        .or_else(|| {
            let date = NaiveDate::parse_from_str(value, "%Y-%m-%d").ok()?;
            Some(date.and_hms_opt(0, 0, 0)?.and_utc())
        });
    date.map(|t: DateTime<Utc>| t.to_rfc3339_opts(SecondsFormat::Millis, true))
        .ok_or_else(|| invalid(format!("invalid timestamp: {value}")))
}

fn measured(value: Option<f64>) -> Option<f64> {
    value.filter(|v| v.is_finite()).map(|v| v.round().max(0.0))
}

fn validate_json(json: &str, name: &str) -> Result<(), DecisionError> {
    if json.len() > 8192 {
        return Err(invalid(format!("{name} too large")));
    }
    serde_json::from_str::<serde::de::IgnoredAny>(json).map_err(|err| invalid(err.to_string()))?;
    Ok(())
}
