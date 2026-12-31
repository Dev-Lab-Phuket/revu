#![cfg(unix)]

use revu_engine::{
    cli::static_resync::{StaticResync, resync_static_summary},
    stages::r#static::{CiSource, StaticRunnerKind, StaticToolConfig},
    state::{
        self, StateDb,
        db::transactions::{FinishRun, RunStatus, StartRun, SuccessfulPost},
    },
    vcs::*,
};
mod provider_vcs_cases;
mod providers_support;

use providers_support::{assert_reaped, http};
use revu_core::test_support::shell_fixture;
use serde_json::{Value, json};
use std::{fs, future::Future, sync::Arc, time::Duration};

fn run<T>(future: impl Future<Output = T>) -> T {
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap()
        .block_on(future)
}

struct Fake {
    dir: tempfile::TempDir,
    gh: Gh,
}
impl Fake {
    fn new(script: &str) -> Self {
        Self::with_env(script, &[])
    }
    fn with_env(script: &str, vars: &[(&str, &str)]) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let bin = dir.path().join("gh");
        shell_fixture(&bin, format!("#!/bin/sh\ncd \"${{FIXTURE:?}}\" || exit 90\nprintf '%s\\n' \"$*\" >> calls\n{script}\n")).unwrap();
        let mut env: revu_core::child_env::ChildEnv = vars
            .iter()
            .map(|(name, value)| ((*name).into(), (*value).into()))
            .collect();
        env.insert("FIXTURE".into(), dir.path().as_os_str().into());
        let config = revu_core::config::parse_config("", Some(dir.path()), dir.path()).unwrap();
        let gh = github_provider(&config, bin, &env, None, None).unwrap();
        Self { dir, gh }
    }
    fn path(&self, name: &str) -> std::path::PathBuf {
        self.dir.path().join(name)
    }
    fn calls(&self) -> String {
        fs::read_to_string(self.path("calls")).unwrap_or_default()
    }
}
#[test]
fn providers_vcs_app_oracle() {
    provider_vcs_cases::app_oracle();
}

#[test]
fn providers_vcs_gh_adapter() {
    provider_vcs_cases::gh_adapter();
}

#[test]
fn providers_vcs_artifact_raw_bytes_and_download_cap() {
    const LIMIT: usize = 1024;
    const FINISHED: &str = "2026-06-01T00:00:00Z";
    let mut fake = Fake::new(
        r#"
case "$*" in
  'api repos/example/project/actions/runs?head_sha='*'&per_page=100 --paginate --slurp') /bin/cat workflow;;
  'api repos/example/project/actions/runs/42/artifacts?per_page=100 --paginate --slurp') printf '%s' '[{"total_count":3,"artifacts":[{"id":2,"name":"reports","expired":true},{"id":3,"name":"ignored","expired":false}]},{"total_count":3,"artifacts":[{"id":4,"name":"reports","expired":false,"archive_download_url":"https://invalid.example/never-use"}]}]';;
  'api repos/example/project/actions/artifacts/4/zip') /bin/cat archive;;
  'api user --jq .login') printf '%s' 'revu[bot]';;
  'api repos/example/project/issues/12/comments --paginate --slurp') /bin/cat remote;;
  'pr view 12 --repo example/project --json '*) /bin/cat head;;
  'api repos/example/project/issues/comments/77 --method PATCH --input -')
    /bin/cat > patch.json
    printf '%s' '{"id":77}';;
  *) exit 90;;
