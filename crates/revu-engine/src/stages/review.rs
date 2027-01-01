//! Review routing, response validation, and bounded execution.

use super::{
    accounting::add_usage, custom_agent_tasks::plan_custom_agent_tasks, filter::kind_name,
};
use crate::{
    cli::local_repo::safe_repo_key,
    context::qmd::QmdInclusion,
    input::{
        chunk::Treatment,
        docs_contract::{DOCS_CONTRACT_CHUNK_PREFIX, DocsContract, docs_contract_owns},
        docs_drift::ChunkDocumentation,
        git::{Git, GitError, git_options},
        reviewed_source::{CheckoutSource, read_checkout_source},
    },
    rules::{config::PathGlob, custom_agents::ResolvedCustomAgent},
    runner::{
        contracts::{RunLimit, RunUsage},
        http::TransportError,
    },
};
use crate::{
    diff::parse::safe_source_path,
    input::{
        chunk::{self, ChunkWork},
        pack,
    },
    runner::{
        contracts::{RunError, RunFailure, RunMeta, RunOptions, Runner},
        json_fence::{JsonFenceError, extract_fenced_json, extract_json},
    },
    stages::prompts,
};
use revu_core::{
    control::js_whitespace,
    input::repo_identity::repo_key,
    provenance::{MAX_PROVENANCE_LOCATION_RANGES, is_safe_repo_relative_path},
    state::{FingerprintInput, finding_fingerprint, normalize_repo},
    types::{
        AttemptOutcome, AttemptPurpose, Effort, FindingKind, FindingSource, Learning, LineRange,
        ReviewInput, ReviewTestsPolicy, ReviewerAttemptProvenance, ReviewerInstanceStats,
        ReviewerTaskKind, ReviewerTaskLocation, ReviewerTaskProvenance, SeenIn, Severity,
        TaskCounts, Verdict,
    },
};
use serde_json::Value;
use std::{
    borrow::Cow,
    future::{Future, poll_fn},
    path::Path,
    pin::Pin,
    task::Poll,
};
use std::{sync::LazyLock, time::Duration};
use tokio_util::sync::CancellationToken;

static FINDING_ID: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(r"(?i)^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$")
        .unwrap()
});
static UUID_REFERENCE: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(r"(?i)^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
        .unwrap()
});
const LENSES: [&str; 8] = [
    "contracts",
    "lifecycle",
    "error flow",
    "placeholders/drift",
    "persistence",
    "concurrency/ordering",
    "inputs and boundaries",
    "security",
];

#[derive(Clone, Copy, Debug, thiserror::Error)]
pub enum ReviewFormatError {
    #[error("expected exactly one correctness lenses wrapper")]
    Wrapper,
    #[error("invalid correctness lens lines")]
    Lenses,
    #[error("correctness lens id must match a finding id")]
    LensId,
    #[error(transparent)]
    Framing(#[from] JsonFenceError),
    #[error("malformed JSON at line {line}, column {column}")]
    Json { line: usize, column: usize },
    #[error("expected JSON array")]
    Array,
    #[error("finding[{0}]: expected object")]
    Row(usize),
    #[error("finding[{index}].{field}: {requirement} {expected}")]
    FieldType {
        index: usize,
        field: &'static str,
        requirement: &'static str,
        expected: &'static str,
    },
    #[error("finding[{index}].{field}: {constraint}")]
    Field {
        index: usize,
        field: &'static str,
        constraint: &'static str,
    },
    #[error("finding[{index}].source: must match reviewer source {source_name}")]
    SourceMismatch {
        index: usize,
        source_name: &'static str,
    },
}

pub fn parse_findings(
    text: &str,
    source: FindingSource,
    allow_missing_ids: bool,
    security_lens: bool,
) -> Result<Vec<Finding>, ReviewFormatError> {
    let parse = |value| parse_review_array(value, source, allow_missing_ids, security_lens);
    let plain = |value| parse(value).map(|(findings, _)| findings);
    if source != FindingSource::Correctness {
        return plain(extract_json(text)?);
    }
    let mut replaced_ids = None;
    let wrapped = (|| {
        let (payload, lists) = correctness_payload(text, security_lens)?;
        let (findings, replaced) = parse(extract_json(payload)?)?;
        replaced_ids = replaced;
        for list in lists {
            validate_lens_list(list, &findings, replaced_ids.as_ref())?;
        }
        Ok(findings)
    })();
    match wrapped {
        Err(error) if !security_lens && replaced_ids.is_none() => {
            extract_fenced_json(text, false, false).map_or(Err(error), plain)
        }
        other => other,
    }
}

fn correctness_payload(text: &str, security: bool) -> Result<(&str, Vec<&str>), ReviewFormatError> {
    let text = text.trim_start_matches(revu_core::control::js_whitespace);
    let mut rows = text.split_inclusive('\n');
    if rows.next().map(|row| row.trim_end_matches(['\r', '\n'])) != Some("<!-- lenses -->") {
        return Err(ReviewFormatError::Wrapper);
    }
    let mut seen = BTreeSet::new();
    let mut lists = Vec::new();
    let lenses = &LENSES[..if security { 8 } else { 7 }];
    for _ in lenses {
        let row = rows
            .next()
            .ok_or(ReviewFormatError::Wrapper)?
            .trim_end_matches(['\r', '\n']);
        let (name, list) = row
            .split_once(": checked, ")
            .ok_or(ReviewFormatError::Lenses)?;
        if !lenses.contains(&name) || !seen.insert(name) {
            return Err(ReviewFormatError::Lenses);
        }
        if list != "none" {
            lists.push(list);
        }
    }
    let close = rows.next().ok_or(ReviewFormatError::Wrapper)?;
    const MARKER: &str = "<!-- /lenses -->";
    if !close.starts_with(MARKER) {
        return Err(ReviewFormatError::Wrapper);
    }
    let consumed = close.as_ptr() as usize - text.as_ptr() as usize + MARKER.len();
    Ok((&text[consumed..], lists))
}

fn validate_lens_list(
    list: &str,
    findings: &[Finding],
    replaced_ids: Option<&BTreeSet<String>>,
) -> Result<(), ReviewFormatError> {
    let mut parts = list.split(',').peekable();
    let mut first = true;
    while let Some(mut id) = parts.next() {
        if !first {
            id = id.strip_prefix(' ').unwrap_or(id);
        }
        if parts.peek().is_some() {
            id = id.strip_suffix(' ').unwrap_or(id);
        }
        first = false;
        if replaced_ids.is_some_and(|ids| ids.contains(&id.to_ascii_lowercase())) {
            continue;
        }
        if !FINDING_ID.is_match(id) {
            if replaced_ids.is_none() || UUID_REFERENCE.is_match(id.trim()) {
                return Err(ReviewFormatError::Lenses);
            }
        } else if !findings.iter().any(|f| f.id.eq_ignore_ascii_case(id)) {
            return Err(ReviewFormatError::LensId);
        }
    }
    Ok(())
}

fn parse_review_array(
    value: &str,
    source: FindingSource,
    allow_missing_ids: bool,
    security_lens: bool,
) -> Result<(Vec<Finding>, Option<BTreeSet<String>>), ReviewFormatError> {
    let value: Value = serde_json::from_str(value).map_err(|error| ReviewFormatError::Json {
        line: error.line(),
        column: error.column(),
    })?;
    let Value::Array(rows) = value else {
        return Err(ReviewFormatError::Array);
    };
    // Some (even with no UUIDs) records a present malformed id.
    let mut replaced_ids = None;
    let findings = rows
        .into_iter()
        .enumerate()
        .map(|(index, mut row)| {
            // An id only names a finding within the run, so a malformed one is
            // replaced instead of rejecting every finding in the response.
            let replace_id = row.as_object().is_some_and(|row| match row.get("id") {
                None => allow_missing_ids,
                Some(id) => !id.as_str().is_some_and(|id| FINDING_ID.is_match(id)),
            });
            if replace_id {
                if let Some(id) = row.get("id") {
                    let originals = replaced_ids.get_or_insert_with(BTreeSet::new);
                    if let Some(id) = id.as_str().filter(|id| UUID_REFERENCE.is_match(id)) {
                        originals.insert(id.to_ascii_lowercase());
                    }
                }
                let digest = chunk::sha256(json!([row, index]).to_string());
                row["id"] = Value::String(format!(
                    "{}-{}-4{}-8{}-{}",
                    &digest[..8],
                    &digest[8..12],
                    &digest[13..16],
                    &digest[17..20],
                    &digest[20..32]
                ));
            }
            let Value::Object(fields) = row else {
                return Err(ReviewFormatError::Row(index));
            };
            let finding = decode_review_finding(fields, index)?;
            let invalid = |field, constraint| ReviewFormatError::Field {
                index,
                field,
                constraint,
            };
            if !safe_source_path(&finding.file) {
                return Err(invalid("file", "file must be repo-relative"));
            }
            if finding.line == 0 {
                return Err(invalid("line", "expected positive integer"));
            }
            if finding.end_line.is_some_and(|end| end < finding.line) {
                return Err(invalid("end_line", "must be >= line"));
            }
            if finding.title.is_empty() {
                return Err(invalid("title", "expected non-empty string"));
            }
            if finding.body.is_empty() {
                return Err(invalid("body", "expected non-empty string"));
            }
            if !(0.0..=1.0).contains(&finding.confidence) {
                return Err(invalid("confidence", "expected number in 0..=1"));
            }
            if let Some(seen) = &finding.seen_in {
                if seen.count == 0 {
                    return Err(invalid("seen_in.count", "expected positive integer"));
                }
                if seen.total == 0 {
                    return Err(invalid("seen_in.total", "expected positive integer"));
                }
            }
            if finding.source != source {
                return Err(ReviewFormatError::SourceMismatch {
                    index,
                    source_name: match source {
                        FindingSource::Static => "static",
                        FindingSource::Risk => "risk",
                        _ => role_instructions(source).0,
                    },
                });
            }
            if source == FindingSource::Correctness
                && !security_lens
                && finding.kind == FindingKind::Security
            {
                return Err(invalid("kind", "security kind requires the security lens"));
            }
            if source == FindingSource::Maintainability {
                if finding.severity < Severity::Medium {
                    return Err(invalid(
                        "severity",
                        "maintainability requires medium or low severity",
                    ));
                }
                if finding.kind != FindingKind::Bug {
                    return Err(invalid("kind", "maintainability requires bug kind"));
                }
                if finding.rule_id.is_some() {
                    return Err(invalid("rule_id", "maintainability forbids rule_id"));
                }
            }
            Ok(finding)
        })
        .collect::<Result<Vec<_>, _>>()?;
    Ok((findings, replaced_ids))
}

// Decode only known fields so the diagnostic never includes serde's untrusted
// value/variant text. Keep the optional-field exceptions from the wire parser.
fn decode_review_finding(
    mut fields: serde_json::Map<String, Value>,
    index: usize,
) -> Result<Finding, ReviewFormatError> {
    fn required<T: serde::de::DeserializeOwned>(
        value: Option<Value>,
        index: usize,
        field: &'static str,
        expected: &'static str,
    ) -> Result<T, ReviewFormatError> {
        let error = |requirement| ReviewFormatError::FieldType {
            index,
            field,
            requirement,
            expected,
        };
        serde_json::from_value(value.ok_or_else(|| error("required"))?)
            .map_err(|_| error("expected"))
    }
    fn optional<T: serde::de::DeserializeOwned>(
        value: Option<Value>,
        index: usize,
        field: &'static str,
        expected: &'static str,
    ) -> Result<Option<T>, ReviewFormatError> {
        value
            .map(|value| required(Some(value), index, field, expected))
            .transpose()
    }

    Ok(Finding {
        id: required(fields.remove("id"), index, "id", "UUIDv4")?,
        source: required(
            fields.remove("source"),
            index,
            "source",
            "static, risk, correctness, guidelines, security or maintainability",
        )?,
        kind: required(
            fields.remove("kind"),
            index,
            "kind",
            "bug, rule-violation, test-gap, security or lint",
        )?,
        severity: required(
            fields.remove("severity"),
            index,
            "severity",
            "critical, high, medium or low",
        )?,
        file: required(fields.remove("file"), index, "file", "string")?,
        line: required(fields.remove("line"), index, "line", "positive integer")?,
        end_line: optional(
            fields.remove("end_line"),
            index,
            "end_line",
            "positive integer",
        )?,
        rule_id: optional(fields.remove("rule_id"), index, "rule_id", "string")?,
        title: required(fields.remove("title"), index, "title", "non-empty string")?,
        body: required(fields.remove("body"), index, "body", "non-empty string")?,
        suggestion: optional(fields.remove("suggestion"), index, "suggestion", "string")?,
        suggestion_base: fields
            .remove("suggestion_base")
            .and_then(|value| match value {
                Value::String(text) => Some(text),
                _ => None,
            }),
        // Neutral confidence loses duplicate tie-breaks to typical stated scores.
        confidence: optional(
            fields.remove("confidence"),
            index,
            "confidence",
            "number in 0..=1",
        )?
        .unwrap_or(0.5),
        verdict: optional(
            fields.remove("verdict"),
            index,
            "verdict",
            "real, false, unsure or n/a",
        )?
        .unwrap_or(Verdict::NA),
        fingerprint: optional(fields.remove("fingerprint"), index, "fingerprint", "string")?,
        seen_in: fields
            .remove("seen_in")
            .map(|value| {
                let Value::Object(mut seen) = value else {
                    return Err(ReviewFormatError::Field {
                        index,
                        field: "seen_in",
                        constraint: "expected object with count and total",
                    });
                };
                Ok(SeenIn {
                    count: required(
                        seen.remove("count"),
                        index,
                        "seen_in.count",
                        "positive integer",
                    )?,
                    total: required(
                        seen.remove("total"),
                        index,
                        "seen_in.total",
                        "positive integer",
                    )?,
                })
            })
            .transpose()?,
        custom_agent_name: None,
        verifier_reason: None,
    })
}

pub(crate) fn task_projection(
    chunk: &chunk::ReviewChunk,
) -> Option<(&str, Vec<chunk::ProjectedDiffRow<'_>>)> {
    // The projection's rows borrow the complete chunk hunk slice. Chunks with
    // target work are built for a single file; reject inconsistent host input.
    let (file, ranges, eligible, end) = match &chunk.work {
        ChunkWork::Ordinary { .. } => return None,
        ChunkWork::Body {
            file,
            ranges,
            owned_added,
            file_end,
            ..
        } => (file, ranges.clone(), owned_added.clone(), *file_end),
        ChunkWork::FileLevel { file, file_end, .. } => {
            let eligible = chunk
                .input
                .hunks
                .iter()
                .filter(|h| &h.file == file)
                .flat_map(|h| {
                    h.added_lines.iter().map(|&line| LineRange {
                        start: line,
                        end: line,
                    })
                })
                .collect();
            (
                file,
                vec![LineRange {
                    start: 1,
                    end: *file_end,
                }],
                eligible,
                *file_end,
            )
        }
    };
    let rows = if chunk.input.hunks.iter().all(|h| &h.file == file) {
        chunk::project_owned_rows(&chunk.input.hunks, &ranges, &eligible, Some(end))
    } else {
        Vec::new()
    };
    Some((file, rows))
}

pub fn task_owns_finding(chunk: &chunk::ReviewChunk, finding: &Finding) -> bool {
    safe_source_path(&finding.file)
        && task_projection(chunk).is_none_or(|(file, rows)| {
            finding.file == file
                && chunk::is_reportable_span(
                    &rows,
                    finding.line,
                    finding.end_line.unwrap_or(finding.line),
                )
        })
}

pub fn cache_affinity_key(run_id: &str, model: Option<&str>, variant: Option<&str>) -> String {
    chunk::sha256(format!(
        "revu-cache-affinity\0v1\0{run_id}\0{}\0{}",
        model.unwrap_or(""),
        variant.unwrap_or("")
    ))[..32]
        .to_owned()
}

pub fn review_task_id(
    chunk: &chunk::ReviewChunk,
    role: &str,
    model: &str,
    variant: &str,
    sample: usize,
    custom: Option<&str>,
    security_lens: bool,
) -> String {
    let kind = match chunk.work {
        ChunkWork::Ordinary { .. } => "ordinary",
        ChunkWork::Body { .. } => "body",
        ChunkWork::FileLevel { .. } => "file-level",
    };
    let base = chunk::sha256(
        [
            kind,
            chunk.work.semantic_id(),
            role,
            model,
            variant,
            &sample.to_string(),
        ]
        .join("\0"),
    );
    if let Some(identity) = custom {
        chunk::sha256(["custom-agent-task-v1", &base, identity].join("\0"))
    } else if security_lens {
        chunk::sha256(["security-lens-task-v1", &base].join("\0"))
    } else {
        base
    }
}

pub struct ReviewExecution<'a> {
    pub chunk: &'a chunk::ReviewChunk,
    pub source: FindingSource,
    pub model: &'a str,
    pub variant: Option<&'a str>,
    pub timeout: Duration,
    pub max_turns: Option<usize>,
    pub tool_budget: Option<usize>,
    pub cache_key: Option<&'a str>,
    pub allow_missing_ids: bool,
    pub security_lens: bool,
    pub cancel: &'a CancellationToken,
    pub on_output: Option<&'a ReviewResponseObserver<'a>>,
}

