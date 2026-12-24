use super::*;
use crate::stages::documentation::{bind_receipts, qualify_documentation, qualify_review};
use crate::stages::verify::{VerifyDisposition, VerifyKind, VerifySource, VerifyStageResult};
use revu_core::types::Verdict;

struct BrokenClassifier(bool);
impl Runner for BrokenClassifier {
    fn freeze_routes(&mut self, _: &[&str]) -> Result<(), crate::runner::routing::RouteError> {
        Ok(())
    }
    fn signature(&self, _: &str, _: &str) -> Option<String> {
        None
    }
    fn execution_signature(&self, _: &str, _: &str) -> Option<String> {
        None
    }
    fn billing_for_model(&self, _: &str) -> Option<crate::runner::contracts::Billing> {
        None
    }
    fn run<'a>(
        &'a mut self,
        _: RunOptions<'a>,
    ) -> crate::runner::contracts::BoxFuture<
        'a,
        Result<crate::runner::contracts::RunResult, RunFailure>,
    > {
        use crate::runner::contracts::{RunError, RunLimit, RunResult};
        Box::pin(async move {
            if self.0 {
                Err(RunFailure {
                    kind: RunError::Limit(RunLimit::Timeout),
                    meta: Box::default(),
                })
            } else {
                Ok(RunResult {
                    text: "not valid inventory".into(),
                    meta: Default::default(),
                })
            }
        })
    }
}

#[tokio::test]
async fn library_claims_failed_classifier_follows_host_policy_not_error_text() {
    let root = tempfile::tempdir().unwrap();
    for policy in [Lookup::Disabled, Lookup::NoApprovedPackages, Lookup::Check] {
        let approved = if policy == Lookup::NoApprovedPackages {
            HashSet::new()
        } else {
            HashSet::from(["lunar-orchard".to_owned()])
        };
        for failed in [false, true] {
            let mut invalid = contributor();
            invalid.task_id.clear();
            invalid.finding.body.push_str(" Orphan.");
            invalid.finding.id = "orphan".into();
            invalid.raw_id = Some(invalid.finding.id.clone());
            let rows = [contributor(), invalid];
            let cancel = CancellationToken::new();
            let options = InventoryOptions {
                contributors: &rows,
                root: root.path(),
                approved_packages: &approved,
                provider: None,
                model: "mock",
                candidate_prefix: "documentation",
                max_turns: None,
                tool_budget: None,
                timeout: Duration::from_secs(1),
                transport_retries: false,
                telemetry: None,
                variant: None,
                cancel: &cancel,
            };
            let output = run_documentation_inventory_with_failures(
                &mut BrokenClassifier(failed),
                &options,
                Some(policy),
                |_| {},
            )
            .await
            .unwrap();
            assert_eq!(output.inventory.task_counts.failed, 1);
            assert_eq!(output.inventory.http.attempted, 0);
            assert_eq!(
                output.lookup[&inventory_group_id(&rows[1].finding)],
                Lookup::InvalidAttribution
            );
            let lookup = output.lookup[&inventory_group_id(&rows[0].finding)];
            assert_eq!(
                publication(lookup, Verdict::Real, false),
                policy != Lookup::Check
            );
        }
    }
}

fn candidates(items: &[InventoryContributor]) -> Vec<Candidate> {
    roster(items, "documentation")
        .into_iter()
        .map(|r| r.candidate)
        .collect()
}

fn inventory(candidates: Vec<Candidate>) -> DocumentationInventoryResult {
    DocumentationInventoryResult {
        candidates,
        claims: vec![],
        evidence: vec![],
        links: vec![],
        assessments: vec![],
        conflicting_evidence_ids: vec![],
        task_counts: Default::default(),
        http: Default::default(),
        complete: false,
        suppression_reasons: vec![],
    }
}

