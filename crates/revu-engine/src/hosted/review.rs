//! Sequence admission, worker isolation, accounting, validation and publication.

use std::{future::Future, time::Duration};

use tokio::time::{Instant, sleep_until};
use tokio_util::sync::CancellationToken;

use super::{
    admission::{AuthorizedRepo, InferenceConfig, OperatorConfig},
    contracts::{
        HostedError, HostedInference, HostedResult, MAX_JOB_SECONDS, PrIdentity,
        PublicationReceipt, ReviewOutcome, ReviewRequest, RunIdentity, WorkerLauncher,
    },
    inference::DirectHostedInference,
    launcher::DockerLauncher,
    publication, result, source,
    state::HostedState,
    transport::{GitHubApi, GitHubClient},
};

const CANCELLED: HostedError = HostedError("hosted review cancelled");
pub(super) const TIMED_OUT: HostedError = HostedError("hosted review timed out");

pub async fn run(
    config: &OperatorConfig,
    request: ReviewRequest,
    cancel: CancellationToken,
) -> HostedResult<ReviewOutcome> {
    let cancel = cancel.child_token();
    let deadline = Instant::now() + Duration::from_secs(MAX_JOB_SECONDS);
    with_deadline(
        deadline,
        &cancel,
        run_job(config, request, &cancel, deadline),
    )
    .await
}

async fn with_deadline<T>(
    deadline: Instant,
    cancel: &CancellationToken,
    job: impl Future<Output = HostedResult<T>>,
) -> HostedResult<T> {
    tokio::pin!(job);
    tokio::select! {
        biased;
        () = sleep_until(deadline) => {
            let requested = cancel.is_cancelled();
            // Do not drop an in-flight worker lifecycle, accounting, or write.
            cancel.cancel();
            match job.await {
                // This deadline caused the cancellation, so name it. Any other
                // error, or a confirmed outcome, matters more than the deadline.
                Err(error) if !requested && error.0.contains("cancelled") => Err(TIMED_OUT),
                settled => settled,
            }
        }
        outcome = &mut job => outcome,
    }
}

async fn run_job(
    config: &OperatorConfig,
    request: ReviewRequest,
    cancel: &CancellationToken,
    deadline: Instant,
) -> HostedResult<ReviewOutcome> {
    check_cancel(cancel)?;
    let repo = config.authorize(&request)?;
    if !cfg!(target_os = "linux") {
        return Err(HostedError("hosted review requires a Linux controller"));
    }
    let mut state = HostedState::open(config.state_dir())?;
    let api = cancellable(cancel, GitHubClient::new(config, &repo)).await?;
    let identity = cancellable(cancel, api.snapshot(request.pr)).await?;
    let launcher = DockerLauncher::new(config.worker_image())?;
    let inference = DirectHostedInference::new(config.inference())?;
    let (_, outcome) = run_admitted(
        &mut state,
        ReviewServices {
            api: &api,
            launcher: &launcher,
            inference: &inference,
        },
        config.inference(),
        &repo,
        identity,
        cancel,
        deadline,
        async |state, run, body, cancel| {
            publication::publish(&api, state, run, body, cancel, deadline).await
        },
    )
    .await?;
    Ok(outcome)
}

#[doc(hidden)]
pub struct ReviewServices<'a> {
    pub api: &'a dyn GitHubApi,
    pub launcher: &'a dyn WorkerLauncher,
    pub inference: &'a dyn HostedInference,
}

