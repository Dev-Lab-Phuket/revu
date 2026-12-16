use std::path::Path;

use clap::ArgMatches;
use revu_core::types::{LearningOrigin, Outcome};
use revu_engine::{
    feedback::{
        classify::LearningCandidate,
        triage::{Triage, TriageRequest, TriageStatus},
    },
    memory::learning_proposal::{
        build_learning_proposal, exact_learning_pattern, read_learning_proposal,
    },
    stages::decision_state::canonical_json,
    state::{StateDb, db::triage::SavedFinding},
};
use serde_json::{Value, json};

use super::{learnings::LocalContext, value};

pub(super) fn run(command: &str, args: &ArgMatches) -> Result<Value, String> {
    let field = |key| value(args, key).ok_or_else(|| format!("missing {key}"));
    let proposal = if command == "apply" {
        let proposal =
            read_learning_proposal(Path::new(field("proposal_file")?)).map_err(message)?;
        proposal.confirm(field("confirm")?).map_err(message)?;
        Some(proposal)
    } else {
        None
    };
    let context = LocalContext::resolve(args, false, true)?;
    let repo = context
        .learning
        .repo_path
        .to_str()
        .ok_or("invalid repository path")?;
    let key = &context.learning.repo_key;
    let path = context.state_path()?;
    if command == "propose" {
        let snapshot = StateDb::open_read_only(path).map_err(message)?;
        let run = field("run_id")?;
        let finding_id = field("finding_id")?;
        let saved = snapshot
            .state()
            .read_local_finding(key, run, finding_id)
            .map_err(message)?;
        reject_dispute(&saved)?;
        let pattern = exact_learning_pattern(text(&saved.finding, "file")?).map_err(message)?;
        let proposal = build_learning_proposal(json!({
            "version": 1, "status": "proposed", "repo": repo, "repoKey": key,
            "runId": run, "findingId": finding_id, "finding": saved.finding, "fingerprint": saved.fingerprint,
            "expectedRevision": saved.revision, "reason": field("reason")?, "evidence": field("evidence")?,
            "candidate": {"kind":"preference", "scope":"file", "pattern":pattern, "statement":field("statement")?},
        })).map_err(message)?;
        return Ok(proposal.as_json().clone());
    }
    let proposal = proposal.expect("confirmed learning proposal");
    let content = proposal.as_json();
    if content["repo"] != repo || content["repoKey"] != *key {
        return Err("proposal repository mismatch".into());
    }
    let run = text(content, "runId")?;
    let finding_id = text(content, "findingId")?;
    // Qualify saved evidence read-only before opening a mutation-capable connection.
    let check = |state: &StateDb| -> Result<SavedFinding, String> {
        let saved = state
            .read_local_finding(key, run, finding_id)
            .map_err(message)?;
        if canonical_json(&saved.finding) != canonical_json(&content["finding"])
            || saved.fingerprint != content["fingerprint"]
            || exact_learning_pattern(text(&saved.finding, "file")?).map_err(message)?
                != content["candidate"]["pattern"]
        {
            return Err("saved finding identity mismatch".into());
        }
        Ok(saved)
    };
    let request_id = format!("cli:{}", proposal.digest());
    let snapshot = StateDb::open_read_only(&path).map_err(message)?;
    let saved = check(snapshot.state())?;
    if snapshot
        .state()
        .triage_request_phase(&request_id)
        .map_err(message)?
        .is_none()
    {
        reject_dispute(&saved)?;
    }
    drop(snapshot);
    let mut state = StateDb::open(&path).map_err(message)?;
    let saved = check(&state)?;
    let prior = state.triage_request_phase(&request_id).map_err(message)?;
    if prior.is_none() {
        reject_dispute(&saved)?;
    }
    let runtime = tokio::runtime::Builder::new_current_thread()
        .build()
        .map_err(message)?;
    let mut triage = Triage {
        db: &mut state,
        store: &context.learning.store,
        memory: None,
        repo: key,
    };
    let candidate: LearningCandidate =
        serde_json::from_value(content["candidate"].clone()).map_err(message)?;
    let request = TriageRequest {
        request_id: request_id.clone(),
        session_id: request_id.clone(),
        run_id: run.into(),
        finding_id: finding_id.into(),
        expected_revision: content["expectedRevision"]
            .as_f64()
            .ok_or("invalid expected outcome revision")? as i64,
        author: "local".into(),
        finding: saved.finding,
        outcome: Outcome::Rejected,
        reason: Some(text(content, "reason")?.into()),
        evidence: Some(text(content, "evidence")?.into()),
        origin: Some(LearningOrigin::Cli),
        retention: Some("local-only".into()),
        learning: Some(candidate),
    };
    let receipt = runtime
        .block_on(async {
            if prior.is_some() {
                triage.recover(Some(&request_id)).await?;
            }
            triage.apply(&request).await
        })
        .map_err(message)?;
    let mut envelope = json!({"version": 1});
    envelope.as_object_mut().expect("receipt envelope").extend(
        receipt
            .as_json()
            .as_object()
            .expect("receipt object")
            .clone(),
    );
    envelope["digest"] = json!(proposal.digest());
    envelope["replay"] = json!(prior.is_some());
    if let Some(phase) = state.triage_request_phase(&request_id).map_err(message)? {
        envelope["phase"] = json!(phase);
    }
    envelope["retention"] = json!("local-only");
    envelope["exitCode"] = json!(if receipt.status == TriageStatus::Committed {
        0
    } else {
        1
    });
    Ok(envelope)
}

fn reject_dispute(saved: &SavedFinding) -> Result<(), String> {
    if saved.outcome == Some(Outcome::Question) || saved.finding["verdict"] == "unsure" {
        Err("unresolved dispute is not a verified false positive".into())
    } else {
        Ok(())
    }
}

fn text<'a>(value: &'a Value, key: &str) -> Result<&'a str, String> {
    value[key].as_str().ok_or_else(|| format!("invalid {key}"))
}

fn message(error: impl ToString) -> String {
    error.to_string()
}
