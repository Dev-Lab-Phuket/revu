//! Run an admitted question, leaving durable delivery to the command executor.

use revu_core::output::wire::AskStatus;

use crate::{
    ask::service::{AskOptions, ask_guarded},
    feedback::command_host::CommandGuards,
    output::question::render_question_answer,
    vcs::{Gh, PrRef},
};

#[derive(Debug, Eq, PartialEq)]
pub struct QuestionReply {
    pub status: &'static str,
    pub reply: String,
    pub run_id: Option<String>,
}

pub async fn execute_question(
    provider: &Gh,
    reference: &PrRef,
    options: AskOptions<'_>,
    guards: CommandGuards<'_>,
) -> Option<QuestionReply> {
    let owns = || guards.check().is_ok();
    if !owns() || options.cancel.is_cancelled() || options.number != reference.number {
        return None;
    }
    let open = async || {
        provider.pull_request(reference).await.ok().filter(|pr| {
            pr.state.as_deref() == Some("OPEN")
                && pr.info.repo == reference.repo
                && pr.info.number == reference.number
        })
    };
    let reply = |status, reply: &str, run_id| QuestionReply {
        status,
        reply: reply.into(),
        run_id,
    };
    if open().await.is_none() {
        return owns().then(|| {
            reply(
                "refused",
                "PR is no longer open or its state is unavailable; not run.",
                None,
            )
        });
    }
    if !owns() || options.cancel.is_cancelled() {
        return None;
    }
    let result = ask_guarded(options, None, guards).await;
    if !owns() {
        return None;
    }
    match result.result.status {
        AskStatus::Completed => {}
        AskStatus::Refused => {
            return Some(reply(
                "refused",
                "Question refused by Ask; check the configured run, cost and quota limits.",
                result.run_id,
            ));
        }
        _ => {
            return Some(reply(
                "failed",
                "Question failed or was cancelled; ask again in a new comment.",
                result.run_id,
            ));
        }
    }
    let current = open().await;
    if !owns() {
        return None;
    }
    let Some(current) = current else {
        return Some(reply(
            "refused",
            "PR is no longer open or its state is unavailable; answer not delivered.",
            result.run_id,
        ));
    };
    let stale = result.result.head_sha.as_deref() != Some(current.info.head_sha.as_str());
    match render_question_answer(&result.result, &reference.repo, stale) {
        Ok(reply) => Some(QuestionReply {
            status: "completed",
            reply,
            run_id: result.run_id,
        }),
        Err(_) => Some(reply(
            "failed",
            "Question failed; ask again in a new comment.",
            result.run_id,
        )),
    }
}
