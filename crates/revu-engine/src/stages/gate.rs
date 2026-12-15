//! Gate treatment selection; deterministic floors and memos take precedence.

use std::future::Future;

use revu_core::types::{RiskEntry, RiskPriority};
use serde_json::json;

use super::decision_coordinator::{DecisionCoordinator, EffectiveMode, confident_choice};
use crate::runner::{decision::DecisionCancellation, decision_types::DecisionQuestionId};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum GateTreatment {
    Full,
    Light,
    Skip,
}

impl GateTreatment {
    fn as_str(self) -> &'static str {
        match self {
            Self::Full => "full",
            Self::Light => "light",
            Self::Skip => "skip",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum GateSource {
    Floor,
    Memo,
    Decision,
    Model,
    Unavailable,
}

#[derive(Default)]
pub struct GateFile<'a> {
    pub path: &'a str,
    pub classification: &'a str,
    pub added: u64,
    pub removed: u64,
    pub total_changed_lines: u64,
    pub truncated: bool,
    pub security: bool,
    pub open_finding: bool,
    pub new_source: bool,
    pub hunk_headers: &'a [String],
    pub changed_lines: &'a [String],
    pub risk: &'a [RiskEntry],
    pub rule_ids: &'a [String],
}

/// Resolve the already-eligible file; `model` runs the ordinary gate when available.
/// `floor` carries upstream floors such as the rendered prompt size limit.
pub async fn run_gate(
    file: &GateFile<'_>,
    floor: bool,
    memo: Option<GateTreatment>,
    decision: Option<&DecisionCoordinator<'_>>,
    cancellation: &DecisionCancellation,
    model: impl Future<Output = Option<GateTreatment>>,
) -> (GateTreatment, GateSource) {
    use GateSource::*;
    use GateTreatment::*;
    let reconcile = |treatment| {
        if file.truncated && treatment == Skip {
            Full
        } else {
            treatment
        }
    };
    let memo = memo.map(reconcile);
    if cancellation.is_cancelled() {
        return (Full, Unavailable);
    }
    if floor
        || file.security
        || file.open_finding
        || (file.removed > 0 && file.added == 0)
        || (file.new_source && file.added > 400)
        || file.risk.iter().any(|r| r.priority == RiskPriority::High)
    {
        return (Full, Floor);
    }

    let mut row = None;
    if let Some(decision) = decision {
        let id = DecisionQuestionId::Gate;
        if let Some(treatment) = memo
            && decision.effective_mode(id) == EffectiveMode::Active
        {
            return (treatment, Memo);
        }
        let state = json!({
            "path": file.path, "classification": file.classification, "added": file.added,
            "removed": file.removed, "changed_line_count": file.total_changed_lines,
            "total_changed_lines": file.total_changed_lines, "truncated": file.truncated,
            "hunk_headers": file.hunk_headers, "changed_lines": &file.changed_lines[..file.changed_lines.len().min(60)],
            "risk": file.risk, "rule_ids": file.rule_ids,
        });
        let observation = decision
            .ask(id, file.path, state.as_object().unwrap(), cancellation)
            .await;
        if cancellation.is_cancelled() {
            return (Full, Unavailable);
        }
        row = observation.row_id;
        if let Some(treatment) = memo {
            decision.label(row.as_deref(), treatment.as_str(), "memo");
            return (treatment, Memo);
        }
        let selected = observation
            .answer
            .as_ref()
            .and_then(|a| confident_choice(a, decision.threshold(id)))
            .and_then(|(choice, _)| match choice {
                "full" => Some(Full),
                "light" => Some(Light),
                "skip" if !file.truncated => Some(Skip),
                _ => None,
            });
        if let Some(treatment) = selected {
            decision.mark_used(row.as_deref());
            return (treatment, Decision);
        }
    } else if let Some(treatment) = memo {
        return (treatment, Memo);
    }
    tokio::select! {
        biased;
        () = cancellation.cancelled() => (Full, Unavailable),
        treatment = model => match treatment {
            Some(treatment) => {
                let treatment = reconcile(treatment);
                if let Some(decision) = decision { decision.label(row.as_deref(), treatment.as_str(), "model"); }
                (treatment, Model)
            }
            None => (Full, Unavailable),
        }
    }
}
