//! A prepared classification does not authorize a write. Recheck the lease,
//! finding snapshot, and correlated thread before applying or replaying it.

use std::{
    path::Path,
    sync::{Mutex, OnceLock},
};

use crate::{
    state::{
        StateDb,
        db::fixcheck::{LeaseKind, PendingEffect, PullLease, Reanchor},
    },
    vcs::{GhError, ReviewThread, WriteOptions},
};

use super::{
    Decision, FixCheckInput, FixCheckResult, FixedReceipt, Status, correlated, effect_head,
    human_newer, still_marker, trusted, trusted_ack, trusted_marker,
};

use crate::feedback::command_host::CommandGuards;

const LEASE_TTL: chrono::Duration = chrono::Duration::minutes(10);

// Reasons to leave an effect pending, as opposed to failing the batch.
const HEAD_CHANGED: &str = "fix-check PR head changed";
const LEASE_LOST: &str = "fix-check effect lease lost";
const NEW_REPLY: &str = "fix-check thread has a new reply";
const UNREADABLE: &str = "fix-check thread unreadable";

type Error = Box<dyn std::error::Error>;

pub async fn apply_effects(
    input: &FixCheckInput<'_>,
    state: &StateDb,
    state_path: &Path,
    owner: &str,
    result: &mut FixCheckResult,
) -> Result<(), Error> {
    apply_guarded_effects(
        input,
        state,
        state_path,
        owner,
        result,
        CommandGuards::default(),
    )
    .await
}

