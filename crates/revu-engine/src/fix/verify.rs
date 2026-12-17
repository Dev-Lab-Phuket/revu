use std::{path::Path, time::Duration};

use revu_core::control::js_whitespace;
use tokio_util::sync::CancellationToken;

use crate::tools::process::{ProcessError, ProcessOptions, ProcessRunner};

pub const MAX_OUTPUT_BYTES: usize = 1_000_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VerifyStatus {
    Passed,
    Failed,
    Timeout,
    Skipped,
}

#[derive(Debug, PartialEq, Eq)]
pub struct FixVerifyResult {
    pub status: VerifyStatus,
    pub output: String,
}

pub async fn run_fix_verify(
    process: &dyn ProcessRunner,
    command: &str,
    cwd: &Path,
    timeout: Duration,
    cancel: &CancellationToken,
) -> FixVerifyResult {
    use VerifyStatus::*;
    let result = |status, output| FixVerifyResult { status, output };
    if command.trim_matches(js_whitespace).is_empty() {
        return result(Skipped, String::new());
    }
    let invalid = |reason: &str| result(Failed, reason.into());
    let Some(args) = split_command(command) else {
        return invalid("invalid verification command");
    };
    if args.first().is_none_or(String::is_empty) {
        return invalid("invalid verification command");
    }
    if cwd
        .to_str()
        .is_none_or(|path| path.bytes().any(|b| b.is_ascii_control()))
        || !cwd
            .symlink_metadata()
            .is_ok_and(|metadata| metadata.is_dir())
    {
        return invalid("invalid verification working directory");
    }
    if timeout.is_zero() {
        return invalid("invalid verification timeout");
    }
    let argv: Vec<_> = args.iter().map(String::as_str).collect();
    match process
        .run(
            &argv,
            ProcessOptions {
                cwd,
                git: false,
                timeout,
                max_output_bytes: MAX_OUTPUT_BYTES,
                cancel,
            },
        )
        .await
    {
        Ok(child) => {
            let output = match (child.stdout.is_empty(), child.stderr.is_empty()) {
                (false, false) => format!("{}\n{}", child.stdout, child.stderr),
                (true, _) => child.stderr,
                _ => child.stdout,
            };
            result(
                if child.exit_code == 0 && !child.killed_for_output && !child.truncated {
                    Passed
                } else {
                    Failed
                },
                String::from_utf8_lossy(&output.as_bytes()[..output.len().min(MAX_OUTPUT_BYTES)])
                    .into_owned(),
            )
        }
        Err(ProcessError::Timeout) => result(Timeout, String::new()),
        Err(ProcessError::Aborted | ProcessError::Io) => result(Failed, String::new()),
    }
}

fn split_command(command: &str) -> Option<Vec<String>> {
    if command.bytes().any(|b| b.is_ascii_control()) {
        return None;
    }
    let mut args = Vec::new();
    let mut part = String::new();
    let mut quote = None;
    let mut started = false;
    for ch in command.chars() {
        match quote {
            Some(open) if open == ch => quote = None,
            Some(_) => part.push(ch),
            None if matches!(ch, '\'' | '"') => quote = Some(ch),
            None if js_whitespace(ch) => {
                if started {
                    args.push(std::mem::take(&mut part));
                }
                started = false;
                continue;
            }
            None => part.push(ch),
        }
        started = true;
    }
    if quote.is_some() {
        return None;
    }
    if started {
        args.push(part);
    }
    Some(args)
}
