//! Standalone memory; all learning mutations use the canonical store.

use std::{future, sync::LazyLock};

use regex::Regex;
use revu_core::types::{Finding, Outcome};

use crate::state::db::StateDb;

use super::{
    RecallHit, RecallSource,
    hindsight::{HindsightStatus, RecallResult, RetainResult, TuiRetention},
    learnings::LearningStore,
    provider::{MemoryOperation, MemoryProvider, unavailable_recall},
};

#[derive(Clone, Debug)]
pub struct FileMemory {
    store: LearningStore,
}

impl FileMemory {
    pub fn new(store: LearningStore) -> Self {
        Self { store }
    }

    fn learning_hits(&self, queries: &[String], limit: usize) -> Vec<RecallHit> {
        static FILE: LazyLock<Regex> =
            LazyLock::new(|| Regex::new(r"[A-Za-z0-9._/-]+\.[A-Za-z0-9]+").expect("valid regex"));
        let files = queries
            .iter()
            .flat_map(|q| FILE.find_iter(q).map(|m| m.as_str().to_owned()))
            .collect::<Vec<_>>();
        self.store
            .match_many(&files, None)
            .into_iter()
            .take(limit)
            .map(|learning| {
                let mut tags = vec!["learning".to_owned(), format!("scope:{}", learning.pattern)];
                if let Some(rule) = learning.rule_id {
                    tags.push(format!("rule:{rule}"));
                }
                RecallHit {
                    id: learning.id,
                    text: learning.statement,
                    score: 1.,
                    tags,
                    source: RecallSource::Review,
                }
            })
            .collect()
    }
}

impl MemoryProvider for FileMemory {
    fn name(&self) -> &'static str {
        "file"
    }

    fn learning_store(&self) -> &LearningStore {
        &self.store
    }

    fn check(&self) -> MemoryOperation<'_, (bool, String)> {
        Box::pin(future::ready((true, "file memory available".into())))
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
            let mut hits = self.learning_hits(queries, limit);
            let (status, notes) =
                match state.map(|state| state.recall_outcomes(repo, queries, limit)) {
                    Some(Ok(outcomes)) => {
                        hits.extend(outcomes);
                        hits.truncate(limit);
                        (HindsightStatus::Ok, vec![])
                    }
                    None => (HindsightStatus::Ok, vec![]),
                    Some(Err(_)) if hits.is_empty() => (
                        HindsightStatus::Unavailable,
                        vec!["local memory unavailable".into()],
                    ),
                    Some(Err(_)) => (
                        HindsightStatus::Partial,
                        vec!["local outcomes unavailable".into()],
                    ),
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
            let retained = context.is_some()
                || state.is_none_or(|db| db.retain_outcome(repo, finding, outcome).is_ok());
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