pub type ReviewResponseObserver<'a> = dyn Fn(&str, Option<usize>) + 'a;

#[derive(Debug)]
pub enum ReviewAttemptOutcome {
    Accepted,
    InvalidResponse,
    Failed(RunError),
    Interrupted(Option<RunError>),
}

#[derive(Debug)]
pub struct ReviewAttempt {
    pub ordinal: usize,
    pub outcome: ReviewAttemptOutcome,
    pub meta: RunMeta,
}

#[derive(Debug, Default)]
pub struct ReviewExecutionResult {
    pub findings: Vec<Finding>,
    pub attempts: Vec<ReviewAttempt>,
    pub complete: bool,
    pub cancelled: bool,
    pub diagnostic: Option<String>,
    rendered_memory: crate::state::memory_diagnostics::SourceCounts,
}

impl ReviewExecutionResult {
    fn record_failure(&mut self, ordinal: usize, error: RunFailure, cancel: &CancellationToken) {
        let aborted = error.kind.is_aborted();
        self.cancelled = aborted || (cancel.is_cancelled() && !error.kind.is_terminal());
        self.diagnostic = Some(pack::bounded(&error.kind.to_string(), 800));
        self.attempts.push(ReviewAttempt {
            ordinal,
            outcome: if self.cancelled && !aborted {
                ReviewAttemptOutcome::Interrupted(Some(error.kind))
            } else {
                ReviewAttemptOutcome::Failed(error.kind)
            },
            meta: *error.meta,
        });
    }
}

impl crate::state::memory_diagnostics::ReviewerMemoryCounts {
    fn record_initial(
        &mut self,
        attempt: &ReviewAttempt,
        rendered: crate::state::memory_diagnostics::SourceCounts,
    ) {
        let failure = match &attempt.outcome {
            ReviewAttemptOutcome::Accepted
            | ReviewAttemptOutcome::InvalidResponse
            | ReviewAttemptOutcome::Interrupted(None) => None,
            ReviewAttemptOutcome::Failed(error)
            | ReviewAttemptOutcome::Interrupted(Some(error)) => Some(error),
        };
        let meta = &attempt.meta;
        if failure.is_none()
            || meta.steps > 0
            || meta.first_step_usage.is_some()
            || matches!(
                failure,
                // These protocol errors are produced while decoding a received response.
                Some(
                    RunError::CodexExhausted(_)
                        | RunError::Transport(
                            TransportError::Http { .. }
                                | TransportError::Redirect
                                | TransportError::Protocol(
                                    "malformed chat completion response"
                                | "malformed Anthropic message response"
                                | "incomplete Anthropic message response"
                                | "response body exceeds 8 MiB"
                                // `run_error` maps only Codex response failures to these.
                                | "Codex response incomplete"
                                | "Codex request protocol"
                                | "Codex request policy"
                                | "Codex request size"
                                | "Codex request rate_limit"
                                | "Codex request provider_transient"
                                )
                        )
                )
            )
        {
            self.fresh_submissions.add(1);
            self.rendered_hits.merge(rendered);
        } else if !matches!(
            failure,
            Some(
                RunError::Authority
                    | RunError::Policy(_)
                    | RunError::SubscriptionAdmission(_)
                    | RunError::Transport(
                        TransportError::Authentication
                            | TransportError::Endpoint
                            | TransportError::Proxy
                    )
            )
        ) {
            // A timeout/abort/transport error without a receipt can happen before
            // or after submission; neither treat it as sent nor as measured zero.
            self.uncertain_submissions.add(1);
        }
    }
}

#[cfg(test)]
mod memory_submission_tests {
    use super::*;
    use crate::state::memory_diagnostics::{ReviewerMemoryCounts, SourceCounts};

    #[test]
    fn initial_memory_submission_requires_dispatch_evidence() {
        let mut memory = ReviewerMemoryCounts::default();
        let mut rendered = SourceCounts::default();
        rendered.review.add(2);
        let mut attempt = ReviewAttempt {
            ordinal: 1,
            outcome: ReviewAttemptOutcome::Failed(RunError::Authority),
            meta: RunMeta::default(),
        };
        memory.record_initial(&attempt, rendered);
        assert_eq!(memory, ReviewerMemoryCounts::default());
        attempt.outcome =
            ReviewAttemptOutcome::Failed(RunError::Transport(TransportError::Timeout));
        memory.record_initial(&attempt, rendered);
        assert_eq!(u32::from(memory.uncertain_submissions), 1);
        assert_eq!(memory.rendered_hits, SourceCounts::default());
        attempt.outcome = ReviewAttemptOutcome::InvalidResponse;
        memory.record_initial(&attempt, rendered);
        assert_eq!(u32::from(memory.fresh_submissions), 1);
        assert_eq!(memory.rendered_hits, rendered);
    }

