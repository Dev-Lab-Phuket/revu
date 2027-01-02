//! Bounded child I/O, with a supervisor that reaps even when the caller drops its future.
use revu_core::child_env::{
    ChildEnv, allowlisted_git_env, checkout_command, sanitized_child_env, sanitized_git_env,
};
use std::{ffi::OsStr, io, path::Path, process::Stdio, time::Duration};

use tokio::{
    io::AsyncReadExt,
    process::{Child, Command},
};
use tokio_util::sync::CancellationToken;

#[derive(Debug, Default)]
pub struct ProcessResult {
    pub stdout: String,
    pub stderr: String,
    pub exit_code: i32,
    pub truncated: bool,
    pub killed_for_output: bool,
}

#[derive(Debug, PartialEq, Eq)]
pub enum ProcessError {
    Aborted,
    Timeout,
    Spawn,
    Io,
}

#[derive(Clone, Copy)]
pub struct ProcessOptions<'a> {
    pub cwd: &'a Path,
    pub git: bool,
    pub timeout: Duration,
    pub max_output_bytes: usize,
    pub cancel: &'a CancellationToken,
}

pub trait ProcessRunner: Send + Sync {
    fn run<'a>(
        &'a self,
        argv: &'a [&str],
        options: ProcessOptions<'a>,
    ) -> crate::runner::contracts::BoxFuture<'a, Result<ProcessResult, ProcessError>>;
}

pub(super) struct PullRequestProcess<'a>(pub &'a crate::input::git::Git);

impl ProcessRunner for PullRequestProcess<'_> {
    fn run<'a>(
        &'a self,
        argv: &'a [&str],
        options: ProcessOptions<'a>,
    ) -> crate::runner::contracts::BoxFuture<'a, Result<ProcessResult, ProcessError>> {
        Box::pin(async move {
            use crate::input::git::{GitError, GitOptions};
            let Some(("git", args)) = argv.split_first().map(|(p, a)| (*p, a)) else {
                return Err(ProcessError::Io);
            };
            let args = args.iter().map(|a| a.to_string()).collect::<Vec<_>>();
            let cwd = options.cwd.to_owned();
            let git = self.0.clone();
            let cancel = options.cancel.child_token();
            let _guard = cancel.clone().drop_guard();
            let result = tokio::task::spawn_blocking(move || {
                let stopped = || cancel.is_cancelled();
                git.tool_output(
                    &cwd,
                    &args,
                    GitOptions {
                        stdout_limit: Some(options.max_output_bytes),
                        stderr_limit: Some(options.max_output_bytes),
                        timeout: Some(options.timeout),
                        cancelled: Some(&stopped),
                        ..Default::default()
                    },
                )
            })
            .await
            .map_err(|_| ProcessError::Io)?;
            match result {
                Ok(output) => Ok(ProcessResult {
                    stdout: String::from_utf8_lossy(&output.stdout).into_owned(),
                    stderr: String::from_utf8_lossy(&output.stderr).into_owned(),
                    exit_code: output.status.and_then(|status| status.code()).unwrap_or(1),
                    truncated: output.status.is_none(),
                    killed_for_output: output.status.is_none(),
                }),
                Err(GitError::Cancelled) => Err(ProcessError::Aborted),
                Err(GitError::Timeout { .. }) => Err(ProcessError::Timeout),
                Err(_) => Err(ProcessError::Io),
            }
        })
    }
}

pub struct SystemProcess;

impl ProcessRunner for SystemProcess {
    fn run<'a>(
        &'a self,
        argv: &'a [&str],
        options: ProcessOptions<'a>,
    ) -> crate::runner::contracts::BoxFuture<'a, Result<ProcessResult, ProcessError>> {
        Box::pin(run_process(argv, options))
    }
}

