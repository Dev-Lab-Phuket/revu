//! Synchronize trusted replies to findings without repeating remote effects.

use std::{
    collections::{HashMap, HashSet},
    path::Path,
    sync::{Arc, Mutex},
    time::Duration,
};

use chrono::{DateTime, Utc};
use revu_core::{
    child_env::ChildEnv,
    config::Config,
    control::utf16_prefix,
    model_overrides::resolve_effective_models,
    types::{
        Finding, Learning, LearningKind, LearningScope, LearningSource, ModelStage, ModelStats,
        Outcome,
    },
};
use tokio_util::sync::CancellationToken;

use crate::{
    cli::{local_review::new_run_id, poll::stamp},
    input::{
        git::{Git, GitOptions, local::PrepareContext},
        pr::{PrRequest, with_pinned_pr},
        worktree::Worktree,
    },
    memory::{
        file::FileMemory,
        hindsight_enabled,
        learnings::{AddLearning, LearningStore},
        retention::{Batch, Delivery, OutcomeMemory, OutcomeProjection},
    },
    providers::build_memory_provider,
    runner::{
        decision::DecisionCancellation, decision_factory::DecisionClients, direct::create_runner,
    },
    stages::{
        decision_coordinator::DecisionCoordinator, decision_state::read_decision_calibration,
    },
    state::{
        StateDb,
        db::{
            fixcheck::{LeaseKind, PullLease},
            providers::FeedbackRetentionKey,
            service::{FeedbackOutcome, FindingCursor},
            transactions::FindingRecord,
        },
        memory_diagnostics::RetentionCounts,
    },
    tools::policy::{ToolPolicy, Worktree as ToolWorktree},
    vcs::{
        ACK_MARKER, Gh, MarkedThreads, OriginalRef, PrRef, ProviderError, ReviewThread,
        ThreadComment, WriteOptions,
    },
};

use super::{
    classify::{
        Classifier, LearningCandidate, ThreadInput, classify_batch, directive_scope,
        extract_learning_candidate, line_touched, retention_disposition,
    },
    commands::is_command_reply,
    finding::{FeedbackState, finding_from_thread},
    threads::{
        ReplyClassification, ReplySource, ThreadReplyContext, TrustedReply, classify_thread,
    },
    trust::{PermissionInput, is_privileged_actor, is_revu_authored, is_trusted_actor},
};

#[derive(Default)]
pub struct FeedbackResult {
    pub partial: bool,
    pub processed: usize,
    pub trusted: usize,
    pub ignored: usize,
    pub actionable: usize,
    pub acked: usize,
    pub resolved: usize,
    pub learned: usize,
    pub questions: usize,
    pub diagnostics: Vec<String>,
    pub retention: Option<RetentionCounts>,
}

impl FeedbackResult {
    fn note(&mut self, text: &str) {
        if self.diagnostics.len() < 20 {
            let prefix = utf16_prefix(text, 300);
            self.diagnostics.push(if prefix.len() < text.len() {
                format!("{prefix}…")
            } else {
                prefix
            });
        }
    }

    fn partial(&mut self, text: &str) {
        self.partial = true;
        self.note(text);
    }

    pub fn summary(&self) -> String {
        let summary = format!(
            "Feedback {}: processed {}, learned {}, acked {}, resolved {}",
            if self.partial { "partial" } else { "ok" },
            self.processed,
            self.learned,
            self.acked,
            self.resolved
        );
        match self.retention {
            Some(counts) => format!(
                "{summary}\nFeedback memory: attempted {}, retained {}, failed {}, uncertain {}, skipped {}",
                u32::from(counts.attempted),
                u32::from(counts.retained),
                u32::from(counts.failed),
                u32::from(counts.uncertain),
                u32::from(counts.skipped),
            ),
            None => summary,
        }
    }
}

pub struct FeedbackOptions<'a> {
    pub checkout: &'a Path,
    pub tmp: &'a Path,
    pub home: Option<&'a Path>,
    pub config_dir: &'a Path,
    pub config: &'a Config,
    pub reference: &'a PrRef,
    pub provider: &'a Gh,
    pub state: &'a StateDb,
    pub state_path: &'a Path,
    pub store: &'a LearningStore,
    pub teachers: &'a HashSet<String>,
    pub expected_bot: Option<&'a str>,
    pub overrides: &'a ModelStats,
    pub allow_models: &'a dyn Fn() -> bool,
    pub env: &'a ChildEnv,
    pub cancel: &'a CancellationToken,
}

fn time(comment: &ThreadComment) -> Option<DateTime<chrono::FixedOffset>> {
    DateTime::parse_from_rfc3339(comment.created_at.as_deref()?).ok()
}

