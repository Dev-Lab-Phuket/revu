#[path = "support/direct_sandbox.rs"]
mod fixture;

use revu_core::test_support::TestContext;
use revu_engine::{
    runner::contracts::BoxFuture,
    tools::{
        dispatch::SandboxTools,
        gitnexus::McpProvider,
        policy::{ToolContext, ToolHandler, ToolPolicy},
        process::{ProcessError, ProcessOptions, ProcessResult, ProcessRunner, SystemProcess},
    },
};
use serde_json::{Value, json};
use std::{
    fs,
    sync::{Arc, Mutex},
};

#[derive(Default)]
struct Log {
    command: Mutex<Vec<Vec<String>>>,
    results: Mutex<Vec<Value>>,
}
struct GitProcess(Arc<Log>);
impl ProcessRunner for GitProcess {
    fn run<'a>(
        &'a self,
        argv: &'a [&str],
        opts: ProcessOptions<'a>,
    ) -> BoxFuture<'a, Result<ProcessResult, ProcessError>> {
        Box::pin(async move {
            assert!(opts.git);
            assert_eq!(opts.max_output_bytes, 262_144);
            self.0
                .command
                .lock()
                .unwrap()
                .push(argv.iter().map(|s| (*s).into()).collect());
            SystemProcess.run(argv, opts).await
        })
    }
}
struct Capture(Arc<Log>);
impl ToolHandler for Capture {
    fn call<'a>(
        &'a self,
        name: &'a str,
        input: &'a Value,
        context: &'a ToolContext<'a>,
    ) -> BoxFuture<'a, Value> {
        Box::pin(async move {
            let tool =
                SandboxTools::new(Box::new(GitProcess(self.0.clone())), Box::new(McpProvider));
            let result = tool.call(name, input, context).await;
            self.0.results.lock().unwrap().push(result.clone());
            result
        })
    }
}

fn git(ctx: &TestContext, args: &[&str]) -> String {
    let result = std::process::Command::new("git")
        .env_clear()
        .env("PATH", std::env::var_os("PATH").unwrap())
        .env("HOME", &ctx.home)
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .current_dir(&ctx.repo)
        .args(args)
        .output()
        .unwrap();
    assert!(
        result.status.success(),
        "{}",
        String::from_utf8_lossy(&result.stderr)
    );
    String::from_utf8(result.stdout).unwrap()
}
fn repo() -> TestContext {
    let ctx = TestContext::new().unwrap();
    git(&ctx, &["init", "-q"]);
    git(&ctx, &["config", "user.name", "Fixture"]);
    git(&ctx, &["config", "user.email", "fixture@example.invalid"]);
    fs::write(ctx.repo.join("visible"), "original\n").unwrap();
    fs::write(ctx.repo.join("hidden"), "confidential\n").unwrap();
    git(&ctx, &["add", "--", "visible", "hidden"]);
    git(&ctx, &["commit", "-qm", "fixture"]);
    ctx
}
async fn run(ctx: &TestContext, calls: &[(&str, Value)]) -> Arc<Log> {
    let log = Arc::new(Log::default());
    fixture::run(
        ctx,
        ToolPolicy::new(&["hidden".into()], None),
        Box::new(Capture(log.clone())),
        "reviewer",
        None,
        calls,
    )
    .await
    .unwrap();
    log
}

#[tokio::test]
async fn direct_sandbox_git_denies_before_dispatch() {
    let ctx = repo();
    let calls = [
        json!({"subcommand":"reset","args":["--hard"]}),
        json!({"subcommand":"diff","args":["--ext-diff"]}),
        json!({"subcommand":"show","args":["HEAD:path"]}),
        json!({"subcommand":"diff","args":["--","../outside"]}),
        json!({"subcommand":"diff","args":["--","hidden"]}),
        json!({"subcommand":"show","args":["--","./hidden"]}),
        json!({"subcommand":"diff","args":["--",":(glob)*"]}),
    ]
    .map(|value| ("git", value));
    let before = fs::read(ctx.repo.join(".git/index")).unwrap();
    let log = run(&ctx, &calls).await;
    assert_eq!(
        *log.results.lock().unwrap(),
        vec![json!({"ok":false,"error":"git failed"}); calls.len()]
    );
    assert!(log.command.lock().unwrap().is_empty());
    assert_eq!(fs::read(ctx.repo.join(".git/index")).unwrap(), before);
}

