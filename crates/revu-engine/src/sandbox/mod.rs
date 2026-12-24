//! Run repository-controlled commands only inside a disposable Docker sandbox.
mod archive;
mod docker;

use std::{
    fs::File,
    future::Future,
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};

use docker::Docker;
use tokio::{
    io::AsyncReadExt,
    sync::{Mutex, OnceCell},
    time::Instant,
};
use tokio_util::sync::CancellationToken;

struct PendingRemoval {
    name: String,
    id: Option<String>,
}

static SERIAL: Mutex<Option<PendingRemoval>> = Mutex::const_new(None);
type Readiness = OnceCell<Result<(Docker, u32), String>>;
static READY: Readiness = OnceCell::const_new();
// Leave a margin for creation and cleanup before another process may reap a run.
const MAX_RUN: Duration = Duration::from_secs(40 * 60);

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SandboxOutcome {
    /// The command started and exited normally (possibly nonzero).
    Finished,
    TimedOut,
    Cancelled,
    OutputLimit,
    OutOfMemory,
    /// Docker, source preparation, startup, or another infrastructure failure.
    Unavailable(String),
}

#[derive(Debug)]
pub struct SandboxResult {
    pub outcome: SandboxOutcome,
    pub exit_code: Option<i32>,
    /// Combined length of these byte buffers never exceeds the requested limit.
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
    /// False means a container may remain; callers must not accept verification.
    /// True also covers failures before any container was created.
    pub removal_confirmed: bool,
}

impl SandboxResult {
    fn new(outcome: SandboxOutcome) -> Self {
        Self {
            outcome,
            exit_code: None,
            stdout: Vec::new(),
            stderr: Vec::new(),
            removal_confirmed: true,
        }
    }

    fn unavailable(reason: impl Into<String>) -> Self {
        Self::new(SandboxOutcome::Unavailable(reason.into()))
    }
}

/// Run `argv` as separate arguments in an already-installed local image.
/// Dropping the future requests cancellation; a supervisor retains ownership of
/// the container and the process-wide permit until removal has been attempted.
pub async fn run(
    image: &str,
    argv: &[String],
    checkout: &Path,
    timeout: Duration,
    output_limit: usize,
    cancel: &CancellationToken,
) -> SandboxResult {
    if argv.is_empty() || argv[0].is_empty() || image.is_empty() {
        return SandboxResult::unavailable("Docker image and command are required");
    }
    if !valid_executable(&argv[0]) {
        return SandboxResult::unavailable("invalid sandbox executable name");
    }
    if timeout > MAX_RUN {
        return SandboxResult::unavailable("sandbox time limit exceeds 40 minutes");
    }
    let cancel = cancel.child_token();
    let _guard = cancel.clone().drop_guard();
    let image = image.to_owned();
    let argv = argv.to_owned();
    let checkout = checkout.to_owned();
    let task = tokio::spawn(async move {
        let mut pending = tokio::select! {
            biased;
            () = cancel.cancelled() => return SandboxResult::new(SandboxOutcome::Cancelled),
            permit = SERIAL.lock() => permit,
        };
        let deadline = Instant::now() + timeout;
        let Ok(checkout) = checkout.canonicalize() else {
            return SandboxResult::unavailable("checkout directory unavailable");
        };
        let (docker, cpus) =
            match ready(&READY, &cancel, deadline, || Docker::resolve(&checkout)).await {
                Ok(ready) => ready,
                Err(result) => return result,
            };
        if !docker.safe_for(&checkout) {
            return SandboxResult::unavailable("Docker client PATH overlaps the checkout");
        }
        execute(
            docker,
            *cpus,
            image,
            argv,
            checkout,
            deadline,
            output_limit,
            &cancel,
            &mut pending,
        )
        .await
    });
    task.await.unwrap_or_else(|_| {
        let mut result = SandboxResult::unavailable("sandbox supervisor failed");
        result.removal_confirmed = false;
        result
    })
}

pub(crate) fn valid_executable(name: &str) -> bool {
    !name.is_empty() && !name.starts_with('-')
}

fn stopped(cancel: &CancellationToken, deadline: Instant) -> Option<SandboxOutcome> {
    if cancel.is_cancelled() {
        Some(SandboxOutcome::Cancelled)
    } else if Instant::now() >= deadline {
        Some(SandboxOutcome::TimedOut)
    } else {
        None
    }
}

async fn before_create<T>(
    cancel: &CancellationToken,
    deadline: Instant,
    work: impl Future<Output = T>,
) -> Result<T, SandboxResult> {
    tokio::select! {
        biased;
        () = cancel.cancelled() => Err(SandboxResult::new(SandboxOutcome::Cancelled)),
        () = tokio::time::sleep_until(deadline) => Err(SandboxResult::new(SandboxOutcome::TimedOut)),
        result = work => Ok(result),
    }
}

