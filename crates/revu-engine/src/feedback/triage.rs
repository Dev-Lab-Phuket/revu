//! Shared local triage action boundary. No CLI, TUI, polling, or webhook dispatch.

use std::path::Path;

use revu_core::types::{Finding, Learning, LearningOrigin, LearningScope, LearningSource, Outcome};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::{
    memory::{
        MemoryProvider,
        hindsight::{RetentionPhase, TuiRetention},
        learnings::{
            EnsureResult, LearningError, LearningIntent, LearningLock, LearningStore, RemoveResult,
            canonical_learning_path, clip_utf16,
        },
    },
    stages::decision_state::canonical_json,
    state::{
        StateDb,
        db::triage::{Action, invalid, now, stale},
    },
};

use super::classify::LearningCandidate;

pub use crate::state::db::triage::{TriageReceipt, TriageStatus};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TriageRequest {
    pub request_id: String,
    pub session_id: String,
    pub run_id: String,
    pub finding_id: String,
    pub expected_revision: i64,
    pub author: String,
    pub finding: Value,
    pub outcome: Outcome,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub evidence: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub origin: Option<LearningOrigin>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retention: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub learning: Option<LearningCandidate>,
}

pub struct Triage<'a> {
    pub db: &'a mut StateDb,
    pub store: &'a LearningStore,
    pub memory: Option<&'a dyn MemoryProvider>,
    pub repo: &'a str,
}

