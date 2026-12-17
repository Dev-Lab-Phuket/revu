//! Shared terminal receipt delivery for polling and webhook workers.

use super::command_delivery::{command_reply_marker, marked_command_reply, matches_command_reply};
use crate::{
    state::{StateDb, db::service::CommandKey},
    vcs::{Gh, GhError, IssueComment, PrRef, WriteOptions, service::command_write_fence},
};
use rusqlite::{OptionalExtension, params};
use std::sync::Mutex;
use tokio_util::sync::CancellationToken;

pub struct DeliveryContext<'a> {
    pub state: &'a Mutex<StateDb>,
    pub cancel: &'a CancellationToken,
    pub ownership: Option<&'a (dyn Fn() -> bool + Sync)>,
}
fn now() -> String {
    crate::cli::poll::stamp(chrono::Utc::now())
}
fn sql_error(_: impl std::fmt::Display) -> rusqlite::Error {
    rusqlite::Error::InvalidQuery
}

fn permanent(error: &GhError) -> bool {
    if error.not_dispatched() {
        return false;
    }
    if let GhError::AppHttp { status, .. } = error {
        return matches!(status, 401 | 403 | 404 | 410 | 422);
    }
    let mut words = error.to_string();
    words.make_ascii_uppercase();
    words
        .split_ascii_whitespace()
        .collect::<Vec<_>>()
        .windows(2)
        .any(|tokens| {
            tokens[0].trim_start_matches(|c: char| !c.is_ascii_alphanumeric()) == "HTTP"
                && matches!(
                    tokens[1].trim_end_matches(|c: char| !c.is_ascii_alphanumeric()),
                    "401" | "403" | "404" | "410" | "422"
                )
        })
}

#[derive(Clone, Copy)]
pub struct ReplyHistory<'a> {
    pub attempt: &'a str,
    pub comments: Option<&'a [IssueComment]>,
}

pub async fn deliver_command(
    vcs: &Gh,
    login: &str,
    ctx: &DeliveryContext<'_>,
    key: CommandKey<'_>,
    history: Option<ReplyHistory<'_>>,
) -> rusqlite::Result<()> {
    let owner = uuid::Uuid::new_v4().to_string();
    if ctx.cancel.is_cancelled() {
        return Ok(());
    }
    let claimed = ctx
        .state
        .lock()
        .map_err(sql_error)?
        .claim_command_delivery(key, &owner, &now())
        .map_err(sql_error)?;
    if !claimed {
        return Ok(());
    }
    let owns = || {
        !ctx.cancel.is_cancelled()
            && ctx.ownership.is_none_or(|owns| owns())
            && ctx.state.lock().is_ok_and(|state| {
                state
                    .owns_command_delivery(key, &owner, &now())
                    .unwrap_or(false)
            })
    };
    let _claim = DeliveryClaim {
        ctx,
        key,
        owner: &owner,
    };
    deliver_claimed(vcs, login, ctx, key, &owner, &owns, history).await
}

struct DeliveryClaim<'a> {
    ctx: &'a DeliveryContext<'a>,
    key: CommandKey<'a>,
    owner: &'a str,
}

impl Drop for DeliveryClaim<'_> {
    fn drop(&mut self) {
        if let Ok(state) = self.ctx.state.lock() {
            let _ = state.release_command_delivery(self.key, self.owner);
        }
    }
}

