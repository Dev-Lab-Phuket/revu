//! Effects for already admitted review and pause commands. Receipt ownership and
//! delivery remain with the common command executor.

use std::future::Future;

use crate::state::db::service::TerminalCommandStatus;

use super::command_executor::AdmittedCommand;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct ReviewIntent {
    pub profile: &'static str,
    pub full: bool,
    pub automatic: bool,
    pub reviewer_effort: Option<&'static str>,
    pub correctness_samples: Option<u8>,
}

pub enum ReviewExecution {
    Completed {
        posted: bool,
        run_id: Option<String>,
    },
    Refused,
    Failed,
}

#[derive(Debug, Eq, PartialEq)]
pub struct ReviewCommandResult {
    pub status: TerminalCommandStatus,
    pub review_ran: bool,
    pub posted: bool,
    pub run_id: Option<String>,
    pub reply: &'static str,
}

pub async fn execute_review_command<E, F>(
    command: AdmittedCommand<'_>,
    owns: impl Fn() -> bool,
    set_ignored: impl FnOnce(bool) -> Result<bool, E>,
    review: impl FnOnce(ReviewIntent) -> F,
) -> Result<Option<ReviewCommandResult>, E>
where
    F: Future<Output = Result<ReviewExecution, E>>,
{
    let deep = match command {
        AdmittedCommand::Review | AdmittedCommand::Ignore => false,
        AdmittedCommand::Ultrareview => true,
        _ => return Ok(None),
    };
    let ignored = command == AdmittedCommand::Ignore;
    if !owns() || !set_ignored(ignored)? || !owns() {
        return Ok(None);
    }
    if ignored {
        return Ok(Some(ReviewCommandResult {
            status: TerminalCommandStatus::Completed,
            review_ran: false,
            posted: false,
            run_id: None,
            reply: "Ignored until @revu review.",
        }));
    }
    let result = review(ReviewIntent {
        profile: if deep { "deep" } else { "standard" },
        full: true,
        automatic: false,
        reviewer_effort: deep.then_some("high"),
        correctness_samples: deep.then_some(3),
    })
    .await?;
    let result = match result {
        ReviewExecution::Completed { posted, run_id } => ReviewCommandResult {
            status: TerminalCommandStatus::Completed,
            review_ran: true,
            posted,
            run_id,
            reply: "Review completed without posting a review.",
        },
        ReviewExecution::Refused => ReviewCommandResult {
            status: TerminalCommandStatus::Refused,
            review_ran: false,
            posted: false,
            run_id: None,
            reply: "Review was refused by the PR run guard.",
        },
        ReviewExecution::Failed => ReviewCommandResult {
            status: TerminalCommandStatus::Failed,
            review_ran: false,
            posted: false,
            run_id: None,
            reply: "Review did not complete successfully; check the PR before retrying.",
        },
    };
    Ok(owns().then_some(result))
}
