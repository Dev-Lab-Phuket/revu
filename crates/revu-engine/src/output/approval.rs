//! Preview approval eligibility without posting an approval.
use revu_core::types::{Finding, Severity, Verdict};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ApprovalMode {
    Shadow,
    Live,
}
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ApprovalRunStatus {
    Completed,
    Partial,
    Refused,
    Aborted,
    Failed,
}
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ApprovalDecision {
    WouldApprove,
    NotEligible,
    LiveBlocked,
}
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ApprovalReason {
    NoBlockingFindings,
    BlockingFindings,
    RunPartial,
    RunRefused,
    RunAborted,
    RunFailed,
    LiveUnsupported,
}
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct ApprovalResult {
    pub mode: ApprovalMode,
    pub decision: ApprovalDecision,
    pub reason: ApprovalReason,
    pub blocking: usize,
}

pub fn decide_approval(
    mode: Option<ApprovalMode>,
    status: ApprovalRunStatus,
    findings: &[Finding],
) -> Option<ApprovalResult> {
    let mode = mode?;
    let blocking = findings
        .iter()
        .filter(|f| {
            matches!(f.severity, Severity::Critical | Severity::High) && f.verdict != Verdict::False
        })
        .count();
    use ApprovalReason::*;
    let reason = if mode == ApprovalMode::Live {
        LiveUnsupported
    } else {
        match status {
            ApprovalRunStatus::Completed if blocking > 0 => BlockingFindings,
            ApprovalRunStatus::Completed => NoBlockingFindings,
            ApprovalRunStatus::Partial => RunPartial,
            ApprovalRunStatus::Refused => RunRefused,
            ApprovalRunStatus::Aborted => RunAborted,
            ApprovalRunStatus::Failed => RunFailed,
        }
    };
    let decision = match reason {
        NoBlockingFindings => ApprovalDecision::WouldApprove,
        LiveUnsupported => ApprovalDecision::LiveBlocked,
        _ => ApprovalDecision::NotEligible,
    };
    Some(ApprovalResult {
        mode,
        decision,
        reason,
        blocking,
    })
}

pub fn format_approval(approval: Option<&ApprovalResult>) -> Option<String> {
    let a = approval?;
    if a.mode == ApprovalMode::Live {
        return Some("Approval (live): blocked — live approval is not supported in v1".into());
    }
    use ApprovalReason::*;
    let reason = match a.reason {
        NoBlockingFindings => {
            return Some("Approval (shadow): would approve — no blocking findings".into());
        }
        BlockingFindings => format!(
            "{} blocking finding{}",
            a.blocking,
            if a.blocking == 1 { "" } else { "s" }
        ),
        RunPartial => "run partial".into(),
        RunRefused => "run refused".into(),
        RunAborted => "run aborted".into(),
        RunFailed => "run failed".into(),
        LiveUnsupported => return None,
    };
    Some(format!("Approval (shadow): not eligible — {reason}"))
}
