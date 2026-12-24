//! Documentation preparation and post-verification qualification for both adapters.

use std::collections::{BTreeSet, HashSet};

use revu_core::{cost::Prices, types::Finding};

use super::observed_cost::stage_cost;
use serde_json::{Value, json};

use crate::{
    output::documentation::{
        DocumentationCandidateRecord, DocumentationInventoryResult, DocumentationMerge,
        DocumentationOutput, DocumentationOutputScope, DocumentationQualification,
        documentation_output, documentation_suppression_reason_code, merge_documentation,
    },
    stages::{
        documentation::{
            Context7Options, DocumentationProvider, InventoryBatchFailure, InventoryContributor,
            InventoryFailure, InventoryOptions, InventoryRun, Lookup, bind_receipts,
            qualify_documentation, qualify_review, run_documentation_inventory_with_failures,
        },
        verify::VerifyStageResult,
    },
};

pub(crate) fn chunks(
    enabled: bool,
    git: &crate::input::git::Git,
    prepared: &crate::input::git::local::PreparedInput,
    chunks: &[crate::input::chunk::ReviewChunk],
    cancel: &tokio_util::sync::CancellationToken,
) -> Result<
    Option<std::collections::BTreeMap<String, crate::input::docs_drift::ChunkDocumentation>>,
    crate::input::docs_drift::DocumentationError,
> {
    if !enabled || chunks.is_empty() || prepared.prepared_changes.is_empty() {
        return Ok(None);
    }
    let reader = prepared.base_reader(git);
    let cancelled = || cancel.is_cancelled();
    crate::input::docs_drift::prepare_chunk_documentation(
        &prepared.input.base_sha,
        chunks,
        &prepared.prepared_changes,
        |path, limit, deadline| reader.read(path, limit, deadline, Some(&cancelled)),
        Some(&cancelled),
    )
    .map(Some)
}

pub(crate) struct Settings {
    pub enabled: bool,
    provider: Option<DocumentationProvider>,
    approved_packages: HashSet<String>,
}

impl Settings {
    pub(crate) fn new(config: &revu_core::config::Config, api_key: Option<String>) -> Self {
        let settings = &config["documentation"];
        let enabled = settings["enabled"].as_bool().unwrap_or_default();
        Self {
            enabled,
            provider: DocumentationProvider::new(Context7Options {
                enabled,
                api_key,
                ..Default::default()
            })
            .ok(),
            approved_packages: settings["packages"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect(),
        }
    }
}

pub(crate) fn updated(documentation: &DocumentationOutput) -> Value {
    json!({"type": "documentation.updated", "documentation": documentation})
}

pub(crate) fn task_events<'a>(
    run: &'a InventoryRun,
    batch_failures: &'a [Option<InventoryBatchFailure>],
    model: &'a str,
    prices: &'a Prices,
    stage: &'static str,
) -> impl Iterator<Item = Value> + 'a {
    assert_eq!(run.batches.len(), batch_failures.len());
    run.batches.iter().zip(batch_failures).enumerate().map(move |(index, (batch, failure))| {
        let mut event = json!({"type": "task.completed", "reviewer": "verifier", "chunk": index + 1,
            "task_id": batch.task_id, "sample": 1, "duration_ms": 0, "findings_n": 0,
            "completed": index + 1, "total": run.inventory.task_counts.planned,
            "usage": batch.accounting.usage, "tokens_est": batch.accounting.tokens_est,
            "remaining_est_ms": 0, "model": model, "classification": "documentation"});
        let event_fields = event.as_object_mut().expect("documentation task event object");
        if batch.failed {
            event_fields.insert("failed".into(), json!(true));
            let failure = match failure {
                Some(InventoryBatchFailure::Run(failure)) => Some(json!(failure)),
                Some(InventoryBatchFailure::Validation { code, phase }) => Some(json!({
                    "stage": "documentation", "task_id": batch.task_id, "model": model,
                    "reason_code": "invalid_response", "validation_code": code, "validation_phase": phase,
                })),
                None => None,
            };
            if let Some(failure) = failure {
                event_fields.insert("failure".into(), failure);
            }
        }
        stage_cost(event_fields, batch.accounting.cost_input(stage, model), prices);
        event
    })
}

pub(crate) enum Scope {
    Review,
    FixCheck,
}

pub(crate) async fn inventory(
    runner: &mut dyn crate::runner::contracts::Runner,
    settings: &Settings,
    contributors: &[InventoryContributor],
    root: &std::path::Path,
    pipeline: &super::execute::ReviewPipeline<'_>,
    scope: Scope,
) -> (
    Result<InventoryRun, InventoryFailure>,
    Vec<Option<InventoryBatchFailure>>,
) {
    let mut failures = Vec::new();
    let result = run_documentation_inventory_with_failures(
        runner,
        &InventoryOptions {
            contributors,
            root,
            approved_packages: &settings.approved_packages,
            provider: settings.provider.as_ref(),
            model: pipeline.model,
            candidate_prefix: match scope {
                Scope::Review => "documentation",
                Scope::FixCheck => "fix-documentation",
            },
            max_turns: None,
            tool_budget: None,
            timeout: pipeline.timeout,
            transport_retries: true,
            telemetry: None,
            variant: None,
            cancel: pipeline.cancel,
        },
        match scope {
            Scope::FixCheck => None,
            Scope::Review if !settings.enabled => Some(Lookup::Disabled),
            Scope::Review if settings.approved_packages.is_empty() => {
                Some(Lookup::NoApprovedPackages)
            }
            Scope::Review => Some(Lookup::Check),
        },
        |failure| failures.push(failure),
    )
    .await;
    (result, failures)
}

