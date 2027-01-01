//! Live per-dispatch guards and once-only execution admission.

use std::{
    collections::{BTreeMap, BTreeSet},
    sync::{Arc, Mutex, OnceLock},
};

use chrono::{DateTime, Utc};
use revu_core::{
    cost::{CostComponents, CostTotal, real_spend_cost, validate_cost_components},
    state::normalize_repo,
};
use rusqlite::params;

use super::{contracts::*, routing::RouteError};
use crate::state::db::StateDb;

#[derive(Clone, Copy, Debug, PartialEq, Eq, thiserror::Error)]
pub enum AdmissionError {
    #[error("Daily dollar budget unavailable for effective route")]
    Budget,
    #[error("Model execution admission failed")]
    Once,
    #[error("Model execution ownership lost")]
    Ownership,
}

pub fn admit_daily_budget(
    (amount, covered): (f64, bool),
    limit: f64,
    billing: Billing,
) -> Result<(), AdmissionError> {
    if covered && (amount < limit || billing == Billing::Subscription) {
        Ok(())
    } else {
        Err(AdmissionError::Budget)
    }
}

/// Return the amount and coverage for the daily guard, not measured accounting.
/// Invalid database data or a trouble reading the ledger is a closed guard.
pub fn daily_spend(
    state: &StateDb,
    repo: &str,
    now: DateTime<Utc>,
    exclude_run_id: Option<&str>,
) -> Result<(f64, bool), AdmissionError> {
    let repo = normalize_repo(repo).map_err(|_| AdmissionError::Budget)?;
    let day_start = format!("{}T00:00:00.000Z", now.date_naive());
    let read = || -> rusqlite::Result<(f64, bool)> {
        let conn = state.connection();
        // One read statement gives both parts of the ledger the same snapshot.
        let mut query = conn.prepare(
            "SELECT cost_usd, cost_complete, cost_components_json FROM runs
             WHERE repo = ?1 AND started_at >= ?2
             AND (?3 IS NULL OR id != ?3 OR cost_usd IS NOT NULL)
             UNION ALL
             SELECT COALESCE(SUM(cost_usd), 0), 1, NULL FROM pr_commands
             WHERE repo = ?1 AND cost_at >= ?2",
        )?;
        let mut rows = query.query(params![repo, day_start, exclude_run_id])?;
        let (mut total, mut measured, mut covered) = (0.0, 0.0, true);
        while let Some(row) = rows.next()? {
            let declared: Option<f64> = row.get(0)?;
            let complete = declared.is_some_and(|cost| cost.is_finite() && cost >= 0.0)
                && row.get::<_, i64>(1)? == 1;
            let encoded: Option<String> = row.get(2)?;
            let components = encoded.as_deref().and_then(parse_components);
            let observed = real_spend_cost(
                CostTotal {
                    cost_usd: declared.unwrap_or_default(),
                    cost_complete: complete,
                    cost_estimated_usd: None,
                },
                components.as_ref(),
            );
            let invalid = encoded.is_some() && components.is_none()
                || !complete
                    && observed.cost_estimated_usd.is_none()
                    && components.as_ref().is_some_and(|parts| {
                        (parts.api.is_some() || parts.unknown.is_some())
                            && !parts.subscription.is_some_and(|cost| !cost.cost_complete)
                    });
            let (amount, row_covered) = observed.for_limit();
            total += amount;
            measured += observed.cost_usd;
            covered &= !invalid && row_covered && total.is_finite();
        }
        Ok((if covered { total } else { measured }, covered))
    };
    read().map_err(|_| AdmissionError::Budget)
}

fn parse_components(json: &str) -> Option<CostComponents> {
    let value = serde_json::from_str(json).ok()?;
    validate_cost_components(Some(&value)).ok()?;
    serde_json::from_value(value).ok()
}

#[derive(Clone, Copy, Default)]
pub struct AdmissionGuards<'a> {
    pub ownership: Option<&'a (dyn Fn() -> Result<(), AdmissionError> + Sync)>,
    pub budget: Option<DailyBudget<'a>>,
    pub once: Option<&'a (dyn Fn() -> Result<(), AdmissionError> + Sync)>,
    pub on_dispatch: Option<&'a (dyn Fn() + Sync)>,
}

#[derive(Clone, Copy)]
pub struct DailyBudget<'a> {
    pub read: &'a (dyn Fn() -> Result<(f64, bool), AdmissionError> + Sync),
    pub limit: f64,
}