async fn ready<'a>(
    cache: &'a Readiness,
    cancel: &CancellationToken,
    deadline: Instant,
    resolve: impl FnOnce() -> Result<Docker, String>,
) -> Result<&'a (Docker, u32), SandboxResult> {
    // Race the whole initialization so an interrupted check leaves the cache empty.
    before_create(
        cancel,
        deadline,
        cache.get_or_init(|| async {
            let docker = resolve()?;
            let cpus = docker.ready().await?;
            Ok((docker, cpus))
        }),
    )
    .await?
    .as_ref()
    .map_err(SandboxResult::unavailable)
}

#[allow(clippy::too_many_arguments)]
async fn execute(
    docker: &Docker,
    cpus: u32,
    image: String,
    argv: Vec<String>,
    checkout: PathBuf,
    deadline: Instant,
    output_limit: usize,
    cancel: &CancellationToken,
    pending: &mut Option<PendingRemoval>,
) -> SandboxResult {
    if let Some(previous) = pending.as_mut() {
        // Retry within this run's budget; the original removal attempt below
        // is still unconditional, and an interrupted retry retains the identity.
        match before_create(
            cancel,
            deadline,
            docker.remove(&previous.name, &mut previous.id),
        )
        .await
        {
            Ok(true) => *pending = None,
            unconfirmed => {
                let mut result = unconfirmed.err().unwrap_or_else(|| {
                    SandboxResult::unavailable("previous sandbox removal could not be confirmed")
                });
                result.removal_confirmed = false;
                return result;
            }
        }
    }
    let image_id = match before_create(cancel, deadline, docker.image(&image)).await {
        Ok(Ok(id)) => id,
        Ok(Err(reason)) => return SandboxResult::unavailable(reason),
        Err(result) => return result,
    };
    let archive_cancel = cancel.child_token();
    let worker_cancel = archive_cancel.clone();
    let mut worker =
        tokio::task::spawn_blocking(move || archive::prepare(&checkout, &worker_cancel));
    let archive = tokio::select! {
        biased;
        () = cancel.cancelled() => { archive_cancel.cancel(); return SandboxResult::new(SandboxOutcome::Cancelled); }
        () = tokio::time::sleep_until(deadline) => { archive_cancel.cancel(); return SandboxResult::new(SandboxOutcome::TimedOut); }
        result = &mut worker => match result {
            Ok(Ok(file)) => file,
            Ok(Err(error)) if error.to_string().contains("archive exceeds") => return SandboxResult::unavailable(error.to_string()),
            _ => return SandboxResult::unavailable("could not prepare checkout archive"),
        },
    };
    if let Some(outcome) = stopped(cancel, deadline) {
        return SandboxResult::new(outcome);
    }
    let name = format!("revu-sandbox-{}", uuid::Uuid::new_v4());
    let marker = format!("revu-started-{}", uuid::Uuid::new_v4());
    let args = docker::create_args(&name, &image_id, cpus, &marker, &argv);
    let args: Vec<_> = args.iter().map(String::as_str).collect();
    // Retain the identity under the process-wide permit before making a Docker
    // request: the daemon can finish create after a client timeout or failure.
    let container = pending.insert(PendingRemoval { name, id: None });
    container.id = match docker.output(&args).await {
        Err(crate::tools::process::ProcessError::Spawn) => {
            // The client never started, so no create request reached the daemon.
            *pending = None;
            return SandboxResult::unavailable(
                "could not start Docker client for container create",
            );
        }
        Ok(output) if !output.truncated && output.exit_code == 0 => {
            let id = output.stdout.trim();
            docker::hex_id(id).then(|| id.to_owned())
        }
        _ => None,
    };
    let created = container.id.is_some();
    let mut result = if let Some(outcome) = stopped(cancel, deadline) {
        SandboxResult::new(outcome)
    } else if let Some(id) = &container.id {
        attach(docker, id, &marker, archive, deadline, output_limit, cancel).await
    } else {
        SandboxResult::unavailable("Docker could not create the sandbox")
    };
    result.removal_confirmed = docker.remove(&container.name, &mut container.id).await;
    if result.removal_confirmed {
        *pending = None;
    } else {
        let reason = if !created {
            "Docker could not create the sandbox; removal could not be confirmed"
        } else {
            "sandbox removal could not be confirmed"
        };
        result.outcome = SandboxOutcome::Unavailable(reason.into());
        result.exit_code = None;
    }
    result
}