pub async fn run_feedback(opts: FeedbackOptions<'_>) -> Result<FeedbackResult, ProviderError> {
    let mut result = FeedbackResult::default();
    let owner = new_run_id();
    let lease = PullLease {
        repo: &opts.reference.repo,
        pr: i64::try_from(opts.reference.number)?,
        owner: &owner,
        kind: LeaseKind::Feedback,
    };
    if !opts.state.acquire_pull_lease(
        lease,
        None,
        &stamp(Utc::now() - chrono::Duration::minutes(5)),
    )? {
        result.partial("feedback already running for PR");
        // The reference returns early without emitting its buffered diagnostics.
        result.diagnostics.clear();
        return Ok(result);
    }
    let mut context = Context {
        lease,
        git: Git::new(opts.env),
        opts,
        worktree: std::cell::OnceCell::new(),
    };
    let mut receipts = Batch::default();
    let sync = context.sync(&mut result, &mut receipts).await;
    if let Some((worktree, _)) = context.worktree.take() {
        worktree.cleanup_after_failure(&context.git, |message| result.partial(message));
    }
    if let Ok(Some(head)) = &sync
        && !result.partial
        && !context.opts.cancel.is_cancelled()
        && hindsight_enabled(context.opts.config)
    {
        result.retention = Some(Box::pin(context.retain(head, &receipts)).await);
    }
    if let Err(error) = context.opts.state.release_pull_lease(lease) {
        result.partial(&format!("feedback claim release failed: {error}"));
    }
    sync?;
    Ok(result)
}

struct Context<'a> {
    lease: PullLease<'a>,
    git: Git,
    opts: FeedbackOptions<'a>,
    worktree: std::cell::OnceCell<(Worktree, String)>,
}

struct FeedbackReceipt {
    fingerprint: String,
    revision: i64,
    cursor: String,
    outcome: Outcome,
    learning: Option<Learning>,
    memory: OutcomeMemory,
    evidence: Evidence,
}

/// The replies that established a disposition, for re-checking before delivery.
struct Evidence {
    thread: String,
    root: ThreadComment,
    replies: Vec<ThreadComment>,
    actor: Option<String>,
}

impl Evidence {
    /// Every reply used to establish agreement must survive unchanged, with
    /// no unrecorded reply at or after the last one's timestamp (or with no
    /// timestamp), except Revu's own acknowledgement.
    fn holds(&self, threads: &[ReviewThread], fingerprint: &str) -> bool {
        let mut correlated = threads
            .iter()
            .filter(|row| row.fingerprint.as_deref() == Some(fingerprint));
        let (Some(thread), None, Some(cursor)) =
            (correlated.next(), correlated.next(), self.replies.last())
        else {
            return false;
        };
        let actor = self.actor.as_deref();
        let cursor_time = time(cursor);
        thread.id == self.thread
            // The root was authenticated earlier; quoted markers cannot replace it.
            && thread.comments.first() == Some(&self.root)
            && self.replies.iter().all(|reply| {
                let mut matching = thread
                    .comments
                    .iter()
                    .filter(|comment| comment.id == reply.id);
                matching.next() == Some(reply) && matching.next().is_none()
            })
            && !thread.comments.iter().skip(1).any(|comment| {
                !is_trusted_feedback_ack(comment, actor)
                    && time(comment).is_none_or(|timestamp| Some(timestamp) >= cursor_time)
                    && !self.replies.iter().any(|reply| reply.id == comment.id)
            })
    }
}

