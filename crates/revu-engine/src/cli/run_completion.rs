//! Persist explicit stage accounting and immutable rerun input.

use std::time::{Duration, SystemTime};

use revu_core::{
    output::js_number::json_stringify,
    types::{ReviewerInstanceStats, ReviewerSkippedStats, TaskCounts},
};
use rusqlite::{OptionalExtension, TransactionBehavior, params};

use crate::{
    cli::poll,
    input::{
        chunk::sha256,
        recorded_input::{
            RecordError, RecordedRunInput, parse_recorded_run_input, serialize_recorded_run_input,
        },
    },
    stages::{
        equivalence::EquivalenceStageResult, review::ReviewStageResult, verify::VerifyStageResult,
    },
    state::{
        StateDb,
        db::{
            transactions::{FinishRun, RunMetrics, RunStatus, TransactionError},
            valid_provider_id,
        },
        retention::{
            Artifact, RUN_INPUT_STORE_MAX_BYTES, RetentionError, assert_artifact_available,
        },
    },
};

pub(super) fn recover_stalled_before_review(
    state: &mut StateDb,
    retention_enabled: bool,
    warn: &dyn Fn(&str),
) {
    if retention_enabled
        && state
            .recover_stalled_runs(SystemTime::now().into(), Duration::from_secs(24 * 60 * 60))
            .is_err()
    {
        warn("warning: stalled-run recovery unavailable; review continues");
    }
}

