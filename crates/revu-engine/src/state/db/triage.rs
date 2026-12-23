//! Event-backed finding authority and transactional triage journal on the existing schema.

use chrono::{SecondsFormat, Utc};
use revu_core::{path::is_repo_relative_path, types::Outcome};
use rusqlite::{Connection, OptionalExtension, Row, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::{
    memory::learnings::LearningError,
    output::protocol::{EventKind, OutputEvent},
    stages::decision_state::canonical_json,
};

use super::StateDb;

type Result<T> = std::result::Result<T, LearningError>;

pub(crate) fn invalid(error: impl ToString) -> LearningError {
    LearningError::Invalid(error.to_string())
}
pub(crate) fn now() -> String {
    chrono::DateTime::<Utc>::from(std::time::SystemTime::now())
        .to_rfc3339_opts(SecondsFormat::Millis, true)
}

#[derive(Debug)]
pub struct SavedFinding {
    pub finding: Value,
    pub fingerprint: String,
    pub pr: i64,
    pub revision: i64,
    pub outcome: Option<Outcome>,
    outcome_at: Option<String>,
    learning_id: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum TriageStatus {
    Pending,
    Committed,
    Conflict,
    Failed,
}

#[derive(Debug)]
pub struct TriageReceipt {
    pub status: TriageStatus,
    pub action_id: Option<String>,
    pub revision: Option<i64>,
    pub error: Option<String>,
    pub projection: Option<Value>,
    pub request: Option<Value>,
}

impl TriageReceipt {
    pub(crate) fn bare(status: TriageStatus) -> Self {
        Self {
            status,
            action_id: None,
            revision: None,
            error: None,
            projection: None,
            request: None,
        }
    }
    pub(crate) fn with_error(mut self, error: impl Into<String>) -> Self {
        self.error = Some(error.into());
        self
    }
    pub(crate) fn at(mut self, id: &str) -> Self {
        self.action_id = Some(id.into());
        self
    }
    fn revision(mut self, revision: Option<i64>) -> Self {
        self.revision = revision;
        self
    }
    pub fn as_json(&self) -> Value {
        let mut result = json!({"status": self.status});
        if let Some(id) = &self.action_id {
            result["actionId"] = json!(id);
        }
        if let Some(revision) = self.revision {
            result["revision"] = json!(revision);
        }
        if let Some(error) = &self.error {
            result["error"] = json!(error);
        }
        if let Some(projection) = self.projection.as_ref().and_then(Value::as_object) {
            result
                .as_object_mut()
                .expect("receipt object")
                .extend(projection.clone());
        }
        if let Some(request) = &self.request {
            result["request"] = request.clone();
        }
        result
    }
}

#[derive(Debug, Deserialize)]
struct Before {
    outcome: Option<Outcome>,
    outcome_at: Option<String>,
    learning_id: Option<String>,
}

#[derive(Debug)]
pub(crate) struct Action {
    pub id: String,
    pub repo: String,
    pub pr: i64,
    pub fingerprint: String,
    pub run_id: String,
    pub finding_id: String,
    pub outcome: String,
    pub phase: String,
    pub expected: i64,
    applied: Option<i64>,
    before_json: String,
    request_json: String,
    pub learning_json: Option<String>,
    pub cleanup_pending: bool,
    pub cleanup_conflict: bool,
    apply_synced: bool,
    undo_synced: bool,
    retention_version: i64,
}

const FIELDS: &str = "id,repo,pr,fingerprint,run_id,finding_id,outcome,phase,expected_revision,applied_revision,before_json,request_json,learning_json,cleanup_pending,cleanup_conflict,apply_synced,undo_synced,retention_version";

impl Action {
    fn read(row: &Row<'_>) -> rusqlite::Result<Self> {
        Ok(Self {
            id: row.get(0)?,
            repo: row.get(1)?,
            pr: row.get(2)?,
            fingerprint: row.get(3)?,
            run_id: row.get(4)?,
            finding_id: row.get(5)?,
            outcome: row.get(6)?,
            phase: row.get(7)?,
            expected: row.get(8)?,
            applied: row.get(9)?,
            before_json: row.get(10)?,
            request_json: row.get(11)?,
            learning_json: row.get(12)?,
            cleanup_pending: row.get(13)?,
            cleanup_conflict: row.get(14)?,
            apply_synced: row.get(15)?,
            undo_synced: row.get(16)?,
            retention_version: row.get(17)?,
        })
    }
    pub(crate) fn request(&self) -> Result<Value> {
        serde_json::from_str(&self.request_json).map_err(invalid)
    }
    pub(crate) fn before_outcome(&self) -> Result<Option<Outcome>> {
        Ok(self.before()?.outcome)
    }
    fn before(&self) -> Result<Before> {
        serde_json::from_str(&self.before_json).map_err(invalid)
    }
    pub(crate) fn needs_sync(&self, undo: bool) -> bool {
        self.retention_version < 2
            || !(if undo {
                self.undo_synced
            } else {
                self.apply_synced
            })
    }
    fn replay(&self) -> Result<TriageReceipt> {
        let status = match self.phase.as_str() {
            "prepared" | "undoing" => TriageStatus::Pending,
            "aborted" => TriageStatus::Failed,
            _ => TriageStatus::Committed,
        };
        Ok(TriageReceipt {
            request: Some(self.request()?),
            ..TriageReceipt::bare(status)
                .at(&self.id)
                .revision(self.applied)
        })
    }
    fn committed(&self, revision: i64, outcome: Value) -> TriageReceipt {
        TriageReceipt {
            projection: Some(
                json!({"runId":self.run_id,"repo":self.repo,"pr":self.pr,"fingerprint":self.fingerprint,"findingId":self.finding_id,"outcome":outcome}),
            ),
            ..TriageReceipt::bare(TriageStatus::Committed)
                .at(&self.id)
                .revision(Some(revision))
        }
    }
}

fn action_at(conn: &Connection, column: &str, key: &str) -> Result<Option<Action>> {
    Ok(conn
        .query_row(
            &format!("SELECT {FIELDS} FROM tui_actions WHERE {column} = ?1"),
            [key],
            Action::read,
        )
        .optional()?)
}

impl StateDb {
    pub fn read_local_finding(
        &self,
        repo: &str,
        run_id: &str,
        finding_id: &str,
    ) -> Result<SavedFinding> {
        let transaction = self.connection().unchecked_transaction()?;
        let saved = read_finding(&transaction, repo, run_id, finding_id, true)?;
        transaction.commit()?;
        Ok(saved)
    }

    /// TUI uses the same authoritative projection as a TUI-origin mutation,
    /// including PR findings. The one-shot CLI retains its local-only lookup.
    pub fn read_tui_finding(
        &self,
        repo: &str,
        run_id: &str,
        finding_id: &str,
    ) -> Result<SavedFinding> {
        let transaction = self.connection().unchecked_transaction()?;
        let saved = read_finding(&transaction, repo, run_id, finding_id, false)?;
        transaction.commit()?;
        Ok(saved)
    }

    pub fn triage_request_phase(&self, request_id: &str) -> Result<Option<String>> {
        Ok(self.triage_request(request_id)?.map(|action| action.phase))
    }

    pub(crate) fn triage_request(&self, request_id: &str) -> Result<Option<Action>> {
        action_at(self.connection(), "request_id", request_id)
    }
    pub(crate) fn triage_action(&self, id: &str) -> Result<Option<Action>> {
        action_at(self.connection(), "id", id)
    }

    pub(crate) fn prepare_triage(&mut self, repo: &str, request: &Value) -> Result<TriageReceipt> {
        let field = |key| {
            request[key]
                .as_str()
                .ok_or_else(|| invalid("invalid triage request"))
        };
        let (request_id, session, run, finding_id, author, outcome) = (
            field("requestId")?,
            field("sessionId")?,
            field("runId")?,
            field("findingId")?,
            field("author")?,
            field("outcome")?,
        );
        let expected = request["expectedRevision"]
            .as_i64()
            .filter(|n| (0..9_007_199_254_740_991).contains(n))
            .ok_or_else(|| invalid("invalid expected outcome revision"))?;
        let canonical = canonical_json(request);
        let tx = self
            .connection_mut()
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        if let Some(prior) = action_at(&tx, "request_id", request_id)? {
            return if prior.repo == repo && prior.request_json == canonical {
                prior.replay()
            } else {
                Ok(TriageReceipt::bare(TriageStatus::Conflict)
                    .at(&prior.id)
                    .with_error("request id reused with different request"))
            };
        }
        let cli = request["origin"] == "cli";
        let saved = read_finding(&tx, repo, run, finding_id, cli)?;
        if canonical_json(&saved.finding) != canonical_json(&request["request"]["finding"])
            || cli
                && (request["request"]["retention"] != "local-only"
                    || saved.outcome == Some(Outcome::Question)
                    || saved.finding["verdict"] == "unsure")
        {
            return Err(invalid(
                "CLI finding authority mismatch or unresolved dispute",
            ));
        }
        if saved.revision != expected {
            return Ok(TriageReceipt::bare(TriageStatus::Conflict).revision(Some(saved.revision)));
        }
        let busy: Option<String> = tx.query_row("SELECT id FROM tui_actions WHERE repo=?1 AND pr=?2 AND fingerprint=?3 AND phase IN ('prepared','undoing')", params![repo, saved.pr, saved.fingerprint], |row| row.get(0)).optional()?;
        if let Some(id) = busy {
            return Ok(TriageReceipt::bare(TriageStatus::Conflict)
                .at(&id)
                .revision(Some(saved.revision))
                .with_error("target busy"));
        }
        let stamp = now();
        let file = saved.finding["file"]
            .as_str()
            .filter(|path| is_repo_relative_path(path))
            .ok_or_else(|| invalid("invalid finding path"))?;
        tx.execute("INSERT INTO prs(repo,number,updated_at) VALUES (?1,?2,?3) ON CONFLICT(repo,number) DO NOTHING", params![repo, saved.pr, stamp])?;
        tx.execute("INSERT INTO findings(fingerprint,repo,pr,file,line,rule_id,severity,comment_id,posted_at) VALUES (?1,?2,?3,?4,?5,?6,?7,NULL,?8) ON CONFLICT(repo,pr,fingerprint) DO NOTHING",
            params![saved.fingerprint,repo,saved.pr,file,saved.finding["line"].as_f64().map(|n| n as i64),saved.finding["rule_id"].as_str(),saved.finding["severity"].as_str(),stamp])?;
        let id = uuid::Uuid::new_v4().to_string();
        let before = json!({"outcome": saved.outcome, "outcome_at": saved.outcome_at, "learning_id": saved.learning_id});
        tx.execute("INSERT INTO tui_actions(id,request_id,session_id,repo,pr,fingerprint,run_id,finding_id,author,outcome,phase,expected_revision,before_json,request_json,created_at,updated_at) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,'prepared',?11,?12,?13,?14,?14)",
            params![id,request_id,session,repo,saved.pr,saved.fingerprint,run,finding_id,author,outcome,expected,before.to_string(),canonical,stamp])?;
        tx.commit()?;
        Ok(TriageReceipt {
            request: Some(request.clone()),
            ..TriageReceipt::bare(TriageStatus::Pending)
                .at(&id)
                .revision(Some(expected))
        })
    }

    pub(crate) fn claim_triage(&self, id: &str) -> Result<Option<String>> {
        let token = uuid::Uuid::new_v4().to_string();
        // The caller holds the exact store lock, so an existing token belongs to an interrupted holder.
        let changed = self.connection().execute("UPDATE tui_actions SET claim_token=?1,claimed_at=?2 WHERE id=?3 AND (phase IN ('prepared','undoing') OR (phase='aborted' AND cleanup_pending=1))", params![token,now(),id])?;
        Ok((changed == 1).then_some(token))
    }

    pub(crate) fn release_triage(&self, id: &str, token: &str) -> Result<()> {
        self.connection().execute("UPDATE tui_actions SET claim_token=NULL,claimed_at=NULL,updated_at=?3 WHERE id=?1 AND claim_token=?2", params![id,token,now()])?;
        Ok(())
    }

    pub(crate) fn journal_triage_learning(
        &self,
        id: &str,
        token: &str,
        intent: &str,
    ) -> Result<bool> {
        Ok(self.connection().execute("UPDATE tui_actions SET learning_json=?3,updated_at=?4 WHERE id=?1 AND claim_token=?2 AND phase='prepared' AND learning_json IS NULL", params![id,token,intent,now()])? == 1)
    }

    pub(crate) fn abort_triage(
        &self,
        id: &str,
        token: &str,
        error: &str,
        cleanup: bool,
    ) -> Result<TriageReceipt> {
        let changed = self.connection().execute("UPDATE tui_actions SET phase='aborted',cleanup_pending=?3,last_error=?4,updated_at=?5 WHERE id=?1 AND claim_token=?2 AND phase='prepared'", params![id,token,cleanup,error,now()])?;
        Ok(if changed == 1 {
            TriageReceipt::bare(TriageStatus::Failed)
                .at(id)
                .with_error(error)
        } else {
            stale(id)
        })
    }

    pub(crate) fn resolve_triage_cleanup(
        &self,
        id: &str,
        token: &str,
        conflict: bool,
    ) -> Result<TriageReceipt> {
        let changed = self.connection().execute("UPDATE tui_actions SET cleanup_pending=0,cleanup_conflict=?3,claim_token=NULL,claimed_at=NULL,last_error=CASE WHEN ?3 THEN 'learning changed' ELSE last_error END,updated_at=?4 WHERE id=?1 AND claim_token=?2 AND phase='aborted' AND cleanup_pending=1", params![id,token,conflict,now()])?;
        Ok(if changed == 1 {
            TriageReceipt::bare(if conflict {
                TriageStatus::Conflict
            } else {
                TriageStatus::Failed
            })
            .at(id)
        } else {
            stale(id)
        })
    }

    pub(crate) fn owned_triage(&self, id: &str, token: &str, undo: bool) -> Result<bool> {
        let phase = if undo { "undoing" } else { "prepared" };
        let target = if undo {
            "f.outcome_action_id=a.id"
        } else {
            "1"
        };
        Ok(self.connection().query_row(&format!("SELECT EXISTS(SELECT 1 FROM tui_actions a JOIN findings f ON f.repo=a.repo AND f.pr=a.pr AND f.fingerprint=a.fingerprint WHERE a.id=?1 AND a.claim_token=?2 AND a.phase=?3 AND f.outcome_revision=a.expected_revision AND {target})"), params![id,token,phase], |row| row.get(0))?)
    }

    pub(crate) fn commit_triage(
        &mut self,
        action: &Action,
        token: &str,
        learning: Option<&str>,
        undo: bool,
    ) -> Result<TriageReceipt> {
        let tx = self
            .connection_mut()
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let id = action.id.as_str();
        let phase = if undo { "undoing" } else { "prepared" };
        let claimed: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM tui_actions WHERE id=?1 AND claim_token=?2 AND phase=?3)",
            params![id, token, phase],
            |row| row.get(0),
        )?;
        if !claimed {
            return Ok(stale(id));
        }
        let stamp = now();
        let outcome;
        let changed = if undo {
            let before = action.before()?;
            outcome = json!(before.outcome);
            tx.execute("UPDATE findings SET outcome=?1,outcome_source=NULL,outcome_at=?2,learning_id=?3,outcome_revision=outcome_revision+1,outcome_action_id=NULL WHERE repo=?4 AND pr=?5 AND fingerprint=?6 AND outcome_revision=?7 AND outcome_action_id=?8", params![outcome.as_str(),before.outcome_at,before.learning_id,action.repo,action.pr,action.fingerprint,action.expected,id])?
        } else {
            outcome = json!(action.outcome);
            tx.execute("UPDATE findings SET outcome=?1,outcome_source=NULL,outcome_at=?2,learning_id=COALESCE(?3,learning_id),outcome_revision=outcome_revision+1,outcome_action_id=?4 WHERE repo=?5 AND pr=?6 AND fingerprint=?7 AND outcome_revision=?8", params![action.outcome,stamp,learning,id,action.repo,action.pr,action.fingerprint,action.expected])?
        };
        if changed != 1 {
            tx.execute("UPDATE tui_actions SET phase=?3,cleanup_pending=CASE WHEN ?3='aborted' AND learning_json IS NOT NULL THEN 1 ELSE 0 END,claim_token=NULL,claimed_at=NULL,last_error=?4,updated_at=?5 WHERE id=?1 AND claim_token=?2", params![id,token, if undo {"committed"} else {"aborted"},if undo {"undo conflict"} else {"outcome conflict"},stamp])?;
            tx.commit()?;
            return Ok(TriageReceipt::bare(TriageStatus::Conflict).at(id));
        }
        let revision = action.expected + 1;
        tx.execute("UPDATE tui_actions SET phase=?3,applied_revision=?4,claim_token=NULL,claimed_at=NULL,updated_at=?5 WHERE id=?1 AND claim_token=?2", params![id,token,if undo { "undone" } else { "committed" },revision,stamp])?;
        tx.commit()?;
        Ok(action.committed(revision, outcome))
    }

    pub(crate) fn begin_triage_undo(
        &mut self,
        repo: &str,
        session: &str,
        store_path: &str,
    ) -> Result<TriageReceipt> {
        let tx = self
            .connection_mut()
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let action = tx.query_row(&format!("SELECT {FIELDS} FROM tui_actions WHERE repo=?1 AND session_id=?2 AND phase='committed' ORDER BY updated_at DESC,rowid DESC LIMIT 1"), params![repo,session], Action::read).optional()?;
        let Some(action) = action else {
            return Ok(TriageReceipt::bare(TriageStatus::Failed).with_error("no committed action"));
        };
        if action.request()?["learningStorePath"] != store_path {
            return Ok(TriageReceipt::bare(TriageStatus::Conflict)
                .at(&action.id)
                .with_error("learning store changed"));
        }
        let row: Option<(i64, Option<String>)> = tx.query_row("SELECT outcome_revision,outcome_action_id FROM findings WHERE repo=?1 AND pr=?2 AND fingerprint=?3", params![repo,action.pr,action.fingerprint], |row| Ok((row.get(0)?,row.get(1)?))).optional()?;
        let Some((revision, _)) = row.as_ref().filter(|(revision, owner)| {
            Some(*revision) == action.applied && owner.as_deref() == Some(&action.id)
        }) else {
            return Ok(TriageReceipt::bare(TriageStatus::Conflict)
                .at(&action.id)
                .revision(row.map(|(revision, _)| revision)));
        };
        let busy: bool = tx.query_row("SELECT EXISTS(SELECT 1 FROM tui_actions WHERE repo=?1 AND pr=?2 AND fingerprint=?3 AND phase IN ('prepared','undoing'))", params![repo,action.pr,action.fingerprint], |row| row.get(0))?;
        if busy {
            return Ok(TriageReceipt::bare(TriageStatus::Pending)
                .at(&action.id)
                .with_error("action busy"));
        }
        tx.execute(
            "UPDATE tui_actions SET phase='undoing',expected_revision=?2,updated_at=?3 WHERE id=?1",
            params![action.id, revision, now()],
        )?;
        tx.commit()?;
        Ok(TriageReceipt::bare(TriageStatus::Pending)
            .at(&action.id)
            .revision(Some(*revision)))
    }

    pub(crate) fn cancel_triage_undo(&self, id: &str, token: &str, error: &str) -> Result<()> {
        self.connection().execute("UPDATE tui_actions SET phase='committed',last_error=?3,claim_token=NULL,claimed_at=NULL,updated_at=?4 WHERE id=?1 AND claim_token=?2 AND phase='undoing'", params![id,token,error,now()])?;
        Ok(())
    }

    pub(crate) fn pending_triage(&self, repo: &str) -> Result<Vec<Action>> {
        let mut statement = self.connection().prepare(&format!("SELECT {FIELDS} FROM tui_actions WHERE repo=?1 AND (phase IN ('prepared','undoing') OR cleanup_pending=1 OR cleanup_conflict=1 OR (phase='committed' AND (apply_synced=0 OR retention_version<2)) OR (phase='undone' AND (undo_synced=0 OR retention_version<2))) ORDER BY cleanup_pending DESC,created_at,rowid"))?;
        Ok(statement
            .query_map([repo], Action::read)?
            .collect::<rusqlite::Result<Vec<_>>>()?)
    }

    pub(crate) fn owns_triage_sync(&self, id: &str, undo: bool) -> Result<bool> {
        let (phase, owner, _) = sync_sql(undo);
        Ok(self.connection().query_row(&format!("SELECT EXISTS(SELECT 1 FROM tui_actions JOIN findings f ON f.repo=tui_actions.repo AND f.pr=tui_actions.pr AND f.fingerprint=tui_actions.fingerprint WHERE tui_actions.id=?1 AND tui_actions.phase='{phase}' AND {owner})"), [id], |row| row.get(0))?)
    }

    pub(crate) fn mark_triage_sync(
        &self,
        id: &str,
        undo: bool,
        synced: bool,
        error: Option<&str>,
    ) -> Result<bool> {
        let (phase, owner, column) = sync_sql(undo);
        Ok(self.connection().execute(&format!("UPDATE tui_actions SET {column}=?2,retention_version=CASE WHEN ?2 THEN 2 ELSE retention_version END,last_error=?3,updated_at=?4 WHERE id=?1 AND phase='{phase}' AND EXISTS (SELECT 1 FROM findings f WHERE f.repo=tui_actions.repo AND f.pr=tui_actions.pr AND f.fingerprint=tui_actions.fingerprint AND {owner})"), params![id,synced,error,now()])? == 1)
    }
}

