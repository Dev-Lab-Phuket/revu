use std::{
    collections::{HashMap, HashSet, VecDeque},
    fs,
    time::Duration,
};

use revu_core::{
    runner::RunUsage,
    types::{Billing, DiffHunk, Finding, FindingKind, FindingSource, ReviewInput},
};
use revu_engine::{
    input::pack::whole_comparison_pack,
    runner::{
        admission::AdmissionError,
        contracts::{
            BoxFuture, RunError, RunFailure, RunLimit, RunMeta, RunOptions, RunResult, Runner,
        },
        routing::RouteError,
    },
    stages::{
        documentation::{
            InventoryContributor, InventoryOptions, documentation_policy_digest,
            qualify_documentation, run_documentation_inventory,
        },
        equivalence::{
            EquivalenceRunOptions, equivalence_policy_digest, parse_equivalence_response,
            render_equivalence_prompt, run_equivalence_stage,
        },
        equivalence_source::read_equivalence_source,
        finding_equivalence::{
            Contributor, EligibilityReceipt, EquivalenceEligibility, PairVerdict,
            canonical_finding_key, group_equivalent_findings, prepare_equivalence_pairs,
        },
        walkthrough::{parse_walkthrough, run_comparison_walkthrough},
    },
    tools::policy::ToolPolicy,
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tempfile::tempdir;
use tokio_util::sync::CancellationToken;

const MODEL: &str = "fixture/model";
const TIMEOUT: Duration = Duration::from_secs(1);
const DOCS: &str = include_str!("../../../parity/stages/documentation/fixture.json");
const WALK: &str = include_str!("../../../parity/stages/walkthrough/fixture.json");
const EQ: &str = include_str!("../../../parity/stages/equivalence/fixture.json");

type Reply = Box<dyn FnOnce(&RunOptions<'_>) -> Result<RunResult, RunFailure> + Send>;
#[derive(Default)]
struct Fake {
    calls: Vec<String>,
    replies: VecDeque<Reply>,
    billing: Option<Billing>,
}
impl Runner for Fake {
    fn freeze_routes(&mut self, _: &[&str]) -> Result<(), RouteError> {
        Ok(())
    }
    fn signature(&self, _: &str, _: &str) -> Option<String> {
        None
    }
    fn execution_signature(&self, _: &str, _: &str) -> Option<String> {
        None
    }
    fn billing_for_model(&self, _: &str) -> Option<Billing> {
        self.billing
    }
    fn run<'a>(
        &'a mut self,
        options: RunOptions<'a>,
    ) -> BoxFuture<'a, Result<RunResult, RunFailure>> {
        self.calls.push(options.prompt.into());
        let reply = self
            .replies
            .pop_front()
            .expect("unexpected offline request");
        Box::pin(async move { reply(&options) })
    }
}
impl Fake {
    fn add(
        &mut self,
        f: impl FnOnce(&RunOptions<'_>) -> Result<RunResult, RunFailure> + Send + 'static,
    ) {
        self.replies.push_back(Box::new(f));
    }
}
fn digest(text: &str) -> String {
    revu_core::digest::lower_hex(&Sha256::digest(text.as_bytes()))
}
fn read_json(text: &str) -> Value {
    serde_json::from_str(text).unwrap()
}
fn text(row: &Value) -> &str {
    row.as_str().unwrap()
}
fn metadata(index: u64, cost: Option<f64>) -> RunMeta {
    RunMeta {
        usage: RunUsage {
            input: index * 10,
            output: 1,
            turns: 1,
            ..Default::default()
        },
        steps: 1,
        cost_reported: cost,
        endpoint: Some(format!("actual-{index}")),
        billing: Some(if index == 2 {
            Billing::Subscription
        } else {
            Billing::Api
        }),
        ..Default::default()
    }
}

fn contributors(fixture: &Value) -> Vec<InventoryContributor> {
    fixture["contributors"]
        .as_array()
        .unwrap()
        .iter()
        .map(|row| InventoryContributor {
            finding: serde_json::from_value(row["finding"].clone()).unwrap(),
            task_id: text(&row["task_id"]).into(),
            raw_id: Some(text(&row["raw_id"]).into()),
            canonical_finding_id: None,
            canonical_finding: None,
            ineligible: false,
        })
        .collect()
}
fn inventory_ids(prompt: &str) -> Vec<String> {
    let roster = prompt
        .lines()
        .find(|line| line.starts_with("[{\"candidate_id\":\"documentation-"))
        .unwrap();
    read_json(roster)
        .as_array()
        .unwrap()
        .iter()
        .map(|row| text(&row["candidate_id"]).into())
        .collect()
}
fn inventory_reply(ids: &[String], invalid: bool) -> String {
    let rows: Vec<_> = ids
        .iter()
        .enumerate()
        .map(|(n, id)| {
            json!({"candidate_id": id,
        "classification": if invalid && n == 1 { "bad" } else { "repository_only" }, "claims": []})
        })
        .collect();
    json!(rows).to_string()
}
fn doc_options<'a>(
    contributors: &'a [InventoryContributor],
    root: &'a std::path::Path,
    approved: &'a HashSet<String>,
    cancel: &'a CancellationToken,
) -> InventoryOptions<'a> {
    InventoryOptions {
        contributors,
        root,
        approved_packages: approved,
        provider: None,
        model: MODEL,
        candidate_prefix: "documentation",
        max_turns: Some(2),
        tool_budget: Some(0),
        timeout: TIMEOUT,
        transport_retries: true,
        telemetry: None,
        variant: None,
        cancel,
    }
}

#[tokio::test]
async fn stages_documentation_equivalence_inventory_roster_and_attempts() {
    let fixture = read_json(DOCS);
    let contributors = contributors(&fixture);
    // The retired capture predates the real-only no-lookup rule.
    assert_ne!(documentation_policy_digest(), fixture["policy_digest"]);
    assert_eq!(
        documentation_policy_digest(),
        "d7c7dd7367496c85e73bb9db96bdde977a1752b0bc944211a6a2bd4b04e61951"
    );
    let root = tempdir().unwrap();
    let cancel = CancellationToken::new();
    let approved = HashSet::new();
    let opts = doc_options(&contributors, root.path(), &approved, &cancel);
    for case in fixture["cases"].as_array().unwrap() {
        let mut runner = Fake::default();
        for (index, expected) in case["requests"]
            .as_array()
            .unwrap()
            .iter()
            .cloned()
            .enumerate()
        {
            let cost =
                (index != 1 || case["includeCost"] == true).then_some((index + 1) as f64 / 8.0);
            runner.add(move |options| {
                let ids = inventory_ids(options.prompt);
                assert_eq!(json!(ids), expected["candidates"]);
                assert_eq!(options.finalize_on_limit, expected["finalize"]);
                if index == 1 {
                    assert!(
                        options
                            .prompt
                            .contains("invalid inventory candidate schema")
                    );
                }
                Ok(RunResult {
                    text: inventory_reply(&ids, index == 0),
                    meta: metadata(index as u64 + 1, cost),
                })
            });
        }
        let result = run_documentation_inventory(&mut runner, &opts)
            .await
            .unwrap();
        assert!(runner.replies.is_empty());
        let roster: Vec<_> = result.inventory.candidates.iter().map(|c| {
            let mut row = json!({"candidate_id": c.candidate_id, "digest": c.digest, "canonical_finding_id": c.canonical_finding_id, "kind": c.kind});
            if let Some(reason) = &c.suppression_reason { row["suppression_reason"] = json!(reason); }
            row
        }).collect();
        assert_eq!(json!(roster), case["roster"]);
        for (actual, expected) in result
            .batches
            .iter()
            .zip(case["batches"].as_array().unwrap())
        {
            assert_eq!(actual.task_id, expected["task_id"]);
            assert_eq!(json!(actual.failed), expected["failed"]);
            assert_eq!(
                json!(actual.accounting.cost_reported()),
                expected["cost_reported"]
            );
        }
        assert_eq!(
            json!(result.accounting.attempt_costs),
            case["attempt_costs"]
        );
        assert_eq!(
            json!(result.accounting.cost_reported()),
            case["cost_reported"]
        );
        assert_eq!(json!(result.accounting.usage), case["usage"]);
        assert_eq!(json!(result.accounting.tokens_est), case["tokens_est"]);
        assert_eq!(json!(result.inventory.task_counts), case["task_counts"]);
        assert_eq!(json!(result.inventory.complete), case["complete"]);
        let qualified = qualify_documentation(&result.inventory);
        assert_eq!(
            json!(qualified.findings.iter().map(|f| &f.id).collect::<Vec<_>>()),
            case["qualified"]
        );
        assert_eq!(
            json!(
                qualified
                    .sidecars
                    .iter()
                    .map(|s| &s.receipt.candidate_id)
                    .collect::<Vec<_>>()
            ),
            case["sidecars"]
        );
    }
}

