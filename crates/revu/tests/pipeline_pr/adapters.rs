//! Offline tests of the pinned PR context adapter boundary.

mod cli;
mod edges;

use std::{
    fs,
    os::unix::fs::symlink,
    path::{Path, PathBuf},
    time::Duration,
};

use revu_core::{
    child_env::ChildEnv, config::parse_config, test_support::TestContext, types::Status,
};
use revu_engine::{
    context::{linked::LinkedStatus, snapshot::SnapshotPreparation},
    input::{
        git::{Git, GitOptions, local::PrepareContext},
        pr::{
            PrRequest, PrScope, PrSnapshotOptions, PreparePrOptions, PreparedPrInput,
            prepare_pr_input,
        },
        pr_provider::{PrInfo, PrRef, ProviderError, VcsProvider},
        selection::{SelectionOptions, SelectionResult, select_review_input},
    },
    runner::{contracts::*, direct::DirectRunner, http::TransportError, usage::TurnAccounting},
    tools::policy::{GitNexusBinding, ToolHandler, ToolPolicy, Worktree},
};
use tokio_util::sync::CancellationToken;

struct Fixture {
    ctx: TestContext,
    env: ChildEnv,
    git: Git,
    info: PrInfo,
    prior: String,
    bin: PathBuf,
    tmp: PathBuf,
    linked: PathBuf,
}

impl VcsProvider for Fixture {
    fn pr_info(&self, _: &PrRef) -> Result<PrInfo, ProviderError> {
        Ok(self.info.clone())
    }

    fn checkout_worktree(
        &self,
        info: &PrInfo,
        cwd: &Path,
        repo: &Path,
        git: &Git,
        opts: GitOptions<'_>,
    ) -> Result<(), ProviderError> {
        git.text(
            repo,
            &[
                "worktree",
                "add",
                "--detach",
                cwd.to_str().unwrap(),
                &info.head_sha,
            ],
            opts,
        )?;
        Ok(())
    }
}

impl Fixture {
    fn new() -> Self {
        let ctx = TestContext::new().unwrap();
        let bin = ctx.root().join("bin");
        let tmp = ctx.root().join("tmp");
        let linked = ctx.root().join("linked");
        for dir in [&bin, &tmp, &linked] {
            fs::create_dir(dir).unwrap();
        }
        let env = [
            (
                "PATH".into(),
                std::env::join_paths(
                    std::iter::once(bin.clone()).chain(
                        std::env::split_paths(&std::env::var_os("PATH").unwrap())
                            .filter(|p| p.is_absolute()),
                    ),
                )
                .unwrap(),
            ),
            ("HOME".into(), ctx.home.as_os_str().to_owned()),
            ("GIT_CONFIG_NOSYSTEM".into(), "1".into()),
            ("GIT_CONFIG_GLOBAL".into(), "/dev/null".into()),
        ]
        .into();
        let git = Git::new(&env);
        let run = |cwd: &Path, args: &[&str]| {
            git.text(cwd, args, GitOptions::default()).unwrap().unwrap()
        };
        for cwd in [&ctx.repo, &linked] {
            run(cwd, &["init", "-qb", "main"]);
            run(cwd, &["config", "user.name", "Fixture"]);
            run(cwd, &["config", "user.email", "fixture@example.invalid"]);
            fs::write(cwd.join("README.md"), "fixture\n").unwrap();
            run(cwd, &["add", "."]);
            run(cwd, &["commit", "-qm", "base"]);
        }
        run(
            &ctx.repo,
            &[
                "remote",
                "add",
                "origin",
                "https://github.com/owner/repo.git",
            ],
        );
        let base = run(&ctx.repo, &["rev-parse", "HEAD"]).trim().to_owned();
        fs::write(
            ctx.repo.join("old.ts"),
            "export function earlierSymbol() {}\n",
        )
        .unwrap();
        run(&ctx.repo, &["add", "."]);
        run(&ctx.repo, &["commit", "-qm", "earlier"]);
        let prior = run(&ctx.repo, &["rev-parse", "HEAD"]).trim().to_owned();
        fs::write(ctx.repo.join("api.ts"), "export function prSymbol() {}\n").unwrap();
        run(&ctx.repo, &["add", "."]);
        run(&ctx.repo, &["commit", "-qm", "pinned"]);
        let head = run(&ctx.repo, &["rev-parse", "HEAD"]).trim().to_owned();
        run(&ctx.repo, &["reset", "--hard", &base]);
        fs::write(
            ctx.repo.join("api.ts"),
            "export function callerSymbol() {}\n",
        )
        .unwrap();
        Self {
            ctx,
            env,
            git,
            prior,
            bin,
            tmp,
            linked,
            info: PrInfo {
                repo: "owner/repo".into(),
                number: 7,
                head_sha: head,
                base_sha: base,
                base_ref: "main".into(),
            },
        }
    }

