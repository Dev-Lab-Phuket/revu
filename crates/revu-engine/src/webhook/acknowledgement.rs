use std::collections::HashMap;

use rusqlite::{OptionalExtension, params};

use super::worker::{Context, Work, WorkerPolicy};
use crate::{
    cli::poll::now,
    feedback::{
        commands::parse_command,
        trust::{CommandActor, PermissionInput, authorize_command, is_revu_authored},
    },
    vcs::{Gh, IssueComment, PullRequest, WriteOptions},
};

pub(super) enum Live {
    Eligible(IssueComment, Box<PullRequest>),
    Cancelled,
    Untrusted,
    ReadUnavailable,
    PermissionUnavailable,
    Stopped,
}

pub(super) async fn revalidate(
    vcs: &Gh,
    policy: &WorkerPolicy,
    ctx: &Context<'_>,
    work: &Work,
) -> Live {
    let reference = work.reference();
    let comment = match vcs.get_issue_comment(&reference, &work.comment).await {
        Ok(Some(comment)) => comment,
        Ok(None) => return Live::Cancelled,
        Err(_) => return Live::ReadUnavailable,
    };
    if !ctx.owns(work) {
        return Live::Stopped;
    }
    let Some(parsed) =
        parse_command(&comment.body).filter(|parsed| parsed.command.as_str() == work.command)
    else {
        return Live::Cancelled;
    };
    if !comment.author.login.eq_ignore_ascii_case(&work.actor) {
        return Live::Cancelled;
    }
    let Ok(pr) = vcs.pull_request(&reference).await else {
        return Live::ReadUnavailable;
    };
    if !ctx.owns(work) {
        return Live::Stopped;
    }
    let mut failed = false;
    let trusted = authorize_command(
        PermissionInput {
            author: &comment.author.login,
            permissions: &mut HashMap::new(),
            provider: vcs,
            reference: &reference,
            on_failure: Some(&mut |_| failed = true),
        },
        CommandActor {
            command: parsed.command,
            association: Some(&comment.author_association),
            is_self: is_revu_authored(
                &comment.body,
                &comment.author.login,
                Some(&policy.expected_bot_login),
            ),
            author_is_bot: comment.author.kind.eq_ignore_ascii_case("bot"),
            performed_via_github_app: comment.performed_via_github_app.is_some(),
            pr_author: &pr.author,
            teachers: &policy.teachers,
        },
    )
    .await;
    if !ctx.owns(work) {
        return Live::Stopped;
    }
    if failed {
        Live::PermissionUnavailable
    } else if !trusted {
        Live::Untrusted
    } else {
        Live::Eligible(comment, Box::new(pr))
    }
}

pub(super) fn retire_or_defer(ctx: &Context<'_>, work: &Work, live: Live) -> rusqlite::Result<()> {
    match live {
        Live::Cancelled => {
            ctx.transition(work, "cancelled", None, None)?;
        }
        Live::Untrusted => {
            ctx.transition(work, "untrusted", None, None)?;
        }
        Live::ReadUnavailable => {
            ctx.transition(
                work,
                "deferred",
                None,
                Some("Live GitHub read unavailable; check App access and connectivity"),
            )?;
        }
        Live::PermissionUnavailable => {
            let exhausted =
                work.lane == super::worker::Lane::Ack && ctx.record_permission_failure(work)? >= 4;
            if exhausted {
                ctx.transition(work, "untrusted", None, None)?;
            } else {
                ctx.transition(
                    work,
                    "deferred",
                    None,
                    Some("Live command authorization unavailable"),
                )?;
            }
        }
        _ => {}
    }
    Ok(())
}

fn sql_error(_: impl std::fmt::Display) -> rusqlite::Error {
    rusqlite::Error::InvalidQuery
}

fn command_expired(
    created: chrono::DateTime<chrono::FixedOffset>,
    now: chrono::DateTime<chrono::Utc>,
    max_age_hours: f64,
) -> bool {
    now.signed_duration_since(created).as_seconds_f64() > max_age_hours * 3600.0
}

pub(super) async fn acknowledge(
    vcs: &Gh,
    policy: &WorkerPolicy,
    ctx: &Context<'_>,
    work: &Work,
) -> rusqlite::Result<()> {
    if !ctx.owns(work) {
        return Ok(());
    }
    let has_receipt = ctx
        .state
        .lock()
        .map_err(sql_error)?
        .command_receipt(work.key())
        .map_err(sql_error)?
        .is_some();
    if has_receipt {
        ctx.transition(work, "superseded", None, None)?;
        return Ok(());
    }
    let created = chrono::DateTime::parse_from_rfc3339(&work.created).map_err(sql_error)?;
    if command_expired(created, chrono::Utc::now(), policy.max_age_hours) {
        ctx.transition(work, "expired", None, None)?;
        return Ok(());
    }
    let live = revalidate(vcs, policy, ctx, work).await;
    let Live::Eligible(_, pr) = live else {
        return retire_or_defer(ctx, work, live);
    };
    if !ctx.capture_head(work, &pr.info.head_sha)? {
        return Ok(());
    }
    add_eyes(vcs, policy, ctx, work).await?;
    ctx.transition(work, "queued", Some("execution"), None)?;
    Ok(())
}