#[tokio::test]
async fn stages_documentation_equivalence_inventory_failed_repair_preserves_siblings() {
    let fixture = read_json(DOCS);
    let contributors = contributors(&fixture);
    let root = tempdir().unwrap();
    let approved = HashSet::new();
    for mode in ["timeout", "fatal", "cancel"] {
        let mut runner = Fake::default();
        let cancel = CancellationToken::new();
        let opts = doc_options(&contributors, root.path(), &approved, &cancel);
        runner.add(|opts| {
            Ok(RunResult {
                text: inventory_reply(&inventory_ids(opts.prompt), true),
                meta: metadata(1, Some(0.125)),
            })
        });
        runner.add(move |opts| {
            assert!(!opts.finalize_on_limit);
            let kind = match mode {
                "fatal" => RunError::Policy(AdmissionError::Ownership),
                "cancel" => {
                    opts.cancel.cancel();
                    RunError::Aborted
                }
                _ => RunError::Limit(RunLimit::Timeout),
            };
            Err(RunFailure {
                kind,
                meta: Box::new(metadata(2, None)),
            })
        });
        if mode == "timeout" {
            runner.add(|opts| {
                Ok(RunResult {
                    text: inventory_reply(&inventory_ids(opts.prompt), false),
                    meta: metadata(3, Some(0.25)),
                })
            });
        }
        let result = run_documentation_inventory(&mut runner, &opts).await;
        let result = if mode == "fatal" {
            *result.unwrap_err().partial
        } else {
            result.unwrap()
        };
        assert_eq!(runner.calls.len(), if mode == "timeout" { 3 } else { 2 });
        assert_eq!(result.inventory.task_counts.planned, 2);
        assert_eq!(
            result.inventory.task_counts.completed,
            if mode == "timeout" { 2 } else { 1 }
        );
        assert_eq!(result.inventory.task_counts.failed, 1);
        assert_eq!(
            result.accounting.usage.input,
            if mode == "timeout" { 60 } else { 30 }
        );
        assert_eq!(result.accounting.cost_reported(), None);
        assert!(!result.inventory.complete);
        assert_eq!(
            qualify_documentation(&result.inventory).findings.len(),
            if mode == "timeout" { 5 } else { 4 }
        );
    }
}

fn input(files: Vec<String>, hunks: Vec<DiffHunk>) -> ReviewInput {
    serde_json::from_value(json!({"repo":"fixture/repo", "cwd":"/fixture", "mode":"pr", "base_sha":"base", "head_sha":"head",
        "changed_files": files, "hunks": hunks })).unwrap()
}
fn hunk(file: &str, body: impl Into<String>, line: u64) -> DiffHunk {
    DiffHunk {
        file: file.into(),
        text: body.into(),
        new_start: line,
        new_lines: 1,
        added_lines: vec![line],
    }
}

#[tokio::test]
async fn stages_documentation_equivalence_walkthrough_scoped_prompt_and_omissions() {
    let fixture = read_json(WALK);
    let changed: Vec<String> = serde_json::from_value(fixture["changed_files"].clone()).unwrap();
    for raw in fixture["invalid"].as_array().unwrap() {
        assert!(parse_walkthrough(text(raw), &changed).is_none());
    }
    let cancel = CancellationToken::new();
    for case in fixture["cases"].as_array().unwrap() {
        let (input, response) = match text(&case["name"]) {
            "scope" => (
                input(
                    changed.clone(),
                    vec![
                        hunk("z.ts", "+second", 3),
                        hunk("a.ts", "+alpha", 1),
                        hunk("z.ts", "+first", 1),
                        hunk("foreign.ts", "+excluded", 1),
                    ],
                ),
                text(&fixture["reply"]),
            ),
            "boundary" => (
                input(
                    vec!["z.ts".into(), "a.ts".into()],
                    vec![
                        hunk("z.ts", format!("+{}", "🙂".repeat(51_000)), 4),
                        hunk("a.ts", "+first", 1),
                    ],
                ),
                "{}",
            ),
            "exact_limit" => (
                input(
                    vec!["a.ts".into()],
                    vec![hunk("a.ts", format!("+{}xxxxxx", "🙂".repeat(49_955)), 1)],
                ),
                "{}",
            ),
            "header_only" => (
                input(
                    (0..25)
                        .rev()
                        .map(|i| format!("{i:02}-{}.ts", "x".repeat(9000)))
                        .collect(),
                    vec![],
                ),
                "{}",
            ),
            _ => panic!("unlisted fixture"),
        };
        use revu_engine::input::{
            chunk::{ChunkMeta, ChunkWork, ReviewChunk, RulesByFile, RuntimeChunkMeta},
            pack::{InputPackContext, assemble_input_pack},
        };
        let scoped_files = vec![input.changed_files[0].clone()];
        let scoped = input.with_changes(
            input
                .hunks
                .iter()
                .filter(|h| h.file == scoped_files[0])
                .cloned()
                .collect(),
            scoped_files.clone(),
        );
        let chunk = ReviewChunk {
            input: scoped.clone(),
            target_base_sha: None,
            chunk: RuntimeChunkMeta::new(ChunkMeta {
                id: "fixture".into(),
                index: 1,
                total: 2,
                files: scoped_files,
                other_files: Vec::new(),
            }),
            work: ChunkWork::ordinary("fixture"),
        };
        let rules = RulesByFile::new();
        let context = InputPackContext {
            chunk: Some(&chunk),
            ..Default::default()
        };
        let before = assemble_input_pack(&scoped, &rules, &context);
        let pack = whole_comparison_pack(&input);
        assert_eq!(digest(&pack.text), case["pack_sha256"]);
        assert_eq!(json!(pack.text.len()), case["pack_bytes"]);
        assert_eq!(json!(pack.omitted_files), case["omitted_files"]);
        assert_eq!(json!(pack.truncated), case["truncated"]);
        let response = response.to_owned();
        let expected = case["prompt_sha256"].clone();
        let mut runner = Fake::default();
        runner.add(move |opts| {
            assert_eq!(digest(opts.prompt), expected);
            assert_eq!(opts.max_turns, Some(6));
            Ok(RunResult {
                text: response,
                meta: RunMeta {
                    cost_reported: Some(0.25),
                    usage: RunUsage {
                        input: 7,
                        cache_read: 1,
                        output: 3,
                        turns: 1,
                        ..Default::default()
                    },
                    ..Default::default()
                },
            })
        });
        let result = run_comparison_walkthrough(&input, &mut runner, MODEL, TIMEOUT, &cancel)
            .await
            .unwrap();
        let rows = result.rows.map(|rows| {
            rows.iter()
                .map(|r| json!({ "path": r.path, "change": r.change, "reason": r.reason }))
                .collect::<Vec<_>>()
        });
        assert_eq!(json!(rows), case["result"]["rows"]);
        assert_eq!(json!(result.note), case["result"]["note"]);
        assert_eq!(assemble_input_pack(&scoped, &rules, &context), before);
        assert_eq!(digest(&before), case["chunk_sha256"]);
        assert_eq!(
            json!(result.accounting.attempt_costs),
            case["result"]["attempt_costs"]
        );
        assert_eq!(runner.calls.len(), 1);
    }
}

fn equivalence_eligibility(findings: &[Finding]) -> HashMap<String, EquivalenceEligibility> {
    findings
        .iter()
        .map(|f| {
            (
                canonical_finding_key(f),
                EquivalenceEligibility {
                    receipt: EligibilityReceipt::Verified,
                    contributors_complete: true,
                    contributors: vec![Contributor {
                        identity: "same-sample".into(),
                        custom_agent_name: Some("Review agent".into()),
                    }],
                },
            )
        })
        .collect()
}
fn eq_options(cancel: &CancellationToken) -> EquivalenceRunOptions<'_> {
    EquivalenceRunOptions {
        model: MODEL,
        timeout: TIMEOUT,
        variant: None,
        telemetry: None,
        cancel,
    }
}

