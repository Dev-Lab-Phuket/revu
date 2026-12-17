//! Stage memos and reviewer-instance provenance on the shared state schema.

use revu_core::{
    provenance::{ProvenanceError, validate_reviewer_task_provenance},
    state::{IdentityError, normalize_identity_path, normalize_repo},
    types::{ReviewerInstanceStats, Verdict},
};
use rusqlite::{OptionalExtension, TransactionBehavior, params};
use thiserror::Error;

use super::{
    StateDb,
    transactions::{TransactionError, provider_id, stamp},
};
use crate::stages::gate::{GateTreatment, GateVerdict};

#[derive(Debug, Error)]
pub enum StageStateError {
    #[error("invalid stage state {0}")]
    Invalid(&'static str),
    #[error(transparent)]
    Identity(#[from] IdentityError),
    #[error(transparent)]
    Validation(#[from] TransactionError),
    #[error(transparent)]
    Provenance(#[from] ProvenanceError),
    #[error(transparent)]
    Json(#[from] serde_json::Error),
    #[error(transparent)]
    Sqlite(#[from] rusqlite::Error),
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct GateVerdictMemoKey {
    pub repo: String,
    pub path: String,
    pub blob_id: String,
    pub model: String,
    pub prompt_hash: String,
    pub diff_hash: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct GateVerdictMemoEntry {
    pub key: GateVerdictMemoKey,
    pub treatment: GateTreatment,
    pub reason: String,
    pub decided_at: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct VerdictMemoKey {
    pub repo: String,
    pub fingerprint: String,
    pub head_line_text_hash: String,
    pub model: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct VerdictMemoEntry {
    pub key: VerdictMemoKey,
    pub verdict: Verdict,
    pub reason: String,
    pub verified_at: String,
    pub candidate_digest: Option<String>,
    pub group_id: Option<String>,
    pub documentation_policy_digest: Option<String>,
    pub inventory_prompt_digest: Option<String>,
    pub verifier_prompt_digest: Option<String>,
    pub final_receipt_digest: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct VerdictMemoAccounting {
    pub count: u64,
    pub real: u64,
    pub false_count: u64,
    pub unsure: u64,
}

impl StateDb {
    pub(crate) fn replace_gate_run_decisions(
        &self,
        run_id: &str,
        verdicts: &[GateVerdict],
    ) -> Result<(), StageStateError> {
        let tx = rusqlite::Transaction::new_unchecked(
            self.connection(),
            TransactionBehavior::Immediate,
        )?;
        tx.execute("DELETE FROM gate_decisions WHERE run_id = ?", [run_id])?;
        for verdict in verdicts {
            let entry = &verdict.entry;
            let path = normalize_identity_path(&entry.key.path)?;
            let blob = (!entry.key.blob_id.is_empty())
                .then(|| super::transactions::sha(&entry.key.blob_id))
                .transpose()?;
            tx.execute("INSERT INTO gate_decisions(run_id, path, blob_id, treatment, reason, source) VALUES (?, ?, ?, ?, ?, ?)",
                params![run_id, path, blob, entry.treatment.as_str(), bounded_text(&entry.reason, 120)?, verdict.source.as_str()])?;
        }
        tx.commit()?;
        Ok(())
    }

    pub fn lookup_gate_verdict(
        &self,
        key: &GateVerdictMemoKey,
    ) -> Result<Option<GateVerdictMemoEntry>, StageStateError> {
        let key = key.normalized()?;
        let row = self.conn.query_row(
            "SELECT treatment, reason, decided_at FROM gate_verdicts
             WHERE repo = ? AND path = ? AND blob_id = ? AND model = ? AND prompt_hash = ? AND diff_hash = ?",
            params![key.repo, key.path, key.blob_id, key.model, key.prompt_hash, key.diff_hash],
            |row| Ok((row.get::<_, String>(0)?, row.get(1)?, row.get(2)?)),
        ).optional()?;
        row.map(|(treatment, reason, decided_at)| {
            let treatment = match treatment.as_str() {
                "full" => GateTreatment::Full,
                "light" => GateTreatment::Light,
                "skip" => GateTreatment::Skip,
                _ => return Err(StageStateError::Invalid("treatment")),
            };
            Ok(GateVerdictMemoEntry {
                key,
                treatment,
                reason,
                decided_at,
            })
        })
        .transpose()
    }

    pub fn upsert_gate_verdict(&self, entry: &GateVerdictMemoEntry) -> Result<(), StageStateError> {
        let key = entry.key.normalized()?;
        let treatment = match entry.treatment {
            GateTreatment::Full => "full",
            GateTreatment::Light => "light",
            GateTreatment::Skip => "skip",
        };
        self.conn.execute(
            "INSERT INTO gate_verdicts(repo, path, blob_id, model, prompt_hash, diff_hash, treatment, reason, decided_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(repo, path, blob_id, model, prompt_hash, diff_hash) DO UPDATE SET
                treatment = excluded.treatment, reason = excluded.reason, decided_at = excluded.decided_at",
            params![key.repo, key.path, key.blob_id, key.model, key.prompt_hash, key.diff_hash,
                treatment, bounded_text(&entry.reason, 120)?, stamp(Some(&entry.decided_at))?],
        )?;
        Ok(())
    }

    pub fn lookup_verdict(
        &self,
        key: &VerdictMemoKey,
    ) -> Result<Option<VerdictMemoEntry>, StageStateError> {
        let key = key.normalized()?;
        let entry = self.conn.query_row(
            "SELECT verdict, reason, verified_at, candidate_digest, group_id, documentation_policy_digest,
                    inventory_prompt_digest, verifier_prompt_digest, final_receipt_digest
             FROM verdicts WHERE repo = ? AND fingerprint = ? AND head_line_text_hash = ? AND model = ?",
            params![key.repo, key.fingerprint, key.head_line_text_hash, key.model],
            |row| Ok(VerdictMemoEntry {
                key: key.clone(),
                verdict: match row.get::<_, String>(0)?.as_str() {
                    "real" => Verdict::Real,
                    "false" => Verdict::False,
                    "unsure" => Verdict::Unsure,
                    _ => return Err(rusqlite::Error::InvalidQuery),
                },
                reason: row.get(1)?, verified_at: row.get(2)?, candidate_digest: row.get(3)?,
                group_id: row.get(4)?, documentation_policy_digest: row.get(5)?,
                inventory_prompt_digest: row.get(6)?, verifier_prompt_digest: row.get(7)?,
                final_receipt_digest: row.get(8)?,
            }),
        ).optional()?;
        Ok(entry)
    }

    pub fn upsert_verdict(&self, entry: &VerdictMemoEntry) -> Result<(), StageStateError> {
        let key = entry.key.normalized()?;
        let verdict = match entry.verdict {
            Verdict::Real => "real",
            Verdict::False => "false",
            Verdict::Unsure => "unsure",
            Verdict::NA => return Err(StageStateError::Invalid("verdict")),
        };
        self.conn.execute(
            "INSERT INTO verdicts(repo, fingerprint, head_line_text_hash, verdict, reason, model, verified_at,
                                  candidate_digest, group_id, documentation_policy_digest, inventory_prompt_digest,
                                  verifier_prompt_digest, final_receipt_digest)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(repo, fingerprint, head_line_text_hash, model) DO UPDATE SET
                 verdict = excluded.verdict, reason = excluded.reason, verified_at = excluded.verified_at,
                 candidate_digest = excluded.candidate_digest, group_id = excluded.group_id,
                 documentation_policy_digest = excluded.documentation_policy_digest,
                 inventory_prompt_digest = excluded.inventory_prompt_digest,
                 verifier_prompt_digest = excluded.verifier_prompt_digest,
                 final_receipt_digest = excluded.final_receipt_digest",
            params![key.repo, key.fingerprint, key.head_line_text_hash, verdict, bounded_text(&entry.reason, 800)?,
                key.model, stamp(Some(&entry.verified_at))?, entry.candidate_digest, entry.group_id,
                entry.documentation_policy_digest, entry.inventory_prompt_digest, entry.verifier_prompt_digest,
                entry.final_receipt_digest],
        )?;
        Ok(())
    }

    pub fn verdict_accounting(&self, repo: &str) -> Result<VerdictMemoAccounting, StageStateError> {
        let mut stmt = self
            .conn
            .prepare("SELECT verdict, COUNT(*) FROM verdicts WHERE repo = ? GROUP BY verdict")?;
        let mut rows = stmt.query([normalize_repo(repo)?])?;
        let mut counts = VerdictMemoAccounting::default();
        while let Some(row) = rows.next()? {
            let count: u64 = row.get(1)?;
            match row.get::<_, String>(0)?.as_str() {
                "real" => counts.real = count,
                "false" => counts.false_count = count,
                "unsure" => counts.unsure = count,
                _ => return Err(StageStateError::Invalid("verdict")),
            }
            counts.count += count;
        }
        Ok(counts)
    }

    pub fn replace_reviewer_instances(
        &mut self,
        run_id: &str,
        instances: &[ReviewerInstanceStats],
    ) -> Result<(), StageStateError> {
        let run_id = provider_id(run_id, "run id")?;
        let rows = instances
            .iter()
            .map(|item| {
                let provenance = item
                    .provenance
                    .as_ref()
                    .map(serde_json::to_value)
                    .transpose()?;
                validate_reviewer_task_provenance(provenance.as_ref())?;
                let provenance = provenance.as_ref().map(serde_json::to_string).transpose()?;
                let reviewer: String =
                    serde_json::from_value(serde_json::to_value(item.reviewer)?)?;
                let variant: Option<String> =
                    serde_json::from_value(serde_json::to_value(item.variant)?)?;
                let chunk =
                    i64::try_from(item.chunk).map_err(|_| StageStateError::Invalid("chunk"))?;
                let sample =
                    i64::try_from(item.sample).map_err(|_| StageStateError::Invalid("sample"))?;
                Ok((item, reviewer, variant, chunk, sample, provenance))
            })
            .collect::<Result<Vec<_>, StageStateError>>()?;
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        tx.execute("DELETE FROM reviewer_instances WHERE run_id = ?", [run_id])?;
        {
            let mut insert = tx.prepare(
                "INSERT INTO reviewer_instances(run_id, reviewer, chunk, sample, task_id, model, variant, provenance_json)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            )?;
            for (item, reviewer, variant, chunk, sample, provenance) in rows {
                insert.execute(params![
                    run_id,
                    reviewer,
                    chunk,
                    sample,
                    item.task_id,
                    item.model,
                    variant,
                    provenance
                ])?;
            }
        }
        tx.commit()?;
        Ok(())
    }
}

impl GateVerdictMemoKey {
    fn normalized(&self) -> Result<Self, StageStateError> {
        let blob_id = self.blob_id.to_ascii_lowercase();
        digest(&blob_id)?;
        Ok(Self {
            repo: normalize_repo(&self.repo)?,
            path: normalize_identity_path(&self.path)?,
            blob_id,
            model: provider_id(&self.model, "model")?.to_owned(),
            prompt_hash: digest(&self.prompt_hash)?.to_owned(),
            diff_hash: digest(&self.diff_hash)?.to_owned(),
        })
    }
}

impl VerdictMemoKey {
    fn normalized(&self) -> Result<Self, StageStateError> {
        Ok(Self {
            repo: normalize_repo(&self.repo)?,
            fingerprint: digest(&self.fingerprint)?.to_owned(),
            head_line_text_hash: digest(&self.head_line_text_hash)?.to_owned(),
            model: provider_id(&self.model, "model")?.to_owned(),
        })
    }
}

fn digest(value: &str) -> Result<&str, StageStateError> {
    if matches!(value.len(), 40 | 64)
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    {
        Ok(value)
    } else {
        Err(StageStateError::Invalid("digest"))
    }
}

fn bounded_text(value: &str, max: usize) -> Result<&str, StageStateError> {
    if value.is_empty()
        || value.encode_utf16().count() > max
        || value.bytes().any(|b| b.is_ascii_control())
    {
        Err(StageStateError::Invalid("reason"))
    } else {
        Ok(value)
    }
}