    #[test]
    fn only_known_post_response_protocol_error_proves_dispatch() {
        let mut rendered = SourceCounts::default();
        rendered.review.add(1);
        for (message, submitted) in [
            ("malformed chat completion response", true),
            ("incomplete Anthropic message response", true),
            ("Codex response incomplete", true),
            ("Codex session unavailable", false),
            ("other protocol error", false),
        ] {
            let mut memory = ReviewerMemoryCounts::default();
            let attempt = ReviewAttempt {
                ordinal: 1,
                outcome: ReviewAttemptOutcome::Failed(RunError::Transport(
                    TransportError::Protocol(message),
                )),
                meta: RunMeta::default(),
            };
            memory.record_initial(&attempt, rendered);
            assert_eq!(u32::from(memory.fresh_submissions), u32::from(submitted));
            assert_eq!(
                u32::from(memory.uncertain_submissions),
                u32::from(!submitted)
            );
            assert_eq!(
                memory.rendered_hits,
                if submitted {
                    rendered
                } else {
                    SourceCounts::default()
                }
            );
        }
    }

    #[test]
    fn codex_exhaustion_confirms_dispatch() {
        use crate::runner::codex_admission::Classification;

        let mut memory = ReviewerMemoryCounts::default();
        let mut rendered = SourceCounts::default();
        rendered.review.add(1);
        let attempt = ReviewAttempt {
            ordinal: 1,
            outcome: ReviewAttemptOutcome::Failed(RunError::CodexExhausted(Classification::Known)),
            meta: RunMeta::default(),
        };
        memory.record_initial(&attempt, rendered);
        assert_eq!(u32::from(memory.fresh_submissions), 1);
        assert_eq!(u32::from(memory.uncertain_submissions), 0);
        assert_eq!(memory.rendered_hits, rendered);
    }

    #[test]
    fn cancellation_racing_timeout_does_not_prove_dispatch() {
        let mut result = ReviewExecutionResult::default();
        let cancel = CancellationToken::new();
        cancel.cancel();
        result.record_failure(
            1,
            RunFailure {
                kind: RunError::Transport(TransportError::Timeout),
                meta: Box::default(),
            },
            &cancel,
        );
        let [attempt] = result.attempts.as_slice() else {
            panic!("expected one interrupted attempt");
        };
        assert!(result.cancelled);
        assert_eq!(attempt.provenance().outcome, AttemptOutcome::Cancelled);
        let mut rendered = SourceCounts::default();
        rendered.review.add(1);
        let mut memory = ReviewerMemoryCounts::default();
        memory.record_initial(attempt, rendered);
        assert_eq!(u32::from(memory.uncertain_submissions), 1);
        assert_eq!(u32::from(memory.fresh_submissions), 0);
        assert_eq!(memory.rendered_hits, SourceCounts::default());
    }
}

impl ReviewAttempt {
    /// Whether the prompt was sent. Budget, admission and local credential
    /// refusals are recorded as attempts but never reach a model.
    fn dispatched(&self) -> bool {
        // Usage turns uncertain once a request is in flight, which separates it
        // from a cancellation while still waiting for credentials or a lease.
        self.meta.application_prompt.is_some()
            && (self.meta.steps > 0
                || !self.meta.usage_complete
                || !matches!(
                    self.outcome,
                    ReviewAttemptOutcome::Failed(
                        RunError::Aborted
                            | RunError::Authority
                            | RunError::CodexAuth
                            | RunError::CodexRotationSave
                            | RunError::SubscriptionAdmission(_)
                            | RunError::Limit(_)
                            | RunError::Transport(
                                TransportError::Aborted
                                    | TransportError::Authentication
                                    | TransportError::Endpoint
                                    | TransportError::Proxy
                            )
                    )
                ))
    }

    pub fn provenance(&self) -> ReviewerAttemptProvenance {
        let meta = &self.meta;
        let outcome = match self.outcome {
            ReviewAttemptOutcome::Accepted => AttemptOutcome::Success,
            ReviewAttemptOutcome::InvalidResponse => AttemptOutcome::InvalidResponse,
            ReviewAttemptOutcome::Interrupted(_) => AttemptOutcome::Cancelled,
            ReviewAttemptOutcome::Failed(ref error) if error.is_aborted() => {
                AttemptOutcome::Cancelled
            }
            ReviewAttemptOutcome::Failed(
                RunError::Limit(RunLimit::Timeout) | RunError::Transport(TransportError::Timeout),
            ) => AttemptOutcome::Timeout,
            ReviewAttemptOutcome::Failed(_) => AttemptOutcome::Error,
        };
        let measured = !matches!(self.outcome, ReviewAttemptOutcome::Failed(_))
            || meta.steps > 0
            || meta.usage != RunUsage::default()
            || meta.cost_reported.is_some()
            || meta.first_step_usage.is_some();
        ReviewerAttemptProvenance {
            ordinal: self.ordinal as u64,
            purpose: if self.ordinal == 1 {
                AttemptPurpose::Initial
            } else {
                AttemptPurpose::FormatRepair
            },
            outcome,
            usage: measured.then(|| meta.usage.clone()),
            usage_complete: Some(
                measured && meta.usage_complete && outcome != AttemptOutcome::Cancelled,
            ),
            usage_gaps: meta.usage_gaps.clone(),
            usage_detail_complete: meta.usage_details_complete,
            session_id: meta.session_id.clone().map(Some),
            application_prompt: meta.application_prompt.clone(),
            first_step_usage: meta.first_step_usage.clone(),
            tool_evidence: (meta.session_id.is_some() || !meta.evidence.entries().is_empty())
                .then(|| meta.evidence.entries().to_vec()),
            tool_evidence_truncated: meta.evidence.truncated().then_some(true),
            backend: meta.session_id.as_ref().map(|_| "direct".into()),
            endpoint: meta.endpoint.clone(),
            provider: meta.provider.clone(),
            billing: meta.billing,
            fallback_from: meta.fallback_from.clone(),
            cost_reported: meta.cost_reported,
            variant_ignored: meta.variant_ignored,
            effective_effort: None,
            variant_downgraded: None,
        }
    }
}

#[cfg(test)]
#[test]
fn review_attempt_dispatched_excludes_refusals_before_send() {
    let attempt = |outcome, prompt: bool, steps| ReviewAttempt {
        ordinal: 1,
        outcome,
        meta: RunMeta {
            steps,
            application_prompt: prompt.then(|| revu_core::runner::RunInputDigest {
                bytes: 1,
                sha256: String::new(),
            }),
            ..RunMeta::default()
        },
    };
    let failed = ReviewAttemptOutcome::Failed;
    // An admission guard refuses before the runner records a prompt.
    assert!(!attempt(failed(RunError::Authority), false, 0).dispatched());
    let auth = || RunError::Transport(TransportError::Authentication);
    assert!(!attempt(failed(auth()), true, 0).dispatched());
    assert!(attempt(failed(auth()), true, 1).dispatched());
    let timeout = RunError::Transport(TransportError::Timeout);
    assert!(attempt(failed(timeout), true, 0).dispatched());
    let limit = || failed(RunError::Limit(RunLimit::Timeout));
    let mut timed_out = attempt(limit(), true, 0);
    assert!(!timed_out.dispatched());
    timed_out.meta.usage_complete = false;
    assert!(timed_out.dispatched());
    assert!(attempt(limit(), true, 1).dispatched());
    let mut aborted = attempt(failed(RunError::Aborted), true, 0);
    assert!(!aborted.dispatched());
    aborted.meta.usage_complete = false;
    assert!(aborted.dispatched());
    assert!(attempt(ReviewAttemptOutcome::Accepted, true, 1).dispatched());
}

fn role_instructions(source: FindingSource) -> (&'static str, &'static str) {
    match source {
        FindingSource::Correctness => ("correctness", prompts::CORRECTNESS),
        FindingSource::Guidelines => ("guidelines", prompts::GUIDELINES),
        FindingSource::Security => ("security", prompts::SECURITY),
        FindingSource::Maintainability => ("maintainability", prompts::MAINTAINABILITY),
        FindingSource::Static | FindingSource::Risk => ("", ""),
    }
}

pub async fn run_review_task(
    runner: &mut dyn Runner,
    task: ReviewExecution<'_>,
    input_pack: &str,
) -> ReviewExecutionResult {
    let (role, instructions) = role_instructions(task.source);
    let mut result = ReviewExecutionResult::default();
    if role.is_empty() || task.chunk.input.hunks.is_empty() {
        result.complete = true;
        return result;
    }
    let mut prompt = format!(
        "{input_pack}\n\n## Role instructions: {role}\n{}",
        instructions.trim()
    );
    if task.security_lens {
        prompt.push_str(&format!(
            "\n\n## Security lens\n{}",
            prompts::SECURITY_LENS.trim()
        ));
    }
    for ordinal in 1..=2 {
        if task.cancel.is_cancelled() {
            result.cancelled = true;
            break;
        }
        let run = runner
            .run(RunOptions {
                model: task.model,
                agent: "reviewer",
                prompt: &prompt,
                max_turns: task.max_turns,
                tool_budget: task.tool_budget,
                timeout: task.timeout,
                finalize_on_limit: true,
                transport_retries: true,
                telemetry: None,
                write_scope: None,
                cache_key: task.cache_key,
                variant: task.variant,
                cancel: task.cancel,
            })
            .await;
        match run {
            Ok(run) if task.cancel.is_cancelled() => {
                if let Some(observe) = task.on_output {
                    let count = parse_findings(
                        &run.text,
                        task.source,
                        task.allow_missing_ids,
                        task.security_lens,
                    )
                    .ok()
                    .map(|findings| findings.len());
                    observe(&run.text, count);
                }
                result.attempts.push(ReviewAttempt {
                    ordinal,
                    outcome: ReviewAttemptOutcome::Interrupted(None),
                    meta: run.meta,
                });
                result.cancelled = true;
                break;
            }
            Ok(run) => match parse_findings(
                &run.text,
                task.source,
                task.allow_missing_ids,
                task.security_lens,
            ) {
                Ok(mut findings) => {
                    if let Some(observe) = task.on_output {
                        observe(&run.text, Some(findings.len()));
                    }
                    findings.retain(|finding| task_owns_finding(task.chunk, finding));
                    for finding in &mut findings {
                        if task.security_lens
                            && finding.source == FindingSource::Correctness
                            && finding.kind == FindingKind::Security
                        {
                            finding.source = FindingSource::Security;
                        }
                    }
                    result.attempts.push(ReviewAttempt {
                        ordinal,
                        outcome: ReviewAttemptOutcome::Accepted,
                        meta: run.meta,
                    });
                    result.findings = findings;
                    result.complete = true;
                    result.diagnostic = None;
                    break;
                }
                Err(error) => {
                    if let Some(observe) = task.on_output {
                        observe(&run.text, None);
                    }
                    result.attempts.push(ReviewAttempt {
                        ordinal,
                        outcome: ReviewAttemptOutcome::InvalidResponse,
                        meta: run.meta,
                    });
                    result.diagnostic = Some(error.to_string());
                    if ordinal == 1 {
                        prompt.push_str("\n\n");
                        prompt.push_str(&pack::fill_repair_template(
                            prompts::REVIEW_REPAIR,
                            &error.to_string(),
                            &pack::bounded(&run.text, 800),
                        ));
                        if task.source == FindingSource::Correctness {
                            let wrapper = if task.security_lens {
                                "eight-line wrapper and exact eighth line `security: checked, none|finding ids`"
                            } else {
                                "seven-line lenses wrapper"
                            };
                            prompt.push_str(&format!(
                                "\nRestore the required {wrapper} before the JSON fence."
                            ));
                        }
                    }
                }
            },
            Err(error) => {
                result.record_failure(ordinal, error, task.cancel);
                break;
            }
        }
    }
    result
}