async fn deliver_claimed(
    vcs: &Gh,
    login: &str,
    ctx: &DeliveryContext<'_>,
    key: CommandKey<'_>,
    owner: &str,
    owns: &(dyn Fn() -> bool + Sync),
    history: Option<ReplyHistory<'_>>,
) -> rusqlite::Result<()> {
    if !owns() {
        return Ok(());
    }
    let reference = PrRef {
        repo: key.repo.into(),
        number: key.pr as u64,
    };
    let receipt = ctx
        .state
        .lock()
        .map_err(sql_error)?
        .command_receipt(key)
        .map_err(sql_error)?;
    let Some(receipt) = receipt else {
        return Ok(());
    };
    let fence = command_write_fence(owns);
    let options = WriteOptions {
        cancellation: Some(ctx.cancel),
        before_write: Some(&fence),
    };
    let posted_review = receipt.reply_kind.as_deref() == Some("review");
    let replied = if posted_review {
        receipt.reply_posted_at.is_some()
            || (owns()
                && ctx
                    .state
                    .lock()
                    .map_err(sql_error)?
                    .confirm_command_review(key, owner, &now())
                    .map_err(sql_error)?)
    } else {
        match &receipt.reply {
            Some(text) if receipt.reply_posted_at.is_none() => {
                let stuck = ctx.state.lock().map_err(sql_error)?.connection().query_row(
                "SELECT stuck_at IS NOT NULL FROM pr_commands WHERE repo=?1 AND pr=?2 AND comment_id=?3",
                params![key.repo,key.pr,key.comment_id], |r| r.get::<_,bool>(0))?;
                if stuck {
                    false
                } else {
                    let fail = |reason, stuck, at: &str| {
                        if owns() {
                            ctx.state
                                .lock()
                                .map_err(sql_error)?
                                .fail_command_reply(key, owner, reason, stuck, at)
                                .map_err(sql_error)?;
                        }
                        Ok::<_, rusqlite::Error>(())
                    };
                    let mut recovered = None;
                    let mut can_post = true;
                    if let Some(attempt) = receipt.reply_attempted_at.as_deref() {
                        let marker = command_reply_marker(key.comment_id).map_err(sql_error)?;
                        let fetched;
                        let comments = match history {
                            Some(history) if history.attempt == attempt => history.comments,
                            Some(_) => None,
                            None => {
                                fetched = vcs
                                    .list_issue_comments(&reference, None, Some(ctx.cancel))
                                    .await
                                    .ok();
                                fetched.as_deref()
                            }
                        };
                        match comments {
                            Some(comments) => {
                                recovered = comments
                                    .iter()
                                    .find(|c| {
                                        matches_command_reply(
                                            &c.body,
                                            &c.author.login,
                                            login,
                                            &marker,
                                        )
                                    })
                                    .map(|c| c.id.clone());
                            }
                            None => {
                                // A failed lookup cannot rule out a previously dispatched POST.
                                fail("Command reply lookup failed", false, &now())?;
                                can_post = false;
                            }
                        }
                    }
                    if recovered.is_none() && can_post && owns() {
                        let at = now();
                        let (began, expired) = {
                            let mut state = ctx.state.lock().map_err(sql_error)?;
                            let began = state
                                .begin_command_reply(key, owner, &at)
                                .map_err(sql_error)?;
                            let expired = !began && state.connection().query_row(
                            "SELECT COALESCE(julianday(delivery_started_at)<=julianday(?4,'-1 day'),0) FROM pr_commands WHERE repo=?1 AND pr=?2 AND comment_id=?3",
                            params![key.repo,key.pr,key.comment_id,at], |r| r.get::<_,bool>(0))?;
                            (began, expired)
                        };
                        if expired {
                            fail("Command reply retry window expired", true, &at)?;
                        } else if began {
                            let body =
                                marked_command_reply(text, key.comment_id).map_err(sql_error)?;
                            match vcs.post_issue_comment(&reference, &body, options).await {
                                Ok(comment) => recovered = Some(comment.id),
                                Err(error) => {
                                    fail("Command reply write failed", permanent(&error), &now())?
                                }
                            }
                        }
                    }
                    if let Some(id) = recovered
                        && owns()
                    {
                        ctx.state
                            .lock()
                            .map_err(sql_error)?
                            .confirm_command_reply(key, owner, &id, &now())
                            .map_err(sql_error)?
                    } else {
                        false
                    }
                }
            }
            _ => receipt.reply_posted_at.is_some(),
        }
    };
    if owns() {
        // Eyes cleanup is independent of a delayed or failed reply.
        remove_eyes(vcs, login, ctx, key, &reference, options, owns).await?;
    }
    if !replied || !owns() {
        return Ok(());
    }
    if posted_review {
        settle_posted_review(vcs, ctx, key, owner, &reference, owns).await?;
        return Ok(());
    }
    let content = if receipt.status == "completed" {
        "+1"
    } else {
        "confused"
    };
    let complete = ctx.state.lock().map_err(sql_error)?.connection().query_row("SELECT EXISTS(SELECT 1 FROM pr_command_reactions WHERE repo=?1 AND pr=?2 AND comment_id=?3 AND content=?4 AND added_at IS NOT NULL)",params![key.repo,key.pr,key.comment_id,content],|r| r.get::<_,bool>(0))?;
    if !complete
        && !login.is_empty()
        && let Ok(existing) = vcs
            .list_issue_comment_reactions(&reference, key.comment_id, content)
            .await
    {
        let id = match existing
            .into_iter()
            .find(|r| r.login.eq_ignore_ascii_case(login))
        {
            Some(reaction) => Some(reaction.id),
            None => vcs
                .add_issue_comment_reaction(&reference, key.comment_id, content, options)
                .await
                .ok()
                .flatten(),
        };
        if let Some(id) = id
            && owns()
        {
            ctx.state.lock().map_err(sql_error)?.connection().execute("INSERT INTO pr_command_reactions(repo,pr,comment_id,content,reaction_id,intent_at,added_at) VALUES (?1,?2,?3,?4,?5,?6,?6) ON CONFLICT(repo,pr,comment_id,content) DO UPDATE SET reaction_id=excluded.reaction_id,added_at=excluded.added_at",params![key.repo,key.pr,key.comment_id,content,id,now()])?;
        }
    }
    if owns() {
        ctx.state.lock().map_err(sql_error)?.connection().execute("UPDATE pr_commands SET acked_at=?6 WHERE repo=?1 AND pr=?2 AND comment_id=?3 AND delivery_owner=?4 AND acked_at IS NULL AND retirement_reason IS NULL AND reply_posted_at IS NOT NULL
            AND EXISTS(SELECT 1 FROM pr_command_reactions r WHERE r.repo=?1 AND r.pr=?2 AND r.comment_id=?3 AND r.content=?5 AND r.added_at IS NOT NULL)
            AND NOT EXISTS(SELECT 1 FROM pr_command_reactions r WHERE r.repo=?1 AND r.pr=?2 AND r.comment_id=?3 AND r.content='eyes' AND r.removed_at IS NULL)",params![key.repo,key.pr,key.comment_id,owner,content,now()])?;
    }
    Ok(())
}

async fn remove_eyes(
    vcs: &Gh,
    login: &str,
    ctx: &DeliveryContext<'_>,
    key: CommandKey<'_>,
    reference: &PrRef,
    options: WriteOptions<'_>,
    owns: &(dyn Fn() -> bool + Sync),
) -> rusqlite::Result<()> {
    let eyes: Option<Option<String>> = ctx.state.lock().map_err(sql_error)?.connection().query_row(
        "SELECT reaction_id FROM pr_command_reactions WHERE repo=?1 AND pr=?2 AND comment_id=?3 AND content='eyes' AND removed_at IS NULL",
        params![key.repo,key.pr,key.comment_id], |r| r.get(0)).optional()?;
    let Some(eyes) = eyes else {
        return Ok(());
    };
    let id = match eyes {
        Some(id) => id,
        None => {
            let Ok(reactions) = vcs
                .list_issue_comment_reactions(reference, key.comment_id, "eyes")
                .await
            else {
                return Ok(());
            };
            // A negative listing does not settle an ambiguous POST that may still become visible.
            let Some(reaction) = reactions
                .into_iter()
                .find(|r| r.login.eq_ignore_ascii_case(login))
            else {
                return Ok(());
            };
            if !owns() {
                return Ok(());
            }
            let at = now();
            let mut state = ctx.state.lock().map_err(sql_error)?;
            let tx = state.connection_mut().transaction()?;
            tx.execute("UPDATE pr_command_reactions SET reaction_id=?4,added_at=COALESCE(added_at,?5) WHERE repo=?1 AND pr=?2 AND comment_id=?3 AND content='eyes' AND reaction_id IS NULL AND removed_at IS NULL",
                params![key.repo,key.pr,key.comment_id,reaction.id,at])?;
            tx.execute("UPDATE command_eyes_attempts SET settled_at=?4,outcome='added' WHERE repo=?1 AND pr=?2 AND comment_id=?3 AND settled_at IS NULL",
                params![key.repo,key.pr,key.comment_id,at])?;
            tx.commit()?;
            reaction.id
        }
    };
    if vcs
        .delete_issue_comment_reaction(reference, key.comment_id, &id, options)
        .await
        .is_ok()
        && owns()
    {
        ctx.state.lock().map_err(sql_error)?.connection().execute("UPDATE pr_command_reactions SET removed_at=?4,deleted_reaction_id=?5 WHERE repo=?1 AND pr=?2 AND comment_id=?3 AND content='eyes' AND reaction_id=?5 AND removed_at IS NULL",
            params![key.repo,key.pr,key.comment_id,now(),id])?;
    }
    Ok(())
}

async fn settle_posted_review(
    vcs: &Gh,
    ctx: &DeliveryContext<'_>,
    key: CommandKey<'_>,
    owner: &str,
    reference: &PrRef,
    owns: &(dyn Fn() -> bool + Sync),
) -> rusqlite::Result<()> {
    let success: Option<String> = ctx.state.lock().map_err(sql_error)?.connection().query_row(
        "SELECT reaction_id FROM pr_command_reactions WHERE repo=?1 AND pr=?2 AND comment_id=?3 AND content='+1' AND removed_at IS NULL",params![key.repo,key.pr,key.comment_id],|r| r.get(0)).optional()?.flatten();
    if let Some(id) = success {
        let fence = command_write_fence(owns);
        if vcs
            .delete_issue_comment_reaction(
                reference,
                key.comment_id,
                &id,
                WriteOptions {
                    cancellation: Some(ctx.cancel),
                    before_write: Some(&fence),
                },
            )
            .await
            .is_err()
            || !owns()
        {
            return Ok(());
        }
    }
    if !owns() {
        return Ok(());
    }
    let at = now();
    let state = ctx.state.lock().map_err(sql_error)?;
    let conn = state.connection();
    conn.execute("INSERT INTO pr_command_reactions(repo,pr,comment_id,content,intent_at,removed_at) VALUES (?1,?2,?3,'+1',?4,?4)
        ON CONFLICT(repo,pr,comment_id,content) DO UPDATE SET removed_at=COALESCE(removed_at,excluded.removed_at)",params![key.repo,key.pr,key.comment_id,at])?;
    conn.execute("UPDATE pr_commands SET acked_at=COALESCE(acked_at,?5) WHERE repo=?1 AND pr=?2 AND comment_id=?3 AND delivery_owner=?4 AND retirement_reason IS NULL AND reply_posted_at IS NOT NULL
        AND NOT EXISTS(SELECT 1 FROM pr_command_reactions r WHERE r.repo=?1 AND r.pr=?2 AND r.comment_id=?3 AND r.content='eyes' AND r.removed_at IS NULL)",params![key.repo,key.pr,key.comment_id,owner,at])?;
    Ok(())
}