/// References to stage results, not guesses based on findings or memo hits.
pub enum Stage<'a> {
    Review(&'a ReviewStageResult),
    Verify(&'a VerifyStageResult),
    Equivalence(&'a EquivalenceStageResult),
    OptionalPostReview(&'a TaskCounts),
    Legacy,
}

pub fn finish_review_run(
    state: &mut StateDb,
    run_id: &str,
    mut finish: FinishRun<'_>,
    stages: &[Stage<'_>],
) -> Result<RunStatus, TransactionError> {
    let mut total = [0_i64; 4];
    let mut complete = true;
    let mut verifier_reused = 0_i64;
    let mut reviewers = Vec::new();
    let mut skipped = ReviewerSkippedStats::new();
    let mut reviewed = false;
    for stage in stages {
        let (done, counts) = match stage {
            Stage::Review(v) => {
                reviewed = true;
                reviewers.extend(v.reviewer_instances.iter().cloned());
                for (role, count) in reviewer_skips(v) {
                    *skipped.entry(role).or_default() += count;
                }
                (v.complete, &v.task_counts)
            }
            Stage::Verify(v) => {
                verifier_reused = i64::try_from(v.reused)
                    .ok()
                    .and_then(|n| verifier_reused.checked_add(n))
                    .ok_or_else(|| {
                        TransactionError::Invalid("verifier memo count overflow".into())
                    })?;
                (v.complete, &v.task_counts)
            }
            Stage::Equivalence(v) => (v.complete, &v.task_counts),
            Stage::OptionalPostReview(counts) => (true, *counts),
            Stage::Legacy => {
                complete = false;
                continue;
            }
        };
        complete &= done;
        let TaskCounts {
            planned,
            completed,
            successful,
            failed,
        } = *counts;
        for (sum, n) in total
            .iter_mut()
            .zip([planned, completed, successful, failed])
        {
            *sum = i64::try_from(n)
                .ok()
                .and_then(|n| sum.checked_add(n))
                .ok_or_else(|| TransactionError::Invalid("task count overflow".into()))?;
        }
    }
    let [planned, completed, successful, failed] = total;
    finish.metrics.planned = Some(planned);
    finish.metrics.completed = Some(completed);
    finish.metrics.successful = Some(successful);
    finish.metrics.failed = Some(failed);
    if reviewed {
        set_reviewer_metrics(&mut finish.metrics, &reviewers, &skipped)?;
    }
    if stages.iter().any(|stage| matches!(stage, Stage::Verify(_))) {
        finish.metrics.verifier_reused = Some(verifier_reused);
    }
    let status = if complete {
        RunStatus::Completed
    } else {
        RunStatus::Partial
    };
    finish.status = status;
    state.finish_run(run_id, finish)?;
    if reviewed {
        state
            .replace_reviewer_instances(run_id, &reviewers)
            .map_err(|error| TransactionError::Invalid(error.to_string()))?;
    }
    Ok(status)
}

pub(crate) fn reviewer_skips(review: &ReviewStageResult) -> ReviewerSkippedStats {
    let mut skipped = ReviewerSkippedStats::new();
    for observation in &review.observations {
        if observation.skip_reason.is_some() {
            *skipped.entry(observation.reviewer).or_default() += 1;
        }
    }
    skipped
}

/// Retain local routing metadata across later stages, including failures and
/// post-review refusals. The full inspection rows are checkpointed separately
/// from the bounded run summary, as in PR review.
#[derive(Default)]
pub(crate) struct ReviewerCheckpoint {
    pub skipped: ReviewerSkippedStats,
    metrics: RunMetrics,
    pending_instances: Option<Vec<ReviewerInstanceStats>>,
}

impl ReviewerCheckpoint {
    pub fn record(
        &mut self,
        state: Option<&mut StateDb>,
        run_id: &str,
        review: &ReviewStageResult,
        warn: &dyn Fn(&str),
    ) {
        self.skipped = reviewer_skips(review);
        if let Some(state) = state {
            let summary =
                set_reviewer_metrics(&mut self.metrics, &review.reviewer_instances, &self.skipped);
            let instances = state.replace_reviewer_instances(run_id, &review.reviewer_instances);
            self.pending_instances = instances
                .is_err()
                .then(|| review.reviewer_instances.clone());
            if summary.is_err() || instances.is_err() {
                warn("Warning: reviewer instance diagnostics not stored.");
            }
        }
    }

    /// Preserve the caller's status and task/cost accounting, retrying any
    /// inspection rows that could not be written at the checkpoint.
    pub fn apply(
        &mut self,
        state: &mut StateDb,
        run_id: &str,
        metrics: &mut RunMetrics,
        warn: &dyn Fn(&str),
    ) {
        if self.metrics.skipped_json.is_some() {
            metrics.skipped_json = self.metrics.skipped_json.clone();
        }
        if self.metrics.instance_stats_json.is_some() {
            metrics.instance_stats_json = self.metrics.instance_stats_json.clone();
        }
        if let Some(instances) = &self.pending_instances {
            if state.replace_reviewer_instances(run_id, instances).is_err() {
                warn("Warning: reviewer instance diagnostics not stored.");
            } else {
                self.pending_instances = None;
            }
        }
    }
}

/// Shared reviewer metadata for both ordinary and atomic PR-post completion.
/// The caller owns status and cumulative accounting for its pipeline.
pub(crate) fn set_reviewer_metrics(
    metrics: &mut RunMetrics,
    instances: &[ReviewerInstanceStats],
    skipped: &ReviewerSkippedStats,
) -> Result<(), TransactionError> {
    metrics.skipped_json = Some(json_stringify(skipped));
    metrics.instance_stats_json = Some(instance_summary(instances)?);
    Ok(())
}

fn instance_summary(instances: &[ReviewerInstanceStats]) -> Result<String, TransactionError> {
    const LIMIT: usize = 128 * 1024;
    let rows = instances
        .iter()
        .map(|row| {
            let value = serde_json::to_value(row)
                .map_err(|_| TransactionError::Invalid("invalid reviewer instances".into()))?;
            revu_core::provenance::validate_reviewer_task_provenance(value.get("provenance"))
                .map_err(|error| TransactionError::Invalid(error.to_string()))?;
            Ok(json_stringify(row))
        })
        .collect::<Result<Vec<_>, TransactionError>>()?;
    let lengths: Vec<_> = rows.iter().map(|row| row.encode_utf16().count()).collect();
    let size = lengths.iter().sum::<usize>() + lengths.len().saturating_sub(1) + 2;
    let mut count = rows.len();
    if size > LIMIT {
        count = count * LIMIT / size;
        let mut prefix_size = lengths[..count].iter().sum::<usize>() + count.saturating_sub(1) + 2;
        while prefix_size > LIMIT {
            count -= 1;
            prefix_size -= lengths[count] + usize::from(count != 0);
        }
    }
    Ok(format!("[{}]", rows[..count].join(",")))
}

#[derive(Debug, thiserror::Error)]
pub enum RunInputError {
    #[error("invalid run input identity")]
    Identity,
    #[error("run input conflict")]
    Conflict,
    #[error("corrupt run input")]
    Corrupt,
    #[error(transparent)]
    Record(#[from] RecordError),
    #[error(transparent)]
    Retention(#[from] RetentionError),
    #[error(transparent)]
    Sqlite(#[from] rusqlite::Error),
}

pub fn put_run_input(
    state: &mut StateDb,
    run_id: &str,
    input: &RecordedRunInput,
) -> Result<String, RunInputError> {
    if !valid_provider_id(run_id)
        || revu_core::state::normalize_repo(&input.repo)
            .as_deref()
            .ok()
            != Some(input.repo.as_str())
    {
        return Err(RunInputError::Identity);
    }
    let tx = state
        .connection_mut()
        .transaction_with_behavior(TransactionBehavior::Immediate)?;
    assert_artifact_available(&tx, run_id, Artifact::RunInputs)?;
    let payload = serialize_recorded_run_input(input)?;
    if payload.len() > RUN_INPUT_STORE_MAX_BYTES {
        return Err(RecordError::TooLarge.into());
    }
    let digest = sha256(&payload);
    let prior: Option<(String, String, String)> = tx
        .query_row(
            "SELECT repo, digest, payload_json FROM run_inputs WHERE run_id = ?",
            [run_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()?;
    if let Some((repo, old_digest, old_payload)) = prior {
        if repo != input.repo || old_digest != digest || old_payload != payload {
            return Err(RunInputError::Conflict);
        }
    } else {
        tx.execute("INSERT INTO run_inputs (run_id, repo, digest, payload_json, created_at) VALUES (?, ?, ?, ?, ?)",
            params![run_id, input.repo, digest, payload, poll::now()])?;
    }
    tx.commit()?;
    Ok(digest)
}

pub fn get_run_input(
    state: &StateDb,
    run_id: &str,
    repo: &str,
    digest: &str,
) -> Result<Option<RecordedRunInput>, RunInputError> {
    if !valid_provider_id(run_id) || !crate::input::chunk_cache::valid_digest(digest) {
        return Err(RunInputError::Identity);
    }
    let repo = revu_core::state::normalize_repo(repo).map_err(|_| RunInputError::Identity)?;
    let payload =
        state
            .get_run_input_payload(run_id, &repo, digest)
            .map_err(|error| match error {
                RetentionError::CorruptRunInput => RunInputError::Corrupt,
                _ => error.into(),
            })?;
    let Some(payload) = payload else {
        return Ok(None);
    };
    let input = parse_recorded_run_input(payload.as_bytes()).map_err(|_| RunInputError::Corrupt)?;
    if input.repo != repo
        || sha256(&payload) != digest
        || serialize_recorded_run_input(&input).as_deref() != Ok(payload.as_str())
    {
        return Err(RunInputError::Corrupt);
    }
    Ok(Some(input))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cli::local_runtime::{CallbackError, CallbackInput, run_review_callback};
    use serde_json::{Value, json};
    use std::cell::RefCell;
    use tokio_util::sync::CancellationToken;

    async fn check_reviewer_checkpoint(explicit: bool, persistent_failure: bool) {
        let mut state = StateDb::open(":memory:").unwrap();
        let warnings = RefCell::new(Vec::new());
        let warn = |message: &str| warnings.borrow_mut().push(message.to_owned());
        let instances = json!([{
            "reviewer": "correctness", "chunk": 0, "sample": 0, "tokens_est": 0,
            "task_id": "task-0", "model": "fixture/model",
            "provenance": {"location": {"file": "src/a.ts", "ranges": [{"start": 2, "end": 3}], "owned_added": []}}
        }]);
        let review = ReviewStageResult {
            findings: vec![],
            observations: vec![],
            contributors: Default::default(),
            reviewer_instances: serde_json::from_value(instances.clone()).unwrap(),
            task_counts: TaskCounts::default(),
            usage: Default::default(),
            usage_complete: true,
            known_cost: None,
            cost_reported: None,
            attempts: 1,
            complete: false,
            sample_plans: Default::default(),
        };
        let count = |state: &StateDb| {
            state
                .connection()
                .query_row("SELECT COUNT(*) FROM reviewer_instances", [], |row| {
                    row.get::<_, usize>(0)
                })
                .unwrap()
        };
        let result = run_review_callback(
            CallbackInput {
                run_id: "checkpoint",
                state: Some(&mut state),
                cancel: &CancellationToken::new(),
            },
            "owner/repo",
            "branch",
            true,
            &warn,
            &warn,
            async |run| {
                run.state().unwrap().connection().execute_batch(
                    "CREATE TEMP TRIGGER fail_instance_insert BEFORE INSERT ON reviewer_instances
                     BEGIN SELECT RAISE(ABORT, 'fixture write failure'); END;",
                ).unwrap();
                run.record_review(&review, &warn);
                assert_eq!(count(&run.state().unwrap()), 0);
                assert_eq!(warnings.borrow().len(), 1);
                if !persistent_failure {
                    run.state()
                        .unwrap()
                        .connection()
                        .execute_batch("DROP TRIGGER fail_instance_insert")
                        .unwrap();
                }
                if explicit {
                    assert_eq!(
                        run.finish(
                            FinishRun {
                                status: RunStatus::Partial,
                                ..Default::default()
                            },
                            &[]
                        )?,
                        Some(RunStatus::Partial)
                    );
                    Ok(())
                } else {
                    Err(CallbackError::Review("original failure".into()))
                }
            },
        )
        .await;
        if explicit {
            result.unwrap();
        } else {
            assert!(
                matches!(result, Err(CallbackError::Review(message)) if message == "original failure")
            );
        }
        let row = state.get_run("checkpoint").unwrap().unwrap();
        assert_eq!(row.status, if explicit { "partial" } else { "failed" });
        let summary: Vec<Value> =
            serde_json::from_str(&row.metrics.instance_stats_json.unwrap()).unwrap();
        assert_eq!(summary.len(), 1);
        assert_eq!(summary[0]["task_id"], instances[0]["task_id"]);
        assert_eq!(summary[0]["provenance"], instances[0]["provenance"]);
        if persistent_failure {
            assert_eq!(count(&state), 0);
            assert_eq!(warnings.borrow().len(), 2);
        } else {
            assert_eq!(count(&state), 1);
            let (task_id, provenance): (String, String) = state.connection().query_row(
                "SELECT task_id, provenance_json FROM reviewer_instances WHERE run_id = 'checkpoint'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            ).unwrap();
            assert_eq!(summary[0]["task_id"], task_id);
            assert_eq!(
                summary[0]["provenance"],
                serde_json::from_str::<Value>(&provenance).unwrap()
            );
            assert_eq!(warnings.borrow().len(), 1);
        }
    }

    #[tokio::test]
    async fn reviewer_checkpoint_retries_on_explicit_partial_finish() {
        check_reviewer_checkpoint(true, false).await;
    }

    #[tokio::test]
    async fn reviewer_checkpoint_retries_on_fallback_failed_finish() {
        check_reviewer_checkpoint(false, false).await;
    }

    #[tokio::test]
    async fn reviewer_checkpoint_persistent_failure_is_nonfatal() {
        check_reviewer_checkpoint(true, true).await;
        check_reviewer_checkpoint(false, true).await;
    }
}