use std::collections::{BTreeMap, BTreeSet, VecDeque};

#[derive(Clone, Copy)]
pub struct ReviewConfig<'a> {
    pub reviewer: Reviewer,
    pub model: &'a str,
    pub effort: Option<Effort>,
    pub required: bool,
    pub timeout: Option<Duration>,
    pub max_turns: Option<usize>,
}

pub struct ReviewPlanInput<'a> {
    pub chunks: &'a [chunk::ReviewChunk],
    pub reviewers: &'a [ReviewConfig<'a>],
    pub profile: &'a EffectiveProfile,
    pub routing: &'a ReviewRouting<'a>,
    pub review_tests: ReviewTestsPolicy,
    pub correctness_tests_model: &'a str,
    pub security_lens: bool,
    pub learnings: &'a [Learning],
    pub documentation: Option<&'a BTreeMap<String, ChunkDocumentation>>,
    pub docs_contract: Option<&'a DocsContract>,
    pub custom_agents: &'a [ResolvedCustomAgent],
    pub custom_reviewer: Option<ReviewConfig<'a>>,
    pub decisions: Option<&'a DecisionCoordinator<'a>>,
    pub cancellation: &'a DecisionCancellation,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ReviewSkipReason {
    Gate,
    Tests,
    DocsConfig,
    GuidelinesNoContext,
}
impl ReviewSkipReason {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Gate => "gate:skip",
            Self::Tests => "policy:test",
            Self::DocsConfig => "policy:docs-config",
            Self::GuidelinesNoContext => "guidelines:no-context",
        }
    }
}

pub struct PlannedReviewTask<'a> {
    pub config: ReviewConfig<'a>,
    pub chunk: Cow<'a, chunk::ReviewChunk>,
    pub task_id: String,
    pub task_index: usize,
    pub chunk_index: usize,
    pub sample_index: usize,
    pub skip_reason: Option<ReviewSkipReason>,
    pub custom_agent: Option<&'a ResolvedCustomAgent>,
    pub documentation: Option<&'a ChunkDocumentation>,
    pub docs_contract: Option<&'a DocsContract>,
    pub security_lens: bool,
}

pub struct PlannedReviews<'a> {
    pub tasks: Vec<PlannedReviewTask<'a>>,
    pub sample_plans: BTreeMap<usize, ReviewSamplePlan>,
}

pub fn review_prompt_digest() -> String {
    pack::prompt_digest([
        "revu-review-renderer-v2",
        &pack::input_pack_prompt_digest(),
        prompts::CORRECTNESS,
        prompts::GUIDELINES,
        prompts::SECURITY,
        prompts::REVIEW_REPAIR,
    ])
}

pub async fn plan_review_tasks<'a>(input: &ReviewPlanInput<'a>) -> PlannedReviews<'a> {
    let mut plan = PlannedReviews {
        tasks: Vec::new(),
        sample_plans: BTreeMap::new(),
    };
    for config in input
        .reviewers
        .iter()
        .filter(|r| r.required)
        .chain(input.reviewers.iter().filter(|r| !r.required))
    {
        for (chunk_index, chunk) in input.chunks.iter().enumerate() {
            if chunk.input.hunks.is_empty()
                || (matches!(chunk.work, ChunkWork::FileLevel { .. })
                    && config.reviewer != Reviewer::Correctness)
            {
                continue;
            }
            let lens = input.security_lens
                && input.profile.name == "deep"
                && !matches!(chunk.work, ChunkWork::FileLevel { .. })
                && input
                    .reviewers
                    .iter()
                    .any(|r| r.reviewer == Reviewer::Security)
                && input.reviewers.iter().any(|r| {
                    r.reviewer == Reviewer::Correctness && routed_model(input, *r, chunk) == r.model
                });
            if lens
                && config.reviewer == Reviewer::Security
                && !chunk
                    .chunk
                    .wire
                    .files
                    .iter()
                    .any(|f| input.routing.security_paths.contains(f))
            {
                continue;
            }
            let lens = lens && config.reviewer == Reviewer::Correctness;
            let documentation = input
                .documentation
                .and_then(|map| map.get(&chunk.chunk.wire.id))
                .filter(|_| config.reviewer == Reviewer::Guidelines);
            let skip = review_skip_reason(input, *config, chunk, documentation);
            let mut config = *config;
            config.model = routed_model(input, config, chunk);
            let kind = match chunk.work {
                ChunkWork::Ordinary { .. } => ReviewWorkKind::Ordinary,
                ChunkWork::Body { .. } => ReviewWorkKind::Declaration,
                ChunkWork::FileLevel { .. } => ReviewWorkKind::FileLevel,
            };
            let variant = effort_name(config.effort).unwrap_or("");
            let sample_plan = if skip.is_some() {
                1.into()
            } else {
                review_task_sample_count(
                    input.profile,
                    config.reviewer,
                    &ReviewChunk {
                        id: &chunk.chunk.wire.id,
                        semantic_id: Some(chunk.work.semantic_id()),
                        files: &chunk.chunk.wire.files,
                        hunks: &chunk.input.hunks,
                        classification: Some(chunk.chunk.classification),
                        classification_mix: &chunk.chunk.classification_mix,
                        kind,
                        light_gate: chunk.chunk.gate_treatment == Some(Treatment::Light),
                    },
                    input.routing,
                    input.decisions,
                    input.cancellation,
                )
                .await
            };
            let (role, _) = role_instructions(source(config.reviewer));
            for sample_index in 0..sample_plan.samples.max(1) as usize {
                let id =
                    review_task_id(chunk, role, config.model, variant, sample_index, None, lens);
                let id = if let Some(projection) = documentation
                    .map(|doc| &doc.projection)
                    .filter(|p| !p.claims.is_empty())
                {
                    chunk::sha256(
                        [
                            "docs-drift-task-v1",
                            &id,
                            projection.selector_version,
                            &projection.base_sha,
                            &projection.digest,
                        ]
                        .join("\0"),
                    )
                } else {
                    id
                };
                plan.tasks.push(PlannedReviewTask {
                    config,
                    chunk: Cow::Borrowed(chunk),
                    task_id: id,
                    task_index: plan.tasks.len(),
                    chunk_index,
                    sample_index,
                    skip_reason: skip,
                    custom_agent: None,
                    documentation,
                    docs_contract: None,
                    security_lens: lens,
                });
            }
            if config.reviewer == Reviewer::Correctness {
                plan.sample_plans.insert(chunk_index, sample_plan);
            }
        }
    }
    if let Some(config) = input
        .custom_reviewer
        .filter(|r| r.reviewer == Reviewer::Guidelines)
    {
        for task in plan_custom_agent_tasks(input.chunks, input.custom_agents) {
            let id = review_task_id(
                task.chunk,
                "guidelines",
                config.model,
                effort_name(config.effort).unwrap_or(""),
                task.sample,
                Some(&task.agent.identity),
                false,
            );
            plan.tasks.push(PlannedReviewTask {
                config,
                chunk: Cow::Borrowed(task.chunk),
                task_id: id,
                task_index: plan.tasks.len(),
                chunk_index: task.chunk_index,
                sample_index: task.sample,
                skip_reason: None,
                custom_agent: Some(task.agent),
                documentation: None,
                docs_contract: None,
                security_lens: false,
            });
        }
    }
    if let Some(contract) = input
        .docs_contract
        .filter(|contract| !contract.claims.is_empty())
        && let Some(first) = input.chunks.first()
        && let Some(&config) = input
            .reviewers
            .iter()
            .find(|r| r.reviewer == Reviewer::Correctness)
    {
        let id = docs_contract_chunk_id(contract, &first.input);
        let files = contract
            .claims
            .iter()
            .map(|claim| claim.file.clone())
            .collect::<BTreeSet<_>>()
            .into_iter()
            .collect::<Vec<_>>();
        let index = input.chunks.len();
        let task_id = docs_contract_task_id(contract, &id, config);
        plan.tasks.push(PlannedReviewTask {
            config,
            chunk: Cow::Owned(chunk::ReviewChunk {
                input: first
                    .input
                    .with_changes(contract.hunks.clone(), files.clone()),
                target_base_sha: first.target_base_sha.clone(),
                work: ChunkWork::ordinary(&id),
                chunk: chunk::RuntimeChunkMeta {
                    wire: chunk::ChunkMeta {
                        id,
                        index,
                        total: index + 1,
                        files,
                        other_files: vec![],
                    },
                    classification: "docs",
                    classification_mix: vec!["docs"],
                    gate_treatment: None,
                },
            }),
            task_id,
            task_index: plan.tasks.len(),
            chunk_index: index,
            sample_index: 0,
            skip_reason: None,
            custom_agent: None,
            documentation: None,
            docs_contract: Some(contract),
            security_lens: false,
        });
    }
    plan
}

fn docs_contract_chunk_id(contract: &DocsContract, input: &ReviewInput) -> String {
    let digest = chunk::sha256(
        json!([
            "docs-contract-chunk",
            [&contract.digest, &input.base_sha, &input.head_sha]
        ])
        .to_string(),
    );
    format!("{DOCS_CONTRACT_CHUNK_PREFIX}{digest}")
}

fn docs_contract_task_id(contract: &DocsContract, id: &str, config: ReviewConfig<'_>) -> String {
    chunk::sha256(
        json!([
            "docs-contract-task",
            [
                id,
                &contract.digest,
                config.model,
                effort_name(config.effort).unwrap_or("")
            ]
        ])
        .to_string(),
    )
}

fn valid_docs_contract_task(task: &PlannedReviewTask<'_>, contract: &DocsContract) -> bool {
    let id = docs_contract_chunk_id(contract, &task.chunk.input);
    task.chunk.chunk.wire.id == id
        && task.task_id == docs_contract_task_id(contract, &id, task.config)
        && task.config.reviewer == Reviewer::Correctness
        && task.custom_agent.is_none()
        && task.documentation.is_none()
        && !task.security_lens
        && task.sample_index == 0
        && matches!(task.chunk.work, ChunkWork::Ordinary { .. })
        && task.chunk.work.semantic_id() == id
        && task.chunk.input.hunks == contract.hunks
}

pub(crate) fn source(reviewer: Reviewer) -> FindingSource {
    match reviewer {
        Reviewer::Correctness => FindingSource::Correctness,
        Reviewer::Security => FindingSource::Security,
        Reviewer::Guidelines => FindingSource::Guidelines,
        Reviewer::Maintainability => FindingSource::Maintainability,
    }
}