// Offline acceptance replaces only the external services; cleanup, accounting,
// validation and the preview-versus-post decision use the production path.
#[doc(hidden)]
#[allow(clippy::too_many_arguments)]
pub async fn run_admitted(
    state: &mut HostedState,
    ReviewServices {
        api,
        launcher,
        inference,
    }: ReviewServices<'_>,
    limits: &InferenceConfig,
    repo: &AuthorizedRepo,
    identity: PrIdentity,
    cancel: &CancellationToken,
    deadline: Instant,
    publish: impl AsyncFnOnce(
        &mut HostedState,
        &RunIdentity,
        &str,
        &CancellationToken,
    ) -> HostedResult<PublicationReceipt>,
) -> HostedResult<(RunIdentity, ReviewOutcome)> {
    check_cancel(cancel)?;
    let run = identity.new_run();
    if !run.is_valid() {
        return Err(HostedError("invalid hosted run identity"));
    }
    if repo.post {
        state.check_publication(&run)?;
    }
    // Launch verifies containment before any source is fetched or sent.
    let mut worker = launcher.launch(run.clone(), cancel.clone()).await?;
    let materialized = async {
        check_cancel(cancel)?;
        let brokered = source::fetch_source(api, &run, identity.changed_files, cancel).await?;
        if brokered.scope.run != run {
            return Err(HostedError(
                "hosted source scope does not match admitted run",
            ));
        }
        check_cancel(cancel)?;
        let evidence = worker.materialize(brokered.input, cancel.clone()).await?;
        brokered.scope.verify_worker(&evidence)?;
        Ok((brokered.scope, evidence))
    }
    .await;
    // Clean up on every path, including cancellation, before taking on spend or
    // post authority. A cleanup error takes precedence: operators must see it.
    worker.cleanup().await?;
    let (scope, evidence) = materialized?;
    check_cancel(cancel)?;
    let reserve = inference.reserve_microusd(&evidence.diff)?;
    check_cancel(cancel)?;
    state.reserve(
        &run,
        reserve,
        limits.per_run_microusd(),
        limits.daily_microusd(),
    )?;
    if Instant::now() >= deadline {
        state.reconcile(&run, Some(0))?;
        return Err(TIMED_OUT);
    }
    let metered = inference.review(&evidence, cancel.clone()).await;
    state.reconcile(&run, metered.actual_microusd)?;
    check_cancel(cancel)?;
    let preview = result::validate(&scope, metered.result?)?;
    check_cancel(cancel)?;
    let publication = if repo.post {
        Some(publish(state, &run, &preview.body, cancel).await?)
    } else {
        None
    };
    Ok((
        run,
        ReviewOutcome {
            preview,
            publication,
        },
    ))
}

fn check_cancel(cancel: &CancellationToken) -> HostedResult<()> {
    if cancel.is_cancelled() {
        Err(CANCELLED)
    } else {
        Ok(())
    }
}

// Read-only exchanges may be dropped. Worker, spend, and publication phases
// instead own cancellation and return only after their obligations settle.
async fn cancellable<T>(
    cancel: &CancellationToken,
    future: impl Future<Output = HostedResult<T>>,
) -> HostedResult<T> {
    tokio::select! {
        biased;
        () = cancel.cancelled() => Err(CANCELLED),
        result = future => result,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test(start_paused = true)]
    async fn deadline_is_named_without_hiding_a_settled_result() {
        const LIMIT: Duration = Duration::from_secs(5);
        for (settled, expected) in [
            (Err(CANCELLED), Err(TIMED_OUT.0)),
            (
                Err(HostedError("hosted worker cancelled")),
                Err(TIMED_OUT.0),
            ),
            (Err(HostedError("cleanup failed")), Err("cleanup failed")),
            (Ok(42), Ok(42)),
        ] {
            let cancel = CancellationToken::new();
            let result = with_deadline(Instant::now() + LIMIT, &cancel, async {
                cancel.cancelled().await;
                settled
            })
            .await;
            assert_eq!(result.map_err(|error| error.0), expected);
        }

        // An operator's earlier cancellation is not reported as a deadline.
        let cancel = CancellationToken::new();
        cancel.cancel();
        let result: HostedResult<()> = with_deadline(Instant::now() + LIMIT, &cancel, async {
            tokio::time::sleep(LIMIT * 2).await;
            Err(CANCELLED)
        })
        .await;
        assert_eq!(result.unwrap_err().0, CANCELLED.0);
    }
}
