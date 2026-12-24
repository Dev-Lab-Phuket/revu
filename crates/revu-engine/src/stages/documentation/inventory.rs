//! Inventory orchestration; the model can classify only the host-owned roster.

use std::{
    collections::{HashMap, HashSet},
    path::Path,
    time::Duration,
};

use revu_core::{
    control::js_whitespace,
    output::js_number::json_sha256,
    types::{Finding, TaskCounts},
};
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;

use super::{DocumentationProvider, PackageInventory, StageAccounting, collect_public_packages};
use crate::{
    output::documentation::{
        DocumentationCandidateKind as Kind, DocumentationCandidateRecord as Candidate,
        DocumentationClaimRecord, DocumentationContributor, DocumentationInventoryResult,
        DocumentationSpan, documentation_candidate_digest, documentation_claim_id,
        documentation_receipt_digest, inventory_group_id,
    },
    runner::{
        contracts::{RunFailure, RunOptions, Runner},
        json_fence::extract_fenced_json,
        telemetry::RunTelemetry,
    },
    stages::{
        gate::{GateBatchFailure, task_run_failure},
        prompts::{DOCUMENTATION_INVENTORY, DOCUMENTATION_INVENTORY_RETRY},
    },
};

pub use revu_core::plan_guard::DOCUMENTATION_BATCH_SIZE;
const MAX_CLAIMS: usize = 3;

#[cfg(test)]
mod tests;

#[derive(Clone, Debug)]
pub struct InventoryContributor {
    pub task_id: String,
    pub raw_id: Option<String>,
    pub canonical_finding_id: Option<String>,
    pub finding: Finding,
    pub canonical_finding: Option<Finding>,
    pub ineligible: bool,
}

pub struct InventoryOptions<'a> {
    pub contributors: &'a [InventoryContributor],
    pub root: &'a Path,
    pub approved_packages: &'a HashSet<String>,
    pub provider: Option<&'a DocumentationProvider>,
    pub model: &'a str,
    pub candidate_prefix: &'a str,
    pub max_turns: Option<usize>,
    pub tool_budget: Option<usize>,
    pub timeout: Duration,
    pub transport_retries: bool,
    pub telemetry: Option<&'a RunTelemetry<'a>>,
    pub variant: Option<&'a str>,
    pub cancel: &'a CancellationToken,
}

#[derive(Debug)]
pub struct InventoryBatch {
    pub task_id: String,
    pub candidate_ids: Vec<String>,
    pub failed: bool,
    pub accounting: StageAccounting,
}

pub(crate) enum InventoryBatchFailure {
    Run(GateBatchFailure),
    Validation {
        code: &'static str,
        phase: &'static str,
    },
}

#[derive(Debug)]
pub struct InventoryRun {
    pub inventory: DocumentationInventoryResult,
    pub accounting: StageAccounting,
    pub batches: Vec<InventoryBatch>,
    // Host decisions keyed by group, which survives candidate-ID rebasing. Never serialized.
    pub(crate) lookup: HashMap<String, Lookup>,
}

#[derive(Debug, thiserror::Error)]
#[error("documentation inventory stopped")]
pub struct InventoryFailure {
    pub partial: Box<InventoryRun>,
    #[source]
    pub cause: RunFailure,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Lookup {
    Check,
    Disabled,
    NoApprovedPackages,
    UnapprovedPackage,
    UnsupportedLockfile,
    ClassificationUnavailable,
    InvalidVersion,
    InvalidAttribution,
    InvalidClassification,
}

impl Lookup {
    /// A bad reply never changes whether a version could have been checked.
    fn classification_failure(review: Option<Self>) -> Self {
        match review {
            Some(Self::Disabled | Self::NoApprovedPackages) => Self::ClassificationUnavailable,
            _ => Self::InvalidClassification,
        }
    }