fn sync_sql(undo: bool) -> (&'static str, &'static str, &'static str) {
    if undo {
        (
            "undone",
            "f.outcome_action_id IS NULL AND f.outcome_revision=tui_actions.applied_revision",
            "undo_synced",
        )
    } else {
        (
            "committed",
            "f.outcome_action_id=tui_actions.id AND f.outcome_revision=tui_actions.applied_revision",
            "apply_synced",
        )
    }
}

pub(crate) fn stale(id: &str) -> TriageReceipt {
    TriageReceipt::bare(TriageStatus::Conflict)
        .at(id)
        .with_error("stale claim")
}

fn read_finding(
    conn: &Connection,
    repo: &str,
    run_id: &str,
    finding_id: &str,
    local: bool,
) -> Result<SavedFinding> {
    let local_mode = |mode: &str| matches!(mode, "branch" | "staged" | "commit" | "changes");
    let run: Option<(String, i64, String)> = conn
        .query_row(
            "SELECT repo,COALESCE(pr,0),mode FROM runs WHERE id=?1",
            [run_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()?;
    let (_, pr, _) = run
        .filter(|(key, pr, mode)| key == repo && (!local || *pr == 0 && local_mode(mode.as_str())))
        .ok_or_else(|| invalid("not an authoritative saved local review"))?;
    let mut statement = conn.prepare("SELECT event_json FROM run_events WHERE run_id=?1 AND sequence>0 AND json_extract(event_json,'$.type') IN ('run.started','finding.added') ORDER BY sequence LIMIT 10001")?;
    let mut rows = statement.query([run_id])?;
    let mut count = 0;
    let mut started = false;
    let mut matched = None;
    while let Some(row) = rows.next()? {
        count += 1;
        if count > 10_000 {
            return Err(invalid("saved finding event limit exceeded"));
        }
        let raw = row.get_ref(0)?.as_str().map_err(invalid)?;
        if raw.len() > crate::output::protocol::MAX_OUTPUT_EVENT_BYTES {
            return Err(invalid("saved event too large"));
        }
        let event = OutputEvent::from_json(raw).map_err(invalid)?;
        if event.run_id() != run_id {
            return Err(invalid("saved event run mismatch"));
        }
        let value: Value = serde_json::from_str(&event.to_json()).map_err(invalid)?;
        if event.kind() == EventKind::RunStarted {
            if value["repo"] != repo || local && !value["mode"].as_str().is_some_and(local_mode) {
                return Err(invalid("saved local review provenance unavailable"));
            }
            started = true;
        } else if value["finding"]["id"] == finding_id
            && matched.replace(value["finding"].clone()).is_some()
        {
            return Err(invalid("finding not found uniquely in run"));
        }
    }
    if !started {
        return Err(invalid("saved local review provenance unavailable"));
    }
    let finding = matched.ok_or_else(|| invalid("finding not found uniquely in run"))?;
    let fingerprint = finding["fingerprint"]
        .as_str()
        .filter(|fp| {
            (fp.len() == 40 || fp.len() == 64)
                && fp
                    .bytes()
                    .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
        })
        .ok_or_else(|| invalid("invalid fingerprint"))?
        .to_owned();
    let row = conn.query_row("SELECT outcome,outcome_at,learning_id,outcome_revision,comment_id FROM findings WHERE repo=?1 AND pr=?2 AND fingerprint=?3", params![repo,pr,fingerprint], |row| Ok((row.get::<_,Option<String>>(0)?, row.get(1)?, row.get(2)?, row.get::<_,i64>(3)?, row.get::<_,Option<String>>(4)?))).optional()?;
    let (outcome, outcome_at, learning_id, revision, comment_id) = row.unwrap_or_default();
    if local && comment_id.is_some() {
        return Err(invalid("posted finding is not local feedback"));
    }
    if !(0..9_007_199_254_740_991).contains(&revision) {
        return Err(invalid("invalid finding revision"));
    }
    let outcome = outcome
        .map(|name| {
            serde_json::from_value(Value::from(if name == "resolved" {
                "fixed".into()
            } else {
                name
            }))
            .map_err(invalid)
        })
        .transpose()?;
    Ok(SavedFinding {
        finding,
        fingerprint,
        pr,
        revision,
        outcome,
        outcome_at,
        learning_id,
    })
}
