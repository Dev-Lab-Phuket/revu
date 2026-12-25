use std::{
    collections::{HashMap, HashSet},
    path::Path,
    time::Duration,
};

use revu_core::{config::parse_config, types::Severity};
use revu_engine::{
    feedback::{
        command_delivery::marked_command_reply,
        command_executor::AdmittedCommand,
        command_host::{Admission, preflight},
        commands::{RevuCommand, parse_command},
        finding::FeedbackState,
        trust::{CommandActor, PermissionInput, PermissionProvider},
    },
    fix::{
        agent::FIXER_MAX_TURNS,
        command::{FixMode, handle_fix_comment, render_fix_result},
        identity::{DEFAULT_BRANCH_PREFIX, fix_branch_name, fix_commit_message},
        run::FixSettings,
        verify::{MAX_OUTPUT_BYTES, SANDBOX_REQUIRED, SandboxRunner, VerifyStatus, run_fix_verify},
    },
    runner::contracts::BoxFuture,
    sandbox::{SandboxOutcome, SandboxResult},
    vcs::{PrInfo, PrRef, ReviewThread, ThreadComment},
};
use serde_json::Value;
use tokio_util::sync::CancellationToken;

fn fixture() -> Value {
    serde_json::from_str(include_str!(
        "../../../../parity/service/service_fix/cases.json"
    ))
    .unwrap()
}

fn info(spec: &Value) -> PrInfo {
    PrInfo {
        repo: spec["repository"].as_str().unwrap().into(),
        number: spec["pull"].as_u64().unwrap(),
        head_sha: spec["head"].as_str().unwrap().into(),
        base_sha: spec["base"].as_str().unwrap().into(),
        base_ref: "main".into(),
    }
}

struct NoPermissionLookup;
impl PermissionProvider for NoPermissionLookup {}

async fn admission(
    author: &str,
    teachers: &HashSet<String>,
    budget: bool,
    owned: bool,
    enabled: bool,
) -> Admission<'static> {
    let request = parse_command("@revu fix").unwrap();
    let reference = PrRef {
        repo: "owner/repo".into(),
        number: 42,
    };
    preflight(
        &request,
        PermissionInput {
            author,
            permissions: &mut HashMap::new(),
            provider: &NoPermissionLookup,
            reference: &reference,
            on_failure: None,
        },
        CommandActor {
            command: RevuCommand::Fix,
            association: None,
            is_self: false,
            author_is_bot: false,
            performed_via_github_app: false,
            pr_author: "author",
            teachers,
        },
        || owned,
        || budget,
        enabled,
    )
    .await
    .into_static()
}

trait StaticFixAdmission {
    fn into_static(self) -> Admission<'static>;
}

impl StaticFixAdmission for Admission<'_> {
    fn into_static(self) -> Admission<'static> {
        match self {
            Admission::Ready(AdmittedCommand::Fix) => Admission::Ready(AdmittedCommand::Fix),
            Admission::Untrusted => Admission::Untrusted,
            Admission::Lost => Admission::Lost,
            Admission::Refused(reason) => Admission::Refused(reason),
            _ => panic!("expected fix admission"),
        }
    }
}

fn finding(index: usize, body: String) -> (FeedbackState, ReviewThread) {
    let fingerprint = format!("{index:040x}");
    let file = format!("src/file{index:04}.rs");
    (
        FeedbackState {
            fingerprint: fingerprint.clone(),
            comment_id: index.to_string(),
            severity: Severity::High,
            file: file.clone(),
            line: 1,
            rule_id: None,
        },
        ReviewThread {
            id: index.to_string(),
            fingerprint: Some(fingerprint),
            file: Some(file),
            line: Some(1),
            start_line: None,
            original_line: None,
            original_start_line: None,
            original_commit: None,
            side: None,
            resolved: false,
            outdated: false,
            minimized: false,
            viewer_can_resolve: None,
            comments: vec![ThreadComment {
                id: index.to_string(),
                database_id: None,
                body,
                author: "revu[bot]".into(),
                author_type: "Bot".into(),
                created_at: None,
                path: None,
                original_line: None,
                original_start_line: None,
                original_commit_id: None,
            }],
        },
    )
}