impl Context<'_> {
    async fn retain(&self, head: &str, receipts: &Batch<FeedbackReceipt>) -> RetentionCounts {
        let token = self
            .opts
            .env
            .get(std::ffi::OsStr::new("HINDSIGHT_API_KEY"))
            .and_then(|token| token.to_str());
        let mut delivery =
            Delivery::new(self.opts.config, self.lease.repo, token, self.opts.cancel);
        delivery.counts.skipped.add(receipts.omitted);
        let receipts = &receipts.kept;
        if receipts.is_empty() || !delivery.available() {
            delivery.counts.skipped.add(receipts.len());
            return delivery.counts;
        }
        if !delivery.prepare().await {
            delivery.counts.failed.add(receipts.len());
            return delivery.counts;
        }
        for (index, receipt) in receipts.iter().enumerate() {
            // Replies can be edited or contradicted at any point before this
            // send, including while an earlier outcome was being delivered.
            let listing = delivery
                .within(self.opts.provider.list_threads(self.opts.reference))
                .await
                .and_then(Result::ok);
            if !listing.is_some_and(|listing| {
                listing.complete_at(head)
                    && receipt
                        .evidence
                        .holds(&listing.threads, &receipt.fingerprint)
            }) {
                delivery.counts.skipped.add(1);
                continue;
            }
            delivery
                .deliver(
                    index,
                    || {
                        // An operator can also undo a learning before the claim.
                        if receipt
                            .learning
                            .as_ref()
                            .is_some_and(|saved| !self.still_learned(saved))
                        {
                            return Ok(false);
                        }
                        self.opts
                            .state
                            .claim_feedback_retention(FeedbackRetentionKey {
                                lease: self.lease,
                                fingerprint: &receipt.fingerprint,
                                revision: receipt.revision,
                                cursor: &receipt.cursor,
                                outcome: receipt.outcome,
                                learning: receipt.learning.as_ref().map(|row| row.id.as_str()),
                            })
                    },
                    &receipt.memory,
                )
                .await;
        }
        delivery.counts
    }

    fn still_learned(&self, saved: &Learning) -> bool {
        self.opts.store.load().learnings.into_iter().any(|mut row| {
            row.hits = saved.hits;
            row.last_hit.clone_from(&saved.last_hit);
            &row == saved
        })
    }

    /// Re-reads the threads, or returns `None` when this thread should wait for the next sync.
    async fn relist(
        &self,
        result: &mut FeedbackResult,
    ) -> Result<Option<MarkedThreads>, ProviderError> {
        let listing = tokio::select! {
            biased;
            _ = self.opts.cancel.cancelled() => return Ok(None),
            listing = Box::pin(self.opts.provider.list_threads(self.opts.reference)) => listing?,
        };
        if listing.status != "ok" {
            result.partial("thread re-read was partial");
            return Ok(None);
        }
        Ok(Some(listing))
    }

    fn renew(&self, result: &mut FeedbackResult) -> Result<bool, ProviderError> {
        let owned = !self.opts.cancel.is_cancelled()
            && self.opts.state.renew_pull_lease(self.lease, None)?;
        if !owned {
            result.partial("feedback claim lost");
        }
        Ok(owned)
    }

    fn cwd(&self) -> Result<&Path, ProviderError> {
        if self.worktree.get().is_none() {
            let stopped = || self.opts.cancel.is_cancelled();
            let context = PrepareContext {
                git: &self.git,
                tmp: self.opts.tmp,
                options: GitOptions {
                    timeout: Some(Duration::from_secs(30)),
                    stdout_limit: Some(128 * 1024),
                    cancelled: Some(&stopped),
                    ..GitOptions::default()
                },
                diagnostic: &|text| eprintln!("{text}"),
            };
            let (base, worktree) = with_pinned_pr(
                context,
                self.opts.checkout,
                PrRequest::Ref(self.opts.reference),
                self.opts.provider,
                None,
                |_, _, info, _, _, _| Ok(info.base_sha),
            )?;
            let _ = self.worktree.set((worktree, base));
        }
        Ok(self.worktree.get().expect("prepared worktree").0.cwd())
    }

    fn prepared(&self) -> &(Worktree, String) {
        self.worktree.get().expect("prepared worktree")
    }

    async fn sync(
        &self,
        result: &mut FeedbackResult,
        receipts: &mut Batch<FeedbackReceipt>,
    ) -> Result<Option<String>, ProviderError> {
        let mut listing = tokio::select! {
            biased;
            _ = self.opts.cancel.cancelled() => return Ok(None),
            listing = self.opts.provider.list_threads(self.opts.reference) => listing?,
        };
        if listing.status != "ok" {
            for note in listing.notes {
                result.partial(note);
            }
            result.partial = true;
            result.diagnostics.clear();
            return Ok(None);
        }
        let pull = tokio::select! {
            biased;
            _ = self.opts.cancel.cancelled() => return Ok(None),
            pull = self.opts.provider.pull_request(self.opts.reference) => pull,
        };
        let (author, head) = match pull {
            Ok(pr) => (pr.author, pr.info.head_sha),
            Err(error) => {
                result.partial(&format!("pr info lookup failed: {error}"));
                result.diagnostics.clear();
                return Ok(None);
            }
        };
        listing.threads.sort_by_cached_key(|thread| {
            (
                thread
                    .comments
                    .iter()
                    .filter(|c| !is_revu_authored(&c.body, &c.author, None))
                    .filter_map(time)
                    .max(),
                thread.id.clone(),
            )
        });
        let mut permissions = HashMap::new();
        let models = resolve_effective_models(self.opts.config, self.opts.overrides)?;
        let config = &self.opts.config["decisions"];
        let clients = DecisionClients::default();
        let warnings = Arc::new(Mutex::new(Vec::<String>::new()));
        let notices = warnings.clone();
        let warn: crate::runner::decision::DecisionWarning = Arc::new(move |message| {
            if let Ok(mut notices) = notices.lock()
                && notices.len() < 20
                && !notices.iter().any(|notice| notice == message)
            {
                notices.push(message.into());
            }
        });
        let client = (config["reply"]["mode"] != "off")
            .then(|| clients.create(config, self.opts.home, self.opts.checkout, warn.clone()))
            .flatten();
        let calibration = if client.is_some() {
            read_decision_calibration(self.opts.config_dir)
        } else {
            vec![]
        };
        let decision = DecisionCoordinator {
            config,
            client: client.as_deref(),
            calibration: &calibration,
            recorder: Some(self.opts.state),
            repo: self.lease.repo,
            run_id: None,
            warn: &warn,
        };
        let retention = hindsight_enabled(self.opts.config);
        // The CLI's own account can author both roots and acknowledgements,
        // including the ones this sync is about to post.
        let current_user = if retention
            && self.opts.expected_bot.is_none()
            && !listing.threads.is_empty()
        {
            tokio::select! {
                biased;
                _ = self.opts.cancel.cancelled() => return Ok(None),
                login = tokio::time::timeout(Duration::from_secs(1), self.opts.provider.current_user()) => login.ok().and_then(Result::ok),
            }
        } else {
            None
        };
        let retention_actor = self.opts.expected_bot.or(current_user.as_deref());
        let unique = |thread: &ReviewThread| {
            thread.fingerprint.as_ref().is_some_and(|fingerprint| {
                listing
                    .threads
                    .iter()
                    .filter(|other| other.fingerprint.as_ref() == Some(fingerprint))
                    .count()
                    == 1
            })
        };
        for thread in &listing.threads {
            if !self.renew(result)? {
                break;
            }
            if let Err(error) = self
                .process(
                    thread,
                    &author,
                    &mut permissions,
                    models.get(&ModelStage::Classifier).map(String::as_str),
                    &decision,
                    result,
                    (retention && unique(thread)).then_some((&mut *receipts, retention_actor)),
                )
                .await
            {
                result.partial(&format!("thread {} failed: {error}", thread.id));
            }
        }
        if let Ok(warnings) = warnings.lock() {
            for message in &*warnings {
                result.note(message);
            }
        }
        Ok(Some(head))
    }

    #[allow(clippy::too_many_arguments)]
    async fn process(
        &self,
        thread: &ReviewThread,
        author: &str,
        permissions: &mut HashMap<String, bool>,
        model: Option<&str>,
        decision: &DecisionCoordinator<'_>,
        result: &mut FeedbackResult,
        retention: Option<(&mut Batch<FeedbackReceipt>, Option<&str>)>,
    ) -> Result<(), ProviderError> {
        let Some(fingerprint) = thread.fingerprint.as_deref() else {
            return Ok(());
        };
        let Some(record) =
            self.opts
                .state
                .lookup_feedback_state(self.lease.repo, self.lease.pr, fingerprint)?
        else {
            result.partial(&format!("unknown finding for thread {}", thread.id));
            return Ok(());
        };
        let revision = self.opts.state.feedback_revision(self.lease, fingerprint)?;
        let mut comments: Vec<_> = thread.comments.iter().collect();
        comments.sort_by(|a, b| time(a).cmp(&time(b)).then_with(|| a.id.cmp(&b.id)));
        let is_revu = |c: &ThreadComment| {
            c.author_type.eq_ignore_ascii_case("bot")
                || c.author.is_empty()
                || is_revu_authored(&c.body, &c.author, self.opts.expected_bot)
        };
        let latest = comments.iter().rev().copied().find(|c| !is_revu(c));
        let index = record
            .last_seen_comment_id
            .as_ref()
            .and_then(|id| comments.iter().position(|c| &c.id == id));
        let after = record
            .last_seen_at
            .as_deref()
            .and_then(|text| DateTime::parse_from_rfc3339(text).ok());
        let mut trusted = Vec::new();
        let mut command = None;
        let mut human = false;
        for (position, comment) in comments.into_iter().enumerate() {
            if index.map_or_else(
                || {
                    time(comment).is_none_or(|at| {
                        at.timestamp() < 0 || after.is_some_and(|after| at < after)
                    })
                },
                |index| position <= index,
            ) {
                continue;
            }
            if is_revu(comment) {
                result.ignored += 1;
                continue;
            }
            result.processed += 1;
            if is_command_reply(&comment.body) {
                result.ignored += 1;
                command = Some(comment);
                continue;
            }
            human = true;
            let mut warn = |text: String| result.partial(&text);
            if is_trusted_actor(
                PermissionInput {
                    author: &comment.author,
                    permissions,
                    provider: self.opts.provider,
                    reference: self.opts.reference,
                    on_failure: Some(&mut warn),
                },
                author,
                self.opts.teachers,
            )
            .await
            {
                trusted.push(comment.clone());
            } else {
                result.ignored += 1;
            }
        }
        result.trusted += trusted.len();
        let Some(cursor) = trusted.last() else {
            if let Some(cursor) = command.or_else(|| {
                (!human && thread.resolved && has_ack(thread))
                    .then_some(latest)
                    .flatten()
            }) {
                self.advance(&record, cursor, result)?;
            }
            return Ok(());
        };
        if !self.renew(result)? {
            return Ok(());
        }
        let finding = finding_from_thread(
            thread,
            &FeedbackState {
                fingerprint: fingerprint.into(),
                comment_id: record.comment_id.clone(),
                severity: serde_json::from_value(record.severity.clone().into())?,
                file: record.file.clone(),
                line: u64::try_from(record.line)?,
                rule_id: record.rule_id.clone(),
            },
        );
        let input = ThreadInput {
            id: &thread.id,
            file: &record.file,
            line: finding.line,
            comments: &trusted,
        };
        let replies: Vec<_> = trusted
            .iter()
            .map(|c| TrustedReply {
                id: &c.id,
                author: &c.author,
                created_at: c.created_at.as_deref().unwrap_or_default(),
                body: &c.body,
            })
            .collect();
        let decision_cancel = DecisionCancellation::default();
        let context = ThreadReplyContext {
            repo: self.lease.repo,
            pr: self.opts.reference.number,
            thread_id: &thread.id,
            finding: &finding,
            thread_comment_count: thread.comments.len(),
            comments: &replies,
        };
        let explicit = classify_batch(&input, None)
            .await
            .ok()
            .flatten()
            .map(reply_classification);
        let decision = if explicit.is_none() && decision.client.is_some() {
            (self.opts.allow_models)().then_some(decision)
        } else {
            None
        };
        let classification = tokio::select! {
            _ = self.opts.cancel.cancelled() => { decision_cancel.cancel(); return Ok(()); }
            value = classify_thread(&context, explicit, decision, &decision_cancel, async {
                let model = model.filter(|_| (self.opts.allow_models)())?;
                let mut runner = self.runner(model).ok()?;
                classify_batch(&input, Some(self.classifier(&mut runner, model))).await.ok().flatten().map(reply_classification)
            }, self.touched(thread)) => value,
        };
        let Some((classification, source)) = classification else {
            result.partial(&format!("classification failed for thread {}", thread.id));
            return Ok(());
        };
        if !self.renew(result)? {
            return Ok(());
        }
        let outcome = outcome_name(classification.outcome);
        if !self.outcome(
            fingerprint,
            revision,
            outcome,
            &source,
            record.learning_id.as_deref(),
        )? {
            result.partial("feedback outcome update conflicted");
            return Ok(());
        }
        if matches!(classification.outcome, Outcome::Open | Outcome::Question) {
            result.questions += usize::from(classification.outcome == Outcome::Question);
            return self.advance(&record, cursor, result).map(|_| ());
        }
        result.actionable += 1;
        let mut learning = record.learning_id.as_ref().and_then(|id| {
            self.opts
                .store
                .load()
                .learnings
                .into_iter()
                .find(|row| &row.id == id)
        });
        if record.learning_id.is_none()
            && matches!(
                classification.outcome,
                Outcome::Rejected | Outcome::Instruction
            )
        {
            learning = self
                .opts
                .store
                .load()
                .learnings
                .into_iter()
                .find(|row| row.source.thread == thread.id);
            if learning.is_none()
                && let Some(mut candidate) = self
                    .learning(thread, &input, &finding, cursor, model, permissions, result)
                    .await?
            {
                if !self.renew(result)?
                    || !self.opts.state.owns_feedback_revision(
                        self.lease,
                        fingerprint,
                        revision + 1,
                    )?
                {
                    result.partial("feedback outcome update conflicted");
                    return Ok(());
                }
                if classification.outcome == Outcome::Rejected
                    && candidate.scope != LearningScope::Repo
                {
                    candidate.kind = LearningKind::Exception;
                }
                learning = Some(self.opts.store.add(candidate)?);
                result.learned += 1;
            }
        }
        let retention_revision = revision + 1 + i64::from(learning.is_some());
        if let Some(learning) = &learning
            && !self.outcome(
                fingerprint,
                revision + 1,
                outcome,
                &source,
                Some(&learning.id),
            )?
        {
            result.partial("feedback outcome update conflicted");
            return Ok(());
        }
        if !self.renew(result)? {
            return Ok(());
        }
        // Preserve the legacy file projection (including the file fallback on
        // Hindsight construction failure), without any early network export.
        let memory = build_memory_provider(
            self.opts.config,
            FileMemory::new(self.opts.store.clone()),
            self.lease.repo,
            None,
            |message| result.note(message),
        );
        if memory.name() == "file" {
            let mut outcome_db = StateDb::open(self.opts.state_path)?;
            let retained = memory
                .retain_outcome(
                    Some(&mut outcome_db),
                    self.lease.repo,
                    &finding,
                    classification.outcome,
                    None,
                    None,
                )
                .await;
            if !retained.retained {
                result.partial("local memory unavailable");
            }
        }
        if !self.renew(result)? {
            return Ok(());
        }
        let Some(fresh) = self.relist(result).await? else {
            return Ok(());
        };
        let Some(target) = fresh.threads.iter().find(|row| row.id == thread.id) else {
            result.partial(&format!("thread disappeared: {}", thread.id));
            return Ok(());
        };
        // A second connection makes the pre-dispatch check safe inside the Send VCS adapter.
        let db = Mutex::new(StateDb::open(self.opts.state_path)?);
        let lease = self.lease;
        let owns = || {
            db.lock()
                .is_ok_and(|db| db.renew_pull_lease(lease, None).unwrap_or(false))
        };
        let fence = crate::vcs::service::command_write_fence(&owns);
        let write = WriteOptions {
            cancellation: Some(self.opts.cancel),
            before_write: Some(&fence),
        };
        let acknowledged = has_ack(target);
        if !acknowledged {
            if !self.renew(result)? {
                return Ok(());
            }
            self.opts
                .provider
                .reply(
                    self.opts.reference,
                    &thread.id,
                    &ack_body(outcome, learning.as_ref(), !target.resolved),
                    write,
                )
                .await?;
            result.acked += 1;
        }
        if !target.resolved {
            // Resolving would hide a reply that this outcome does not reflect, even
            // one posted during the acknowledgement. The next sync classifies it
            // and can then resolve the thread.
            let Some(latest) = self.relist(result).await? else {
                return Ok(());
            };
            if !self.renew(result)? {
                return Ok(());
            }
            let unchanged = latest.threads.iter().any(|row| {
                row.id == thread.id
                    && row
                        .comments
                        .iter()
                        .all(|comment| is_revu(comment) || thread.comments.contains(comment))
            });
            if !unchanged {
                result.partial(&format!(
                    "thread changed during sync, left open: {}",
                    thread.id
                ));
            } else {
                match self
                    .opts
                    .provider
                    .resolve_thread(self.opts.reference, &thread.id, write)
                    .await
                {
                    Ok(()) => result.resolved += 1,
                    Err(error) if error.resolve_denied() => {
                        result.partial(&format!("acked, resolve manually: {}", thread.id))
                    }
                    Err(error) => return Err(error.into()),
                }
            }
        }
        if self.advance(&record, cursor, result)?
            && let Some((receipts, retention_actor)) = retention
            && (!acknowledged || trusted_feedback_ack(target, retention_actor))
            && source == ReplySource::Explicit
            && let Some((outcome, directive)) =
                explicit_retention(&trusted, cursor, classification.outcome)
            && feedback_retention_target(thread, &record, retention_actor)
            && feedback_retention_target(target, &record, retention_actor)
            && let Some(root) = thread.comments.first()
            && let evidence = (Evidence {
                thread: thread.id.clone(),
                root: root.clone(),
                replies: trusted.clone(),
                actor: retention_actor.map(str::to_owned),
            })
            && evidence.holds(&fresh.threads, fingerprint)
            && let Ok(repo) = revu_core::state::normalize_repo(self.lease.repo)
        {
            let learning = if let Some((statement, scope)) = &directive {
                let normalized =
                    |value: &str| value.split_whitespace().collect::<Vec<_>>().join(" ");
                let Some(row) = learning.as_ref().filter(|row| {
                    normalized(&row.statement)
                        == normalized(&super::classify::durable_directive_statement(statement))
                        // An earlier learning on this thread is reused as saved.
                        && row.scope == *scope
                        && scope_pattern(*scope, &finding) == Some(&row.pattern)
                        && row.source.thread == thread.id
                        && row.source.pr == self.opts.reference.number
                        && row.source.author.eq_ignore_ascii_case(&cursor.author)
                        && row.source.origin.is_none()
                }) else {
                    return Ok(());
                };
                Some(row.clone())
            } else {
                None
            };
            receipts.push(FeedbackReceipt {
                fingerprint: fingerprint.into(),
                revision: retention_revision,
                cursor: cursor.id.clone(),
                outcome,
                learning,
                memory: OutcomeMemory::new(OutcomeProjection {
                    repo: &repo,
                    pr: self.lease.pr,
                    fingerprint,
                    cursor: Some(&cursor.id),
                    file: &record.file,
                    line: finding.line,
                    rule_id: record.rule_id.as_deref(),
                    title: &finding.title,
                    body: &finding.body,
                    kind: finding.kind,
                    outcome,
                    note: Some(classification.note.as_str()).filter(|note| !note.is_empty()),
                    directive: directive.as_ref().map(|(statement, _)| statement.as_str()),
                }),
                evidence,
            });
        }
        Ok(())
    }

    fn runner(&self, model: &str) -> Result<crate::runner::direct::DirectRunner, ProviderError> {
        use crate::runner::{
            codex_credentials::CodexExecutionContext, codex_route::CodexHost, http::HttpClient,
            routing::TrustedRoutes,
        };

        let cwd = self.cwd()?;
        let (tree, base) = self.prepared();
        let mut runner = create_runner(
            self.opts.config,
            ToolWorktree::bind_pr(cwd, tree.git(), tree.head(), base)?,
            ToolPolicy::new(&[], None),
            None,
            Box::new(|key| std::env::var(key).ok()),
        )?;
        if TrustedRoutes::from_config(self.opts.config).targets_codex(model) {
            let home = self
                .opts
                .home
                .filter(|home| home.is_absolute())
                .ok_or("Codex owner-local home unavailable")?
                .canonicalize()?;
            let host = CodexHost::new(
                self.opts.config,
                home,
                Some(self.opts.checkout),
                CodexExecutionContext::OwnerLocal,
            );
            runner = runner.with_codex(host, Arc::new(HttpClient::new()?));
        }
        use crate::runner::contracts::Runner;
        runner.freeze_routes(&[model])?;
        Ok(runner)
    }

    fn classifier<'a>(
        &'a self,
        runner: &'a mut dyn crate::runner::contracts::Runner,
        model: &'a str,
    ) -> Classifier<'a> {
        Classifier {
            runner,
            model,
            timeout: Duration::from_secs(60),
            cancel: self.opts.cancel,
        }
    }

    async fn touched(&self, thread: &ReviewThread) -> bool {
        if !thread.resolved {
            return false;
        }
        let Some((sha, path, line, end)) = original(thread) else {
            return false;
        };
        self.cwd()
            .is_ok_and(|cwd| line_touched(self.prepared().0.git(), cwd, sha, path, line, end))
    }

    #[allow(clippy::too_many_arguments)]
    async fn learning(
        &self,
        thread: &ReviewThread,
        input: &ThreadInput<'_>,
        finding: &Finding,
        latest: &ThreadComment,
        model: Option<&str>,
        permissions: &mut HashMap<String, bool>,
        result: &mut FeedbackResult,
    ) -> Result<Option<AddLearning>, ProviderError> {
        let Some((sha, path, line, _)) = original(thread) else {
            result.partial("original context unavailable");
            return Ok(None);
        };
        let cwd = self.cwd()?;
        let excerpt = self
            .opts
            .provider
            .original_ref_excerpt(
                self.opts.reference,
                OriginalRef {
                    sha,
                    path,
                    line: usize::try_from(line)?,
                    checkout: Some((self.prepared().0.git(), cwd)),
                    radius: None,
                },
            )
            .await?;
        if !self.renew(result)? {
            return Ok(None);
        }
        let model = model.filter(|_| (self.opts.allow_models)());
        let mut runner = model.and_then(|model| self.runner(model).ok());
        let classifier = runner
            .as_mut()
            .zip(model)
            .map(|(runner, model)| self.classifier(runner, model));
        let fallback = ignore_candidate(input.comments);
        let Some(candidate) = extract_learning_candidate(
            input,
            classifier,
            (&excerpt.path, &excerpt.text),
            fallback,
            &[&finding.title, &finding.body],
        )
        .await
        else {
            result.note("no learning extracted");
            return Ok(None);
        };
        let directive = directive_scope(&latest.body);
        let scope =
            directive
                .or(candidate.scope)
                .unwrap_or(if candidate.kind == LearningKind::Rule {
                    LearningScope::Rule
                } else {
                    LearningScope::File
                });
        if scope == LearningScope::Repo {
            let mut warn = |text: String| result.partial(&text);
            if directive != Some(LearningScope::Repo)
                || !is_privileged_actor(
                    PermissionInput {
                        author: &latest.author,
                        permissions,
                        provider: self.opts.provider,
                        reference: self.opts.reference,
                        on_failure: Some(&mut warn),
                    },
                    self.opts.teachers,
                )
                .await
            {
                result.partial("repo-scope learning refused: author not privileged");
                return Ok(None);
            }
        }
        let Some(pattern) = scope_pattern(scope, finding).map(str::to_owned) else {
            result.partial("path/rule-scope learning refused: untrusted rule pattern");
            return Ok(None);
        };
        Ok(Some(AddLearning {
            aliases: None,
            kind: candidate.kind,
            scope,
            pattern,
            rule_id: finding.rule_id.clone(),
            statement: candidate.statement,
            source: LearningSource {
                pr: self.opts.reference.number,
                thread: thread.id.clone(),
                author: latest.author.clone(),
                origin: None,
            },
        }))
    }

    fn outcome(
        &self,
        fp: &str,
        revision: i64,
        outcome: &str,
        source: &ReplySource,
        learning: Option<&str>,
    ) -> Result<bool, ProviderError> {
        let source = match source {
            ReplySource::Explicit => "reply_explicit",
            ReplySource::Decision => "reply_decision",
            ReplySource::Llm => "reply_llm",
            ReplySource::LineTouched => "line_touched",
        };
        Ok(self.opts.state.update_feedback_outcome(
            self.lease,
            fp,
            FeedbackOutcome {
                revision,
                outcome,
                source,
                learning,
                at: None,
            },
        )?)
    }

    fn advance(
        &self,
        row: &FindingRecord,
        cursor: &ThreadComment,
        result: &mut FeedbackResult,
    ) -> Result<bool, ProviderError> {
        if !self.renew(result)? {
            return Ok(false);
        }
        let at = cursor
            .created_at
            .as_deref()
            .ok_or("invalid feedback cursor timestamp")?;
        let changed = self.opts.state.advance_feedback_cursor(
            self.lease,
            &row.fingerprint,
            FindingCursor {
                id: row.last_seen_comment_id.as_deref(),
                at: row.last_seen_at.as_deref(),
            },
            &cursor.id,
            Some(at),
        )?;
        if !changed {
            result.partial("feedback cursor advance lost");
        }
        Ok(changed)
    }
}