esac"#,
    );
    fake.gh = fake.gh.with_test_artifact_zip_limit(LIMIT);
    let commit = "a".repeat(40);
    fs::write(
        fake.path("workflow"),
        json!([{"total_count":1,"workflow_runs":[{"id":42,"head_sha":commit,"status":"completed"}]}]).to_string(),
    )
    .unwrap();
    let archive = fake.path("archive");
    let destination = fake.path("download.zip");
    let mut writer = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
    writer
        .start_file("report.json", zip::write::SimpleFileOptions::default())
        .unwrap();
    std::io::Write::write_all(&mut writer, &[0xff, 0xfe, 0x1b]).unwrap();
    let bytes = writer.finish().unwrap().into_inner();
    fs::write(&archive, &bytes).unwrap();
    assert_eq!(
        run(fake
            .gh
            .download_artifact("example/project", &commit, "reports", &destination))
        .unwrap(),
        ArtifactStatus::Ok
    );
    assert_eq!(fs::read(&destination).unwrap(), bytes);
    fs::remove_file(&destination).unwrap();
    fs::write(&archive, [0; LIMIT + 1]).unwrap();
    let error = run(fake
        .gh
        .download_artifact("example/project", &commit, "reports", &destination))
    .unwrap_err();
    assert!(matches!(error, GhError::Malformed(_)));
    assert!(error.to_string().contains("50 MiB"));
    assert!(!destination.exists());
    assert_eq!(fake.calls().matches("/actions/artifacts/4/zip").count(), 2);
    assert!(!fake.calls().contains("invalid.example"));
    assert!(!fake.calls().contains("run download"));

    let pr = PrInfo {
        repo: "example/project".into(),
        number: 12,
        head_sha: commit,
        base_sha: "b".repeat(40),
        base_ref: "main".into(),
    };
    let summary = "<!-- revu:summary -->\n\n### Static tools\n\n| Tool | Status | Findings | Detail |\n| --- | --- | ---: | --- |\n| reports | pending | 0 |  |\n\n### Static checks\n\n| Tool | Status | Findings | Detail |\n| --- | --- | ---: | --- |\n| reports | pending | 0 |  |\n";
    fs::write(
        fake.path("remote"),
        json!([[{"id":77,"body":summary,"user":{"login":"revu[bot]"}}]]).to_string(),
    )
    .unwrap();
    fs::write(
        fake.path("head"),
        json!({"number":12,"baseRefName":pr.base_ref,"baseRefOid":pr.base_sha,
            "headRefName":"feature","headRefOid":pr.head_sha,"author":{"login":"alice"}})
        .to_string(),
    )
    .unwrap();
    let mut db = StateDb::open(fake.path("state.db")).unwrap();
    db.start_run(StartRun {
        id: "posted",
        repo: &pr.repo,
        pr: Some(12),
        mode: "pr",
        started_at: Some(FINISHED),
        pid: None,
        metrics: Default::default(),
    })
    .unwrap();
    db.record_successful_post(SuccessfulPost {
        repo: &pr.repo,
        pr: 12,
        head_sha: &pr.head_sha,
        summary_comment_id: "77",
        run_id: "posted",
        findings: &[],
        static_pending: true,
        summary_markdown: Some(summary),
        continuity: Default::default(),
        finish: FinishRun {
            status: RunStatus::Completed,
            finished_at: Some(FINISHED),
            ..Default::default()
        },
    })
    .unwrap();
    let tools = [StaticToolConfig {
        name: "reports".into(),
        runner: StaticRunnerKind::Ci,
        source: Some(CiSource::Artifact),
        cmd: None,
        image: None,
        artifact: Some("reports".into()),
        format: None,
        check: None,
    }];
    let refresh = |db: &mut StateDb| {
        let prior = db.get_pr_state(&pr.repo, 12).unwrap().unwrap();
        run(Box::pin(resync_static_summary(StaticResync {
            checkout: fake.dir.path(),
            pr: &pr,
            provider: &fake.gh,
            state: db,
            tools: &tools,
            prior: &prior,
            tmp: fake.dir.path(),
            cancel: &Cancellation::new(),
            now: "2026-06-01T12:00:00Z".parse().unwrap(),
            diagnostic: &mut |note| panic!("{note}"),
        })))
        .unwrap();
    };

    refresh(&mut db);
    let patch: Value = serde_json::from_slice(&fs::read(fake.path("patch.json")).unwrap()).unwrap();
    let body = patch["body"].as_str().unwrap();
    let row = "| reports | failed | 0 | gh malformed response: artifact ZIP exceeds 50 MiB |";
    assert_eq!(body.matches(row).count(), 2, "{body}");
    let updated = db.get_pr_state(&pr.repo, 12).unwrap().unwrap();
    assert_eq!(updated.summary_markdown.as_deref(), Some(body));
    assert!(!updated.static_pending);
    let calls = fake.calls();
    assert_eq!(calls.matches("--method PATCH").count(), 1);
    assert!(!calls.contains("--method POST"));
    assert_eq!(calls.matches("/actions/artifacts/4/zip").count(), 3);

    refresh(&mut db);
    assert_eq!(fake.calls(), calls);
}

#[test]
fn providers_vcs_artifact_disappears_before_download() {
    let fake = Fake::new(
        r#"
case "$2" in
  */actions/runs'?head_sha='*) /bin/cat workflow;;
  */runs/42/artifacts*) printf '%s' '[{"total_count":1,"artifacts":[{"id":4,"name":"reports","expired":false}]}]';;
  */runs/43/artifacts*) printf '%s' '[{"total_count":1,"artifacts":[{"id":5,"name":"reports","expired":false}]}]';;
  */artifacts/4/zip) printf 'gh: Gone (HTTP 410)' >&2; exit 1;;
  */artifacts/5/zip) printf 'report';;
  *) exit 90;;
