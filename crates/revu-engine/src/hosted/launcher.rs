//! Disposable, local Docker worker. No source is sent until both inspect and Ready pass.

mod docker;
mod wire;

use super::{admission::validate_image, contracts::*};
use std::{path::Path, process::Stdio, time::Duration};
use tokio::{
    process::{Child, ChildStdout},
    task::JoinHandle,
    time::Instant,
};
use tokio_util::sync::CancellationToken;

const START_TIMEOUT: Duration = Duration::from_secs(60);
const REFUSAL_WAIT: Duration = Duration::from_secs(10);
const MAX_STDERR: usize = 16 * 1024;
const UNAVAILABLE: HostedError =
    HostedError("hosted Docker worker unavailable or isolation not verified");
const PROTOCOL: HostedError = HostedError("invalid hosted worker protocol");
const CANCELLED: HostedError = HostedError("hosted worker cancelled");
const TIMEOUT: HostedError = HostedError("hosted worker deadline exceeded");
const CLEANUP: HostedError = HostedError("hosted worker removal could not be verified");
const CREATE_UNCERTAIN: HostedError = HostedError(
    "hosted worker create and cleanup unconfirmed; reconcile the dedicated Docker daemon before retrying",
);

pub struct DockerLauncher {
    image: String,
    #[cfg(test)]
    after_create: Option<fn(&mut Owner, &CancellationToken)>,
}

impl DockerLauncher {
    pub fn new(image: &str) -> HostedResult<Self> {
        validate_image(image)?;
        Ok(Self {
            image: image.into(),
            #[cfg(test)]
            after_create: None,
        })
    }

    async fn start(
        &self,
        run: RunIdentity,
        cancel: CancellationToken,
        marker: Option<&Path>,
    ) -> HostedResult<Session> {
        if !run.is_valid() {
            return Err(PROTOCOL);
        }
        if cancel.is_cancelled() {
            return Err(CANCELLED);
        }
        self.start_on(docker::Docker::local()?, run, cancel, marker)
            .await
    }

    async fn start_on(
        &self,
        docker: docker::Docker,
        run: RunIdentity,
        cancel: CancellationToken,
        marker: Option<&Path>,
    ) -> HostedResult<Session> {
        let now = Instant::now();
        let deadline = now + Duration::from_secs(MAX_JOB_SECONDS);
        let startup = now + START_TIMEOUT;
        docker.verify_daemon().await?;
        // The coordinator holds its exclusive hosted state lock for this entire job.
        // The same dedicated daemon must never be shared by multiple controllers.
        docker.reap_orphans().await?;
        let image_id = docker.verify_image(&self.image).await?;
        if cancel.is_cancelled() {
            return Err(CANCELLED);
        }
        let mut owner = Owner {
            docker,
            name: format!("revu-hosted-{}", run.run_id),
            armed: true,
        };
        // Do not drop an in-flight create on cooperative cancellation; wait for
        // its bounded response so cleanup can observe the newly created container.
        let id = match owner.docker.create(&owner.name, &self.image, marker).await {
            Ok(id) => id,
            Err(docker::CommandFailure::NotSpawned) => {
                owner.armed = false;
                return Err(UNAVAILABLE);
            }
            Err(docker::CommandFailure::Unconfirmed) => {
                // Killing the CLI does not settle the daemon request. An empty
                // listing cannot establish cleanup; only observing this create
                // and then confirming removal can. Its label survives a restart.
                return Err(match owner.remove().await {
                    Ok(true) => UNAVAILABLE,
                    Ok(false) | Err(_) => CREATE_UNCERTAIN,
                });
            }
        };
        #[cfg(test)]
        if let Some(after_create) = self.after_create {
            after_create(&mut owner, &cancel);
        }
        let launch = within(startup, &cancel, async {
            owner
                .docker
                .verify_container(&owner.name, &id, &self.image, &image_id, marker)
                .await?;
            let mut child = owner
                .docker
                .command()
                .args(["container", "start", "--attach", "--interactive", &id])
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()
                .map_err(|_| UNAVAILABLE)?;
            let (stdout, stderr) = await_ready(&mut child).await?;
            Ok((child, stdout, stderr))
        })
        .await;
        match launch {
            Ok((child, stdout, stderr)) => Ok(Session {
                owner,
                run,
                deadline,
                child,
                stdout,
                stderr,
                used: false,
            }),
            Err(error) => {
                owner.remove().await?;
                Err(error)
            }
        }
    }
}

impl WorkerLauncher for DockerLauncher {
    fn launch(
        &self,
        run: RunIdentity,
        cancel: CancellationToken,
    ) -> BoxFuture<'_, HostedResult<Box<dyn WorkerSession>>> {
        Box::pin(async move {
            Ok(Box::new(self.start(run, cancel, None).await?) as Box<dyn WorkerSession>)
        })
    }
}