fn feedback_retention_target(
    thread: &ReviewThread,
    row: &FindingRecord,
    expected: Option<&str>,
) -> bool {
    let Some(root) = thread.comments.first() else {
        return false;
    };
    thread.fingerprint.as_deref() == Some(&row.fingerprint)
        && root
            .body
            .contains(&format!("<!-- revu:{} -->", row.fingerprint))
        && root.has_id(&row.comment_id)
        && row.thread_id.as_ref().is_none_or(|id| id == &thread.id)
        && feedback_retention_author(root, expected)
}

fn feedback_retention_author(comment: &ThreadComment, expected: Option<&str>) -> bool {
    expected.is_some_and(|login| comment.written_by(login)) || comment.written_by("revu[bot]")
}

fn trusted_feedback_ack(thread: &ReviewThread, expected: Option<&str>) -> bool {
    thread
        .comments
        .iter()
        .any(|comment| is_trusted_feedback_ack(comment, expected))
}

fn is_trusted_feedback_ack(comment: &ThreadComment, expected: Option<&str>) -> bool {
    feedback_retention_author(comment, expected)
        && comment.body.starts_with("<!-- revu:ack -->\nNoted.")
}

fn explicit_retention(
    trusted: &[ThreadComment],
    cursor: &ThreadComment,
    expected: Outcome,
) -> Option<super::classify::Disposition> {
    let disposition = retention_disposition(&cursor.body)?;
    (disposition.0 == expected
        && trusted.iter().all(|comment| {
            // A clipped body could contradict itself past the cut.
            !comment.may_be_clipped()
                && retention_disposition(&comment.body).as_ref() == Some(&disposition)
        }))
    .then_some(disposition)
}