pub struct AdmittedRunner<'a, R> {
    base: R,
    guards: AdmissionGuards<'a>,
    once: Arc<OnceLock<Result<(), AdmissionError>>>,
    models: Option<BTreeSet<String>>,
    signatures: Arc<Mutex<ExecutionSignatures>>,
}

type ExecutionSignatures = BTreeMap<(String, String), Option<String>>;

fn record_execution(
    signatures: &Mutex<ExecutionSignatures>,
    key: (String, String),
    signature: Option<String>,
) {
    if let Ok(mut signatures) = signatures.lock() {
        signatures
            .entry(key)
            .and_modify(|prior| {
                if *prior != signature {
                    *prior = None;
                }
            })
            .or_insert(signature);
    }
}

impl<'g, R> AdmittedRunner<'g, R> {
    pub fn new(base: R, guards: AdmissionGuards<'g>) -> Self {
        Self {
            base,
            guards,
            once: Arc::default(),
            models: None,
            signatures: Arc::default(),
        }
    }

    pub fn base(&self) -> &R {
        &self.base
    }

    fn admit(&self, billing: Billing) -> Result<(), AdmissionError> {
        if let Some(guard) = self.guards.ownership {
            guard().map_err(|_| AdmissionError::Ownership)?;
        }
        if let Some(budget) = &self.guards.budget {
            admit_daily_budget((budget.read)()?, budget.limit, billing)?;
        }
        // Memoize success or refusal before dispatch, including across parallel review sessions.
        let check = || {
            self.guards
                .once
                .map_or(Ok(()), |admit| admit().map_err(|_| AdmissionError::Once))
        };
        *self.once.get_or_init(check)
    }
}

impl AdmittedRunner<'_, super::direct::DirectRunner> {
    /// Fork the admitted routes for a parallel stage task, keeping the guards shared.
    pub fn fork(&self) -> Result<Self, RouteError> {
        Ok(Self {
            base: self.base.fork_frozen()?,
            guards: self.guards,
            once: self.once.clone(),
            models: self.models.clone(),
            signatures: self.signatures.clone(),
        })
    }
}

impl<R: Runner + Send> Runner for AdmittedRunner<'_, R> {
    fn freeze_routes(&mut self, models: &[&str]) -> Result<(), RouteError> {
        if let Some(frozen) = &self.models
            && !models.iter().all(|model| frozen.contains(*model))
        {
            return Err(RouteError::NotFrozen);
        }
        self.base.freeze_routes(models)?;
        self.models
            .get_or_insert_with(|| models.iter().map(|model| (*model).into()).collect());
        Ok(())
    }

    fn signature(&self, model: &str, agent: &str) -> Option<String> {
        if !self.models.as_ref()?.contains(model) {
            return None;
        }
        self.base.signature(model, agent)
    }

    fn execution_signature(&self, model: &str, agent: &str) -> Option<String> {
        if !self.models.as_ref()?.contains(model) {
            return None;
        }
        self.signatures
            .lock()
            .ok()?
            .get(&(model.into(), agent.into()))
            .cloned()
            .unwrap_or_else(|| self.base.execution_signature(model, agent))
    }

    fn billing_for_model(&self, model: &str) -> Option<Billing> {
        if !self.models.as_ref()?.contains(model) {
            return None;
        }
        self.base.billing_for_model(model)
    }

    fn run<'a>(
        &'a mut self,
        options: RunOptions<'a>,
    ) -> BoxFuture<'a, Result<RunResult, RunFailure>> {
        Box::pin(async move {
            let key = (options.model.to_owned(), options.agent.to_owned());
            let signatures = &self.signatures;
            let failure = |kind| {
                record_execution(signatures, key.clone(), None);
                RunFailure {
                    kind,
                    meta: Box::default(),
                }
            };
            if options.cancel.is_cancelled() {
                return Err(failure(RunError::Aborted));
            }
            if !self
                .models
                .as_ref()
                .is_some_and(|models| models.contains(options.model))
            {
                return Err(failure(RunError::Authority));
            }
            let billing = self
                .base
                .billing_for_model(options.model)
                .ok_or_else(|| failure(RunError::Authority))?;
            self.admit(billing)
                .map_err(|error| failure(RunError::Policy(error)))?;
            let planned = self.base.signature(options.model, options.agent);
            if let Some(dispatch) = self.guards.on_dispatch {
                dispatch();
            }
            let result = self.base.run(options).await;
            let executed = self.base.execution_signature(&key.0, &key.1);
            let stable = if result.is_ok() && planned == executed {
                executed
            } else {
                None
            };
            record_execution(signatures, key, stable);
            result
        })
    }
}
