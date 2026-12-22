//! Sequence admission, worker isolation, accounting, validation and publication.

use std::{future::Future, time::Duration};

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

pub async fn run(
    config: &OperatorConfig,
    request: ReviewRequest,
    cancel: CancellationToken,
) -> HostedResult<ReviewOutcome> {
    let job_cancel = cancel.child_token();
    let job = run_job(config, request, &job_cancel);
    tokio::pin!(job);
    tokio::select! {
        biased;
        () = tokio::time::sleep(Duration::from_secs(MAX_JOB_SECONDS)) => {
            // Do not drop an in-flight worker lifecycle, accounting, or write.
            job_cancel.cancel();
            job.await?;
            Err(HostedError("hosted review timed out"))
        }
        outcome = &mut job => outcome,
    }
}

async fn run_job(
    config: &OperatorConfig,
    request: ReviewRequest,
    cancel: &CancellationToken,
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
        async |state, run, body, cancel| publication::publish(&api, state, run, body, cancel).await,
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