pub(super) fn command(executable: impl AsRef<OsStr>, cwd: &Path, git: bool) -> Command {
    let executable = executable.as_ref();
    let mut command = Command::new(executable);
    command.args(hook_override(executable, git));
    let env = std::env::vars_os().collect();
    let env = if git {
        sanitized_git_env(&env)
    } else {
        sanitized_child_env(&env)
    };
    command
        .current_dir(cwd)
        .env_clear()
        .envs(env)
        .kill_on_drop(true);
    command
}

/// Also stops waiting if a Direct deadline drops the dispatch future.
pub(super) async fn supervise<T: Send + 'static, F>(
    mut command: Command,
    cancel: &CancellationToken,
    timeout: Duration,
    work: F,
) -> Result<T, ProcessError>
where
    F: for<'a> FnOnce(
            &'a mut Child,
        ) -> crate::runner::contracts::BoxFuture<'a, Result<T, ProcessError>>
        + Send
        + 'static,
{
    if cancel.is_cancelled() {
        return Err(ProcessError::Aborted);
    }
    let mut child = command.spawn().map_err(|_| ProcessError::Spawn)?;
    let dropped = CancellationToken::new();
    let _guard = dropped.clone().drop_guard();
    let cancel = cancel.clone();
    let task = tokio::spawn(async move {
        let result = tokio::select! {
            biased;
            () = cancel.cancelled() => Err(ProcessError::Aborted),
            () = dropped.cancelled() => Err(ProcessError::Aborted),
            result = tokio::time::timeout(timeout, work(&mut child)) => result.unwrap_or(Err(ProcessError::Timeout)),
        };
        if !matches!(child.try_wait(), Ok(Some(_))) {
            child.start_kill().ok();
            child.wait().await.ok();
        }
        result
    });
    task.await.unwrap_or(Err(ProcessError::Io))
}

pub async fn run_process(
    argv: &[&str],
    options: ProcessOptions<'_>,
) -> Result<ProcessResult, ProcessError> {
    if options.git {
        let env = allowlisted_git_env(|key| std::env::var_os(key));
        return run_trusted_process(argv, options, &env).await;
    }
    let (program, args) = argv.split_first().ok_or(ProcessError::Io)?;
    let mut command = command(program, options.cwd, false);
    command.args(args);
    run_command(command, options).await
}

pub async fn run_trusted_process(
    argv: &[&str],
    options: ProcessOptions<'_>,
    env: &ChildEnv,
) -> Result<ProcessResult, ProcessError> {
    let (program, args) = argv.split_first().ok_or(ProcessError::Io)?;
    if options.cancel.is_cancelled() {
        return Err(ProcessError::Aborted);
    }
    let mut child =
        checkout_command(program.as_ref(), env, options.cwd).ok_or(ProcessError::Spawn)?;
    child
        .args(hook_override(program.as_ref(), options.git))
        .args(args);
    run_command(Command::from(child), options).await
}

fn hook_override(program: &OsStr, git: bool) -> &'static [&'static str] {
    match (git, program == "git") {
        (true, true) => &["-c", "core.hooksPath=/dev/null"],
        _ => &[],
    }
}

pub(crate) async fn run_command(
    mut command: Command,
    options: ProcessOptions<'_>,
) -> Result<ProcessResult, ProcessError> {
    command
        .kill_on_drop(true)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let cap = options.max_output_bytes;
    supervise(command, options.cancel, options.timeout, move |child| {
        Box::pin(collect(child, cap))
    })
    .await
}

