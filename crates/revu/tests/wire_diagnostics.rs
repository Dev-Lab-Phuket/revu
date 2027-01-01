use std::cell::RefCell;
use std::fs;
mod wire_fixtures;
use wire_fixtures::{compare, fixture};

use revu_core::{
    cost::{
        AccountingTotals, CostComponents, CostTotal, ReviewerUsageCostTotals, StageAttemptCost,
        StageCostRecord, UsageCostTotals,
    },
    test_support::TestContext,
    types::{CacheSummary, EffectiveProfile, Finding, ReviewInput, TaskCounts, Verdict},
};
use revu_engine::output::{
    cost_cache::{billing_money, render_cache_diagnostic, render_prefix_cache_diagnostic},
    debug_artifacts::{
        ApplicationPrompt, DEBUG_ARTIFACT_WARNING, DEBUG_PROMPT_MAX_BYTES, DEBUG_RUN_MAX_BYTES,
        DebugArtifactSink,
    },
    documentation::*,
    protocol::{JsonEventSink, write_final_json},
    report::{ReportOptions, render_report},
    summary::{
        PrSummaryInput, ProfileOptions, WalkthroughRow, render_pr_summary, render_walkthrough_table,
    },
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

const RUN: &str = "wire-run-01";
const TS: &str = "2025-02-03T04:05:06.789Z";

#[test]
fn wire_diagnostics_money_reference_bytes_and_cache_distinctions() {
    #[derive(Deserialize, Serialize)]
    struct Money {
        amount: f64,
        complete: String,
        partial: String,
    }
    let bytes = fixture("diagnostics/money.json");
    let mut amounts: Vec<Money> = serde_json::from_slice(&bytes).unwrap();
    for amount in &mut amounts {
        amount.complete = billing_money(amount.amount, true, None, None);
        amount.partial = billing_money(amount.amount, false, None, None);
    }
    assert_eq!(serde_json::to_vec(&amounts).unwrap(), bytes, "money.json");
    let part = |cost_usd, cost_complete| {
        Some(CostTotal {
            cost_usd,
            cost_complete,
            cost_estimated_usd: None,
        })
    };
    let components = CostComponents {
        api: part(0.005, true),
        subscription: part(1.005, true),
        unknown: part(1.125, false),
    };
    assert_eq!(
        billing_money(2.135, false, Some(&components), None),
        "≥ $2.13 (subscription notional $1.00; API $0.01; unclassified ≥ $1.13)"
    );
    let mut cache: CacheSummary = serde_json::from_value(json!({"status":"off", "reason":"disabled", "reused":1, "total":4, "failure":{"phase":"lookup", "cause":"io"}})).unwrap();
    assert_eq!(
        render_cache_diagnostic(Some(&cache), None, None).as_deref(),
        Some("local cache: off (disabled); failure lookup/io")
    );
    cache.status = revu_core::types::CacheStatus::WriteSkipped;
    assert_eq!(
        render_cache_diagnostic(Some(&cache), Some(1), Some(4)).as_deref(),
        Some("local cache: 1/4 tasks reused; write skipped (disabled); failure lookup/io")
    );
    cache.status = revu_core::types::CacheStatus::Partial;
    cache.written = Some(2);
    cache.rejected = Some(1);
    cache.miss_components = Some([("policy_parts.rules".into(), 2), ("diff".into(), 1)].into());
    cache.rejections = Some([("provenance".into(), 1)].into());
    assert_eq!(
        render_cache_diagnostic(Some(&cache), Some(1), Some(4)).as_deref(),
        Some(
            "local cache: 1/4 tasks reused (misses: diff 1, rules 2); written 2/3, rejected 1 (provenance 1); failure lookup/io"
        )
    );
    assert_eq!(render_prefix_cache_diagnostic(None, None), None);
    assert_eq!(
        render_prefix_cache_diagnostic(None, Some(0)).as_deref(),
        Some("prefix cache: unavailable")
    );
    assert_eq!(
        render_prefix_cache_diagnostic(Some(0), Some(3)).as_deref(),
        Some("prefix cache: 0/3 tasks hit")
    );
}

#[test]
fn wire_diagnostics_local_and_pr_cost_sections_have_reference_bytes() {
    let input: ReviewInput = serde_json::from_value(json!({"repo":"fixture/cafe","cwd":".","mode":"staged","base_sha":"base","head_sha":"head","hunks":[],"changed_files":[]})).unwrap();
    let profile: EffectiveProfile = serde_json::from_value(json!({"name":"standard","source":"cli","reason":"fixture","reviewers":["correctness"],"samples":{"correctness":1,"guidelines":0,"security":0},"chunk_max_files":1,"chunk_max_lines":10,"max_tool_reads":0,"verifier_effort":"low","correctness_model":"correctness","verify":true,"max_parallel":1})).unwrap();
    let cost = CostTotal {
        cost_usd: 1.125,
        cost_complete: false,
        cost_estimated_usd: None,
    };
    for (cache_known, status, fresh, cached, suffix, notice) in [
        (
            false,
            "unavailable",
            "unavailable",
            "unavailable",
            " (known breakdowns only)",
            "Optional token breakdowns unavailable; configured-price costs conservatively charge unknown cache at full input rate, not exact invoices.",
        ),
        (
            true,
            "disabled",
            "3",
            "1",
            "",
            "Reasoning token breakdown unavailable; output totals and configured-price costs retain measured billable usage.",
        ),
    ] {
        let totals = AccountingTotals {
            cost,
            cost_components: Some(CostComponents {
                unknown: Some(cost),
                ..Default::default()
            }),
            cache_detail_complete: Some(cache_known),
            usage_detail_complete: Some(false),
            measured_cache_input: Some(2),
            measured_cache_read: Some(1),
            tokens_input: 3,
            tokens_cache_read: 1,
            tokens_output: 2,
            tokens_reasoning: 1,
            unpriced_models: vec!["unpriced|model".into()],
            ..Default::default()
        };
        let accounting = UsageCostTotals {
            totals: totals.clone(),
            reviewers: vec![(
                "correctness".into(),
                ReviewerUsageCostTotals {
                    totals,
                    model: "known".into(),
                    variant: None,
                    runs: 1,
                },
            )],
            stage_attempts: Some(vec![StageCostRecord {
                stage: "verify".into(),
                model: "known".into(),
                attempt: StageAttemptCost {
                    fallback_from: Some("native".into()),
                    endpoint: Some("api".into()),
                    ..Default::default()
                },
            }]),
        };
        let options = || ProfileOptions {
            profile: Some(&profile),
            instances: Some(&[]),
            accounting: Some(&accounting),
            prefix_cache_hits: Some(0),
            prefix_cache_measured: Some(3),
            ..Default::default()
        };
        let doc = DocumentationOutput::empty(!cache_known);
        let report = render_report(
            &input,
            &[],
            &ReportOptions {
                profile: options(),
                documentation: Some(&doc),
                ..Default::default()
            },
        );
        let summary = render_pr_summary(&PrSummaryInput {
            profile: options(),
            documentation: Some(&doc),
            ..Default::default()
        });
        // These sections were captured by rendering identical accounting/options in TypeScript.
        let reference = |amount: &str, label: &str| {
            format!(
                concat!(
                    "### Profile\n\nProfile: standard (fixture)\nChunks: 1; reviewer instances: 0\n",
                    "Explicit fallback: native → api\nprefix cache: 0/3 tasks hit\n\n",
                    "| Reviewer | Model | Configured effort | Runs | Fresh in | Cached | Out | $ |\n",
                    "| --- | --- | --- | ---: | ---: | ---: | ---: | ---: |\n",
                    "| correctness | known | historical | 1 | {} | {} | 3 | {} |\n",
                    "| **TOTAL** |  |  | 1 | {} | {} | 3 | {} |\n",
                    "Cache hit rate: 33.3%{}\n{}\n{}Unpriced models: unpriced\\|model\n\n",
                ),
                fresh, cached, amount, fresh, cached, amount, suffix, notice, label
            )
        };
        assert_eq!(
            report,
            format!(
                "# revu staged report\n\nBase: base\nHead: head\n\nNo findings.\n\n{}## Documentation\n\nStatus: {status}\n",
                reference(
                    "≥ $1.13",
                    "Unclassified costs: ≥ $1.13 (billing route unavailable)\n"
                )
            )
        );
        let (_, profile_area) = summary.split_once("### Profile").unwrap();
        let (before_help, _) = profile_area.split_once("\n<details>").unwrap();
        assert_eq!(
            format!("### Profile{before_help}"),
            format!(
                "{}### Documentation\n\nStatus: {status}\n",
                reference("≥ $1.13 (unclassified ≥ $1.13)", "")
            )
        );
    }
}

#[test]
fn wire_diagnostics_summary_shows_estimate_without_hiding_incompleteness() {
    use revu_engine::output::cost_cache::{CostLabels, cost_cache_rows};
    let mut accounting = UsageCostTotals::default();
    accounting.reviewers.push((
        "correctness".into(),
        ReviewerUsageCostTotals {
            totals: AccountingTotals::default(),
            model: "fixture".into(),
            variant: None,
            runs: 1,
        },
    ));
    for (estimate, expected) in [(0.02, "≥ $0.53 + ~$0.02 estimated"), (0.0, "≥ $0.53")] {
        accounting.totals.cost = CostTotal {
            cost_usd: 0.53,
            cost_complete: false,
            cost_estimated_usd: Some(estimate),
        };
        for labels in [CostLabels::Inline, CostLabels::Note] {
            let rows = cost_cache_rows(&accounting, labels);
            let total = rows
                .iter()
                .find(|row| row.starts_with("| **TOTAL**"))
                .unwrap();
            assert!(total.ends_with(&format!("| {expected} |")), "{total}");
        }
    }
}

#[cfg(unix)]
#[test]
fn wire_diagnostics_redacted_artifact_and_manifest_reference_bytes() {
    use std::os::unix::fs::PermissionsExt;
    let tmp = TestContext::new().unwrap();
    let mut sink = DebugArtifactSink::new(
        &tmp.root().canonicalize().unwrap().join("state/state.db"),
        RUN,
        None,
    );
    assert!(!sink.path().parent().unwrap().exists());
    let prompt = ["Café 🦊\nAuthorization: ", "Bearer", " fixture-value\n"].concat();
    sink.capture(
        ApplicationPrompt {
            task_id: "review:wire",
            attempt: 1,
            prompt: &prompt,
        },
        |_| panic!("unexpected capture warning"),
    );
    assert_eq!(
        fs::metadata(sink.path()).unwrap().permissions().mode() & 0o777,
        0o700
    );
    assert_eq!(
        fs::metadata(sink.path().parent().unwrap())
            .unwrap()
            .permissions()
            .mode()
            & 0o777,
        0o700
    );
    const KEY: &str = "95d0b9000221d03ffbab2f085aa5d09a19db5fa9a546ad14763f86520543795b-1";
    for ext in ["prompt.txt", "json"] {
        let name = format!("{KEY}.{ext}");
        let path = sink.path().join(&name);
        compare(&format!("diagnostics/{name}"), &fs::read(&path).unwrap());
        assert_eq!(
            fs::metadata(path).unwrap().permissions().mode() & 0o777,
            0o600
        );
    }
    let mut warnings = 0;
    for attempt in [1, 2] {
        sink.capture(
            ApplicationPrompt {
                task_id: "review:wire",
                attempt,
                prompt: "overwrite",
            },
            |warning| {
                warnings += 1;
                assert_eq!(warning, DEBUG_ARTIFACT_WARNING);
                Err::<(), _>("warning sink is unavailable")
            },
        );
    }
    assert_eq!(warnings, 1);
    assert_eq!(
        fs::read(sink.path().join(format!("{KEY}.json"))).unwrap(),
        fixture(&format!("diagnostics/{KEY}.json"))
    );
    assert_eq!(fs::read_dir(sink.path()).unwrap().count(), 2);
}

#[cfg(unix)]
#[test]
fn wire_diagnostics_truncates_at_utf8_boundary_then_omits_and_disables() {
    let tmp = TestContext::new().unwrap();
    let mut sink = DebugArtifactSink::new(
        &tmp.root().canonicalize().unwrap().join("state.db"),
        RUN,
        None,
    );
    let prompt = format!("{}🦊", "z".repeat(DEBUG_PROMPT_MAX_BYTES - 2));
    let mut warnings = 0;
    for index in 0..20 {
        sink.capture(
            ApplicationPrompt {
                task_id: &format!("review:{index}"),
                attempt: 1,
                prompt: &prompt,
            },
            |warning| {
                warnings += 1;
                assert_eq!(warning, DEBUG_ARTIFACT_WARNING);
            },
        );
    }
    let mut total = 0;
    let mut omitted = 0;
    let mut capped = false;
    for entry in fs::read_dir(sink.path()).unwrap() {
        let entry = entry.unwrap();
        let bytes = fs::read(entry.path()).unwrap();
        total += bytes.len();
        if entry.path().extension().unwrap() != "json" {
            continue;
        }
        let manifest: Value = serde_json::from_slice(&bytes).unwrap();
        assert!(bytes.len() <= 2048);
        if manifest["status"] == "omitted" {
            omitted += 1;
            assert_eq!(manifest["reason"], "run-byte-limit");
            assert!(manifest.get("basename").is_none());
            assert_eq!(manifest["exact"], false);
        } else {
            let artifact =
                fs::read(sink.path().join(manifest["basename"].as_str().unwrap())).unwrap();
            assert_eq!(manifest["artifact_bytes"], artifact.len());
            assert_eq!(manifest["truncated"], true);
            assert!(artifact.iter().all(|byte| *byte == b'z'));
            capped |= artifact.len() == DEBUG_PROMPT_MAX_BYTES - 2;
        }
    }
    // Compact reference manifests captured from the unchanged TypeScript sink with this input.
    let truncated = "78c422db63bb062df8ced9bdf3f4f9212b5e9efb024dd376a6b3155e827d42b2-1";
    let omitted_key = "a46f010e0fc0849c401cbb42611d5e5542bbc8aa37590ffe9049cec94d63795b-1";
    assert_eq!(
        fs::read_to_string(sink.path().join(format!("{truncated}.json"))).unwrap(),
        r#"{"schema":1,"run_id":"wire-run-01","task_id":"review:0","attempt":1,"status":"captured","original_application_digest":"2ac426496719fec9b7ebc881a807d14100572d32a3e4ee33ec3d880175559672","original_application_bytes":1048578,"redacted":false,"truncated":true,"exact":false,"basename":"78c422db63bb062df8ced9bdf3f4f9212b5e9efb024dd376a6b3155e827d42b2-1.prompt.txt","artifact_digest":"d644f359e3356566fd8160f46267e60e241d2c24635af022d130dbac206a9a36","artifact_bytes":1048574}"#
    );
    assert_eq!(
        fs::read_to_string(sink.path().join(format!("{omitted_key}.json"))).unwrap(),
        r#"{"schema":1,"run_id":"wire-run-01","task_id":"review:8","attempt":1,"status":"omitted","original_application_digest":"2ac426496719fec9b7ebc881a807d14100572d32a3e4ee33ec3d880175559672","original_application_bytes":1048578,"redacted":false,"truncated":false,"exact":false,"reason":"run-byte-limit"}"#
    );
    assert!(
        !sink
            .path()
            .join(format!("{omitted_key}.prompt.txt"))
            .exists()
    );
    assert!(capped && omitted > 0);
    assert!(total <= DEBUG_RUN_MAX_BYTES);
    assert_eq!(warnings, 1);
}

#[cfg(unix)]
#[test]
fn wire_diagnostics_rejects_symlink_insecure_root_and_existing_run() {
    use std::os::unix::fs::{PermissionsExt, symlink};
    let tmp = TestContext::new().unwrap();
    let root = tmp.root().canonicalize().unwrap();
    fs::create_dir(root.join("actual")).unwrap();
    symlink(root.join("actual"), root.join("linked")).unwrap();
    let mut linked = DebugArtifactSink::new(&root.join("linked/state.db"), RUN, None);
    let attempt = ApplicationPrompt {
        task_id: "review:wire",
        attempt: 1,
        prompt: "fixture",
    };
    linked.capture(attempt, |warning| {
        assert_eq!(warning, DEBUG_ARTIFACT_WARNING)
    });
    assert!(!root.join("actual/diagnostics").exists());
    let diagnostics = root.join("actual/diagnostics");
    fs::create_dir(&diagnostics).unwrap();
    fs::set_permissions(&diagnostics, fs::Permissions::from_mode(0o755)).unwrap();
    let mut insecure = DebugArtifactSink::new(&root.join("actual/state.db"), RUN, None);
    insecure.capture(attempt, |warning| {
        assert_eq!(warning, DEBUG_ARTIFACT_WARNING)
    });
    assert!(!insecure.path().exists());
    fs::set_permissions(&diagnostics, fs::Permissions::from_mode(0o700)).unwrap();
    fs::create_dir(insecure.path()).unwrap();
    fs::write(insecure.path().join("sentinel"), "preserve").unwrap();
    let mut collision = DebugArtifactSink::new(&root.join("actual/state.db"), RUN, None);
    collision.capture(attempt, |_| panic!("warning callback fails open"));
    assert_eq!(
        fs::read(collision.path().join("sentinel")).unwrap(),
        b"preserve"
    );
    assert_eq!(fs::read_dir(collision.path()).unwrap().count(), 1);
}

#[cfg(unix)]
#[test]
fn wire_diagnostics_refuses_debug_artifacts_inside_review_checkout() {
    let tmp = TestContext::new().unwrap();
    let root = tmp.root().canonicalize().unwrap();
    let checkout = root.join("checkout");
    let nested = checkout.join("state");
    fs::create_dir_all(&nested).unwrap();
    let mut sink = DebugArtifactSink::new(&nested.join("state.db"), RUN, Some(&checkout));
    let attempt = ApplicationPrompt {
        task_id: "review:wire",
        attempt: 1,
        prompt: "fixture",
    };
    let mut warnings = Vec::new();
    for _ in 0..2 {
        sink.capture(attempt, |warning| warnings.push(warning.to_owned()));
    }
    assert_eq!(warnings, [DEBUG_ARTIFACT_WARNING]);
    assert_eq!(fs::read_dir(&checkout).unwrap().count(), 1);
    assert_eq!(fs::read_dir(&nested).unwrap().count(), 0);

    // A sibling with the same path prefix is not inside the checkout.
    let outside = root.join("checkout-local");
    fs::create_dir(&outside).unwrap();
    let mut sink = DebugArtifactSink::new(&outside.join("state.db"), RUN, Some(&checkout));
    sink.capture(attempt, |warning| warnings.push(warning.to_owned()));
    assert_eq!(warnings, [DEBUG_ARTIFACT_WARNING]);
    assert_eq!(fs::read_dir(sink.path()).unwrap().count(), 2);
}

#[test]
fn wire_diagnostics_walkthrough_places_slash_o_with_o() {
    let rows = ["z.ts", "Ø.ts", "ø.ts", "o.ts", "ö.ts"].map(|path| WalkthroughRow {
        path: path.into(),
        change: "edit".into(),
        reason: "fixture".into(),
    });
    let table = render_walkthrough_table(&rows);
    assert_eq!(
        table.lines().skip(4).collect::<Vec<_>>(),
        ["o.ts", "ö.ts", "ø.ts", "Ø.ts", "z.ts"].map(|path| format!("| {path} | edit | fixture |"))
    );
}

#[derive(Deserialize, Serialize)]
struct ReceiptFixture {
    finding: Finding,
    span: DocumentationSpan,
    output: DocumentationOutput,
}

fn receipt_fixture() -> (Vec<u8>, ReceiptFixture) {
    let bytes = fixture("diagnostics/receipt.json");
    let receipt = serde_json::from_slice(&bytes).unwrap();
    (bytes, receipt)
}

fn inventory(receipt: &ReceiptFixture) -> DocumentationInventoryResult {
    let c = &receipt.output.citations[0];
    let evidence = &receipt.output.evidence[0];
    let claim = DocumentationClaimRecord {
        claim_id: documentation_claim_id(&c.group_id, &receipt.span),
        candidate_id: c.candidate_id.clone(),
        span: receipt.span.clone(),
        assertion: receipt.span.assertion.clone(),
        package: Some(json!({})),
        retrieval: None,
        resolved_version: None,
    };
    let candidate = DocumentationCandidateRecord {
        candidate_id: c.candidate_id.clone(),
        canonical_finding_id: receipt.finding.id.clone(),
        group_id: c.group_id.clone(),
        finding: receipt.finding.clone(),
        digest: c.digest.clone(),
        receipt_digest: Some(c.receipt_digest.clone()),
        occurrences: Vec::new(),
        kind: DocumentationCandidateKind::External,
        claims: vec![claim.clone()],
        complete: true,
        suppression_reason: None,
        suppression_diagnostic_reason: None,
    };
    let assessment = DocumentationAssessment {
        claim_id: claim.claim_id.clone(),
        candidate_id: c.candidate_id.clone(),
        digest: c.receipt_digest.clone(),
        result: DocumentationDisposition::Affirmative {
            evidence_id: evidence.evidence_id.clone(),
            excerpt: evidence.excerpt.clone(),
        },
    };
    DocumentationInventoryResult {
        candidates: vec![candidate],
        claims: vec![claim],
        evidence: vec![evidence.clone()],
        links: c.claims.clone(),
        assessments: vec![assessment],
        conflicting_evidence_ids: Vec::new(),
        task_counts: TaskCounts {
            planned: 1,
            completed: 1,
            successful: 1,
            failed: 0,
        },
        http: DocumentationHttpCounts {
            attempted: 1,
            ..Default::default()
        },
        complete: true,
        suppression_reasons: Vec::new(),
    }
}

#[test]
fn wire_diagnostics_receipt_projection_reference_bytes_and_stale_bindings() {
    let (expected, mut receipt) = receipt_fixture();
    let input = inventory(&receipt);
    let qualification = qualify_documentation(&input);
    assert!(qualification.suppressed.is_empty());
    let project = |finding: &Finding| {
        documentation_output(
            true,
            &[DocumentationOutputScope {
                inventory: &input,
                qualification: &qualification,
                findings: std::slice::from_ref(finding),
            }],
        )
    };
    receipt.output = project(&receipt.finding);
    validate_documentation_output(&serde_json::to_value(&receipt.output).unwrap()).unwrap();
    assert_eq!(
        serde_json::to_vec(&receipt).unwrap(),
        expected,
        "receipt.json"
    );
    let mut changed = receipt.finding.clone();
    changed.body.push('!');
    assert!(project(&changed).citations.is_empty());
    changed = receipt.finding.clone();
    changed.verdict = Verdict::Unsure;
    assert!(project(&changed).citations.is_empty());
    changed = receipt.finding.clone();
    changed.verifier_reason = Some("changed reason".into());
    assert!(project(&changed).citations.is_empty());
    changed.verifier_reason = None;
    assert_eq!(documentation_receipt_digest(&changed), None);
    assert!(project(&changed).citations.is_empty());
}

#[test]
fn wire_diagnostics_receipts_use_reference_confidence_tokens() {
    let (_, mut receipt) = receipt_fixture();
    // Captured from the unchanged TypeScript candidate/receipt helpers.
    for (confidence, digest, receipt_digest) in [
        (
            1e-6,
            "676fa03cd1133465adea2001ae8cb8b13d537e79838d6d9f5ab23022563487fe",
            "25e90365286dbc4a0e23bc3a4c3bf68284b73980e36a39d08544ac4a037e24af",
        ),
        (
            1.23e-6,
            "44c42c8eb19d075d81aa3b18efd9245e17fcd94a18b7236b87dd025bc6502bb3",
            "f1992a0d28c6ce3a187ca9894bb76535a911798454c3a15c213c81fa41075d91",
        ),
        (
            1e-7,
            "5836492f7e839086c96164b80112fa71c98aebb3b3323cfe722ca5026bbd9195",
            "e49ff874ba634a3495208d8100e16e347f9d6771d884515ccd81489324b0a5ea",
        ),
        (
            -0.0,
            "1bf93b7302df50d2832a713dc6a2d9bfe42f8b8392ba2cbaf25971f7c4ae46c6",
            "f3a57542ab816403a61d71b45e50a869c4aacf516c2d8784a796c2dceda19b53",
        ),
        (
            1e20,
            "8b6899dc08a5d1e9567508da30c31fc68cd67dcbe289db426092c9efc875e6bd",
            "af61535019b859f4aa32f43336db889af6cf2c38020cdea451527ee35c17b1d9",
        ),
        (
            1e21,
            "4dc51e7aff542f58c278de285b8af5a71d1d994a20c30f341211bdce14027d5d",
            "054ffe0e974cd9cb75cdbb49cabda9bc55d36e47e48f0cf8fcd5a568dfca089f",
        ),
    ] {
        receipt.finding.confidence = confidence;
        receipt.output.citations[0].digest = digest.into();
        receipt.output.citations[0].receipt_digest = receipt_digest.into();
        let input = inventory(&receipt);
        let qualification = qualify_documentation(&input);
        assert!(
            qualification.suppressed.is_empty(),
            "{confidence}: {:?}",
            qualification.suppressed
        );
        let output = documentation_output(
            true,
            &[DocumentationOutputScope {
                inventory: &input,
                qualification: &qualification,
                findings: &qualification.findings,
            }],
        );
        assert_eq!(output, receipt.output, "{confidence}");
    }
}

#[test]
fn wire_diagnostics_qualification_rejects_forged_or_orphan_inputs() {
    let (_, receipt) = receipt_fixture();
    let clean = inventory(&receipt);
    let assert_suppressed = |input: &DocumentationInventoryResult, reason| {
        let q = qualify_documentation(input);
        assert!(q.findings.is_empty() && q.sidecars.is_empty());
        assert!(q.suppressed.iter().all(|item| item.reason == reason));
        assert!(!q.suppressed.is_empty());
    };
    let mut cases = clean.clone();
    cases.candidates[0].receipt_digest = None;
    assert_suppressed(&cases, "forged documentation candidate");
    cases = clean.clone();
    cases.assessments[0].digest = "wrong".into();
    assert_suppressed(&cases, "forged documentation assessment");
    cases = clean.clone();
    cases.claims.push(cases.claims[0].clone());
    assert_suppressed(&cases, "duplicate documentation identity");
    cases = clean.clone();
    cases.claims[0].candidate_id = "orphan".into();
    assert_suppressed(&cases, "orphan documentation claim");
    cases = clean.clone();
    cases.links[0].evidence_id = "foreign".into();
    assert_suppressed(&cases, "foreign or duplicate documentation evidence");
    cases = clean;
    cases.evidence.push(cases.evidence[0].clone());
    assert_suppressed(&cases, "extra or duplicate documentation evidence");
}

fn variant(
    receipt: &ReceiptFixture,
    index: usize,
    evidence_id: String,
    excerpt: String,
) -> DocumentationInventoryResult {
    let mut input = inventory(receipt);
    let candidate = &mut input.candidates[0];
    candidate.finding.id = format!("f-{index:02}");
    candidate.candidate_id = format!("c-{index:02}");
    candidate.canonical_finding_id = candidate.finding.id.clone();
    candidate.group_id = format!("group-{index:02}");
    let claim = &mut input.claims[0];
    claim.candidate_id = candidate.candidate_id.clone();
    claim.claim_id = documentation_claim_id(&candidate.group_id, &claim.span);
    candidate.claims = vec![claim.clone()];
    input.evidence[0].evidence_id = evidence_id.clone();
    input.evidence[0].excerpt = excerpt.clone();
    input.links[0] = DocumentationLink {
        claim_id: claim.claim_id.clone(),
        evidence_id: evidence_id.clone(),
    };
    input.assessments[0] = DocumentationAssessment {
        claim_id: claim.claim_id.clone(),
        candidate_id: candidate.candidate_id.clone(),
        digest: candidate.receipt_digest.clone().unwrap(),
        result: DocumentationDisposition::Affirmative {
            evidence_id,
            excerpt,
        },
    };
    input
}

#[test]
fn wire_diagnostics_large_inventory_qualifies_and_keeps_the_bounded_prefix() {
    let (_, receipt) = receipt_fixture();
    let excerpt = "\"\\é\n".repeat(1_365);
    let mut input = variant(&receipt, 499, "shared".into(), excerpt.clone());
    for i in (0..499).rev() {
        let id = if i <= 1 {
            "shared".into()
        } else {
            format!("e-{i:02}")
        };
        let next = variant(&receipt, i, id, excerpt.clone());
        input.candidates.extend(next.candidates);
        input.claims.extend(next.claims);
        input.links.extend(next.links);
        input.assessments.extend(next.assessments);
        if i > 1 {
            input.evidence.extend(next.evidence);
        }
    }
    let qualification = qualify_documentation(&input);
    assert!(qualification.suppressed.is_empty());
    assert_eq!(qualification.findings.len(), 500);
    for ((candidate, link), sidecar) in input
        .candidates
        .iter()
        .zip(&input.links)
        .zip(&qualification.sidecars)
    {
        assert_eq!(sidecar.candidate_id, candidate.candidate_id);
        assert_eq!(sidecar.links, std::slice::from_ref(link));
        assert_eq!(sidecar.evidence[0].evidence_id, link.evidence_id);
    }
    let output = documentation_output(
        true,
        &[DocumentationOutputScope {
            inventory: &input,
            qualification: &qualification,
            findings: &qualification.findings,
        }],
    );
    let bytes = serde_json::to_vec(&output).unwrap();
    assert!(bytes.len() <= DOCUMENTATION_OUTPUT_MAX_BYTES);
    assert_eq!(output.citations.len(), 12);
    assert_eq!(output.evidence.len(), 11);
    assert_eq!(output.omitted.citations, 488);
    assert_eq!(output.omitted.evidence, 487);
    assert_eq!(output.citations[0].claims[0].evidence_id, "shared");
    assert_eq!(output.citations[1].claims[0].evidence_id, "shared");
    assert_eq!(output.citations.last().unwrap().finding_id, "f-101");
    validate_documentation_output(&serde_json::from_slice(&bytes).unwrap()).unwrap();

    let next = qualification
        .findings
        .iter()
        .find(|finding| finding.id == "f-102")
        .unwrap();
    let next_only = documentation_output(
        true,
        &[DocumentationOutputScope {
            inventory: &input,
            qualification: &qualification,
            findings: std::slice::from_ref(next),
        }],
    );
    let mut larger = output;
    larger.citations.extend(next_only.citations);
    larger.evidence.extend(next_only.evidence);
    larger.omitted.citations -= 1;
    larger.omitted.evidence -= 1;
    assert!(serde_json::to_vec(&larger).unwrap().len() > DOCUMENTATION_OUTPUT_MAX_BYTES);
}

#[test]
fn wire_diagnostics_projection_bounds_whole_bundles_and_suppresses_conflicts() {
    let (_, receipt) = receipt_fixture();
    let inputs: Vec<_> = (0..20)
        .rev()
        .map(|i| variant(&receipt, i, format!("e-{i:02}"), "é".repeat(6_000)))
        .collect();
    let qualifications: Vec<_> = inputs.iter().map(qualify_documentation).collect();
    let scopes: Vec<_> = inputs
        .iter()
        .zip(&qualifications)
        .map(|(inventory, qualification)| DocumentationOutputScope {
            inventory,
            qualification,
            findings: &qualification.findings,
        })
        .collect();
    let output = documentation_output(true, &scopes);
    let bytes = serde_json::to_vec(&output).unwrap();
    assert!(bytes.len() <= DOCUMENTATION_OUTPUT_MAX_BYTES);
    assert_eq!(output.citations.len(), 10);
    assert_eq!(output.omitted.citations, 10);
    assert_eq!(output.omitted.evidence, 10);
    for (i, (citation, evidence)) in output.citations.iter().zip(&output.evidence).enumerate() {
        assert_eq!(citation.finding_id, format!("f-{i:02}"));
        assert_eq!(citation.claims[0].evidence_id, evidence.evidence_id);
    }
    validate_documentation_output(&serde_json::from_slice(&bytes).unwrap()).unwrap();

    let mut left = variant(&receipt, 0, "shared".into(), "one".into());
    let right = variant(&receipt, 1, "shared".into(), "two".into());
    let q1 = qualify_documentation(&left);
    let q2 = qualify_documentation(&right);
    let output = documentation_output(
        true,
        &[
            DocumentationOutputScope {
                inventory: &left,
                qualification: &q1,
                findings: &q1.findings,
            },
            DocumentationOutputScope {
                inventory: &right,
                qualification: &q2,
                findings: &q2.findings,
            },
        ],
    );
    assert!(output.citations.is_empty() && output.evidence.is_empty());
    let diagnostic = output.diagnostics.unwrap();
    assert!(!diagnostic.inventory_complete);
    assert_eq!(diagnostic.suppression_reasons["failed"], 1);

    left.complete = false;
    left.conflicting_evidence_ids.push("shared".into());
    let mut q = qualify_documentation(&left);
    let output = documentation_output(
        true,
        &[DocumentationOutputScope {
            inventory: &left,
            qualification: &q,
            findings: &q.findings,
        }],
    );
    assert!(output.citations.is_empty() && output.evidence.is_empty());
    let diagnostic = output.diagnostics.unwrap();
    assert!(!diagnostic.inventory_complete);
    assert_eq!(diagnostic.suppression_reasons["missing_evidence"], 1);
    assert_eq!(diagnostic.suppression_reasons["failed"], 0);
    // Even directly supplied qualification cannot publish known conflicting evidence.
    q.findings = q1.findings;
    q.sidecars = q1.sidecars;
    let output = documentation_output(
        true,
        &[DocumentationOutputScope {
            inventory: &left,
            qualification: &q,
            findings: &q.findings,
        }],
    );
    assert!(output.citations.is_empty());
}

fn many_bundles(base: &DocumentationOutput) -> Value {
    let mut over = base.clone();
    for index in 0..13 {
        let mut item = base.evidence[0].clone();
        item.evidence_id = format!("e-{index:02}");
        item.excerpt = "x".repeat(12 * 1024);
        let mut citation = base.citations[0].clone();
        citation.candidate_id = format!("c-{index:02}");
        citation.claims[0].evidence_id = item.evidence_id.clone();
        over.evidence.push(item);
        over.citations.push(citation);
    }
    serde_json::to_value(over).unwrap()
}

#[test]
fn wire_diagnostics_machine_paths_reject_bad_sidecars_before_emission_or_persistence() {
    let (_, receipt) = receipt_fixture();
    let valid = serde_json::to_value(&receipt.output).unwrap();
    let mut invalid = valid.clone();
    invalid["citations"][0]["claims"][0]["evidence_id"] = json!("missing");
    let oversize = many_bundles(&receipt.output);
    assert!(serde_json::to_vec(&oversize).unwrap().len() > DOCUMENTATION_OUTPUT_MAX_BYTES);
    let start = json!({"type":"run.started","mode":"changes","repo":"o/r","profile":"standard","reason":"fixture","plan":{"chunks":0,"reviewers":[],"samples":{},"review_runs":0}});
    let event = |doc| json!({ "type":"documentation.updated", "documentation": doc });
    let persisted = RefCell::new(Vec::new());
    let mut sink = JsonEventSink::new(RUN, || TS.into(), Vec::new(), |_: &str| ());
    sink.set_persistence(|output| {
        let mut items = persisted.borrow_mut();
        let seq = items.len() + 1;
        items.push((seq, output.kind()));
        Ok::<_, String>(())
    });
    sink.emit(&start).unwrap();
    let mut final_result: Value = serde_json::from_slice(&fixture("protocol/final.json")).unwrap();
    // This test exercises the documentation payload, not internal finding fields.
    final_result["findings"][0]
        .as_object_mut()
        .unwrap()
        .remove("verifier_reason");
    write_final_json(Vec::new(), &final_result).unwrap();
    for bad in [invalid, oversize] {
        let mut stdout = Vec::new();
        final_result["documentation"] = bad.clone();
        assert!(write_final_json(&mut stdout, &final_result).is_err());
        assert!(stdout.is_empty());
        assert!(sink.emit(&event(bad)).is_err());
        assert_eq!(persisted.borrow().len(), 1);
    }
    final_result["documentation"] = valid.clone();
    let mut stdout = Vec::new();
    write_final_json(&mut stdout, &final_result).unwrap();
    assert!(!stdout.is_empty());
    sink.emit(&event(valid)).unwrap();
    let persisted = persisted.borrow();
    assert_eq!(
        persisted
            .iter()
            .map(|(sequence, _)| *sequence)
            .collect::<Vec<_>>(),
        [1, 2]
    );
    assert_eq!(
        String::from_utf8(sink.into_writer())
            .unwrap()
            .lines()
            .count(),
        2
    );
}

#[test]
fn wire_diagnostics_documentation_render_status_and_literal_evidence() {
    let (_, receipt) = receipt_fixture();
    let input: ReviewInput = serde_json::from_value(json!({"repo":"fixture/cafe","cwd":".","mode":"staged","base_sha":"base","head_sha":"head","hunks":[],"changed_files":[]})).unwrap();
    let findings = std::slice::from_ref(&receipt.finding);
    for (doc, status) in [
        (DocumentationOutput::empty(false), "disabled"),
        (DocumentationOutput::empty(true), "unavailable"),
    ] {
        let report = render_report(
            &input,
            findings,
            &ReportOptions {
                documentation: Some(&doc),
                ..Default::default()
            },
        );
        let summary = render_pr_summary(&PrSummaryInput {
            documentation: Some(&doc),
            ..Default::default()
        });
        assert!(report.contains(&format!("\n## Documentation\n\nStatus: {status}\n")));
        assert!(summary.contains(&format!("\n### Documentation\n\nStatus: {status}")));
    }
    let mut doc = receipt.output;
    doc.evidence[0].excerpt =
        "<tag>& @user https://example.test/a www.example.test\n\u{007f}ok".into();
    doc.diagnostics.as_mut().unwrap().inventory_complete = false;
    let report = render_report(
        &input,
        findings,
        &ReportOptions {
            documentation: Some(&doc),
            ..Default::default()
        },
    );
    let summary = render_pr_summary(&PrSummaryInput {
        findings,
        inline: findings,
        documentation: Some(&doc),
        ..Default::default()
    });
    let escaped =
        "<pre><code>&lt;tag&gt;&amp; @\u{200b}user [url omitted] [url omitted]  ok</code></pre>";
    let diagnostics = concat!(
        "Status: enabled\nCandidates: repository-only 0; external 1; unknown 0\n",
        "Claims: 1; assessments affirmative 1, negative 0, unknown 0, missing 0\n",
        "HTTP: 1 attempted, 0 deduped, 0 failures, 0 omitted, 0 unusable\n",
    );
    let evidence = format!(
        concat!(
            "Evidence evidence-1 · fixture 1.0.0\nSource: fixture-source\n",
            "Retrieved: 2025-02-03T04:05:06.789Z\nFramed digest: {}\n",
            "External reference data:\n{}\n\n",
        ),
        "d".repeat(64),
        escaped
    );
    assert_eq!(
        report,
        format!(
            concat!(
                "# revu staged report\n\nBase: base\nHead: head\n\n",
                "## high — src/café\\-🦊\\.ts:2 — Café 🦊 \\<check\\> — evidence:evidence-1\n\n",
                "Replace 🦊 with a guarded check. @example `code`\n\nConfidence: 0.875\n\n\n",
                "## Documentation\n\n{}\nEvidence\n\n{}",
            ),
            diagnostics, evidence
        )
    );
    let (_, documentation) = summary.split_once("### Documentation").unwrap();
    let (documentation, _) = documentation.split_once("\n<details>\n").unwrap();
    assert_eq!(
        documentation,
        format!(
            concat!(
                "\n\n{}\n<details><summary>Documentation details</summary>\n\n",
                "Inline finding → evidence\n- finding-1 → evidence-1\n\n{}</details>\n",
            ),
            diagnostics, evidence
        )
    );
}