#[tokio::test]
async fn stages_documentation_equivalence_source_pairs_prompt_and_clique() {
    let fixture = read_json(EQ);
    let root = tempdir().unwrap();
    fs::write(root.path().join("source.ts"), text(&fixture["source"])).unwrap();
    std::os::unix::fs::symlink("source.ts", root.path().join("alias.ts")).unwrap();
    fs::create_dir(root.path().join("real")).unwrap();
    fs::write(root.path().join("real/file.ts"), "text").unwrap();
    std::os::unix::fs::symlink("real", root.path().join("alias")).unwrap();
    fs::write(root.path().join("invalid.ts"), [0, 255]).unwrap();
    fs::write(root.path().join("large.ts"), vec![b'a'; 1024 * 1024 + 1]).unwrap();
    let policy = ToolPolicy::new(&["ignored.ts".into()], None);
    fs::write(root.path().join("ignored.ts"), "ignored").unwrap();
    for path in [
        "../source.ts",
        "alias.ts",
        "alias/file.ts",
        "real",
        "real//file.ts",
        "invalid.ts",
        "large.ts",
        "ignored.ts",
    ] {
        assert!(
            read_equivalence_source(root.path(), path, &policy).is_none(),
            "{path}"
        );
    }
    let findings: Vec<Finding> = serde_json::from_value(fixture["findings"].clone()).unwrap();
    let mut pairs = prepare_equivalence_pairs(
        root.path(),
        &findings,
        &equivalence_eligibility(&findings),
        &policy,
    );
    assert_eq!(pairs.omitted, 0);
    // The retired capture predates the cross-file rule, so pin the new policy here.
    assert_ne!(equivalence_policy_digest(), fixture["policy_digest"]);
    assert_eq!(
        equivalence_policy_digest(),
        "becd395c8b14afbf0141beca7e9126b7b7576e96941a8622b41bc97c49cff1a0"
    );
    assert_eq!(
        json!(
            pairs
                .pairs
                .iter()
                .map(|p| json!({"id": p.id, "payload": p.payload}))
                .collect::<Vec<_>>()
        ),
        fixture["pairs"]
    );
    let response = fixture["judgments"]
        .as_array()
        .unwrap()
        .iter()
        .map(|row| json!({"pair_id":row[0],"verdict":row[1],"reason":"bounded comparison"}))
        .collect::<Vec<_>>();
    let ids = pairs
        .pairs
        .iter()
        .map(|p| p.id.as_str())
        .collect::<Vec<_>>();
    assert!(
        parse_equivalence_response(
            &json!([response[0], response[0], response[2]]).to_string(),
            &ids
        )
        .is_none()
    );
    let prompt = "a7269f0520d3996ef5b194437d7e0ee292b18438c3eaae86e31213ae6eaedabe";
    let usage = serde_json::from_value(fixture["usage"].clone()).unwrap();
    let cancel = CancellationToken::new();
    let mut runner = Fake::default();
    runner.add(move |opts| {
        assert_eq!(digest(opts.prompt), prompt);
        assert_eq!(
            (
                opts.max_turns,
                opts.tool_budget,
                opts.finalize_on_limit,
                opts.transport_retries
            ),
            (Some(1), Some(0), false, false)
        );
        Ok(RunResult {
            text: json!(response).to_string(),
            meta: RunMeta {
                usage,
                steps: 1,
                cost_reported: Some(0.125),
                billing: Some(Billing::Api),
                endpoint: Some("actual-api".into()),
                ..Default::default()
            },
        })
    });
    let result = run_equivalence_stage(&pairs.pairs, &mut runner, &eq_options(&cancel))
        .await
        .unwrap();
    assert!(result.complete);
    assert_eq!(json!(result.accounting.usage), fixture["usage"]);
    assert_eq!(
        json!(result.accounting.cost_reported()),
        fixture["cost_reported"]
    );
    let groups = group_equivalent_findings(&findings, &pairs, &result.judgments, |_| true);
    assert_eq!(groups[0].contributors.len(), 1);
    let projected: Vec<_> = groups.iter().map(|g| json!({"id":g.finding.id,"seen_in":g.finding.seen_in,
        "custom_agent_name":g.finding.custom_agent_name,"fingerprints":g.fingerprints,"contributors_complete":g.contributors_complete})).collect();
    assert_eq!(json!(projected), fixture["groups"]);
    let many: Vec<_> = (0..8)
        .map(|i| {
            let mut f = findings[0].clone();
            f.id = format!("fixture-{i}");
            f.fingerprint = Some(f.id.clone());
            f.title = f.id.clone();
            f
        })
        .collect();
    let capped =
        prepare_equivalence_pairs(root.path(), &many, &equivalence_eligibility(&many), &policy);
    assert_eq!((capped.pairs.len(), capped.omitted), (20, 8));
    let mut capped_runner = Fake::default();
    for _ in 0..4 {
        capped_runner.add(|opts| {
            let roster = opts
                .prompt
                .lines()
                .find(|line| line.starts_with("[{\"pair_id\":"))
                .unwrap();
            let output: Vec<_> = read_json(roster)
                .as_array()
                .unwrap()
                .iter()
                .map(|p| json!({"pair_id":p["pair_id"],"verdict":"different","reason":"separate"}))
                .collect();
            assert_eq!(output.len(), 5);
            Ok(RunResult {
                text: json!(output).to_string(),
                meta: metadata(1, None),
            })
        });
    }
    let capped = run_equivalence_stage(&capped.pairs, &mut capped_runner, &eq_options(&cancel))
        .await
        .unwrap();
    assert_eq!(capped.task_counts.completed, 4);
    assert_eq!(capped.judgments.len(), 20);
    assert_eq!(capped.accounting.cost_reported(), None);
    pairs.pairs[0].source.digest = "0".repeat(64);
    assert_eq!(
        group_equivalent_findings(&findings, &pairs, &result.judgments, |_| true)[0]
            .fingerprints
            .len(),
        1
    );
    let omitted = run_equivalence_stage(&pairs.pairs, &mut runner, &eq_options(&cancel))
        .await
        .unwrap();
    assert!(!omitted.complete);
    assert!(omitted.requests.is_empty());
    assert_eq!(runner.calls.len(), 1);
}