impl Triage<'_> {
    pub async fn apply(&mut self, request: &TriageRequest) -> Result<TriageReceipt, LearningError> {
        request.validate()?;
        let store = self.store;
        let path = canonical_learning_path(store.path())?;
        let receipt = busy_receipt(store.with_lock(|lock| {
            check_store_path(store, &path)?;
            let request = request.journal(&path)?;
            let prepared = self.db.prepare_triage(self.repo, &request)?;
            if prepared.status != TriageStatus::Pending {
                return Ok(prepared);
            }
            let id = prepared.action_id.as_deref().expect("prepared action id");
            self.finish(lock, &path, id)
        }))?;
        if receipt.status == TriageStatus::Committed
            && let Some(id) = &receipt.action_id
        {
            self.sync(id).await?;
        }
        Ok(receipt)
    }

    pub async fn undo_last(&mut self, session: &str) -> Result<TriageReceipt, LearningError> {
        let store = self.store;
        let path = canonical_learning_path(store.path())?;
        let receipt = busy_receipt(store.with_lock(|lock| {
            check_store_path(store, &path)?;
            let prepared = self
                .db
                .begin_triage_undo(self.repo, session, path_text(&path)?)?;
            if prepared.status != TriageStatus::Pending || prepared.error.is_some() {
                return Ok(prepared);
            }
            self.finish(
                lock,
                &path,
                prepared.action_id.as_deref().expect("pending undo id"),
            )
        }))?;
        if receipt.status == TriageStatus::Committed
            && let Some(id) = &receipt.action_id
        {
            self.sync(id).await?;
        }
        Ok(receipt)
    }

    /// CLI recovery is always scoped to the exact confirmed request and origin.
    pub async fn recover(
        &mut self,
        only_cli_request: Option<&str>,
    ) -> Result<TriageReceipt, LearningError> {
        let store = self.store;
        let pending = self.pending(only_cli_request)?;
        if pending.is_empty() {
            return Ok(TriageReceipt::bare(TriageStatus::Committed));
        }
        let path = canonical_learning_path(store.path())?;
        let (result, sync) = store.with_lock(|lock| {
            check_store_path(store, &path)?;
            let mut sync = Vec::new();
            let mut result = TriageReceipt::bare(TriageStatus::Committed);
            for action in self.pending(only_cli_request)? {
                let request = action.request()?;
                match request["learningStorePath"].as_str() {
                    Some(saved) if saved == path_text(&path)? => (),
                    Some(saved) if !saved.is_empty() => continue,
                    _ => {
                        return Ok((
                            TriageReceipt::bare(TriageStatus::Conflict)
                                .at(&action.id)
                                .with_error("learning store changed"),
                            sync,
                        ));
                    }
                }
                if action.cleanup_conflict {
                    continue;
                }
                if matches!(action.phase.as_str(), "committed" | "undone") {
                    sync.push(action.id);
                } else {
                    result = self.finish(lock, &path, &action.id)?;
                    if result.status != TriageStatus::Committed {
                        break;
                    }
                    sync.push(action.id);
                }
            }
            Ok((result, sync))
        })?;
        for id in sync {
            self.sync(&id).await?;
        }
        Ok(result)
    }

    fn pending(&self, only: Option<&str>) -> Result<Vec<Action>, LearningError> {
        if let Some(request) = only {
            return Ok(self
                .db
                .triage_request(request)?
                .into_iter()
                .filter(|action| {
                    action.repo == self.repo
                        && action.request().is_ok_and(|saved| {
                            saved["origin"] == "cli"
                                && saved["request"]["origin"] == "cli"
                                && saved["request"]["retention"] == "local-only"
                        })
                        && (action.cleanup_pending
                            || action.cleanup_conflict
                            || matches!(action.phase.as_str(), "prepared" | "undoing")
                            || matches!(action.phase.as_str(), "committed" | "undone")
                                && action.needs_sync(action.phase == "undone"))
                })
                .collect());
        }
        self.db.pending_triage(self.repo)
    }

    fn finish(
        &mut self,
        lock: &LearningLock<'_>,
        path: &Path,
        id: &str,
    ) -> Result<TriageReceipt, LearningError> {
        let Some(action) = self
            .db
            .triage_action(id)?
            .filter(|action| action.repo == self.repo)
        else {
            return Ok(TriageReceipt::bare(TriageStatus::Failed)
                .at(id)
                .with_error("triage action not found"));
        };
        let journal = action.request()?;
        if journal["learningStorePath"] != path_text(path)? {
            return Ok(TriageReceipt::bare(TriageStatus::Conflict)
                .at(id)
                .with_error("learning store changed"));
        }
        let request = parse_request(&journal)?;
        let Some(token) = self.db.claim_triage(id)? else {
            return Ok(TriageReceipt::bare(TriageStatus::Pending)
                .at(id)
                .with_error("action busy"));
        };
        let result = self.finish_claim(lock, &action, &token, &request);
        let release = self.db.release_triage(id, &token);
        let result = result?;
        release?;
        Ok(result)
    }

    fn finish_claim(
        &mut self,
        lock: &LearningLock<'_>,
        action: &Action,
        token: &str,
        request: &TriageRequest,
    ) -> Result<TriageReceipt, LearningError> {
        let id = &action.id;
        let mut intent = parse_intent(action.learning_json.as_deref())?;
        if action.cleanup_pending {
            let changed = intent
                .as_ref()
                .map(|intent| self.store.remove_intent_locked(lock, intent))
                .transpose()?
                == Some(RemoveResult::Changed);
            return self.db.resolve_triage_cleanup(id, token, changed);
        }
        let undo = action.phase == "undoing";
        if !self.db.owned_triage(id, token, undo)? {
            if undo {
                self.db.cancel_triage_undo(id, token, "undo conflict")?;
            } else {
                self.db
                    .abort_triage(id, token, "outcome conflict", intent.is_some())?;
            }
            return Ok(TriageReceipt::bare(TriageStatus::Conflict).at(id));
        }
        if undo {
            if let Some(intent) = &intent
                && self.store.remove_intent_locked(lock, intent)? == RemoveResult::Changed
            {
                self.db.cancel_triage_undo(id, token, "learning changed")?;
                return Ok(TriageReceipt::bare(TriageStatus::Conflict)
                    .at(id)
                    .with_error("learning changed"));
            }
            return self.db.commit_triage(action, token, None, true);
        }
        if request.outcome == Outcome::Rejected && intent.is_none() {
            let planned = self.plan_learning(lock, request, id);
            let planned = match planned {
                Ok(planned) => planned,
                Err(error) => {
                    return self.db.abort_triage(
                        id,
                        token,
                        clip_utf16(&error.to_string(), 2000),
                        false,
                    );
                }
            };
            let serialized = canonical_json(
                &json!({"version":1,"record":planned.learning,"hash":planned.record_hash}),
            );
            if !self.db.journal_triage_learning(id, token, &serialized)? {
                return Ok(stale(id));
            }
            intent = Some(planned);
        }
        if let Some(intent) = &intent {
            match self.store.ensure_locked(lock, intent) {
                Ok(EnsureResult::Conflict) => {
                    self.db
                        .abort_triage(id, token, "learning intent conflict", true)?;
                    return Ok(TriageReceipt::bare(TriageStatus::Conflict)
                        .at(id)
                        .with_error("learning intent conflict"));
                }
                Err(error) => {
                    return self.db.abort_triage(
                        id,
                        token,
                        clip_utf16(&error.to_string(), 2000),
                        true,
                    );
                }
                Ok(EnsureResult::Written | EnsureResult::Present) => (),
            }
        }
        match self.db.commit_triage(
            action,
            token,
            intent.as_ref().map(|i| i.learning.id.as_str()),
            false,
        ) {
            Ok(receipt) => Ok(receipt),
            Err(error) => self.db.abort_triage(
                id,
                token,
                clip_utf16(&error.to_string(), 2000),
                intent.is_some(),
            ),
        }
    }

    fn plan_learning(
        &self,
        lock: &LearningLock<'_>,
        request: &TriageRequest,
        id: &str,
    ) -> Result<LearningIntent, LearningError> {
        let candidate = request
            .learning
            .as_ref()
            .ok_or_else(|| invalid("rejection learning is required"))?;
        let (_, rows) = self.store.read_strict_snapshot_locked(lock)?;
        let next = rows
            .iter()
            .filter_map(|row| row.id.strip_prefix("L-")?.parse::<u32>().ok())
            .max()
            .unwrap_or(0)
            + 1;
        if next > 9999 {
            return Err(invalid("learning id space exhausted"));
        }
        let origin = request.origin.unwrap_or(LearningOrigin::Tui);
        self.store.plan_locked(
            lock,
            Learning {
                id: format!("L-{next:04}"),
                kind: candidate.kind,
                scope: candidate.scope.unwrap_or(LearningScope::File),
                pattern: candidate
                    .pattern
                    .clone()
                    .or_else(|| request.finding["file"].as_str().map(str::to_owned))
                    .ok_or_else(|| invalid("invalid finding path"))?,
                rule_id: candidate.rule_id.clone(),
                aliases: None,
                statement: candidate.statement.clone(),
                source: LearningSource {
                    pr: 0,
                    author: request.author.clone(),
                    origin: Some(origin),
                    thread: format!(
                        "{}:{id}",
                        if origin == LearningOrigin::Cli {
                            "cli"
                        } else {
                            "tui"
                        }
                    ),
                },
                hits: 0,
                last_hit: None,
                created: now(),
            },
        )
    }

    async fn sync(&mut self, id: &str) -> Result<(), LearningError> {
        let Some(action) = self
            .db
            .triage_action(id)?
            .filter(|action| action.repo == self.repo && !action.cleanup_conflict)
        else {
            return Ok(());
        };
        let undo = match action.phase.as_str() {
            "committed" => false,
            "undone" => true,
            _ => return Ok(()),
        };
        if !action.needs_sync(undo) || !self.db.owns_triage_sync(id, undo)? {
            return Ok(());
        }
        let request = parse_request(&action.request()?)?;
        if !self.db.owns_triage_sync(id, undo)? {
            return Ok(());
        }
        if request.origin == Some(LearningOrigin::Cli) {
            if !self.db.mark_triage_sync(id, undo, true, None)? {
                return Err(invalid("CLI local synchronization pending"));
            }
        } else if let Some(memory) = self.memory {
            let result = memory
                .retain_outcome(
                    Some(self.db),
                    self.repo,
                    &serde_json::from_value::<Finding>(request.finding).map_err(invalid)?,
                    if undo {
                        action.before_outcome()?.unwrap_or(Outcome::Open)
                    } else {
                        request.outcome
                    },
                    None,
                    Some(&TuiRetention {
                        action_id: id,
                        run_id: &action.run_id,
                        target_fingerprint: &action.fingerprint,
                        author: &request.author,
                        phase: if undo {
                            RetentionPhase::Undo
                        } else {
                            RetentionPhase::Apply
                        },
                    }),
                )
                .await;
            let notes = result.notes.join("; ");
            let notes = clip_utf16(&notes, 2000);
            self.db.mark_triage_sync(
                id,
                undo,
                result.retained,
                (!notes.is_empty()).then_some(notes),
            )?;
        }
        Ok(())
    }
}

