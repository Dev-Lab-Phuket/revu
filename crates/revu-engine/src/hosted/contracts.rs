//! Shared controller contracts. The worker crate only sees the wire protocol.

use revu_core::types::Finding;
pub use revu_hosted_protocol::*;
use std::{
    collections::{BTreeMap, BTreeSet},
    future::Future,
    pin::Pin,
};
use tokio_util::sync::CancellationToken;

pub type HostedResult<T> = Result<T, HostedError>;
pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// Only fixed, source-free context belongs in errors surfaced by the controller.
#[derive(Debug, thiserror::Error)]
#[error("{0}")]
pub struct HostedError(pub &'static str);

#[derive(Clone, Debug)]
pub struct ReviewRequest {
    pub installation_id: u64,
    pub repository_id: u64,
    pub slug: String,
    pub pr: u64,
    pub post: bool,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PrIdentity {
    pub installation_id: u64,
    pub repository_id: u64,
    pub pr: u64,
    pub base: String,
    pub head: String,
    pub changed_files: usize,
}

impl PrIdentity {
    pub fn new_run(&self) -> RunIdentity {
        RunIdentity {
            run_id: uuid::Uuid::new_v4().to_string(),
            installation_id: self.installation_id,
            repository_id: self.repository_id,
            pr: self.pr,
            base: self.base.clone(),
            head: self.head.clone(),
        }
    }

    pub fn matches(&self, run: &RunIdentity) -> bool {
        self.installation_id == run.installation_id
            && self.repository_id == run.repository_id
            && self.pr == run.pr
            && self.base == run.base
            && self.head == run.head
    }
}

pub struct BrokeredSource {
    pub input: SourceInput,
    pub scope: SourceScope,
}

pub struct SourceScope {
    pub run: RunIdentity,
    pub expected_diff: String,
    pub head_lines: BTreeMap<String, BTreeSet<u32>>,
}

impl SourceScope {
    pub fn verify_worker(&self, evidence: &WorkerEvidence) -> HostedResult<()> {
        if self.run == evidence.run
            && !self.expected_diff.is_empty()
            && evidence.diff.len() <= MAX_DIFF_BYTES
            && self.expected_diff == evidence.diff
        {
            Ok(())
        } else {
            Err(HostedError(
                "hosted worker evidence does not match independent source scope",
            ))
        }
    }
}

pub trait WorkerLauncher: Send + Sync {
    fn launch(
        &self,
        run: RunIdentity,
        cancel: CancellationToken,
    ) -> BoxFuture<'_, HostedResult<Box<dyn WorkerSession>>>;
}

pub trait WorkerSession: Send {
    fn materialize(
        &mut self,
        input: SourceInput,
        cancel: CancellationToken,
    ) -> BoxFuture<'_, HostedResult<WorkerEvidence>>;
    fn cleanup(self: Box<Self>) -> BoxFuture<'static, HostedResult<()>>;
}

pub trait HostedInference: Send + Sync {
    fn reserve_microusd(&self, diff: &str) -> HostedResult<u64>;
    fn review<'a>(
        &'a self,
        evidence: &'a WorkerEvidence,
        cancel: CancellationToken,
    ) -> BoxFuture<'a, MeteredReview>;
}

pub struct MeteredReview {
    pub result: HostedResult<Vec<Finding>>,
    pub actual_microusd: Option<u64>,
}

pub struct ReviewPreview {
    pub findings: Vec<Finding>,
    pub body: String,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PublicationReceipt {
    pub review_id: u64,
    pub head: String,
}

pub struct ReviewOutcome {
    pub preview: ReviewPreview,
    pub publication: Option<PublicationReceipt>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn worker_evidence_must_match_independently_pinned_scope() {
        let run = PrIdentity {
            installation_id: 1,
            repository_id: 2,
            pr: 3,
            base: "a".repeat(40),
            head: "b".repeat(40),
            changed_files: 1,
        }
        .new_run();
        let scope = SourceScope {
            run: run.clone(),
            expected_diff: "pinned diff\n".into(),
            head_lines: BTreeMap::new(),
        };
        let mut proof = WorkerEvidence {
            run,
            diff: scope.expected_diff.clone(),
        };
        scope.verify_worker(&proof).unwrap();
        proof.diff.pop();
        assert!(scope.verify_worker(&proof).is_err());
        proof.diff = scope.expected_diff.clone();
        proof.run.head = "c".repeat(40);
        assert!(scope.verify_worker(&proof).is_err());
    }
}