fn reply_classification(value: super::classify::Classification) -> ReplyClassification {
    ReplyClassification {
        outcome: value.outcome,
        confidence: value.confidence,
        note: value.note.unwrap_or_default(),
    }
}

fn original(thread: &ReviewThread) -> Option<(&str, &str, u64, u64)> {
    let comment = thread.comments.first()?;
    let line = comment
        .original_start_line
        .or(comment.original_line)
        .filter(|line| *line > 0)?;
    Some((
        comment.original_commit_id.as_deref()?,
        comment.path.as_deref()?,
        line,
        comment.original_line.unwrap_or(line),
    ))
}

fn scope_pattern(scope: LearningScope, finding: &Finding) -> Option<&str> {
    match scope {
        LearningScope::Repo => Some("**"),
        LearningScope::File => Some(&finding.file),
        LearningScope::Path | LearningScope::Rule => {
            finding.rule_id.as_deref().and_then(rule_pattern)
        }
    }
}

fn rule_pattern(rule_id: &str) -> Option<&str> {
    let (pattern, _) = rule_id.strip_prefix("coderabbit:")?.split_once('#')?;
    (!pattern.is_empty() && pattern != "**" && !pattern.starts_with('/') && !pattern.contains(".."))
        .then_some(pattern)
}

#[cfg(test)]
#[test]
fn service_feedback_rule_scope_uses_only_a_bounded_coderabbit_rule_pattern() {
    assert_eq!(rule_pattern("coderabbit:src/**#a1b2"), Some("src/**"));
    for id in [
        "revu:src/**#a1b2",
        "coderabbit:**#id",
        "coderabbit:../src#id",
        "coderabbit:/src#id",
        "coderabbit:#id",
        "coderabbit:src/**",
    ] {
        assert_eq!(rule_pattern(id), None, "{id}");
    }
}