#[test]
fn stages_documentation_equivalence_pairs_related_maintainability_findings_across_files() {
    let fixture = read_json(EQ);
    let root = tempdir().unwrap();
    for name in ["guard.ts", "context.ts", "reader.ts", "other.ts"] {
        fs::write(root.path().join(name), "line\n".repeat(60)).unwrap();
    }
    let policy = ToolPolicy::new(&[], None);
    let base: Finding = serde_json::from_value(fixture["findings"][0].clone()).unwrap();
    let make = |id: &str, file: &str, line: u64, body: &str, source: FindingSource| {
        let mut f = base.clone();
        f.id = id.into();
        f.fingerprint = Some(id.into());
        f.title = id.into();
        f.file = file.into();
        f.line = line;
        f.end_line = None;
        f.rule_id = None;
        f.kind = FindingKind::Bug;
        f.source = source;
        f.body = body.into();
        f
    };
    let prepare = |findings: &[Finding]| {
        prepare_equivalence_pairs(
            root.path(),
            findings,
            &equivalence_eligibility(findings),
            &policy,
        )
    };
    let body = "`src/guard.ts:3–9` writes it and context.ts:4 declares it.";
    let findings = |source| {
        vec![
            make("guard", "guard.ts", 3, body, source),
            make("context", "context.ts", 40, body, source),
            // Prose such as request.auth is not a file reference.
            make(
                "other",
                "other.ts",
                5,
                "request.auth and a.b differ.",
                source,
            ),
        ]
    };
    let related = findings(FindingSource::Maintainability);
    let prepared = prepare(&related);
    assert_eq!((prepared.pairs.len(), prepared.omitted), (1, 0));
    let pair = &prepared.pairs[0];
    assert_eq!(
        (pair.left.id.as_str(), pair.right.id.as_str()),
        ("context", "guard")
    );
    let payload = read_json(&pair.payload);
    assert_eq!(payload["source"]["start"], 20);
    assert_eq!(payload["related_source"]["start"], 1);
    let prompt = render_equivalence_prompt(&prepared.pairs).unwrap();
    assert!(prompt.contains("related_source"));
    let same = HashMap::from([(pair.id.clone(), PairVerdict::Same)]);
    let groups = group_equivalent_findings(&related, &prepared, &same, |_| true);
    assert_eq!(groups.len(), 2);
    assert!(groups.iter().any(
        |group| group.fingerprints.contains("guard") && group.fingerprints.contains("context")
    ));

    // Tampered evidence invalidates the pair, as it does for nearby pairs.
    let mut tampered = prepare(&related);
    tampered.pairs[0].related_source.as_mut().unwrap().digest = "0".repeat(64);
    assert_eq!(
        group_equivalent_findings(&related, &tampered, &same, |_| true).len(),
        3
    );
    // Other reviewers keep the nearby-only rule.
    assert!(
        prepare(&findings(FindingSource::Correctness))
            .pairs
            .is_empty()
    );
    // Going past the pair limit leaves findings separate without reporting a gap.
    let many: Vec<_> = (0..8)
        .map(|i| {
            make(
                &format!("many-{i}"),
                ["guard.ts", "context.ts"][i % 2],
                1 + (i as u64 / 2) * 14,
                body,
                FindingSource::Maintainability,
            )
        })
        .collect();
    let capped = prepare(&many);
    assert_eq!(
        (capped.pairs.len(), capped.omitted, capped.related_omitted),
        (20, 0, 8)
    );
    // The same names in different directories are different files.
    let cites = |package: &str| {
        format!("packages/{package}/index.ts:1 repeats packages/{package}/types.ts:2.")
    };
    let packages = vec![
        make(
            "a",
            "guard.ts",
            3,
            &cites("a"),
            FindingSource::Maintainability,
        ),
        make(
            "b",
            "context.ts",
            3,
            &cites("b"),
            FindingSource::Maintainability,
        ),
    ];
    assert!(prepare(&packages).pairs.is_empty());
    // One short citation cannot stand in for several different files.
    let ambiguous = vec![
        make(
            "many-paths",
            "guard.ts",
            3,
            "p/index.ts, q/index.ts, r/index.ts and types.ts:1.",
            FindingSource::Maintainability,
        ),
        make(
            "short-paths",
            "context.ts",
            3,
            "index.ts:1, p/types.ts, q/types.ts and r/types.ts.",
            FindingSource::Maintainability,
        ),
    ];
    assert!(prepare(&ambiguous).pairs.is_empty());
    // Pairs whose source cannot be read do not use up the limit.
    let mut unreadable: Vec<_> = (0..7)
        .map(|i| {
            make(
                &format!("gone-{i}"),
                &format!("gone-{i}.ts"),
                1,
                "a/one.ts, a/two.ts, a/three.ts and a/four.ts.",
                FindingSource::Maintainability,
            )
        })
        .collect();
    assert!(prepare(&unreadable).pairs.is_empty());
    let partly = "b/one.ts, b/two.ts and b/three.ts.";
    for file in ["guard.ts", "context.ts"] {
        unreadable.push(make(file, file, 3, partly, FindingSource::Maintainability));
    }
    let readable = prepare(&unreadable);
    assert_eq!((readable.pairs.len(), readable.related_omitted), (1, 21));
    // A label and a number is not a file reference.
    let labels = ["guard.ts", "context.ts"].map(|file| {
        let body = "timeout:30 and retries:2 are repeated.";
        make(file, file, 3, body, FindingSource::Maintainability)
    });
    assert!(prepare(&labels).pairs.is_empty());
    // A related match joins a nearby group only when it agrees with all of it.
    let mixed = vec![
        make("c", "context.ts", 3, body, FindingSource::Maintainability),
        make("a", "guard.ts", 3, body, FindingSource::Maintainability),
        make("b", "guard.ts", 5, body, FindingSource::Maintainability),
    ];
    let prepared = prepare(&mixed);
    assert_eq!(prepared.pairs.len(), 3);
    for (all_agree, expected) in [(false, vec![1, 2]), (true, vec![3])] {
        let judgments: HashMap<_, _> = prepared
            .pairs
            .iter()
            .map(|pair| {
                let split = pair.left.id == "c" && pair.right.id == "b";
                let verdict = if split && !all_agree {
                    PairVerdict::Different
                } else {
                    PairVerdict::Same
                };
                (pair.id.clone(), verdict)
            })
            .collect();
        let groups = group_equivalent_findings(&mixed, &prepared, &judgments, |_| true);
        let sizes: Vec<_> = groups.iter().map(|g| g.fingerprints.len()).collect();
        assert_eq!(sizes, expected);
    }
    // Agreement can mix both kinds: here only the outer two are not nearby.
    let chain = [1, 12, 24].map(|line| {
        let id = format!("line-{line}");
        make(&id, "guard.ts", line, body, FindingSource::Maintainability)
    });
    let prepared = prepare(&chain);
    let same = prepared
        .pairs
        .iter()
        .map(|pair| (pair.id.clone(), PairVerdict::Same))
        .collect();
    assert_eq!(prepared.pairs.len(), 3);
    let groups = group_equivalent_findings(&chain, &prepared, &same, |_| true);
    assert_eq!(groups.len(), 1);
    // Nearby pairs that cannot be read leave their requests to related ones.
    let mut blocked: Vec<_> = (0..8)
        .map(|i| {
            let id = format!("blocked-{i}");
            make(&id, "gone.ts", 1, "Nothing.", FindingSource::Correctness)
        })
        .collect();
    let accented = "src/café.ts:1 and src/règles.ts:2 repeat it.";
    for file in ["guard.ts", "context.ts"] {
        blocked.push(make(
            file,
            file,
            3,
            accented,
            FindingSource::Maintainability,
        ));
    }
    let blocked = prepare(&blocked);
    assert_eq!((blocked.pairs.len(), blocked.omitted), (1, 28));
    // A bare name counts when a finding is in that file. Full paths of two files
    // with findings are never the same file, even if one ends with the other.
    let bare = "`guard.ts` and `context.ts` both declare it.";
    let bare = ["guard.ts", "context.ts"]
        .map(|file| make(file, file, 3, bare, FindingSource::Maintainability));
    assert_eq!(prepare(&bare).pairs.len(), 1);
    fs::create_dir(root.path().join("nested")).unwrap();
    let nested: Vec<_> = ["guard.ts", "context.ts"]
        .into_iter()
        .flat_map(|name| [name.to_owned(), format!("nested/{name}")])
        .map(|file| {
            fs::write(root.path().join(&file), "line\n".repeat(60)).unwrap();
            let folder = file.rsplit_once('/').map_or("", |_| "nested/");
            let body = format!("{folder}guard.ts:3 and {folder}context.ts:3 differ.");
            make(&file, &file, 3, &body, FindingSource::Maintainability)
        })
        .collect();
    let nested = prepare(&nested);
    assert_eq!((nested.pairs.len(), nested.related_omitted), (2, 0));
    // Only the first findings are searched, and nearby pairs keep their count.
    let crowd: Vec<_> = (0..202)
        .map(|i| {
            make(
                &format!("crowd-{i}"),
                "guard.ts",
                1,
                "No files cited.",
                FindingSource::Maintainability,
            )
        })
        .collect();
    assert_eq!(prepare(&crowd).omitted, 202 * 201 / 2 - 20);
}

mod integration {
    use super::*;

    use revu_core::{
        cost::{Prices, aggregate_run_costs, real_spend_cost},
        runner::ToolStatus,
    };
    use revu_engine::{
        output::{
            documentation::{DocumentationOutputScope, documentation_output},
            protocol::JsonEventSink,
        },
        stages::{
            documentation::{
                Context7Options, DocumentationProvider, LookupStatus, StageAccounting,
                apply_verifier_documentation,
            },
            filter::{FilterInput, filter_findings},
            finding_equivalence::{EquivalenceExecution, coordinate_finding_equivalence},
            verify::{VerifyMemo, VerifyMemoContext, VerifyOptions, run_verify_stage},
        },
        state::db::stages::{StageStateError, VerdictMemoEntry, VerdictMemoKey},
    };
    use std::{
        collections::BTreeSet,
        sync::{Arc, Mutex},
    };

    #[derive(Default)]
    struct Memo(Mutex<Vec<VerdictMemoEntry>>);
    impl VerifyMemo for Memo {
        fn lookup(
            &self,
            key: &VerdictMemoKey,
        ) -> Result<Option<VerdictMemoEntry>, StageStateError> {
            Ok(self
                .0
                .lock()
                .unwrap()
                .iter()
                .find(|x| x.key == *key)
                .cloned())
        }
        fn store(&self, row: &VerdictMemoEntry) -> Result<(), StageStateError> {
            self.0.lock().unwrap().push(row.clone());
            Ok(())
        }
    }