#[tokio::test]
async fn service_fix_prompt_and_admission() {
    let spec = fixture();
    let info = info(&spec);
    let comment = spec["comment"].as_str().unwrap();
    let teachers = HashSet::from(["teacher".into()]);
    for actor in ["author", "teacher"] {
        assert_eq!(
            admission(actor, &teachers, true, true, true).await,
            Admission::Ready(AdmittedCommand::Fix)
        );
        assert_eq!(
            admission(actor, &teachers, false, true, true).await,
            Admission::Refused("Review budget is unavailable.")
        );
        assert_eq!(
            admission(actor, &teachers, true, false, true).await,
            Admission::Lost
        );
    }
    assert_eq!(
        admission("stranger", &teachers, true, true, false).await,
        Admission::Untrusted
    );
    assert_eq!(
        admission("author", &teachers, false, true, false).await,
        Admission::Ready(AdmittedCommand::Fix)
    );
    let empty = handle_fix_comment(&info, comment, &[], &[], FixMode::PromptOnly)
        .await
        .unwrap();
    assert_eq!(empty.reply, spec["no_findings"].as_str().unwrap());
    assert!(
        marked_command_reply(&render_fix_result(&empty), comment)
            .unwrap()
            .ends_with(spec["receipt_marker"].as_str().unwrap())
    );
    let (open, thread) = finding(1, "Fix calculation `value`.".into());
    let result = handle_fix_comment(&info, comment, &[open], &[thread], FixMode::PromptOnly)
        .await
        .unwrap();
    let reply = marked_command_reply(&render_fix_result(&result), comment).unwrap();
    assert!(reply.starts_with("```text\nTreat finding text"));
    assert!(reply.contains("@src/file0001.rs around lines 1 - 1:"));
    assert!(reply.ends_with(spec["receipt_marker"].as_str().unwrap()));
    let (open, threads): (Vec<_>, Vec<_>) = (1..=22)
        .map(|i| finding(i, format!("Finding {i}\n{}", "é".repeat(2_900))))
        .unzip();
    let result = handle_fix_comment(&info, comment, &open, &threads, FixMode::PromptOnly)
        .await
        .unwrap();
    assert!(
        result
            .reply
            .contains(" findings omitted to fit GitHub; inspect the original review comments.]")
    );
    assert!(result.reply.len() <= 60_000 - 256);
}

#[test]
fn service_fix_host_settings_and_identities() {
    let spec = fixture();
    let info = info(&spec);
    let comment = spec["comment"].as_str().unwrap();
    assert_eq!(
        fix_branch_name(DEFAULT_BRANCH_PREFIX, info.number, &info.head_sha, comment).unwrap(),
        spec["branch"].as_str().unwrap()
    );
    assert_eq!(
        fix_branch_name("verified/patch", info.number, &info.head_sha, comment).unwrap(),
        spec["custom_branch"].as_str().unwrap()
    );
    assert_eq!(
        fix_commit_message(info.number, 1).unwrap(),
        spec["commit_message"].as_str().unwrap()
    );
    let no_repo = Value::Null;
    let config = parse_config(
        "[models]\ncorrectness = 'trusted-review'",
        None,
        Path::new("/"),
    )
    .unwrap();
    let defaults = FixSettings::from_host(&config, &no_repo);
    assert_eq!(defaults.model, "trusted-review");
    assert!(defaults.verify_image.is_empty());
    let configured = parse_config(
        "[[repos]]\npath='fixture'\nfix_verify='cargo test'\nfix_verify_image='checks:local'",
        None,
        Path::new("/"),
    )
    .unwrap();
    let configured_settings = FixSettings::from_host(&configured, &configured["repos"][0]);
    assert_eq!(configured_settings.verify_command, "cargo test");
    assert_eq!(configured_settings.verify_image, "checks:local");
    assert_eq!(
        defaults.timeout.as_millis(),
        u128::from(spec["timeout_ms"].as_u64().unwrap())
    );
    assert_eq!(
        defaults.verify_timeout.as_millis(),
        u128::from(spec["verify_timeout_ms"].as_u64().unwrap())
    );
    assert_eq!(
        defaults.limits.max_files as u64,
        spec["max_files"].as_u64().unwrap()
    );
    assert_eq!(
        defaults.limits.max_diff_bytes as u64,
        spec["max_diff_bytes"].as_u64().unwrap()
    );
    assert_eq!(
        defaults.max_cost_usd,
        spec["max_cost_usd"].as_f64().unwrap()
    );
    assert_eq!(FIXER_MAX_TURNS as u64, spec["max_turns"].as_u64().unwrap());
    assert_eq!(
        MAX_OUTPUT_BYTES as u64,
        spec["verifier_cap"].as_u64().unwrap()
    );
    let override_config = parse_config(
        "[models]\ncorrectness = 'trusted-review'\nfixer = 'trusted-fix'",
        None,
        Path::new("/"),
    )
    .unwrap();
    assert_eq!(
        FixSettings::from_host(&override_config, &no_repo).model,
        "trusted-fix"
    );
}