mod decisions;
use decisions::{Decision, decisions};
pub(crate) type Lookups = std::collections::HashMap<String, Lookup>;

pub(crate) struct QualifiedDocumentation {
    decisions: std::collections::BTreeMap<String, Decision>,
    inventory: Option<Box<DocumentationInventoryResult>>,
    qualification: Option<DocumentationQualification>,
    pub diagnostic: Option<String>,
}

impl QualifiedDocumentation {
    pub(crate) fn empty() -> Self {
        Self {
            decisions: Default::default(),
            inventory: None,
            qualification: None,
            diagnostic: None,
        }
    }

    /// Run after verification and cache reconstruction, before equivalence/filtering.
    /// `require_fresh` is based on contributor presence, not on scheduled batch count.
    pub(crate) fn new(
        fresh: Option<DocumentationInventoryResult>,
        cached: Vec<DocumentationCandidateRecord>,
        require_fresh: bool,
        findings: &mut Vec<Finding>,
        lookups: &Lookups,
        verified: &VerifyStageResult,
    ) -> Self {
        let mut decisions = decisions(fresh.as_ref(), &cached, lookups, verified);
        let cached = (!cached.is_empty()).then(|| DocumentationInventoryResult {
            candidates: cached,
            claims: vec![],
            evidence: vec![],
            links: vec![],
            assessments: vec![],
            conflicting_evidence_ids: vec![],
            task_counts: Default::default(),
            http: Default::default(),
            complete: true,
            suppression_reasons: vec![],
        });
        let merge = merge_documentation(fresh.into_iter().chain(cached));
        let DocumentationMerge::Valid(inventory) = merge else {
            let diagnostic = if require_fresh && !findings.is_empty() {
                let withheld = findings.len();
                findings.clear();
                Some(format!(
                    "Documentation qualification suppressed {withheld} finding(s): incomplete."
                ))
            } else {
                None
            };
            for row in decisions.values_mut() {
                row.finish(false);
            }
            return Self {
                diagnostic,
                decisions,
                ..Self::empty()
            };
        };
        let qualification = qualify_review(&inventory, lookups).wire_qualification();
        let qualified: HashSet<_> = qualification
            .findings
            .iter()
            .map(|finding| &finding.id)
            .collect();
        findings.retain(|finding| qualified.contains(&finding.id));
        for (id, decision) in &mut decisions {
            decision.finish(qualified.contains(id));
        }
        let diagnostic = (!qualification.suppressed.is_empty()).then(|| {
            let reasons: BTreeSet<_> = qualification
                .suppressed
                .iter()
                .map(|item| documentation_suppression_reason_code(&item.reason))
                .collect();
            format!(
                "Documentation qualification suppressed {} candidate finding(s): {}.",
                qualification.suppressed.len(),
                reasons.into_iter().collect::<Vec<_>>().join(", ")
            )
        });
        Self {
            decisions,
            inventory: Some(inventory),
            qualification: Some(qualification),
            diagnostic,
        }
    }

    pub(crate) fn record(&self, observe: &dyn Fn(&str, &str, Option<usize>)) {
        for (index, row) in self.decisions.values().enumerate() {
            let task = format!("documentation-decision-{}-{index:04}", row.outcome);
            observe(&task, &json!(row).to_string(), None);
        }
    }

    pub(crate) fn for_output(&self, findings: &[Finding]) -> Vec<Finding> {
        let mut output = findings.to_vec();
        for f in &mut output {
            if self
                .decisions
                .get(&f.id)
                .is_some_and(|row| row.outcome == "kept_without_lookup")
            {
                f.body
                    .push_str("\n\nLibrary behaviour was not checked against its documentation.");
            }
        }
        output
    }

    pub(crate) fn output(&self, enabled: bool, findings: &[Finding]) -> DocumentationOutput {
        self.output_with_history(enabled, findings, None)
    }

    pub(crate) fn output_with_history(
        &self,
        enabled: bool,
        findings: &[Finding],
        history: Option<&DocumentationInventoryResult>,
    ) -> DocumentationOutput {
        let historical_qualification =
            history.map(|inventory| qualify_documentation(inventory).wire_qualification());
        let scopes = self
            .inventory
            .as_deref()
            .zip(self.qualification.as_ref())
            .map(|(inventory, qualification)| DocumentationOutputScope {
                inventory,
                qualification,
                findings,
            })
            .into_iter()
            .chain(history.zip(historical_qualification.as_ref()).map(
                |(inventory, qualification)| DocumentationOutputScope {
                    inventory,
                    qualification,
                    findings: &qualification.findings,
                },
            ))
            .collect::<Vec<_>>();
        documentation_output(enabled, &scopes)
    }
}

/// Use this same verified inventory for cache writeback and reporting.
pub(crate) fn verified_inventory(
    mut inventory: DocumentationInventoryResult,
    verified: &mut VerifyStageResult,
    lookups: &Lookups,
) -> DocumentationInventoryResult {
    bind_receipts(&mut inventory, verified, lookups);
    verified
        .documentation
        .candidates
        .clone_from(&inventory.candidates);
    inventory
}
