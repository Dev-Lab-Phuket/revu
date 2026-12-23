//! Renderer-independent local review and scan orchestration.

use std::{
    cell::{Ref, RefCell},
    io::Write,
    path::Path,
};

use revu_core::{output::wire::OutputFormat, types::ReviewerSkippedStats};
use thiserror::Error;
use tokio_util::sync::CancellationToken;

use crate::{
    cli::{
        local_cache::CachedReviewError,
        run_completion::{
            ReviewerCheckpoint, RunInputError, Stage, finish_review_run, put_run_input,
            recover_stalled_before_review,
        },
    },
    input::recorded_input::RecordedRunInput,
    output::protocol::{JsonEventSink, ProtocolError},
    stages::review::ReviewStageResult,
    state::{
        StateDb,
        db::transactions::{FinishRun, RunStatus, StartRun, TransactionError},
    },
};

/// A UI or a headless caller supplies its identity and cancellation. `None`
/// means stateless; this boundary never opens or closes a database.
pub struct CallbackInput<'a> {
    pub run_id: &'a str,
    pub state: Option<&'a mut StateDb>,
    pub cancel: &'a CancellationToken,
}

#[derive(Debug, Error)]
pub enum CallbackError {
    #[error("review cancelled")]
    Cancelled,
    #[error("{0}")]
    Review(String),
    #[error(transparent)]
    Wire(#[from] ProtocolError),
    #[error(transparent)]
    State(#[from] TransactionError),
    #[error(transparent)]
    RecordedInput(#[from] RunInputError),
    #[error(transparent)]
    Stage(#[from] CachedReviewError),
}

impl crate::stages::decision_coordinator::DecisionRecorder for LocalRun<'_> {
    fn insert_decision(
        &self,
        input: &crate::state::db::decisions::DecisionInput,
    ) -> Result<String, crate::state::db::decisions::DecisionError> {
        self.decision_state()?.insert_decision(input)
    }

    fn mark_decision_used(
        &self,
        id: &str,
    ) -> Result<bool, crate::state::db::decisions::DecisionError> {
        self.decision_state()?.mark_decision_used(id)
    }

    fn label_decision(
        &self,
        id: &str,
        label: &str,
        source: &str,
    ) -> Result<bool, crate::state::db::decisions::DecisionError> {
        self.decision_state()?
            .label_decision(id, Some(label), Some(source))
    }
}

/// Caller-provided resources shared by review stages. Wire mode is a lane
/// decision and can differ from the mode stored on the run row.
pub struct LocalRun<'a> {
    pub id: &'a str,
    pub repo: &'a str,
    pub cancel: &'a CancellationToken,
    state: RefCell<Option<&'a mut StateDb>>,
    reviewer: RefCell<ReviewerCheckpoint>,
    warn: &'a dyn Fn(&str),
}

impl LocalRun<'_> {
    fn decision_state(
        &self,
    ) -> Result<Ref<'_, StateDb>, crate::state::db::decisions::DecisionError> {
        self.state().ok_or_else(|| {
            crate::state::db::decisions::DecisionError::Invalid(
                "decision recording requires caller-provided state".into(),
            )
        })
    }

    pub fn check_cancelled(&self) -> Result<(), CallbackError> {
        if self.cancel.is_cancelled() {
            Err(CallbackError::Cancelled)
        } else {
            Ok(())
        }
    }