struct VerifyProbe {
    calls: AtomicUsize,
    case: &'static str,
}

impl SandboxRunner for VerifyProbe {
    fn run<'a>(
        &'a self,
        image: &'a str,
        argv: &'a [String],
        cwd: &'a Path,
        timeout: Duration,
        output_limit: usize,
        cancel: &'a CancellationToken,
    ) -> BoxFuture<'a, SandboxResult> {
        self.calls.fetch_add(1, Ordering::Relaxed);
        assert_eq!(image, "checks:local");
        assert_eq!(argv, ["probe", "", "a b", "$(touch outside);", r"a\b"]);
        assert_eq!(timeout, Duration::from_secs(7));
        assert_eq!(output_limit, MAX_OUTPUT_BYTES);
        assert_eq!(
            fs::read_to_string(cwd.join("src/file0001.rs")).unwrap(),
            "fixed\noutside\n"
        );
        assert!(!cancel.is_cancelled());
        let (outcome, exit_code, removal_confirmed) = match self.case {
            "verify-pass" => (SandboxOutcome::Finished, Some(0), true),
            "verify-nonzero" => (SandboxOutcome::Finished, Some(1), true),
            "verify-no-exit" => (SandboxOutcome::Finished, None, true),
            "verify-timeout" => (SandboxOutcome::TimedOut, None, true),
            "verify-cancel" => (SandboxOutcome::Cancelled, None, true),
            "verify-live-cancel" => {
                cancel.cancel();
                (SandboxOutcome::Finished, Some(0), true)
            }
            "verify-limit" => (SandboxOutcome::OutputLimit, None, true),
            "verify-oom" => (SandboxOutcome::OutOfMemory, None, true),
            "verify-unavailable" => (
                SandboxOutcome::Unavailable("Docker unavailable".into()),
                None,
                true,
            ),
            "verify-removal" => (SandboxOutcome::Finished, Some(0), false),
            _ => panic!("unexpected sandbox dispatch"),
        };
        Box::pin(async move {
            SandboxResult {
                outcome,
                exit_code,
                removal_confirmed,
                stdout: b"check output".to_vec(),
                stderr: b"check stderr".to_vec(),
            }
        })
    }
}

#[tokio::test]
async fn service_fix_verifier_refuses_every_nonempty_command_without_dispatch() {
    let probe = VerifyProbe {
        calls: 0.into(),
        case: "never",
    };
    let sandbox = revu_core::test_support::TestContext::new().unwrap();
    let cancel = CancellationToken::new();
    let duration = Duration::from_secs(2);
    let cwd = sandbox.root();
    for command in ["", "  \t", "\u{feff}"] {
        let result = run_fix_verify(&probe, command, "", cwd, duration, &cancel).await;
        assert_eq!(result.status, VerifyStatus::Skipped);
        assert!(result.output.is_empty());
    }
    for command in [
        "'unterminated",
        r#"probe "" 'a b' '$(touch outside);' a\b"#,
        "/bin/true",
        "cargo test",
    ] {
        let result = run_fix_verify(&probe, command, "", cwd, duration, &cancel).await;
        assert_eq!(result.status, VerifyStatus::Failed);
        assert_eq!(result.output, SANDBOX_REQUIRED);
    }
    assert_eq!(probe.calls.load(Ordering::Relaxed), 0);
    for command in ["'unterminated", "''", "probe\narg"] {
        let result = run_fix_verify(&probe, command, "checks:local", cwd, duration, &cancel).await;
        assert_eq!(result.status, VerifyStatus::Failed);
        assert_eq!(result.output, "invalid verification command");
    }
    assert_eq!(probe.calls.load(Ordering::Relaxed), 0);
}

use revu_engine::{
    fix::{
        diff::{FixDiff, FixFile},
        plan::Limits,
        publish::{
            FixReceipt, PublicationHost, PublishInput, publish_prepared_fix, recover_fix_ref,
        },
    },
    vcs::{
        CommitAuthor, CommitComparison, CommitFile, ComparedFile, CreatedCommit, CreatedRef,
        Operation, PullRequest, RefStatus,
    },
};
use std::cell::{Cell, RefCell};

