//! Git execution and revision resolution shared by repository input builders.

pub mod callers;
pub mod local;
mod policy;
pub mod snapshot;
pub use policy::PR_COMPARISON_LIMIT;
pub(crate) use policy::{SAFE_OBJECT_ARGS, probe_no_lazy_fetch};

use crate::diff::parse::parse_name_status;
use base64::{Engine, engine::general_purpose::STANDARD};
use revu_core::child_env::{ChildEnv, allowlisted_git_env, checkout_command, sanitized_git_env};
use revu_core::control::js_whitespace;
use revu_core::input::repo_contracts::PreparedChange;
use sha1::Sha1;
use sha2::{Digest, Sha256};
use std::ffi::{OsStr, OsString};
use std::io::{self, Read, Write};
use std::os::unix::process::CommandExt;
use std::path::Path;
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::mpsc::{self, SyncSender};
use std::time::{Duration, Instant};
use thiserror::Error;

const DIAGNOSTIC_LIMIT: usize = 4_000;
const TICK: Duration = Duration::from_millis(5);

#[derive(Debug, Error)]
pub enum GitError {
    #[error("{0}")]
    Io(#[from] io::Error),
    #[error("git {command} failed (exit {code}): {stderr}")]
    Exit {
        command: String,
        code: i32,
        stderr: String,
    },
    #[error("git timed out after {millis}ms: {command}")]
    Timeout { millis: u128, command: String },
    #[error("git {0} exceeded its output limit")]
    OutputLimit(&'static str),
    #[error("cannot resolve repository identity: {0}")]
    RepositoryIdentity(#[source] Box<GitError>),
    #[error("git preparation cancelled")]
    Cancelled,
    #[error("could not resolve revision {revision:?}: {source}")]
    Revision {
        revision: String,
        source: Box<GitError>,
    },
    #[error("could not resolve base ref; pass an explicit base")]
    BaseUnavailable,
    #[error(
        "could not find merge-base for {base} and {head}; histories may be unrelated: {source}"
    )]
    MergeBase {
        base: String,
        head: String,
        source: Box<GitError>,
    },
    #[error("invalid git object id")]
    InvalidObjectId,
    #[error("PR Git policy: {0}")]
    Policy(&'static str),
    #[error("PR comparison Git output exceeded its bound ({bytes} bytes; maximum 64 MiB)")]
    ComparisonLimit { bytes: usize },
}

impl GitError {
    pub fn is_cancelled(&self) -> bool {
        matches!(self, Self::Cancelled)
    }
}

#[derive(Default, Clone, Copy)]
pub struct GitOptions<'a> {
    pub stdin: Option<&'a [u8]>,
    pub stdout_limit: Option<usize>,
    pub stderr_limit: Option<usize>,
    pub timeout: Option<Duration>,
    pub cancelled: Option<&'a dyn Fn() -> bool>,
}

pub(crate) fn git_options(stdout_limit: usize) -> GitOptions<'static> {
    GitOptions {
        stdout_limit: Some(stdout_limit),
        timeout: Some(Duration::from_secs(10)),
        ..GitOptions::default()
    }
}

/// Bounded process output, including the prefix when an output limit stops Git.
pub(crate) struct GitOutput {
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
    pub status: Option<ExitStatus>,
    command: String,
}

impl GitOutput {
    fn into_bytes(self) -> Result<Option<Vec<u8>>, GitError> {
        let Some(status) = self.status else {
            return Ok(None);
        };
        if !status.success() {
            return Err(GitError::Exit {
                command: self.command,
                code: status.code().unwrap_or(-1),
                stderr: bounded(&String::from_utf8_lossy(&self.stderr)),
            });
        }
        Ok(Some(self.stdout))
    }
}

#[derive(Clone)]
pub struct Git {
    env: ChildEnv,
    remote_env: ChildEnv,
    fetch_address: Option<String>,
    executable: OsString,
    policy: policy::Policy,
}

impl std::fmt::Debug for Git {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Git").finish_non_exhaustive()
    }
}

impl Default for Git {
    fn default() -> Self {
        Self::new(&std::env::vars_os().collect())
    }
}

impl Git {
    pub fn new(env: &ChildEnv) -> Self {
        Self {
            env: allowlisted_git_env(|key| env.get(OsStr::new(key)).cloned()),
            remote_env: sanitized_git_env(env),
            fetch_address: None,
            executable: "git".into(),
            policy: policy::Policy::Local,
        }
    }

    pub(crate) fn fetch_address(&self) -> &str {
        self.fetch_address.as_deref().unwrap_or("origin")
    }