pub(crate) fn effort_name(effort: Option<Effort>) -> Option<&'static str> {
    effort.map(|e| match e {
        Effort::Low => "low",
        Effort::Medium => "medium",
        Effort::High => "high",
    })
}

fn routed_model<'a>(
    input: &ReviewPlanInput<'a>,
    config: ReviewConfig<'a>,
    chunk: &chunk::ReviewChunk,
) -> &'a str {
    if config.reviewer == Reviewer::Correctness
        && (chunk.chunk.gate_treatment == Some(Treatment::Light)
            || (chunk.chunk.classification == "test"
                && input.review_tests == ReviewTestsPolicy::Cheap))
    {
        input.correctness_tests_model
    } else {
        config.model
    }
}

fn review_skip_reason(
    input: &ReviewPlanInput<'_>,
    config: ReviewConfig<'_>,
    chunk: &chunk::ReviewChunk,
    docs: Option<&ChunkDocumentation>,
) -> Option<ReviewSkipReason> {
    let kind = chunk.chunk.classification;
    if config.reviewer != Reviewer::Guidelines
        && chunk.chunk.gate_treatment == Some(Treatment::Skip)
    {
        return Some(ReviewSkipReason::Gate);
    }
    if !matches!(kind, "source" | "mixed") && config.reviewer != Reviewer::Guidelines {
        if kind == "test"
            && (config.reviewer == Reviewer::Maintainability
                || input.review_tests == ReviewTestsPolicy::Skip)
        {
            return Some(ReviewSkipReason::Tests);
        }
        if kind != "test"
            && (config.reviewer == Reviewer::Maintainability
                || input.review_tests != ReviewTestsPolicy::Full)
        {
            return Some(ReviewSkipReason::DocsConfig);
        }
    }
    if config.reviewer == Reviewer::Guidelines
        && !docs.is_some_and(|doc| !doc.projection.claims.is_empty())
    {
        let rules = chunk
            .input
            .changed_files
            .iter()
            .filter_map(|file| input.routing.rules.get(file))
            .flatten()
            .any(|_| true);
        let learnings = input.learnings.iter().any(|learning| {
            learning.rule_id.as_deref().is_none_or(str::is_empty)
                && PathGlob::new(&learning.pattern).is_ok_and(|pattern| {
                    chunk
                        .input
                        .changed_files
                        .iter()
                        .any(|file| pattern.matches(file))
                })
        });
        if !rules && !learnings {
            return Some(ReviewSkipReason::GuidelinesNoContext);
        }
    }
    None
}

pub struct ReviewRunOptions<'a> {
    pub input: &'a ReviewInput,
    pub rules: &'a chunk::RulesByFile,
    pub profile: &'a EffectiveProfile,
    pub pack: pack::InputPackContext<'a>,
    pub run_id: Option<&'a str>,
    pub cancel: &'a CancellationToken,
    pub timeout: Duration,
    pub max_parallel: Option<usize>,
    pub reused: Option<&'a BTreeSet<String>>,
    pub build_pack: Option<&'a ReviewPackBuilder<'a>>,
    pub on_reviewer_output: Option<&'a ReviewerOutputObserver<'a>>,
}

pub type ReviewerOutputObserver<'a> = dyn Fn(&str, &str, Option<usize>) + 'a;

pub type ReviewPackBuilder<'a> =
    dyn Fn(&PlannedReviewTask<'_>, &pack::InputPackContext<'_>) -> Result<String, String> + 'a;

#[derive(Debug)]
pub struct ReviewObservation {
    pub task_id: String,
    pub reviewer: Reviewer,
    pub sample: usize,
    pub chunk: usize,
    pub model: String,
    pub effort: Option<Effort>,
    pub attempted: bool,
    pub successful: bool,
    pub skip_reason: Option<ReviewSkipReason>,
    pub raw_findings: Vec<Finding>,
    pub diagnostic: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ReviewContributor {
    pub task_id: String,
    pub raw_id: String,
    pub reviewer: Reviewer,
    pub chunk: usize,
    pub sample: usize,
}

#[derive(Debug)]
pub struct ReviewStageResult {
    pub findings: Vec<Finding>,
    pub observations: Vec<ReviewObservation>,
    pub contributors: BTreeMap<String, Vec<ReviewContributor>>,
    pub reviewer_instances: Vec<ReviewerInstanceStats>,
    pub task_counts: TaskCounts,
    pub usage: RunUsage,
    pub usage_complete: bool,
    pub known_cost: Option<f64>,
    pub cost_reported: Option<f64>,
    pub attempts: usize,
    pub complete: bool,
    pub sample_plans: BTreeMap<usize, ReviewSamplePlan>,
}

#[derive(Debug, thiserror::Error)]
#[error("review stopped: {message}")]
pub struct ReviewStopped {
    pub message: String,
    #[source]
    pub error: Option<RunError>,
    pub partial: Box<ReviewStageResult>,
}

/// Execute admitted groups on distinct runner sessions; samples within each
/// logical reviewer/chunk group are sequential. Started sessions always drain.
pub async fn run_configured_reviews(
    plan: PlannedReviews<'_>,
    runners: &mut [&mut dyn Runner],
    options: &ReviewRunOptions<'_>,
) -> Result<ReviewStageResult, ReviewStopped> {
    run_planned_reviews(&plan, runners, options, None, None).await
}

/// Borrow the routing plan so cache completion uses the same task identities.
pub(crate) async fn run_planned_reviews(
    plan: &PlannedReviews<'_>,
    runners: &mut [&mut dyn Runner],
    options: &ReviewRunOptions<'_>,
    resolved_repo: Option<&str>,
    qmd_included: Option<&std::cell::RefCell<QmdInclusion>>,
) -> Result<ReviewStageResult, ReviewStopped> {
    let tasks = plan.tasks.as_slice();
    let mut stage = ReviewStageResult {
        findings: Vec::new(),
        observations: Vec::new(),
        contributors: BTreeMap::new(),
        reviewer_instances: Vec::new(),
        task_counts: TaskCounts {
            planned: tasks.len() as u64,
            completed: 0,
            successful: 0,
            failed: 0,
        },
        usage: RunUsage::default(),
        usage_complete: true,
        known_cost: None,
        cost_reported: None,
        attempts: 0,
        complete: true,
        sample_plans: plan.sample_plans.clone(),
    };
    let mut memory = crate::state::memory_diagnostics::ReviewerMemoryCounts::default();
    let cancel = options.cancel.child_token();
    let prepared = pack::prepare_input_pack(options.input, options.rules, &options.pack);
    let mut grouped: BTreeMap<_, usize> = BTreeMap::new();
    let mut groups: Vec<VecDeque<_>> = Vec::new();
    let mut settled = BTreeMap::new();
    let mut runnable = Vec::new();
    for task in tasks {
        if task.skip_reason.is_some() {
            stage.task_counts.completed += 1;
            stage.observations.push(observation(task, None));
        } else if options
            .reused
            .is_some_and(|ids| ids.contains(&task.task_id))
        {
            stage.task_counts.completed += 1;
        } else {
            let key = (
                &task.chunk.chunk.wire.id,
                task.config.reviewer,
                task.config.model,
                task.config.effort,
                task.custom_agent.map(|a| a.identity.as_str()),
            );
            let index = *grouped.entry(key).or_insert(groups.len());
            if index == groups.len() {
                groups.push(VecDeque::new());
            }
            groups[index].push_back(task);
            runnable.push(task);
        }
    }
    let parallel = options
        .max_parallel
        .unwrap_or(options.profile.max_parallel as usize)
        .max(1)
        .min(runners.len());
    let mut terminal = (parallel == 0 && !runnable.is_empty() && !cancel.is_cancelled())
        .then_some(RunError::Authority);
    let mut queue: VecDeque<_> = groups.into();
    let mut warmed = BTreeSet::new();
    let mut in_warmup = BTreeSet::new();
    let mut idle: Vec<_> = runners
        .iter_mut()
        .take(parallel)
        .map(|runner| Some(&mut **runner))
        .collect();
    type ReviewJob<'a, T> = Pin<Box<dyn Future<Output = T> + 'a>>;
    let mut jobs: Vec<Option<ReviewJob<'_, _>>> = (0..parallel).map(|_| None).collect();
    let prepared = &prepared;
    let cancel = &cancel;
    // A job owns its session until it settles. Poll all active jobs before
    // refilling any freed slots so a ready terminal error wins over admission.
    poll_fn(|cx| loop {
        if !cancel.is_cancelled() {
            for (slot, job) in idle.iter_mut().zip(&mut jobs) {
                if slot.is_none() {
                    continue;
                }
                for _ in 0..queue.len() {
                    let mut group = queue.pop_front().expect("queued review group");
                    let task = group.front().expect("nonempty review group");
                    let key = (task.config.model, task.config.effort);
                    if options.run_id.is_some() && !warmed.contains(&key) && !in_warmup.insert(key) {
                        queue.push_back(group);
                        continue;
                    }
                    let runner = slot.take().expect("idle reviewer session");
                    let task = group.pop_front().expect("active reviewer group");
                    *job = Some(Box::pin(async move {
                        let result = execute_planned(task, &mut *runner, options, prepared, cancel, qmd_included).await;
                        (runner, group, key, task.task_index, result)
                    }));
                    break;
                }
            }
        }
        let mut progressed = false;
        for (slot, job) in idle.iter_mut().zip(&mut jobs) {
            if let Some(future) = job
                && let Poll::Ready((runner, group, key, index, result)) = future.as_mut().poll(cx)
            {
                *job = None;
                *slot = Some(runner);
                progressed = true;
                in_warmup.remove(&key);
                if !result.attempts.is_empty() {
                    warmed.insert(key);
                }
                if result.attempts.iter().any(|attempt| {
                    matches!(&attempt.outcome, ReviewAttemptOutcome::Failed(error) if error.is_terminal())
                }) {
                    cancel.cancel();
                }
                settled.insert(index, result);
                if !group.is_empty() {
                    queue.push_back(group);
                }
            }
        }
        if !progressed {
            return if jobs.iter().all(Option::is_none) { Poll::Ready(()) } else { Poll::Pending };
        }
    }).await;
    let mut required = BTreeMap::<Reviewer, (usize, usize)>::new();
    let mut raw = Vec::new();
    let mut all_costs_reported = true;
    for task in &runnable {
        let Some(result) = settled.remove(&task.task_index) else {
            if task.config.required {
                stage.complete = false;
            }
            continue;
        };
        if result.attempts.is_empty() && result.cancelled {
            continue;
        }
        if task.config.required && !result.complete {
            stage.complete = false;
        }
        if task.config.required {
            let count = required.entry(task.config.reviewer).or_default();
            count.0 += 1;
            count.1 += usize::from(result.complete);
        }
        if !result.cancelled {
            stage.task_counts.completed += 1;
            if result.complete {
                stage.task_counts.successful += 1;
            } else {
                stage.task_counts.failed += 1;
            }
        }
        let obs = observation(task, Some(&result));
        if !result.attempts.is_empty() {
            stage.reviewer_instances.push(instance(
                task,
                &result,
                options
                    .pack
                    .caller_evidence_by_chunk
                    .and_then(|e| e.get(&task.chunk.chunk.wire.id))
                    .or(options.pack.caller_evidence),
            ));
        }
        if let Some(attempt) = result.attempts.first() {
            memory.record_initial(attempt, result.rendered_memory);
        }
        for attempt in result.attempts {
            if stage.attempts == 0 {
                stage.usage.first_turn_cache_read = attempt.meta.usage.first_turn_cache_read;
            }
            stage.attempts += 1;
            add_usage(&mut stage.usage, &attempt.meta.usage);
            stage.usage_complete &= attempt.provenance().usage_complete == Some(true);
            match attempt.meta.cost_reported {
                Some(cost) => stage.known_cost = Some(stage.known_cost.unwrap_or(0.0) + cost),
                None => all_costs_reported = false,
            }
            if let ReviewAttemptOutcome::Failed(error) = attempt.outcome
                && error.is_terminal()
                && terminal
                    .as_ref()
                    .is_none_or(|prior| prior.is_aborted() && !error.is_aborted())
            {
                terminal = Some(error);
            }
        }
        for finding in result.findings {
            raw.push((*task, finding));
        }
        stage.observations.push(obs);
    }
    stage
        .observations
        .sort_by_key(|o| tasks.iter().position(|t| t.task_id == o.task_id));
    stage.cost_reported = if all_costs_reported {
        stage.known_cost
    } else {
        None
    };
    let identity_error = if raw.is_empty() {
        None
    } else {
        match resolved_repo.map_or_else(
            || finding_repo(&options.input.repo).map(Cow::Owned),
            |repo| Ok(Cow::Borrowed(repo)),
        ) {
            Ok(repo) => {
                collect_findings(
                    &mut stage,
                    options.input,
                    &repo,
                    options.profile,
                    &runnable,
                    raw,
                );
                None
            }
            Err(error) => Some(error.to_string()),
        }
    };
    if let Some(observed) = options.pack.memory_submissions
        && let Ok(mut observed) = observed.lock()
    {
        *observed = memory;
    }
    let error = terminal.or_else(|| options.cancel.is_cancelled().then_some(RunError::Aborted));
    if let Some(message) = error
        .as_ref()
        .map(|error| pack::bounded(&error.to_string(), 800))
        .or(identity_error)
        .or_else(|| {
            required
                .values()
                .any(|&(ran, success)| ran > 0 && success == 0)
                .then(|| "all fresh tasks for a required reviewer failed".into())
        })
    {
        stage.complete = false;
        return Err(ReviewStopped {
            message,
            error,
            partial: Box::new(stage),
        });
    }
    Ok(stage)
}

pub(crate) fn prefix_cache_measurement(instances: &[ReviewerInstanceStats]) -> Option<(u64, u64)> {
    let measured: std::collections::BTreeMap<_, _> = instances
        .iter()
        .filter_map(|instance| {
            let read = instance.usage.as_ref()?.first_turn_cache_read?;
            Some((
                (
                    instance.reviewer,
                    instance.model.as_deref(),
                    instance.chunk,
                    instance.sample,
                ),
                read,
            ))
        })
        .collect();
    (!measured.is_empty()).then(|| {
        (
            measured.values().filter(|&&read| read > 0).count() as u64,
            measured.len() as u64,
        )
    })
}

pub(crate) fn review_max_turns(
    task: &PlannedReviewTask<'_>,
    profile: &EffectiveProfile,
    budget: usize,
) -> usize {
    task.config
        .max_turns
        .or_else(|| {
            profile
                .max_turns
                .as_ref()?
                .get(&task.config.reviewer)
                .map(|n| *n as usize)
        })
        .unwrap_or(budget + 5)
}

pub(crate) fn review_pack_context<'a>(
    task: &'a PlannedReviewTask<'_>,
    input: &ReviewInput,
    profile: &EffectiveProfile,
    shared: pack::InputPackContext<'a>,
) -> (pack::InputPackContext<'a>, usize) {
    let ordinary = task.docs_contract.is_none();
    let mut context = pack::InputPackContext {
        chunk: Some(&task.chunk),
        reviewer: Some(source(task.config.reviewer)),
        classifications: shared.classifications.filter(|_| ordinary),
        full_hunks: shared.full_hunks.filter(|_| ordinary),
        qmd: shared.qmd_by_chunk.map_or(shared.qmd, |by_chunk| {
            by_chunk.get(&task.chunk.chunk.wire.id)
        }),
        documentation: task
            .documentation
            .map(|d| &d.projection)
            .filter(|p| !p.claims.is_empty() && p.base_sha == task.chunk.input.base_sha),
        custom_agent: task.custom_agent,
        caller_evidence: shared
            .caller_evidence_by_chunk
            .and_then(|e| e.get(&task.chunk.chunk.wire.id))
            .or(shared.caller_evidence)
            .filter(|_| ordinary),
        ..shared
    };
    let budget = pack::effective_tool_read_budget(input, &context, Some(profile));
    context.tool_read_budget = Some(budget);
    (context, budget)
}

