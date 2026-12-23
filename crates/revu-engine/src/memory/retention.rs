//! Best-effort delivery of verified PR outcomes. Claims are written before send;
//! a crash or an ambiguous response never schedules a retry.

use std::{future::Future, time::Duration};

use revu_core::{
    config::Config,
    control::utf16_prefix,
    state::normalize_repo,
    types::{Finding, FindingKind, FindingSource, Outcome, Severity, Verdict},
};
use sha2::{Digest, Sha256};
use tokio::time::{Instant, timeout_at};
use tokio_util::sync::CancellationToken;

use super::hindsight::{HindsightClient, HindsightError};
use crate::{
    feedback::command_host::CommandGuards,
    input::git::is_git_object_id,
    providers::review_retention_client,
    runner::http::redact_secrets,
    stages::fixcheck::FixCheckResult,
    state::{StateDb, memory_diagnostics::RetentionCounts},
    vcs::{Gh, PrRef},
};

pub(crate) const MAX_BATCH: usize = 8;
const MAX_BUDGET: Duration = Duration::from_secs(5);

/// A closed, sanitized projection of the finding's problem description and
/// authorized feedback. Never copy suggestions, verifier reasoning, raw replies,
/// acknowledgements or other thread text into an external memory.
pub(crate) struct OutcomeMemory {
    finding: Finding,
    outcome: Outcome,
    note: Option<String>,
    directive: Option<String>,
}

/// Only bounded finding text crosses the fix-check effect boundary.
pub(crate) struct OutcomeText {
    title: String,
    body: String,
    kind: FindingKind,
}

impl OutcomeText {
    pub(crate) fn new(title: &str, body: &str, kind: FindingKind) -> Self {
        // Reconstructed titles are already clipped to the first body line.
        // Redact against that full line so a token crossing the earlier cut
        // cannot survive as an unrecognizable prefix in the title.
        let first_line = body.split('\n').next().unwrap_or(body);
        let units = title.encode_utf16().count();
        let title = if first_line != title && utf16_prefix(first_line, units) == title {
            sanitize(&utf16_prefix(&redact_secrets(first_line), units), 200)
        } else {
            sanitize(title, 200)
        };
        Self {
            title,
            body: sanitize(body, 800),
            kind,
        }
    }
}

pub(crate) struct OutcomeProjection<'a> {
    pub repo: &'a str,
    pub pr: i64,
    pub fingerprint: &'a str,
    pub cursor: Option<&'a str>,
    pub file: &'a str,
    pub line: u64,
    pub rule_id: Option<&'a str>,
    pub title: &'a str,
    pub body: &'a str,
    pub kind: FindingKind,
    pub outcome: Outcome,
    pub note: Option<&'a str>,
    pub directive: Option<&'a str>,
}

impl OutcomeMemory {
    pub(crate) fn new(projection: OutcomeProjection<'_>) -> Self {
        let OutcomeProjection {
            repo,
            pr,
            fingerprint,
            cursor,
            file,
            line,
            rule_id,
            title,
            body,
            kind,
            outcome,
            note,
            directive,
        } = projection;
        let identity = serde_json::json!([
            "verified-outcome:v1",
            repo,
            pr,
            fingerprint,
            cursor,
            outcome
        ]);
        let id = revu_core::digest::lower_hex(&Sha256::digest(identity.to_string()));
        let OutcomeText { title, body, kind } = OutcomeText::new(title, body, kind);
        Self {
            finding: Finding {
                id: id.clone(),
                fingerprint: Some(id),
                source: FindingSource::Correctness,
                kind,
                severity: Severity::Medium,
                file: sanitize(file, 100),
                line,
                end_line: None,
                rule_id: rule_id.map(|rule| sanitize(rule, 100)),
                title,
                body,
                suggestion: None,
                suggestion_base: None,
                confidence: 1.0,
                custom_agent_name: None,
                verdict: Verdict::Real,
                seen_in: None,
                verifier_reason: None,
            },
            outcome,
            note: note.map(|note| sanitize(note, 400)),
            directive: directive.map(|statement| sanitize(statement, 300)),
        }
    }
}

