use std::{
    fs,
    path::Path,
    thread,
    time::{Duration, Instant},
};

use anyhow::{Context, Result, ensure};
use revu_core::test_support::{ChildLimits, TestContext};
use revu_engine::state::{
    StateDb,
    db::transactions::{FinishRun, PostedFinding, RunStatus, StartRun, SuccessfulPost},
};
use serde_json::{Value, json};

use super::{Case, Reply, Server, events, stored_run};

pub(super) const FP: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

pub(crate) fn run() -> Result<()> {
    let [case]: [Case; 1] =
        serde_json::from_str(include_str!("../golden/pipeline-pr-fixcheck.json"))?;
    let ctx = TestContext::new()?;
    let mut server = Server::start(true, Reply::FixCheck)?;
    let parity = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../parity");
    let launcher = parity.join("pipeline/pr-fixcheck.sh");
    let assets = parity.join("pull/pr_review");
    let port = server.port.to_string();
    let mut child = ctx.spawn_in(
        "/bin/sh",
        &[
            launcher.as_os_str(),
            assets.as_os_str(),
            port.as_ref(),
            env!("CARGO_BIN_EXE_revu").as_ref(),
        ],
        ChildLimits {
            timeout: Duration::from_secs(35),
            ..Default::default()
        },
        &ctx.repo,
    )?;
    let root = child.root().to_owned();
    let deadline = Instant::now() + Duration::from_secs(10);
    while !root.join("needs-seed").exists() {
        ensure!(
            Instant::now() < deadline && child.try_wait()?.is_none(),
            "historical fixture did not request a seed"
        );
        thread::sleep(Duration::from_millis(20));
    }
    let old: Value = serde_json::from_slice(&fs::read(root.join("pr.json"))?)?;
    let old = old["baseRefOid"].as_str().context("no historical SHA")?;
    seed(&root, old)?;
    fs::write(root.join("seeded"), "")?;
    let output = child.wait_output()?;
    assert_eq!(server.finish()?, case.requests);
    assert_eq!(
        output.status.code(),
        Some(case.status),
        "{}\n{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(!root.join("unexpected").exists());
    assert!(!root.join("writes").exists());
    let actual = events(std::str::from_utf8(&output.stdout)?)?;
    let expected = events(&case.stdout)?;
    let project = |events: &[Value]| -> Vec<Value> {
        events
            .iter()
            .filter_map(|event| {
                let kind = event["type"].as_str()?;
                if kind == "documentation.updated" {
                    Some(json!([kind, event["documentation"]]))
                } else if kind == "task.completed" && event["classification"] == "documentation" {
                    Some(json!([
                        kind,
                        event["task_id"],
                        event["usage"],
                        event["stage_attempts"][0]["stage"]
                    ]))
                } else if kind == "stage.started" && event["stage"] == "review" {
                    Some(json!([kind, "review"]))
                } else if kind == "run.completed" {
                    let stats = &event["stats"];
                    Some(json!([
                        kind,
                        event["exit_code"],
                        stats["fix_checks"],
                        stats["attempts"],
                        stats["task_counts"],
                        stats["tokens_input"],
                        stats["tokens_output"]
                    ]))
                } else {
                    None
                }
            })
            .collect()
    };
    assert_eq!(project(&actual), project(&expected));
    let metrics = stored_run(&child, &actual)?.metrics;
    assert_eq!(metrics.completed, Some(3));
    assert_eq!(metrics.fix_checks, Some(1));
    let db = StateDb::open(root.join("state.db"))?;
    let finding = db
        .lookup_feedback_state("owner/repo", 7, FP)?
        .context("missing historical finding")?;
    assert_eq!(finding.current_sha.as_deref(), Some(old));
    assert_eq!(
        finding.outcome.as_deref(),
        Some("open"),
        "dry-run must not apply a qualified fix"
    );
    Ok(())
}

pub(super) fn verdict(prompt: &str) -> Result<String> {
    let (_, sections) = prompt
        .split_once("## Candidates\n")
        .context("historical candidates")?;
    let (candidates, docs) = sections
        .split_once("\n\n## Documentation inventory\n")
        .context("historical inventory section")?;
    let [candidate]: [Value; 1] = serde_json::from_str(candidates)?;
    let [doc]: [Value; 1] = serde_json::from_str(
        docs.split_once("\n\nFor every candidate")
            .context("historical instructions")?
            .0,
    )?;
    assert_eq!(candidate["id"], FP);
    assert_eq!(doc["canonical_finding_id"], FP);
    assert_eq!(doc["candidate_id"], "fix-documentation-1");
    assert_eq!(doc["classification"], "repository_only");
    Ok(format!(
        "```json\n{}\n```",
        json!([{"id":FP,"status":"fixed","line":1,"reason":"Value corrected in source","reason_source":"repository","evidence_claims":[],"documentation":[{
            "candidate_id":doc["candidate_id"],"group_id":doc["group_id"],"reason_source":"repository","evidence_claims":[],"claims":[]
        }]}])
    ))
}

fn seed(root: &Path, old: &str) -> Result<()> {
    let mut db = StateDb::open(root.join("state.db"))?;
    db.start_run(StartRun {
        id: "seed",
        repo: "owner/repo",
        pr: Some(7),
        mode: "pr",
        started_at: None,
        pid: None,
        metrics: Default::default(),
    })?;
    db.record_successful_post(SuccessfulPost {
        repo: "owner/repo",
        pr: 7,
        head_sha: old,
        summary_comment_id: "101",
        run_id: "seed",
        findings: &[PostedFinding {
            fingerprint: FP,
            file: "api.ts",
            line: 1,
            rule_id: None,
            severity: "medium",
            comment_id: "comment-1",
            thread_id: Some("thread-1"),
            last_seen_comment_id: None,
            current_sha: Some(old),
            current_blob: None,
        }],
        static_pending: false,
        summary_markdown: None,
        continuity: Default::default(),
        finish: FinishRun {
            status: RunStatus::Completed,
            ..Default::default()
        },
    })?;
    Ok(())
}