struct Owner {
    docker: docker::Docker,
    name: String,
    armed: bool,
}

impl Owner {
    async fn remove(&mut self) -> HostedResult<bool> {
        let observed = self.docker.remove_verified(&self.name).await?;
        self.armed = false;
        Ok(observed)
    }
}

impl Drop for Owner {
    fn drop(&mut self) {
        if !self.armed {
            return;
        }
        let docker = self.docker.clone();
        let name = self.name.clone();
        // Best effort even when the caller's async runtime is shutting down.
        // Docker's persistent ownership label lets the next start confirm removal.
        let _ = std::thread::Builder::new().spawn(move || {
            if let Ok(runtime) = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
            {
                let _ = runtime.block_on(docker.remove_verified(&name));
            }
        });
    }
}

/// Wait for the worker's own containment check to finish.
async fn await_ready(child: &mut Child) -> HostedResult<(ChildStdout, Option<Stderr>)> {
    let mut stdout = child.stdout.take().ok_or(PROTOCOL)?;
    let stderr = child.stderr.take().ok_or(PROTOCOL)?;
    let mut stderr = Stderr(tokio::spawn(async move {
        docker::read_bounded(stderr, MAX_STDERR)
            .await
            .map(|_| ())
            .map_err(|_| PROTOCOL)
    }));
    let mut stderr_open = true;
    let ready = {
        // Keep polling the same read: it may already hold part of the frame.
        let ready = wire::ready(&mut stdout);
        tokio::pin!(ready);
        tokio::select! {
            result = &mut ready => result,
            // A closed stderr before Ready is not itself a boundary failure.
            result = &mut stderr.0 => {
                result.map_err(|_| PROTOCOL)??;
                stderr_open = false;
                ready.await
            }
        }
    };
    if let Err(error) = ready {
        let status = tokio::time::timeout(REFUSAL_WAIT, child.wait()).await;
        let refused = matches!(status, Ok(Ok(status))
            if status.code() == Some(i32::from(CONTAINMENT_REFUSED_EXIT)));
        return Err(if refused { UNAVAILABLE } else { error });
    }
    Ok((stdout, stderr_open.then_some(stderr)))
}

struct Stderr(JoinHandle<HostedResult<()>>);

impl Drop for Stderr {
    fn drop(&mut self) {
        self.0.abort();
    }
}

struct Session {
    owner: Owner,
    run: RunIdentity,
    deadline: Instant,
    child: Child,
    stdout: ChildStdout,
    stderr: Option<Stderr>,
    used: bool,
}

impl WorkerSession for Session {
    fn materialize(
        &mut self,
        input: SourceInput,
        cancel: CancellationToken,
    ) -> BoxFuture<'_, HostedResult<WorkerEvidence>> {
        Box::pin(async move {
            if std::mem::replace(&mut self.used, true) || input.run != self.run {
                return Err(PROTOCOL);
            }
            within(self.deadline, &cancel, async {
                let stdin = self.child.stdin.take().ok_or(PROTOCOL)?;
                let exchange = wire::exchange(stdin, &mut self.stdout, input);
                tokio::pin!(exchange);
                // Only complete evidence earns a wait for a clean exit. Cleanup
                // removes a worker that refused or broke the protocol.
                let evidence = match self.stderr.take() {
                    Some(mut stderr) => tokio::select! {
                        result = &mut exchange => {
                            let evidence = result?;
                            (&mut stderr.0).await.map_err(|_| PROTOCOL)??;
                            evidence
                        }
                        stderr_result = &mut stderr.0 => {
                            stderr_result.map_err(|_| PROTOCOL)??;
                            exchange.await?
                        }
                    },
                    None => exchange.await?,
                };
                let status = self.child.wait().await.map_err(|_| PROTOCOL)?;
                if !status.success() {
                    return Err(PROTOCOL);
                }
                Ok(evidence)
            })
            .await
        })
    }

    fn cleanup(mut self: Box<Self>) -> BoxFuture<'static, HostedResult<()>> {
        Box::pin(async move {
            self.child.stdin.take();
            self.owner.remove().await?;
            // Reap the attach client even if a daemon-side teardown interrupted its stream.
            let _ = self.child.start_kill();
            tokio::time::timeout(docker::COMMAND_TIMEOUT, self.child.wait())
                .await
                .map_err(|_| CLEANUP)?
                .map_err(|_| CLEANUP)?;
            Ok(())
        })
    }
}

async fn within<T>(
    deadline: Instant,
    cancel: &CancellationToken,
    f: impl Future<Output = HostedResult<T>>,
) -> HostedResult<T> {
    tokio::select! {
        biased;
        _ = cancel.cancelled() => Err(CANCELLED),
        _ = tokio::time::sleep_until(deadline) => Err(TIMEOUT),
        result = f => result,
    }
}

#[cfg(test)]
mod tests;
