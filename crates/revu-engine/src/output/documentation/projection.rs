use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};

use revu_core::types::{Finding, TaskCounts};

use super::{receipts::*, *};

pub struct DocumentationOutputScope<'a> {
    pub inventory: &'a DocumentationInventoryResult,
    pub qualification: &'a DocumentationQualification,
    pub findings: &'a [Finding],
}

pub fn documentation_output(
    enabled: bool,
    scopes: &[DocumentationOutputScope<'_>],
) -> DocumentationOutput {
    let mut output = DocumentationOutput::empty(enabled);
    if scopes.is_empty() {
        return output;
    }
    let mut diagnostics = empty_diagnostics();
    let mut evidence = HashMap::new();
    let mut conflict = false;
    let mut candidate_ids = HashSet::new();
    for scope in scopes {
        let mut counts = diagnostic(scope);
        let (citations, scoped_evidence) = project_scope(scope).unwrap_or_else(|| {
            fail(&mut counts);
            (Vec::new(), HashMap::new())
        });
        add_diagnostics(&mut diagnostics, &counts);
        for (id, item) in scoped_evidence {
            if evidence.insert(id, item).is_some_and(|prior| prior != item) {
                conflict = true;
            }
        }
        for citation in citations {
            // The public DTO cannot encode multiple citations with the same candidate identity.
            conflict |= !candidate_ids.insert(citation.candidate_id.clone());
            output.citations.push(citation);
        }
    }
    if conflict {
        fail(&mut diagnostics);
        output = DocumentationOutput::empty(enabled);
        output.diagnostics = Some(diagnostics);
        return output;
    }
    output.diagnostics = Some(diagnostics);
    output.citations.sort_by(citation_order);
    retain_bounded_prefix(&mut output, &evidence);
    output
}

type EvidenceMap<'a> = HashMap<&'a str, &'a DocumentationEvidence>;

fn retain_bounded_prefix(output: &mut DocumentationOutput, evidence: &EvidenceMap<'_>) {
    let citations = std::mem::take(&mut output.citations);
    let mut omitted = DocumentationOmitted {
        citations: citations.len(),
        evidence: evidence.len(),
    };
    output.omitted = omitted.clone();
    let mut bytes = json_len(output);
    let mut seen = HashSet::new();
    let mut retained = Vec::new();
    let mut added = Vec::new();
    for citation in citations {
        let mut next = bytes + json_len(&citation) + usize::from(!output.citations.is_empty());
        for claim in &citation.claims {
            if let Some(&item) = evidence.get(claim.evidence_id.as_str())
                && seen.insert(item.evidence_id.as_str())
            {
                next += json_len(item) + usize::from(!retained.is_empty() || !added.is_empty());
                added.push(item);
            }
        }
        let remaining = DocumentationOmitted {
            citations: omitted.citations - 1,
            evidence: omitted.evidence - added.len(),
        };
        next -= digits(omitted.citations) - digits(remaining.citations) + digits(omitted.evidence)
            - digits(remaining.evidence);
        // A new JSON record costs more bytes than its omission count can save,
        // so no larger prefix can fit once this one exceeds the budget.
        if next > DOCUMENTATION_OUTPUT_MAX_BYTES {
            break;
        }
        bytes = next;
        omitted = remaining;
        output.citations.push(citation);
        retained.append(&mut added);
    }
    retained.sort_by(|a, b| locale_order(&a.evidence_id, &b.evidence_id));
    output.evidence = retained.into_iter().cloned().collect();
    output.omitted = omitted;
}

fn digits(n: usize) -> usize {
    n.checked_ilog10().unwrap_or(0) as usize + 1
}

fn json_len(value: &impl serde::Serialize) -> usize {
    #[derive(Default)]
    struct ByteCount(usize);
    impl std::io::Write for ByteCount {
        fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
            self.0 += bytes.len();
            Ok(bytes.len())
        }

        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }
    let mut counter = ByteCount::default();
    serde_json::to_writer(&mut counter, value).expect("serializable projection");
    counter.0
}