use revu_engine::{
    fix::run::{FixCommandInput, FixStatus},
    input::git::{Git, GitOptions, local::PrepareContext},
    runner::{
        contracts::{Runner, ToolCall, Transport, TurnRequest, TurnResponse},
        direct::DirectRunner,
        http::TransportError,
        usage::TurnAccounting,
    },
    tools::policy::{ToolHandler, ToolPolicy, Worktree},
    vcs::{ProviderError, VcsProvider},
};
use std::{
    fs,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
};

const COMMIT: &str = "cccccccccccccccccccccccccccccccccccccccc";
const TREE: &str = "dddddddddddddddddddddddddddddddddddddddd";
const PARENT_TREE: &str = "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
const DATE: &str = "2026-01-01T00:00:00.000Z";

struct LocalCheckout(PrInfo, Cell<usize>);
impl VcsProvider for LocalCheckout {
    fn pr_info(&self, _: &PrRef) -> Result<PrInfo, ProviderError> {
        Ok(self.0.clone())
    }
    fn checkout_worktree(
        &self,
        info: &PrInfo,
        cwd: &Path,
        repo: &Path,
        git: &Git,
        options: GitOptions<'_>,
    ) -> Result<(), ProviderError> {
        self.1.set(self.1.get() + 1);
        revu_engine::input::worktree::populate_pr_worktree(
            git,
            repo,
            cwd,
            &info.head_sha,
            options,
        )?;
        Ok(())
    }
}

struct EditTransport {
    turns: Arc<AtomicUsize>,
    behavior: &'static str,
}
impl Transport for EditTransport {
    fn complete<'a>(
        &'a self,
        req: TurnRequest<'a>,
    ) -> BoxFuture<'a, Result<TurnResponse, TransportError>> {
        use serde_json::json;
        Box::pin(async move {
            assert_eq!(req.route.model(), "backend-fixer");
            let turn = self.turns.fetch_add(1, Ordering::Relaxed);
            if self.behavior == "runner-timeout" {
                if turn == 0 {
                    // Freeze time while executing the real edits, then let the
                    // pending second request drive the virtual runner deadline.
                    tokio::time::pause();
                } else {
                    std::future::pending::<()>().await;
                }
            }
            let edit = |id: &str, path: &str, old: &str, new: &str| ToolCall {
                id: id.into(),
                name: "edit_file".into(),
                input: json!({"path":path,"old_text":old,"new_text":new}),
            };
            let calls = if turn == 0 && self.behavior != "unchanged" {
                vec![
                    edit("path", "src/other.rs", "other", "bad"),
                    edit("line", "src/file0001.rs", "outside", "bad"),
                    edit("merge", "src/file0001.rs", "target\n", "bad"),
                    edit("good", "src/file0001.rs", "target", "fixed"),
                ]
            } else if self.behavior == "cap" {
                vec![ToolCall {
                    id: format!("keep-{turn}"),
                    name: "read_file".into(),
                    input: json!({"path":"src/file0001.rs"}),
                }]
            } else {
                Vec::new()
            };
            let text = if calls.is_empty() { "done" } else { "" };
            let usage = revu_engine::runner::contracts::RunUsage {
                input: 10,
                ..Default::default()
            };
            Ok(TurnResponse::new(
                text.into(),
                calls,
                json!({"role":"assistant","content":text}),
                TurnAccounting::new(req.route, usage, true),
            ))
        })
    }
}

struct RunnerProbe<'a> {
    config: &'a revu_core::config::Config,
    turns: Arc<AtomicUsize>,
    behavior: &'static str,
}
impl RunnerProbe<'_> {
    fn bind(
        &self,
        worktree: Worktree,
        policy: ToolPolicy,
        tools: Box<dyn ToolHandler>,
    ) -> Result<Box<dyn Runner + '_>, &'static str> {
        Ok(Box::new(DirectRunner::with_transport(
            self.config,
            worktree,
            policy,
            Some(tools),
            Box::new(EditTransport {
                turns: self.turns.clone(),
                behavior: self.behavior,
            }),
        )))
    }
}