pub(crate) async fn apply_guarded_effects(
    input: &FixCheckInput<'_>,
    state: &StateDb,
    state_path: &Path,
    owner: &str,
    result: &mut FixCheckResult,
    guards: CommandGuards<'_>,
) -> Result<(), Error> {
    if result.stopped.is_some() || !result.decisions.iter().any(actionable) {
        return Ok(());
    }
    super::check_cancel(input)?;
    guards.begin_publication(input.head, owner)?;
    let lease = PullLease {
        repo: &input.reference.repo,
        pr: i64::try_from(input.reference.number)?,
        owner,
        kind: LeaseKind::Feedback,
    };
    let now = chrono::DateTime::<chrono::Utc>::from(std::time::SystemTime::now());
    let cutoff = (now - LEASE_TTL).to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    if !state.acquire_pull_lease(lease, None, &cutoff)? {
        for decision in result.decisions.iter_mut().filter(|d| actionable(d)) {
            decision.set(
                Status::Skipped,
                "fix-check effects deferred: feedback lease unavailable",
            );
        }
        return Ok(());
    }
    let applied = Box::pin(async {
        // The Send adapter hook needs a separate connection. Open it once, not per write.
        let fence = Mutex::new(StateDb::open(state_path)?);
        let listed = tokio::select! {
            _ = input.cancel.cancelled() => return Err(crate::runner::contracts::RunError::Aborted.into()),
            listed = input.provider.list_threads(input.reference) => listed,
        };
        let threads = match listed {
            Ok(listed) if listed.status == "ok" => listed.threads,
            _ => {
                result.incomplete_threads = true;
                for decision in result.decisions.iter_mut().filter(|d| actionable(d)) { decision.set(Status::Skipped, "thread status unavailable"); }
                return Ok(());
            }
        };
        if let Err(error) = Box::pin(require_head(input)).await {
            if matches!(error, GhError::Cancelled) { return Err(error.into()); }
            result.incomplete_threads = true;
            for decision in result.decisions.iter_mut().filter(|d| actionable(d)) {
                decision.set(Status::Skipped, "fix-check effects deferred: PR head changed or unavailable");
            }
            return Ok(());
        }
        let mut decisions = result.decisions.iter_mut().filter(|d| actionable(d));
        while let Some(decision) = decisions.next() {
            super::check_cancel(input)?;
            guards.check()?;
            if !state.renew_pull_lease(lease, None)? {
                defer_lease_loss(decision, decisions);
                break;
            }
            let fingerprint = &decision.fingerprint;
            let current = state.lookup_feedback_state(lease.repo, lease.pr, fingerprint)?;
            if current.as_ref() != Some(&decision.snapshot) {
                decision.set(Status::Skipped, "finding state changed");
                continue;
            }
            let mut matches = threads.iter().filter(|thread| correlated(thread, &decision.snapshot, input.expected_bot));
            let (first, second) = (matches.next(), matches.next());
            let Some(thread) = first.filter(|thread| {
                Some(thread.id.as_str()) == decision.thread_id.as_deref() && second.is_none()
            }) else {
                // An ambiguous listing leaves this fix unhandled, so the review is not complete.
                result.incomplete_threads |= second.is_some();
                decision.set(Status::Skipped, "thread status unavailable");
                continue;
            };
            if human_newer(thread, input.head, input.expected_bot) {
                decision.set(Status::Skipped, "human reply pending feedback sync");
                continue;
            }
            let stored_pending = decision.snapshot.fix_pending_effect.clone();
            let pending = stored_pending.as_deref().and_then(PendingEffect::parse);
            let current = pending.filter(|effect| effect_head(*effect) == input.head);
            let ack = trusted_ack(thread, input.head, input.expected_bot);
            if thread.resolved && !(matches!(current, Some(PendingEffect::FixedResolve(_))) || matches!(current, Some(PendingEffect::FixedReply(_))) && ack) {
                decision.set(Status::Skipped, "thread already resolved");
                continue;
            }
            let applied = match decision.status {
                Status::Fixed => Box::pin(fixed(input, state, &fence, lease, decision, thread, pending, ack, &mut result.diagnostics, guards)).await,
                Status::StillPresent => present(input, state, &fence, lease, decision, thread, current, guards).await,
                Status::Moved | Status::Unchanged => reanchor(input, state, lease, decision),
                Status::Skipped => state.set_fixcheck_pending(lease, fingerprint, pending, None).map_err(Into::into),
                Status::Unsure => Ok(true),
            };
            let deferred = applied
                .as_ref()
                .err()
                .and_then(|error| error.downcast_ref::<GhError>())
                .and_then(deferral);
            match applied {
                Ok(true) => (),
                Ok(false) => {
                    if !state.renew_pull_lease(lease, None)? {
                        defer_lease_loss(decision, decisions);
                        break;
                    }
                    decision.set(Status::Skipped, "fix-check effects deferred: finding state changed");
                },
                Err(error) => match deferred {
                    Some(LEASE_LOST) => {
                        defer_lease_loss(decision, decisions);
                        break;
                    }
                    Some(NEW_REPLY) => {
                        // Decide again next time instead of replaying a decision
                        // that predates the reply.
                        let resolve = PendingEffect::FixedResolve(input.head);
                        state.set_fixcheck_pending(lease, &decision.fingerprint, Some(resolve), None)?;
                        decision.set(Status::Skipped, "human reply pending feedback sync");
                    }
                    Some(reason) => {
                        result.incomplete_threads = true;
                        decision.set(Status::Skipped, if reason == HEAD_CHANGED {
                            "fix-check effects deferred: PR head changed"
                        } else {
                            "thread status unavailable"
                        });
                    }
                    None => return Err(error),
                },
            }
        }
        Ok(())
    }).await;
    let released = state.release_pull_lease(lease);
    if applied.is_err() || !matches!(released, Ok(true)) || input.cancel.is_cancelled() {
        for decision in &mut result.decisions {
            decision.retention = None;
        }
    }
    applied.and_then(|()| released.map(|_| ()).map_err(Into::into))
}

fn defer_lease_loss<'a>(current: &'a mut Decision, rest: impl Iterator<Item = &'a mut Decision>) {
    for decision in std::iter::once(current).chain(rest) {
        decision.set(
            Status::Skipped,
            "fix-check effects deferred: feedback lease lost",
        );
    }
}

fn actionable(d: &Decision) -> bool {
    matches!(
        d.status,
        Status::Fixed | Status::StillPresent | Status::Moved | Status::Unchanged
    ) || d.reason.as_deref() == Some("stale pending effect; verification deferred")
}

fn reanchor(
    input: &FixCheckInput<'_>,
    state: &StateDb,
    lease: PullLease<'_>,
    decision: &Decision,
) -> Result<bool, Error> {
    let Some((path, line)) = decision
        .file
        .as_deref()
        .zip(decision.line.and_then(|line| i64::try_from(line).ok()))
    else {
        return Ok(false);
    };
    Ok(state.reanchor_fixcheck(
        lease,
        Reanchor {
            fingerprint: &decision.fingerprint,
            path,
            line,
            head: input.head,
            blob: decision.blob.as_deref(),
        },
    )?)
}