fn ignore_candidate(comments: &[ThreadComment]) -> Option<LearningCandidate> {
    use std::sync::LazyLock;
    static IGNORE: LazyLock<regex::Regex> =
        LazyLock::new(|| regex::Regex::new(r"(?im)^\s*@revu\s+ignore\b:?").unwrap());
    let comment = comments.iter().find(|c| IGNORE.is_match(&c.body))?;
    let body = IGNORE.replacen(&comment.body, 1, "");
    let statement = if body.trim().is_empty() {
        "explicit ignore"
    } else {
        body.trim()
    };
    Some(LearningCandidate {
        kind: LearningKind::Exception,
        ..LearningCandidate::preference(statement.into())
    })
}

fn has_ack(thread: &ReviewThread) -> bool {
    use std::sync::LazyLock;
    static ACK: LazyLock<regex::Regex> =
        LazyLock::new(|| regex::Regex::new(r"(?i)^\s*<!--\s*revu:ack\s*-->\s*(?:\n|$)").unwrap());
    thread
        .comments
        .iter()
        .any(|comment| ACK.is_match(&comment.body))
}

fn outcome_name(outcome: Outcome) -> &'static str {
    match outcome {
        Outcome::Open => "open",
        Outcome::Question => "question",
        Outcome::Accepted => "accepted",
        Outcome::Fixed => "fixed",
        Outcome::Rejected => "rejected",
        Outcome::Instruction => "instruction",
    }
}