async fn add_eyes(
    vcs: &Gh,
    policy: &WorkerPolicy,
    ctx: &Context<'_>,
    work: &Work,
) -> rusqlite::Result<()> {
    if !ctx.owns(work) {
        return Ok(());
    }
    let reference = work.reference();
    let attempted = {
        let state = ctx.state.lock().map_err(sql_error)?;
        let conn = state.connection();
        conn.execute("INSERT OR IGNORE INTO pr_command_reactions(repo,pr,comment_id,content,intent_at) VALUES (?1,?2,?3,'eyes',?4)",params![work.repo,work.pr,work.comment,now()])?;
        let added: Option<String> = conn.query_row("SELECT added_at FROM pr_command_reactions WHERE repo=?1 AND pr=?2 AND comment_id=?3 AND content='eyes'",params![work.repo,work.pr,work.comment],|r| r.get(0)).optional()?.flatten();
        if added.is_some() {
            return Ok(());
        }
        conn.query_row("SELECT EXISTS(SELECT 1 FROM command_eyes_attempts WHERE repo=?1 AND pr=?2 AND comment_id=?3 AND settled_at IS NULL)",params![work.repo,work.pr,work.comment],|r| r.get::<_,bool>(0))?
    };
    if attempted {
        if let Ok(reactions) = vcs
            .list_issue_comment_reactions(&reference, &work.comment, "eyes")
            .await
            && let Some(reaction) = reactions
                .into_iter()
                .find(|r| r.login.eq_ignore_ascii_case(&policy.expected_bot_login))
        {
            record_eyes(ctx, work, &reaction.id)?;
        }
        return Ok(());
    }
    let attempt = uuid::Uuid::new_v4().to_string();
    if !ctx.owns(work) {
        return Ok(());
    }
    ctx.state.lock().map_err(sql_error)?.connection().execute(
        "INSERT INTO command_eyes_attempts(id,repo,pr,comment_id,attempted_at) VALUES (?1,?2,?3,?4,?5)",params![attempt,work.repo,work.pr,work.comment,now()])?;
    let owns = || ctx.owns(work);
    let fence = crate::vcs::service::command_write_fence(&owns);
    match vcs
        .add_issue_comment_reaction(
            &reference,
            &work.comment,
            "eyes",
            WriteOptions {
                cancellation: Some(ctx.stop),
                before_write: Some(&fence),
            },
        )
        .await
    {
        Ok(Some(id)) => record_eyes(ctx, work, &id)?,
        Err(error) if error.not_dispatched() && ctx.owns(work) => {
            ctx.state.lock().map_err(sql_error)?.connection().execute("UPDATE command_eyes_attempts SET settled_at=?2,outcome='not-dispatched' WHERE id=?1",params![attempt,now()])?;
        }
        _ => {}
    }
    Ok(())
}

fn record_eyes(ctx: &Context<'_>, work: &Work, id: &str) -> rusqlite::Result<()> {
    if !ctx.owns(work) {
        return Ok(());
    }
    let mut state = ctx.state.lock().map_err(sql_error)?;
    let tx = state.connection_mut().transaction()?;
    let at = now();
    tx.execute("UPDATE pr_command_reactions SET reaction_id=?4,added_at=?5 WHERE repo=?1 AND pr=?2 AND comment_id=?3 AND content='eyes'",params![work.repo,work.pr,work.comment,id,at])?;
    tx.execute("UPDATE command_eyes_attempts SET settled_at=?4,outcome='added' WHERE repo=?1 AND pr=?2 AND comment_id=?3 AND settled_at IS NULL",params![work.repo,work.pr,work.comment,at])?;
    tx.commit()
}

#[cfg(test)]
mod tests {
    use super::command_expired;
    use chrono::{DateTime, Duration, Utc};

    #[test]
    fn command_expiry_preserves_submillisecond_age() {
        let created = DateTime::parse_from_rfc3339("2026-01-01T00:00:00.000100Z").unwrap();
        let now = created.with_timezone(&Utc);
        let max_age_hours = 0.0005 / 3600.0;
        assert!(!command_expired(
            created,
            now + Duration::microseconds(400),
            max_age_hours
        ));
        assert!(!command_expired(
            created,
            now + Duration::microseconds(500),
            max_age_hours
        ));
        assert!(command_expired(
            created,
            now + Duration::microseconds(600),
            max_age_hours
        ));
        assert!(!command_expired(
            created,
            now - Duration::microseconds(600),
            max_age_hours
        ));
    }
}