    #[tokio::test]
    async fn stages_documentation_equivalence_lookup_capped_ambiguous_and_unattributed() {
        let fixture = read_json(EQ);
        let root = tempdir().unwrap();
        fs::write(root.path().join("package-lock.json"), json!({"lockfileVersion":3,"packages":{
            "node_modules/react":{"version":"19.0.0","resolved":"https://registry.npmjs.org/react/-/react-19.0.0.tgz"},
            "node_modules/example/node_modules/react":{"version":"18.0.0","resolved":"https://registry.npmjs.org/react/-/react-18.0.0.tgz"}
        }}).to_string()).unwrap();
        let mut base: Finding = serde_json::from_value(fixture["findings"][0].clone()).unwrap();
        base.title = "useState assertion".into();
        let rows: Vec<_> = (0..6)
            .map(|i| {
                let mut f = base.clone();
                f.id = format!("item-{i}");
                f.body = format!("body {i}");
                let task_id = if i == 5 { "" } else { "same-task" };
                InventoryContributor {
                    task_id: task_id.into(),
                    raw_id: Some(f.id.clone()),
                    canonical_finding_id: None,
                    finding: f,
                    canonical_finding: None,
                    ineligible: false,
                }
            })
            .collect();
        let requests = Arc::new(Mutex::new(0));
        let captured = Arc::clone(&requests);
        let provider = DocumentationProvider::with_fixture(
            Context7Options {
                enabled: true,
                api_key: Some("synthetic".into()),
                ..Default::default()
            },
            move |_, _| {
                *captured.lock().unwrap() += 1;
                Err(LookupStatus::Unavailable)
            },
        )
        .unwrap();
        let cancel = CancellationToken::new();
        let approved = HashSet::from(["react".into()]);
        let mut opts = doc_options(&rows, root.path(), &approved, &cancel);
        opts.provider = Some(&provider);
        let mut runner = Fake::default();
        runner.add(|opts| {
            let line = opts.prompt.lines().find(|line| line.starts_with("[{\"candidate_id\":\"documentation-")).unwrap();
            let roster = read_json(line);
            let entries = roster.as_array().unwrap().iter().map(|row| {
                let mut claim = json!({"field":"title","start":0,"end":8,"assertion":"useState","library":"react","api":"useState","version":"19.0.0"});
                if row["body"] == "body 4" { claim.as_object_mut().unwrap().remove("version"); }
                json!({"candidate_id":row["candidate_id"],"classification":"external","claims":[claim]})
            }).collect::<Vec<_>>();
            Ok(RunResult { text: json!(entries).to_string(), meta: metadata(1, None) })
        });
        let result = run_documentation_inventory(&mut runner, &opts)
            .await
            .unwrap()
            .inventory;
        assert_eq!(*requests.lock().unwrap(), 3);
        assert_eq!(
            (
                result.http.attempted,
                result.http.deduped,
                result.http.failures
            ),
            (3, 0, 3)
        );
        assert!(result.evidence.is_empty());
        assert!(
            result
                .suppression_reasons
                .iter()
                .any(|r| r == "package version ambiguous")
        );
        assert!(
            result
                .suppression_reasons
                .iter()
                .any(|r| r == "missing task attribution")
        );
        assert_eq!(
            result
                .claims
                .iter()
                .filter(|c| c.retrieval.as_ref().unwrap()["outcome"] == "capped")
                .count(),
            1
        );
        assert!(qualify_documentation(&result).findings.is_empty());
        assert!(!result.complete);
    }

    #[tokio::test]
    async fn stages_documentation_equivalence_provider_failure_withholds_external_claim_without_failing_inventory()
     {
        let root = tempdir().unwrap();
        fs::write(root.path().join("package-lock.json"), json!({"lockfileVersion":3,"packages":{
            "node_modules/react":{"version":"19.0.0","resolved":"https://registry.npmjs.org/react/-/react-19.0.0.tgz"}
        }}).to_string()).unwrap();
        let provider = DocumentationProvider::with_fixture(
            Context7Options {
                enabled: true,
                api_key: Some("synthetic".into()),
                ..Default::default()
            },
            |path, query| {
                assert_eq!(path, "/api/v2/libs/search");
                assert_eq!(query, &[("libraryName", "react")]);
                Err(LookupStatus::Unavailable)
            },
        )
        .unwrap();
        let mut rows = contributors(&read_json(DOCS));
        rows.truncate(1);
        rows[0].finding.title = "useState".into();
        rows[0].finding.verifier_reason = Some("Confirmed".into());
        let approved = HashSet::from(["react".into()]);
        let cancel = CancellationToken::new();
        let mut options = doc_options(&rows, root.path(), &approved, &cancel);
        options.provider = Some(&provider);
        let mut runner = Fake::default();
        runner.add(|opts| Ok(RunResult {
            text: json!([{"candidate_id":inventory_ids(opts.prompt)[0],"classification":"external","claims":[{
                "field":"title","start":0,"end":8,"assertion":"useState","library":"react","api":"useState","version":"19.0.0"
            }]}]).to_string(), meta: metadata(1, None),
        }));
        let inventory = run_documentation_inventory(&mut runner, &options)
            .await
            .unwrap()
            .inventory;
        assert!(
            inventory.complete,
            "provider failure is not an inventory model failure"
        );
        assert_eq!(inventory.task_counts.successful, 1);
        assert_eq!((inventory.http.attempted, inventory.http.failures), (1, 1));
        assert_eq!(
            inventory.claims[0].retrieval.as_ref().unwrap()["outcome"],
            "failed"
        );
        assert!(inventory.evidence.is_empty());
        assert!(qualify_documentation(&inventory).findings.is_empty());
    }

    #[tokio::test]
    async fn stages_documentation_equivalence_inventory_uses_reference_symbol_query() {
        let root = tempdir().unwrap();
        fs::write(root.path().join("package-lock.json"), json!({"lockfileVersion":3,"packages":{
            "node_modules/react":{"version":"19.0.0","resolved":"https://registry.npmjs.org/react/-/react-19.0.0.tgz"}
        }}).to_string()).unwrap();
        let provider = DocumentationProvider::with_fixture(
            Context7Options {
                enabled: true,
                api_key: Some("synthetic".into()),
                ..Default::default()
            },
            |path, query| match path {
                "/api/v2/libs/search" => {
                    assert_eq!(query, &[("libraryName", "react")]);
                    Ok(json!({"results":[{"id":"/npm/react","title":"React","state":"finalized","versions":["19.0.0"]}]}))
                }
                "/api/v2/context" => {
                    assert_eq!(query, &[("libraryId", "/npm/react/19.0.0"), ("query", "API reference for InternalBillingService"), ("type", "json")]);
                    Ok(json!({"infoSnippets":[{"pageId":"https://context7.com/react","content":"React reference evidence."}]}))
                }
                _ => panic!("unexpected endpoint"),
            },
        ).unwrap();
        let mut rows = contributors(&read_json(DOCS));
        rows.truncate(1);
        let private = "InternalBillingService";
        rows[0].finding.title = private.into();
        rows[0].finding.verifier_reason = Some("Confirmed".into());
        let approved = HashSet::from(["react".into()]);
        let cancel = CancellationToken::new();
        let mut options = doc_options(&rows, root.path(), &approved, &cancel);
        options.provider = Some(&provider);
        let mut runner = Fake::default();
        runner.add(move |opts| {
            let ids = inventory_ids(opts.prompt);
            Ok(RunResult {
                text: json!([{"candidate_id":ids[0],"classification":"external","claims":[{
                    "field":"title","start":0,"end":private.len(),"assertion":private,
                    "library":"react","api":private,"version":"19.0.0"
                }]}])
                .to_string(),
                meta: metadata(1, None),
            })
        });
        let inventory = run_documentation_inventory(&mut runner, &options)
            .await
            .unwrap()
            .inventory;
        assert_eq!(inventory.claims[0].span.api, private);
        assert_eq!(inventory.http.attempted, 2);
        assert_eq!(inventory.http.failures, 0);
        assert_eq!(inventory.links.len(), 1);
    }