fn sanitize(text: &str, limit: usize) -> String {
    let redacted = redact_secrets(text);
    let cleaned: String = utf16_prefix(&redacted, 4096)
        .chars()
        .map(|c| match c {
            '\u{200b}' => ' ',
            c if c.is_control() => ' ',
            '<' => '‹',
            '>' => '›',
            '`' => 'ˋ',
            c => c,
        })
        .collect();
    utf16_prefix(cleaned.trim(), limit)
}

/// One batch of deliverable outcomes, plus how many the cap left out.
pub(crate) struct Batch<T> {
    pub kept: Vec<T>,
    pub omitted: usize,
}

impl<T> Default for Batch<T> {
    fn default() -> Self {
        Self {
            kept: Vec::new(),
            omitted: 0,
        }
    }
}

impl<T> Batch<T> {
    pub(crate) fn push(&mut self, value: T) {
        if self.kept.len() < MAX_BATCH {
            self.kept.push(value);
        } else {
            self.omitted += 1;
        }
    }
}

/// All candidates share a total budget, including the fresh PR check and bank
/// creation. A claim is a permanent delivery fence, not an outbox entry.
pub(crate) struct Delivery<'a> {
    client: Option<HindsightClient>,
    deadline: Instant,
    cancel: &'a CancellationToken,
    /// Result of this batch's single review-bank setup, once tried.
    bank_ready: Option<bool>,
    pub(crate) counts: RetentionCounts,
}

impl<'a> Delivery<'a> {
    pub(crate) fn new(
        config: &Config,
        repo: &str,
        bearer_token: Option<&str>,
        cancel: &'a CancellationToken,
    ) -> Self {
        let budget = config["hindsight"]["mutation_timeout_ms"]
            .as_u64()
            .map(Duration::from_millis)
            .unwrap_or(MAX_BUDGET)
            .min(MAX_BUDGET);
        Self {
            client: normalize_repo(repo)
                .ok()
                .and_then(|repo| review_retention_client(config, &repo, bearer_token)),
            deadline: Instant::now() + budget,
            cancel,
            bank_ready: None,
            counts: RetentionCounts::default(),
        }
    }

    pub(crate) fn available(&self) -> bool {
        self.client.is_some() && !self.expired()
    }

    fn expired(&self) -> bool {
        self.cancel.is_cancelled() || Instant::now() >= self.deadline
    }

    pub(crate) async fn within<T>(&self, work: impl Future<Output = T>) -> Option<T> {
        tokio::select! {
            biased;
            _ = self.cancel.cancelled() => None,
            value = timeout_at(self.deadline, work) => value.ok(),
        }
    }

    pub(crate) async fn pin_is_live(&self, provider: &Gh, reference: &PrRef, head: &str) -> bool {
        is_git_object_id(head)
            && self.client.is_some()
            && Instant::now() < self.deadline
            && self
                .within(provider.pull_request(reference))
                .await
                .is_some_and(|pull| pull.is_ok_and(|pull| pull.info.head_sha == head))
    }

    /// Set up the review bank once per batch, before any evidence is re-checked
    /// or claimed. False means setup failed and nothing can be delivered.
    pub(crate) async fn prepare(&mut self) -> bool {
        let Some(client) = &self.client else {
            return true;
        };
        if self.bank_ready.is_none() && !self.expired() {
            self.bank_ready = Some(matches!(
                self.within(client.ensure_review_bank()).await,
                Some(Ok(()))
            ));
        }
        self.bank_ready != Some(false)
    }