async fn execute_planned(
    task: &PlannedReviewTask<'_>,
    runner: &mut dyn Runner,
    options: &ReviewRunOptions<'_>,
    prepared: &pack::PreparedInputPack<'_>,
    cancel: &CancellationToken,
    qmd_included: Option<&std::cell::RefCell<QmdInclusion>>,
) -> ReviewExecutionResult {
    if cancel.is_cancelled() {
        return ReviewExecutionResult {
            cancelled: true,
            ..ReviewExecutionResult::default()
        };
    }
    let contract = task.docs_contract;
    if task
        .chunk
        .chunk
        .wire
        .id
        .starts_with(DOCS_CONTRACT_CHUNK_PREFIX)
        != contract.is_some()
        || contract.is_some_and(|contract| !valid_docs_contract_task(task, contract))
    {
        return ReviewExecutionResult {
            diagnostic: Some("invalid docsContract task".into()),
            ..ReviewExecutionResult::default()
        };
    }
    let (context, budget) = review_pack_context(task, options.input, options.profile, options.pack);
    let (history, rendered_memory) = pack::render_recall_observed(context.recall);
    let mut pack = match options.build_pack.map_or_else(
        || Ok(prepared.render_with_history(&context, &history)),
        |build| build(task, &context),
    ) {
        Ok(pack) => pack,
        Err(error) => {
            return ReviewExecutionResult {
                diagnostic: Some(pack::bounded(&error, 800)),
                ..ReviewExecutionResult::default()
            };
        }
    };
    // Custom builders may omit history. Only count the exact generated block.
    let included = options.build_pack.is_none() || pack.contains(&history);
    if let Some(contract) = contract {
        pack.push_str("\n\n");
        pack.push_str(&contract.block);
    }
    let effort = effort_name(task.config.effort);
    let cache = options
        .run_id
        .map(|id| cache_affinity_key(id, Some(task.config.model), effort));
    let timeout = task
        .config
        .timeout
        .or_else(|| {
            options
                .profile
                .task_timeout_ms
                .as_ref()
                .and_then(|t| match task.config.reviewer {
                    Reviewer::Correctness => Some(t.correctness),
                    Reviewer::Guidelines => Some(t.guidelines),
                    Reviewer::Security => Some(t.security),
                    Reviewer::Maintainability => t.maintainability,
                })
                .map(Duration::from_millis)
        })
        .unwrap_or(options.timeout);
    let max_turns = review_max_turns(task, options.profile, budget);
    let observe = |text: &str, count| {
        if let Some(observer) = options.on_reviewer_output {
            observer(&task.task_id, text, count);
        }
    };
    let mut result = run_review_task(
        runner,
        ReviewExecution {
            chunk: &task.chunk,
            source: source(task.config.reviewer),
            model: task.config.model,
            variant: effort,
            timeout,
            max_turns: Some(max_turns),
            tool_budget: Some(budget),
            cache_key: cache.as_deref(),
            allow_missing_ids: options.input.mode == revu_core::types::ReviewMode::Scan,
            security_lens: task.security_lens,
            cancel,
            on_output: options
                .on_reviewer_output
                .map(|_| &observe as &ReviewResponseObserver<'_>),
        },
        &pack,
    )
    .await;
    if included {
        result.rendered_memory = rendered_memory;
    }
    if result.attempts.iter().any(ReviewAttempt::dispatched)
        && let Some(included) = qmd_included
        && let Some((evidence, bytes)) = pack::qmd_inclusion(&context, &pack)
    {
        included
            .borrow_mut()
            .record(task.chunk_index, evidence, bytes);
    }
    result.findings.retain_mut(|finding| {
        finding.custom_agent_name = task.custom_agent.map(|a| a.name.clone());
        contract.is_none_or(|contract| contract_owns_finding(contract, finding))
            && (task.custom_agent.is_some()
                || gate_documentation_finding(
                    finding,
                    task.documentation
                        .filter(|docs| docs.projection.base_sha == task.chunk.input.base_sha),
                ))
    });
    result
}

fn contract_owns_finding(contract: &DocsContract, finding: &Finding) -> bool {
    docs_contract_owns(
        contract,
        &finding.file,
        finding.line,
        finding.end_line.unwrap_or(finding.line),
    )
}

fn gate_documentation_finding(finding: &mut Finding, context: Option<&ChunkDocumentation>) -> bool {
    let Some(rule) = finding
        .rule_id
        .as_deref()
        .filter(|id| id.starts_with("docs:"))
    else {
        return true;
    };
    let Some(context) = context else {
        return false;
    };
    if finding.source != FindingSource::Guidelines || finding.kind != FindingKind::Bug {
        return false;
    }
    let Some(ranges) = context.owned_added_by_file.get(&finding.file) else {
        return false;
    };
    if !merge_ranges(ranges.clone()).iter().any(|range| {
        range.contains(finding.line) && range.contains(finding.end_line.unwrap_or(finding.line))
    }) {
        return false;
    }
    let Some(claim) = context
        .projection
        .claims
        .iter()
        .find(|claim| claim.id == rule)
    else {
        return false;
    };
    let Some((raw, body)) = finding
        .body
        .strip_prefix("Claim: ")
        .and_then(|s| s.split_once('\n'))
    else {
        return false;
    };
    let Ok(quote) = serde_json::from_str::<String>(raw) else {
        return false;
    };
    if quote.is_empty() || body.is_empty() || !claim.text.contains(&quote) {
        return false;
    }
    let data =
        json!({"path":claim.path,"start":claim.start,"end":claim.end,"quote":quote}).to_string();
    let fence = pack::fence_for(&data);
    finding.body = format!("Documentation claim:\n{fence}json\n{data}\n{fence}\n\n{body}");
    finding.suggestion = None;
    finding.suggestion_base = None;
    finding.severity = finding.severity.max(Severity::Medium);
    true
}

fn observation(
    task: &PlannedReviewTask<'_>,
    result: Option<&ReviewExecutionResult>,
) -> ReviewObservation {
    ReviewObservation {
        task_id: task.task_id.clone(),
        reviewer: task.config.reviewer,
        sample: task.sample_index,
        chunk: task.chunk_index,
        model: task.config.model.into(),
        effort: task.config.effort,
        attempted: result.is_some_and(|r| !r.attempts.is_empty()),
        successful: result.is_some_and(|r| r.complete),
        skip_reason: task.skip_reason,
        raw_findings: result.map_or_else(Vec::new, |r| r.findings.clone()),
        diagnostic: result.and_then(|r| r.diagnostic.clone()),
    }
}

fn instance(
    task: &PlannedReviewTask<'_>,
    result: &ReviewExecutionResult,
    evidence: Option<&pack::PackCallerEvidence>,
) -> ReviewerInstanceStats {
    let attempts: Vec<_> = result
        .attempts
        .iter()
        .map(ReviewAttempt::provenance)
        .collect();
    let mut measured = attempts.iter().filter_map(|row| row.usage.as_ref());
    let mut usage = measured.next().cloned().unwrap_or_default();
    for current in measured {
        add_usage(&mut usage, current);
    }
    let last = &result.attempts.last().expect("started reviewer").meta;
    let metas = || result.attempts.iter().rev().map(|attempt| &attempt.meta);
    let detail_complete = if metas().any(|meta| meta.usage_details_complete == Some(false)) {
        Some(false)
    } else {
        metas().find_map(|meta| meta.usage_details_complete)
    };
    let kind = match task.chunk.work {
        ChunkWork::Ordinary { .. } => ReviewerTaskKind::Ordinary,
        ChunkWork::Body { .. } => ReviewerTaskKind::Body,
        ChunkWork::FileLevel { .. } => ReviewerTaskKind::FileLevel,
    };
    let cost = attempts
        .iter()
        .map(|row| row.cost_reported)
        .sum::<Option<f64>>();
    ReviewerInstanceStats {
        reviewer: task.config.reviewer,
        chunk: task.chunk_index as u64,
        sample: task.sample_index as u64,
        kind: Some(kind),
        chunk_id: Some(task.chunk.chunk.wire.id.clone()),
        task_id: Some(task.task_id.clone()),
        tokens_est: usage.input
            + usage.cache_read
            + usage.cache_write
            + usage.output
            + usage.reasoning,
        cached_input_tokens: attempts
            .iter()
            .all(|row| row.usage.is_some())
            .then_some(usage.cache_read)
            .filter(|_| {
                !metas().any(|meta| {
                    meta.cache_read_complete.or(meta.usage_details_complete) == Some(false)
                })
            }),
        usage: attempts.iter().any(|a| a.usage.is_some()).then_some(usage),
        usage_complete: Some(attempts.iter().all(|a| a.usage_complete == Some(true))),
        usage_detail_complete: detail_complete,
        cache_read_complete: if metas().any(|meta| meta.cache_read_complete == Some(false)) {
            Some(false)
        } else {
            metas().find_map(|meta| meta.cache_read_complete)
        },
        session_id: metas().find_map(|meta| meta.session_id.clone()),
        model: Some(task.config.model.into()),
        variant: task.config.effort,
        classification: Some(task.chunk.chunk.classification.into()),
        classification_mix: Some(
            task.chunk
                .chunk
                .classification_mix
                .iter()
                .map(|s| (*s).into())
                .collect(),
        ),
        provenance: Some(ReviewerTaskProvenance {
            location: task_location(&task.chunk),
            attempts: Some(attempts),
        }),
        evidence: pack::caller_evidence_stats(evidence.filter(|_| {
            task.custom_agent.is_none()
                && task.docs_contract.is_none()
                && task.config.reviewer != Reviewer::Guidelines
        })),
        redundant_searches: None,
        read_targets: None,
        read_targets_incomplete: None,
        timed_out: result
            .attempts
            .iter()
            .any(|a| {
                a.meta.limit == Some(RunLimit::Timeout)
                    || matches!(
                        a.outcome,
                        ReviewAttemptOutcome::Failed(
                            RunError::Limit(RunLimit::Timeout)
                                | RunError::Transport(TransportError::Timeout)
                        )
                    )
            })
            .then_some(true),
        finalized_after_cap: (result.complete && last.limit == Some(RunLimit::Cap)).then_some(true),
        variant_ignored: metas().find_map(|meta| meta.variant_ignored),
        effective_effort: None,
        variant_downgraded: None,
        backend: metas()
            .any(|meta| meta.session_id.is_some())
            .then(|| "direct".into()),
        endpoint: metas().find_map(|meta| meta.endpoint.clone()),
        provider: metas().find_map(|meta| meta.provider.clone()),
        billing: last
            .billing
            .filter(|billing| metas().all(|meta| meta.billing == Some(*billing))),
        fallback_from: metas().find_map(|meta| meta.fallback_from.clone()),
        cost_reported: cost,
    }
}

fn task_location(chunk: &chunk::ReviewChunk) -> Option<ReviewerTaskLocation> {
    let (file, ranges) = match &chunk.work {
        ChunkWork::Body { file, ranges, .. } => (file, ranges.clone()),
        ChunkWork::FileLevel { file, file_end, .. } => (
            file,
            vec![LineRange {
                start: 1,
                end: *file_end,
            }],
        ),
        ChunkWork::Ordinary { .. } => {
            let file = &chunk.input.hunks.first()?.file;
            if chunk.input.hunks.iter().any(|h| &h.file != file) {
                return None;
            }
            (
                file,
                chunk
                    .input
                    .hunks
                    .iter()
                    .filter_map(|h| {
                        Some(LineRange {
                            start: h.new_start,
                            end: h.new_start.checked_add(h.new_lines.checked_sub(1)?)?,
                        })
                    })
                    .collect(),
            )
        }
    };
    if !is_safe_repo_relative_path(file) {
        return None;
    }
    let owned = match &chunk.work {
        ChunkWork::Body { owned_added, .. } => owned_added.clone(),
        _ => chunk
            .input
            .hunks
            .iter()
            .filter(|h| &h.file == file)
            .flat_map(|h| {
                h.added_lines.iter().map(|&line| LineRange {
                    start: line,
                    end: line,
                })
            })
            .collect(),
    };
    let (ranges, ranges_truncated) = normalize_ranges(ranges);
    let (owned_added, owned_added_truncated) = normalize_ranges(owned);
    Some(ReviewerTaskLocation {
        file: file.clone(),
        ranges,
        ranges_truncated,
        owned_added,
        owned_added_truncated,
    })
}

fn normalize_ranges(ranges: Vec<LineRange>) -> (Vec<LineRange>, Option<bool>) {
    let mut out = merge_ranges(ranges);
    let truncated = (out.len() > MAX_PROVENANCE_LOCATION_RANGES).then_some(true);
    out.truncate(MAX_PROVENANCE_LOCATION_RANGES);
    (out, truncated)
}

pub(crate) fn merge_ranges(mut ranges: Vec<LineRange>) -> Vec<LineRange> {
    ranges.retain(|r| r.start > 0 && r.end >= r.start && r.end < (1u64 << 53));
    ranges.sort_by_key(|r| (r.start, r.end));
    let mut out: Vec<LineRange> = Vec::new();
    for row in ranges {
        if let Some(last) = out.last_mut()
            && last.end + 1 >= row.start
        {
            last.end = last.end.max(row.end);
        } else {
            out.push(row);
        }
    }
    out
}

pub(crate) fn attribution_ranges(chunk: &chunk::ReviewChunk) -> BTreeMap<&str, Vec<LineRange>> {
    let mut by_file = BTreeMap::<&str, Vec<LineRange>>::new();
    if let Some((file, rows)) = task_projection(chunk) {
        by_file.entry(file).or_default().extend(
            rows.into_iter()
                .filter(|row| row.classification != chunk::RowClassification::ContextOnly)
                .map(|row| LineRange {
                    start: row.new_line,
                    end: row.new_line,
                }),
        );
    } else {
        for file in &chunk.chunk.wire.files {
            by_file.entry(file).or_default();
        }
        // Ordinary projection cannot make any line outside added_lines eligible,
        // and its fallback already accepts every contiguous span of those lines.
        for hunk in &chunk.input.hunks {
            if let Some(ranges) = by_file.get_mut(hunk.file.as_str()) {
                ranges.extend(hunk.added_lines.iter().map(|&line| LineRange {
                    start: line,
                    end: line,
                }));
            }
        }
    }
    for ranges in by_file.values_mut() {
        *ranges = merge_ranges(std::mem::take(ranges));
    }
    by_file
}

fn finding_repo(repo: &str) -> Result<String, GitError> {
    if let Ok(key) = normalize_repo(repo) {
        return Ok(key);
    }
    let root = Path::new(repo);
    if root.is_absolute() {
        safe_repo_key(&Git::default(), root, git_options(4096))
    } else {
        Ok(repo_key(root, None))
    }
}

fn collect_findings(
    stage: &mut ReviewStageResult,
    input: &ReviewInput,
    repo: &str,
    profile: &EffectiveProfile,
    tasks: &[&PlannedReviewTask<'_>],
    raw: Vec<(&PlannedReviewTask<'_>, Finding)>,
) {
    struct Group<'a> {
        rows: Vec<(&'a PlannedReviewTask<'a>, Finding)>,
        fingerprint: Option<String>,
        winner: usize,
    }
    if raw.is_empty() {
        return;
    }
    let mut ownership = BTreeMap::new();
    for task in tasks.iter().filter(|task| task.docs_contract.is_none()) {
        ownership
            .entry(std::ptr::from_ref(task.chunk.as_ref()))
            .or_insert_with(|| attribution_ranges(&task.chunk));
    }
    let relevant = |task: &PlannedReviewTask<'_>, finding: &Finding| {
        if let Some(contract) = task.docs_contract {
            return contract_owns_finding(contract, finding);
        }
        let end = finding.end_line.unwrap_or(finding.line);
        ownership[&std::ptr::from_ref(task.chunk.as_ref())]
            .get(finding.file.as_str())
            .is_some_and(|ranges| {
                ranges
                    .get(ranges.partition_point(|range| range.end < finding.line))
                    .is_some_and(|range| range.start <= finding.line && end <= range.end)
            })
    };
    let mut indices = BTreeMap::new();
    let mut groups: Vec<Group<'_>> = Vec::new();
    let mut sources = BTreeMap::new();
    for (task, finding) in raw {
        if !safe_source_path(&finding.file) {
            continue;
        }
        let source = sources.entry(finding.file.clone()).or_insert_with(|| {
            read_checkout_source(Path::new(&input.cwd), &finding.file, 1024 * 1024)
        });
        let fingerprint = match source {
            CheckoutSource::Text(text) => usize::try_from(finding.line - 1)
                .ok()
                .and_then(|n| text.split('\n').nth(n))
                .filter(|s| !s.trim_matches(js_whitespace).is_empty())
                .and_then(|line| {
                    finding_fingerprint(FingerprintInput {
                        repo,
                        file: &finding.file,
                        rule_id: finding.rule_id.as_deref(),
                        kind: kind_name(&finding),
                        line_text: line,
                    })
                    .ok()
                }),
            _ => None,
        };
        let lane = task
            .custom_agent
            .map(|a| a.identity.as_str())
            .unwrap_or("built-in");
        let key = (
            fingerprint.clone().unwrap_or_else(|| {
                json!([
                    finding.source,
                    finding.kind,
                    finding.rule_id,
                    finding.file,
                    finding.line,
                    finding.end_line,
                    finding.title,
                    finding.body,
                    finding.suggestion
                ])
                .to_string()
            }),
            lane,
        );
        let index = *indices.entry(key).or_insert(groups.len());
        if index == groups.len() {
            groups.push(Group {
                rows: Vec::new(),
                fingerprint,
                winner: 0,
            });
        }
        let group = &mut groups[index];
        if !group.rows.is_empty()
            && matches!(task.chunk.work, ChunkWork::Body { .. })
            && !matches!(
                group.rows[group.winner].0.chunk.work,
                ChunkWork::Body { .. }
            )
        {
            group.winner = group.rows.len();
        }
        group.rows.push((task, finding));
    }
    for group in groups {
        let (selected, mut finding) = group.rows[group.winner].clone();
        let lane = selected.custom_agent.map(|a| a.identity.as_str());
        let mut contributor_keys = BTreeSet::new();
        let mut contributors = Vec::new();
        let mut seen_samples = BTreeSet::new();
        for (task, raw) in &group.rows {
            let key = (
                task.config.reviewer,
                task.config.model,
                task.chunk_index,
                task.sample_index,
                task.custom_agent.map(|a| a.identity.as_str()),
            );
            if contributor_keys.insert(key) {
                contributors.push(ReviewContributor {
                    task_id: task.task_id.clone(),
                    raw_id: raw.id.clone(),
                    reviewer: task.config.reviewer,
                    chunk: task.chunk_index,
                    sample: task.sample_index,
                });
            }
            if raw.source == finding.source
                && (!matches!(task.chunk.work, ChunkWork::Ordinary { .. }) || relevant(task, raw))
            {
                seen_samples.insert((
                    task.config.model,
                    task.sample_index,
                    matches!(task.chunk.work, ChunkWork::Ordinary { .. })
                        .then_some(task.chunk_index),
                ));
            }
        }
        let matching: Vec<_> = tasks
            .iter()
            .copied()
            .filter(|task| {
                let expected = if task.security_lens && finding.kind == FindingKind::Security {
                    FindingSource::Security
                } else {
                    source(task.config.reviewer)
                };
                expected == finding.source
                    && task.custom_agent.map(|a| a.identity.as_str()) == lane
                    && relevant(task, &finding)
            })
            .collect();
        let total = if matching
            .iter()
            .any(|t| !matches!(t.chunk.work, ChunkWork::Ordinary { .. }))
        {
            matching
                .iter()
                .map(|task| (task.config.reviewer, task.config.model, task.sample_index))
                .collect::<BTreeSet<_>>()
                .len()
        } else {
            matching.len()
        };
        finding.fingerprint = group.fingerprint.or(finding.fingerprint);
        let fallback = match finding.source {
            FindingSource::Correctness => profile.samples.correctness,
            FindingSource::Guidelines => profile.samples.guidelines,
            FindingSource::Security => profile.samples.security,
            FindingSource::Maintainability => profile.samples.maintainability.unwrap_or(1),
            _ => 1,
        };
        finding.seen_in = Some(SeenIn {
            count: seen_samples.len().max(1) as u64,
            total: if total == 0 {
                fallback.max(1)
            } else {
                total as u64
            },
        });
        finding.id = uuid::Uuid::new_v4().to_string();
        stage.contributors.insert(finding.id.clone(), contributors);
        stage.findings.push(finding);
    }
}

use revu_core::types::{
    DiffHunk, EffectiveProfile, Finding, MatchedRule, Reviewer, RiskPriority, RiskReport, Status,
};
use serde_json::json;
use sha2::{Digest, Sha256};

use super::decision_coordinator::DecisionCoordinator;
use crate::runner::{
    decision::DecisionCancellation,
    decision_types::{DecisionAnswer, DecisionQuestionId},
};

#[derive(Clone, Copy, Default, PartialEq, Eq)]
pub enum ReviewWorkKind {
    #[default]
    Ordinary,
    Declaration,
    FileLevel,
}

pub struct ReviewChunk<'a> {
    pub id: &'a str,
    pub semantic_id: Option<&'a str>,
    pub files: &'a [String],
    pub hunks: &'a [DiffHunk],
    pub classification: Option<&'a str>,
    pub classification_mix: &'a [&'a str],
    pub kind: ReviewWorkKind,
    pub light_gate: bool,
}