    #[tokio::test]
    async fn stages_documentation_equivalence_live_verifier_memo_publication() {
        let root = tempdir().unwrap();
        fs::write(root.path().join("source.ts"), "external\nrepository\n").unwrap();
        fs::write(root.path().join("package-lock.json"), json!({"lockfileVersion":3,"packages":{
            "node_modules/react":{"version":"19.0.0","resolved":"https://registry.npmjs.org/react/-/react-19.0.0.tgz"}
        }}).to_string()).unwrap();
        let requests = Arc::new(Mutex::new(Vec::new()));
        let captured = Arc::clone(&requests);
        let provider = DocumentationProvider::with_fixture(Context7Options { enabled: true, api_key: Some("synthetic".into()),
            clock: || std::time::SystemTime::UNIX_EPOCH + Duration::from_secs(1_767_323_045) }, move |path, query| {
            captured.lock().unwrap().push((path.to_owned(), query.iter().map(|(k,v)| (k.to_string(),v.to_string())).collect::<Vec<_>>()));
            match path {
                "/api/v2/libs/search" => Ok(json!({"results":[{"id":"/npm/react","title":"React","state":"finalized","versions":["19.0.0"]}]})),
                "/api/v2/context" => Ok(json!({"infoSnippets":[{"pageId":"https://context7.com/react","content":"React reference evidence."}]})),
                _ => Err(LookupStatus::Unavailable),
            }
        }).unwrap();
        let mut findings: Vec<Finding> =
            serde_json::from_value(read_json(EQ)["findings"].clone()).unwrap();
        findings.truncate(2);
        let mut review = input(vec!["source.ts".into()], vec![]);
        review.cwd = root.path().display().to_string();
        for (n, finding) in findings.iter_mut().enumerate() {
            finding.title = if n == 0 {
                "useState assertion"
            } else {
                "Repository-only assertion"
            }
            .into();
            finding.line = n as u64 + 1;
        }
        let mut contributors = Vec::new();
        for f in &findings {
            contributors.push(InventoryContributor {
                task_id: "review-1".into(),
                raw_id: Some(f.id.clone()),
                canonical_finding_id: None,
                finding: f.clone(),
                canonical_finding: None,
                ineligible: false,
            });
        }
        let mut another = contributors[0].clone();
        another.task_id = "review-2".into();
        contributors.push(another);
        let cancel = CancellationToken::new();
        let approved = HashSet::from(["react".into()]);
        let mut opts = doc_options(&contributors, root.path(), &approved, &cancel);
        opts.provider = Some(&provider);
        let mut runner = Fake::default();
        runner.add(|opts| {
            let line = opts.prompt.lines().find(|line| line.starts_with("[{\"candidate_id\":\"documentation-")).unwrap();
            let rows = read_json(line).as_array().unwrap().iter().map(|r| {
                if r["title"] == "useState assertion" { json!({"candidate_id":r["candidate_id"],"classification":"external","claims":[
                    {"field":"title","start":0,"end":8,"assertion":"useState","library":"react","api":"useState"},
                    {"field":"title","start":0,"end":18,"assertion":"useState assertion","library":"react","api":"useState"}
                ]}) } else { json!({"candidate_id":r["candidate_id"],"classification":"repository_only","claims":[]}) }
            }).collect::<Vec<_>>();
            Ok(RunResult { text: json!(rows).to_string(), meta: metadata(1, Some(0.125)) })
        });
        let inventory = run_documentation_inventory(&mut runner, &opts)
            .await
            .unwrap()
            .inventory;
        assert!(inventory.complete);
        assert_eq!(inventory.http.attempted, 2);
        assert_eq!(inventory.http.deduped, 1);
        assert_eq!(inventory.http.failures, 0);
        assert_eq!(inventory.evidence.len(), 1);
        assert_eq!(inventory.links.len(), 2);
        assert_eq!(
            json!(*requests.lock().unwrap()),
            json!([
                ["/api/v2/libs/search", [["libraryName", "react"]]],
                [
                    "/api/v2/context",
                    [
                        ["libraryId", "/npm/react/19.0.0"],
                        ["query", "API reference for useState"],
                        ["type", "json"]
                    ]
                ]
            ])
        );
        let verdicts = inventory.candidates.iter().map(|c| {
            let external = !c.claims.is_empty();
            let evidence = &inventory.evidence[0];
            json!({"id":c.finding.id,"verdict":"real","line":c.finding.line,"reason":"Confirmed",
                "documentation":[{"candidate_id":c.candidate_id,"group_id":c.group_id,
                    "reason_source":if external {"documentation"} else {"repository"},
                    "evidence_claims":c.claims.iter().map(|cl| &cl.claim_id).collect::<Vec<_>>(),
                    "claims":c.claims.iter().map(|cl| json!({"claim_id":cl.claim_id,"disposition":"affirmative",
                        "evidence_id":evidence.evidence_id,"excerpt":evidence.excerpt})).collect::<Vec<_>>() }]})
        }).collect::<Vec<_>>();
        let repository_index = inventory
            .candidates
            .iter()
            .position(|c| c.claims.is_empty())
            .unwrap();
        let external_index = 1 - repository_index;
        let mut foreign = verdicts.clone();
        foreign[external_index]["documentation"][0]["candidate_id"] = json!("foreign-id");
        let memo = Memo::default();
        let verify = VerifyOptions {
            model: MODEL,
            enabled: true,
            timeout: TIMEOUT,
            max_parallel: Some(1),
            cancel: &cancel,
            learnings: &[],
            tool_hints: None,
            documentation: Some(&inventory),
            memo: Some(VerifyMemoContext {
                store: &memo,
                repo: "fixture/repo",
                model: "fixture-signature",
            }),
            decision: None,
            open_posted_fingerprints: None,
        };
        let mut live = Fake::default();
        let invalid = json!(foreign).to_string();
        live.add(move |_| {
            Ok(RunResult {
                text: invalid,
                meta: metadata(1, Some(0.125)),
            })
        });
        let valid = json!(verdicts).to_string();
        let roster = inventory.candidates[external_index].candidate_id.clone();
        live.add(move |opts| {
            assert!(
                opts.prompt
                    .contains("unlisted documentation candidate; required host-owned roster:")
            );
            assert!(
                opts.prompt
                    .split("required host-owned roster:")
                    .nth(1)
                    .unwrap()
                    .contains(&roster)
            );
            Ok(RunResult {
                text: valid,
                meta: metadata(2, Some(0.25)),
            })
        });
        let verified = run_verify_stage(&review, &findings, &mut [&mut live], &verify)
            .await
            .unwrap();
        assert_eq!(verified.attempts.len(), 2);
        let mut published = inventory.clone();
        apply_verifier_documentation(&mut published, &verified);
        let qualified = qualify_documentation(&published);
        assert_eq!(qualified.findings.len(), 2);
        assert_eq!(qualified.sidecars.len(), 2);
        assert_eq!(
            qualified
                .sidecars
                .iter()
                .find(|s| !s.receipt.claims.is_empty())
                .unwrap()
                .occurrences
                .len(),
            2
        );
        let wire = qualified.wire_qualification();
        let output = documentation_output(
            true,
            &[DocumentationOutputScope {
                inventory: &published,
                qualification: &wire,
                findings: &qualified.findings,
            }],
        );
        assert_eq!(output.citations.len(), 1);
        assert_eq!(output.citations[0].claims.len(), 2);
        for mutation in ["duplicate", "stale", "digest", "missing", "conflicting"] {
            let mut broken = published.clone();
            match mutation {
                "duplicate" => broken.assessments.push(broken.assessments[0].clone()),
                "stale" => broken.evidence[0].version = "17.0.0".into(),
                "digest" => broken.assessments[0].digest = "0".repeat(64),
                "missing" => {
                    broken.links.pop();
                }
                "conflicting" => broken
                    .conflicting_evidence_ids
                    .push(broken.evidence[0].evidence_id.clone()),
                _ => unreachable!(),
            }
            let result = qualify_documentation(&broken);
            assert_eq!(result.findings.len(), 1, "{mutation}");
            assert_eq!(result.findings[0].id, findings[1].id);
        }
        let mut verified = verified;
        let repository = &findings[1];
        let index = verified
            .findings
            .iter()
            .position(|f| f.id == repository.id)
            .unwrap();
        // This field is not covered by the receipt digest or disposition checks.
        let mut mismatched = verified.findings[index].clone();
        mismatched.suggestion_base = Some("different base".into());
        let original = std::mem::replace(&mut verified.findings[index], mismatched.clone());
        let mut missing_exact_row = inventory.clone();
        apply_verifier_documentation(&mut missing_exact_row, &verified);
        let result = qualify_documentation(&missing_exact_row);
        assert_eq!(result.findings.len(), 1);
        assert_eq!(result.findings[0].id, findings[0].id);

        verified.findings.insert(index, original);
        let mut same_id_rows = inventory.clone();
        apply_verifier_documentation(&mut same_id_rows, &verified);
        assert_eq!(
            qualify_documentation(&same_id_rows).findings,
            qualified.findings
        );
        verified.findings.remove(index + 1);

        let mut conflicting = verified
            .documentation
            .candidates
            .iter()
            .find(|c| !c.claims.is_empty())
            .unwrap()
            .clone();
        conflicting.receipt_digest = Some("0".repeat(64));
        verified.documentation.candidates.push(conflicting);
        let mut suppressed = inventory.clone();
        apply_verifier_documentation(&mut suppressed, &verified);
        assert_eq!(qualify_documentation(&suppressed).findings.len(), 1);
        assert_eq!(memo.0.lock().unwrap().len(), 1);
        let mut no_runner = Fake::default();
        let replayed = run_verify_stage(
            &review,
            std::slice::from_ref(repository),
            &mut [&mut no_runner],
            &verify,
        )
        .await
        .unwrap();
        assert_eq!(replayed.reused, 1);
        assert!(no_runner.calls.is_empty());
        let mut replay = inventory.clone();
        apply_verifier_documentation(&mut replay, &replayed);
        let replay = qualify_documentation(&replay);
        assert_eq!(replay.sidecars.len(), 1);
        assert_eq!(
            replay.sidecars[0],
            *qualified
                .sidecars
                .iter()
                .find(|s| s.receipt.claims.is_empty())
                .unwrap()
        );
        // A valid receipt from the old policy must miss, even with an identical finding.
        let current = memo.0.lock().unwrap()[0].clone();
        memo.0.lock().unwrap()[0].documentation_policy_digest =
            Some(read_json(DOCS)["policy_digest"].as_str().unwrap().into());
        let mut old_policy = Fake::default();
        for i in [1, 2] {
            old_policy.add(move |_| {
                Ok(RunResult {
                    text: "[]".into(),
                    meta: metadata(i, None),
                })
            });
        }
        let miss = run_verify_stage(
            &review,
            std::slice::from_ref(repository),
            &mut [&mut old_policy],
            &verify,
        )
        .await
        .unwrap();
        assert_eq!(miss.reused, 0);
        assert_eq!(old_policy.calls.len(), 2);
        memo.0.lock().unwrap()[0] = current;
        memo.0.lock().unwrap()[0].final_receipt_digest = Some("0".repeat(64));
        for i in [1, 2] {
            no_runner.add(move |_| {
                Ok(RunResult {
                    text: "[]".into(),
                    meta: metadata(i, None),
                })
            });
        }
        let stale = run_verify_stage(
            &review,
            std::slice::from_ref(repository),
            &mut [&mut no_runner],
            &verify,
        )
        .await
        .unwrap();
        assert_eq!(stale.reused, 0);
        assert_eq!(no_runner.calls.len(), 2);
        let mut unqualified = inventory.clone();
        apply_verifier_documentation(&mut unqualified, &stale);
        assert!(qualify_documentation(&unqualified).sidecars.is_empty());
    }