    /// The claim re-validates the stored outcome, so it runs immediately before
    /// the send with no other work in between.
    pub(crate) async fn deliver(
        &mut self,
        index: usize,
        claim: impl FnOnce() -> rusqlite::Result<bool>,
        memory: &OutcomeMemory,
    ) {
        if index >= MAX_BATCH || self.expired() {
            self.counts.skipped.add(1);
            return;
        }
        if !self.prepare().await {
            self.counts.failed.add(1);
            return;
        }
        let Some(client) = &self.client else {
            self.counts.skipped.add(1);
            return;
        };
        if self.expired() {
            self.counts.skipped.add(1);
            return;
        }
        match claim() {
            Ok(true) => (),
            Ok(false) => {
                self.counts.skipped.add(1);
                return;
            }
            Err(_) => {
                self.counts.failed.add(1);
                return;
            }
        }
        // Cancelled while claiming: the claim stays spent, but nothing was sent.
        if self.expired() {
            self.counts.skipped.add(1);
            return;
        }
        self.counts.attempted.add(1);
        let result = self
            .within(client.send_outcome(
                &memory.finding,
                memory.outcome,
                memory.note.as_deref(),
                memory.directive.as_deref(),
                None,
            ))
            .await;
        match result {
            Some(Ok(())) => self.counts.retained.add(1),
            // A definite HTTP rejection is distinct from a timeout, disconnect,
            // malformed success response or cancellation before a response.
            Some(Err(HindsightError::Http(code)))
                if (300..500).contains(&code) && !matches!(code, 408 | 409) =>
            {
                self.counts.failed.add(1);
            }
            _ => self.counts.uncertain.add(1),
        }
    }
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn drain_pr_retention(
    config: &Config,
    state: &mut StateDb,
    provider: &Gh,
    reference: &PrRef,
    head: &str,
    run_id: &str,
    fix: &FixCheckResult,
    bearer_token: Option<&str>,
    guards: CommandGuards<'_>,
    cancel: &CancellationToken,
) -> RetentionCounts {
    let receipts: Vec<_> = fix.fixed_retention_receipts().collect();
    if !super::hindsight_enabled(config)
        || receipts.is_empty()
        || fix.stopped.is_some()
        || fix.incomplete_threads
        || fix.completed != fix.successful
    {
        return RetentionCounts::default();
    }
    let mut delivery = Delivery::new(config, &reference.repo, bearer_token, cancel);
    // Check once within the batch budget because this can wait on SQLite.
    // Each claim is atomic, so losing ownership later cannot cause a duplicate send.
    if guards.check().is_err() {
        delivery.counts.skipped.add(receipts.len());
        return delivery.counts;
    }
    let normalized = normalize_repo(&reference.repo).ok();
    for (index, &receipt) in receipts.iter().enumerate() {
        if index >= MAX_BATCH
            || receipt.head != head
            || receipt.run_id != run_id
            || normalized.as_deref() != Some(&receipt.repo)
            || u64::try_from(receipt.pr).ok() != Some(reference.number)
            || !delivery.available()
            // Never create a bank for a head that has already moved.
            || (delivery.bank_ready.is_none()
                && !delivery.pin_is_live(provider, reference, head).await)
        {
            delivery.counts.skipped.add(1);
            continue;
        }
        if !delivery.prepare().await {
            let batch_end = receipts.len().min(MAX_BATCH);
            delivery.counts.failed.add(batch_end - index);
            delivery.counts.skipped.add(receipts.len() - batch_end);
            break;
        }
        // Someone can dispute or reopen a fix after Revu resolved its thread.
        if !delivery
            .within(provider.list_threads(reference))
            .await
            .and_then(Result::ok)
            .is_some_and(|listing| {
                listing.complete_at(head) && receipt.undisputed(&listing.threads)
            })
        {
            delivery.counts.skipped.add(1);
            continue;
        }
        delivery
            .deliver(
                index,
                || state.claim_fixed_retention(receipt),
                &OutcomeMemory::new(OutcomeProjection {
                    repo: &receipt.repo,
                    pr: receipt.pr,
                    fingerprint: &receipt.fingerprint,
                    cursor: None,
                    file: &receipt.file,
                    line: receipt.line,
                    rule_id: receipt.rule_id.as_deref(),
                    title: &receipt.text.title,
                    body: &receipt.text.body,
                    kind: receipt.text.kind,
                    outcome: Outcome::Fixed,
                    note: None,
                    directive: None,
                }),
            )
            .await;
    }
    delivery.counts
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        state::db::fixcheck::{LeaseKind, PullLease},
        state::db::providers::FeedbackRetentionKey,
    };
    use revu_core::config::parse_config;