#[tokio::test]
async fn service_fix_scoped_execution_and_cleanup() {
    let test = revu_core::test_support::TestContext::new().unwrap();
    test.git(&["init", "-b", "main"]).unwrap();
    test.git(&["remote", "add", "origin", "git@github.com:owner/repo.git"])
        .unwrap();
    fs::create_dir(test.repo.join("src")).unwrap();
    fs::write(test.repo.join("src/file0001.rs"), "target\noutside\n").unwrap();
    fs::write(test.repo.join("src/other.rs"), "other\n").unwrap();
    test.git(&["add", "."]).unwrap();
    test.git(&[
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        "commit",
        "-m",
        "init",
    ])
    .unwrap();
    let tmp = test.root().join("owned-checkouts");
    fs::create_dir(&tmp).unwrap();
    let git = Git::new(
        &[
            ("PATH".into(), "/usr/bin:/bin".into()),
            ("HOME".into(), test.home.as_os_str().to_owned()),
            ("GIT_CONFIG_NOSYSTEM".into(), "1".into()),
            ("GIT_CONFIG_GLOBAL".into(), "/dev/null".into()),
        ]
        .into(),
    );
    let options = GitOptions {
        timeout: Some(Duration::from_secs(10)),
        stdout_limit: Some(64 * 1024),
        ..Default::default()
    };
    let head_sha = git.resolve_commit(&test.repo, "HEAD", options).unwrap();
    let cfg = parse_config(
        r#"
[models]
correctness = "provider/reviewer"
fixer = "provider/model"
[engine.direct]
models = { "provider/model" = "local" }
[engine.direct.endpoints.local]
transport = "openai-compatible"
base_url = "http://127.0.0.1:9161/v1"
model_map = { "provider/model" = "backend-fixer" }
[prices."provider/model"]
input = 1.0
output = 2.0
"#,
        Some(&test.home),
        &test.repo,
    )
    .unwrap();
    let repo = serde_json::json!({"fix_verify":""});
    let mut settings = FixSettings::from_host(&cfg, &repo);
    settings.verify_timeout = Duration::from_secs(7);
    let (open, thread) = finding(1, "Simplify the target.".into());
    let open = [open];
    let threads = [thread];
    assert_eq!(
        admission("author", &HashSet::new(), true, true, true).await,
        Admission::Ready(AdmittedCommand::Fix)
    );
    for (case, expected, steps, checks) in [
        ("none", "No open revu findings.", 0, 0),
        ("missing", "publication evidence unavailable", 0, 0),
        ("fork", "fork PRs are not eligible for publication", 0, 0),
        ("invalid", "invalid timeout, limit, or plan", 0, 0),
        ("budget", "Review budget is unavailable.", 0, 0),
        ("cap", "fixer execution failed", 40, 0),
        ("runner-timeout", "fixer execution failed", 2, 0),
        ("unchanged", "no compliant changes produced", 1, 0),
        ("configured-verifier", SANDBOX_REQUIRED, 0, 0),
        ("cost", "cost limit exceeded", 2, 0),
        ("success", "fix published", 2, 0),
        ("verify-pass", "fix published", 2, 1),
        ("verify-nonzero", "verification failed", 2, 1),
        ("verify-no-exit", "verification failed", 2, 1),
        ("verify-timeout", "verification timed out", 2, 1),
        (
            "verify-cancel",
            "verification failed: verification cancelled",
            2,
            1,
        ),
        ("verify-live-cancel", "verification aborted", 2, 1),
        (
            "verify-limit",
            "verification failed: verification output limit exceeded",
            2,
            1,
        ),
        (
            "verify-oom",
            "verification failed: verification ran out of memory",
            2,
            1,
        ),
        (
            "verify-unavailable",
            "verification failed: Docker unavailable",
            2,
            1,
        ),
        (
            "verify-removal",
            "verification failed: sandbox removal could not be confirmed",
            2,
            1,
        ),
    ] {
        let mut info = info(&fixture());
        info.head_sha.clone_from(&head_sha);
        info.base_sha.clone_from(&head_sha);
        let mut snapshot = snapshot(info);
        if case == "fork" {
            snapshot.is_cross_repository = Some(true);
        }
        if case == "missing" {
            snapshot.head_repo = None;
        }
        let vcs = LocalCheckout(snapshot.info.clone(), Cell::new(0));
        let runner = RunnerProbe {
            config: &cfg,
            turns: Arc::new(AtomicUsize::new(0)),
            behavior: case,
        };
        let sandbox = VerifyProbe {
            calls: 0.into(),
            case,
        };
        let publication = PublishProbe {
            owned: true.into(),
            local: Some((
                snapshot.info.clone(),
                git.resolve_tree(&test.repo, "HEAD", options).unwrap(),
            )),
            ..Default::default()
        };
        let cancel = CancellationToken::new();
        settings.max_cost_usd = if case == "cost" { 0.000001 } else { 2.0 };
        settings.limits.max_files = usize::from(case != "invalid") * 20;
        settings.timeout = Duration::from_secs(10);
        settings.verify_command = if case.starts_with("verify-") {
            r#"probe "" 'a b' '$(touch outside);' a\b"#
        } else if case == "configured-verifier" {
            "fixture"
        } else {
            "  \t"
        };
        settings.verify_image = if case.starts_with("verify-") {
            "checks:local"
        } else {
            ""
        };
        let result = handle_fix_comment(
            &snapshot.info,
            "123",
            &open,
            if case == "none" { &[] } else { &threads },
            FixMode::Automated(Box::new(FixCommandInput {
                context: PrepareContext {
                    git: &git,
                    tmp: &tmp,
                    options,
                    diagnostic: &|_| {},
                },
                repo_path: &test.repo,
                snapshot: &snapshot,
                comment_id: "123",
                created_at: DATE,
                settings: &settings,
                bind_runner: &|worktree, policy, tools| runner.bind(worktree, policy, tools),
                tool_policy: ToolPolicy::new(&[], None),
                live_budget_open: &|_| case != "budget",
                sandbox: &sandbox,
                vcs: &vcs,
                publication: &publication,
                owns_write: Arc::new(|| true),
                cancel: &cancel,
            })),
        )
        .await
        .unwrap();
        if case == "configured-verifier" {
            let prompt =
                handle_fix_comment(&snapshot.info, "123", &open, &threads, FixMode::PromptOnly)
                    .await
                    .unwrap();
            assert_eq!(result.status, FixStatus::Refused);
            assert_eq!(result.reply, format!("{expected}\n\n{}", prompt.reply));
            assert!(result.reply.contains("fix_verify_image"));
            assert_eq!(vcs.1.get(), 0, "verification refusal must precede checkout");
            assert!(result.usage.is_none());
            assert!(result.publication.is_none());
        } else {
            assert_eq!(result.reply, expected, "{case}");
        }
        if case == "runner-timeout" {
            tokio::time::resume();
            assert_eq!(result.usage.as_ref().unwrap().input, 10);
            assert!(result.run.as_ref().unwrap().timed_out);
            assert!(result.cost_usd.is_some());
            assert!(!result.cost_complete);
        }
        if case == "cost" {
            assert_eq!(result.usage.as_ref().unwrap().input, 20);
            assert!(result.cost_complete);
            assert!(render_fix_result(&result).contains("Cost: $0.000020"));
        }
        assert_eq!(runner.turns.load(Ordering::Relaxed), steps, "{case}");
        assert_eq!(sandbox.calls.load(Ordering::Relaxed), checks, "{case}");
        if case.starts_with("verify-") {
            let verification = result.verification.as_ref().unwrap();
            assert_eq!(
                verification.status,
                match case {
                    "verify-pass" | "verify-live-cancel" => VerifyStatus::Passed,
                    "verify-timeout" => VerifyStatus::Timeout,
                    _ => VerifyStatus::Failed,
                },
                "{case}"
            );
            if case == "verify-removal" {
                assert_eq!(
                    verification.output,
                    "sandbox removal could not be confirmed"
                );
            }
            if case == "verify-unavailable" {
                assert_eq!(verification.output, "Docker unavailable");
            }
        }
        if matches!(case, "success" | "verify-pass") {
            assert_eq!(result.status, FixStatus::Completed);
            assert_eq!(
                result.verification.as_ref().unwrap().status,
                if case == "success" {
                    VerifyStatus::Skipped
                } else {
                    VerifyStatus::Passed
                }
            );
            let branch = fix_branch_name(
                DEFAULT_BRANCH_PREFIX,
                snapshot.info.number,
                &head_sha,
                "123",
            )
            .unwrap();
            let reply = marked_command_reply(&render_fix_result(&result), "123").unwrap();
            assert!(reply.starts_with(&format!(
                "Fix published on branch {branch} at commit {COMMIT}."
            )));
            assert!(reply.ends_with("<!-- revu:command-reply:123 -->"));
            assert_eq!(
                *publication.events.borrow(),
                ["snapshot", "commit", "compare", "snapshot", "record", "ref"]
            );
        } else {
            assert!(publication.events.borrow().is_empty(), "{case}");
            assert!(result.publication.is_none(), "{case}");
            if case.starts_with("verify-") {
                assert_eq!(result.status, FixStatus::Failed, "{case}");
            }
        }
        assert_eq!(fs::read_dir(&tmp).unwrap().count(), 0, "{case}");
        assert_eq!(
            fs::read_to_string(test.repo.join("src/file0001.rs")).unwrap(),
            "target\noutside\n",
            "{case}"
        );
        assert_eq!(
            git.resolve_commit(&test.repo, "HEAD", options).unwrap(),
            head_sha,
            "{case}"
        );
    }
}