    pub(crate) fn unavailable(self) -> bool {
        use Lookup::*;
        matches!(
            self,
            Disabled
                | NoApprovedPackages
                | UnapprovedPackage
                | UnsupportedLockfile
                | ClassificationUnavailable
        )
    }
}

struct Record {
    attributed: bool,
    candidate: Candidate,
    tasks: Vec<String>,
}

pub fn documentation_policy_digest() -> String {
    json_sha256(
        &json!({ "policy": "documentation-inventory-v2", "prompt": DOCUMENTATION_INVENTORY,
        "retryPrompt": DOCUMENTATION_INVENTORY_RETRY }),
    )
}

fn roster(input: &[InventoryContributor], prefix: &str) -> Vec<Record> {
    let mut merged: HashMap<String, Vec<&InventoryContributor>> = HashMap::new();
    for item in input {
        merged
            .entry(inventory_group_id(&item.finding))
            .or_default()
            .push(item);
    }
    let mut records: Vec<_> = merged
        .into_iter()
        .map(|(group_id, mut items)| {
            let finding = items[0]
                .canonical_finding
                .as_ref()
                .unwrap_or(&items[0].finding);
            let canonical_id = |item: &InventoryContributor| {
                item.canonical_finding_id
                    .clone()
                    .or_else(|| item.canonical_finding.as_ref().map(|f| f.id.clone()))
                    .unwrap_or_else(|| finding.id.clone())
            };
            let occurrence_key = |item: &InventoryContributor| {
                format!(
                    "{}\0{}\0{}",
                    item.canonical_finding_id
                        .as_deref()
                        .or_else(|| item.canonical_finding.as_ref().map(|f| f.id.as_str()))
                        .unwrap_or(&item.finding.id),
                    item.raw_id.as_deref().unwrap_or(&item.finding.id),
                    item.task_id
                )
            };
            let collator = icu_collator::Collator::try_new(Default::default(), Default::default())
                .expect("compiled root collation");
            items.sort_by(|a, b| collator.compare(&occurrence_key(a), &occurrence_key(b)));
            let mut tasks: Vec<_> = items.iter().map(|item| item.task_id.clone()).collect();
            tasks.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
            tasks.dedup();
            let id = canonical_id(items[0]);
            let text_size: usize = [
                Some(finding.title.as_str()),
                Some(finding.body.as_str()),
                finding.suggestion.as_deref(),
                finding.verifier_reason.as_deref(),
            ]
            .into_iter()
            .flatten()
            .map(|s| s.encode_utf16().count())
            .sum();
            let attribution_error = if items
                .iter()
                .any(|item| item.ineligible || item.raw_id.as_ref() != Some(&item.finding.id))
            {
                Some("missing raw contributor observation")
            } else if tasks.iter().any(String::is_empty) {
                Some("missing task attribution")
            } else if items.iter().any(|item| canonical_id(item) != id) {
                Some("ambiguous canonical attribution")
            } else {
                None
            };
            let reason =
                attribution_error.or_else(|| (text_size > 12_000).then_some("candidate oversized"));
            Record {
                attributed: attribution_error.is_none() && !id.is_empty() && id == finding.id,
                tasks,
                candidate: Candidate {
                    candidate_id: String::new(),
                    group_id,
                    digest: documentation_candidate_digest(finding),
                    receipt_digest: documentation_receipt_digest(finding),
                    canonical_finding_id: id,
                    finding: finding.clone(),
                    occurrences: items
                        .into_iter()
                        .map(|item| DocumentationContributor {
                            raw_id: item.raw_id.clone(),
                            finding: item.finding.clone(),
                        })
                        .collect(),
                    kind: Kind::Unknown,
                    claims: Vec::new(),
                    complete: false,
                    suppression_reason: reason.map(str::to_owned),
                    suppression_diagnostic_reason: None,
                },
            }
        })
        .collect();
    records.sort_by(|a, b| {
        a.candidate
            .digest
            .cmp(&b.candidate.digest)
            .then(a.candidate.group_id.cmp(&b.candidate.group_id))
    });
    for (i, record) in records.iter_mut().enumerate() {
        record.candidate.candidate_id = format!("{prefix}-{}", i + 1);
    }
    records
}

pub fn documentation_inventory_task_count(contributors: &[InventoryContributor]) -> usize {
    roster(contributors, "count")
        .iter()
        .filter(|r| r.candidate.suppression_reason.is_none())
        .count()
        .div_ceil(DOCUMENTATION_BATCH_SIZE)
}

pub async fn run_documentation_inventory(
    runner: &mut dyn Runner,
    options: &InventoryOptions<'_>,
) -> Result<InventoryRun, InventoryFailure> {
    run_documentation_inventory_with_failures(runner, options, None, |_| {}).await
}

/// Report one optional diagnostic for each completed batch, including partial runs.
pub(crate) async fn run_documentation_inventory_with_failures(
    runner: &mut dyn Runner,
    options: &InventoryOptions<'_>,
    review: Option<Lookup>,
    mut record_failure: impl FnMut(Option<InventoryBatchFailure>) + Send,
) -> Result<InventoryRun, InventoryFailure> {
    let records = roster(options.contributors, options.candidate_prefix);
    let selected: Vec<_> = records
        .iter()
        .enumerate()
        .filter_map(|(i, r)| r.candidate.suppression_reason.is_none().then_some(i))
        .collect();
    let packages = collect_public_packages(options.root, options.approved_packages);
    let fallback = |r: &Record| {
        if r.attributed {
            Lookup::classification_failure(review)
        } else {
            Lookup::InvalidAttribution
        }
    };
    let mut output = InventoryRun {
        lookup: records
            .iter()
            .map(|r| (r.candidate.group_id.clone(), fallback(r)))
            .collect(),
        inventory: DocumentationInventoryResult {
            candidates: records.iter().map(|r| r.candidate.clone()).collect(),
            claims: Vec::new(),
            evidence: Vec::new(),
            links: Vec::new(),
            assessments: Vec::new(),
            conflicting_evidence_ids: Vec::new(),
            task_counts: TaskCounts {
                planned: selected.len().div_ceil(DOCUMENTATION_BATCH_SIZE) as u64,
                completed: 0,
                successful: 0,
                failed: 0,
            },
            http: Default::default(),
            complete: false,
            suppression_reasons: Vec::new(),
        },
        accounting: StageAccounting::default(),
        batches: Vec::new(),
    };
    let mut fatal = None;
    for indexes in selected.chunks(DOCUMENTATION_BATCH_SIZE) {
        if options.cancel.is_cancelled() {
            break;
        }
        let batch: Vec<_> = indexes.iter().map(|i| &records[*i]).collect();
        let identities: Vec<_> = batch
            .iter()
            .map(|r| (&r.candidate.candidate_id, &r.candidate.digest))
            .collect();
        let mut progress = InventoryBatch {
            task_id: json_sha256(&("documentation-batch-v1", options.model, identities)),
            candidate_ids: batch
                .iter()
                .map(|r| r.candidate.candidate_id.clone())
                .collect(),
            failed: true,
            accounting: StageAccounting::default(),
        };
        let mut failure = None;
        let prompt = render(&batch);
        let mut parsed = Err("inventory batch failed");
        let mut execution_failed = false;
        for phase in 0..2 {
            if options.cancel.is_cancelled() {
                break;
            }
            let attempt_prompt = if phase == 0 {
                prompt.clone()
            } else {
                let error = validation_error(&parsed);
                DOCUMENTATION_INVENTORY_RETRY
                    .replacen("{{validation_error}}", &error, 1)
                    .replacen(
                        "{{candidate_ids}}",
                        &serde_json::to_string(&progress.candidate_ids)
                            .expect("JSON candidate IDs"),
                        1,
                    )
                    .replacen("{{inventory_prompt}}", &prompt, 1)
            };
            match runner
                .run(RunOptions {
                    model: options.model,
                    agent: "verifier",
                    prompt: &attempt_prompt,
                    max_turns: options.max_turns,
                    tool_budget: options.tool_budget,
                    timeout: options.timeout,
                    finalize_on_limit: false,
                    transport_retries: options.transport_retries,
                    write_scope: None,
                    cache_key: None,
                    telemetry: options.telemetry,
                    variant: options.variant,
                    cancel: options.cancel,
                })
                .await
            {
                Ok(result) => {
                    output.accounting.record(&result.meta, false);
                    progress.accounting.record(&result.meta, false);
                    if options.cancel.is_cancelled() || result.meta.limit.is_some() {
                        execution_failed = true;
                        break;
                    }
                    let next = parse(
                        &result.text,
                        &batch,
                        &packages,
                        options.approved_packages,
                        review,
                    );
                    failure =
                        validation_code(&next).map(|code| InventoryBatchFailure::Validation {
                            code,
                            phase: if phase == 0 { "initial" } else { "repair" },
                        });
                    if phase == 0 {
                        parsed = next;
                    } else if let Ok(mut repaired) = next {
                        if let Ok(original) = parsed {
                            for (repair, original) in repaired.iter_mut().zip(original) {
                                if repair.invalid && !original.invalid {
                                    *repair = original;
                                }
                            }
                        }
                        parsed = Ok(repaired);
                    }
                    if validation_error(&parsed).is_empty() {
                        break;
                    }
                }
                Err(error) => {
                    execution_failed = true;
                    failure = Some(InventoryBatchFailure::Run(task_run_failure(
                        "documentation",
                        &progress.task_id,
                        options.model,
                        &error.kind,
                        options.cancel.is_cancelled(),
                    )));
                    output.accounting.record(&error.meta, true);
                    progress.accounting.record(&error.meta, true);
                    add_reason(
                        &mut output.inventory,
                        if options.cancel.is_cancelled() {
                            "inventory aborted"
                        } else {
                            "inventory batch failed"
                        },
                    );
                    if error.kind.is_terminal()
                        && (!options.cancel.is_cancelled() || !error.kind.is_aborted())
                    {
                        fatal = Some(error);
                    }
                    break;
                }
            }
        }
        if progress.accounting.attempt_costs.is_empty() {
            break;
        }
        progress.failed = execution_failed
            || options.cancel.is_cancelled()
            || !validation_error(&parsed).is_empty();
        if (execution_failed || options.cancel.is_cancelled())
            && matches!(failure, Some(InventoryBatchFailure::Validation { .. }))
        {
            failure = None;
        }
        match parsed {
            Ok(parsed) => {
                for (&index, item) in indexes.iter().zip(parsed) {
                    if records[index].attributed {
                        output
                            .lookup
                            .insert(item.record.group_id.clone(), item.lookup);
                    }
                    output.inventory.candidates[index] = item.record;
                }
            }
            Err(reason) => {
                for &index in indexes {
                    output.inventory.candidates[index].suppression_reason = Some(reason.into());
                }
            }
        }
        output.inventory.task_counts.completed += 1;
        if progress.failed {
            output.inventory.task_counts.failed += 1;
        } else {
            output.inventory.task_counts.successful += 1;
        }
        record_failure(if progress.failed { failure } else { None });
        output.batches.push(progress);
        if fatal.is_some() || options.cancel.is_cancelled() {
            break;
        }
    }

    if options.cancel.is_cancelled() || fatal.is_some() {
        let reason = if options.cancel.is_cancelled() {
            "inventory aborted"
        } else {
            "inventory batch failed"
        };
        add_reason(&mut output.inventory, reason);
        for candidate in &mut output.inventory.candidates {
            if !candidate.complete && candidate.suppression_reason.is_none() {
                candidate.suppression_reason = Some(reason.into());
            }
        }
    }
    output.inventory.claims = output
        .inventory
        .candidates
        .iter()
        .flat_map(|c| c.claims.iter().cloned())
        .collect();
    if let Some(error) = fatal {
        collect_reasons(&mut output.inventory);
        return Err(InventoryFailure {
            partial: Box::new(output),
            cause: error,
        });
    }
    let tasks: HashMap<_, _> = records
        .iter()
        .map(|r| (r.candidate.candidate_id.as_str(), r.tasks.as_slice()))
        .collect();
    super::retrieve_scoped(
        &mut output.inventory,
        options.provider,
        &packages,
        Some((&tasks, options.cancel)),
    )
    .await;
    output.inventory.complete = !options.cancel.is_cancelled()
        && output.inventory.task_counts.failed == 0
        && output.inventory.task_counts.completed == output.inventory.task_counts.planned
        && output.inventory.candidates.iter().all(|c| c.complete);
    collect_reasons(&mut output.inventory);
    Ok(output)
}

fn add_reason(inventory: &mut DocumentationInventoryResult, reason: &str) {
    if !inventory.suppression_reasons.iter().any(|r| r == reason) {
        inventory.suppression_reasons.push(reason.into());
    }
}

fn collect_reasons(inventory: &mut DocumentationInventoryResult) {
    let reasons: Vec<_> = inventory
        .candidates
        .iter()
        .filter_map(|c| {
            c.suppression_diagnostic_reason
                .as_ref()
                .or(c.suppression_reason.as_ref())
        })
        .cloned()
        .collect();
    for reason in reasons {
        add_reason(inventory, &reason);
    }
}

fn render(batch: &[&Record]) -> String {
    let rows: Vec<_> = batch.iter().map(|record| {
        let c = &record.candidate;
        json!({ "candidate_id": c.candidate_id, "digest": c.digest, "task_ids": record.tasks,
            "title": c.finding.title, "body": c.finding.body, "suggestion": c.finding.suggestion.as_deref().unwrap_or_default(),
            "reason": c.finding.verifier_reason.as_deref().unwrap_or_default() })
    }).collect();
    DOCUMENTATION_INVENTORY.replacen(
        "{{candidates_json}}",
        &serde_json::to_string(&rows).expect("JSON inventory projection"),
        1,
    )
}

struct Parsed {
    lookup: Lookup,
    record: Candidate,
    invalid: bool,
}
type BatchReply = Result<Vec<Parsed>, &'static str>;

fn validation_code(reply: &BatchReply) -> Option<&'static str> {
    let reason = match reply {
        Err(reason) => *reason,
        Ok(rows) => rows
            .iter()
            .find(|row| row.invalid)?
            .record
            .suppression_reason
            .as_deref()?,
    };
    Some(match reason {
        "inventory malformed invalid_json" => "invalid_json",
        "inventory malformed not_array_or_length" => "invalid_shape_or_count",
        "inventory malformed candidate_ids" => "invalid_candidate_ids",
        "invalid inventory candidate schema" => "invalid_candidate_schema",
        "unknown candidate has claims" | "repository-only candidate has claims" => {
            "unexpected_claims"
        }
        "invalid inventory claim schema" => "invalid_claim_schema",
        "duplicate inventory claim" => "duplicate_claim",
        _ => return None,
    })
}