fn contributor() -> InventoryContributor {
    let finding: Finding = serde_json::from_value(json!({
        "id":"example", "source":"correctness", "kind":"bug", "severity":"low",
        "file":"app.rs", "line":1, "title":"Missing check", "body":"Local call discards an error.",
        "confidence":0.9, "verdict":"n/a", "fingerprint":"f".repeat(64)
    }))
    .unwrap();
    InventoryContributor {
        task_id: "task".into(),
        raw_id: Some(finding.id.clone()),
        canonical_finding_id: None,
        finding,
        canonical_finding: None,
        ineligible: false,
    }
}

fn claim(name: &str, api: &str) -> Value {
    json!({"field":"title", "start":0,"end":7,"assertion":"Missing","library":name,"api":api})
}

fn external(claims: Value) -> Value {
    json!({"classification":"external","claims":claims})
}

#[test]
fn library_claims_only_unavailable_packages_can_bypass_lookup() {
    let root = tempfile::tempdir().unwrap();
    let records = roster(&[contributor()], "documentation");
    let base = &records[0].candidate;
    let approved = HashSet::from(["lunar-orchard".to_owned()]);
    let unsupported = collect_public_packages(root.path(), &approved);
    let npm = claim("lunar-orchard", "open");
    let rust = claim("frost_crate", "read_at");
    let row = external(json!([npm]));
    assert_eq!(
        classify(base, &row, &unsupported, &approved, Some(Lookup::Check)).lookup,
        Lookup::UnsupportedLockfile
    );
    std::fs::write(root.path().join("package-lock.json"),json!({"lockfileVersion":3,"packages":{
        "node_modules/lunar-orchard":{"version":"1.2.3","resolved":"https://registry.npmjs.org/lunar-orchard/-/lunar-orchard-1.2.3.tgz"}
    }}).to_string()).unwrap();
    let packages = collect_public_packages(root.path(), &approved);
    let check = |value: &Value, policy| classify(base, value, &packages, &approved, Some(policy));
    assert_eq!(check(&row, Lookup::Disabled).lookup, Lookup::Disabled);
    assert_eq!(check(&row, Lookup::Check).lookup, Lookup::Check);
    let missing = HashSet::from(["absent".into()]);
    let absent = collect_public_packages(root.path(), &missing);
    let absent_row = external(json!([claim("absent", "open")]));
    assert_eq!(
        classify(base, &absent_row, &absent, &missing, Some(Lookup::Check)).lookup,
        Lookup::InvalidVersion
    );
    let mut bad_version = row.clone();
    bad_version["claims"][0]["version"] = json!("9.9.9");
    assert_eq!(
        check(&bad_version, Lookup::Check).lookup,
        Lookup::InvalidVersion
    );
    let other = external(json!([rust]));
    assert_eq!(
        check(&other, Lookup::Check).lookup,
        Lookup::UnapprovedPackage
    );
    for claims in [json!([rust, npm]), json!([npm, rust])] {
        let mixed = check(&external(claims), Lookup::Check);
        assert_eq!(mixed.lookup, Lookup::UnapprovedPackage);
        assert_eq!(mixed.record.claims.len(), 1);
        assert_eq!(mixed.record.claims[0].span.library, "lunar-orchard");
    }
    let repo = json!({"classification":"repository_only","claims":[]});
    assert_eq!(
        check(&repo, Lookup::Disabled).record.kind,
        Kind::RepositoryOnly
    );
    for policy in [Lookup::Disabled, Lookup::NoApprovedPackages, Lookup::Check] {
        let fallback = Lookup::classification_failure(Some(policy));
        assert_eq!(fallback.unavailable(), policy != Lookup::Check);
        assert!(parse("broken", &[&records[0]], &packages, &approved, Some(policy)).is_err());
        for invalid in [
            json!({}),
            json!({"classification":"unknown","claims":[]}),
            external(json!([{}])),
        ] {
            assert_eq!(
                check(&invalid, policy).lookup.unavailable(),
                policy != Lookup::Check
            );
        }
    }
}