#[allow(clippy::too_many_arguments)]
async fn fixed(
    input: &FixCheckInput<'_>,
    state: &StateDb,
    fence: &Mutex<StateDb>,
    lease: PullLease<'_>,
    decision: &mut Decision,
    thread: &ReviewThread,
    pending: Option<PendingEffect<'_>>,
    acknowledged: bool,
    diagnostics: &mut Vec<String>,
    guards: CommandGuards<'_>,
) -> Result<bool, Error> {
    let fingerprint = &decision.fingerprint;
    let reply = PendingEffect::FixedReply(input.head);
    let resolve = PendingEffect::FixedResolve(input.head);
    let mut acknowledgement = None;
    if !matches!(pending, Some(PendingEffect::FixedResolve(_))) {
        if !matches!(pending, Some(PendingEffect::FixedReply(_)))
            && !state.set_fixcheck_pending(lease, fingerprint, pending, Some(reply))?
        {
            return Ok(false);
        }
        if !acknowledged {
            let reason = decision.reason.as_deref().unwrap_or("flagged code removed");
            let body = format!(
                "<!-- revu:ack -->\nFixed in {}: {}\nResolve manually if automatic resolution is unavailable or rejected.",
                input.head, reason
            );
            write_effect(
                input,
                fence,
                lease,
                fingerprint,
                reply,
                thread,
                Some(&body),
                guards,
            )
            .await?;
            guards.check()?;
            acknowledgement = Some(body);
        }
        if !state.set_fixcheck_pending(lease, fingerprint, Some(reply), Some(resolve))? {
            return Ok(false);
        }
    }
    let mut resolved = thread.resolved;
    if !resolved {
        // The pre-dispatch checks nest further GitHub reads inside this write.
        let manual = match Box::pin(write_effect(
            input,
            fence,
            lease,
            fingerprint,
            resolve,
            thread,
            None,
            guards,
        ))
        .await
        {
            Ok(()) => false,
            Err(error) if error.resolve_denied() => true,
            Err(error) => return Err(error.into()),
        };
        if manual {
            diagnostics.push(format!("acked, resolve manually: {}", thread.id));
        }
        resolved = !manual;
    }
    guards.check()?;
    let Some(revision) = state.complete_fixcheck_revision(lease, fingerprint, resolve)? else {
        return Ok(false);
    };
    if resolved
        && pending.is_none()
        && !input.cancel.is_cancelled()
        && let Some(acknowledgement) = acknowledgement
        && let Some(text) = decision.verified_fixed.take()
    {
        decision.retention = Some(FixedReceipt {
            head: input.head.into(),
            run_id: lease.owner.into(),
            repo: revu_core::state::normalize_repo(lease.repo)?,
            pr: lease.pr,
            fingerprint: fingerprint.clone(),
            revision,
            // Where the verifier confirmed the fix, which may follow a rename.
            file: decision
                .file
                .clone()
                .unwrap_or_else(|| decision.snapshot.file.clone()),
            line: decision
                .line
                .unwrap_or_else(|| u64::try_from(decision.snapshot.line).unwrap_or_default()),
            rule_id: decision.snapshot.rule_id.clone(),
            text,
            thread_id: thread.id.clone(),
            seen: thread.comments.clone(),
            expected_bot: input.expected_bot.map(str::to_owned),
            acknowledgement,
        });
    }
    Ok(true)
}

#[allow(clippy::too_many_arguments)]
async fn present(
    input: &FixCheckInput<'_>,
    state: &StateDb,
    fence: &Mutex<StateDb>,
    lease: PullLease<'_>,
    decision: &Decision,
    thread: &ReviewThread,
    pending: Option<PendingEffect<'_>>,
    guards: CommandGuards<'_>,
) -> Result<bool, Error> {
    let fingerprint = &decision.fingerprint;
    let marker = still_marker(fingerprint);
    let effect = PendingEffect::StillPresentReply(input.head);
    if matches!(pending, Some(PendingEffect::StillPresentReply(_)))
        && trusted_marker(thread, &marker, input.expected_bot)
    {
        return Ok(state.complete_fixcheck_effect(lease, fingerprint, effect)?);
    }
    if pending.is_none() {
        if !reanchor(input, state, lease, decision)? {
            return Ok(false);
        }
        if decision.snapshot.fix_notified {
            return Ok(true);
        }
        if !state.set_fixcheck_pending(lease, fingerprint, None, Some(effect))? {
            return Ok(false);
        }
    }
    let body = format!(
        "Changed in {} but the issue remains: {}\n\n{marker}",
        input.head,
        decision.reason.as_deref().unwrap_or_default()
    );
    write_effect(
        input,
        fence,
        lease,
        fingerprint,
        effect,
        thread,
        Some(&body),
        guards,
    )
    .await?;
    guards.check()?;
    Ok(state.complete_fixcheck_effect(lease, fingerprint, effect)?)
}