esac"#,
    );
    let commit = "a".repeat(40);
    fs::write(
        fake.path("workflow"),
        json!([{"total_count":2,"workflow_runs":[{"id":42,"head_sha":commit,"status":"completed"},{"id":43,"head_sha":commit,"status":"completed"}]}]).to_string(),
    )
    .unwrap();
    let destination = fake.path("download.zip");
    assert_eq!(
        run(fake
            .gh
            .download_artifact("example/project", &commit, "reports", &destination))
        .unwrap(),
        ArtifactStatus::Ok
    );
    assert!(fake.calls().contains("/actions/artifacts/4/zip"));
    assert_eq!(fs::read(destination).unwrap(), b"report");
}

fn reference() -> PrRef {
    PrRef {
        repo: "example/project".into(),
        number: 12,
    }
}

#[test]
fn providers_vcs_graphql_oracle() {
    let fixture: Value = serde_json::from_str(include_str!(
        "../../revu/tests/golden/providers_vcs/oracle.json"
    ))
    .unwrap();
    let fake = Fake::new("printf '%s\\n' \"$@\" > args; /bin/cat > request; /bin/cat response");
    run(async {
        let vectors = fixture["mutations"].as_array().unwrap();
        assert_eq!(vectors.len(), 3, "expected all mutation parity vectors");
        assert_eq!(
            vectors
                .iter()
                .map(|v| v["kind"].as_str().unwrap())
                .collect::<Vec<_>>(),
            ["reply", "reply", "resolve"]
        );
        for vector in vectors.iter().chain(vectors) {
            let kind = vector["kind"].as_str().unwrap();
            let thread = vector["threadId"].as_str().unwrap();
            let body = vector["body"].as_str().unwrap();
            let id = &vector["request"]["variables"]["clientMutationId"];
            assert_eq!(mutation_id(kind, thread, body), id.as_str().unwrap());
            let reply = json!({"data":{"addPullRequestReviewThreadReply":{"clientMutationId":id}}});
            let resolve = json!({"data":{"resolveReviewThread":{"clientMutationId":id,"thread":{"isResolved":true}}}});
            fs::write(
                fake.path("response"),
                if kind == "reply" { reply } else { resolve }.to_string(),
            )
            .unwrap();
            if kind == "reply" {
                fake.gh
                    .reply(&reference(), thread, body, WriteOptions::default())
                    .await
                    .unwrap();
            } else {
                fake.gh
                    .resolve_thread(&reference(), thread, WriteOptions::default())
                    .await
                    .unwrap();
            }
            assert_eq!(
                serde_json::from_str::<Value>(&fs::read_to_string(fake.path("request")).unwrap())
                    .unwrap(),
                vector["request"]
            );
            assert_eq!(
                json!(
                    fs::read_to_string(fake.path("args"))
                        .unwrap()
                        .lines()
                        .collect::<Vec<_>>()
                ),
                vector["args"]
            );
        }
        assert_eq!(
            mutation_id("reply", "x", &"a".repeat(170)),
            "revu-reply-60e9c92c5eb6a7f1"
        );
    });
}

struct PendingToken(tokio::sync::Notify, tokio::sync::Notify);
impl TokenSource for PendingToken {
    fn token<'a>(&'a self, _: &'a str) -> Operation<'a, String> {
        Box::pin(async {
            self.0.notify_one();
            self.1.notified().await;
            Ok("fixture-token".into())
        })
    }
}
struct RejectToken;
struct RejectHttpToken;
impl TokenSource for RejectHttpToken {
    fn token<'a>(&'a self, _: &'a str) -> Operation<'a, String> {
        Box::pin(async {
            Err(GhError::AppHttp {
                method: "GET",
                path: "sensitive token error".into(),
                status: 403,
            })
        })
    }
}
impl TokenSource for RejectToken {
    fn token<'a>(&'a self, _: &'a str) -> Operation<'a, String> {
        Box::pin(async { Err(GhError::Failed("sensitive token error")) })
    }
}