fn live_receipt(record: &Candidate, verdict: Verdict) -> VerifyStageResult {
    let mut assessed = record.finding.clone();
    assessed.verdict = verdict;
    assessed.verifier_reason = Some("The caller ignores the error.".into());
    let mut verified = VerifyStageResult::default();
    verified.findings.push(assessed.clone());
    verified.dispositions.insert(
        assessed.id.clone(),
        VerifyDisposition {
            source: VerifySource::Runner,
            kind: match verdict {
                Verdict::Real => VerifyKind::Real,
                Verdict::Unsure => VerifyKind::Unsure,
                Verdict::False => VerifyKind::False,
                Verdict::NA => VerifyKind::Missing,
            },
            verdict: Some(verdict),
            reason: assessed.verifier_reason.clone(),
            line: Some(assessed.line),
            successful: true,
            cache_eligible: true,
        },
    );
    verified.documentation.candidates.push(Candidate {
        finding: assessed.clone(),
        digest: documentation_candidate_digest(&assessed),
        receipt_digest: documentation_receipt_digest(&assessed),
        ..record.clone()
    });
    verified
}

fn publication(status: Lookup, verdict: Verdict, corrupt: bool) -> bool {
    let mut candidates = candidates(&[contributor()]);
    let lookups = HashMap::from([(candidates[0].group_id.clone(), status)]);
    let verified = live_receipt(&candidates[0], verdict);
    let assessed = &verified.findings[0];
    if corrupt {
        candidates[0].canonical_finding_id = "another".into();
    }
    let mut input = inventory(candidates);
    bind_receipts(&mut input, &verified, &lookups);
    assert!(
        qualify_documentation(&input).findings.is_empty(),
        "fix checks stay strict"
    );
    if status == Lookup::Disabled && verdict == Verdict::Real && !corrupt {
        mixed_rejected(&input, &lookups, assessed);
    }
    let mut findings = verified.findings.clone();
    let report = crate::pipeline::documentation::QualifiedDocumentation::new(
        Some(input),
        vec![],
        true,
        &mut findings,
        &lookups,
        &verified,
    );
    if status == Lookup::ClassificationUnavailable && verdict == Verdict::Real && !corrupt {
        check_output(&report, assessed, &findings);
    }
    !findings.is_empty()
}

#[test]
fn library_claims_unknown_docs_do_not_change_a_verifier_batch() {
    use crate::stages::verify::parse_verifier;
    let mut other = contributor();
    other.finding.id = "other".into();
    other.raw_id = Some(other.finding.id.clone());
    other.finding.body.push_str(" Other condition.");
    let input = inventory(candidates(&[contributor(), other]));
    let first = &input.candidates[0];
    let second = &input.candidates[1];
    let reply = json!([
        {"id":first.finding.id,"verdict":"real","line":1,"reason":"The caller ignores the error.",
         "documentation":[{"candidate_id":first.candidate_id,"group_id":first.group_id,"claims":[{"claim_id":"invented"}]}]},
        {"id":second.finding.id,"verdict":"false","line":1,"reason":"The other caller checks it."}
    ]);
    let parsed = parse_verifier(
        &reply.to_string(),
        &[&first.finding, &second.finding],
        Some(&input),
    )
    .unwrap();
    assert_eq!(parsed[0].verdict, Verdict::Real);
    assert_eq!(parsed[1].verdict, Verdict::False);
}