    /// Borrow state for read-only services without holding it across a
    /// completion write. Cache, memo and recording are optional when absent.
    pub fn state(&self) -> Option<Ref<'_, StateDb>> {
        Ref::filter_map(self.state.borrow(), |state| state.as_deref()).ok()
    }

    pub fn event_sink<'a, W: Write + 'a, N: FnMut() -> String, D: FnMut(&str) + 'a>(
        &'a self,
        format: OutputFormat,
        now: N,
        stdout: W,
        warn: D,
    ) -> JsonEventSink<'a, W, N, D> {
        let mut sink = JsonEventSink::for_format(format, self.id, now, stdout, warn);
        // Even stateless sinks stream normally without buffering a history that
        // will never be attached. A short borrow per event permits finalization.
        sink.set_persistence(|event| {
            if event.run_id() != self.id {
                return Err("local run id mismatch".to_owned());
            }
            self.state().map_or(Ok(()), |state| {
                state
                    .append_output_event(event)
                    .map(|_| ())
                    .map_err(|error| error.to_string())
            })
        });
        sink
    }

    /// Persist the pinned input through the original retention and digest checks.
    pub fn record_input(&self, input: &RecordedRunInput) -> Result<Option<String>, CallbackError> {
        self.check_cancelled()?;
        self.state
            .try_borrow_mut()
            .map_err(|_| {
                CallbackError::Review(
                    "drop the local state read borrow before recording input".into(),
                )
            })?
            .as_deref_mut()
            .map(|state| put_run_input(state, self.id, input))
            .transpose()
            .map_err(Into::into)
    }

    pub(crate) fn record_review(&self, review: &ReviewStageResult, warn: &dyn Fn(&str)) {
        self.reviewer.borrow_mut().record(
            self.state.borrow_mut().as_deref_mut(),
            self.id,
            review,
            warn,
        );
    }

    pub(crate) fn reviewer_skips(&self) -> ReviewerSkippedStats {
        self.reviewer.borrow().skipped.clone()
    }

    /// Completion uses the accounting from real stage results. Early outcomes
    /// such as refusal and abort use the ordinary run transaction instead.
    pub fn finish(
        &self,
        mut finish: FinishRun<'_>,
        stages: &[Stage<'_>],
    ) -> Result<Option<RunStatus>, CallbackError> {
        let mut state = self.state.try_borrow_mut().map_err(|_| {
            CallbackError::Review(
                "drop the local state read borrow before finishing the run".into(),
            )
        })?;
        let Some(state) = state.as_deref_mut() else {
            return Ok(None);
        };
        let status = if finish.status == RunStatus::Completed {
            finish_review_run(state, self.id, finish, stages)?
        } else {
            let status = finish.status;
            self.reviewer
                .borrow_mut()
                .apply(state, self.id, &mut finish.metrics, self.warn);
            state.finish_run(self.id, finish)?;
            status
        };
        Ok(Some(status))
    }
}

