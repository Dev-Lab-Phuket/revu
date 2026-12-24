//! Shared fix handler for an authorized, owned PR comment receipt.

use crate::{
    feedback::finding::{FeedbackState, select_open_thread_findings},
    output::{
        fix_prompt::{FixPromptInput, compare_findings, render_fix_prompt},
        github::GITHUB_COMMENT_BODY_LIMIT,
    },
    vcs::{PrInfo, ReviewThread},
};

use super::run::{FixCommandInput, FixCommandResult, FixStatus, run_fix_command};

pub const NO_FINDINGS: &str = "No open revu findings.";

/// Webhook always uses `PromptOnly`; the polling host chooses `Automated` only
/// after opted-in posting and live budget/lease admission. Delivery and replay
/// of terminal replies belong to the shared command receipt host.
pub enum FixMode<'a> {
    PromptOnly,
    Automated(Box<FixCommandInput<'a>>),
}

pub async fn handle_fix_comment(
    info: &PrInfo,
    comment_id: &str,
    open: &[FeedbackState],
    threads: &[ReviewThread],
    mode: FixMode<'_>,
) -> Result<FixCommandResult, crate::feedback::command_delivery::InvalidCommandId> {
    // Validate the terminal marker before any automated effects.
    crate::feedback::command_delivery::command_reply_marker(comment_id)?;
    let mut findings = select_open_thread_findings(open, threads);
    let mut result = if findings.is_empty() {
        FixCommandResult::new(FixStatus::Completed, NO_FINDINGS)
    } else {
        match mode {
            FixMode::PromptOnly => {
                findings.sort_by(compare_findings);
                let prompt = render_prompt_reply(info, &findings);
                FixCommandResult::new(FixStatus::Completed, &prompt)
            }
            FixMode::Automated(input) => {
                if input.snapshot.info != *info || input.comment_id != comment_id {
                    FixCommandResult::new(FixStatus::Refused, "preparation failed")
                } else {
                    run_fix_command(*input, &findings).await
                }
            }
        }
    };
    if result.status == FixStatus::Completed && result.reply == NO_FINDINGS {
        result.cost_complete = true;
    }
    Ok(result)
}

/// Refuse before preparation or model execution, and provide the same prompt
/// that the non-automated command would have returned.
pub(super) fn verification_refusal(
    info: &PrInfo,
    findings: &[revu_core::types::Finding],
    verify_command: &str,
    verify_image: &str,
) -> Option<FixCommandResult> {
    use super::verify::{SANDBOX_REQUIRED, verification_requested};

    if !verification_requested(verify_command) || verification_requested(verify_image) {
        return None;
    }
    let mut findings = findings.to_vec();
    findings.sort_by(compare_findings);
    let prompt = if findings.is_empty() {
        NO_FINDINGS.to_owned()
    } else {
        render_prompt_reply(info, &findings)
    };
    Some(FixCommandResult::new(
        FixStatus::Refused,
        &format!("{SANDBOX_REQUIRED}\n\n{prompt}"),
    ))
}

fn render_prompt_reply(info: &PrInfo, findings: &[revu_core::types::Finding]) -> String {
    for included in (1..=findings.len()).rev() {
        let omitted = findings.len() - included;
        let mut prompt = render_fix_prompt(&FixPromptInput {
            repo: &info.repo,
            base: &info.base_sha,
            head: &info.head_sha,
            findings: &findings[..included],
            outcomes: None,
        });
        if omitted != 0 {
            prompt.push_str(&format!("\n\n[revu: {omitted} findings omitted to fit GitHub; inspect the original review comments.]"));
        }
        let longest = prompt
            .as_bytes()
            .split(|b| *b != b'`')
            .map(<[u8]>::len)
            .max()
            .unwrap_or(0);
        let fence = "`".repeat(longest.max(2) + 1);
        let reply = format!("{fence}text\n{prompt}\n{fence}");
        if reply.len() <= GITHUB_COMMENT_BODY_LIMIT - 256 {
            return reply;
        }
    }
    "Fix prompt omitted: no complete finding fits the GitHub comment limit. Inspect the original review comments.".into()
}

pub fn render_fix_result(result: &FixCommandResult) -> String {
    let reply =
        if let (FixStatus::Completed, Some(publication)) = (&result.status, &result.publication) {
            format!(
                "Fix published on branch {} at commit {}.",
                publication.branch, publication.commit_sha
            )
        } else {
            result.reply.clone()
        };
    let Some(cost) = result.cost_usd else {
        return reply;
    };
    let precision = if cost > 0.0 && cost < 0.01 {
        (1.0 - cost.log10().floor()).max(2.0) as usize
    } else {
        2
    };
    let completeness = if result.cost_complete { "" } else { "≥ " };
    format!("{reply}\n\nCost: {completeness}${cost:.precision$}")
}