#[test]
fn library_claims_invalid_version_wins_over_unapproved_sibling() {
    let mut other = contributor();
    other.canonical_finding = Some(other.finding.clone());
    other.finding.id = "second".into();
    other.raw_id = Some(other.finding.id.clone());
    other.finding.body.push_str(" Another occurrence.");
    let records = candidates(&[contributor(), other]);
    assert_eq!(records.len(), 2);
    let published = live_receipt(&records[1], Verdict::Real);
    let finding = &published.findings[0];
    let lookups = HashMap::from([
        (records[0].group_id.clone(), Lookup::InvalidVersion),
        (records[1].group_id.clone(), Lookup::UnapprovedPackage),
    ]);
    let mut input = inventory(records);
    bind_receipts(&mut input, &published, &lookups);
    assert!(!input.candidates[0].complete);
    assert!(input.candidates[1].complete);
    for _ in 0..2 {
        let mut findings = vec![finding.clone()];
        let report = crate::pipeline::documentation::QualifiedDocumentation::new(
            Some(input.clone()),
            vec![],
            true,
            &mut findings,
            &lookups,
            &published,
        );
        assert!(findings.is_empty());
        let rows = std::cell::RefCell::new(Vec::<Value>::new());
        report.record(&|_, text, _| rows.borrow_mut().push(serde_json::from_str(text).unwrap()));
        let rows = rows.into_inner();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["id"], finding.id);
        assert_eq!(rows[0]["outcome"], "removed");
        assert_eq!(rows[0]["reason"], "invalid_version");
        input.candidates.reverse();
    }
}

fn mixed_rejected(
    input: &DocumentationInventoryResult,
    lookups: &HashMap<String, Lookup>,
    assessed: &Finding,
) {
    // A mixed finding cannot borrow the unchecked path for the checked half.
    let mut mixed = input.clone();
    let mut lookups = lookups.clone();
    let mut sibling = mixed.candidates[0].clone();
    sibling.candidate_id.push_str("-checked");
    {
        let raw = &mut sibling.occurrences[0].finding;
        raw.body.push_str(" The checked part also fails.");
        sibling.group_id = inventory_group_id(raw);
    }
    lookups.insert(sibling.group_id.clone(), Lookup::Check);
    sibling.kind = Kind::External;
    let span = span(&claim("lunar-orchard", "open"), &sibling.finding).unwrap();
    let id = documentation_claim_id(&sibling.group_id, &span);
    sibling.claims.push(DocumentationClaimRecord {
        claim_id: id.clone(),
        candidate_id: sibling.candidate_id.clone(),
        assertion: span.assertion.clone(),
        span,
        package: Some(json!({})),
        retrieval: Some(json!({"outcome":"failed"})),
        resolved_version: None,
    });
    mixed.claims.clone_from(&sibling.claims);
    let checked = mixed.candidates.len();
    mixed.candidates.push(sibling);
    assert!(qualify_review(&mixed, &lookups).findings.is_empty());
    let sibling = &mut mixed.candidates[checked];
    sibling.claims[0].resolved_version = Some("1.2.3".into());
    sibling.claims[0].retrieval = Some(json!({"outcome":"ok"}));
    mixed.claims.clone_from(&sibling.claims);
    use crate::output::documentation::{DocumentationAssessment, DocumentationDisposition};
    for assessment in [
        DocumentationDisposition::Negative,
        DocumentationDisposition::Unknown,
        DocumentationDisposition::Affirmative {
            evidence_id: "unlinked".into(),
            excerpt: "forged".into(),
        },
    ] {
        mixed.assessments = vec![DocumentationAssessment {
            claim_id: id.clone(),
            candidate_id: mixed.candidates[checked].candidate_id.clone(),
            digest: documentation_receipt_digest(assessed).unwrap(),
            result: assessment,
        }];
        assert!(qualify_review(&mixed, &lookups).findings.is_empty());
    }

    // Valid linked evidence for one occurrence cannot remove the other occurrence's warning.
    use crate::output::documentation::{DocumentationEvidence, DocumentationLink};
    let mut accepted = mixed.clone();
    let mut partial = lookups.clone();
    partial.insert(
        accepted.candidates[0].group_id.clone(),
        Lookup::UnapprovedPackage,
    );
    let evidence = DocumentationEvidence {
        evidence_id: "linked".into(),
        source_id: "fixture".into(),
        library_id: "lunar-orchard".into(),
        version: "1.2.3".into(),
        excerpt: "The call returns an error.".into(),
        content_sha256: "a".repeat(64),
        retrieved_at: "2026-01-01T00:00:00Z".into(),
    };
    accepted.assessments[0].result = DocumentationDisposition::Affirmative {
        evidence_id: evidence.evidence_id.clone(),
        excerpt: evidence.excerpt.clone(),
    };
    accepted.links.push(DocumentationLink {
        claim_id: id,
        evidence_id: evidence.evidence_id.clone(),
    });
    accepted.evidence.push(evidence);
    for _ in 0..2 {
        let mut findings = vec![assessed.clone()];
        let report = crate::pipeline::documentation::QualifiedDocumentation::new(
            Some(accepted.clone()),
            vec![],
            true,
            &mut findings,
            &partial,
            &VerifyStageResult::default(),
        );
        assert_eq!(findings.len(), 1);
        assert!(
            report.for_output(&findings)[0]
                .body
                .contains("Library behaviour")
        );
        let row = std::cell::RefCell::new(Value::Null);
        report.record(&|_, text, _| *row.borrow_mut() = serde_json::from_str(text).unwrap());
        let row = row.into_inner();
        assert_eq!(row["outcome"], "kept_without_lookup");
        assert_eq!(row["reason"], "unapproved_package");
        accepted.candidates.reverse();
    }

    // Within one group, the unapproved claim leaves the approved assessment intact.
    let record = mixed.candidates.remove(checked);
    let lookups = HashMap::from([(record.group_id.clone(), Lookup::UnapprovedPackage)]);
    mixed.candidates = vec![record];
    mixed.assessments[0].result = DocumentationDisposition::Negative;
    let mut findings = vec![assessed.clone()];
    let report = crate::pipeline::documentation::QualifiedDocumentation::new(
        Some(mixed),
        vec![],
        true,
        &mut findings,
        &lookups,
        &VerifyStageResult::default(),
    );
    assert!(findings.is_empty());
    let row = std::cell::RefCell::new(Value::Null);
    report.record(&|_, text, _| *row.borrow_mut() = serde_json::from_str(text).unwrap());
    let row = row.into_inner();
    assert_eq!(row["outcome"], "removed");
    assert_eq!(row["reason"], "evidence_rejected");
}