    fn filter<'a>(
        root: &'a std::path::Path,
        findings: &'a [Finding],
        posted: &'a BTreeSet<String>,
    ) -> FilterInput<'a> {
        FilterInput {
            cwd: root,
            findings,
            posted,
            repo_key: "fixture/repo",
            open_by_location: None,
            rejected: None,
            max_inline: None,
            inline_min_severity: None,
            nitpicks: None,
            risk: None,
            learnings: &[],
            in_diff: None,
        }
    }
    fn counts() -> revu_core::types::TaskCounts {
        revu_core::types::TaskCounts {
            planned: 2,
            completed: 2,
            successful: 2,
            failed: 0,
        }
    }

    #[tokio::test]
    async fn stages_documentation_equivalence_events_and_guard_use_started_work_once() {
        let fixture = read_json(EQ);
        let root = tempdir().unwrap();
        fs::write(root.path().join("source.ts"), text(&fixture["source"])).unwrap();
        let mut findings: Vec<Finding> =
            serde_json::from_value(fixture["findings"].clone()).unwrap();
        let mut fourth = findings[0].clone();
        fourth.id = "finding-5".into();
        fourth.line = 5;
        fourth.fingerprint = Some("fingerprint-5".into());
        findings.push(fourth);
        let policy = ToolPolicy::new(&[], None);
        let posted = BTreeSet::new();
        let model_stats = Default::default();
        let prices = Prices::from([(
            MODEL.into(),
            revu_core::cost::ModelPrice {
                input: 60_000.0,
                output: 0.0,
                cached_input: None,
                cache_write: None,
            },
        )]);
        let cancel = CancellationToken::new();
        let options = eq_options(&cancel);
        for (billing, budget, expected_requests) in
            [(Billing::Api, 0.9, 1), (Billing::Subscription, 0.0, 2)]
        {
            let mut runner = Fake {
                billing: Some(billing),
                ..Default::default()
            };
            for index in 0..expected_requests {
                runner.add(move |opts| {
                    assert_eq!((opts.max_turns, opts.tool_budget, opts.finalize_on_limit, opts.transport_retries), (Some(1),Some(0),false,false));
                    let roster = opts.prompt.lines().find(|line| line.starts_with("[{\"pair_id\":" )).unwrap();
                    let rows = read_json(roster).as_array().unwrap().iter().map(|p| json!({"pair_id":p["pair_id"],"reason":"same consequence","verdict":"same"})).collect::<Vec<_>>();
                    let mut meta = metadata(index + 1, Some(0.6));
                    meta.billing = Some(billing);
                    Ok(RunResult { text: json!(rows).to_string(), meta })
                });
            }
            let mut verifier = StageAccounting::default();
            let mut total = counts();
            let mut verify_counts = counts();
            let mut plans = Vec::new();
            let estimates = Mutex::new(Vec::new());
            let mut stdout = Vec::new();
            let mut sink = JsonEventSink::new(
                "fixture-run",
                || "2026-01-01T00:00:00.000Z".into(),
                &mut stdout,
                |_| {},
            );
            sink.emit(
                &json!({"type":"run.started","mode":"pr","repo":"fixture/repo","profile":"standard",
                "reason":"fixture","plan":{"chunks":1,"reviewers":["correctness"],
                    "samples":{"correctness":1,"guidelines":0,"security":0},"review_runs":1}}),
            )
            .unwrap();
            let mut execution = EquivalenceExecution {
                verifier: &mut verifier,
                verifier_tasks: &mut verify_counts,
                task_counts: &mut total,
                base_planned: 2,
                max_planned_runs: 4,
                max_cost: Some(budget),
                walkthrough: true,
                models: &model_stats,
                prices: &prices,
                observed: &|measured| {
                    aggregate_run_costs(
                        &[],
                        &model_stats,
                        &prices,
                        &[measured.cost_input("verifier", MODEL)],
                    )
                    .totals
                },
                estimate: &|remaining| {
                    estimates.lock().unwrap().push(remaining);
                    Some(0.2 * remaining as f64)
                },
                plan_changed: &mut |n| plans.push(n),
                emit: &mut |event| sink.emit(&event).unwrap(),
            };
            let result = coordinate_finding_equivalence(
                filter(root.path(), &findings, &posted),
                true,
                &equivalence_eligibility(&findings),
                &policy,
                &mut runner,
                &options,
                &mut execution,
            )
            .await
            .unwrap();
            assert_eq!(result.requests, expected_requests as usize);
            assert_eq!(result.selected_pairs, 6);
            assert_eq!(runner.calls.len(), expected_requests as usize);
            assert_eq!(verifier.attempt_costs.len(), expected_requests as usize);
            assert_eq!(
                verifier.usage.input,
                if expected_requests == 1 { 10 } else { 30 }
            );
            assert_eq!(total.completed, 2 + expected_requests);
            assert_eq!(verify_counts.completed, 2 + expected_requests);
            if billing == Billing::Api {
                assert_eq!(result.reasons, ["optional admission refused"]);
                assert_eq!(plans, [4, 3]);
                assert_eq!(*estimates.lock().unwrap(), [3, 2]);
            } else {
                assert_eq!(result.status, "complete");
                assert_eq!(plans, [4]);
                assert!(estimates.lock().unwrap().is_empty());
                let measured = aggregate_run_costs(
                    &[],
                    &model_stats,
                    &prices,
                    &[verifier.cost_input("verifier", MODEL)],
                )
                .totals;
                assert!(measured.cost.cost_usd > 1.0);
                assert_eq!(
                    real_spend_cost(measured.cost, measured.cost_components.as_ref()).cost_usd,
                    0.0
                );
            }
            let events = String::from_utf8(stdout)
                .unwrap()
                .lines()
                .skip(1)
                .map(read_json)
                .collect::<Vec<_>>();
            assert_eq!(events.len(), 3 * expected_requests as usize);
            for (i, rows) in events.chunks(3).enumerate() {
                assert_eq!(rows[0]["type"], "stage.started");
                assert_eq!(rows[1]["type"], "task.completed");
                assert_eq!(rows[1]["completed"], 3 + i);
                assert_eq!(rows[2]["type"], "stage.completed");
                assert_eq!(rows[2]["counts"], json!({"requests":1,"failed":0}));
            }
        }
        let mut runner = Fake::default();
        let mut verifier = StageAccounting::default();
        let mut verify_counts = counts();
        let mut total = counts();
        let mut execution = EquivalenceExecution {
            verifier: &mut verifier,
            verifier_tasks: &mut verify_counts,
            task_counts: &mut total,
            base_planned: 2,
            max_planned_runs: 0,
            max_cost: Some(0.0),
            walkthrough: true,
            models: &model_stats,
            prices: &prices,
            observed: &|_| panic!("disabled never checks spend"),
            estimate: &|_| panic!("disabled never estimates"),
            plan_changed: &mut |_| {},
            emit: &mut |_| panic!("disabled never emits"),
        };
        let ordinary = filter_findings(filter(root.path(), &findings, &posted)).unwrap();
        let disabled = coordinate_finding_equivalence(
            filter(root.path(), &findings, &posted),
            false,
            &equivalence_eligibility(&findings),
            &policy,
            &mut runner,
            &options,
            &mut execution,
        )
        .await
        .unwrap();
        assert_eq!(disabled.filtered.findings, ordinary.findings);
        assert!(runner.calls.is_empty());
    }

    #[tokio::test]
    async fn stages_documentation_equivalence_related_pairs_never_block_nearby_ones() {
        let fixture = read_json(EQ);
        let root = tempdir().unwrap();
        fs::write(root.path().join("source.ts"), text(&fixture["source"])).unwrap();
        let mut findings: Vec<Finding> =
            serde_json::from_value(fixture["findings"].clone()).unwrap();
        for i in 0..4 {
            let mut related = findings[0].clone();
            related.id = format!("related-{i}");
            related.fingerprint = Some(related.id.clone());
            related.title = related.id.clone();
            related.file = format!("related-{i}.ts");
            related.line = 1;
            related.end_line = None;
            related.source = FindingSource::Maintainability;
            related.body = "a/one.ts, a/two.ts and a/three.ts.".into();
            fs::write(root.path().join(&related.file), "line\n").unwrap();
            findings.push(related);
        }
        let model_stats = Default::default();
        let prices = Prices::default();
        let cancel = CancellationToken::new();
        // One request covers the nearby pairs and two more the related ones. The
        // related ones may be refused, or answered badly, without any effect.
        for (budget, requests, stop) in [
            (0.5, 1, None),
            (5.0, 3, None),
            (5.0, 2, Some(AdmissionError::Budget)),
            (5.0, 2, Some(AdmissionError::Ownership)),
        ] {
            let mut runner = Fake {
                billing: Some(Billing::Api),
                ..Default::default()
            };
            let fatal = matches!(stop, Some(AdmissionError::Ownership));
            let mut stop = stop;
            for request in 0..requests {
                let stop = if request == 1 { stop.take() } else { None };
                runner.add(move |opts| {
                    if let Some(error) = stop {
                        return Err(RunFailure {
                            kind: RunError::Policy(error),
                            meta: Default::default(),
                        });
                    }
                let roster = opts
                    .prompt
                    .lines()
                    .find(|line| line.starts_with("[{\"pair_id\":"))
                    .unwrap();
                let rows = read_json(roster);
                let rows = rows.as_array().unwrap();
                assert_eq!(rows.len(), [3, 5, 1][request]);
                let rows = rows
                    .iter()
                    .skip(request)
                    .map(|p| json!({"pair_id":p["pair_id"],"reason":"separate","verdict":"different"}))
                    .collect::<Vec<_>>();
                let mut meta = metadata(1, Some(0.4));
                meta.billing = Some(Billing::Api);
                Ok(RunResult {
                    text: json!(rows).to_string(),
                    meta,
                })
            });
            }
            let mut verifier = StageAccounting::default();
            let (mut total, mut verify_counts) = (counts(), counts());
            let mut execution = EquivalenceExecution {
                verifier: &mut verifier,
                verifier_tasks: &mut verify_counts,
                task_counts: &mut total,
                base_planned: 2,
                max_planned_runs: 10,
                max_cost: Some(budget),
                walkthrough: false,
                models: &model_stats,
                prices: &prices,
                observed: &|measured| {
                    aggregate_run_costs(
                        &[],
                        &model_stats,
                        &prices,
                        &[measured.cost_input("verifier", MODEL)],
                    )
                    .totals
                },
                estimate: &|remaining| Some(0.4 * remaining as f64),
                plan_changed: &mut |_| {},
                emit: &mut |_| {},
            };
            let result = coordinate_finding_equivalence(
                filter(root.path(), &findings, &BTreeSet::new()),
                true,
                &equivalence_eligibility(&findings),
                &ToolPolicy::new(&[], None),
                &mut runner,
                &eq_options(&cancel),
                &mut execution,
            )
            .await;
            if fatal {
                assert!(result.is_err());
                continue;
            }
            let result = result.unwrap();
            assert_eq!((result.selected_pairs, result.omitted_pairs), (3, 6));
            assert_eq!((result.status, result.different), ("complete", 3));
            assert_eq!(result.requests, requests);
        }
    }

    #[tokio::test]
    async fn stages_documentation_equivalence_walkthrough_failure_and_cancellation() {
        let input = input(vec!["source.ts".into()], Vec::new());
        let valid_reply = r#"{"rows":[{"path":"source.ts","change":"Update handler","reason":"Keep behavior consistent"}]}"#;
        assert!(parse_walkthrough(valid_reply, &input.changed_files).is_some());
        for mode in ["optional", "terminal", "cancelled", "late success"] {
            let mut runner = Fake::default();
            let cancel = CancellationToken::new();
            runner.add(move |opts| {
                if mode == "late success" {
                    opts.cancel.cancel();
                    return Ok(RunResult {
                        text: valid_reply.into(),
                        meta: metadata(1, Some(0.125)),
                    });
                }
                let kind = match mode {
                    "terminal" => RunError::Policy(AdmissionError::Budget),
                    "cancelled" => {
                        opts.cancel.cancel();
                        RunError::Aborted
                    }
                    _ => RunError::Limit(RunLimit::Timeout),
                };
                Err(RunFailure {
                    kind,
                    meta: Box::new(metadata(1, Some(0.125))),
                })
            });
            let output =
                run_comparison_walkthrough(&input, &mut runner, MODEL, TIMEOUT, &cancel).await;
            if mode == "optional" {
                let output = output.unwrap();
                assert!(output.rows.is_none());
                assert!(!output.accounting.usage_complete);
                assert_eq!(output.accounting.usage.input, 10);
                assert_eq!(output.accounting.tokens_est, 0);
                assert_eq!(output.accounting.cost_reported(), Some(0.125));
                assert!(output.note.unwrap().starts_with("walkthrough omitted:"));
            } else {
                let failure = output.unwrap_err();
                if mode == "terminal" {
                    assert!(matches!(
                        failure.kind,
                        RunError::Policy(AdmissionError::Budget)
                    ));
                } else {
                    assert!(matches!(failure.kind, RunError::Aborted));
                }
                assert_eq!(failure.meta.usage, metadata(1, Some(0.125)).usage);
                assert_eq!(failure.meta.cost_reported, Some(0.125));
                assert_eq!(failure.meta.endpoint.as_deref(), Some("actual-1"));
            }
            assert_eq!(runner.calls.len(), 1);
        }
    }

    #[tokio::test]
    async fn stages_documentation_equivalence_rejects_parseable_incomplete_or_tool_bearing_attempts()
     {
        let fixture = read_json(EQ);
        let root = tempdir().unwrap();
        fs::write(root.path().join("source.ts"), text(&fixture["source"])).unwrap();
        let findings: Vec<Finding> = serde_json::from_value(fixture["findings"].clone()).unwrap();
        let policy = ToolPolicy::new(&[], None);
        let prepared = prepare_equivalence_pairs(
            root.path(),
            &findings,
            &equivalence_eligibility(&findings),
            &policy,
        );
        let batch = &prepared.pairs[..1];
        let cancel = CancellationToken::new();
        for mode in ["timeout", "incomplete", "tools", "failure", "fatal"] {
            let mut runner = Fake::default();
            let response =
                json!([{"pair_id":batch[0].id,"reason":"semantically same","verdict":"same"}])
                    .to_string();
            runner.add(move |_| {
                let mut meta = metadata(1, None);
                match mode {
                    "timeout" => meta.limit = Some(RunLimit::Timeout),
                    "incomplete" => meta.usage_complete = false,
                    "tools" => meta.evidence.record(
                        "read_file",
                        &json!({"path":"source.ts"}),
                        ToolStatus::Completed,
                        Default::default(),
                        None,
                    ),
                    "failure" => {
                        return Err(RunFailure {
                            kind: RunError::Limit(RunLimit::Timeout),
                            meta: Box::new(meta),
                        });
                    }
                    "fatal" => {
                        return Err(RunFailure {
                            kind: RunError::Policy(AdmissionError::Budget),
                            meta: Box::new(meta),
                        });
                    }
                    _ => unreachable!(),
                }
                Ok(RunResult {
                    text: response,
                    meta,
                })
            });
            let output = run_equivalence_stage(batch, &mut runner, &eq_options(&cancel)).await;
            let output = if mode == "fatal" {
                *output.unwrap_err().partial
            } else {
                output.unwrap()
            };
            assert!(!output.complete);
            assert!(output.judgments.is_empty());
            assert_eq!(output.task_counts.failed, 1);
            assert_eq!(output.accounting.attempt_costs.len(), 1);
            assert_eq!(output.accounting.usage.input, 10);
            assert_eq!(output.accounting.cost_reported(), None);
            assert_eq!(runner.calls.len(), 1);
        }
    }
}