fn project_scope<'a>(
    scope: &DocumentationOutputScope<'a>,
) -> Option<(Vec<DocumentationCitation>, EvidenceMap<'a>)> {
    let inventory = scope.inventory;
    let selected = unique(scope.findings, |item| &item.id).unwrap_or_default();
    let qualified = unique(&scope.qualification.findings, |item| &item.id).unwrap_or_default();
    let Some(candidates) = unique(&inventory.candidates, |item| &item.candidate_id) else {
        return Some(Default::default());
    };
    let Some(claims) = unique(&inventory.claims, |item| &item.claim_id) else {
        return Some(Default::default());
    };
    let Some(evidence) = unique(&inventory.evidence, |item| &item.evidence_id) else {
        return Some(Default::default());
    };
    let Some(assessments) = unique(&inventory.assessments, |item| &item.claim_id) else {
        return Some(Default::default());
    };
    let mut links = HashSet::new();
    for item in &inventory.links {
        if !claims.contains_key(item.claim_id.as_str())
            || !evidence.contains_key(item.evidence_id.as_str())
            || !links.insert((item.claim_id.as_str(), item.evidence_id.as_str()))
        {
            return Some(Default::default());
        }
    }
    let mut citations = Vec::new();
    let mut retained = HashMap::new();
    for sidecar in &scope.qualification.sidecars {
        let Some(candidate) = candidates.get(sidecar.candidate_id.as_str()) else {
            continue;
        };
        let finding = &candidate.finding;
        let Some(receipt) = candidate.receipt_digest.as_deref().filter(|id| safe(id)) else {
            continue;
        };
        if candidate.kind != DocumentationCandidateKind::External
            || !safe(&candidate.group_id)
            || !safe(&candidate.digest)
            || candidate.digest != documentation_candidate_digest(finding)
            || Some(receipt) != documentation_receipt_digest(finding).as_deref()
            || ![
                selected.get(finding.id.as_str()),
                qualified.get(finding.id.as_str()),
            ]
            .into_iter()
            .all(|item| {
                item.is_some_and(|item| {
                    documentation_receipt_digest(item).as_deref() == Some(receipt)
                })
            })
            || sidecar.digest != candidate.digest
            || sidecar.receipt_digest != receipt
            || sidecar.claims.len() != candidate.claims.len()
            || candidate.claims.is_empty()
        {
            continue;
        }
        let Some(side_assessments) = unique(&sidecar.assessments, |item| &item.claim_id) else {
            continue;
        };
        let bundle: Option<Vec<_>> = candidate
            .claims
            .iter()
            .map(|claim| {
                let stored = claims.get(claim.claim_id.as_str())?;
                let assessment = side_assessments.get(claim.claim_id.as_str())?;
                let DocumentationDisposition::Affirmative {
                    evidence_id,
                    excerpt,
                } = &assessment.result
                else {
                    return None;
                };
                let item = *evidence.get(evidence_id.as_str())?;
                (stored.candidate_id == candidate.candidate_id
                    && assessments.get(claim.claim_id.as_str()) == Some(assessment)
                    && assessment.candidate_id == candidate.candidate_id
                    && assessment.digest == receipt
                    && !inventory.conflicting_evidence_ids.contains(evidence_id)
                    && item.excerpt == *excerpt
                    && links.contains(&(claim.claim_id.as_str(), item.evidence_id.as_str()))
                    && safe_evidence(item, 64))
                .then_some((claim, item))
            })
            .collect();
        let Some(bundle) = bundle else {
            continue;
        };
        let mut pairs = Vec::new();
        let mut ids = HashSet::new();
        if bundle.iter().any(|(claim, _)| !ids.insert(&claim.claim_id)) {
            continue;
        }
        for (claim, item) in bundle {
            if retained
                .insert(item.evidence_id.as_str(), item)
                .is_some_and(|prior| prior != item)
            {
                return None;
            }
            pairs.push(DocumentationLink {
                claim_id: claim.claim_id.clone(),
                evidence_id: item.evidence_id.clone(),
            });
        }
        pairs.sort_by(|a, b| locale_order(&a.claim_id, &b.claim_id));
        citations.push(DocumentationCitation {
            finding_id: finding.id.clone(),
            candidate_id: candidate.candidate_id.clone(),
            group_id: candidate.group_id.clone(),
            digest: candidate.digest.clone(),
            receipt_digest: receipt.into(),
            claims: pairs,
        });
    }
    Some((citations, retained))
}

