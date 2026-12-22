//! Run-local graph measurements; no arguments, results or repository identities.

use serde::{Deserialize, Serialize};
use std::sync::Mutex;

use crate::context::snapshot::{SnapshotBinding, SnapshotPreparation};

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum SnapshotState {
    NotApplicable,
    Unavailable,
    Ready,
    Invalid,
}

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum SnapshotReason {
    NoReviewableChanges,
    EmptyOrTrivialScope,
    NoGraphApplicableFiles,
    AdmissionRefused,
    UnsupportedMode,
    ComparisonUnavailable,
    AnalyzerUnavailable,
    AnalyzerIncompatible,
    Timeout,
    ResourceLimit,
    PreparationFailed,
    ProvenanceInvalid,
    Cancelled,
}

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum AnalysisFailure {
    Timeout,
    OutputLimit,
    InvalidResponse,
    QueryFailed,
}

#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct GraphDiagnostics {
    #[serde(skip_serializing_if = "Option::is_none")]
    snapshot_state: Option<SnapshotState>,
    #[serde(skip_serializing_if = "Option::is_none")]
    snapshot_reason: Option<SnapshotReason>,
    #[serde(skip_serializing_if = "Option::is_none")]
    analysis_failure: Option<AnalysisFailure>,
    #[serde(skip_serializing_if = "Option::is_none")]
    discovered_symbols: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    discovery_complete: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    impact: Option<ImpactCounts>,
    #[serde(skip_serializing_if = "Option::is_none")]
    callers: Option<CallerCounts>,
    #[serde(skip_serializing_if = "Option::is_none")]
    reviewer_tools: Option<ReviewerTools>,
}

#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct ImpactCounts {
    attempted: u32,
    completed: u32,
}

#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct CallerCounts {
    graph_complete: u32,
    graph_partial: u32,
    git_fallback: u32,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct ReviewerTools {
    available: bool,
    impact_dispatched: u32,
    context_dispatched: u32,
}

#[derive(Default)]
pub(crate) struct GraphMeasurements(Mutex<GraphDiagnostics>);

impl GraphDiagnostics {
    pub(crate) fn is_measured(&self) -> bool {
        self.snapshot_state.is_some()
    }
}

impl GraphMeasurements {
    fn update(&self, change: impl FnOnce(&mut GraphDiagnostics)) {
        if let Ok(mut stats) = self.0.lock() {
            change(&mut stats);
        }
    }

    pub(crate) fn read(&self) -> Option<GraphDiagnostics> {
        let stats = self.0.lock().ok()?;
        stats.snapshot_state.map(|_| stats.clone())
    }

    pub(crate) fn snapshot(&self, preparation: &SnapshotPreparation) {
        let (state, reason) = match preparation {
            SnapshotPreparation::Ready(_) => (SnapshotState::Ready, None),
            SnapshotPreparation::NotApplicable(reason) => (
                SnapshotState::NotApplicable,
                Some(match *reason {
                    "no reviewable changes" => SnapshotReason::NoReviewableChanges,
                    "empty or trivial scope" => SnapshotReason::EmptyOrTrivialScope,
                    "no graph-applicable files" => SnapshotReason::NoGraphApplicableFiles,
                    "graph-independent admission refusal" => SnapshotReason::AdmissionRefused,
                    _ => SnapshotReason::UnsupportedMode,
                }),
            ),
            SnapshotPreparation::Unavailable(reason) => (
                SnapshotState::Unavailable,
                Some(match *reason {
                    "snapshot preparation cancelled" => SnapshotReason::Cancelled,
                    "local comparison unavailable" => SnapshotReason::ComparisonUnavailable,
                    "trusted PATH unavailable"
                    | "snapshot installed Node/GitNexus unavailable"
                    | "snapshot runtime unavailable"
                    | "snapshot analyzer entrypoint unavailable"
                    | "snapshot analyzer package unavailable"
                    | "snapshot analyzer unavailable" => SnapshotReason::AnalyzerUnavailable,
                    "snapshot analyzer timed out" | "snapshot deadline exceeded" => {
                        SnapshotReason::Timeout
                    }
                    "snapshot source bound exceeded" | "snapshot output exceeded limit" => {
                        SnapshotReason::ResourceLimit
                    }
                    "snapshot unsupported analyzer output contract"
                    | "snapshot runtime/schema incompatible"
                    | "snapshot unsupported installed CLI shim"
                    | "snapshot unsupported installed CLI entrypoint" => {
                        SnapshotReason::AnalyzerIncompatible
                    }
                    _ => SnapshotReason::PreparationFailed,
                }),
            ),
        };
        self.update(|stats| {
            stats.snapshot_state = Some(state);
            stats.snapshot_reason = reason;
            stats.reviewer_tools = Some(ReviewerTools {
                available: false,
                impact_dispatched: 0,
                context_dispatched: 0,
            });
        });
    }

    pub(crate) fn check_binding(&self, binding: &SnapshotBinding) {
        if !binding.is_usable() {
            self.update(|stats| {
                stats.snapshot_state = Some(SnapshotState::Invalid);
                stats.snapshot_reason = Some(SnapshotReason::ProvenanceInvalid);
                if let Some(tools) = &mut stats.reviewer_tools {
                    tools.available = false;
                }
            });
        }
    }

    pub(crate) fn analysis_failed(&self, reason: AnalysisFailure) {
        self.update(|stats| stats.analysis_failure = Some(reason));
    }

    pub(crate) fn discovery(&self, count: usize, complete: bool) {
        self.update(|stats| {
            stats.discovered_symbols = Some(u32::try_from(count).unwrap_or(u32::MAX));
            stats.discovery_complete = Some(complete);
            stats.impact.get_or_insert_with(ImpactCounts::default);
        });
    }

    pub(crate) fn impact(&self, completed: bool) {
        self.update(|stats| {
            let counts = stats.impact.get_or_insert_with(ImpactCounts::default);
            let count = if completed {
                &mut counts.completed
            } else {
                &mut counts.attempted
            };
            *count = count.saturating_add(1);
        });
    }

    pub(crate) fn callers(&self, graph_complete: Option<bool>) {
        self.update(|stats| {
            let counts = stats.callers.get_or_insert_with(CallerCounts::default);
            let count = match graph_complete {
                Some(true) => &mut counts.graph_complete,
                Some(false) => &mut counts.graph_partial,
                None => &mut counts.git_fallback,
            };
            *count = count.saturating_add(1);
        });
    }

    pub(crate) fn tools_available(&self) {
        self.update(|stats| {
            if let Some(tools) = &mut stats.reviewer_tools {
                tools.available = true;
            }
        });
    }

    pub(crate) fn tool_dispatched(&self, method: &str) {
        self.update(|stats| {
            if let Some(tools) = &mut stats.reviewer_tools {
                let count = match method {
                    "impact" => &mut tools.impact_dispatched,
                    "context" => &mut tools.context_dispatched,
                    _ => return,
                };
                *count = count.saturating_add(1);
            }
        });
    }
}