async fn attach(
    docker: &Docker,
    id: &str,
    marker: &str,
    archive: File,
    deadline: Instant,
    limit: usize,
    cancel: &CancellationToken,
) -> SandboxResult {
    let mut command = docker.command();
    command
        .args(["container", "start", "--attach", "--interactive", "--", id])
        .stdin(Stdio::from(archive))
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .process_group(0);
    let Ok(mut child) = command.spawn() else {
        return SandboxResult::unavailable("could not start Docker client");
    };
    let pid = child.id();
    let mut stdout = child.stdout.take().expect("piped stdout");
    let mut stderr = child.stderr.take().expect("piped stderr");
    let mut out = SandboxResult::new(SandboxOutcome::Finished);
    let mut ob = [0; 8192];
    let mut eb = [0; 8192];
    let (mut od, mut ed) = (false, false);
    let marker = format!("{marker}\n");
    let cap = limit.saturating_add(marker.len());
    let outcome = loop {
        if od && ed {
            break tokio::select! {
                biased;
                () = cancel.cancelled() => SandboxOutcome::Cancelled,
                () = tokio::time::sleep_until(deadline) => SandboxOutcome::TimedOut,
                status = child.wait() => match status {
                    Ok(status) => { out.exit_code = status.code(); SandboxOutcome::Finished },
                    Err(_) => SandboxOutcome::Unavailable("Docker client wait failed".into()),
                }
            };
        }
        let remaining = cap.saturating_sub(out.stdout.len().saturating_add(out.stderr.len()));
        let (read, bytes, target, done) = tokio::select! {
            biased;
            () = cancel.cancelled() => break SandboxOutcome::Cancelled,
            () = tokio::time::sleep_until(deadline) => break SandboxOutcome::TimedOut,
            read = stdout.read(&mut ob), if !od => (read, &ob, &mut out.stdout, &mut od),
            read = stderr.read(&mut eb), if !ed => (read, &eb, &mut out.stderr, &mut ed),
        };
        let count = match read {
            Ok(0) => {
                *done = true;
                continue;
            }
            Ok(count) => count,
            Err(_) => break SandboxOutcome::Unavailable("Docker attached output failed".into()),
        };
        // Both streams share a single limit (plus the one internal startup line).
        let retained = count.min(remaining);
        target.extend_from_slice(&bytes[..retained]);
        if retained < count {
            break SandboxOutcome::OutputLimit;
        }
    };
    if outcome != SandboxOutcome::Finished {
        if let Some(pid) = pid {
            crate::input::git::kill_process_group(pid);
        }
        let _ = child.start_kill();
        let _ = child.wait().await;
    }
    out.outcome = outcome;
    let started = out
        .stderr
        .windows(marker.len())
        .position(|bytes| bytes == marker.as_bytes())
        .map(|position| {
            out.stderr.drain(position..position + marker.len());
        })
        .is_some();
    if out.stdout.len() > limit {
        out.stdout.truncate(limit);
        if out.outcome == SandboxOutcome::Finished {
            out.outcome = SandboxOutcome::OutputLimit;
        }
    }
    let remaining = limit - out.stdout.len();
    if out.stderr.len() > remaining {
        out.stderr.truncate(remaining);
        if out.outcome == SandboxOutcome::Finished {
            out.outcome = SandboxOutcome::OutputLimit;
        }
    }
    if out.outcome == SandboxOutcome::Finished {
        out.outcome = match docker.state(id).await {
            Ok(state) if state.oom_killed => SandboxOutcome::OutOfMemory,
            // The marker precedes exec, so shell execution failures are
            // indistinguishable from commands that themselves exit 126/127.
            Ok(state)
                if started
                    && !matches!(state.exit_code, 126 | 127)
                    && !state.running
                    && state.error.is_empty()
                    && out.exit_code == Some(state.exit_code) =>
            {
                SandboxOutcome::Finished
            }
            _ => SandboxOutcome::Unavailable(
                "sandbox command did not start or Docker did not confirm its exit".into(),
            ),
        };
    }
    if out.outcome != SandboxOutcome::Finished {
        out.exit_code = None;
    }
    out
}

/// Test the real stale-container recovery with an injected clock, without waiting
/// 45 minutes in CI. Not available in production builds.
#[cfg(feature = "test-support")]
#[doc(hidden)]
pub async fn reap_stale_for_test(
    checkout: &Path,
    now: chrono::DateTime<chrono::Utc>,
    owned_names: &[String],
) -> Result<(), String> {
    let _permit = SERIAL.lock().await;
    Docker::resolve(checkout)?
        .reap_stale(now, |name| owned_names.iter().any(|owned| owned == name))
        .await
}

#[cfg(test)]
mod tests;