    fn pinned(&self) -> (PreparedPrInput, SelectionResult) {
        let pinned = prepare_pr_input(
            PrepareContext {
                git: &self.git,
                tmp: &self.tmp,
                options: GitOptions::default(),
                diagnostic: &|note| panic!("{note}"),
            },
            &self.ctx.repo,
            PrRequest::Number(7),
            self,
            &PreparePrOptions {
                incremental_from: Some(&self.prior),
                reviewed_base_sha: Some(&self.info.base_sha),
                ..Default::default()
            },
        )
        .unwrap();
        let selected = select_review_input(
            &self.git,
            &pinned.prepared.input,
            SelectionOptions::default(),
        );
        assert_eq!(pinned.scope, PrScope::Incremental);
        assert!(
            selected
                .input
                .changed_files
                .iter()
                .any(|name| name == "old.ts")
        );
        assert_eq!(
            selected
                .input
                .hunks
                .iter()
                .map(|h| h.file.as_str())
                .collect::<Vec<_>>(),
            ["api.ts"]
        );
        (pinned, selected)
    }

    fn script(&self, path: &Path, body: &str) {
        revu_core::test_support::shell_fixture(path, format!("set -eu\n{body}\n")).unwrap();
    }

    fn install_analyzer(&self, wrong: bool) {
        let package = self.ctx.root().join("gitnexus");
        fs::create_dir_all(package.join("dist/cli")).unwrap();
        fs::create_dir_all(package.join("dist/core/lbug")).unwrap();
        fs::write(
            package.join("package.json"),
            r#"{"name":"gitnexus","version":"1.6.12"}"#,
        )
        .unwrap();
        fs::write(
            package.join("dist/core/lbug/schema.js"),
            "// offline schema",
        )
        .unwrap();
        let program = package.join("dist/cli/index.js");
        fs::write(
            &program,
            include_str!("../../../revu-engine/tests/fixtures/providers_context/gitnexus-fake.py")
                .replace("if 'secondSymbol' in source:", "result['changed_symbols'].append(dict(uid='function:earlier', file='old.ts', name='earlierSymbol', kind='Function', line=1))\n            if 'secondSymbol' in source:")
                .replace(
                    "lastCommit=head, schemaFingerprint",
                    if wrong {
                        "lastCommit='0' * 40, schemaFingerprint"
                    } else {
                        "lastCommit=head, schemaFingerprint"
                    },
                ),
        )
        .unwrap();
        let output = std::process::Command::new("python3")
            .env_clear()
            .envs(&self.env)
            .args(["-I", "-S", "-c", "import sys; print(sys.executable)"])
            .output()
            .unwrap();
        assert!(output.status.success());
        symlink(
            String::from_utf8(output.stdout).unwrap().trim(),
            self.bin.join("node"),
        )
        .unwrap();
        symlink(program, self.bin.join("gitnexus")).unwrap();
    }
}

struct Reviewer(std::sync::Arc<std::sync::Mutex<Vec<serde_json::Value>>>);

