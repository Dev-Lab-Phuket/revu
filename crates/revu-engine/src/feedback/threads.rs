//! Trusted thread reply classification, before line-touch fallback.

use std::future::Future;

use chrono::DateTime;
use revu_core::types::{Finding, Outcome};
use serde_json::{Value, json};

use crate::{
    runner::{decision::DecisionCancellation, decision_types::DecisionQuestionId},
    stages::{
        decision_coordinator::{DecisionCoordinator, confident_choice},
        decision_state::canonical_json,
    },
};

pub struct TrustedReply<'a> {
    pub id: &'a str,
    pub author: &'a str,
    pub created_at: &'a str,
    pub body: &'a str,
}

pub struct ThreadReplyContext<'a> {
    pub repo: &'a str,
    pub pr: u64,
    pub thread_id: &'a str,
    pub finding: &'a Finding,
    pub thread_comment_count: usize,
    pub comments: &'a [TrustedReply<'a>],
}

#[derive(Debug, PartialEq)]
pub struct ReplyClassification {
    pub outcome: Outcome,
    pub confidence: f64,
    pub note: String,
}

#[derive(Debug, PartialEq, Eq)]
pub enum ReplySource {
    Explicit,
    Decision,
    Llm,
    LineTouched,
}

/// Accepts already-trusted replies. Explicit feedback precedes the sidecar; the
/// classifier and line-touch check are evaluated lazily on the fallback path.
pub async fn classify_thread(
    input: &ThreadReplyContext<'_>,
    explicit: Option<ReplyClassification>,
    decision: Option<&DecisionCoordinator<'_>>,
    cancellation: &DecisionCancellation,
    classifier: impl Future<Output = Option<ReplyClassification>>,
    line_touched: impl Future<Output = bool>,
) -> Option<(ReplyClassification, ReplySource)> {
    if let Some(explicit) = explicit {
        return Some((explicit, ReplySource::Explicit));
    }
    let mut row = None;
    if let Some(decision) = decision {
        let id = DecisionQuestionId::Reply;
        let subject = format!(
            "{}#{}#{}#{}",
            input.repo,
            input.pr,
            input.thread_id,
            input.finding.fingerprint.as_deref().unwrap_or("")
        );
        let state = decision_state(input);
        let observation = decision
            .ask(id, &subject, state.as_object().unwrap(), cancellation)
            .await;
        row = observation.row_id;
        if let Some((selected, confidence)) = observation
            .answer
            .as_ref()
            .and_then(|a| confident_choice(a, decision.threshold(id)))
            && let Ok(outcome) = serde_json::from_value(Value::String(selected.into()))
        {
            decision.mark_used(row.as_deref());
            let classification = ReplyClassification {
                outcome,
                confidence,
                note: format!("decision model {}", decision.model()),
            };
            return Some((classification, ReplySource::Decision));
        }
    }
    if let Some(modeled) = classifier.await {
        if let Some(decision) = decision {
            let label = json!(modeled.outcome);
            if let Some(label) = label.as_str() {
                decision.label(row.as_deref(), label, "llm");
            }
        }
        return Some((modeled, ReplySource::Llm));
    }
    line_touched.await.then(|| {
        (
            ReplyClassification {
                outcome: Outcome::Fixed,
                confidence: 1.0,
                note: "original line changed".into(),
            },
            ReplySource::LineTouched,
        )
    })
}

fn decision_state(input: &ThreadReplyContext<'_>) -> Value {
    const MAX_BYTES: usize = 900;
    let finding = input.finding;
    let mut state = json!({
        "repo": input.repo, "pr": input.pr, "thread_id": input.thread_id, "fingerprint": finding.fingerprint,
        "path": finding.file, "title": finding.title, "severity": finding.severity, "rule_id": finding.rule_id,
        "counts": {"trusted_replies": input.comments.len(), "thread_comments": input.thread_comment_count}, "replies": [],
    });
    let mut comments: Vec<_> = input.comments.iter().collect();
    comments.sort_by(|a, b| {
        let millis = |reply: &TrustedReply<'_>| {
            DateTime::parse_from_rfc3339(reply.created_at)
                .ok()
                .map(|time| time.timestamp_millis())
        };
        millis(b).cmp(&millis(a)).then_with(|| b.id.cmp(a.id))
    });
    for comment in comments {
        state["replies"].as_array_mut().unwrap().push(
            json!({"author": comment.author, "time": comment.created_at, "body": comment.body}),
        );
        if canonical_json(&state).len() <= MAX_BYTES {
            continue;
        }
        let index = state["replies"].as_array().unwrap().len() - 1;
        let mut low = 0;
        let body: Vec<_> = comment.body.encode_utf16().collect();
        let mut high = body.len();
        while low < high {
            let mid = low + (high - low).div_ceil(2);
            state["replies"][index]["body"] = json!(String::from_utf16_lossy(&body[..mid]));
            if canonical_json(&state).len() <= MAX_BYTES {
                low = mid;
            } else {
                high = mid - 1;
            }
        }
        if low == 0 {
            state["replies"].as_array_mut().unwrap().pop();
        } else {
            state["replies"][index]["body"] = json!(String::from_utf16_lossy(&body[..low]));
        }
        break;
    }
    state
}
