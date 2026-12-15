//! Standalone memory; all learning mutations use the canonical store.

use std::sync::LazyLock;

use regex::Regex;
use revu_core::types::{Finding, Learning, Outcome};
use thiserror::Error;

use crate::state::db::{StateDb, providers::ProviderStateError};

use super::{
    RecallHit, RecallSource,
    learnings::{AddLearning, LearningError, LearningStore},
};

#[derive(Debug, Error)]
pub enum FileMemoryError {
    #[error(transparent)]
    Learning(#[from] LearningError),
    #[error(transparent)]
    State(#[from] ProviderStateError),
}

#[derive(Clone, Debug)]
pub struct FileMemory {
    store: LearningStore,
}

impl FileMemory {
    pub fn new(store: LearningStore) -> Self {
        Self { store }
    }
    pub fn store(&self) -> &LearningStore {
        &self.store
    }
    pub fn check(&self) -> (bool, &'static str) {
        (true, "file memory available")
    }
    pub fn list_learnings(&self) -> Vec<Learning> {
        self.store.load().learnings
    }
    pub fn match_learnings(&self, files: &[String]) -> Vec<Learning> {
        self.store.match_many(files, None)
    }
    pub fn add_learning(&self, input: AddLearning) -> Result<Learning, LearningError> {
        self.store.add(input)
    }
    pub fn add_learning_at(
        &self,
        input: AddLearning,
        time: &str,
    ) -> Result<Learning, LearningError> {
        self.store.add_at(input, time)
    }
    pub fn remove_learning(&self, id: &str) -> Result<(), LearningError> {
        self.store.remove(id)
    }
    pub fn record_hit(&self, id: &str) -> Result<(), LearningError> {
        self.store.record_hits(&[id])
    }
    pub fn record_hit_at(&self, id: &str, time: &str) -> Result<(), LearningError> {
        self.store.record_hits_at(&[id], time)
    }

    pub fn learning_hits(&self, queries: &[String], limit: usize) -> Vec<RecallHit> {
        static FILE: LazyLock<Regex> =
            LazyLock::new(|| Regex::new(r"[A-Za-z0-9._/-]+\.[A-Za-z0-9]+").expect("valid regex"));
        let files = queries
            .iter()
            .flat_map(|q| FILE.find_iter(q).map(|m| m.as_str().to_owned()))
            .collect::<Vec<_>>();
        self.match_learnings(&files)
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

    pub fn recall(
        &self,
        state: &StateDb,
        repo: &str,
        queries: &[String],
        limit: usize,
    ) -> Result<Vec<RecallHit>, FileMemoryError> {
        let mut hits = self.learning_hits(queries, limit);
        hits.extend(state.recall_outcomes(repo, queries, limit)?);
        hits.truncate(limit);
        Ok(hits)
    }

    pub fn retain_outcome(
        &self,
        state: &mut StateDb,
        repo: &str,
        finding: &Finding,
        outcome: Outcome,
        is_tui: bool,
    ) -> Result<(), FileMemoryError> {
        if !is_tui {
            state.retain_outcome(repo, finding, outcome)?;
        }
        Ok(())
    }
}
