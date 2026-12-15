//! Shared learning, recall, and retention boundary for the file and Hindsight adapters.

use std::{future::Future, pin::Pin};

use revu_core::types::{Finding, Outcome};

use crate::{providers::build_tui_hit_filter, state::db::StateDb};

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

fn unavailable_recall() -> RecallResult {
    RecallResult {
        status: HindsightStatus::Unavailable,
        hits: vec![],
        notes: vec!["recall unavailable".into()],
    }
}

impl MemoryProvider for FileMemory {
    fn name(&self) -> &'static str {
        "file"
    }

    fn learning_store(&self) -> &LearningStore {
        self.store()
    }

    fn check(&self) -> MemoryOperation<'_, (bool, String)> {
        let (ok, detail) = self.check();
        Box::pin(std::future::ready((ok, detail.into())))
    }

    fn recall<'a>(
        &'a self,
        state: Option<&'a StateDb>,
        repo: &'a str,
        queries: &'a [String],
        limit: usize,
    ) -> MemoryOperation<'a, Option<RecallResult>> {
        Box::pin(async move {
            if queries.is_empty() {
                return Some(unavailable_recall());
            }
            let (status, hits, notes) = match state.map(|db| self.recall(db, repo, queries, limit))
            {
                Some(Ok(hits)) => (HindsightStatus::Ok, hits, vec![]),
                None => (
                    HindsightStatus::Ok,
                    self.learning_hits(queries, limit),
                    vec![],
                ),
                Some(Err(_)) => {
                    let hits = self.learning_hits(queries, limit);
                    if hits.is_empty() {
                        (
                            HindsightStatus::Unavailable,
                            hits,
                            vec!["local memory unavailable".into()],
                        )
                    } else {
                        (
                            HindsightStatus::Partial,
                            hits,
                            vec!["local outcomes unavailable".into()],
                        )
                    }
                }
            };
            Some(RecallResult {
                status,
                hits,
                notes,
            })
        })
    }

    fn retain_outcome<'a>(
        &'a self,
        state: Option<&'a mut StateDb>,
        repo: &'a str,
        finding: &'a Finding,
        outcome: Outcome,
        _note: Option<&'a str>,
        context: Option<&'a TuiRetention<'_>>,
    ) -> MemoryOperation<'a, RetainResult> {
        Box::pin(async move {
            let retained = state.is_none_or(|db| {
                self.retain_outcome(db, repo, finding, outcome, context.is_some())
                    .is_ok()
            });
            let (status, notes) = if retained {
                (HindsightStatus::Ok, vec![])
            } else {
                (
                    HindsightStatus::Unavailable,
                    vec!["local memory unavailable".into()],
                )
            };
            RetainResult {
                status,
                retained,
                notes,
            }
        })
    }
}

pub(crate) struct HindsightMemory {
    local: FileMemory,
    client: HindsightClient,
    enabled: bool,
}

impl HindsightMemory {
    pub(crate) fn new(local: FileMemory, client: HindsightClient, enabled: bool) -> Self {
        Self {
            local,
            client,
            enabled,
        }
    }
}

impl MemoryProvider for HindsightMemory {
    fn name(&self) -> &'static str {
        "hindsight"
    }

    fn learning_store(&self) -> &LearningStore {
        self.local.store()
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
        Box::pin(async move {
            if !self.enabled {
                return None;
            }
            if queries.is_empty() {
                return Some(unavailable_recall());
            }
            let mut result = self.client.recall(queries, limit).await;
            if result.status != HindsightStatus::Unavailable {
                result.hits = build_tui_hit_filter(state)(repo, result.hits);
                if result.status == HindsightStatus::Partial && result.hits.is_empty() {
                    result.status = HindsightStatus::Unavailable;
                }
            }
            Some(result)
        })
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