impl TriageRequest {
    fn validate(&self) -> Result<(), LearningError> {
        for (field, value) in [
            ("request id", &self.request_id),
            ("session id", &self.session_id),
            ("run id", &self.run_id),
            ("finding id", &self.finding_id),
            ("action author", &self.author),
        ] {
            validate_id(field, value)?;
        }
        if !matches!(
            self.outcome,
            Outcome::Accepted | Outcome::Rejected | Outcome::Question
        ) || !self.finding.is_object()
        {
            return Err(invalid("invalid triage request"));
        }
        if self.origin == Some(LearningOrigin::Cli)
            && self.retention.as_deref() != Some("local-only")
        {
            return Err(invalid("invalid CLI retention policy"));
        }
        Ok(())
    }

    fn journal(&self, path: &Path) -> Result<Value, LearningError> {
        let path = path_text(path)?;
        let mut inner = serde_json::to_value(self).map_err(invalid)?;
        inner["learningStorePath"] = json!(path);
        let mut outer = json!({"requestId":self.request_id,"sessionId":self.session_id,"runId":self.run_id,"findingId":self.finding_id,
            "author":self.author,"outcome":self.outcome,"expectedRevision":self.expected_revision,"learningStorePath":path,"request":inner});
        if let Some(origin) = self.origin {
            outer["origin"] = json!(origin);
        }
        Ok(outer)
    }
}