impl Transport for Reviewer {
    fn complete<'a>(
        &'a self,
        request: TurnRequest<'a>,
    ) -> BoxFuture<'a, Result<TurnResponse, TransportError>> {
        Box::pin(async move {
            let mut reply = self.0.lock().unwrap();
            let messages = request.body["messages"].as_array().unwrap();
            let mut calls = vec![];
            let mut text = "";
            *reply = messages
                .iter()
                .filter(|row| row["role"] == "tool")
                .map(|row| serde_json::from_str(row["content"].as_str().unwrap()).unwrap())
                .collect();
            match reply.len() {
                0 => calls.push(ToolCall {
                    id: "context".into(),
                    name: "gitnexus_context".into(),
                    input: serde_json::json!({"name":"prSymbol", "file":"api.ts"}),
                }),
                1 => calls.push(ToolCall {
                    id: "impact".into(),
                    name: "gitnexus_impact".into(),
                    input: serde_json::json!({"symbol":"prSymbol", "file":"api.ts"}),
                }),
                _ => text = "done",
            }
            Ok(TurnResponse::new(
                text.into(),
                calls,
                serde_json::json!({"role":"assistant","content":text}),
                TurnAccounting::new(request.route, Default::default(), true),
            ))
        })
    }
}

async fn run_reviewer(
    fixture: &Fixture,
    pinned: &PreparedPrInput,
    policy: ToolPolicy,
    handler: Box<dyn ToolHandler>,
) -> Vec<serde_json::Value> {
    let config = parse_config(
        r#"
[engine.direct]
models = { "fixture/reviewer" = "fake" }
[engine.direct.endpoints.fake]
transport = "openai-compatible"
base_url = "http://127.0.0.1:9161/v1"
"#,
        Some(&fixture.ctx.home),
        &fixture.ctx.repo,
    )
    .unwrap();
    let reply = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
    let mut runner = DirectRunner::with_transport(
        &config,
        Worktree::bind(pinned.prepared.cwd()).unwrap(),
        policy,
        Some(handler),
        Box::new(Reviewer(reply.clone())),
    );
    runner.freeze_routes(&["fixture/reviewer"]).unwrap();
    runner
        .run(RunOptions {
            model: "fixture/reviewer",
            agent: "reviewer",
            prompt: "fixture",
            max_turns: Some(4),
            tool_budget: None,
            timeout: Duration::from_secs(10),
            finalize_on_limit: false,
            transport_retries: false,
            telemetry: None,
            write_scope: None,
            cache_key: None,
            variant: None,
            cancel: &CancellationToken::new(),
        })
        .await
        .unwrap();
    std::mem::take(&mut *reply.lock().unwrap())
}