async fn collect(child: &mut Child, cap: usize) -> Result<ProcessResult, ProcessError> {
    let mut stdout = child.stdout.take().ok_or(ProcessError::Io)?;
    let mut stderr = child.stderr.take().ok_or(ProcessError::Io)?;
    let mut out = Vec::new();
    let mut err = Vec::new();
    let (mut out_done, mut err_done, mut truncated) = (false, false, false);
    let mut kill_requested = false;
    while !out_done || !err_done {
        let (chunk, done) = tokio::select! {
            read = append(&mut stdout, &mut out, cap), if !out_done => (read, &mut out_done),
            read = append(&mut stderr, &mut err, cap), if !err_done => (read, &mut err_done),
        };
        match chunk.map_err(|_| ProcessError::Io)? {
            Chunk::More => {}
            Chunk::End => *done = true,
            Chunk::Capped => {
                *done = true;
                truncated = true;
                if !kill_requested && child.try_wait().map_err(|_| ProcessError::Io)?.is_none() {
                    child.start_kill().map_err(|_| ProcessError::Io)?;
                    kill_requested = true;
                }
            }
        }
    }
    let status = child.wait().await.map_err(|_| ProcessError::Io)?;
    Ok(ProcessResult {
        stdout: String::from_utf8_lossy(&out).into_owned(),
        stderr: String::from_utf8_lossy(&err).into_owned(),
        exit_code: status.code().unwrap_or(1),
        truncated,
        killed_for_output: kill_requested && status.code().is_none(),
    })
}

enum Chunk {
    More,
    End,
    Capped,
}
async fn append(
    reader: &mut (impl tokio::io::AsyncRead + Unpin),
    bytes: &mut Vec<u8>,
    cap: usize,
) -> io::Result<Chunk> {
    let mut buffer = [0; 8192];
    let count = reader.read(&mut buffer).await?;
    let retained = count.min(cap - bytes.len());
    bytes.extend_from_slice(&buffer[..retained]);
    Ok(if count == 0 {
        Chunk::End
    } else if count > retained {
        Chunk::Capped
    } else {
        Chunk::More
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn pr_model_git_preserves_bounded_prefix() {
        use crate::input::git::{Git, GitOptions};
        let dir = tempfile::tempdir().unwrap();
        let env = [
            ("PATH".into(), "/usr/bin:/bin".into()),
            ("HOME".into(), dir.path().as_os_str().to_owned()),
            ("XDG_CONFIG_HOME".into(), dir.path().as_os_str().to_owned()),
        ]
        .into_iter()
        .collect();
        let git = Git::new(&env);
        git.bytes(dir.path(), &["init", "--quiet"], GitOptions::default())
            .unwrap();
        std::fs::write(dir.path().join("example.txt"), "content").unwrap();
        let git = git.for_pull_request();
        let cancel = CancellationToken::new();
        let options = ProcessOptions {
            cwd: dir.path(),
            git: true,
            timeout: Duration::from_secs(10),
            max_output_bytes: 8,
            cancel: &cancel,
        };
        let args = ["status", "--short"];
        let result = PullRequestProcess(&git)
            .run(&["git", args[0], args[1]], options)
            .await
            .unwrap();
        assert_eq!(result.stdout, "?? examp");
        assert!(result.truncated && result.killed_for_output);
        assert!(
            git.bytes(
                dir.path(),
                &args,
                GitOptions {
                    stdout_limit: Some(8),
                    ..Default::default()
                }
            )
            .unwrap()
            .is_none()
        );

        let result = PullRequestProcess(&git)
            .run(
                &["git", "status", "--invalid-option"],
                ProcessOptions {
                    max_output_bytes: 8192,
                    ..options
                },
            )
            .await
            .unwrap();
        assert_eq!(result.exit_code, 129);
        assert!(result.stderr.contains("invalid-option"));
        assert!(!result.truncated && !result.killed_for_output);
    }

    #[test]
    fn local_model_git_disables_hooks_without_other_git_overrides() {
        let mut child = command("git", Path::new("."), true);
        child.args(["status", "--short"]);
        assert_eq!(
            child.as_std().get_args().collect::<Vec<_>>(),
            ["-c", "core.hooksPath=/dev/null", "status", "--short"]
        );
        assert_eq!(
            command("node", Path::new("."), true)
                .as_std()
                .get_args()
                .count(),
            0
        );
    }
}
