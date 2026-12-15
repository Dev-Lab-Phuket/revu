//! Live per-dispatch guards and once-only execution admission.

use std::collections::{BTreeMap, BTreeSet};

use chrono::{DateTime, Utc};
use revu_core::{
    cost::{CostComponents, CostTotal, real_spend_cost, validate_cost_components},
    cost_guard::{CostGuardInput, select_cost_guard},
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
    spend: CostTotal,
    limit: f64,
    billing: Billing,
) -> Result<(), AdmissionError> {
    let subscription = billing == Billing::Subscription;
    let refused = select_cost_guard(CostGuardInput {
        max_cost: Some(limit),
        measured_cost_complete: Some(spend.cost_complete),
        // The existing guard still checks completeness before its force branch.
        // Subscription bypasses the dollar threshold only, never ledger completeness.
        force: subscription,
        measured_cost: Some(spend.cost_usd),
        ..CostGuardInput::default()
    });
    if refused.is_some()
        || (!subscription && spend.cost_usd.partial_cmp(&limit) != Some(std::cmp::Ordering::Less))
    {
        Err(AdmissionError::Budget)
    } else {
        Ok(())
    }
}

/// The base database already owns the run/command schema; admission only reads it.
/// Invalid database data or a trouble reading the ledger is a closed guard.
pub fn daily_spend(
    state: &StateDb,
    repo: &str,
    now: DateTime<Utc>,
    exclude_run_id: Option<&str>,
) -> Result<CostTotal, AdmissionError> {
    let repo = normalize_repo(repo).map_err(|_| AdmissionError::Budget)?;
    let day_start = format!("{}T00:00:00.000Z", now.date_naive());
    let read = || -> rusqlite::Result<CostTotal> {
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
        let mut total = CostTotal::default();
        while let Some(row) = rows.next()? {
            let declared: Option<f64> = row.get(0)?;
            let complete = declared.is_some_and(|cost| cost.is_finite() && cost >= 0.0)
                && row.get::<_, i64>(1)? == 1;
            let encoded: Option<String> = row.get(2)?;
            let components = encoded.as_deref().and_then(parse_components);
            let mut observed = real_spend_cost(
                CostTotal {
                    cost_usd: declared.unwrap_or_default(),
                    cost_complete: complete,
                },
                components.as_ref(),
            );
            if encoded.is_some() && components.is_none()
                || !complete
                    && components.as_ref().is_some_and(|parts| {
                        (parts.api.is_some() || parts.unknown.is_some())
                            && !parts.subscription.is_some_and(|cost| !cost.cost_complete)
                    })
            {
                observed.cost_complete = false;
            }
            total.cost_usd += observed.cost_usd;
            total.cost_complete &= observed.cost_complete && total.cost_usd.is_finite();
        }
        Ok(total)
    };
    read().map_err(|_| AdmissionError::Budget)
}

fn parse_components(json: &str) -> Option<CostComponents> {
    let value = serde_json::from_str(json).ok()?;
    validate_cost_components(Some(&value)).ok()?;
    serde_json::from_value(value).ok()
}

#[derive(Default)]
pub struct AdmissionGuards<'a> {
    pub ownership: Option<&'a (dyn Fn() -> Result<(), AdmissionError> + Sync)>,
    pub budget: Option<DailyBudget<'a>>,
    pub once: Option<&'a (dyn Fn() -> Result<(), AdmissionError> + Sync)>,
    pub on_dispatch: Option<&'a (dyn Fn() + Sync)>,
}

pub struct DailyBudget<'a> {
    pub read: &'a (dyn Fn() -> Result<CostTotal, AdmissionError> + Sync),
    pub limit: f64,
}

pub struct AdmittedRunner<'a, R> {
    base: R,
    guards: AdmissionGuards<'a>,
    once: Option<Result<(), AdmissionError>>,
    models: Option<BTreeSet<String>>,
    signatures: BTreeMap<(String, String), Option<String>>,
}

impl<'g, R> AdmittedRunner<'g, R> {
    pub fn new(base: R, guards: AdmissionGuards<'g>) -> Self {
        Self {
            base,
            guards,
            once: None,
            models: None,
            signatures: BTreeMap::new(),
        }
    }

    pub fn base(&self) -> &R {
        &self.base
    }

    fn admit(&mut self, billing: Billing) -> Result<(), AdmissionError> {
        if let Some(guard) = self.guards.ownership {
            guard().map_err(|_| AdmissionError::Ownership)?;
        }
        if let Some(budget) = &self.guards.budget {
            admit_daily_budget((budget.read)()?, budget.limit, billing)?;
        }
        // Runner::run has exclusive ownership; callers sharing a runner serialize
        // through it, and even a failed admission is memoized before dispatch awaits.
        *self.once.get_or_insert_with(|| {
            self.guards
                .once
                .map_or(Ok(()), |admit| admit().map_err(|_| AdmissionError::Once))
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
            self.signatures.insert(key.clone(), None);
            let failure = |kind| RunFailure {
                kind,
                meta: Box::default(),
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
            let result = self.base.run(options).await?;
            let executed = self.base.execution_signature(&key.0, &key.1);
            let stable = if planned == executed { executed } else { None };
            self.signatures.insert(key, stable);
            Ok(result)
        })
    }
}