fn snapshot(info: PrInfo) -> PullRequest {
    PullRequest {
        head_repo: Some(info.repo.clone()),
        info,
        head_ref: "topic".into(),
        author: "author".into(),
        is_cross_repository: Some(false),
        is_draft: Some(false),
        state: Some("OPEN".into()),
    }
}

#[derive(Default)]
struct PublishProbe {
    events: RefCell<Vec<&'static str>>,
    receipt_failures: Cell<usize>,
    lose_on_record: bool,
    owned: Cell<bool>,
    drift_at: Option<usize>,
    snapshot_reads: Cell<usize>,
    receipt: RefCell<Option<FixReceipt>>,
    reference: RefCell<Option<String>>,
    invalid_proof: bool,
    local: Option<(PrInfo, String)>,
}

impl PublicationHost for PublishProbe {
    fn owns(&self) -> bool {
        self.owned.get()
    }
    fn snapshot<'a>(&'a self, _: &'a PrRef) -> Operation<'a, PullRequest> {
        self.events.borrow_mut().push("snapshot");
        let calls = self.snapshot_reads.get() + 1;
        self.snapshot_reads.set(calls);
        let mut snapshot = snapshot(
            self.local
                .as_ref()
                .map_or_else(|| info(&fixture()), |(info, _)| info.clone()),
        );
        if self.drift_at == Some(calls) {
            snapshot.head_ref = "drift".into();
        }
        Box::pin(async move { Ok(snapshot) })
    }
    fn create_commit<'a>(
        &'a self,
        repo: &'a str,
        parent: &'a str,
        message: &'a str,
        author: &'a CommitAuthor,
        files: &'a [CommitFile<'a>],
        _: &'a CancellationToken,
    ) -> Operation<'a, CreatedCommit> {
        self.events.borrow_mut().push("commit");
        assert!(self.owns());
        assert_eq!(repo, "owner/repo");
        let (expected, parent_tree, path, text) = if let Some((expected, tree)) = &self.local {
            (
                expected.clone(),
                tree.clone(),
                "src/file0001.rs",
                "fixed\noutside\n",
            )
        } else {
            (
                info(&fixture()),
                PARENT_TREE.into(),
                "src/file.rs",
                "fixed\n",
            )
        };
        assert_eq!(parent, expected.head_sha);
        assert_eq!(message, fixture()["commit_message"].as_str().unwrap());
        assert_eq!(
            (&*author.name, &*author.email, &*author.date),
            ("Revu", "revu[bot]@users.noreply.github.com", DATE)
        );
        assert_eq!(files.len(), 1);
        assert_eq!(
            (files[0].path, files[0].mode, files[0].text),
            (path, "100644", text)
        );
        Box::pin(async move {
            Ok(CreatedCommit {
                commit_sha: COMMIT.into(),
                tree_sha: TREE.into(),
                base_tree_sha: parent_tree,
                blob_count: 1,
            })
        })
    }
    fn compare<'a>(
        &'a self,
        _: &'a str,
        parent: &'a str,
        head: &'a str,
    ) -> Operation<'a, CommitComparison> {
        self.events.borrow_mut().push("compare");
        assert_eq!(head, COMMIT);
        let total_commits = if self.invalid_proof { 2 } else { 1 };
        let path = if self.local.is_some() {
            "src/file0001.rs"
        } else {
            "src/file.rs"
        };
        Box::pin(async move {
            Ok(CommitComparison {
                parent: parent.into(),
                head: head.into(),
                ahead_by: 1,
                total_commits,
                files: vec![ComparedFile {
                    path: path.into(),
                    previous_path: None,
                    status: "modified".into(),
                }],
            })
        })
    }
    fn record(&self, receipt: &FixReceipt) -> bool {
        self.events.borrow_mut().push("record");
        assert!(self.owns());
        if self.receipt_failures.get() != 0 {
            self.receipt_failures.set(self.receipt_failures.get() - 1);
            return false;
        }
        self.receipt.replace(Some(receipt.clone()));
        if self.lose_on_record {
            self.owned.set(false);
        }
        true
    }
    fn create_ref<'a>(
        &'a self,
        _: &'a str,
        receipt: &'a FixReceipt,
        _: &'a CancellationToken,
    ) -> Operation<'a, CreatedRef> {
        self.events.borrow_mut().push("ref");
        assert!(self.owns());
        assert_eq!(self.receipt.borrow().as_ref(), Some(receipt));
        let (sha, status) = if let Some(sha) = self.reference.borrow().as_ref() {
            (sha.clone(), RefStatus::Exists)
        } else {
            (receipt.commit_sha.clone(), RefStatus::Created)
        };
        if status == RefStatus::Created {
            self.reference.replace(Some(sha.clone()));
        }
        Box::pin(async move { Ok(CreatedRef { status, sha }) })
    }
}