    const REPO: &str = "owner/repo";
    const FP: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const HEAD: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

    // Reuse the repository's bounded loopback fixture without changing the integration harness.
    mod test_support {
        include!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/tests/providers_support/http.rs"
        ));
    }

    fn feedback_db(db: &StateDb) {
        db.connection().execute_batch(
            "INSERT INTO prs(repo,number,updated_at) VALUES ('owner/repo',7,'now');
             INSERT INTO feedback_claims(repo,pr,owner,claimed_at,renewed_at) VALUES ('owner/repo',7,'lease','now','now');
             INSERT INTO findings(repo,pr,fingerprint,file,line,severity,comment_id,outcome,outcome_source,outcome_revision,last_seen_comment_id)
             VALUES ('owner/repo',7,'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa','src/fixed.rs',3,'medium','posted','accepted','reply_explicit',1,'cursor');",
        ).unwrap();
    }

    fn feedback_key() -> FeedbackRetentionKey<'static> {
        FeedbackRetentionKey {
            lease: PullLease {
                repo: REPO,
                pr: 7,
                owner: "lease",
                kind: LeaseKind::Feedback,
            },
            fingerprint: FP,
            revision: 1,
            cursor: "cursor",
            outcome: Outcome::Accepted,
            learning: None,
        }
    }

    fn memory() -> OutcomeMemory {
        OutcomeMemory::new(OutcomeProjection {
            repo: REPO,
            pr: 7,
            fingerprint: FP,
            cursor: Some("cursor"),
            file: "src/fixed.rs",
            line: 3,
            rule_id: Some("correctness"),
            title: "Historical finding",
            body: "Explain the problem",
            kind: FindingKind::Bug,
            outcome: Outcome::Accepted,
            note: None,
            directive: None,
        })
    }

    #[tokio::test]
    async fn verified_retention_delivery_is_bounded_and_never_replays_claims() {
        for (status, response, expected) in [
            (200, "{}", [1, 0, 0]),
            (403, "{}", [0, 1, 0]),
            (200, "not JSON", [0, 0, 1]),
        ] {
            let sandbox = tempfile::tempdir().unwrap();
            let database = sandbox.path().join("state.db");
            let db = StateDb::open(&database).unwrap();
            feedback_db(&db);
            let server = test_support::Server::bind();
            let config = parse_config(
                &format!(
                    "[memory]\nprovider='hindsight'\n[hindsight]\nenabled=true\nurl='{}'\n",
                    server.origin()
                ),
                None,
                sandbox.path(),
            )
            .unwrap();
            let worker = std::thread::spawn(move || {
                (
                    server.reply(200, "{}").unwrap(),
                    server.reply(status, response).unwrap(),
                    server,
                )
            });
            let cancel = CancellationToken::new();
            let mut delivery = Delivery::new(&config, REPO, None, &cancel);
            delivery
                .deliver(MAX_BATCH, || panic!("capped candidate claimed"), &memory())
                .await;
            delivery
                .deliver(0, || db.claim_feedback_retention(feedback_key()), &memory())
                .await;
            assert_eq!(u32::from(delivery.counts.attempted), 1);
            assert_eq!(u32::from(delivery.counts.skipped), 1);
            assert_eq!(
                [
                    delivery.counts.retained,
                    delivery.counts.failed,
                    delivery.counts.uncertain
                ]
                .map(u32::from),
                expected
            );
            let (put, post, server) = worker.join().unwrap();
            assert_eq!(put.method, "PUT");
            assert_eq!(put.target, "/v1/default/banks/review%3A%3Aowner__repo");
            assert_eq!(post.method, "POST");
            assert_eq!(post.target, format!("{}/memories", put.target));
            let body: serde_json::Value = serde_json::from_slice(&post.body).unwrap();
            assert!(body["operation_id"].is_string());
            let content = body["items"][0]["content"].as_str().unwrap();
            assert!(content.contains("Outcome: accepted"));
            assert!(content.contains("File: src/fixed.rs:3"));
            assert!(!content.contains(FP));
            drop(db);
            let reopened = StateDb::open(database).unwrap();
            assert!(!reopened.claim_feedback_retention(feedback_key()).unwrap());
            assert_eq!(
                server
                    .reply_with_timeout(Duration::ZERO, |_| (200, "{}"))
                    .unwrap_err()
                    .kind(),
                std::io::ErrorKind::WouldBlock
            );
        }
    }

    #[tokio::test]
    async fn verified_retention_cancelled_after_post_is_uncertain_and_not_replayed() {
        let sandbox = tempfile::tempdir().unwrap();
        let database = sandbox.path().join("state.db");
        let db = StateDb::open(&database).unwrap();
        feedback_db(&db);
        let server = test_support::Server::bind();
        let config = parse_config(
            &format!(
                "[memory]\nprovider='hindsight'\n[hindsight]\nenabled=true\nurl='{}'\n",
                server.origin()
            ),
            None,
            sandbox.path(),
        )
        .unwrap();
        let cancel = CancellationToken::new();
        let stop = cancel.clone();
        let (finished, wait) = std::sync::mpsc::channel();
        let worker = std::thread::spawn(move || {
            assert_eq!(server.reply(200, "{}").unwrap().method, "PUT");
            let _ = server.reply_with(|request| {
                assert_eq!(request.method, "POST");
                assert_eq!(
                    request.target,
                    "/v1/default/banks/review%3A%3Aowner__repo/memories"
                );
                assert!(!request.body.is_empty());
                assert!(!stop.is_cancelled());
                stop.cancel();
                wait.recv_timeout(revu_core::test_support::TEST_WATCHDOG)
                    .unwrap();
                (200, "{}")
            });
            assert!(
                stop.is_cancelled(),
                "server did not receive the outcome POST"
            );
            server
        });
        let mut delivery = Delivery::new(&config, REPO, None, &cancel);
        delivery
            .deliver(0, || db.claim_feedback_retention(feedback_key()), &memory())
            .await;
        finished.send(()).unwrap();
        let server = worker.join().unwrap();
        assert_eq!(u32::from(delivery.counts.attempted), 1);
        assert_eq!(u32::from(delivery.counts.uncertain), 1);
        assert_eq!(u32::from(delivery.counts.retained), 0);
        assert_eq!(u32::from(delivery.counts.failed), 0);

        drop(db);
        let reopened = StateDb::open(database).unwrap();
        assert!(!reopened.claim_feedback_retention(feedback_key()).unwrap());
        assert_eq!(
            server
                .reply_with_timeout(Duration::ZERO, |_| (200, "{}"))
                .unwrap_err()
                .kind(),
            std::io::ErrorKind::WouldBlock
        );
    }

    #[tokio::test]
    async fn verified_retention_claims_only_after_one_bank_setup() {
        // Bank status, whether the first outcome is still current after setup,
        // [attempted, retained, failed, skipped] for two outcomes, and requests.
        for (status, current, expected, requests) in [
            (200, true, [2, 2, 0, 0], ["PUT", "POST", "POST"].as_slice()),
            (200, false, [1, 1, 0, 1], &["PUT", "POST"]),
            (500, true, [0, 0, 2, 0], &["PUT"]),
        ] {
            let sandbox = tempfile::tempdir().unwrap();
            let server = test_support::Server::bind();
            let config = parse_config(
                &format!(
                    "[memory]\nprovider='hindsight'\n[hindsight]\nenabled=true\nurl='{}'\n",
                    server.origin()
                ),
                None,
                sandbox.path(),
            )
            .unwrap();
            let ready = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
            let put = ready.clone();
            let worker = std::thread::spawn(move || {
                let seen: Vec<_> = requests
                    .iter()
                    .map(|method| {
                        server
                            .reply_with(|_| {
                                put.store(true, std::sync::atomic::Ordering::SeqCst);
                                (if *method == "PUT" { status } else { 200 }, "{}")
                            })
                            .unwrap()
                            .method
                    })
                    .collect();
                (seen, server)
            });
            let cancel = CancellationToken::new();
            let mut delivery = Delivery::new(&config, REPO, None, &cancel);
            for index in 0..2 {
                let claim = || {
                    assert!(ready.load(std::sync::atomic::Ordering::SeqCst));
                    assert_eq!(status, 200, "claimed without a usable bank");
                    Ok(current || index > 0)
                };
                delivery.deliver(index, claim, &memory()).await;
            }
            let counts = delivery.counts;
            assert_eq!(
                [
                    counts.attempted,
                    counts.retained,
                    counts.failed,
                    counts.skipped
                ]
                .map(u32::from),
                expected
            );
            assert_eq!(u32::from(counts.uncertain), 0);
            let (seen, server) = worker.join().unwrap();
            assert_eq!(seen, requests);
            assert_eq!(
                server
                    .reply_with_timeout(Duration::ZERO, |_| (200, "{}"))
                    .unwrap_err()
                    .kind(),
                std::io::ErrorKind::WouldBlock
            );
        }
    }

    #[tokio::test(start_paused = true)]
    async fn verified_retention_does_not_claim_after_cancel_or_total_budget() {
        let sandbox = tempfile::tempdir().unwrap();
        let server = test_support::Server::bind();
        let config = parse_config(&format!("[memory]\nprovider='hindsight'\n[hindsight]\nenabled=true\nmutation_timeout_ms=20\nurl='{}'\n", server.origin()), None, sandbox.path()).unwrap();
        let cancel = CancellationToken::new();
        let mut delivery = Delivery::new(&config, REPO, None, &cancel);
        assert_eq!(delivery.within(std::future::pending::<()>()).await, None);
        delivery
            .deliver(0, || panic!("expired candidate claimed"), &memory())
            .await;
        let mut cancelled = Delivery::new(&config, REPO, None, &cancel);
        cancel.cancel();
        cancelled
            .deliver(0, || panic!("cancelled candidate claimed"), &memory())
            .await;
        for counts in [delivery.counts, cancelled.counts] {
            assert_eq!(u32::from(counts.attempted), 0);
            assert_eq!(u32::from(counts.skipped), 1);
        }
    }

    #[test]
    fn verified_retention_claims_require_current_receipt_and_durable_state() {
        let db = StateDb::open(":memory:").unwrap();
        feedback_db(&db);
        assert!(
            !db.claim_feedback_retention(FeedbackRetentionKey {
                cursor: "not-advanced",
                ..feedback_key()
            })
            .unwrap()
        );
        assert!(
            !db.claim_feedback_retention(FeedbackRetentionKey {
                revision: 0,
                ..feedback_key()
            })
            .unwrap()
        );
        db.connection()
            .execute("UPDATE findings SET outcome_source='reply_llm'", [])
            .unwrap();
        assert!(!db.claim_feedback_retention(feedback_key()).unwrap());
        db.connection()
            .execute(
                "UPDATE findings SET outcome_source='reply_explicit', outcome='instruction'",
                [],
            )
            .unwrap();
        assert!(
            !db.claim_feedback_retention(FeedbackRetentionKey {
                outcome: Outcome::Instruction,
                ..feedback_key()
            })
            .unwrap()
        );
        db.connection()
            .execute("UPDATE findings SET learning_id='L-0001'", [])
            .unwrap();
        assert!(
            db.claim_feedback_retention(FeedbackRetentionKey {
                outcome: Outcome::Instruction,
                learning: Some("L-0001"),
                ..feedback_key()
            })
            .unwrap()
        );

        let receipt = crate::stages::fixcheck::FixedReceipt {
            head: HEAD.into(),
            run_id: "run".into(),
            repo: REPO.into(),
            pr: 7,
            fingerprint: FP.into(),
            revision: 2,
            file: "src/fixed.rs".into(),
            line: 3,
            rule_id: None,
            text: OutcomeText::new("Title", "Body", FindingKind::Bug),
            thread_id: "thread-1".into(),
            seen: Vec::new(),
            expected_bot: None,
            acknowledgement: "Fixed".into(),
        };
        db.connection()
            .execute(
                "UPDATE findings SET outcome='fixed',outcome_source=NULL,outcome_revision=2",
                [],
            )
            .unwrap();
        db.connection().execute("INSERT INTO runs(id,repo,pr,mode,started_at,status) VALUES ('run','owner/repo',7,'pr','now','running')", []).unwrap();
        assert!(!db.claim_fixed_retention(&receipt).unwrap());
        db.connection()
            .execute("UPDATE runs SET status='completed',finished_at='now'", [])
            .unwrap();
        assert!(!db.claim_fixed_retention(&receipt).unwrap());
        db.connection()
            .execute(
                "UPDATE prs SET last_reviewed_sha=?1,summary_comment_id='posted',static_pending=1",
                [HEAD],
            )
            .unwrap();
        assert!(!db.claim_fixed_retention(&receipt).unwrap());
        db.connection()
            .execute("UPDATE prs SET static_pending=0", [])
            .unwrap();
        db.connection()
            .execute("UPDATE runs SET status='partial'", [])
            .unwrap();
        assert!(!db.claim_fixed_retention(&receipt).unwrap());
        db.connection()
            .execute("UPDATE runs SET status='completed'", [])
            .unwrap();
        assert!(db.claim_fixed_retention(&receipt).unwrap());
        assert!(!db.claim_fixed_retention(&receipt).unwrap());
    }

    #[test]
    fn verified_retention_batch_counts_everything_the_cap_leaves_out() {
        let mut batch = Batch::default();
        (0..12).for_each(|index| batch.push(index));
        assert_eq!(batch.kept, (0..MAX_BATCH).collect::<Vec<_>>());
        assert_eq!(batch.omitted, 12 - MAX_BATCH);
    }

    #[tokio::test]
    async fn verified_retention_note_and_instruction_survive_reviewer_context_limit() {
        let body = "💡".repeat(400);
        let memory = OutcomeMemory::new(OutcomeProjection {
            repo: REPO,
            pr: 7,
            fingerprint: FP,
            cursor: Some("cursor"),
            file: "src/fixed.rs",
            line: 3,
            rule_id: Some("correctness"),
            title: "Historical finding",
            body: &body,
            kind: FindingKind::Bug,
            outcome: Outcome::Instruction,
            note: Some("Explicit learning"),
            directive: Some("Avoid partial writes"),
        });
        assert_eq!(memory.finding.body.encode_utf16().count(), 800);
        let server = test_support::Server::bind();
        let client = HindsightClient::new(super::super::hindsight::HindsightOptions::new(
            &server.origin(),
            "review::owner__repo",
        ))
        .unwrap();
        let worker = std::thread::spawn(move || {
            let post = server.reply(200, "{}").unwrap();
            let payload: serde_json::Value = serde_json::from_slice(&post.body).unwrap();
            let response = serde_json::json!({"results":[{
                "id":"feedback", "text":payload["items"][0]["content"], "score":1
            }]});
            server.reply(200, &response.to_string()).unwrap();
        });
        client
            .send_outcome(
                &memory.finding,
                memory.outcome,
                memory.note.as_deref(),
                memory.directive.as_deref(),
                None,
            )
            .await
            .unwrap();
        let recall = client.recall(&["src/fixed.rs".into()], 1).await;
        worker.join().unwrap();
        let rendered = crate::input::pack::render_recall(Some(&recall));
        assert!(rendered.contains("Instruction: Avoid partial writes"));
        assert!(rendered.contains("Note: Explicit learning"));
    }

    #[tokio::test]
    async fn verified_retention_projection_sanitizes_and_bounds_outcome_record() {
        let prefix = "x".repeat(188);
        let title = format!("{prefix} ghp_{}", "a".repeat(36));
        let projection = OutcomeProjection {
            repo: REPO,
            pr: 7,
            fingerprint: FP,
            cursor: Some("private-cursor"),
            file: "src/<tag>\nfile.rs",
            line: 3,
            rule_id: None,
            title: &title,
            body: "Explanation with <code> and Bearer private-token",
            kind: FindingKind::Security,
            outcome: Outcome::Instruction,
            note: Some("note\u{1b} Bearer private-token"),
            directive: Some("Avoid ``` unsafe framing <!-- <x> --> and Bearer private-token"),
        };
        let memory = OutcomeMemory::new(projection);
        // A token straddling the title limit must be redacted before clipping.
        assert_eq!(memory.finding.title, format!("{prefix} [REDACTED]"));
        assert_eq!(
            memory.finding.body,
            "Explanation with ‹code› and Bearer [REDACTED]"
        );
        assert_eq!(memory.finding.kind, FindingKind::Security);
        assert_eq!(memory.note.as_deref(), Some("note  Bearer [REDACTED]"));
        assert_eq!(
            memory.directive.as_deref(),
            Some("Avoid ˋˋˋ unsafe framing ‹!-- ‹x› --› and Bearer [REDACTED]")
        );
        assert_eq!(memory.finding.file, "src/‹tag› file.rs");
        assert!(!memory.finding.id.contains(FP));
        assert!(!memory.finding.id.contains("private-cursor"));

        // The finding reconstructed from a posted comment has a title already
        // clipped to 80 units. Redaction must cover that earlier cut as well.
        let prefix = "x".repeat(69);
        let body = format!("{prefix} ghp_{}", "a".repeat(36));
        let title = utf16_prefix(&body, 80);
        let text = OutcomeText::new(&title, &body, FindingKind::Bug);
        assert_eq!(text.title, format!("{prefix} [REDACTED]"));
        assert_eq!(text.body, text.title);

        let file = "📁".repeat(50);
        let rule = "🔒".repeat(50);
        let title = "🐛".repeat(100);
        let body = "💡".repeat(400);
        let note = "📝".repeat(200);
        let instruction = "📌".repeat(150);
        let full = OutcomeMemory::new(OutcomeProjection {
            repo: REPO,
            pr: 7,
            fingerprint: FP,
            cursor: Some("private-cursor"),
            file: &format!("{file}extra"),
            line: u64::MAX,
            rule_id: Some(&format!("{rule}extra")),
            title: &format!("{title}extra"),
            body: &format!("{body}extra"),
            kind: FindingKind::Security,
            outcome: Outcome::Instruction,
            note: Some(&format!("{note}extra")),
            directive: Some(&format!("{instruction}extra")),
        });
        assert_eq!(memory.finding.id, full.finding.id);
        assert_eq!(full.finding.title, title);
        assert_eq!(full.finding.body, body);
        assert_eq!(full.note.as_deref(), Some(note.as_str()));
        assert_eq!(full.directive.as_deref(), Some(instruction.as_str()));
        let server = test_support::Server::bind();
        let client = HindsightClient::new(super::super::hindsight::HindsightOptions::new(
            &server.origin(),
            "review::owner__repo",
        ))
        .unwrap();
        let worker = std::thread::spawn(move || server.reply(200, "{}").unwrap());
        client
            .send_outcome(
                &full.finding,
                full.outcome,
                full.note.as_deref(),
                full.directive.as_deref(),
                None,
            )
            .await
            .unwrap();
        let request = worker.join().unwrap();
        let payload: serde_json::Value = serde_json::from_slice(&request.body).unwrap();
        assert_eq!(
            payload["items"][0]["content"],
            format!(
                "Outcome: instruction File: {file}:{} Rule: {rule} Title: {title} Instruction: {instruction} Note: {note} {body} ",
                u64::MAX,
            )
        );
    }
}