#[test]
fn providers_vcs_write_dispatch_fences() {
    let mut fake = Fake::new("exit 95");
    let pr = reference();
    run(async {
        let c = Cancellation::default();
        c.cancel();
        assert!(
            fake.gh
                .resolve_thread(
                    &reference(),
                    "T",
                    WriteOptions {
                        cancellation: Some(&c),
                        before_write: None
                    }
                )
                .await
                .unwrap_err()
                .not_dispatched()
        );
        let rejected =
            || -> Operation<'_, ()> { Box::pin(async { Err(GhError::Failed("reject")) }) };
        assert!(
            fake.gh
                .resolve_thread(
                    &reference(),
                    "T",
                    WriteOptions {
                        cancellation: None,
                        before_write: Some(&rejected)
                    }
                )
                .await
                .unwrap_err()
                .not_dispatched()
        );
        let started = tokio::sync::Notify::new();
        let ready = tokio::sync::Notify::new();
        let hook = || -> Operation<'_, ()> {
            Box::pin(async {
                started.notify_one();
                ready.notified().await;
                Ok(())
            })
        };
        let c = Cancellation::default();
        let (result, ()) = tokio::join!(
            fake.gh.resolve_thread(
                &pr,
                "T",
                WriteOptions {
                    cancellation: Some(&c),
                    before_write: Some(&hook)
                }
            ),
            async {
                started.notified().await;
                c.cancel();
            }
        );
        assert!(result.unwrap_err().not_dispatched());
        ready.notify_one();
        assert!(!fake.path("calls").exists());
        fake.gh = fake.gh.app(Arc::new(RejectToken), None).unwrap();
        let err = fake
            .gh
            .resolve_thread(&reference(), "T", WriteOptions::default())
            .await
            .unwrap_err();
        assert!(err.not_dispatched());
        assert!(!err.to_string().contains("sensitive"));
        fake.gh = fake.gh.app(Arc::new(RejectHttpToken), None).unwrap();
        let err = fake.gh.pull_request(&pr).await.unwrap_err();
        assert_eq!(err.to_string(), "GitHub App token acquisition failed");
        let err = fake
            .gh
            .resolve_thread(&pr, "T", WriteOptions::default())
            .await
            .unwrap_err();
        assert!(err.not_dispatched());
        assert_eq!(
            err.to_string(),
            "GitHub write not dispatched: GitHub App token acquisition failed"
        );
        assert!(fake.calls().is_empty());
        let source = Arc::new(PendingToken(Default::default(), Default::default()));
        fake.gh = fake.gh.app(source.clone(), None).unwrap();
        let c = Cancellation::default();
        let (result, ()) = tokio::join!(
            fake.gh.resolve_thread(
                &pr,
                "T",
                WriteOptions {
                    cancellation: Some(&c),
                    before_write: None
                }
            ),
            async {
                source.0.notified().await;
                c.cancel();
            }
        );
        assert!(result.unwrap_err().not_dispatched());
        source.1.notify_one();
        assert!(!fake.path("calls").exists());
        let missing = Gh::new(fake.path("absent"), &Default::default());
        assert!(
            missing
                .resolve_thread(&reference(), "T", WriteOptions::default())
                .await
                .unwrap_err()
                .not_dispatched()
        );
    });
}

struct Token;
impl TokenSource for Token {
    fn token<'a>(&'a self, repo: &'a str) -> Operation<'a, String> {
        Box::pin(async move { Ok(repo.replace('/', "-")) })
    }
}

#[test]
fn providers_vcs_post_launch_abort_timeout_and_invalid_output() {
    for script in [
        "/bin/cat >/dev/null; exit 1",
        "/bin/cat >/dev/null; printf 'invalid'",
        "/bin/cat >/dev/null; printf '{\"data\":{\"resolveReviewThread\":{\"thread\":{\"isResolved\":false}}}}'",
    ] {
        let fake = Fake::new(script);
        let error = run(fake
            .gh
            .resolve_thread(&reference(), "T", WriteOptions::default()))
        .unwrap_err();
        assert!(!error.not_dispatched());
        assert_eq!(fake.calls().lines().count(), 1);
    }
    let fake = Fake::new("exec 0<&-; exit 0");
    let err = run(fake.gh.reply(
        &reference(),
        "T",
        &"x".repeat(60_000),
        WriteOptions::default(),
    ))
    .unwrap_err();
    assert!(!err.not_dispatched());
    let mut fake =
        Fake::new("printf '%s' \"$$\" > pid; printf '%s' \"$GH_TOKEN\" >&2; exec /bin/sleep 30");
    fake.gh = fake
        .gh
        .app(Arc::new(Token), None)
        .unwrap()
        .with_timeout(Duration::from_secs(2));
    let err = run(fake
        .gh
        .resolve_thread(&reference(), "T", WriteOptions::default()))
    .unwrap_err();
    assert!(matches!(err, GhError::Timeout(_)));
    assert!(!err.to_string().contains("example-project"));
    assert_reaped(&fake.path("pid"));
    let fake = Fake::new("printf '%s' \"$$\" > pid; exec /bin/sleep 30");
    let c = Cancellation::default();
    let pr = reference();
    let (result, ()) = run(async {
        tokio::join!(
            fake.gh.resolve_thread(
                &pr,
                "T",
                WriteOptions {
                    cancellation: Some(&c),
                    before_write: None
                }
            ),
            async {
                for _ in 0..200 {
                    if fs::read_to_string(fake.path("pid")).is_ok_and(|pid| !pid.is_empty()) {
                        c.cancel();
                        return;
                    }
                    tokio::time::sleep(Duration::from_millis(5)).await;
                }
                panic!("child never launched");
            }
        )
    });
    assert!(matches!(result, Err(GhError::Cancelled)));
    assert_reaped(&fake.path("pid"));
}