fn unique<T>(items: &[T], key: impl Fn(&T) -> &str) -> Option<HashMap<&str, &T>> {
    let mut result = HashMap::new();
    for item in items {
        let id = key(item);
        if !safe(id) || result.insert(id, item).is_some() {
            return None;
        }
    }
    Some(result)
}

pub(super) fn citation_order(a: &DocumentationCitation, b: &DocumentationCitation) -> Ordering {
    locale_order(
        &format!("{}{}", a.finding_id, a.candidate_id),
        &format!("{}{}", b.finding_id, b.candidate_id),
    )
}

type LocaleKey = (Vec<(u8, char)>, Vec<u8>, Vec<bool>);

// Deterministic en-US-style ordering for wire identities and common Latin file names.
// Compare primary letters, then accents, then case, rather than interleaving those weights.
pub(crate) fn locale_order(a: &str, b: &str) -> Ordering {
    fn weight(ch: char) -> (u8, char) {
        const PUNCT: &str = " _-,;:!?.'\"()[]{}@*/\\&#%`^+<=>|~$";
        PUNCT
            .find(ch)
            .map_or((1, ch), |index| (0, index as u8 as char))
    }
    fn letter(ch: char) -> (char, u8) {
        // Accents below are ordered as acute, grave, circumflex, diaeresis, tilde, ring, cedilla.
        const ACCENTS: [(char, &str); 6] = [
            ('a', "áàâäãå"),
            ('e', "éèêë"),
            ('i', "íìîï"),
            ('o', "óòôöõ"),
            ('u', "úùûü"),
            ('y', "ýỳŷÿ"),
        ];
        for (base, forms) in ACCENTS {
            if let Some(i) = forms.chars().position(|form| form == ch) {
                return (base, i as u8 + 1);
            }
        }
        match ch {
            'ñ' => ('n', 5),
            'ç' => ('c', 7),
            'ø' => ('o', 8),
            _ => (ch, 0),
        }
    }
    fn key(text: &str) -> LocaleKey {
        let mut primary = Vec::new();
        let mut accent = Vec::new();
        let mut case = Vec::new();
        for original in text.chars().filter(|ch| *ch != '\0') {
            let mark = match original {
                '\u{301}' => 1,
                '\u{300}' => 2,
                '\u{302}' => 3,
                '\u{308}' => 4,
                '\u{303}' => 5,
                '\u{30a}' => 6,
                '\u{327}' => 7,
                '\u{338}' => 8,
                _ => 0,
            };
            if mark != 0
                && let Some(previous) = accent.last_mut()
            {
                *previous = mark;
                continue;
            }
            for lower in original.to_lowercase() {
                let (base, mark) = letter(lower);
                primary.push(weight(base));
                accent.push(mark);
                case.push(original.is_uppercase());
            }
        }
        (primary, accent, case)
    }
    key(a).cmp(&key(b))
}

fn empty_diagnostics() -> DocumentationDiagnostics {
    DocumentationDiagnostics {
        inventory_complete: true,
        task_counts: TaskCounts {
            planned: 0,
            completed: 0,
            successful: 0,
            failed: 0,
        },
        candidates: DocumentationCandidateCounts::default(),
        claims: 0,
        assessments: DocumentationAssessmentCounts::default(),
        http: DocumentationHttpCounts::default(),
        qualified_findings: 0,
        suppressed_candidates: 0,
        suppression_reasons: REASONS
            .into_iter()
            .map(|key| (key.into(), Value::from(0)))
            .collect(),
    }
}

fn add_diagnostics(total: &mut DocumentationDiagnostics, item: &DocumentationDiagnostics) {
    total.inventory_complete &= item.inventory_complete;
    macro_rules! add { ($($($field:ident).+),+) => { $(total.$($field).+ += item.$($field).+;)+ }; }
    add!(
        task_counts.planned,
        task_counts.completed,
        task_counts.successful,
        task_counts.failed,
        candidates.repository_only,
        candidates.external,
        candidates.unknown,
        claims,
        assessments.affirmative,
        assessments.negative,
        assessments.unknown,
        assessments.missing,
        http.attempted,
        http.deduped,
        http.failures,
        http.omitted,
        http.unusable,
        qualified_findings,
        suppressed_candidates
    );
    for (key, value) in &item.suppression_reasons {
        let n = value.as_u64().unwrap_or_default();
        let before = total.suppression_reasons[key].as_u64().unwrap_or_default();
        total
            .suppression_reasons
            .insert(key.clone(), (before + n).into());
    }
}