fn ack_body(outcome: &str, learning: Option<&Learning>, manual: bool) -> String {
    let manual = if manual {
        "\nResolve manually if automatic resolution is unavailable or rejected."
    } else {
        ""
    };
    match learning {
        Some(row) => format!(
            "{ACK_MARKER}\nNoted. Learned: {}\nScope: {} {}\nUndo: revu learnings rm {}{manual}",
            row.statement,
            crate::output::summary::enum_text(row.scope),
            row.pattern,
            row.id
        ),
        None => format!("{ACK_MARKER}\nNoted. Recorded {outcome}.{manual}"),
    }
}

#[test]
fn service_feedback_resolution_denial_requires_dispatch() {
    use crate::vcs::GhError;

    for status in [401, 403] {
        let error = GhError::NotDispatched(Box::new(GhError::AppHttp {
            method: "POST",
            path: "/app/installations/41/access_tokens".into(),
            status,
        }));
        assert!(!error.resolve_denied(), "{error}");
    }
    // A timeout may have dispatched the mutation, whatever its duration reads as.
    assert!(!GhError::Timeout(40_300).resolve_denied());
    for (detail, denied) in [
        // GitHub words a refusal differently for an app, a token and a user.
        ("gh: Resource not accessible by integration", true),
        ("gh: Resource not accessible by personal access token", true),
        (
            "gh: no-abuse does not have the correct permissions to execute `ResolveReviewThread`",
            true,
        ),
        (
            "gh: You do not have permission to resolve this thread",
            true,
        ),
        ("gh: Forbidden (HTTP 403)", true),
        // Signing in again fixes this, so the resolution must be retried.
        ("gh: Bad credentials (HTTP 401)", false),
        (
            "gh: Something went wrong, reference 4030:1401 (HTTP 502)",
            false,
        ),
        ("HTTP 403: secondary rate limit", false),
        (
            "gh: You have triggered an abuse detection mechanism (HTTP 403)",
            false,
        ),
    ] {
        let error = GhError::Exit {
            code: 1,
            detail: detail.into(),
        };
        assert_eq!(error.resolve_denied(), denied, "{error}");
    }
}