fn validation_error(reply: &BatchReply) -> String {
    match reply {
        Err(reason) => (*reason).into(),
        Ok(items) => items
            .iter()
            .filter(|p| p.invalid)
            .map(|p| {
                format!(
                    "{}: {}",
                    p.record.candidate_id,
                    p.record.suppression_reason.as_deref().unwrap_or_default()
                )
            })
            .collect::<Vec<_>>()
            .join("; "),
    }
}

fn parse(
    text: &str,
    batch: &[&Record],
    packages: &PackageInventory,
    approved: &HashSet<String>,
    review: Option<Lookup>,
) -> BatchReply {
    let value: Value = serde_json::from_str(
        extract_fenced_json(text, false, true)
            .unwrap_or(text)
            .trim_matches(js_whitespace),
    )
    .map_err(|_| "inventory malformed invalid_json")?;
    let rows = value
        .as_array()
        .filter(|rows| rows.len() == batch.len())
        .ok_or("inventory malformed not_array_or_length")?;
    let mut by_id = HashMap::new();
    for row in rows {
        let id = row
            .get("candidate_id")
            .and_then(Value::as_str)
            .filter(|id| batch.iter().any(|r| &r.candidate.candidate_id == id))
            .ok_or("inventory malformed candidate_ids")?;
        if by_id.insert(id, row).is_some() {
            return Err("inventory malformed candidate_ids");
        }
    }
    Ok(batch
        .iter()
        .map(|r| {
            classify(
                &r.candidate,
                by_id[r.candidate.candidate_id.as_str()],
                packages,
                approved,
                review,
            )
        })
        .collect())
}