#[allow(clippy::too_many_arguments)]
async fn write_effect(
    input: &FixCheckInput<'_>,
    fence: &Mutex<StateDb>,
    lease: PullLease<'_>,
    fingerprint: &str,
    effect: PendingEffect<'_>,
    thread: &ReviewThread,
    body: Option<&str>,
    guards: CommandGuards<'_>,
) -> Result<(), GhError> {
    // The adapter intentionally redacts callback errors. Preserve only the
    // deferral reason locally, and never reinterpret a dispatched error.
    let deferred = OnceLock::new();
    let before = || -> crate::vcs::Operation<'_, ()> {
        let defer = |error: GhError| {
            if let Some(reason) = deferral(&error) {
                let _ = deferred.set(reason);
            }
            error
        };
        Box::pin(async move {
            // Check again at dispatch, not just at the batch's thread refresh.
            Box::pin(require_head(input)).await.map_err(defer)?;
            if body.is_none() {
                Box::pin(require_no_new_reply(input, thread))
                    .await
                    .map_err(defer)?;
            }
            let owned = fence
                .lock()
                .map_err(|_| GhError::Failed("fix-check effect ownership unavailable"))?
                .owns_fixcheck_effect(lease, fingerprint, effect)
                .map_err(|_| GhError::Failed("fix-check effect ownership unavailable"))?;
            if !owned || guards.check().is_err() {
                return Err(defer(GhError::Failed(LEASE_LOST)));
            }
            if input.cancel.is_cancelled() {
                return Err(GhError::Cancelled);
            }
            Ok(())
        })
    };
    let options = WriteOptions {
        cancellation: Some(input.cancel),
        before_write: Some(&before),
    };
    let result = match body {
        Some(body) => {
            input
                .provider
                .reply(input.reference, &thread.id, body, options)
                .await
        }
        None => {
            Box::pin(
                input
                    .provider
                    .resolve_thread(input.reference, &thread.id, options),
            )
            .await
        }
    };
    result.map_err(|error| match deferred.get() {
        Some(reason) if error.not_dispatched() => GhError::Failed(reason),
        _ => error,
    })
}

/// Resolving hides the conversation, so the thread must still read as it did when
/// the fix was decided, apart from Revu's own replies.
async fn require_no_new_reply(
    input: &FixCheckInput<'_>,
    thread: &ReviewThread,
) -> Result<(), GhError> {
    let listed = tokio::select! {
        biased;
        _ = input.cancel.cancelled() => return Err(GhError::Cancelled),
        listed = Box::pin(input.provider.list_threads(input.reference)) => listed,
    };
    let listed = listed
        .ok()
        .filter(|listed| listed.complete_at(input.head))
        .ok_or(GhError::Failed(UNREADABLE))?;
    let current = listed
        .threads
        .iter()
        .find(|row| row.id == thread.id)
        .ok_or(GhError::Failed(UNREADABLE))?;
    if current
        .comments
        .iter()
        .any(|comment| !trusted(comment, input.expected_bot) && !thread.comments.contains(comment))
    {
        return Err(GhError::Failed(NEW_REPLY));
    }
    Ok(())
}

async fn require_head(input: &FixCheckInput<'_>) -> Result<(), GhError> {
    let pull = tokio::select! {
        biased;
        _ = input.cancel.cancelled() => return Err(GhError::Cancelled),
        pull = input.provider.pull_request(input.reference) => pull?,
    };
    if pull.info.head_sha != input.head {
        return Err(GhError::Failed(HEAD_CHANGED));
    }
    Ok(())
}

fn deferral(error: &GhError) -> Option<&'static str> {
    match error {
        GhError::Failed(reason) => [HEAD_CHANGED, LEASE_LOST, NEW_REPLY, UNREADABLE]
            .into_iter()
            .find(|known| known == reason),
        GhError::NotDispatched(source) => deferral(source),
        _ => None,
    }
}