fn check_output(
    report: &crate::pipeline::documentation::QualifiedDocumentation,
    original: &Finding,
    findings: &[Finding],
) {
    use crate::output::github::{inline_body, strip_agent_prompt};
    let note = "Library behaviour was not checked against its documentation.";
    let display = report.for_output(findings);
    let row = &display[0];
    let value = serde_json::to_value(row).unwrap();
    assert_eq!(value["id"], original.id);
    assert_eq!(value["fingerprint"], json!(original.fingerprint));
    assert_eq!(value["body"].as_str().unwrap().matches(note).count(), 1);
    assert_eq!(findings[0].body, original.body);
    // The collapsed agent prompt repeats the entire explanation; check the posted prose.
    let comment = inline_body(row, None).unwrap();
    assert_eq!(strip_agent_prompt(&comment).matches(note).count(), 1);
}

#[test]
fn library_claims_require_own_live_real_receipt() {
    for reason in [
        Lookup::Disabled,
        Lookup::NoApprovedPackages,
        Lookup::UnsupportedLockfile,
        Lookup::UnapprovedPackage,
        Lookup::ClassificationUnavailable,
    ] {
        assert!(publication(reason, Verdict::Real, false));
        for verdict in [Verdict::Unsure, Verdict::False, Verdict::NA] {
            assert!(!publication(reason, verdict, false));
        }
        assert!(!publication(reason, Verdict::Real, true));
    }
    for reason in [
        Lookup::Check,
        Lookup::InvalidVersion,
        Lookup::InvalidAttribution,
        Lookup::InvalidClassification,
    ] {
        assert!(!publication(reason, Verdict::Real, false));
    }
}