fn validate_id(field: &str, value: &str) -> Result<(), LearningError> {
    if value.is_empty()
        || value.encode_utf16().count() > 255
        || value.bytes().any(|b| b.is_ascii_control())
    {
        Err(invalid(format!("invalid {field}")))
    } else {
        Ok(())
    }
}

fn busy_receipt(
    result: Result<TriageReceipt, LearningError>,
) -> Result<TriageReceipt, LearningError> {
    match result {
        Err(LearningError::Sqlite(error))
            if matches!(
                error.sqlite_error_code(),
                Some(rusqlite::ErrorCode::DatabaseBusy | rusqlite::ErrorCode::DatabaseLocked)
            ) =>
        {
            Ok(TriageReceipt::bare(TriageStatus::Pending).with_error("action busy"))
        }
        result => result,
    }
}

fn check_store_path(store: &LearningStore, expected: &Path) -> Result<(), LearningError> {
    if canonical_learning_path(store.path())? == expected {
        Ok(())
    } else {
        Err(invalid("learning store changed"))
    }
}

fn path_text(path: &Path) -> Result<&str, LearningError> {
    let path = path
        .to_str()
        .ok_or_else(|| invalid("invalid learning store path"))?;
    validate_id("learning store path", path)?;
    Ok(path)
}

fn parse_request(journal: &Value) -> Result<TriageRequest, LearningError> {
    let request: TriageRequest =
        serde_json::from_value(journal.get("request").unwrap_or(journal).clone())
            .map_err(invalid)?;
    request.validate()?;
    if !journal["origin"].is_null() && journal["origin"] != json!(request.origin) {
        return Err(invalid("invalid triage origin"));
    }
    Ok(request)
}

fn parse_intent(intent: Option<&str>) -> Result<Option<LearningIntent>, LearningError> {
    #[derive(Deserialize)]
    struct Stored {
        version: u8,
        record: Learning,
        hash: String,
    }
    intent
        .map(|intent| {
            let row: Stored = serde_json::from_str(intent).map_err(invalid)?;
            if row.version != 1 {
                return Err(invalid("invalid learning intent"));
            }
            Ok(LearningIntent {
                learning: row.record,
                record_hash: row.hash,
            })
        })
        .transpose()
}