#[derive(Default)]
pub struct ReviewRouting<'a> {
    pub large_pr: bool,
    pub single_sample_correctness: bool,
    pub risk_only_second_sample: bool,
    pub risk: Option<&'a RiskReport>,
    pub security_paths: BTreeSet<String>,
    pub rules: BTreeMap<String, Vec<MatchedRule>>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ReviewSamplePlan {
    pub samples: u64,
    decision_row: Option<String>,
}

impl From<u64> for ReviewSamplePlan {
    fn from(samples: u64) -> Self {
        Self {
            samples,
            decision_row: None,
        }
    }
}

/// Resolves the sample count used to launch reviewer tasks for this chunk.
pub async fn review_task_sample_count(
    profile: &EffectiveProfile,
    reviewer: Reviewer,
    chunk: &ReviewChunk<'_>,
    routing: &ReviewRouting<'_>,
    decision: Option<&DecisionCoordinator<'_>>,
    cancellation: &DecisionCancellation,
) -> ReviewSamplePlan {
    if chunk.kind == ReviewWorkKind::FileLevel {
        return 1.into();
    }
    let default = match reviewer {
        Reviewer::Correctness => profile.samples.correctness,
        Reviewer::Guidelines => profile.samples.guidelines,
        Reviewer::Security => profile.samples.security,
        Reviewer::Maintainability => profile.samples.maintainability.unwrap_or(1),
    };
    if profile.samples_explicit == Some(true) {
        return default.into();
    }
    if chunk.light_gate && reviewer == Reviewer::Correctness {
        return 1.into();
    }
    if profile.name != "standard"
        || reviewer != Reviewer::Correctness
        || !(chunk.classification == Some("source") || chunk.classification_mix.contains(&"source"))
    {
        return default.into();
    }
    if routing.single_sample_correctness
        && (routing.large_pr || chunk.kind == ReviewWorkKind::Ordinary)
    {
        return 1.into();
    }
    if chunk
        .files
        .iter()
        .any(|file| routing.security_paths.contains(file))
    {
        return 2.into();
    }
    let (rule, baseline) = match routing.risk.filter(|risk| risk.status == Status::Ok) {
        None => (5, 2),
        Some(risk)
            if routing.risk_only_second_sample
                && !risk.entries.iter().any(|entry| {
                    chunk.files.contains(&entry.file) && entry.priority != RiskPriority::Low
                }) =>
        {
            (6, 1)
        }
        _ => return 2.into(),
    };
    let Some(decision) = decision else {
        return baseline.into();
    };
    let hunks = chunk
        .hunks
        .iter()
        .map(|hunk| (&hunk.file, &hunk.text))
        .collect::<Vec<_>>();
    let identity = json!([chunk.semantic_id.unwrap_or(chunk.id), chunk.files, hunks]);
    let subject = revu_core::digest::lower_hex(&Sha256::digest(identity.to_string()));
    let state = json!({
        "path": chunk.files.iter().min_by(|a,b| a.encode_utf16().cmp(b.encode_utf16())).map_or("", String::as_str),
        "classification": chunk.classification.unwrap_or("source"), "rule": rule, "baseline_samples": baseline,
        "changed_lines": chunk.hunks.iter().flat_map(|hunk| hunk.text.split('\n').filter(|line| line.starts_with('+') && !line.starts_with("+++"))).collect::<Vec<_>>(),
        "hunk_headers": chunk.hunks.iter().map(|hunk| hunk.text.split('\n').next().unwrap_or("")).collect::<Vec<_>>(),
        "rule_ids": chunk.files.iter().filter_map(|file| routing.rules.get(file)).flatten().map(|rule| &rule.rule_id).collect::<Vec<_>>(),
    });
    let id = DecisionQuestionId::SecondSample;
    let observation = decision
        .ask(id, &subject, state.as_object().unwrap(), cancellation)
        .await;
    let samples = match observation.answer {
        Some(DecisionAnswer::Noul { p_true }) => {
            if p_true >= decision.threshold(id) {
                2
            } else {
                1
            }
        }
        _ => baseline,
    };
    if samples != baseline {
        decision.mark_used(observation.row_id.as_deref());
    }
    ReviewSamplePlan {
        samples,
        decision_row: observation.row_id,
    }
}