#[tokio::test]
async fn direct_sandbox_git_preflight_and_eligible_diff() {
    let ctx = repo();
    fs::write(ctx.repo.join("visible"), "updated\n").unwrap();
    let diff = ("git", json!({"subcommand":"diff","args":[]}));
    let log = run(&ctx, std::slice::from_ref(&diff)).await;
    assert_eq!(log.results.lock().unwrap()[0]["ok"], true);
    assert!(
        log.results.lock().unwrap()[0]["output"]
            .as_str()
            .unwrap()
            .contains("+updated")
    );
    {
        let commands = log.command.lock().unwrap();
        assert_eq!(commands.len(), 2);
        assert!(commands[0].iter().any(|s| s == "--name-only"));
        assert!(
            commands
                .iter()
                .all(|c| c.iter().any(|s| s == "--no-ext-diff")
                    && c.iter().any(|s| s == "--no-textconv"))
        );
    }
    fs::write(ctx.repo.join("hidden"), "do not disclose\n").unwrap();
    let before = fs::read(ctx.repo.join(".git/index")).unwrap();
    let log = run(
        &ctx,
        &[diff, ("git", json!({"subcommand":"show","args":["HEAD"]}))],
    )
    .await;
    assert_eq!(
        *log.results.lock().unwrap(),
        vec![json!({"ok":false,"error":"git failed"}); 2]
    );
    {
        let commands = log.command.lock().unwrap();
        assert_eq!(commands.len(), 3);
        assert!(commands[0].iter().any(|s| s == "--name-only"));
        assert_eq!(commands[1][1], "rev-parse");
        assert!(commands[2].iter().any(|s| s == "--name-only"));
    }
    assert_eq!(fs::read(ctx.repo.join(".git/index")).unwrap(), before);
    assert_eq!(
        fs::read_to_string(ctx.repo.join("hidden")).unwrap(),
        "do not disclose\n"
    );
}

#[tokio::test]
async fn direct_sandbox_git_show_requires_commits() {
    let ctx = repo();
    fs::write(ctx.repo.join("hidden"), "fixtureblob").unwrap();
    git(&ctx, &["add", "--", "hidden"]);
    git(&ctx, &["commit", "-qm", "update ignored file"]);
    let blob = git(&ctx, &["rev-parse", "HEAD:hidden"]);
    let tree = git(&ctx, &["rev-parse", "HEAD^{tree}"]);
    let commit = git(&ctx, &["rev-parse", "HEAD^"]);
    let log = run(
        &ctx,
        &[
            ("git", json!({"subcommand":"show","args":[blob.trim()]})),
            ("git", json!({"subcommand":"show","args":[tree.trim()]})),
            (
                "git",
                json!({"subcommand":"show","args":["HEAD^","--","visible"]}),
            ),
        ],
    )
    .await;
    let results = log.results.lock().unwrap();
    for result in &results[..2] {
        assert_eq!(*result, json!({"ok":false,"error":"git failed"}));
    }
    assert_eq!(results[2]["ok"], true);
    assert!(results[2]["output"].as_str().unwrap().contains("+original"));
    let commands = log.command.lock().unwrap();
    assert_eq!(commands.len(), 5);
    assert!(commands[..3].iter().all(|argv| argv[1] == "rev-parse"));
    assert!(
        commands[3..]
            .iter()
            .all(|argv| argv[1] == "show" && argv[2] == commit.trim())
    );
}

#[tokio::test]
async fn direct_sandbox_git_output_wraps_at_reference_limit() {
    let ctx = repo();
    // git log emits the explicitly requested format followed by a newline.
    git(&ctx, &["commit", "--allow-empty", "-qm", "second"]);
    let message = "x".repeat(262_143);
    fs::write(ctx.repo.join("message"), &message).unwrap();
    git(
        &ctx,
        &[
            "commit",
            "--allow-empty",
            "--cleanup=verbatim",
            "-qF",
            "message",
        ],
    );
    let call = (
        "git",
        json!({"subcommand":"log","args":["-n","1","--format=%s"]}),
    );
    let at = run(&ctx, std::slice::from_ref(&call)).await;
    assert_eq!(
        at.results.lock().unwrap()[0],
        json!({"ok":true,"output":format!("{message}\n"),"truncated":false})
    );
    fs::write(ctx.repo.join("message"), format!("{message}y")).unwrap();
    git(
        &ctx,
        &[
            "commit",
            "--allow-empty",
            "--cleanup=verbatim",
            "-qF",
            "message",
        ],
    );
    let over = run(&ctx, &[call]).await;
    assert_eq!(
        over.results.lock().unwrap()[0],
        json!({"ok":true,"output":format!("{message}y"),"truncated":true,"notice":"Output truncated after 262144 bytes."})
    );
}

