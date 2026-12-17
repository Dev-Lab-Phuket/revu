use std::sync::atomic::{AtomicBool, Ordering};

use super::{
    WebhookMode,
    acknowledgement::{Live, retire_or_defer, revalidate},
    lifecycle::SERVICE_LEASE,
    worker::{Context, Work, WorkerPolicy},
};
use crate::{
    cli::poll::now,
    feedback::{
        command_executor::command_intent,
        command_host::{Admission, CommandGuards, CommandHost, CommandResult},
        command_reactions::{DeliveryContext, deliver_command},
        commands::parse_command,
    },
    runner::admission::{AdmissionError, daily_spend},
    state::db::service::{CommandKey, PollClaim, TerminalCommandStatus},
    vcs::Gh,
};

fn sql_error(_: impl std::fmt::Display) -> rusqlite::Error {
    rusqlite::Error::InvalidQuery
}

// Ack-only uses no execution host. Both modes share the fenced receipt and delivery journal.
pub(super) async fn process_command(
    vcs: &Gh,
    policy: &WorkerPolicy,
    ctx: &Context<'_>,
    work: &Work,
    mode: WebhookMode,
    host: Option<&CommandHost<'_>>,
) -> rusqlite::Result<()> {
    use TerminalCommandStatus::{Failed, Refused};
    let receipt = ctx
        .state
        .lock()
        .map_err(sql_error)?
        .command_receipt(work.key())
        .map_err(sql_error)?;
    if let Some(receipt) = receipt {
        if matches!(receipt.status.as_str(), "completed" | "failed" | "refused") {
            deliver(vcs, policy, ctx, work.key()).await?;
            ctx.transition(work, "done", None, None)?;
        } else {
            ctx.transition(work, "superseded", None, None)?;
        }
        return Ok(());
    }
    if work.dispatched {
        ctx.transition(
            work,
            "deferred",
            Some("cleanup"),
            Some("Dispatched command requires recovery"),
        )?;
        return Ok(());
    }
    let live = revalidate(vcs, policy, ctx, work).await;
    let Live::Eligible(comment, pr) = live else {
        return retire_or_defer(ctx, work, live);
    };
    let Some(mut parsed) = parse_command(&comment.body) else {
        return Ok(());
    };
    if !ctx.owns(work) {
        return Ok(());
    }
    let key = work.key();
    let mut refusal = None;
    if mode == WebhookMode::AckOnly {
        refusal = Some(CommandResult::text(
            Refused,
            format!(
                "revu received `@revu {}`; execution disabled (ack-only mode).",
                work.command
            ),
        ));
    } else if let Some(host) = host {
        if host.repo["post"] != true {
            refusal = Some(CommandResult::text(
                Refused,
                format!(
                    "revu received `@revu {}`; posting is disabled for this repository.",
                    work.command
                ),
            ));
        } else if matches!(pr.state.as_deref(), Some("CLOSED" | "MERGED")) {
            refusal = Some(CommandResult::text(
                Refused,
                "PR is no longer open; not run.",
            ));
        } else if pr.state.as_deref() != Some("OPEN") {
            ctx.transition(
                work,
                "deferred",
                Some("metadata"),
                Some("Live PR metadata unavailable"),
            )?;
            return Ok(());
        }
        let cutoff = chrono::Utc::now() - chrono::Duration::days(1);
        if refusal.is_none()
            && chrono::DateTime::parse_from_rfc3339(&work.created).map_err(sql_error)? <= cutoff
        {
            refusal = Some(CommandResult::text(
                Failed,
                "Command execution deadline exceeded.",
            ));
        }
        if refusal.is_none()
            && parsed.command.competes_for_review()
            && let Some(blocker) = ctx
                .state
                .lock()
                .map_err(sql_error)?
                .webhook_spend_blocker(key, &work.id)
                .map_err(sql_error)?
        {
            refusal = Some(CommandResult::text(
                Refused,
                format!("already queued (comment #{blocker})"),
            ));
        }
    } else {
        return Err(rusqlite::Error::InvalidQuery);
    }

    if refusal.is_some() {
        // Terminal delivery-only refusals identify the admitted webhook, not edited live text.
        parsed.digest.clone_from(&work.digest);
        parsed.question = None;
    }

    // Use the same PR dispatch reservation as poll. The sibling PR publication lease
    // remains owned by the review pipeline and independently fences each POST.
    let token = uuid::Uuid::new_v4().to_string();
    let reservation = if refusal.is_none() && parsed.command.competes_for_review() {
        let name = format!("poll-review:{}:{}", key.repo, key.pr);
        if !ctx
            .state
            .lock()
            .map_err(sql_error)?
            .acquire_service_lease(&name, &token, &now())
            .map_err(sql_error)?
        {
            ctx.transition(
                work,
                "deferred",
                Some("execution"),
                Some("Review lease unavailable"),
            )?;
            return Ok(());
        }
        Some(Reservation {
            ctx,
            name,
            owner: &token,
        })
    } else {
        None
    };
    let fence = work.fence(ctx.owner);
    if !ctx
        .state
        .lock()
        .map_err(sql_error)?
        .bind_webhook_command(
            fence,
            PollClaim {
                key,
                command: &parsed,
                actor: &comment.author.login,
                head: &pr.info.head_sha,
                created_at: &work.created,
                token: &token,
            },
            &now(),
        )
        .map_err(sql_error)?
    {
        ctx.transition(work, "superseded", None, None)?;
        return Ok(());
    }
    let owns = || {
        !ctx.stop.is_cancelled()
            && ctx.state.lock().is_ok_and(|state| {
                reservation.as_ref().is_none_or(|r| {
                    state
                        .renew_service_lease(&r.name, r.owner, &now())
                        .unwrap_or(false)
                }) && state
                    .owns_webhook_command(fence, &token, &now())
                    .unwrap_or(false)
            })
    };
    let began = AtomicBool::new(false);
    let dispatch = |head: Option<&str>| {
        let success = ctx.state.lock().is_ok_and(|mut state| {
            state
                .dispatch_webhook_command(fence, &token, head, &now())
                .unwrap_or(false)
        });
        if success {
            began.store(true, Ordering::Relaxed);
        }
        success
    };
    let dispatched = || began.load(Ordering::Relaxed);
    let spend = |exclude: Option<&str>| {
        let state = ctx.state.lock().map_err(|_| AdmissionError::Budget)?;
        daily_spend(&state, key.repo, chrono::Utc::now(), exclude)
    };
    let guards = CommandGuards {
        ownership: Some(&owns),
        dispatch: Some(&dispatch),
        runner_only_dispatch: false,
        dispatched: Some(&dispatched),
        spend: Some(&spend),
        daily_limit: host.and_then(|host| host.config["poll"]["max_daily_cost_usd"].as_f64()),
    };
    let outcome = if let Some(refusal) = refusal {
        Some(refusal)
    } else if let Some(host) = host {
        let admission = match command_intent(&parsed, true, false) {
            Ok(intent) => Admission::Ready(intent),
            Err(reason) => Admission::Refused(reason),
        };
        // Webhook fix is prompt-only even if this repository enables the polling fixer.
        match host
            .execute(
                admission,
                &pr,
                key.comment_id,
                guards,
                |ignored| {
                    Ok(ctx.state.lock().map_err(sql_error)?.set_command_ignored(
                        key,
                        &token,
                        ignored,
                        &now(),
                    )?)
                },
                None,
            )
            .await
        {
            Ok(outcome) => outcome,
            Err(_) if owns() => Some(CommandResult::text(
                Failed,
                "Command execution failed; check the PR before retrying.",
            )),
            Err(_) => None,
        }
    } else {
        None
    };
    let finished = if let Some(outcome) = outcome.filter(|_| owns()) {
        ctx.state
            .lock()
            .map_err(sql_error)?
            .finish_webhook_command(fence, &token, &outcome, &now())
            .map_err(sql_error)?
    } else {
        false
    };
    if finished {
        deliver(vcs, policy, ctx, key).await?;
        ctx.transition(work, "done", None, None)?;
    } else {
        ctx.state
            .lock()
            .map_err(sql_error)?
            .settle_webhook_callback(fence, &token, &now())
            .map_err(sql_error)?;
        ctx.transition(
            work,
            "deferred",
            Some(if dispatched() { "cleanup" } else { "execution" }),
            None,
        )?;
    }
    Ok(())
}

struct Reservation<'a, 'ctx> {
    ctx: &'a Context<'ctx>,
    name: String,
    owner: &'a str,
}
impl Drop for Reservation<'_, '_> {
    fn drop(&mut self) {
        if let Ok(state) = self.ctx.state.lock() {
            let _ = state.release_service_lease(&self.name, self.owner);
        }
    }
}

pub(super) async fn deliver(
    vcs: &Gh,
    policy: &WorkerPolicy,
    ctx: &Context<'_>,
    key: CommandKey<'_>,
) -> rusqlite::Result<()> {
    let ownership = || {
        ctx.state.lock().is_ok_and(|db| {
            db.owns_service_lease(SERVICE_LEASE, ctx.owner, &now())
                .unwrap_or(false)
        })
    };
    deliver_command(
        vcs,
        &policy.expected_bot_login,
        &DeliveryContext {
            state: ctx.state,
            cancel: ctx.stop,
            ownership: Some(&ownership),
        },
        key,
        None,
    )
    .await
}