#[tokio::test]
async fn service_fix_publication_receipt_fence_and_recovery() {
    let spec = fixture();
    let snapshot = snapshot(info(&spec));
    let branch = spec["branch"].as_str().unwrap();
    let message = spec["commit_message"].as_str().unwrap();
    let diff = FixDiff {
        files: vec![FixFile {
            path: "src/file.rs".into(),
            text: "fixed\n".into(),
            mode: "100644",
        }],
        diff_bytes: 39,
        parent_tree_sha: PARENT_TREE.into(),
    };
    let cancel = CancellationToken::new();
    let input = || PublishInput {
        snapshot: &snapshot,
        branch,
        message,
        created_at: DATE,
        diff: &diff,
        limits: Limits {
            max_files: 20,
            max_diff_bytes: 65_536,
        },
        cancel: &cancel,
    };
    let host = PublishProbe {
        receipt_failures: 1.into(),
        owned: true.into(),
        ..Default::default()
    };
    let published = publish_prepared_fix(&host, input()).await.unwrap();
    assert_eq!(
        (
            published.branch.as_str(),
            published.commit_sha.as_str(),
            published.tree_sha.as_str(),
            published.ref_status
        ),
        (branch, COMMIT, TREE, RefStatus::Created)
    );
    assert_eq!(
        *host.events.borrow(),
        [
            "snapshot", "commit", "compare", "snapshot", "record", "record", "ref"
        ]
    );
    let receipt = host.receipt.borrow().clone().unwrap();
    let successor = PublishProbe {
        owned: true.into(),
        reference: Some(COMMIT.into()).into(),
        receipt: Some(receipt.clone()).into(),
        ..Default::default()
    };
    assert_eq!(
        recover_fix_ref(&successor, &snapshot.info.repo, &receipt, &cancel)
            .await
            .unwrap(),
        RefStatus::Exists
    );
    assert_eq!(*successor.events.borrow(), ["ref"]);
    successor.reference.replace(Some(TREE.into()));
    assert!(
        recover_fix_ref(&successor, &snapshot.info.repo, &receipt, &cancel)
            .await
            .is_err()
    );
    assert_eq!(successor.reference.borrow().as_deref(), Some(TREE));
    let bad_proof = PublishProbe {
        owned: true.into(),
        invalid_proof: true,
        ..Default::default()
    };
    assert!(publish_prepared_fix(&bad_proof, input()).await.is_err());
    assert_eq!(
        *bad_proof.events.borrow(),
        ["snapshot", "commit", "compare"]
    );
    for (probe, expected) in [
        (
            PublishProbe {
                owned: true.into(),
                receipt_failures: 2.into(),
                ..Default::default()
            },
            vec![
                "snapshot", "commit", "compare", "snapshot", "record", "record",
            ],
        ),
        (
            PublishProbe {
                owned: true.into(),
                lose_on_record: true,
                ..Default::default()
            },
            vec!["snapshot", "commit", "compare", "snapshot", "record"],
        ),
        (
            PublishProbe {
                owned: true.into(),
                drift_at: Some(1),
                ..Default::default()
            },
            vec!["snapshot"],
        ),
        (
            PublishProbe {
                owned: true.into(),
                drift_at: Some(2),
                ..Default::default()
            },
            vec!["snapshot", "commit", "compare", "snapshot"],
        ),
    ] {
        assert!(publish_prepared_fix(&probe, input()).await.is_err());
        assert_eq!(*probe.events.borrow(), expected);
        assert!(probe.reference.borrow().is_none());
    }
}