/// One attributed correctness observation for the planned chunk.
pub struct CorrectnessSample<'a> {
    pub index: usize,
    pub attempted: bool,
    pub skipped: bool,
    pub successful: bool,
    pub raw_findings: &'a [Finding],
}

/// Final review finding and its raw contributors. `verified_real` excludes
/// skipped, missing and unsuccessful verifier dispositions.
pub struct VerifiedSampleFinding<'a> {
    pub finding: &'a Finding,
    pub raw_ids: &'a [&'a str],
    pub verified_real: bool,
}

impl ReviewSamplePlan {
    /// Record a teacher label only after the complete two-sample correctness group is verified.
    /// Callers provide observations from the unique group for this chunk.
    pub fn label_verified_samples(
        &self,
        decision: &DecisionCoordinator<'_>,
        observations: &[CorrectnessSample<'_>],
        findings: &[VerifiedSampleFinding<'_>],
    ) {
        if self.samples != 2 || self.decision_row.is_none() {
            return;
        }
        if let Some(label) = second_sample_teacher_label(observations, findings) {
            decision.label(self.decision_row.as_deref(), label, "verified_samples");
        }
    }
}

fn second_sample_teacher_label<'a>(
    observations: &[CorrectnessSample<'_>],
    findings: &[VerifiedSampleFinding<'a>],
) -> Option<&'static str> {
    let [first, second] = observations else {
        return None;
    };
    let (first, second) = if first.index > second.index {
        (second, first)
    } else {
        (first, second)
    };
    if (first.index, second.index) != (0, 1)
        || [first, second]
            .into_iter()
            .any(|sample| !sample.attempted || sample.skipped || !sample.successful)
    {
        return None;
    }
    let mut by_raw = BTreeMap::new();
    for item in findings {
        for &raw in item.raw_ids {
            if let Some(prior) = by_raw.insert(raw, item)
                && prior.finding.id != item.finding.id
            {
                return None;
            }
        }
    }
    let verified = |sample: &CorrectnessSample<'_>| -> Option<BTreeSet<&'a str>> {
        sample
            .raw_findings
            .iter()
            .map(|raw| {
                let item = by_raw.get(raw.id.as_str())?;
                if !item.verified_real {
                    return None;
                }
                item.finding
                    .fingerprint
                    .as_deref()
                    .filter(|id| !id.is_empty())
            })
            .collect()
    };
    let first = verified(first)?;
    let second = verified(second)?;
    if !second.is_subset(&first) {
        Some("true")
    } else if first.len() == second.len() {
        Some("false")
    } else {
        None
    }
}