fn diagnostic(scope: &DocumentationOutputScope<'_>) -> DocumentationDiagnostics {
    let mut output = empty_diagnostics();
    let (inventory, qualification) = (scope.inventory, scope.qualification);
    output.inventory_complete = inventory.complete;
    output.task_counts = inventory.task_counts.clone();
    output.http = inventory.http.clone();
    output.claims = inventory.claims.len() as u64;
    output.qualified_findings = qualification.findings.len() as u64;
    output.suppressed_candidates = qualification.suppressed.len() as u64;
    for candidate in &inventory.candidates {
        *match candidate.kind {
            DocumentationCandidateKind::RepositoryOnly => &mut output.candidates.repository_only,
            DocumentationCandidateKind::External => &mut output.candidates.external,
            DocumentationCandidateKind::Unknown => &mut output.candidates.unknown,
        } += 1;
    }
    let mut known = HashSet::new();
    for item in &inventory.assessments {
        if known.insert(&item.claim_id) {
            *match item.result {
                DocumentationDisposition::Affirmative { .. } => &mut output.assessments.affirmative,
                DocumentationDisposition::Negative => &mut output.assessments.negative,
                DocumentationDisposition::Unknown => &mut output.assessments.unknown,
            } += 1;
        }
    }
    output.assessments.missing = inventory
        .claims
        .iter()
        .filter(|item| !known.contains(&item.claim_id))
        .count() as u64;
    let mut used = HashSet::new();
    for item in &qualification.suppressed {
        let reason = documentation_suppression_reason_code(&item.reason);
        used.insert(reason);
        increment(&mut output, reason);
    }
    for item in &inventory.suppression_reasons {
        let reason = documentation_suppression_reason_code(item);
        if !used.contains(reason) {
            increment(&mut output, reason);
        }
    }
    output
}

fn fail(item: &mut DocumentationDiagnostics) {
    item.inventory_complete = false;
    item.suppressed_candidates += 1;
    increment(item, "failed");
}

fn increment(item: &mut DocumentationDiagnostics, key: &str) {
    let n = item.suppression_reasons[key].as_u64().unwrap_or_default();
    item.suppression_reasons.insert(key.into(), (n + 1).into());
}

pub fn documentation_suppression_reason_code(reason: &str) -> &'static str {
    let lower = reason.to_lowercase();
    match lower.as_str() {
        "package not approved" => "package_not_approved",
        "package version ambiguous" | "package version unresolved" => "ambiguous_version",
        "missing raw contributor observation"
        | "missing task attribution"
        | "ambiguous canonical attribution"
        | "documentation occurrence changed" => "attribution",
        "invalid inventory candidate schema" => "invalid_candidate_schema",
        "invalid inventory claim schema" => "invalid_claim_schema",
        "repository-only candidate has claims" => "repository_only_claims",
        _ => [
            ("inventory malformed invalid_json", "malformed_invalid_json"),
            (
                "inventory malformed not_array_or_length",
                "malformed_not_array_or_length",
            ),
            (
                "inventory malformed candidate_ids",
                "malformed_candidate_ids",
            ),
            ("duplicate", "duplicate"),
            ("conflict", "duplicate"),
            ("overflow", "overflow"),
            ("oversized", "overflow"),
            ("assessment", "missing_assessment"),
            ("evidence", "missing_evidence"),
            ("incomplete", "incomplete"),
            ("unknown", "unknown"),
            ("disabled", "disabled"),
            ("unresolved", "unresolved"),
            ("capped", "capped"),
            ("failed", "failed"),
            ("aborted", "aborted"),
        ]
        .into_iter()
        .find_map(|(text, code)| {
            (lower.contains(text) && (text != "assessment" || lower.contains("missing")))
                .then_some(code)
        })
        .unwrap_or("other"),
    }
}