/// Run a lane's renderer-free review body. The lane emits wire events using
/// `LocalRun::event_sink` and finishes its measured stages with `LocalRun::finish`.
/// On error, a still-running row is finalized without masking the original error.
/// The body must cooperate with cancellation; it is not dropped mid-cleanup.
pub async fn run_review_callback<T>(
    input: CallbackInput<'_>,
    repo: &str,
    stored_mode: &str,
    warn: impl Fn(&str),
    review: impl AsyncFnOnce(&LocalRun<'_>) -> Result<T, CallbackError>,
) -> Result<T, CallbackError> {
    run_review_callback_with_retention(input, repo, stored_mode, true, &warn, &warn, review).await
}

pub(super) async fn run_review_callback_with_retention<T>(
    input: CallbackInput<'_>,
    repo: &str,
    stored_mode: &str,
    retention_enabled: bool,
    warn: &dyn Fn(&str),
    diagnostic: &dyn Fn(&str),
    review: impl AsyncFnOnce(&LocalRun<'_>) -> Result<T, CallbackError>,
) -> Result<T, CallbackError> {
    let CallbackInput {
        run_id,
        state,
        cancel,
    } = input;
    let mut run = LocalRun {
        id: run_id,
        repo,
        cancel,
        state: RefCell::new(state),
        reviewer: RefCell::new(ReviewerCheckpoint::default()),
        warn,
    };
    run.check_cancelled()?;
    if let Some(state) = run.state.get_mut().as_deref_mut() {
        recover_stalled_before_review(state, retention_enabled, diagnostic);
    }
    if let Some(state) = run.state.get_mut().as_deref()
        && let Err(error) = state.start_run(StartRun {
            id: run_id,
            repo,
            mode: stored_mode,
            pr: None,
            pid: Some(i64::from(std::process::id())),
            started_at: None,
            metrics: Default::default(),
        })
    {
        if state.get_run(run_id).is_ok_and(|row| row.is_some()) {
            return Err(error.into());
        }
        warn(&format!(
            "State DB unavailable; cost guard and verifier memo disabled: {}",
            bounded(&error.to_string())
        ));
        *run.state.get_mut() = None;
    }
    let result = review(&run).await;
    if let Some(state) = run.state.get_mut().as_deref_mut() {
        let mut finalize = || -> Result<(), TransactionError> {
            if !state
                .get_run(run_id)?
                .is_some_and(|row| row.status == "running")
            {
                return Ok(());
            }
            let status = match &result {
                Ok(_) => RunStatus::Completed,
                Err(CallbackError::Cancelled) => RunStatus::Aborted,
                Err(CallbackError::Stage(CachedReviewError::Stopped(stopped)))
                    if stopped
                        .error
                        .as_ref()
                        .is_some_and(|error| error.is_aborted()) =>
                {
                    RunStatus::Aborted
                }
                Err(_) => RunStatus::Failed,
            };
            let mut finish = FinishRun {
                status,
                ..FinishRun::default()
            };
            run.reviewer
                .get_mut()
                .apply(state, run_id, &mut finish.metrics, warn);
            if status == RunStatus::Completed {
                finish_review_run(state, run_id, finish, &[]).map(|_| ())
            } else {
                state.finish_run(run_id, finish)
            }
        };
        if let Err(error) = finalize() {
            warn(&format!(
                "Run finalization failed: {}",
                bounded(&error.to_string())
            ));
        }
    }
    result
}

/// Tie the production Git context to the same cancellation observed by stages.
pub fn with_prepare_context<T>(
    git: &crate::input::git::Git,
    tmp: &Path,
    options: crate::input::git::GitOptions<'_>,
    cancel: &CancellationToken,
    diagnostic: &dyn Fn(&str),
    prepare: impl FnOnce(crate::input::git::local::PrepareContext<'_>) -> T,
) -> T {
    let cancelled = || cancel.is_cancelled() || options.cancelled.is_some_and(|check| check());
    prepare(crate::input::git::local::PrepareContext {
        git,
        tmp,
        diagnostic,
        options: crate::input::git::GitOptions {
            cancelled: Some(&cancelled),
            ..options
        },
    })
}

fn bounded(text: &str) -> String {
    revu_core::control::utf16_prefix(&text.split_whitespace().collect::<Vec<_>>().join(" "), 500)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn stalled_runs_recover_on_review_start_only_with_retention_and_a_day_of_inactivity() {
        let mut child = std::process::Command::new("/bin/sh")
            .args(["-c", "exit 0"])
            .spawn()
            .unwrap();
        let pid = child.id();
        assert!(child.wait().unwrap().success());
        for (enabled, fails) in [(false, false), (true, false), (true, true)] {
            let mut db = StateDb::open(":memory:").unwrap();
            let now = chrono::Utc::now();
            for (id, hours) in [("old", 24), ("recent", 23)] {
                db.connection().execute("INSERT INTO runs (id, repo, mode, started_at, updated_at, pid) VALUES (?1, 'o/r', 'branch', ?2, ?2, ?3)",
                    rusqlite::params![id, (now - chrono::TimeDelta::hours(hours)).to_rfc3339(), pid]).unwrap();
            }
            if fails {
                db.connection().execute_batch("CREATE TEMP TRIGGER recovery_fails BEFORE UPDATE ON runs WHEN OLD.id = 'old' BEGIN SELECT RAISE(ABORT, 'fixture failure'); END").unwrap();
            }
            let diagnostics = RefCell::new(Vec::new());
            run_review_callback_with_retention(
                CallbackInput {
                    run_id: "new-review",
                    state: Some(&mut db),
                    cancel: &CancellationToken::new(),
                },
                "o/r",
                "branch",
                enabled,
                &|warning| panic!("{warning}"),
                &|warning| diagnostics.borrow_mut().push(warning.to_owned()),
                async |run| {
                    let db = run.state().unwrap();
                    for (id, status) in [
                        (
                            "old",
                            if enabled && !fails {
                                "aborted"
                            } else {
                                "running"
                            },
                        ),
                        ("recent", "running"),
                        ("new-review", "running"),
                    ] {
                        assert_eq!(db.get_run(id).unwrap().unwrap().status, status);
                    }
                    Ok(())
                },
            )
            .await
            .unwrap();
            let expected: &[&str] = if fails {
                &["warning: stalled-run recovery unavailable; review continues"]
            } else {
                &[]
            };
            assert_eq!(diagnostics.into_inner(), expected);
        }
    }
}
