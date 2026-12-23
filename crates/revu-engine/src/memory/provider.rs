//! Shared learning, recall, and retention boundary for the file and Hindsight adapters.

use std::{future::Future, pin::Pin};

use revu_core::types::{Finding, Outcome};

use crate::{
    providers::build_tui_hit_filter,
    state::{db::StateDb, memory_diagnostics::RecallCounts},
};

use super::{
    file::FileMemory,
    hindsight::{HindsightClient, HindsightStatus, RecallResult, RetainResult, TuiRetention},
    learnings::LearningStore,
};

// These operations may borrow the caller's SQLite connection across an await.
pub type MemoryOperation<'a, T> = Pin<Box<dyn Future<Output = T> + 'a>>;

pub trait MemoryProvider: Send + Sync {
    fn name(&self) -> &'static str;
    fn learning_store(&self) -> &LearningStore;
    fn check(&self) -> MemoryOperation<'_, (bool, String)>;
    fn recall<'a>(
        &'a self,
        state: Option<&'a StateDb>,
        repo: &'a str,
        queries: &'a [String],
        limit: usize,
    ) -> MemoryOperation<'a, Option<RecallResult>>;
    fn retain_outcome<'a>(
        &'a self,
        state: Option<&'a mut StateDb>,
        repo: &'a str,
        finding: &'a Finding,
        outcome: Outcome,
        note: Option<&'a str>,
        context: Option<&'a TuiRetention<'_>>,
    ) -> MemoryOperation<'a, RetainResult>;
}

pub(crate) fn unavailable_recall() -> RecallResult {
    RecallResult {
        status: HindsightStatus::Unavailable,
        hits: vec![],
        notes: vec!["recall unavailable".into()],
    }
}

pub(crate) struct HindsightMemory {
    local: FileMemory,
    client: HindsightClient,
}

impl HindsightMemory {
    pub(crate) fn new(local: FileMemory, client: HindsightClient) -> Self {
        Self { local, client }
    }
}

pub(crate) async fn recall_hindsight(
    client: &HindsightClient,
    state: Option<&StateDb>,
    repo: &str,
    queries: &[String],
    limit: usize,
) -> RecallResult {
    recall_hindsight_observed(
        client,
        state,
        repo,
        queries,
        limit,
        &mut RecallCounts::default(),
    )
    .await
}

pub(crate) async fn recall_hindsight_observed(
    client: &HindsightClient,
    state: Option<&StateDb>,
    repo: &str,
    queries: &[String],
    limit: usize,
    counts: &mut RecallCounts,
) -> RecallResult {
    let current = build_tui_hit_filter(state);
    let result = client
        .recall_observed(queries, limit, |hits| current(repo, hits), counts)
        .await;
    if queries.is_empty() {
        unavailable_recall()
    } else {
        result
    }
}

impl MemoryProvider for HindsightMemory {
    fn name(&self) -> &'static str {
        "hindsight"
    }

    fn learning_store(&self) -> &LearningStore {
        self.local.learning_store()
    }

    fn check(&self) -> MemoryOperation<'_, (bool, String)> {
        Box::pin(self.client.check())
    }

    fn recall<'a>(
        &'a self,
        state: Option<&'a StateDb>,
        repo: &'a str,
        queries: &'a [String],
        limit: usize,
    ) -> MemoryOperation<'a, Option<RecallResult>> {
        Box::pin(
            async move { Some(recall_hindsight(&self.client, state, repo, queries, limit).await) },
        )
    }

    fn retain_outcome<'a>(
        &'a self,
        _state: Option<&'a mut StateDb>,
        _repo: &'a str,
        finding: &'a Finding,
        outcome: Outcome,
        note: Option<&'a str>,
        context: Option<&'a TuiRetention<'_>>,
    ) -> MemoryOperation<'a, RetainResult> {
        Box::pin(self.client.retain_outcome(finding, outcome, note, context))
    }
}
