use std::{
    fs,
    io::ErrorKind,
    path::Path,
    sync::mpsc,
    thread,
    time::{Duration, Instant},
};

use anyhow::{Result, ensure};
use revu_core::test_support::{ChildLimits, TEST_WATCHDOG, TestContext};
use revu_engine::state::{
    StateDb,
    db::transactions::{FinishRun, PostedFinding, RunStatus, StartRun, SuccessfulPost},
};
use serde_json::{Value, json};

#[allow(dead_code)] // Shared fixture; this suite needs only part of it.
mod http {
    include!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../revu-engine/tests/providers_support/http.rs"
    ));
}

const FP: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const BANK: &str = "/v1/default/banks/review%3A%3Aowner__repo";

#[test]
fn service_pr_verified_retention_requires_nonpartial_publication() -> Result<()> {
    for (mode, partial, rejected, code) in [
        ("--post", false, false, 0),
        ("--dry-run", false, false, 0),
        ("--post", true, false, 2),
        ("--post", false, true, 1),
    ] {
        let context = TestContext::new()?;
        let server = http::Server::bind();
        let origin = server.origin();
        let port = origin.rsplit_once(':').unwrap().1;
        let parity = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../parity");
        let wrapper = context.root().join("review.sh");
        fs::write(
            &wrapper,
            "exec \"$1\" --config \"$HOME/config.toml\" pr 7 \"$2\" --quiet --output-format stream-json\n",
        )?;
        let mut child = context.spawn_in(
            "/bin/sh",
            &[
                parity.join("pipeline/pr-fixcheck.sh").as_os_str(),
                parity.join("pull/pr_review").as_os_str(),
                port.as_ref(),
                "/bin/sh".as_ref(),
                wrapper.as_os_str(),
                env!("CARGO_BIN_EXE_revu").as_ref(),
                mode.as_ref(),
            ],
            ChildLimits::default(),
            &context.repo,
        )?;
        let root = child.root().to_owned();
        let deadline = Instant::now() + TEST_WATCHDOG;
        while !root.join("needs-seed").exists() {
            ensure!(
                Instant::now() < deadline && child.try_wait()?.is_none(),
                "historical fixture did not request a seed"
            );
            thread::sleep(Duration::from_millis(20));
        }
        let pr: Value = serde_json::from_slice(&fs::read(root.join("pr.json"))?)?;
        let old = pr["baseRefOid"].as_str().unwrap().to_owned();
        let head = pr["headRefOid"].as_str().unwrap().to_owned();
        let database = root.join("state.db");
        let mut db = StateDb::open(&database)?;
        seed(&mut db, &old)?;
        let config = root.join("config.toml");
        let text = fs::read_to_string(&config)?.replace(
            "provider = \"file\"\n[hindsight]\nenabled = false",
            &format!("provider = \"hindsight\"\n[hindsight]\nenabled = true\nurl = \"{origin}\""),
        );
        assert!(text.contains("provider = \"hindsight\""));
        fs::write(config, text)?;
        let fake = root.join("fixcheck-gh");
        fs::copy(parity.join("pull/pr_fixcheck/gh"), &fake)?;
        // As on GitHub, a resolved thread is listed as resolved from then on.
        let resolve = r#"printf 'resolve\n' >> "$PULL_FIXTURE/writes""#;
        let reply = r#"printf 'reply\n' >> "$PULL_FIXTURE/writes""#;
        let text = fs::read_to_string(&fake)?;
        assert!(text.contains(resolve) && text.contains(reply));
        let text = text.replace(
            reply,
            &format!(
                r#"{reply}
    printf '%s' "$payload" > "$PULL_FIXTURE/fix-reply.json""#
            ),
        );
        fs::write(
            &fake,
            text.replace(
                resolve,
                &format!(
                    r#"{resolve}
    /usr/bin/sed 's/"isResolved":false/"isResolved":true/' "$PULL_FIXTURE/threads.json" > "$PULL_FIXTURE/threads.next"
    /bin/mv "$PULL_FIXTURE/threads.next" "$PULL_FIXTURE/threads.json""#
                ),
            ),
        )?;
        if rejected {
            fs::write(root.join("fail-sticky"), "")?;
        }
        // GitHub returns the REST ID beside the opaque node ID, and bare app slugs.
        let threads = root.join("threads.json");
        let text = fs::read_to_string(&threads)?
            .replace(
                r#""id":"comment-1""#,
                r#""id":"PRRC_kwDOVu_Dd88AAAABKtTCiw","fullDatabaseId":"5013553803""#,
            )
            .replace("Historical issue", concat!(
                "Historical issue\\n\\nThe old value was incorrect.",
                "\\n\\n<!-- revu-suggestion:v1 -->\\n<details>\\n<summary>Proposed fix</summary>\\n\\n",
                "Mechanically matched to reviewed source; not semantic approval of the fix.\\n\\n",
                "```diff\\n-before\\n+private suggestion\\n```\\n</details>\\n<!-- /revu-suggestion:v1 -->"
            ))
            .replace("revu[bot]", "revu")
            .replace(
                r#""pullRequest":{"#,
                &format!(r#""pullRequest":{{"headRefOid":"{head}","#),
            );
        assert!(text.contains("fullDatabaseId") && text.contains(&head));
        fs::write(&threads, text)?;
        if mode == "--post" {
            fs::write(root.join("allow-post"), "")?;
            fs::write(root.join("allow-effects"), "")?;
            // Posting resolves Revu's own login, and only its threads may be checked.
            let text = fs::read_to_string(&threads)?
                .replace(r#""login":"revu""#, r#""login":"fixture-reviewer""#);
            fs::write(threads, text)?;
        }
        // Keep the listener until the CLI exits, including when no mutation is expected.
        let (stop, stopped) = mpsc::channel();
        let expected_head = head.clone();
        let listing_root = root.clone();
        let worker = thread::spawn(move || {
            let inventory = completion(&format!(
                "```json\n{}\n```",
                json!([
                    {"candidate_id":"fix-documentation-1","classification":"repository_only","claims":[]}
                ])
            ));
            let mut fixed = String::new();
            let review = completion(
                "<!-- lenses -->\ncontracts: checked, none\nlifecycle: checked, none\nerror flow: checked, none\nplaceholders/drift: checked, none\npersistence: checked, none\nconcurrency/ordering: checked, none\ninputs and boundaries: checked, none\n<!-- /lenses -->\n```json\n[]\n```",
            );
            let mut effects = Vec::new();
            let mut checks = 0;
            loop {
                let fixed = &mut fixed;
                let inventory = inventory.as_str();
                let review = review.as_str();
                let effects = &mut effects;
                let checks = &mut checks;
                let database = &database;
                let expected_head = &expected_head;
                let listing_root = &listing_root;
                let reply = server.reply_with_timeout(Duration::from_millis(250), move |request| {
                    match (request.method.as_str(), request.target.as_str()) {
                        ("POST", "/v1/chat/completions") => {
                            let body: Value = serde_json::from_slice(&request.body).unwrap();
                            let prompt = body["messages"].as_array().unwrap().iter()
                                .find(|message| message["role"] == "user").unwrap()["content"].as_str().unwrap();
                            if prompt.starts_with("# Documentation inventory") {
                                (200, inventory)
                            } else if prompt.starts_with("# Verify fixes") {
                                assert!(prompt.contains(FP));
                                *checks += 1;
                                let docs = prompt.split_once("\n\n## Documentation inventory\n").unwrap().1;
                                let [doc]: [Value; 1] = serde_json::from_str(docs.split_once("\n\nFor every candidate").unwrap().0).unwrap();
                                *fixed = completion(&format!("```json\n{}\n```", json!([
                                    {"id":FP,"status":"fixed","line":1,"reason":"Value corrected in source","reason_source":"repository","evidence_claims":[],"documentation":[{
                                        "candidate_id":doc["candidate_id"],"group_id":doc["group_id"],"reason_source":"repository","evidence_claims":[],"claims":[]
                                    }]}
                                ])));
                                (200, fixed.as_str())
                            } else if partial {
                                (400, "{}")
                            } else {
                                (200, review)
                            }
                        }
                        ("PUT", BANK) => {
                            // The final listing must include the actual acknowledgement Revu posted.
                            let reply: Value = serde_json::from_slice(&fs::read(listing_root.join("fix-reply.json")).unwrap()).unwrap();
                            let path = listing_root.join("threads.json");
                            let mut listing: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
                            let node = &mut listing["data"]["repository"]["pullRequest"]["reviewThreads"]["nodes"][0];
                            assert_eq!(node["id"], reply["variables"]["threadId"]);
                            let body = reply["variables"]["body"].as_str().unwrap();
                            node["comments"]["nodes"].as_array_mut().unwrap().push(json!({
                                "id":"fix-ack","body":body,"createdAt":"2026-01-01T00:00:01Z","path":"api.ts",
                                "author":{"__typename":"User","login":"fixture-reviewer"}
                            }));
                            fs::write(path, serde_json::to_vec(&listing).unwrap()).unwrap();
                            effects.push("create bank");
                            (200, "{}")
                        }
                        ("POST", "/v1/default/banks/review%3A%3Aowner__repo/memories") => {
                            let db = StateDb::open(database).unwrap();
                            let pr = db.get_pr_state("owner/repo", 7).unwrap().unwrap();
                            assert_eq!(pr.last_reviewed_sha.as_deref(), Some(expected_head.as_str()));
                            let status: String = db.connection().query_row("SELECT status FROM runs WHERE id <> 'seed'", [], |row| row.get(0)).unwrap();
                            assert_eq!(status, "completed");
                            let payload: Value = serde_json::from_slice(&request.body).unwrap();
                            let content = payload["items"][0]["content"].as_str().unwrap();
                            assert!(content.contains("Outcome: fixed"));
                            assert!(content.contains("Title: Historical issue"));
                            assert!(content.contains("The old value was incorrect."));
                            assert!(!content.contains("private suggestion"));
                            assert!(!content.contains("Value corrected in source"));
                            assert!(!content.contains("Fixed in"));
                            assert!(!content.contains("Note:"));
                            assert!(!content.contains("Instruction:"));
                            // This is the operation ID from the original fixed-outcome identity.
                            assert_eq!(payload["operation_id"], "194827f1-f480-4edd-a8f9-af7cb8a0a039");
                            effects.push("retain fixed");
                            (200, "{}")
                        }
                        ("POST", "/v1/default/banks/review%3A%3Aowner__repo/memories/recall") => (404, "{}"),
                        route => panic!("unexpected fixture request: {route:?}"),
                    }
                });
                match reply {
                    Ok(_) => (),
                    Err(error) if error.kind() == ErrorKind::WouldBlock => {
                        if !matches!(stopped.try_recv(), Err(mpsc::TryRecvError::Empty)) {
                            break;
                        }
                    }
                    Err(error) => panic!("HTTP fixture: {error}"),
                }
            }
            (effects, checks)
        });
        fs::write(root.join("seeded"), "")?;
        let output = child.wait_output();
        let _ = stop.send(());
        let (effects, checks) = worker.join().unwrap();
        let output = output?;
        assert_eq!(
            output.status.code(),
            Some(code),
            "{mode}, partial={partial}: {output:?}"
        );
        assert_eq!(checks, 1, "{mode}, partial={partial}: {output:?}");
        assert!(!root.join("unexpected").exists());
        let finding = db.lookup_feedback_state("owner/repo", 7, FP)?.unwrap();
        if mode == "--dry-run" {
            assert_eq!(finding.outcome.as_deref(), Some("open"));
            assert!(!root.join("writes").exists());
        } else {
            assert_eq!(finding.outcome.as_deref(), Some("fixed"));
            let writes = fs::read_to_string(root.join("writes"))?;
            assert!(writes.lines().any(|op| op == "resolve"));
            assert!(writes.lines().any(|op| op == "sticky"));
            let pr = db.get_pr_state("owner/repo", 7)?.unwrap();
            // Neither a partial nor a rejected review may advance the reviewed pin.
            let reviewed = if partial || rejected { &old } else { &head };
            assert_eq!(pr.last_reviewed_sha.as_ref(), Some(reviewed));
            let status: String = db.connection().query_row(
                "SELECT status FROM runs WHERE id <> 'seed'",
                [],
                |row| row.get(0),
            )?;
            assert_eq!(
                status,
                match (partial, rejected) {
                    (true, _) => "partial",
                    (_, true) => "failed",
                    _ => "completed",
                }
            );
        }
        if mode == "--post" && !partial && !rejected {
            assert_eq!(effects, ["create bank", "retain fixed"]);
        } else {
            assert!(effects.is_empty());
        }
    }
    Ok(())
}

fn completion(content: &str) -> String {
    json!({"choices":[{"message":{"content":content},"finish_reason":"stop"}],
        "usage":{"prompt_tokens":10,"completion_tokens":4,"prompt_tokens_details":{"cached_tokens":0},"completion_tokens_details":{"reasoning_tokens":0}}}).to_string()
}

fn seed(db: &mut StateDb, old: &str) -> Result<()> {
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
            comment_id: "5013553803",
            // Publication does not learn the thread ID.
            thread_id: None,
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