fn classify(
    base: &Candidate,
    row: &Value,
    packages: &PackageInventory,
    approved: &HashSet<String>,
    review: Option<Lookup>,
) -> Parsed {
    let fallback = Lookup::classification_failure(review);
    let unknown = |reason: &str, invalid, unapproved: bool, lookup| {
        let mut record = base.clone();
        record.suppression_reason = Some(reason.into());
        record.suppression_diagnostic_reason = unapproved.then(|| "package not approved".into());
        Parsed {
            record,
            invalid,
            lookup,
        }
    };
    let invalid = |reason| unknown(reason, true, false, fallback);
    let Some(claims) = row["claims"].as_array() else {
        return invalid("invalid inventory candidate schema");
    };
    let mut record = base.clone();
    let mut lookup = Lookup::Check;
    match row["classification"].as_str() {
        Some("unknown") if claims.is_empty() => {
            return unknown("model classified candidate unknown", false, false, fallback);
        }
        Some("unknown") => return invalid("unknown candidate has claims"),
        Some("repository_only") if claims.is_empty() => record.kind = Kind::RepositoryOnly,
        Some("repository_only") => {
            return invalid("repository-only candidate has claims");
        }
        Some("external") if (1..=MAX_CLAIMS).contains(&claims.len()) => {
            let Some(spans) = claims
                .iter()
                .map(|raw| span(raw, &record.finding))
                .collect::<Option<Vec<_>>>()
            else {
                return invalid("invalid inventory claim schema");
            };
            let mut ids = HashSet::new();
            let mut unresolved = None;
            let mut unapproved = false;
            for span in spans {
                let claim_id = documentation_claim_id(&record.group_id, &span);
                if !ids.insert(claim_id.clone()) {
                    return invalid("duplicate inventory claim");
                }
                if packages
                    .resolve(&span.library, Some(&span.version))
                    .is_none()
                {
                    unresolved.get_or_insert(if span.version.is_empty() {
                        "package version ambiguous"
                    } else {
                        "package version unresolved"
                    });
                    if !approved.contains(&span.library) {
                        unapproved = true;
                        lookup = Lookup::UnapprovedPackage;
                    } else if packages.status == super::InventoryStatus::Unavailable {
                        lookup = Lookup::UnsupportedLockfile;
                    } else if review == Some(Lookup::Check) {
                        return unknown("unresolved version", false, false, Lookup::InvalidVersion);
                    }
                    continue;
                };
                record.claims.push(DocumentationClaimRecord {
                    claim_id,
                    candidate_id: record.candidate_id.clone(),
                    assertion: span.assertion.clone(),
                    span,
                    package: Some(json!({})),
                    retrieval: Some(
                        json!({ "outcome": "unresolved", "reason": "pending retrieval" }),
                    ),
                    resolved_version: None,
                });
            }
            if let Some(global) = review.filter(|s| s.unavailable()) {
                return unknown("lookup unavailable", false, unapproved, global);
            }
            if let Some(reason) = unresolved
                && (review.is_none() || record.claims.is_empty())
            {
                return unknown(reason, false, unapproved, lookup);
            }
            // Only resolved spans are passed to the unchanged lookup and evidence gates.
            record.kind = Kind::External;
        }
        _ => return invalid("invalid inventory candidate schema"),
    }
    record.complete = true;
    Parsed {
        record,
        invalid: false,
        lookup,
    }
}