#[tokio::test]
async fn pipeline_pr_pinned_context_uses_incremental_hunks_without_tool_grant() {
    let fixture = Fixture::new();
    fixture.install_analyzer(false);
    fixture.script(&fixture.bin.join("rg"), "case \"$*\" in *earlierSymbol*|*callerSymbol*) exit 12;; esac\ncase \"$*\" in *prSymbol*) printf './consumer.ts:1:prSymbol()\\n';; *) exit 13;; esac");
    let (pinned, selected) = fixture.pinned();
    let config = parse_config(
        "[context]\nprovider = 'gitnexus'",
        Some(&fixture.ctx.home),
        &fixture.ctx.repo,
    )
    .unwrap();
    let cancel = CancellationToken::new();
    let mut opts = PrSnapshotOptions {
        config: &config,
        env: &fixture.env,
        tmp: &fixture.tmp,
        cancel: &cancel,
        force: false,
        trivial: true,
        admission_refused: false,
    };
    assert!(matches!(
        pinned
            .prepare_context_snapshot(&selected.input, &opts)
            .await
            .unwrap(),
        Some(SnapshotPreparation::NotApplicable("empty or trivial scope"))
    ));
    assert!(
        pinned
            .collect_linked_context(
                &selected.input,
                &[fixture.linked.display().to_string()],
                true,
                &fixture.env,
                &cancel
            )
            .await
            .unwrap()
            .is_none()
    );
    opts.trivial = false;
    let snapshot = pinned
        .prepare_context_snapshot(&selected.input, &opts)
        .await
        .unwrap()
        .unwrap();
    let SnapshotPreparation::Ready(binding) = &snapshot else {
        panic!("snapshot unavailable")
    };
    assert_eq!(binding.identity().head_sha, fixture.info.head_sha);
    assert!(GitNexusBinding::from_trusted_repo(&fixture.ctx.repo).is_none());
    let marker = fixture.ctx.root().join("live-launcher-ran");
    fs::create_dir(fixture.ctx.repo.join(".gitnexus")).unwrap();
    // The live launcher is a Node input, not an executable; the binding
    // deliberately requires a regular file rather than a symlink.
    fs::write(
        fixture.ctx.repo.join(".gitnexus/run.cjs"),
        format!(
            "require('fs').writeFileSync({:?}, 'ran')",
            marker.to_str().unwrap()
        ),
    )
    .unwrap();
    let host = GitNexusBinding::from_trusted_repo(&fixture.ctx.repo).unwrap();
    let denied_handler = pinned.snapshot_reviewer_tools(&snapshot, &host).unwrap();
    let denied = run_reviewer(
        &fixture,
        &pinned,
        ToolPolicy::new(&[], None),
        denied_handler,
    )
    .await;
    assert_eq!(denied.len(), 2);
    assert!(
        denied.iter().all(|reply| reply["ok"] == false),
        "{denied:?}"
    );
    let handler = pinned.snapshot_reviewer_tools(&snapshot, &host).unwrap();
    let policy = || ToolPolicy::new(&[], GitNexusBinding::from_trusted_repo(&fixture.ctx.repo));
    let replies = run_reviewer(&fixture, &pinned, policy(), handler).await;
    assert_eq!(replies.len(), 2);
    let mut graph = PathBuf::new();
    for reply in replies {
        assert_eq!(reply["ok"], true, "{reply}");
        let data: serde_json::Value =
            serde_json::from_str(reply["result"].as_str().unwrap()).unwrap();
        assert_eq!(data["name"], "prSymbol");
        assert_eq!(data["head"], fixture.info.head_sha);
        let observed = PathBuf::from(data["graph"].as_str().unwrap());
        assert!(graph.as_os_str().is_empty() || graph == observed);
        graph = observed;
    }
    let calls = fs::read_to_string(graph.parent().unwrap().join("home/calls")).unwrap();
    assert_eq!(
        calls,
        "initialize\nlist_repos\ncontext\ninitialize\nlist_repos\nimpact\n"
    );
    assert!(!marker.exists());
    let risk = pinned
        .context_risk(&selected, Some(&snapshot), &opts)
        .await
        .unwrap()
        .unwrap();
    assert_ne!(
        risk.report.status,
        Status::Unavailable,
        "{:?}",
        risk.report.notes
    );
    assert_eq!(
        risk.report
            .entries
            .iter()
            .map(|r| r.symbol.as_str())
            .collect::<Vec<_>>(),
        ["prSymbol"]
    );
    let missing = fixture.ctx.root().join("missing").display().to_string();
    let links = [fixture.linked.display().to_string(), missing.clone()];
    let linked = pinned
        .collect_linked_context(&selected.input, &links, false, &fixture.env, &cancel)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(linked.status, LinkedStatus::Partial);
    assert!(!linked.exact);
    assert_eq!(linked.symbols, ["prSymbol"]);
    assert_eq!(linked.consumers[0].file, "./consumer.ts");
    assert_eq!(linked.provenance.len(), 1);
    assert!(
        linked
            .diagnostics
            .iter()
            .any(|note| note.contains(&missing))
    );
    let unavailable = pinned
        .collect_linked_context(&selected.input, &[missing], false, &fixture.env, &cancel)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(unavailable.status, LinkedStatus::Unavailable);
    assert!(!unavailable.exact);
    // A same-length edit after a successful call must not reuse stale graph evidence.
    let handler = pinned
        .snapshot_reviewer_tools(
            &snapshot,
            &GitNexusBinding::from_trusted_repo(&fixture.ctx.repo).unwrap(),
        )
        .unwrap();
    let source = graph.join("api.ts");
    let contents = fs::read_to_string(&source).unwrap();
    fs::write(source, contents.replace("prSymbol", "noSymbol")).unwrap();
    let replies = run_reviewer(&fixture, &pinned, policy(), handler).await;
    assert_eq!(replies.len(), 2);
    assert!(
        replies.iter().all(|reply| reply["ok"] == false),
        "{replies:?}"
    );
    assert!(!binding.is_usable());
    drop(snapshot);
    pinned.prepared.cleanup(&fixture.git).unwrap();
    assert_eq!(fs::read_dir(&fixture.tmp).unwrap().count(), 0);
}