#[cfg(unix)]
#[tokio::test]
async fn direct_sandbox_git_dropping_dispatch_reaps_child() {
    use std::time::Duration;

    struct SlowGit;
    impl ProcessRunner for SlowGit {
        fn run<'a>(
            &'a self,
            _argv: &'a [&str],
            mut options: ProcessOptions<'a>,
        ) -> BoxFuture<'a, Result<ProcessResult, ProcessError>> {
            options.timeout = Duration::from_secs(30);
            Box::pin(revu_engine::tools::process::run_process(
                &[
                    "/bin/sh",
                    "-c",
                    "printf '%s\\n' $$ > child.pid; exec /bin/sleep 30",
                ],
                options,
            ))
        }
    }

    struct DropDispatch;
    impl ToolHandler for DropDispatch {
        fn call<'a>(
            &'a self,
            name: &'a str,
            input: &'a Value,
            context: &'a ToolContext<'a>,
        ) -> BoxFuture<'a, Value> {
            Box::pin(async move {
                let tools = SandboxTools::new(Box::new(SlowGit), Box::new(McpProvider));
                let pid_file = context.worktree().root().join("child.pid");
                let mut dispatch = tools.call(name, input, context);
                tokio::select! {
                    value = &mut dispatch => panic!("dispatch completed before drop: {value}"),
                    ready = tokio::time::timeout(Duration::from_secs(3), async {
                        loop {
                            if let Ok(text) = fs::read_to_string(&pid_file)
                                && let Some(pid) = text.strip_suffix('\n')
                                && pid.parse::<u32>().is_ok()
                            {
                                break;
                            }
                            tokio::time::sleep(Duration::from_millis(5)).await;
                        }
                    }) => ready.expect("child did not report its PID"),
                }
                drop(dispatch);
                json!({"ok":false})
            })
        }
    }

    let ctx = TestContext::new().unwrap();
    fixture::run(
        &ctx,
        ToolPolicy::new(&[], None),
        Box::new(DropDispatch),
        "reviewer",
        None,
        &[("git", json!({"subcommand":"diff","args":[]}))],
    )
    .await
    .unwrap();
    let pid = fs::read_to_string(ctx.repo.join("child.pid")).unwrap();
    tokio::time::timeout(Duration::from_secs(3), async {
        while std::process::Command::new("/bin/kill")
            .args(["-0", pid.trim()])
            .output()
            .unwrap()
            .status
            .success()
        {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("dispatch drop must kill and reap the child before the subprocess timeout");
}

#[cfg(unix)]
#[tokio::test]
async fn direct_sandbox_git_process_cap_and_cancellation_reap() {
    use revu_engine::tools::process::run_process;
    use std::time::Duration;
    use tokio_util::sync::CancellationToken;
    let ctx = TestContext::new().unwrap();
    let cancel = CancellationToken::new();
    let options = ProcessOptions {
        cwd: &ctx.repo,
        git: true,
        timeout: Duration::from_secs(2),
        max_output_bytes: 3,
        cancel: &cancel,
    };
    let exact = run_process(&["/bin/sh", "-c", "printf abc"], options)
        .await
        .unwrap();
    assert_eq!(exact.stdout, "abc");
    assert!(!exact.truncated);
    let over = run_process(
        &["/bin/sh", "-c", "printf abcd; while :; do :; done"],
        options,
    )
    .await
    .unwrap();
    assert_eq!(over.stdout, "abc");
    assert!(over.truncated && over.killed_for_output);
    let command = ["/bin/sh", "-c", "printf %s $$ > pid; while :; do :; done"];
    let stop = async {
        tokio::time::timeout(Duration::from_secs(1), async {
            while !ctx.repo.join("pid").is_file() {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .unwrap();
        cancel.cancel();
    };
    let (result, _) = tokio::join!(run_process(&command, options), stop);
    assert!(matches!(result, Err(ProcessError::Aborted)));
    let pid = fs::read_to_string(ctx.repo.join("pid")).unwrap();
    assert!(
        !std::process::Command::new("/bin/kill")
            .args(["-0", &pid])
            .output()
            .unwrap()
            .status
            .success()
    );
}