    pub(crate) fn for_app_fetch(&self, env: &ChildEnv, repo: &str, token: &str) -> Self {
        let mut git = self.clone();
        git.fetch_address = Some(format!("https://github.com/{repo}.git"));
        let encoded = STANDARD.encode(format!("x-access-token:{token}"));
        let header = format!("Authorization: Basic {encoded}");
        git.remote_env = env.clone();
        git.remote_env.extend([
            ("GIT_ASKPASS".into(), "".into()),
            ("GIT_TERMINAL_PROMPT".into(), "0".into()),
            ("GIT_ALLOW_PROTOCOL".into(), "https".into()),
            ("GIT_TRACE2".into(), "0".into()),
            ("GIT_TRACE2_EVENT".into(), "0".into()),
            ("GIT_TRACE2_PERF".into(), "0".into()),
            ("REVU_GIT_AUTH".into(), header.into()),
        ]);
        git
    }

    pub(crate) fn with_c_locale(&self) -> Self {
        let mut git = self.clone();
        git.env.insert("LC_ALL".into(), "C".into());
        git
    }

    /// Use an explicit trusted executable, e.g. a controlled fixture child.
    pub fn with_executable(mut self, executable: impl Into<OsString>) -> Self {
        self.executable = executable.into();
        self
    }

    /// `None` means output exceeded its bound. No truncated prefix escapes.
    pub fn bytes<S: AsRef<OsStr>>(
        &self,
        cwd: &Path,
        args: &[S],
        options: GitOptions<'_>,
    ) -> Result<Option<Vec<u8>>, GitError> {
        self.policy.execute(self, cwd, args, options)?.into_bytes()
    }

    /// Model tools can display bounded output; strict input callers use `bytes`.
    pub(crate) fn tool_output<S: AsRef<OsStr>>(
        &self,
        cwd: &Path,
        args: &[S],
        options: GitOptions<'_>,
    ) -> Result<GitOutput, GitError> {
        self.policy.execute(self, cwd, args, options)
    }

    fn raw_bytes<S: AsRef<OsStr>>(
        &self,
        cwd: &Path,
        args: &[S],
        options: GitOptions<'_>,
        total_remaining: Option<usize>,
    ) -> Result<Option<Vec<u8>>, GitError> {
        self.raw_output(cwd, args, options, total_remaining)?
            .into_bytes()
    }

