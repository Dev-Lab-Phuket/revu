use std::{path::Path, time::Duration};

use revu_core::control::js_whitespace;
use tokio_util::sync::CancellationToken;

use crate::{
    runner::contracts::BoxFuture,
    sandbox::{self, SandboxOutcome, SandboxResult},
};

pub const MAX_OUTPUT_BYTES: usize = 1_000_000;
pub const SANDBOX_REQUIRED: &str = "Automated fix verification needs a Docker sandbox image; configure fix_verify_image in the trusted host configuration.";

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
    // Only host-authored diagnostics, never the verification command's output.
    pub(super) reason: Option<String>,
}

/// Narrow execution seam for offline verification tests.
pub trait SandboxRunner: Sync {
    fn run<'a>(
        &'a self,
        image: &'a str,
        argv: &'a [String],
        cwd: &'a Path,
        timeout: Duration,
        output_limit: usize,
        cancel: &'a CancellationToken,
    ) -> BoxFuture<'a, SandboxResult>;
}

pub struct DockerSandbox;

impl SandboxRunner for DockerSandbox {
    fn run<'a>(
        &'a self,
        image: &'a str,
        argv: &'a [String],
        cwd: &'a Path,
        timeout: Duration,
        output_limit: usize,
        cancel: &'a CancellationToken,
    ) -> BoxFuture<'a, SandboxResult> {
        Box::pin(sandbox::run(
            image,
            argv,
            cwd,
            timeout,
            output_limit,
            cancel,
        ))
    }
}

pub(super) fn verification_requested(command: &str) -> bool {
    !command.trim_matches(js_whitespace).is_empty()
}

/// Verification receives a disposable copy of the edited checkout via the
/// sandbox launcher. Nothing from that copy is written back to the host.
pub async fn run_fix_verify(
    sandbox: &dyn SandboxRunner,
    command: &str,
    image: &str,
    cwd: &Path,
    timeout: Duration,
    cancel: &CancellationToken,
) -> FixVerifyResult {
    use VerifyStatus::*;
    let result = |status, output| FixVerifyResult {
        status,
        output,
        reason: None,
    };
    let invalid = |reason: &str| FixVerifyResult {
        status: Failed,
        output: reason.into(),
        reason: Some(reason.into()),
    };
    if !verification_requested(command) {
        return result(Skipped, String::new());
    }
    if !verification_requested(image) {
        return invalid(SANDBOX_REQUIRED);
    }
    let Some(argv) = split_command(command) else {
        return invalid("invalid verification command");
    };
    if !argv
        .first()
        .is_some_and(|name| sandbox::valid_executable(name))
    {
        return invalid("invalid verification command");
    }
    let run = sandbox
        .run(image, &argv, cwd, timeout, MAX_OUTPUT_BYTES, cancel)
        .await;
    if !run.removal_confirmed {
        return invalid("sandbox removal could not be confirmed");
    }
    match run.outcome {
        SandboxOutcome::Finished => {
            let mut bytes = run.stdout;
            if !bytes.is_empty() && !run.stderr.is_empty() {
                bytes.push(b'\n');
            }
            bytes.extend(run.stderr);
            bytes.truncate(MAX_OUTPUT_BYTES);
            let mut output = String::from_utf8_lossy(&bytes).into_owned();
            output.truncate(output.floor_char_boundary(MAX_OUTPUT_BYTES));
            result(
                if run.exit_code == Some(0) {
                    Passed
                } else {
                    Failed
                },
                output,
            )
        }
        SandboxOutcome::TimedOut => result(Timeout, String::new()),
        SandboxOutcome::Cancelled => invalid("verification cancelled"),
        SandboxOutcome::OutputLimit => invalid("verification output limit exceeded"),
        SandboxOutcome::OutOfMemory => invalid("verification ran out of memory"),
        SandboxOutcome::Unavailable(reason) => invalid(&reason),
    }
}

// Preserve the pre-sandbox verification argument syntax: quoting groups a
// single argument, without shell expansion or backslash interpretation.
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

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn rejects_option_as_verification_executable() {
        struct MustNotRun;
        impl SandboxRunner for MustNotRun {
            fn run<'a>(
                &'a self,
                _: &'a str,
                _: &'a [String],
                _: &'a Path,
                _: Duration,
                _: usize,
                _: &'a CancellationToken,
            ) -> BoxFuture<'a, SandboxResult> {
                panic!("invalid verification command reached the sandbox")
            }
        }

        let result = run_fix_verify(
            &MustNotRun,
            "--",
            "image",
            Path::new("."),
            Duration::from_secs(1),
            &CancellationToken::new(),
        )
        .await;
        assert_eq!(result.status, VerifyStatus::Failed);
        assert_eq!(
            result.reason.as_deref(),
            Some("invalid verification command")
        );
    }
}
