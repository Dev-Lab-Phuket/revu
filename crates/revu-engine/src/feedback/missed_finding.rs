//! Local missed-finding proposals derived from immutable, recorded review evidence.

use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;

use serde_json::{Value, json};

use crate::memory::{
    learning_proposal::{MissProposal, build_miss_proposal, exact_learning_pattern},
    learnings::LearningError,
};
use crate::stages::decision_state::canonical_json;
use crate::state::StateDb;

mod evidence;
mod snapshot;

#[derive(Debug, Clone, Copy)]
pub struct MissLocation<'a> {
    pub file: &'a str,
    pub line: u64,
    pub end_line: Option<u64>,
}

impl MissLocation<'_> {
    fn end(self) -> u64 {
        self.end_line.unwrap_or(self.line)
    }

    fn validate(self) -> Result<(), LearningError> {
        exact_learning_pattern(self.file).map_err(invalid)?;
        if self.file.encode_utf16().count() > 200
            || self.line == 0
            || self.end() < self.line
            || self.end() > 9_007_199_254_740_991
        {
            return Err(invalid("invalid line range"));
        }
        Ok(())
    }

    fn json(self) -> Value {
        let mut result = json!({"file": self.file, "line": self.line});
        if let Some(end) = self.end_line {
            result["end_line"] = json!(end);
        }
        result
    }
}

pub struct ProposeMiss<'a> {
    pub repo: &'a str,
    pub repo_key: &'a str,
    pub run_id: &'a str,
    pub commit: &'a str,
    pub location: MissLocation<'a>,
    pub source: &'a str,
    pub external_ref: &'a str,
    pub title: &'a str,
    pub reason: &'a str,
    pub evidence: &'a str,
    pub statement: Option<&'a str>,
    pub stage: Option<&'a str>,
    pub distinct: &'a [String],
}

pub fn propose_miss(
    state: &StateDb,
    input: ProposeMiss<'_>,
) -> Result<MissProposal, LearningError> {
    let facts = evidence::facts(
        state,
        input.repo,
        input.repo_key,
        input.run_id,
        input.commit,
        input.location,
    )?;
    let expected = facts
        .overlaps
        .iter()
        .filter_map(|entry| entry["id"].as_str())
        .collect::<BTreeSet<_>>();
    let supplied = input
        .distinct
        .iter()
        .map(String::as_str)
        .collect::<BTreeSet<_>>();
    if input.distinct.len() != supplied.len() || supplied != expected {
        return Err(invalid(
            "--distinct must equal the exact overlapping saved finding ID set",
        ));
    }
    let mut content = json!({
        "version": 1, "status": "proposed", "type": "missed-finding",
        "repo": input.repo, "repoKey": input.repo_key, "runId": input.run_id,
        "run": facts.run, "location": input.location.json(), "snapshot": facts.snapshot,
        "external": {"source": input.source, "ref": input.external_ref, "title": input.title},
        "reason": input.reason, "evidence": input.evidence, "distinct_from": facts.overlaps,
        "diagnosis": facts.diagnosis,
    });
    if let Some(statement) = input.statement {
        content["candidate"] = json!({"kind":"rule", "scope":"file", "pattern":input.location.file, "statement":statement});
    }
    if let Some(stage) = input.stage {
        content["operator_hypothesis"] = json!(stage);
    }
    build_miss_proposal(content).map_err(invalid)
}

pub fn revalidate_miss(state_path: &Path, proposal: &MissProposal) -> Result<(), LearningError> {
    let saved = proposal.as_json();
    fn text(value: &Value) -> &str {
        value.as_str().expect("validated miss string")
    }
    let location = &saved["location"];
    let snapshot = StateDb::open_read_only(state_path).map_err(invalid)?;
    let facts = evidence::facts(
        snapshot.state(),
        text(&saved["repo"]),
        text(&saved["repoKey"]),
        text(&saved["runId"]),
        text(&saved["run"]["head_sha"]),
        MissLocation {
            file: text(&location["file"]),
            line: location["line"].as_u64().expect("validated miss line"),
            end_line: location["end_line"].as_u64(),
        },
    )?;
    if [
        ("run", facts.run),
        ("snapshot", facts.snapshot),
        ("distinct_from", json!(facts.overlaps)),
    ]
    .into_iter()
    .any(|(key, value)| canonical_json(&value) != canonical_json(&saved[key]))
    {
        return Err(invalid("saved miss identity changed"));
    }
    Ok(())
}

fn invalid(error: impl ToString) -> LearningError {
    LearningError::Invalid(error.to_string())
}