    fn raw_output<S: AsRef<OsStr>>(
        &self,
        cwd: &Path,
        args: &[S],
        options: GitOptions<'_>,
        mut total_remaining: Option<usize>,
    ) -> Result<GitOutput, GitError> {
        check_cancelled(options.cancelled)?;
        let started = Instant::now();
        let command = || {
            args.iter()
                .map(|arg| arg.as_ref().to_string_lossy())
                .collect::<Vec<_>>()
                .join(" ")
        };
        if options.timeout == Some(Duration::ZERO) {
            return Err(GitError::Timeout {
                millis: 0,
                command: command(),
            });
        }
        let mut child = checkout_command(&self.executable, &self.env, cwd)
            .ok_or_else(|| io::Error::from_raw_os_error(libc::ENOENT))?
            .args([
                "-c",
                "core.quotePath=false",
                "-c",
                "diff.mnemonicPrefix=false",
                "-c",
                "diff.noprefix=false",
            ])
            .args(args)
            .process_group(0)
            .stdin(if options.stdin.is_some() {
                Stdio::piped()
            } else {
                Stdio::null()
            })
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()?;
        let (tx, rx) = mpsc::sync_channel(2);
        spawn_reader(child.stdout.take().expect("piped stdout"), 0, tx.clone());
        spawn_reader(child.stderr.take().expect("piped stderr"), 1, tx.clone());
        let mut pending = 2;
        if let Some(input) = options.stdin {
            pending += 1;
            let mut stdin = child.stdin.take().expect("piped stdin");
            let input = input.to_vec();
            std::thread::spawn(move || {
                let result = stdin.write_all(&input);
                drop(stdin);
                let _ = tx.send(Event::Input(result));
            });
        }
        let mut stderr = Vec::new();
        let mut stdout = Vec::new();
        let mut input_error: Option<io::Error> = None;
        let result = loop {
            if let Err(error) = check_cancelled(options.cancelled) {
                break Err(error);
            }
            let remaining = options
                .timeout
                .map(|limit| limit.saturating_sub(started.elapsed()));
            if remaining == Some(Duration::ZERO) {
                break Err(GitError::Timeout {
                    millis: options.timeout.unwrap().as_millis(),
                    command: command(),
                });
            }
            if pending == 0 {
                match child.try_wait() {
                    Ok(Some(status)) => {
                        if status.success()
                            && let Some(error) = input_error
                        {
                            return Err(error.into());
                        }
                        return Ok(GitOutput {
                            stdout,
                            stderr,
                            status: Some(status),
                            command: if status.success() {
                                String::new()
                            } else {
                                command()
                            },
                        });
                    }
                    Ok(None) => (),
                    Err(error) => break Err(error.into()),
                }
            }
            let wait = remaining.map_or(TICK, |time| time.min(TICK));
            match rx.recv_timeout(wait) {
                Ok(Event::Data(stream, bytes)) => {
                    let mut capped = false;
                    let mut bytes = bytes.as_slice();
                    if let Some(remaining) = &mut total_remaining {
                        capped = bytes.len() > *remaining;
                        bytes = &bytes[..bytes.len().min(*remaining)];
                        *remaining -= bytes.len();
                    }
                    let (output, limit) = if stream == 0 {
                        (&mut stdout, options.stdout_limit)
                    } else {
                        (&mut stderr, options.stderr_limit)
                    };
                    capped |= exceeds(output, bytes, limit);
                    let limit = limit.unwrap_or(if stream == 0 {
                        usize::MAX
                    } else {
                        DIAGNOSTIC_LIMIT * 4 + 1
                    });
                    output.extend(&bytes[..bytes.len().min(limit.saturating_sub(output.len()))]);
                    if capped {
                        break Ok(GitOutput {
                            stdout,
                            stderr,
                            status: None,
                            command: String::new(),
                        });
                    }
                }
                Ok(Event::End) => pending -= 1,
                Ok(Event::Input(result)) => {
                    input_error = result.err();
                    pending -= 1;
                }
                Ok(Event::Error(error)) => break Err(error.into()),
                Err(mpsc::RecvTimeoutError::Timeout) => (),
                Err(mpsc::RecvTimeoutError::Disconnected) if pending == 0 => {
                    std::thread::sleep(wait)
                }
                Err(mpsc::RecvTimeoutError::Disconnected) => {
                    break Err(io::Error::other("git child output was lost").into());
                }
            }
        };
        stop_and_reap(&mut child);
        result
    }

    pub fn text(
        &self,
        cwd: &Path,
        args: &[&str],
        options: GitOptions<'_>,
    ) -> Result<Option<String>, GitError> {
        self.bytes(cwd, args, options)
            .map(|output| output.map(|bytes| String::from_utf8_lossy(&bytes).into_owned()))
    }

    pub fn prepared_changes(
        &self,
        cwd: &Path,
        range: &[&str],
        options: GitOptions<'_>,
    ) -> Result<Option<Vec<PreparedChange>>, GitError> {
        let mut args = vec![
            "diff",
            "--no-ext-diff",
            "--name-status",
            "-z",
            "--find-renames",
            "--find-copies-harder",
        ];
        args.extend_from_slice(range);
        self.text(cwd, &args, options)
            .map(|out| out.map(|out| parse_name_status(&out)))
    }

    pub fn resolve_commit(
        &self,
        cwd: &Path,
        revision: &str,
        options: GitOptions<'_>,
    ) -> Result<String, GitError> {
        self.resolve(cwd, revision, "commit", options)
    }

    pub fn resolve_tree(
        &self,
        cwd: &Path,
        revision: &str,
        options: GitOptions<'_>,
    ) -> Result<String, GitError> {
        self.resolve(cwd, revision, "tree", options)
    }

    fn resolve(
        &self,
        cwd: &Path,
        revision: &str,
        kind: &str,
        options: GitOptions<'_>,
    ) -> Result<String, GitError> {
        let expression = format!("{revision}^{{{kind}}}");
        let expression = if revision.is_empty() { "" } else { &expression };
        match self.object_id(
            cwd,
            &["rev-parse", "--verify", "--end-of-options", expression],
            options,
        ) {
            Err(source @ (GitError::Exit { .. } | GitError::InvalidObjectId)) => {
                Err(GitError::Revision {
                    revision: revision.into(),
                    source: Box::new(source),
                })
            }
            other => other,
        }
    }

    pub fn resolve_base(
        &self,
        cwd: &Path,
        explicit: Option<&str>,
        options: GitOptions<'_>,
    ) -> Result<String, GitError> {
        if let Some(revision) = explicit {
            return self.resolve_commit(cwd, revision, options);
        }
        for revision in [
            "origin/HEAD",
            "origin/main",
            "origin/master",
            "main",
            "master",
        ] {
            match self.resolve_commit(cwd, revision, options) {
                Err(GitError::Revision { .. }) => (),
                result => return result,
            }
        }
        Err(GitError::BaseUnavailable)
    }