fn span(raw: &Value, finding: &Finding) -> Option<DocumentationSpan> {
    let field = raw.get("field")?.as_str()?;
    let source = match field {
        "title" => &finding.title,
        "body" => &finding.body,
        "suggestion" => finding.suggestion.as_deref()?,
        "reason" => finding.verifier_reason.as_deref()?,
        _ => return None,
    };
    let index = |key| {
        raw.get(key)?
            .as_f64()
            .filter(|n| (0.0..=12_000.0).contains(n) && n.fract() == 0.0)
            .map(|n| n as usize)
    };
    let start = index("start")?;
    let end = index("end")?;
    let assertion = raw.get("assertion")?.as_str()?;
    let library = raw.get("library")?.as_str()?;
    let api = raw.get("api")?.as_str()?;
    let version = match raw.get("version") {
        None => "",
        Some(v) => v.as_str()?,
    };
    if end <= start
        || end - start > 500
        || end > source.encode_utf16().count()
        || !source
            .encode_utf16()
            .skip(start)
            .take(end - start)
            .eq(assertion.encode_utf16())
        || library.is_empty()
        || library.encode_utf16().count() > 100
        || api.is_empty()
        || api.encode_utf16().count() > 160
        || version.encode_utf16().count() > 64
    {
        return None;
    }
    Some(DocumentationSpan {
        field: field.into(),
        start,
        end,
        assertion: assertion.into(),
        library: library.into(),
        api: api.into(),
        version: version.into(),
    })
}
