use std::{path::Path, time::Duration};

use revu_core::control::js_whitespace;
use tokio_util::sync::CancellationToken;

use crate::tools::process::ProcessRunner;

pub const MAX_OUTPUT_BYTES: usize = 1_000_000;
pub const SANDBOX_REQUIRED: &str =
    "Automated fix verification needs a sandbox that Revu does not have yet.";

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

pub(super) fn verification_requested(command: &str) -> bool {
    !command.trim_matches(js_whitespace).is_empty()
}

/// Verification commands may use PR-controlled programs, even when the command
/// itself is host-configured. Nothing here may dispatch a process on the host.
pub async fn run_fix_verify(
    _process: &dyn ProcessRunner,
    command: &str,
    _cwd: &Path,
    _timeout: Duration,
    _cancel: &CancellationToken,
) -> FixVerifyResult {
    if verification_requested(command) {
        FixVerifyResult {
            status: VerifyStatus::Failed,
            output: SANDBOX_REQUIRED.into(),
        }
    } else {
        FixVerifyResult {
            status: VerifyStatus::Skipped,
            output: String::new(),
        }
    }
}