    /// Merge the histories of two previously resolved commits, not moving refs.
    pub fn merge_base(
        &self,
        cwd: &Path,
        base: &str,
        head: &str,
        options: GitOptions<'_>,
    ) -> Result<String, GitError> {
        if !is_git_object_id(base) || !is_git_object_id(head) {
            return Err(GitError::InvalidObjectId);
        }
        match self.object_id(cwd, &["merge-base", base, head], options) {
            Err(source @ (GitError::Exit { .. } | GitError::InvalidObjectId)) => {
                Err(GitError::MergeBase {
                    base: base.into(),
                    head: head.into(),
                    source: Box::new(source),
                })
            }
            other => other,
        }
    }

    fn object_id(
        &self,
        cwd: &Path,
        args: &[&str],
        options: GitOptions<'_>,
    ) -> Result<String, GitError> {
        self.text(
            cwd,
            args,
            GitOptions {
                stdout_limit: Some(options.stdout_limit.unwrap_or(65)),
                ..options
            },
        )?
        .map(|s| s.trim_end_matches(js_whitespace).to_owned())
        .filter(|s| is_git_object_id(s))
        .ok_or(GitError::InvalidObjectId)
    }
}

pub(crate) fn tree_fields(record: &str) -> Option<(&str, &str, &str, &str)> {
    let (metadata, path) = record.split_once('\t')?;
    let mut parts = metadata.split(' ');
    let (mode, kind, oid) = (parts.next()?, parts.next()?, parts.next()?);
    (parts.next().is_none() && is_git_object_id(oid)).then_some((mode, kind, oid, path))
}

pub fn is_git_object_id(oid: &str) -> bool {
    matches!(oid.len(), 40 | 64) && oid.bytes().all(|c| matches!(c, b'0'..=b'9' | b'a'..=b'f'))
}

pub(crate) fn is_git_sha1(oid: &str) -> bool {
    oid.len() == 40 && is_git_object_id(oid)
}

pub(crate) fn matches_git_blob_id(bytes: &[u8], oid: &str) -> bool {
    fn digest<D: Digest>(header: &str, bytes: &[u8]) -> String {
        let mut hash = D::new();
        hash.update(header);
        hash.update(bytes);
        revu_core::digest::lower_hex(&hash.finalize())
    }

    let header = format!("blob {}\0", bytes.len());
    match oid.len() {
        40 => digest::<Sha1>(&header, bytes) == oid,
        64 => digest::<Sha256>(&header, bytes) == oid,
        _ => false,
    }
}

pub(crate) fn check_cancelled(cancelled: Option<&dyn Fn() -> bool>) -> Result<(), GitError> {
    if cancelled.is_some_and(|check| check()) {
        Err(GitError::Cancelled)
    } else {
        Ok(())
    }
}

pub(crate) fn bounded(value: &str) -> String {
    let mut count = 0;
    for (offset, ch) in value.char_indices() {
        count += ch.len_utf16();
        if count > DIAGNOSTIC_LIMIT {
            return format!("{}…", &value[..offset]);
        }
    }
    value.into()
}

fn exceeds(current: &[u8], next: &[u8], limit: Option<usize>) -> bool {
    limit.is_some_and(|limit| next.len() > limit.saturating_sub(current.len()))
}

pub(crate) fn kill_process_group(pid: u32) {
    let _ = Command::new("/bin/kill")
        .args(["-KILL", "--", &format!("-{pid}")])
        .env_clear()
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
}

pub(crate) fn stop_and_reap(child: &mut Child) {
    kill_process_group(child.id());
    let _ = child.kill();
    let _ = child.wait();
}

enum Event {
    Data(usize, Vec<u8>),
    End,
    Error(io::Error),
    Input(io::Result<()>),
}

fn spawn_reader(mut pipe: impl Read + Send + 'static, stream: usize, tx: SyncSender<Event>) {
    std::thread::spawn(move || {
        let mut buf = [0; 8192];
        loop {
            let event = match pipe.read(&mut buf) {
                Ok(0) => Event::End,
                Ok(n) => Event::Data(stream, buf[..n].to_vec()),
                Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                Err(e) => Event::Error(e),
            };
            let done = !matches!(event, Event::Data(..));
            if tx.send(event).is_err() || done {
                break;
            }
        }
    });
}
