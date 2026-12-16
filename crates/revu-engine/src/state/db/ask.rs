//! Version 32 Ask history and run receipts. All writes stay in `runs`.

use super::{
    StateDb,
    transactions::{FinishRun, RunMetrics, RunStatus, StartRun, TransactionError, repo},
};
use revu_core::{
    cost::UsageCostTotals,
    cost_guard::{CostGuardDecision, CostGuardInput, select_cost_guard},
    types::Billing,
};
use rusqlite::{OptionalExtension, params};

fn models(model: &str) -> String {
    serde_json::json!({ "ask": model }).to_string()
}

impl StateDb {
    pub fn estimated_ask_cost(
        &self,
        repository: &str,
        model: &str,
    ) -> Result<Option<f64>, TransactionError> {
        // For an even population use the upper of the two middle values.
        Ok(self.conn.query_row(
            "WITH eligible AS (
                 SELECT cost_usd FROM runs WHERE repo = ?1 AND mode = 'ask'
                 AND status = 'completed' AND cost_complete = 1 AND cost_usd IS NOT NULL
                 AND CASE WHEN json_valid(model_stats_json) THEN json_extract(model_stats_json, '$.ask') END = ?2
             ) SELECT cost_usd FROM eligible ORDER BY cost_usd LIMIT 1
               OFFSET (SELECT count(*) / 2 FROM eligible)",
            params![repo(repository)?, model],
            |row| row.get(0),
        ).optional()?)
    }

    pub fn ask_cost_guard(
        &self,
        repository: &str,
        model: &str,
        billing: Option<Billing>,
        max_planned_runs: usize,
        max_cost: Option<f64>,
    ) -> Result<Option<CostGuardDecision>, TransactionError> {
        let estimated_cost = if billing == Some(Billing::Subscription) {
            Some(0.0)
        } else {
            self.estimated_ask_cost(repository, model)?
        };
        Ok(select_cost_guard(CostGuardInput {
            planned: 1,
            max_planned_runs,
            estimated_cost,
            max_cost,
            ..CostGuardInput::default()
        }))
    }

    pub fn start_ask_run(
        &self,
        id: &str,
        repository: &str,
        pr: i64,
        model: &str,
    ) -> Result<(), TransactionError> {
        self.start_run(StartRun {
            id,
            repo: repository,
            pr: Some(pr),
            mode: "ask",
            started_at: None,
            pid: Some(i64::from(std::process::id())),
            metrics: RunMetrics {
                profile: Some("ask".into()),
                planned: Some(1),
                model_stats_json: Some(models(model)),
                ..RunMetrics::default()
            },
        })
    }

    /// Use the common cost aggregation before persisting the Ask-specific counts.
    pub fn finish_ask_run(
        &mut self,
        id: &str,
        receipt: AskReceipt<'_>,
    ) -> Result<(), TransactionError> {
        let AskReceipt {
            status,
            ran,
            model,
            tokens_est,
            accounting,
        } = receipt;
        if !matches!(
            status,
            RunStatus::Completed | RunStatus::Refused | RunStatus::Failed | RunStatus::Aborted
        ) {
            return Err(TransactionError::Invalid(
                "invalid Ask receipt outcome".into(),
            ));
        }
        let row = self
            .get_run(id)?
            .filter(|row| row.mode == "ask")
            .ok_or_else(|| TransactionError::Invalid("missing Ask run".into()))?;
        if row.metrics.model_stats_json.as_deref() != Some(&models(model)) {
            return Err(TransactionError::Invalid(
                "Ask receipt model differs from started run".into(),
            ));
        }
        let count = |value| {
            i64::try_from(value).map(Some).map_err(|_| {
                TransactionError::Invalid("Ask token count exceeds database range".into())
            })
        };
        let totals = &accounting.totals;
        self.finish_run(
            id,
            FinishRun {
                status,
                finished_at: None,
                metrics: RunMetrics {
                    tokens_est: count(tokens_est)?,
                    tokens_input: count(totals.tokens_input)?,
                    tokens_cache_read: count(totals.tokens_cache_read)?,
                    tokens_cache_write: count(totals.tokens_cache_write)?,
                    tokens_output: count(totals.tokens_output)?,
                    tokens_reasoning: count(totals.tokens_reasoning)?,
                    cost_usd: Some(totals.cost.cost_usd),
                    cost_complete: Some(totals.cost.cost_complete),
                    cost_components_json: json(totals.cost_components.as_ref())?,
                    stage_attempts_json: json(accounting.stage_attempts.as_ref())?,
                    completed: Some(i64::from(ran)),
                    successful: Some(i64::from(ran && status == RunStatus::Completed)),
                    failed: Some(i64::from(ran && status == RunStatus::Failed)),
                    ..RunMetrics::default()
                },
            },
        )
    }
}

pub struct AskReceipt<'a> {
    pub status: RunStatus,
    pub ran: bool,
    pub model: &'a str,
    pub tokens_est: u64,
    pub accounting: &'a UsageCostTotals,
}

fn json<T: serde::Serialize>(value: Option<&T>) -> Result<Option<String>, TransactionError> {
    value
        .map(serde_json::to_string)
        .transpose()
        .map_err(|error| TransactionError::Invalid(error.to_string()))
}
