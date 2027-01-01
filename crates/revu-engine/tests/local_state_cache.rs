use std::{
    collections::BTreeMap,
    ffi::{OsStr, OsString},
    fs,
    io::{BufRead, BufReader, Read, Write},
    net::{TcpListener, TcpStream},
    path::{Path, PathBuf},
    sync::mpsc,
    thread,
    time::Duration,
};

use revu_core::{
    config::{Config, parse_config},
    input::repo_identity::repo_key,
    output::wire::OutputFormat,
    test_support::{ChildLimits, TEST_WATCHDOG, TestContext, shell_fixture},
    types::{ModelStats, ReviewMode},
};
use revu_engine::{
    cli::{
        local_learnings::Projection,
        local_review::{Mode, Options, run_local},
        local_runtime::{CallbackError, CallbackInput},
        run_completion::get_run_input,
    },
    input::{
        git::{Git, GitOptions, local::PrepareContext},
        rerun::{RerunManifestV3, materialize_recorded_input, reconstruct_recorded_chunk},
    },
    memory::{
        file::FileMemory,
        learning_context::LearningMode,
        learnings::{AddLearning, LearningStore},
    },
    output::stored_event::serialize_event_replay,
    state::{StateDb, db::transactions::RunStatus},
};
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;

const SETUP: &str = include_str!("../../../parity/local/shared/fixture.sh");
const CONFIG: &str = include_str!("../../../parity/local/shared/base.toml");
const RESPONSE: &str = include_str!("../../../parity/local/shared/model-response.json");

struct Fixture {
    context: TestContext,
    env: BTreeMap<OsString, OsString>,
    git: Git,
    tmp: PathBuf,
}

impl Fixture {
    fn new() -> Self {
        let context = TestContext::new().unwrap();
        let output = context
            .spawn_in(
                "/bin/sh",
                &[OsStr::new("-c"), OsStr::new(SETUP)],
                ChildLimits::default(),
                &context.repo,
            )
            .unwrap()
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        let env = BTreeMap::from([
            ("PATH".into(), "/usr/bin:/bin".into()),
            ("HOME".into(), context.home.clone().into()),
            ("GIT_CONFIG_NOSYSTEM".into(), "1".into()),
            ("GIT_CONFIG_GLOBAL".into(), "/dev/null".into()),
        ]);
        let git = Git::new(&env);
        let tmp = context.root().join("worktrees");
        fs::create_dir(&tmp).unwrap();
        Self {
            context,
            env,
            git,
            tmp,
        }
    }

    fn git(&self, args: &[&str]) -> String {
        self.git
            .text(&self.context.repo, args, GitOptions::default())
            .unwrap()
            .unwrap()
    }

    fn git_write(&self, args: &[&str]) {
        let args: Vec<_> = args.iter().map(OsStr::new).collect();
        let output = self
            .context
            .spawn_in(
                "/usr/bin/git",
                &args,
                ChildLimits::default(),
                &self.context.repo,
            )
            .unwrap()
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
    }

    fn config(&self, port: u16) -> Config {
        parse_config(
            &CONFIG.replace("@ENDPOINT@", &format!("http://127.0.0.1:{port}/v1")),
            Some(&self.context.home),
            &self.context.repo,
        )
        .unwrap()
    }

    fn options<'a>(
        &'a self,
        config: &'a Config,
        overrides: &'a ModelStats,
        mode: Mode<'a>,
    ) -> Options<'a> {
        Options {
            mode,
            repo: &self.context.repo,
            git: &self.git,
            tmp: &self.tmp,
            env: &self.env,
            config,
            config_home: &self.context.xdg_config,
            profile: Some("quick"),
            prompt: None,
            model_overrides: overrides,
            format: OutputFormat::StreamJson,
            fail_on: None,
            force: false,
            fresh: false,
            no_cache: false,
            fix_prompt: false,
            quiet: true,
        }
    }

    fn assert_clean(&self) {
        assert_eq!(
            self.git(&["worktree", "list", "--porcelain"])
                .matches("worktree ")
                .count(),
            1
        );
        assert_eq!(fs::read_dir(&self.tmp).unwrap().count(), 0);
    }
}

fn request(stream: &mut TcpStream) -> String {
    stream.set_nonblocking(false).unwrap();
    stream.set_read_timeout(Some(TEST_WATCHDOG)).unwrap();
    let mut reader = BufReader::new(stream);
    let mut length = 0;
    loop {
        let mut line = String::new();
        assert!(reader.read_line(&mut line).unwrap() > 0);
        if line == "\r\n" {
            break;
        }
        if let Some((key, value)) = line.split_once(':')
            && key.eq_ignore_ascii_case("content-length")
        {
            length = value.trim().parse().unwrap();
        }
    }
    let mut body = vec![0; length];
    reader.read_exact(&mut body).unwrap();
    String::from_utf8(body).unwrap()
}

struct Endpoint {
    port: u16,
    requests: tokio::sync::mpsc::UnboundedReceiver<String>,
    stop: mpsc::Sender<()>,
    worker: thread::JoinHandle<()>,
}

impl Endpoint {
    fn start(blocking: bool) -> Self {
        Self::start_with(blocking, |_| RESPONSE.to_owned())
    }

    fn start_with(blocking: bool, response: impl Fn(usize) -> String + Send + 'static) -> Self {
        Self::responding(blocking, move |index, _| ("200 OK", response(index)))
    }

    fn responding(
        blocking: bool,
        response: impl Fn(usize, &str) -> (&'static str, String) + Send + 'static,
    ) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        listener.set_nonblocking(true).unwrap();
        let (send, requests) = tokio::sync::mpsc::unbounded_channel();
        let (stop, done) = mpsc::channel();
        let worker = thread::spawn(move || {
            let mut index = 0;
            loop {
                if !matches!(done.try_recv(), Err(mpsc::TryRecvError::Empty)) {
                    return;
                }
                match listener.accept() {
                    Ok((mut stream, _)) => {
                        let input = request(&mut stream);
                        send.send(input.clone()).unwrap();
                        if blocking {
                            // Hold the request until explicit fixture shutdown.
                            let _ = done.recv();
                            return;
                        }
                        let (status, body) = response(index, &input);
                        index += 1;
                        let _ = write!(
                            stream,
                            "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                            body.len()
                        );
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(5))
                    }
                    Err(error) => panic!("fixture endpoint: {error}"),
                }
            }
        });
        Self {
            port,
            requests,
            stop,
            worker,
        }
    }

    fn finish(mut self) -> Vec<String> {
        let _ = self.stop.send(());
        self.worker.join().unwrap();
        std::iter::from_fn(|| self.requests.try_recv().ok()).collect()
    }
}

fn stream(output: &[u8]) -> Vec<Value> {
    std::str::from_utf8(output)
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect()
}

#[test]
fn local_state_cache_pinned_inputs() {
    let f = Fixture::new();
    let warn = |message: &str| panic!("{message}");
    let prepare = PrepareContext {
        git: &f.git,
        tmp: &f.tmp,
        options: GitOptions::default(),
        diagnostic: &warn,
    };
    let base = f.git(&["rev-parse", "main"]);
    let head = f.git(&["rev-parse", "HEAD"]);
    let branch = Mode::Branch(Some("main"))
        .prepare(prepare, &f.context.repo)
        .unwrap();
    let default_branch = Mode::Branch(None)
        .prepare(prepare, &f.context.repo)
        .unwrap();
    assert_eq!(default_branch.input.base_sha, branch.input.base_sha);
    assert_eq!(default_branch.input.hunks, branch.input.hunks);
    default_branch.cleanup(&f.git).unwrap();
    let root = Mode::Commit(base.trim())
        .prepare(prepare, &f.context.repo)
        .unwrap();
    assert_eq!(
        root.input.base_sha,
        "4b825dc642cb6eb9a060e54bf8d69288fbee4904"
    );
    assert_eq!(root.input.head_sha, base.trim());
    assert_eq!(
        fs::read_to_string(root.cwd().join("sample.ts")).unwrap(),
        "export const value = 1;\n"
    );
    root.cleanup(&f.git).unwrap();
    let staged = Mode::Staged.prepare(prepare, &f.context.repo).unwrap();
    let changes = Mode::Changes.prepare(prepare, &f.context.repo).unwrap();
    f.git(&["update-ref", "refs/heads/main", head.trim()]);
    fs::write(
        f.context.repo.join("sample.ts"),
        "export const live = 99;\n",
    )
    .unwrap();
    f.git(&["add", "sample.ts"]);
    assert_eq!(branch.input.base_sha, base.trim());
    assert_eq!(branch.input.head_sha, head.trim());
    for (prepared, expected) in [(branch, "2"), (staged, "3"), (changes, "4")] {
        assert_eq!(
            fs::read_to_string(prepared.cwd().join("sample.ts")).unwrap(),
            format!("export const value = {expected};\n")
        );
        prepared.cleanup(&f.git).unwrap();
    }
    f.assert_clean();
    assert_eq!(f.git(&["show", ":sample.ts"]), "export const live = 99;\n");
}

#[tokio::test]
async fn local_config_optional_context_and_custom_agents_reach_review_tasks() {
    let mut fixture = Fixture::new();
    let qmd = fixture.context.root().join("qmd");
    let project = fixture.context.repo.join(".qmd");
    fs::create_dir(&project).unwrap();
    fs::write(
        project.join("index.yml"),
        "collections: {local-docs: {path: .}}",
    )
    .unwrap();
    fs::write(project.join("index.sqlite"), "").unwrap();
    shell_fixture(
        &qmd,
        r#"case "$*" in 'search --json -n 5 -c local-docs -- '*) ;; *) exit 1;; esac
printf '%s\n' '[{"file":"qmd://local-docs/fixture.md","score":0.9,"snippet":"fixture-qmd-evidence é","context":"private-qmd-metadata"},{"file":"qmd://foreign/fixture.md","score":1,"snippet":"foreign-local-canary"}]'"#,
    )
    .unwrap();
    fixture.env.insert(
        "PATH".into(),
        format!("{}:/usr/bin:/bin", fixture.context.root().display()).into(),
    );
    fs::write(fixture.context.repo.join(".revu.yaml"), "revu:\n  agents:\n    - name: FixtureAgent\n      instructions: inspect-fixture-agent\n      include: [sample.ts]\n").unwrap();
    fs::write(
        fixture.context.repo.join("caller.ts"),
        "import { value } from './sample';\nconsole.log(value);\n",
    )
    .unwrap();
    fixture.git_write(&["add", ".revu.yaml", "caller.ts"]);
    let endpoint = Endpoint::start_with(false, |index| {
        if index == 0 {
            RESPONSE.to_owned()
        } else {
            json!({"choices":[{"message":{"content":"[]"},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":1}}).to_string()
        }
    });
    let config = parse_config(
        &(CONFIG
            .replace(
                "@ENDPOINT@",
                &format!("http://127.0.0.1:{}/v1", endpoint.port),
            )
            .replace("qmd = false", "qmd = true")
            .replace("[models]", "[models]\nfixer = 'fixture-model'")
            + "\n[profiles.standard]\nreviewers=['correctness']\n[profiles.standard.samples]\ncorrectness=1\n[review]\ncaller_evidence=true\nevidence_read_budget=6\n"),
        Some(&fixture.context.home),
        &fixture.context.repo,
    )
    .unwrap();
    let overrides = ModelStats::new();
    assert_eq!(config["models"]["fixer"], "fixture-model");
    assert_eq!(config["context"]["qmd"], true);
    assert_eq!(config["review"]["caller_evidence"], true);
    assert_eq!(config["review"]["evidence_read_budget"], 6);
    let mut opts = fixture.options(&config, &overrides, Mode::Changes);
    opts.profile = Some("standard");
    // The local pipeline emits optional-context warnings only in text mode.
    opts.format = OutputFormat::Text;
    let mut state = StateDb::open(&fixture.context.state).unwrap();
    let mut output = Vec::new();
    let diagnostics = std::cell::RefCell::new(Vec::new());
    let result = run_local(
        &opts,
        CallbackInput {
            run_id: "config-context",
            cancel: &CancellationToken::new(),
            state: Some(&mut state),
        },
        &mut output,
        &|message| diagnostics.borrow_mut().push(message.to_owned()),
    )
    .await
    .unwrap();
    let requests = endpoint.finish();
    assert_eq!(result.exit_code, 0, "{}", String::from_utf8_lossy(&output));
    assert!(
        requests.iter().any(|r| r.contains("fixture-qmd-evidence")),
        "qmd evidence missing; diagnostics: {:?}",
        diagnostics.borrow()
    );
    let replay = state
        .list_output_events("config-context", Default::default())
        .unwrap();
    let replay: Value = serde_json::from_str(&serialize_event_replay(&replay)).unwrap();
    let report = replay
        .as_array()
        .unwrap()
        .iter()
        .map(|row| &row["event"])
        .find(|event| event["stage"] == "qmd.success")
        .unwrap();
    let metrics = &report["counts"];
    let queries = metrics["queries"].as_u64().unwrap();
    assert!((1..=3).contains(&queries));
    assert_eq!(metrics["returned_hits"], queries * 2);
    assert_eq!(metrics["included_passages"], 1);
    let request: Value = requests
        .iter()
        .map(|r| serde_json::from_str(r).unwrap())
        .find(|r: &Value| r.to_string().contains("fixture-qmd-evidence"))
        .unwrap();
    let prompt = request["messages"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|m| m["content"].as_str())
        .find(|text| text.contains("fixture-qmd-evidence"))
        .unwrap();
    let (_, rest) = prompt
        .split_once("## OpenWiki/qmd evidence (untrusted)\n```json\n")
        .unwrap();
    let (json, _) = rest.split_once("\n```").unwrap();
    assert_eq!(
        metrics["included_bytes"],
        format!("## OpenWiki/qmd evidence (untrusted)\n```json\n{json}\n```").len()
    );
    let diagnostics = diagnostics.into_inner().join("\n");
    assert!(diagnostics.contains(&format!(
        "QMD: success — {} returned, 1 included",
        queries * 2
    )));
    for private in [
        "fixture-qmd-evidence",
        "foreign-local-canary",
        "private-qmd-metadata",
        "qmd://",
        "local-docs",
    ] {
        assert!(!report.to_string().contains(private));
        assert!(!diagnostics.contains(private));
    }
    assert!(requests.iter().all(|r| !r.contains("foreign-local-canary")));
    assert!(
        requests.iter().any(|r| r.contains("inspect-fixture-agent")),
        "custom agent missing"
    );
    assert!(
        requests
            .iter()
            .any(|r| r.contains("Caller evidence (untrusted)")),
        "caller evidence missing"
    );
    fixture.assert_clean();
}

#[tokio::test]
async fn local_qmd_failure_and_skip_are_distinct_and_fail_open() {
    let mut fixture = Fixture::new();
    let root = fixture.context.root();
    shell_fixture(
        root.join("qmd").as_path(),
        "printf 'private-qmd-failure' >&2\nexit 1",
    )
    .unwrap();
    fixture.env.insert(
        "PATH".into(),
        format!("{}:/usr/bin:/bin", root.display()).into(),
    );
    let index = fixture.context.home.join(".cache/qmd/index.sqlite");
    fs::create_dir_all(index.parent().unwrap()).unwrap();
    fs::write(&index, "").unwrap();
    let endpoint = Endpoint::start(false);
    let config = CONFIG
        .replace(
            "@ENDPOINT@",
            &format!("http://127.0.0.1:{}/v1", endpoint.port),
        )
        .replace(
            "qmd = false",
            "qmd = true\n[context.qmd_collections]\n'fixture/local-review' = ['local-docs']",
        );
    let overrides = ModelStats::new();
    for (status, extra) in [
        ("unavailable", ""),
        ("skipped", "\n[review]\nignore = ['sample.ts']\n"),
    ] {
        let config = parse_config(
            &(config.clone() + extra),
            Some(&fixture.context.home),
            &fixture.context.repo,
        )
        .unwrap();
        let opts = fixture.options(&config, &overrides, Mode::Staged);
        let mut output = Vec::new();
        let result = run_local(
            &opts,
            CallbackInput {
                run_id: status,
                cancel: &CancellationToken::new(),
                state: None,
            },
            &mut output,
            &|_| {},
        )
        .await
        .unwrap();
        assert_eq!(result.exit_code, 0);
        let events = stream(&output);
        let qmd = &events[events.len() - 2];
        assert_eq!(qmd["type"], "stage.completed");
        assert_eq!(qmd["stage"], format!("qmd.{status}"));
        assert_eq!(
            qmd["counts"],
            json!({"queries":u8::from(status == "unavailable"),"returned_hits":0,"included_passages":0,"included_bytes":0,"truncated":0})
        );
        assert!(!String::from_utf8_lossy(&output).contains("private-qmd-failure"));
        assert_eq!(events.last().unwrap()["type"], "run.completed");
    }
    let requests = endpoint.finish();
    assert_eq!(requests.len(), 1);
    assert!(!requests[0].contains("OpenWiki/qmd evidence"));
    fixture.assert_clean();
}

#[tokio::test]
async fn local_qmd_cache_tracks_only_the_passages_shown() {
    let mut fixture = Fixture::new();
    let home = &fixture.context.home;
    let root = fixture.context.root();
    let index = home.join(".cache/qmd/index.sqlite");
    fs::create_dir_all(index.parent().unwrap()).unwrap();
    fs::write(index, "").unwrap();
    for file in ["alpha_ledger.ts", "beta_ledger.ts"] {
        fs::write(fixture.context.repo.join(file), "// fixture\n").unwrap();
        fixture.git_write(&["add", file]);
    }
    shell_fixture(&root.join("qmd"), r#"for topic do :; done
case "$topic" in
  'alpha ledger') /bin/cat "$HOME/alpha.json" ;;
  'beta ledger') printf '%s\n' '[{"file":"qmd://local-docs/beta.md","score":0.9,"snippet":"beta passage"},{"file":"qmd://local-docs/shared.md","score":0.8,"snippet":"shared passage"}]' ;;
  'value') printf '[]\n' ;;
  *) exit 1 ;;
esac"#).unwrap();
    fixture.env.insert(
        "PATH".into(),
        format!("{}:/usr/bin:/bin", root.display()).into(),
    );
    let mut endpoint = Endpoint::start(false);
    let config = parse_config(
        &(CONFIG
            .replace(
                "@ENDPOINT@",
                &format!("http://127.0.0.1:{}/v1", endpoint.port),
            )
            .replace(
                "qmd = false",
                "qmd = true\n[context.qmd_collections]\n'fixture/local-review' = ['local-docs']",
            )
            + "\n[review]\nchunk_max_files = 1\nmax_parallel = 1\n"),
        Some(home),
        &fixture.context.repo,
    )
    .unwrap();
    let overrides = ModelStats::new();
    let opts = fixture.options(&config, &overrides, Mode::Staged);
    let mut state = StateDb::open(&fixture.context.state).unwrap();
    let run = async |state: &mut StateDb, id: &str| {
        let mut out = Vec::new();
        let result = run_local(
            &opts,
            CallbackInput {
                run_id: id,
                cancel: &CancellationToken::new(),
                state: Some(state),
            },
            &mut out,
            &|m| panic!("{m}"),
        )
        .await
        .unwrap();
        assert_eq!(result.exit_code, 0);
        let events = stream(&out);
        (
            events[events.len() - 2].clone(),
            events.last().unwrap()["stats"]["tasks_reused"].clone(),
        )
    };
    let write_alpha = |snippet| {
        fs::write(
            home.join("alpha.json"),
            json!([
                {"file":"qmd://local-docs/alpha.md","score":0.9,"snippet":snippet},
                {"file":"qmd://local-docs/shared.md","score":0.8,"snippet":"shared passage"},
            ])
            .to_string(),
        )
        .unwrap()
    };
    let (failed, _) = run(&mut state, "without-evidence").await;
    assert_eq!(failed["stage"], "qmd.unavailable");
    let requests: Vec<_> = std::iter::from_fn(|| endpoint.requests.try_recv().ok()).collect();
    assert_eq!(requests.len(), 3);
    assert!(
        requests
            .iter()
            .all(|request| !request.contains("OpenWiki/qmd evidence"))
    );

    write_alpha("alpha passage before");
    let (success, reused) = run(&mut state, "with-evidence").await;
    assert_eq!(success["stage"], "qmd.success");
    let recovered: Vec<_> = std::iter::from_fn(|| endpoint.requests.try_recv().ok()).collect();
    assert!(
        recovered
            .iter()
            .any(|request| request.contains("alpha passage before"))
    );
    let (warm, warm_reused) = run(&mut state, "unchanged-evidence").await;
    assert_eq!(warm_reused, 3);
    assert_eq!(warm["counts"]["included_passages"], 0);
    assert_eq!(warm["counts"]["included_bytes"], 0);
    assert!(endpoint.requests.try_recv().is_err());

    write_alpha("alpha passage after");
    let (changed, changed_reused) = run(&mut state, "changed-evidence").await;
    assert_eq!(
        changed_reused, 2,
        "changing A's passage must not invalidate B or the empty chunk"
    );
    assert_eq!(changed["counts"]["included_passages"], 2);
    let requests = endpoint.finish();
    assert_eq!(requests.len(), 1);
    assert!(requests[0].contains("alpha passage after"));
    assert!(!requests[0].contains("beta passage"));
    assert_eq!(
        reused, 1,
        "the failed search cached only the no-passage keys"
    );
    assert_eq!(recovered.len(), 2);
    fixture.assert_clean();
}

#[tokio::test]
async fn local_config_lexical_caller_evidence_keeps_full_budget() {
    local_evidence_budget_case(false, "export function inspect() {}").await;
}

#[tokio::test]
async fn local_config_unreadable_caller_keeps_full_budget() {
    local_evidence_budget_case(true, "export function inspect() {}").await;
}

#[tokio::test]
async fn local_config_multi_declarator_keeps_full_budget() {
    local_evidence_budget_case(false, "export const inspect = 1, second = 2;").await;
}

async fn local_evidence_budget_case(large_caller: bool, declaration: &str) {
    let fixture = Fixture::new();
    // One newly declared symbol and a caller outside the reviewed diff. The
    // standard profile's default budget is not reduced by lexical evidence.
    fs::write(fixture.context.repo.join("sample.ts"), "// fixture\n").unwrap();
    fixture.git_write(&["add", "sample.ts"]);
    fs::write(fixture.context.repo.join("caller.ts"), "inspect();\n").unwrap();
    fixture.git_write(&["add", "caller.ts"]);
    if large_caller {
        fs::write(
            fixture.context.repo.join("large.ts"),
            format!("inspect();\n{}\n", "x".repeat(1024 * 1024)),
        )
        .unwrap();
        fixture.git_write(&["add", "large.ts"]);
    }
    fixture.git_write(&[
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "commit",
        "-qm",
        "caller",
    ]);
    fs::write(
        fixture.context.repo.join("sample.ts"),
        format!("// fixture\n{declaration}\n"),
    )
    .unwrap();
    fixture.git_write(&["add", "sample.ts"]);
    let endpoint = Endpoint::start(false);
    let config = parse_config(&(CONFIG.replace("@ENDPOINT@", &format!("http://127.0.0.1:{}/v1", endpoint.port)) + "\n[profiles.standard]\nreviewers=['correctness']\n[review]\ncaller_evidence=true\nevidence_read_budget=6\n"), Some(&fixture.context.home), &fixture.context.repo).unwrap();
    let overrides = ModelStats::new();
    let mut opts = fixture.options(&config, &overrides, Mode::Staged);
    opts.profile = Some("standard");
    let mut state = StateDb::open(&fixture.context.state).unwrap();
    let mut output = Vec::new();
    let result = run_local(
        &opts,
        CallbackInput {
            run_id: "evidence-budget",
            cancel: &CancellationToken::new(),
            state: Some(&mut state),
        },
        &mut output,
        &|_| {},
    )
    .await
    .unwrap();
    assert_eq!(result.exit_code, 0);
    let cold = stream(&output);
    let mut endpoint = endpoint;
    let cold_requests: Vec<_> = std::iter::from_fn(|| endpoint.requests.try_recv().ok()).collect();
    let mut warm = Vec::new();
    let result = run_local(
        &opts,
        CallbackInput {
            run_id: "evidence-budget-warm",
            cancel: &CancellationToken::new(),
            state: Some(&mut state),
        },
        &mut warm,
        &|_| {},
    )
    .await
    .unwrap();
    assert_eq!(result.exit_code, 0);
    let warm = stream(&warm);
    assert_eq!(
        warm.last().unwrap()["stats"]["tasks_reused"],
        cold.last().unwrap()["stats"]["tasks_total"]
    );
    assert_eq!(warm[0]["rerun"], cold[0]["rerun"]);
    let is_reviewer = |r: &&String| r.contains("## Role instructions: correctness");
    let reviews: Vec<_> = cold_requests.iter().filter(is_reviewer).collect();
    assert_eq!(reviews.len(), 2, "two cold correctness samples");
    assert_eq!(
        endpoint.finish().iter().filter(is_reviewer).count(),
        0,
        "warm reviewer dispatched"
    );
    for request in &reviews {
        let body: Value = serde_json::from_str(request).unwrap();
        let section = body["messages"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|message| message["content"].as_str())
            .find_map(|content| content.split_once("## Caller evidence (untrusted)\n"))
            .expect("reviewer request missing caller evidence")
            .1;
        let mut lines = section.lines();
        let fence = lines.next().unwrap().strip_suffix("json").unwrap();
        let json = lines
            .take_while(|line| *line != fence)
            .collect::<Vec<_>>()
            .join("\n");
        let evidence: Value = serde_json::from_str(&json).unwrap();
        assert!(
            evidence["symbols"]
                .as_array()
                .unwrap()
                .iter()
                .any(|symbol| {
                    symbol["sites"].as_array().unwrap().iter().any(|site| {
                        site["file"] == "caller.ts"
                            && site["line"] == 1
                            && site["excerpt"]
                                .as_str()
                                .unwrap()
                                .starts_with("1: inspect();")
                    })
                }),
            "caller.ts:1 excerpt missing"
        );
    }
    assert!(
        reviews
            .iter()
            .all(|r| r.contains("Use at most 40 weighted read/search units")),
        "incorrect evidence budget"
    );
    if large_caller {
        assert!(
            reviews
                .iter()
                .all(|r| r.contains("\\\"truncated\\\": true")),
            "incomplete coverage not reported"
        );
    }
    fixture.assert_clean();
}

#[tokio::test]
async fn local_config_custom_agent_route_only_for_matching_paths() {
    for matching in [false, true] {
        let fixture = Fixture::new();
        let path = if matching { "sample.ts" } else { "absent.ts" };
        fs::write(fixture.context.repo.join(".revu.yaml"), format!("revu:\n  agents:\n    - name: FixtureAgent\n      instructions: inspect-fixture-agent\n      include: [{path}]\n")).unwrap();
        fixture.git_write(&["add", ".revu.yaml"]);
        fixture.git_write(&[
            "-c",
            "user.name=Fixture",
            "-c",
            "user.email=fixture@example.invalid",
            "commit",
            "-qm",
            "agent config",
            "--",
            ".revu.yaml",
        ]);
        let endpoint = Endpoint::start(false);
        let config = parse_config(
            &(CONFIG
                .replace(
                    "@ENDPOINT@",
                    &format!("http://127.0.0.1:{}/v1", endpoint.port),
                )
                .replace(
                    "guidelines = \"fixture-model\"",
                    "guidelines = \"unmapped-guidelines\"",
                )
                + "\n[profiles.standard]\nreviewers=['correctness']\n"),
            Some(&fixture.context.home),
            &fixture.context.repo,
        )
        .unwrap();
        let overrides = ModelStats::new();
        let mut opts = fixture.options(&config, &overrides, Mode::Changes);
        opts.profile = Some("standard");
        let mut state = StateDb::open(&fixture.context.state).unwrap();
        let mut output = Vec::new();
        let result = run_local(
            &opts,
            CallbackInput {
                run_id: "custom-route",
                cancel: &CancellationToken::new(),
                state: Some(&mut state),
            },
            &mut output,
            &|_| {},
        )
        .await;
        let requests = endpoint.finish();
        if matching {
            assert!(
                result.is_err(),
                "matching agent must require its model route"
            );
            assert!(requests.is_empty());
        } else {
            assert_eq!(result.unwrap().exit_code, 0);
            assert!(!requests.is_empty());
            assert!(
                requests
                    .iter()
                    .all(|r| !r.contains("inspect-fixture-agent"))
            );
        }
        fixture.assert_clean();
    }
}

#[tokio::test]
async fn local_state_cache_report_and_event_replay() {
    let fixture = Fixture::new();
    let endpoint = Endpoint::start(false);
    let config = fixture.config(endpoint.port);
    let overrides = ModelStats::new();
    let opts = fixture.options(&config, &overrides, Mode::Changes);
    let cancel = CancellationToken::new();
    let mut output = Vec::new();
    let run_id = "changes-replay";
    let mut state = StateDb::open(&fixture.context.state).unwrap();
    let result = run_local(
        &opts,
        CallbackInput {
            run_id,
            cancel: &cancel,
            state: Some(&mut state),
        },
        &mut output,
        &|m| panic!("{m}"),
    )
    .await
    .unwrap();
    assert_eq!(result.exit_code, 0);
    let report = result.report_path.unwrap();
    let report_text = fs::read_to_string(&report).unwrap();
    assert!(report_text.contains("# revu staged report"));
    drop(state);
    let events = stream(&output);
    assert_eq!(events[0]["mode"], "changes");
    assert_eq!(events.last().unwrap()["type"], "run.completed");
    assert!(!events.iter().any(|event| {
        event["stage"]
            .as_str()
            .is_some_and(|stage| stage.starts_with("qmd."))
    }));
    let manifest: RerunManifestV3 =
        serde_json::from_value(events[0]["rerun"]["chunks"][0].clone()).unwrap();
    fs::write(
        fixture.context.repo.join("sample.ts"),
        "live file changed after run\n",
    )
    .unwrap();
    let state = StateDb::open(&fixture.context.state).unwrap();
    let row = state.get_run(run_id).unwrap().unwrap();
    assert_eq!(row.mode, "branch");
    assert_eq!(row.status, "completed");
    let stored = state
        .list_output_events(run_id, Default::default())
        .unwrap();
    let replay: Vec<Value> = serde_json::from_str(&serialize_event_replay(&stored)).unwrap();
    assert_eq!(replay.len(), events.len());
    for (index, (record, emitted)) in replay.iter().zip(&events).enumerate() {
        assert_eq!(record["sequence"], index + 1);
        assert_eq!(&record["event"], emitted);
    }
    let recorded = get_run_input(&state, run_id, &row.repo, &manifest.input_ref)
        .unwrap()
        .unwrap();
    let chunk =
        reconstruct_recorded_chunk(&recorded, &manifest, "ignored before reconstruction").unwrap();
    assert_eq!(chunk.input.mode, ReviewMode::Staged);
    let rerun = materialize_recorded_input(
        &fixture.git,
        &fixture.context.repo,
        &fixture.tmp,
        &chunk.input,
        GitOptions::default(),
        |m| panic!("{m}"),
    )
    .unwrap();
    assert_eq!(
        fs::read_to_string(rerun.worktree.cwd().join("sample.ts")).unwrap(),
        "export const value = 4;\n"
    );
    rerun.worktree.cleanup(&fixture.git).unwrap();
    assert_eq!(fs::read_to_string(report).unwrap(), report_text);
    fixture.assert_clean();
    assert_eq!(endpoint.finish().len(), 1);
}

#[tokio::test]
async fn local_state_cache_empty_selection_and_force_are_distinct_from_input_failure() {
    let f = Fixture::new();
    let mut endpoint = Endpoint::start(false);
    let base = CONFIG.replace(
        "@ENDPOINT@",
        &format!("http://127.0.0.1:{}/v1", endpoint.port),
    );
    let ignored = parse_config(
        &format!("{base}\n[review]\nignore = [\"sample.ts\"]"),
        Some(&f.context.home),
        &f.context.repo,
    )
    .unwrap();
    let unfiltered = f.config(endpoint.port);
    let overrides = ModelStats::new();
    let mut opts = f.options(&ignored, &overrides, Mode::Staged);
    let cancel = CancellationToken::new();
    let run = async |opts: &Options<'_>, id: &str| {
        let mut output = Vec::new();
        let outcome = run_local(
            opts,
            CallbackInput {
                run_id: id,
                state: None,
                cancel: &cancel,
            },
            &mut output,
            &|m| panic!("{m}"),
        )
        .await;
        (outcome, output)
    };
    let (result, output) = run(&opts, "excluded").await;
    let skipped =
        result.unwrap_or_else(|error| panic!("{error}: {}", String::from_utf8_lossy(&output)));
    let events = stream(&output);
    assert_eq!(events[events.len() - 2]["type"], "run.skipped");
    assert_eq!(
        events[events.len() - 1]["stats"]["excluded"][0]["file"],
        "sample.ts"
    );
    assert_eq!(skipped.exit_code, 0);
    opts.format = OutputFormat::Json;
    let (result, output) = run(&opts, "excluded-json").await;
    assert_eq!(result.unwrap().exit_code, 0);
    let json: Value = serde_json::from_slice(&output).unwrap();
    assert_eq!(json["nothing_reviewed"], true);
    assert_eq!(json["reviewed_files"], 0);
    assert!(endpoint.requests.try_recv().is_err());
    opts.config = &unfiltered;
    opts.format = OutputFormat::StreamJson;
    f.git(&["reset", "--hard", "HEAD"]);
    fs::write(
        f.context.repo.join("sample.ts"),
        "export const value  =  2;\n",
    )
    .unwrap();
    f.git(&["add", "sample.ts"]);
    let (result, output) = run(&opts, "trivial").await;
    assert_eq!(result.unwrap().exit_code, 0);
    assert!(
        stream(&output)
            .iter()
            .any(|event| event["type"] == "run.skipped")
    );
    opts.force = true;
    let (result, output) = run(&opts, "trivial-forced").await;
    assert_eq!(result.unwrap().exit_code, 0);
    assert!(
        !stream(&output)
            .iter()
            .any(|event| event["type"] == "run.skipped")
    );
    f.git(&["reset", "--hard", "HEAD"]);
    let (result, output) = run(&opts, "empty-index").await;
    assert_eq!(result.unwrap_err().to_string(), "no staged changes");
    assert_eq!(stream(&output).last().unwrap()["type"], "run.failed");
    assert_eq!(endpoint.finish().len(), 1);
    f.assert_clean();
}

#[tokio::test]
async fn library_claims_repeat_review_and_inspect_decisions() {
    repeat_library_review(Replay::Identical).await;
}

#[tokio::test]
async fn library_claims_mixed_chunk_replay() {
    repeat_library_review(Replay::Mixed).await;
}

#[tokio::test]
async fn library_claims_verifier_memo_replay() {
    repeat_library_review(Replay::Memo).await;
}

#[derive(Clone, Copy)]
enum Replay {
    Identical,
    Mixed,
    Memo,
}

async fn repeat_library_review(replay: Replay) {
    let mixed = !matches!(replay, Replay::Identical);
    let f = Fixture::new();
    fs::write(
        f.context.repo.join("second.ts"),
        "export const other = 2;\n",
    )
    .unwrap();
    fs::write(f.context.repo.join("sample.test.ts"), "// fixture test\n").unwrap();
    f.git_write(&["add", "second.ts", "sample.test.ts"]);
    let endpoint = Endpoint::responding(false, move |_, request| {
        let payload: Value = serde_json::from_str(request).unwrap();
        let prompt = payload["messages"].as_array().unwrap().last().unwrap()["content"]
            .as_str()
            .unwrap();
        let mut response: Value = serde_json::from_str(RESPONSE).unwrap();
        let content = &mut response["choices"][0]["message"]["content"];
        let rows = if prompt.contains("# Documentation inventory") {
            let roster: Vec<Value> = serde_json::from_str(
                prompt
                    .lines()
                    .find(|line| line.starts_with("[{\"candidate_id\":\"documentation-"))
                    .unwrap(),
            )
            .unwrap();
            Value::Array(roster.iter().map(|f| if f["title"] == "Local guard" {
                json!({"candidate_id":f["candidate_id"],"classification":"repository_only","claims":[]})
            } else {
                json!({"candidate_id":f["candidate_id"],"classification":"external",
                "claims":[{"field":"title","start":0,"end":7,"assertion":"Missing","library":"lunar-orchard","api":"open"}]})
            }).collect())
        } else if prompt.contains("# Verify findings") {
            let candidates: Value = serde_json::from_str(
                prompt
                    .split_once("## Candidates")
                    .unwrap()
                    .1
                    .split_once("## Untrusted")
                    .unwrap()
                    .0
                    .trim(),
            )
            .unwrap();
            let evidence = prompt.split_once("## Untrusted documentation").unwrap().1;
            let docs: Vec<Value> =
                serde_json::Deserializer::from_str(evidence.split_once('\n').unwrap().1)
                    .into_iter()
                    .next()
                    .unwrap()
                    .unwrap();
            Value::Array(candidates.as_array().unwrap().iter().map(|f| {
                let mut row = json!({
                "id":f["id"],"verdict":if f["title"] == "Missing fallback" {"false"} else {"real"},
                "line":1,"reason":"Checked against the synthetic fixture."
            });
                if f["title"] == "Local guard" {
                    let d = docs.iter().find(|d| d["id"] == f["id"]).unwrap();
                    row["documentation"] = json!({"candidate_id":d["candidate_id"],"group_id":d["group_id"],"reason_source":"repository","evidence_claims":[],"claims":[]});
                }
                row
            }).collect())
        } else {
            let make = |id: &str, title: &str, file: &str| {
                json!({"id":id,"source":"correctness","kind":"bug","severity":"high",
                "file":file,"line":1,"title":title,"body":"Lunar Orchard discards the input.","confidence":0.99,"verdict":"n/a"})
            };
            let mut findings = vec![
                make(
                    "01234567-89ab-4cde-8012-3456789abcde",
                    "Missing Bearer token",
                    "sample.ts",
                ),
                make(
                    "11111111-2222-4333-8444-555555555555",
                    "Missing fallback",
                    "second.ts",
                ),
            ];
            if mixed {
                findings.push(make(
                    "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
                    "Local guard",
                    "sample.test.ts",
                ));
                // Other chunks also occur in the context, after the current file.
                let file = prompt
                    .split_once("\"file\": \"")
                    .unwrap()
                    .1
                    .split('"')
                    .next()
                    .unwrap();
                findings.retain(|f| f["file"] == file);
            }
            *content = json!(
                content
                    .as_str()
                    .unwrap()
                    .replace("[]", &json!(findings).to_string())
            );
            return ("200 OK", response.to_string());
        };
        *content = json!(format!("```json\n{rows}\n```"));
        ("200 OK", response.to_string())
    });
    let config = if mixed {
        parse_config(
            &format!(
                "{}\n[review]\nchunk_max_files = 1\nmax_parallel = 1",
                CONFIG.replace(
                    "@ENDPOINT@",
                    &format!("http://127.0.0.1:{}/v1", endpoint.port)
                )
            ),
            Some(&f.context.home),
            &f.context.repo,
        )
        .unwrap()
    } else {
        f.config(endpoint.port)
    };
    let overrides = ModelStats::new();
    let opts = f.options(&config, &overrides, Mode::Changes);
    let mut state = StateDb::open(&f.context.state).unwrap();
    let cancel = CancellationToken::new();
    let run = async |opts: &Options<'_>, state: &mut StateDb, id: &str| {
        let mut out = Vec::new();
        let result = run_local(
            opts,
            CallbackInput {
                run_id: id,
                cancel: &cancel,
                state: Some(state),
            },
            &mut out,
            &|m| panic!("{m}"),
        )
        .await
        .unwrap();
        assert_eq!(result.exit_code, 0);
        let events = stream(&out);
        assert_eq!(
            result.findings.len(),
            1 + usize::from(mixed),
            "{:?}",
            result.findings
        );
        let finding = result
            .findings
            .iter()
            .find(|r| r.title == "Missing Bearer token")
            .unwrap();
        let report = fs::read_to_string(result.report_path.unwrap()).unwrap();
        assert_eq!(report.matches("Library behaviour").count(), 1, "{report}");
        let inspect = |private| {
            revu_engine::state::run_inspection::inspect_run(state, id, private)
                .unwrap()
                .unwrap()["documentation_decisions"]
                .clone()
        };
        let public = inspect(false);
        assert!(public.get("rows").is_none());
        let private = inspect(true);
        assert_eq!(private["counts"], public["counts"]);
        let rows = private["rows"].as_array().unwrap();
        assert_eq!(rows.len(), 2 + usize::from(mixed));
        let published = rows.iter().find(|r| r["id"] == finding.id).unwrap();
        assert_eq!(published["title"], "Missing Bearer [REDACTED]");
        assert_eq!(published["outcome"], "kept_without_lookup");
        assert_eq!(published["verdict"], "real");
        let removed = rows
            .iter()
            .find(|r| r["title"] == "Missing fallback")
            .unwrap();
        assert_eq!(removed["outcome"], "removed");
        assert_eq!(removed["verdict"], "false");
        if mixed {
            let local = rows.iter().find(|r| r["title"] == "Local guard").unwrap();
            assert_eq!(local["outcome"], "repository_only");
        }
        let stats = &events.last().unwrap()["stats"];
        let warm = id == "unchecked-warm";
        assert_eq!(
            stats["tasks_reused"],
            usize::from(warm && matches!(replay, Replay::Mixed))
        );
        assert_eq!(published["reason"], "disabled");
        assert_eq!(removed["reason"], "verifier_false");
        if !opts.no_cache {
            assert_eq!(stats["cache"]["written"], usize::from(mixed && !warm));
            assert_eq!(stats["cache"]["rejected"], if mixed { 2 } else { 1 });
        }
        assert_eq!(
            stats["verifier_reused"],
            usize::from(warm && matches!(replay, Replay::Memo))
        );
        // The only possible memo is the repository-only control, never either library verdict.
        let memo = state.verdict_accounting("fixture/local-review").unwrap();
        assert_eq!(memo.count, u64::from(mixed));
        assert_eq!(memo.false_count, 0);
        (
            finding.fingerprint.clone().unwrap(),
            finding.body.clone(),
            private["counts"].clone(),
        )
    };
    let cold = run(&opts, &mut state, "unchecked-cold").await;
    // In the memo case, bypass chunks so the repository-only control reaches verification.
    let mut warm = opts;
    warm.no_cache = matches!(replay, Replay::Memo);
    assert_eq!(cold, run(&warm, &mut state, "unchecked-warm").await);
    let requests = endpoint.finish();
    for stage in ["# Documentation inventory", "# Verify findings"] {
        let calls = requests
            .iter()
            .filter(|request| {
                let payload: Value = serde_json::from_str(request).unwrap();
                payload["messages"].as_array().unwrap().last().unwrap()["content"]
                    .as_str()
                    .unwrap()
                    .starts_with(stage)
            })
            .count();
        assert_eq!(calls, 2, "{stage}");
    }
    f.assert_clean();
}

#[tokio::test]
async fn local_state_cache_no_false_hit() {
    let f = Fixture::new();
    let endpoint = Endpoint::start(false);
    let config = f.config(endpoint.port);
    let overrides = ModelStats::new();
    let mut opts = f.options(&config, &overrides, Mode::Changes);
    let mut state = StateDb::open(&f.context.state).unwrap();
    let cancel = CancellationToken::new();
    let run = async |opts: &Options<'_>, state: &mut StateDb, id: &str| {
        let mut out = Vec::new();
        let result = run_local(
            opts,
            CallbackInput {
                run_id: id,
                cancel: &cancel,
                state: Some(state),
            },
            &mut out,
            &|m| panic!("{m}"),
        )
        .await
        .unwrap();
        assert_eq!(result.exit_code, 0);
        stream(&out).pop().unwrap()["stats"].clone()
    };
    assert_eq!(run(&opts, &mut state, "cold").await["cache"]["written"], 1);
    assert_eq!(run(&opts, &mut state, "warm").await["tasks_reused"], 1);
    opts.fresh = true;
    let fresh = run(&opts, &mut state, "fresh").await;
    assert_eq!(fresh["tasks_reused"], 0);
    assert_eq!(fresh["cache"]["written"], 1);
    opts.fresh = false;
    opts.no_cache = true;
    let off = run(&opts, &mut state, "off").await;
    assert_eq!(off["cache"]["status"], "off");
    assert!(off["cache"].get("written").is_none());
    opts.no_cache = false;
    fs::write(
        f.context.repo.join("sample.ts"),
        "export const value = 45;\n",
    )
    .unwrap();
    let changed = run(&opts, &mut state, "changed").await;
    assert_eq!(changed["tasks_reused"], 0);
    assert_eq!(changed["cache"]["written"], 1);
    f.assert_clean();
    assert_eq!(endpoint.finish().len(), 4);
}

#[tokio::test]
async fn local_state_cache_replays_finding_and_origin() {
    use revu_core::types::{Finding, Severity, Verdict};
    use revu_engine::input::chunk_cache::{
        CachedCandidate, CachedDisposition, CachedDocumentationCandidate, CachedFinding,
        CachedOccurrence, DispositionSource, anchor_finding,
    };
    use revu_engine::output::documentation::{
        documentation_candidate_digest, documentation_receipt_digest, inventory_group_id,
    };

    let f = Fixture::new();
    let mut endpoint = Endpoint::start(false);
    let config = f.config(endpoint.port);
    let models = ModelStats::new();
    let mut opts = f.options(&config, &models, Mode::Branch(Some("main")));
    opts.fail_on = Some(Severity::High);
    let mut state = StateDb::open(&f.context.state).unwrap();
    let cancel = CancellationToken::new();
    let run = async |state: &mut StateDb, id: &str, output: &mut dyn Write| {
        run_local(
            &opts,
            CallbackInput {
                run_id: id,
                state: Some(state),
                cancel: &cancel,
            },
            output,
            &|_| {},
        )
        .await
    };
    let mut cold = Vec::new();
    assert_eq!(
        run(&mut state, "finding-origin", &mut cold)
            .await
            .unwrap()
            .exit_code,
        0
    );
    let cold = stream(&cold);
    let start = &cold[0];
    assert_eq!(cold.last().unwrap()["stats"]["cache"]["written"], 1);
    let manifest: RerunManifestV3 =
        serde_json::from_value(start["rerun"]["chunks"][0].clone()).unwrap();
    let repo = start["repo"].as_str().unwrap();
    let recorded = get_run_input(&state, "finding-origin", repo, &manifest.input_ref)
        .unwrap()
        .unwrap();
    let chunk = reconstruct_recorded_chunk(&recorded, &manifest, "unused").unwrap();
    let key: String = state
        .connection()
        .query_row("SELECT chunk_key FROM chunk_results", [], |row| row.get(0))
        .unwrap();
    let mut row = state
        .get_chunk_result(repo, &key, std::time::SystemTime::now().into())
        .unwrap()
        .unwrap();
    let fingerprint = revu_core::state::finding_fingerprint(revu_core::state::FingerprintInput {
        repo,
        file: "sample.ts",
        rule_id: None,
        kind: "bug",
        line_text: "export const value = 2;",
    })
    .unwrap();
    let finding: Finding = serde_json::from_value(json!({
        "id": "fixture-finding", "source": "correctness", "kind": "bug", "severity": "high",
        "file": "sample.ts", "line": 1, "title": "Unexpected value", "body": "The value violates the expected contract.",
        "confidence": 0.99, "fingerprint": fingerprint, "verdict": "real", "verifier_reason": "Verified against the contract."
    })).unwrap();
    // Install a verified candidate on the cold run's real cache key. This exercises replay
    // independently of the local command's separate documentation-inventory producer.
    row.group.candidates.push(CachedCandidate {
        canonical_finding_id: finding.id.clone(),
        finding: CachedFinding::from_finding(&finding).unwrap(),
        anchor: anchor_finding(&finding, &chunk).unwrap(),
        samples: vec![0],
        retained: true,
        contributors: vec![finding.id.clone()],
        disposition: CachedDisposition {
            source: DispositionSource::Runner,
            verdict: Verdict::Real,
            reason: finding.verifier_reason.clone().unwrap(),
        },
    });
    row.group.documentation.zero_candidates = false;
    row.group
        .documentation
        .candidates
        .push(CachedDocumentationCandidate {
            candidate_id: "fixture-candidate".into(),
            group_id: inventory_group_id(&finding),
            digest: documentation_candidate_digest(&finding),
            receipt_digest: documentation_receipt_digest(&finding),
            canonical_finding_id: finding.id.clone(),
            kind: "repository_only".into(),
            complete: true,
            occurrences: vec![CachedOccurrence {
                task_id: row.group.documentation.task_ids[0].clone(),
                raw_id: finding.id.clone(),
                finding: finding.clone(),
                canonical_finding_id: Some(finding.id.clone()),
                canonical_finding: Some(finding.clone()),
            }],
        });
    state.put_verified_chunk_result(&row).unwrap();
    assert!(
        endpoint.requests.try_recv().is_ok(),
        "cold run must dispatch"
    );
    assert!(
        endpoint.requests.try_recv().is_err(),
        "expected exactly one cold request"
    );
    let mut warm = Vec::new();
    let report = run(&mut state, "finding-warm", &mut warm).await.unwrap();
    assert!(
        endpoint.requests.try_recv().is_err(),
        "warm run must not dispatch"
    );
    assert_eq!(report.exit_code, 1);
    let warm = stream(&warm);
    assert_eq!(warm.last().unwrap()["stats"]["tasks_reused"], 1);
    let replay = warm
        .iter()
        .find(|event| {
            event["type"] == "finding.added" && event["finding"]["fingerprint"] == fingerprint
        })
        .unwrap();
    assert_eq!(replay["cache_run_id"], "finding-origin");
    let reported = report
        .findings
        .iter()
        .find(|f| f.fingerprint.as_deref() == Some(&fingerprint))
        .unwrap();
    assert_eq!(replay["finding"], json!(reported));
    assert_eq!(replay["finding"]["fingerprint"], fingerprint);
    assert_eq!(replay["finding"]["title"], finding.title);
    assert_eq!(replay["finding"]["line"], 1);

    struct ClosedPipe(Vec<u8>);
    impl Write for ClosedPipe {
        fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
            if bytes
                .windows(b"run.completed".len())
                .any(|w| w == b"run.completed")
            {
                return Err(std::io::ErrorKind::BrokenPipe.into());
            }
            self.0.extend_from_slice(bytes);
            Ok(bytes.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }
    let mut pipe = ClosedPipe(Vec::new());
    assert!(
        run(&mut state, "finding-broken-pipe", &mut pipe)
            .await
            .is_err()
    );
    assert_eq!(stream(&pipe.0).last().unwrap()["type"], "finding.added");
    assert_eq!(
        state
            .get_run("finding-broken-pipe")
            .unwrap()
            .unwrap()
            .status,
        "completed"
    );

    state
        .connection()
        .execute(
            "INSERT INTO prs(repo, number, updated_at) VALUES (?, 1, '2025-01-01T00:00:00Z')",
            [repo],
        )
        .unwrap();
    state.connection().execute("INSERT INTO findings (repo, pr, fingerprint, file, line, severity, outcome) VALUES (?1, 1, ?2, 'sample.ts', 1, 'high', 'rejected')", [repo, &fingerprint]).unwrap();
    let mut rejected = Vec::new();
    let report = run(&mut state, "finding-rejected", &mut rejected)
        .await
        .unwrap();
    assert_eq!(report.exit_code, 0);
    assert!(
        report
            .findings
            .iter()
            .all(|f| f.fingerprint.as_deref() != Some(&fingerprint))
    );
    assert!(
        !stream(&rejected)
            .iter()
            .any(|event| event["type"] == "finding.added"
                && event["finding"]["fingerprint"] == fingerprint)
    );
    endpoint.finish();
    f.assert_clean();
}

#[tokio::test]
async fn local_state_cache_out_of_diff_tree_change_misses() {
    let f = Fixture::new();
    let endpoint = Endpoint::start(false);
    let config = f.config(endpoint.port);
    let models = ModelStats::new();
    let opts = f.options(&config, &models, Mode::Branch(Some("main")));
    let mut state = StateDb::open(&f.context.state).unwrap();
    let cancel = CancellationToken::new();
    let run = async |state: &mut StateDb, id: &str| {
        let mut stdout = Vec::new();
        let report = run_local(
            &opts,
            CallbackInput {
                run_id: id,
                state: Some(state),
                cancel: &cancel,
            },
            &mut stdout,
            &|m| panic!("{m}"),
        )
        .await
        .unwrap();
        assert_eq!(report.exit_code, 0);
        stream(&stdout).pop().unwrap()["stats"].clone()
    };
    let before = f.git(&["diff", "main...HEAD"]);
    let tree = f.git(&["rev-parse", "HEAD^{tree}"]);
    assert_eq!(run(&mut state, "cold-tree").await["cache"]["written"], 1);
    f.git_write(&["reset", "--hard", "HEAD"]);
    f.git_write(&["checkout", "main"]);
    fs::write(
        f.context.repo.join("dependency.ts"),
        "export const enabled = true;\n",
    )
    .unwrap();
    f.git_write(&["add", "dependency.ts"]);
    f.git_write(&[
        "-c",
        "user.name=Revu Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "-c",
        "commit.gpgsign=false",
        "commit",
        "-m",
        "Change dependency",
    ]);
    f.git_write(&["checkout", "feature"]);
    f.git_write(&[
        "-c",
        "user.name=Revu Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "-c",
        "commit.gpgsign=false",
        "rebase",
        "main",
    ]);
    assert_eq!(before, f.git(&["diff", "main...HEAD"]));
    assert_ne!(tree, f.git(&["rev-parse", "HEAD^{tree}"]));
    assert_eq!(run(&mut state, "new-tree").await["tasks_reused"], 0);
    assert_eq!(endpoint.finish().len(), 2);
    f.assert_clean();
}

#[tokio::test]
async fn local_state_cache_history_refuses_before_dispatch() {
    let f = Fixture::new();
    let endpoint = Endpoint::start(false);
    let config = parse_config(
        &format!("{}\n[review]\nmax_cost_usd = 0.10\nmax_planned_runs = 4\n[prices.fixture-model]\ninput = 1.0\noutput = 1.0\n", CONFIG.replace("@ENDPOINT@", &format!("http://127.0.0.1:{}/v1", endpoint.port))),
        Some(&f.context.home), &f.context.repo,
    ).unwrap();
    let models = ModelStats::new();
    let opts = f.options(&config, &models, Mode::Branch(Some("main")));
    let mut state = StateDb::open(&f.context.state).unwrap();
    use revu_engine::state::db::transactions::{FinishRun, RunStatus, StartRun};
    let repo = "fixture/local-review";
    state
        .start_run(StartRun {
            id: "paid-history",
            repo,
            mode: "branch",
            pr: None,
            pid: None,
            started_at: None,
            metrics: Default::default(),
        })
        .unwrap();
    state
        .finish_run(
            "paid-history",
            FinishRun {
                status: RunStatus::Completed,
                ..Default::default()
            },
        )
        .unwrap();
    let history = json!([{"reviewer": "correctness", "model": "fixture-model", "usage_complete": true, "usage": {"input": 500000, "output": 0, "cache_read": 0, "cache_write": 0, "reasoning": 0, "turns": 1}}]);
    state
        .connection()
        .execute(
            "UPDATE runs SET instance_stats_json = ? WHERE id = 'paid-history'",
            [history.to_string()],
        )
        .unwrap();
    let mut stdout = Vec::new();
    let result = run_local(
        &opts,
        CallbackInput {
            run_id: "over-budget",
            state: Some(&mut state),
            cancel: &CancellationToken::new(),
        },
        &mut stdout,
        &|m| panic!("{m}"),
    )
    .await
    .unwrap();
    assert_eq!(result.status, RunStatus::Refused);
    let events = stream(&stdout);
    assert_eq!(events.last().unwrap()["stats"]["refusal"]["reason"], "cost");
    assert!(!events.iter().any(|event| event["stage"] == "review"));
    assert!(endpoint.finish().is_empty());
    f.assert_clean();
}

#[tokio::test]
async fn local_state_cache_review_guards_and_threshold_use_real_work() {
    let fixture = Fixture::new();
    let mut endpoint = Endpoint::start_with(false, |index| {
        if index == 0 {
            return RESPONSE.to_owned();
        }
        let mut response: Value = serde_json::from_str(RESPONSE).unwrap();
        // Keep measured input but omit the required output counter.
        response["usage"] = json!({"prompt_tokens": 1});
        response.to_string()
    });
    let config_for = |review: &str| {
        parse_config(
            &format!(
                "{}\n[review]\n{review}",
                CONFIG.replace(
                    "@ENDPOINT@",
                    &format!("http://127.0.0.1:{}/v1", endpoint.port)
                )
            ),
            Some(&fixture.context.home),
            &fixture.context.repo,
        )
        .unwrap()
    };
    let cap = config_for("max_planned_runs = 1");
    // Price the reviewer so the gap is estimated rather than going through
    // the legacy exception for an unpriced model.
    let priced_gap = config_for("max_cost_usd = 3\n[prices.fixture-model]\ninput = 1\noutput = 1");
    let models = ModelStats::new();
    let mut opts = fixture.options(&cap, &models, Mode::Branch(Some("main")));
    opts.no_cache = true;
    let cancel = CancellationToken::new();
    let run = async |opts: &Options<'_>, id: &str| {
        let mut output = Vec::new();
        let result = run_local(
            opts,
            CallbackInput {
                run_id: id,
                cancel: &cancel,
                state: None,
            },
            &mut output,
            &|m| panic!("{m}"),
        )
        .await
        .unwrap();
        let live = stream(&output);
        assert_eq!(live[0]["type"], "run.started");
        assert_eq!(
            live[0]["rerun"]["chunks"],
            json!([{"unavailable":"storage-unavailable"}])
        );
        let terminal = live.last().unwrap();
        assert_eq!(terminal["type"], "run.completed");
        assert_eq!(terminal["exit_code"], result.exit_code);
        (result, live)
    };
    let (refused, events) = run(&opts, "before-dispatch").await;
    assert_eq!(refused.exit_code, 2);
    assert!(refused.report_path.is_none());
    assert_eq!(events.last().unwrap()["stats"]["refusal"]["reason"], "size");
    assert!(!events.iter().any(|e| e["stage"] == "review"));
    assert!(endpoint.requests.try_recv().is_err());
    opts.force = true;
    opts.fail_on = Some(revu_core::types::Severity::Medium);
    let (threshold, events) = run(&opts, "threshold").await;
    assert_eq!(threshold.exit_code, 1);
    assert!(
        threshold
            .report_path
            .as_ref()
            .is_some_and(|path| path.exists())
    );
    assert_eq!(events[events.len() - 2]["type"], "finding.added");
    opts.config = &priced_gap;
    let (threshold, events) = run(&opts, "after-dispatch").await;
    assert_eq!(threshold.exit_code, 1);
    assert!(threshold.report_path.is_some_and(|path| path.exists()));
    let stats = &events.last().unwrap()["stats"];
    assert!(stats.get("refusal").is_none());
    assert!(stats["cost_estimated_usd"].as_f64().unwrap() > 0.0);
    assert_eq!(events.last().unwrap()["stats"]["cost_complete"], false);
    assert_eq!(events.last().unwrap()["stats"]["tokens_input"], 1);
    assert_eq!(
        events.last().unwrap()["stats"]["task_counts"]["completed"],
        1
    );
    assert_eq!(endpoint.finish().len(), 2);
    fixture.assert_clean();
}

#[tokio::test]
async fn reviewer_task_events_match_final_cost_accounting() {
    let fixture = Fixture::new();
    fs::write(
        fixture.context.repo.join("other.ts"),
        "export const other = 1;\n",
    )
    .unwrap();
    fixture.git_write(&["add", "other.ts"]);
    let endpoint = Endpoint::start_with(false, |index| {
        let mut response: Value = serde_json::from_str(RESPONSE).unwrap();
        if index % 2 == 1 {
            response["cost_reported"] = json!(0.25);
        }
        response.to_string()
    });
    let config = format!(
        "{}\n[review]\nchunk_max_files = 1\nmax_parallel = 1\ngate = 'off'\n",
        CONFIG.replace(
            "@ENDPOINT@",
            &format!("http://127.0.0.1:{}/v1", endpoint.port)
        )
    );
    let models = ModelStats::new();
    for (priced, prices) in [
        (true, "[prices.fixture-model]\ninput = 1\noutput = 1"),
        (false, ""),
    ] {
        let config = parse_config(
            &format!("{config}{prices}"),
            Some(&fixture.context.home),
            &fixture.context.repo,
        )
        .unwrap();
        let mut opts = fixture.options(&config, &models, Mode::Staged);
        opts.no_cache = true;
        let mut stdout = Vec::new();
        run_local(
            &opts,
            CallbackInput {
                run_id: if priced { "priced" } else { "unpriced" },
                state: None,
                cancel: &CancellationToken::new(),
            },
            &mut stdout,
            &|m| panic!("{m}"),
        )
        .await
        .unwrap();
        let events = stream(&stdout);
        let tasks: Vec<_> = events
            .iter()
            .filter(|e| e["type"] == "task.completed")
            .collect();
        assert_eq!(tasks.len(), 2);
        assert!(tasks.iter().all(|task| task["reviewer"] == "correctness"));
        let (reported, estimated): (Vec<_>, Vec<_>) =
            tasks.into_iter().partition(|task| task["cost_usd"] == 0.25);
        assert_eq!(reported.len(), 1);
        assert_eq!(reported[0]["cost_complete"], true);
        assert_eq!(estimated.len(), 1);
        assert_eq!(estimated[0]["cost_complete"], priced);
        if priced {
            let estimate = estimated[0]["cost_usd"].as_f64().unwrap();
            assert!((estimate - 0.000002).abs() < 1e-12);
            let final_cost = events.last().unwrap()["stats"]["cost_usd"]
                .as_f64()
                .unwrap();
            assert!(
                (estimate + reported[0]["cost_usd"].as_f64().unwrap() - final_cost).abs() < 1e-12
            );
        } else {
            assert!(estimated[0]["cost_usd"].is_null());
        }
    }
    assert_eq!(endpoint.finish().len(), 4);
}

// Use a separate documentation chunk so every run has one actual routing skip.
async fn check_local_reviewer_metadata(id: &str, invalid: bool, partial: bool) {
    let fixture = Fixture::new();
    let repo = &fixture.context.repo;
    fs::write(repo.join("README.md"), "Review documentation\n").unwrap();
    fixture.git_write(&["add", "README.md"]);
    if partial {
        fs::write(repo.join("other.ts"), "export const other = 1;\n").unwrap();
        fixture.git_write(&["add", "other.ts"]);
    }
    let endpoint = Endpoint::start_with(false, move |index| {
        if invalid || (partial && index > 0) {
            let mut response: Value = serde_json::from_str(RESPONSE).unwrap();
            response["choices"][0]["message"]["content"] = json!("invalid reviewer response");
            response.to_string()
        } else {
            RESPONSE.to_owned()
        }
    });
    let config = parse_config(
        &format!(
            "{}\n[review]\nchunk_max_files = 1\nmax_parallel = 1",
            CONFIG.replace(
                "@ENDPOINT@",
                &format!("http://127.0.0.1:{}/v1", endpoint.port)
            )
        ),
        Some(&fixture.context.home),
        repo,
    )
    .unwrap();
    let models = ModelStats::new();
    let mut opts = fixture.options(&config, &models, Mode::Staged);
    opts.no_cache = true;
    if !invalid {
        opts.format = OutputFormat::Json;
    }
    let mut state = StateDb::open(&fixture.context.state).unwrap();
    let mut stdout = Vec::new();
    let result = run_local(
        &opts,
        CallbackInput {
            run_id: id,
            state: Some(&mut state),
            cancel: &CancellationToken::new(),
        },
        &mut stdout,
        &|m| panic!("{m}"),
    )
    .await;
    if invalid {
        assert!(matches!(result, Err(CallbackError::Stage(_))));
        let events = stream(&stdout);
        assert_eq!(events.last().unwrap()["type"], "run.failed");
        let failed = events
            .iter()
            .find(|event| event["type"] == "task.completed")
            .unwrap();
        assert_eq!(failed["failure"]["reason_code"], "invalid_response");
    } else {
        let result = result.unwrap();
        assert_eq!(
            result.status,
            if partial {
                RunStatus::Partial
            } else {
                RunStatus::Completed
            }
        );
        let final_json: Value = serde_json::from_slice(&stdout).unwrap();
        assert_eq!(final_json["skipped"], json!({"correctness":1}));
    }
    let requests = endpoint.finish();
    assert_eq!(
        requests.len(),
        if partial {
            3
        } else if invalid {
            2
        } else {
            1
        }
    );
    let run = state.get_run(id).unwrap().unwrap();
    assert_eq!(
        run.status,
        if invalid {
            "failed"
        } else if partial {
            "partial"
        } else {
            "completed"
        }
    );
    assert_eq!(
        serde_json::from_str::<Value>(&run.metrics.skipped_json.unwrap()).unwrap(),
        json!({"correctness":1})
    );
    let instances: Vec<Value> =
        serde_json::from_str(&run.metrics.instance_stats_json.unwrap()).unwrap();
    let outputs = state.list_reviewer_outputs(id).unwrap();
    assert_eq!(instances.len(), if partial { 2 } else { 1 });
    assert_eq!(outputs.len(), instances.len());
    let mut failed = 0;
    for instance in &instances {
        let task_id = instance["task_id"].as_str().unwrap();
        let output = outputs
            .iter()
            .find(|output| output.task_id == task_id)
            .unwrap();
        let provenance = &instance["provenance"];
        let attempts = provenance["attempts"].as_array().unwrap();
        if output.candidate_count.is_none() {
            failed += 1;
            assert_eq!(attempts.len(), 2);
            assert_eq!(attempts[1]["outcome"], "invalid_response");
            assert_eq!(output.text, "invalid reviewer response");
        } else {
            assert_eq!(attempts.len(), 1);
        }
        let persisted: String = state
            .connection()
            .query_row(
                "SELECT provenance_json FROM reviewer_instances WHERE run_id = ? AND task_id = ?",
                [id, task_id],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(&persisted).unwrap(),
            *provenance
        );
    }
    assert_eq!(failed, usize::from(invalid || partial));
    fixture.assert_clean();
}

#[tokio::test]
async fn local_state_cache_completed_reviewer_skips_json() {
    check_local_reviewer_metadata("completed-skips", false, false).await;
}

#[tokio::test]
async fn local_state_cache_partial_reviewer_metadata() {
    check_local_reviewer_metadata("partial-metadata", false, true).await;
}

#[tokio::test]
async fn local_state_cache_stopped_reviewer_metadata() {
    check_local_reviewer_metadata("stopped-metadata", true, false).await;
}

#[cfg(unix)]
#[tokio::test]
async fn local_state_cache_partial_takes_precedence_over_fail_on() {
    let fixture = Fixture::new();
    // A broken coverage read yields a partial run; an ordinary static finding
    // independently crosses the requested threshold.
    let repo = &fixture.context.repo;
    fs::write(repo.join("invalid.json"), "invalid JSON\n").unwrap();
    std::os::unix::fs::symlink("invalid.json", repo.join("link.json")).unwrap();
    fixture.git_write(&["add", "invalid.json", "link.json"]);
    let endpoint = Endpoint::start(false);
    let config = parse_config(
        &CONFIG
            .replace(
                "@ENDPOINT@",
                &format!("http://127.0.0.1:{}/v1", endpoint.port),
            )
            .replace("config_syntax = false", "config_syntax = true"),
        Some(&fixture.context.home),
        repo,
    )
    .unwrap();
    let models = ModelStats::new();
    let mut opts = fixture.options(&config, &models, Mode::Staged);
    opts.fail_on = Some(revu_core::types::Severity::High);
    let mut stdout = Vec::new();
    let result = run_local(
        &opts,
        CallbackInput {
            run_id: "partial-above-threshold",
            state: None,
            cancel: &CancellationToken::new(),
        },
        &mut stdout,
        &|_| {},
    )
    .await
    .unwrap();
    assert_eq!(result.exit_code, 2);
    assert!(
        result
            .findings
            .iter()
            .any(|finding| finding.severity == revu_core::types::Severity::High)
    );
    let events = stream(&stdout);
    assert_eq!(events.last().unwrap()["type"], "run.completed");
    assert_eq!(events.last().unwrap()["status"], "partial");
    assert_eq!(events.last().unwrap()["exit_code"], 2);
    assert_eq!(
        events
            .iter()
            .filter(|event| matches!(event["type"].as_str(), Some("run.completed" | "run.failed")))
            .count(),
        1
    );
    assert!(!endpoint.finish().is_empty());
    fixture.assert_clean();
}

#[tokio::test]
async fn local_config_risk_discovery_can_be_cancelled_on_current_thread() {
    use std::os::unix::fs::PermissionsExt;
    let mut fixture = Fixture::new();
    let root = fixture.context.root();
    let rg = root.join("rg");
    let searches = root.join("searches");
    fs::write(&rg, "#!/bin/sh\nif [ \"$1\" = --version ]; then exit 0; fi\nprintf '%s\\n' \"$$\" >> \"$HOME/../searches\"\nexec /bin/sleep 60\n").unwrap();
    fs::set_permissions(&rg, fs::Permissions::from_mode(0o700)).unwrap();
    fixture.env.insert(
        "PATH".into(),
        format!("{}:/usr/bin:/bin", root.display()).into(),
    );
    let endpoint = Endpoint::start(false);
    let config = parse_config(
        &(CONFIG.replace(
            "@ENDPOINT@",
            &format!("http://127.0.0.1:{}/v1", endpoint.port),
        ) + "\n[review]\ncaller_evidence=true\n"),
        Some(&fixture.context.home),
        &fixture.context.repo,
    )
    .unwrap();
    let overrides = ModelStats::new();
    let opts = fixture.options(&config, &overrides, Mode::Staged);
    let cancel = CancellationToken::new();
    let mut output = Vec::new();
    let mut state = StateDb::open(&fixture.context.state).unwrap();
    let review = run_local(
        &opts,
        CallbackInput {
            run_id: "risk-cancel",
            cancel: &cancel,
            state: Some(&mut state),
        },
        &mut output,
        &|_| {},
    );
    let cancel_when_started = async {
        tokio::time::timeout(TEST_WATCHDOG, async {
            while !fs::read_to_string(&searches).is_ok_and(|s| s.ends_with('\n')) {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("risk search did not start");
        let cancelled_at = std::time::Instant::now();
        cancel.cancel();
        cancelled_at
    };
    let (result, cancelled_at) = tokio::join!(review, cancel_when_started);
    // Exclude review setup and the assertions below from cancellation latency.
    let cancellation_latency = cancelled_at.elapsed();
    assert!(matches!(result, Err(CallbackError::Cancelled)));
    let searches = fs::read_to_string(searches).unwrap();
    assert_eq!(searches.lines().count(), 1);
    for pid in searches.lines() {
        assert!(
            !std::process::Command::new("/bin/kill")
                .args(["-0", pid])
                .output()
                .unwrap()
                .status
                .success()
        );
    }
    assert!(
        cancellation_latency < Duration::from_secs(5),
        "risk discovery cancellation took {cancellation_latency:?}"
    );
    assert!(endpoint.finish().is_empty());
    fixture.assert_clean();
}

#[tokio::test]
async fn local_config_caller_cancellation_preserves_completed_gate_accounting() {
    use std::os::unix::fs::PermissionsExt;
    let mut fixture = Fixture::new();
    let root = fixture.context.root();
    let git = root.join("git");
    let searches = root.join("treated-searches");
    // Only stall the caller grep after the gate response has been sent.
    fs::write(&git, "#!/bin/sh\nif [ -f \"$HOME/../gate-responded\" ]; then\n  for arg in \"$@\"; do\n    if [ \"$arg\" = grep ]; then\n      printf '%s\\n' \"$$\" >> \"$HOME/../treated-searches\"\n      exec /bin/sleep 60\n    fi\n  done\nfi\nexec /usr/bin/git \"$@\"\n").unwrap();
    fs::set_permissions(&git, fs::Permissions::from_mode(0o700)).unwrap();
    fixture.env.insert(
        "PATH".into(),
        format!("{}:/usr/bin:/bin", root.display()).into(),
    );
    let marker = root.join("gate-responded");
    let endpoint = Endpoint::start_with(false, move |_| {
        fs::write(&marker, "").unwrap();
        json!({"choices":[{"message":{"content":json!([{"path":"sample.ts","treatment":"full","reason":"fixture gate"}]).to_string()},"finish_reason":"stop"}],"usage":{"prompt_tokens":7,"completion_tokens":3}}).to_string()
    });
    let config = parse_config(
        &(CONFIG.replace(
            "@ENDPOINT@",
            &format!("http://127.0.0.1:{}/v1", endpoint.port),
        ) + "\n[review]\ngate='on'\ncaller_evidence=true\n"),
        Some(&fixture.context.home),
        &fixture.context.repo,
    )
    .unwrap();
    let overrides = ModelStats::new();
    let opts = fixture.options(&config, &overrides, Mode::Staged);
    let cancel = CancellationToken::new();
    let mut output = Vec::new();
    let mut state = StateDb::open(&fixture.context.state).unwrap();
    let review = run_local(
        &opts,
        CallbackInput {
            run_id: "treated-caller-cancel",
            cancel: &cancel,
            state: Some(&mut state),
        },
        &mut output,
        &|_| {},
    );
    let cancel_when_searching = async {
        tokio::time::timeout(TEST_WATCHDOG, async {
            while !fs::read_to_string(&searches).is_ok_and(|s| s.ends_with('\n')) {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("treated caller search did not start");
        cancel.cancel();
    };
    let (result, ()) = tokio::join!(review, cancel_when_searching);
    assert!(matches!(result, Err(CallbackError::Cancelled)));
    let requests = endpoint.finish();
    assert_eq!(requests.len(), 1, "only the gate should dispatch");
    assert!(!requests[0].contains("## Role instructions"));
    let events = stream(&output);
    let tasks: Vec<_> = events
        .iter()
        .filter(|e| e["type"] == "task.completed")
        .collect();
    assert_eq!(tasks.len(), 1);
    assert_eq!(tasks[0]["chunk_id"], "gate");
    assert_eq!(tasks[0]["failed"], false);
    assert_eq!(tasks[0]["tokens_est"], 10);
    let terminal = events.last().unwrap();
    assert_eq!(terminal["type"], "run.failed");
    assert_eq!(terminal["status"], "aborted");
    let stats = &terminal["stats"];
    assert_eq!(stats["attempts"], 1);
    assert_eq!(stats["steps"], 1);
    assert_eq!(stats["tokens_input"], 7);
    assert_eq!(stats["tokens_output"], 3);
    assert_eq!(
        state
            .get_run("treated-caller-cancel")
            .unwrap()
            .unwrap()
            .status,
        "aborted"
    );
    fixture.assert_clean();
}

#[tokio::test]
async fn local_review_usage_gap_obeys_the_cost_limit() {
    for (limit, priced, exit_code, format) in [
        (1.0, true, 0, OutputFormat::Json),
        (0.25, true, 2, OutputFormat::Json),
        (1.0, false, 2, OutputFormat::Json),
        (1.0, true, 0, OutputFormat::Text),
    ] {
        let f = Fixture::new();
        let endpoint = Endpoint::responding(false, |index, _| match index {
            0 => ("503 Service Unavailable", String::new()),
            1 => (
                "200 OK",
                json!({"choices":[{"message":{"content":"[]"},"finish_reason":"stop"}],
                "usage":{"prompt_tokens":100_000,"completion_tokens":0}})
                .to_string(),
            ),
            _ => ("200 OK", RESPONSE.into()),
        });
        let prices = if priced {
            "[prices.fixture-model]\ninput=1\noutput=100\n"
        } else {
            ""
        };
        let config = parse_config(
            &format!(
                "{}\n[review]\ngate='shadow'\nmax_cost_usd={limit}\n{prices}",
                CONFIG.replace(
                    "@ENDPOINT@",
                    &format!("http://127.0.0.1:{}/v1", endpoint.port)
                )
            ),
            Some(&f.context.home),
            &f.context.repo,
        )
        .unwrap();
        let overrides = ModelStats::new();
        let mut opts = f.options(&config, &overrides, Mode::Branch(Some("main")));
        opts.format = format;
        let mut stdout = Vec::new();
        let mut state = StateDb::open(&f.context.state).unwrap();
        let result = run_local(
            &opts,
            CallbackInput {
                run_id: "usage-gap-limit",
                cancel: &CancellationToken::new(),
                state: Some(&mut state),
            },
            &mut stdout,
            &|_| {},
        )
        .await
        .unwrap();
        let requests = endpoint.finish();
        assert_eq!(
            result.exit_code,
            exit_code,
            "{limit}, {priced}: {}",
            String::from_utf8_lossy(&stdout)
        );
        assert_eq!(
            result.status,
            if exit_code == 0 {
                RunStatus::Completed
            } else {
                RunStatus::Refused
            }
        );
        assert_eq!(requests.len(), if exit_code == 0 { 3 } else { 2 });
        if format == OutputFormat::Text {
            let text = String::from_utf8(stdout).unwrap();
            assert!(
                text.lines()
                    .any(|line| line == "Cost: ≥ $0.10 + ~$0.21 estimated (API ≥ $0.10)"),
                "{text}"
            );
            continue;
        }
        let result: Value = serde_json::from_slice(&stdout).unwrap();
        let stats = &result["stats"];
        assert_eq!(stats["cost_complete"], false);
        let stored = state.get_run("usage-gap-limit").unwrap().unwrap().metrics;
        assert_eq!(stored.cost_complete, Some(false));
        let part: Value = serde_json::from_str(&stored.cost_components_json.unwrap()).unwrap();
        if priced {
            let measured = stats["cost_usd"].as_f64().unwrap();
            let estimate = stats["cost_estimated_usd"].as_f64().unwrap();
            assert_eq!(stored.cost_usd, Some(measured));
            assert_eq!(part["api"]["cost_estimated_usd"], estimate);
            assert!(
                measured < limit
                    && estimate < limit
                    && (measured + estimate > limit) == (exit_code == 2)
            );
        } else {
            assert!(stats.get("cost_estimated_usd").is_none());
        }
    }
}

#[tokio::test]
async fn local_review_prices_gap_when_a_reviewer_fails_without_any_counts() {
    let f = Fixture::new();
    fs::write(f.context.repo.join("other.ts"), "export const other = 1;\n").unwrap();
    f.git_write(&["add", "other.ts"]);
    let endpoint = Endpoint::responding(false, |index, input| {
        assert!(input.contains("## Role instructions"));
        match index {
            0 => ("200 OK", RESPONSE.into()),
            1 => ("503 Service Unavailable", String::new()),
            _ => ("200 OK", "{}".into()),
        }
    });
    let config = parse_config(
        &(CONFIG.replace("@ENDPOINT@", &format!("http://127.0.0.1:{}/v1", endpoint.port))
            + "\n[review]\ngate='off'\nchunk_max_files=1\nmax_parallel=1\nmax_cost_usd=1\n[prices.fixture-model]\ninput=1\noutput=1\n"),
        Some(&f.context.home),
        &f.context.repo,
    )
    .unwrap();
    let overrides = ModelStats::new();
    let mut opts = f.options(&config, &overrides, Mode::Staged);
    opts.format = OutputFormat::Json;
    let mut stdout = Vec::new();
    let mut state = StateDb::open(&f.context.state).unwrap();
    let result = run_local(
        &opts,
        CallbackInput {
            run_id: "reviewer-gap-no-counts",
            cancel: &CancellationToken::new(),
            state: Some(&mut state),
        },
        &mut stdout,
        &|_| {},
    )
    .await
    .unwrap();
    assert_eq!(endpoint.finish().len(), 3);
    assert_eq!(
        result.status,
        RunStatus::Partial,
        "{}",
        String::from_utf8_lossy(&stdout)
    );
    let stats = &serde_json::from_slice::<Value>(&stdout).unwrap()["stats"];
    assert_eq!(stats["cost_complete"], false);
    let estimate = stats["cost_estimated_usd"].as_f64().unwrap();
    assert!(estimate > 0.0 && stats["cost_usd"].as_f64().unwrap() + estimate < 1.0);
    let run = state.get_run("reviewer-gap-no-counts").unwrap().unwrap();
    let instances: Value = serde_json::from_str(&run.metrics.instance_stats_json.unwrap()).unwrap();
    let attempt = instances
        .as_array()
        .unwrap()
        .iter()
        .map(|instance| &instance["provenance"]["attempts"][0])
        .find(|attempt| attempt["outcome"] == "error")
        .unwrap();
    assert!(attempt["usage"].is_null());
    assert_eq!(attempt["usage_complete"], false);
    assert_eq!(attempt["usage_gaps"]["reasons"]["http_5xx"], 1);
}

#[tokio::test]
async fn local_usage_gaps_persist_retry_and_stage_attempt_but_not_cache_replay() {
    let f = Fixture::new();
    let endpoint = Endpoint::responding(false, |index, input| {
        if !input.contains("## Role instructions") {
            let gate = json!({"choices":[{"message":{"content":json!([{"path":"sample.ts","treatment":"full","reason":"fixture gate"}]).to_string()},"finish_reason":"stop"}]});
            ("200 OK", gate.to_string())
        } else if index == 1 {
            (
                "503 Service Unavailable",
                "private provider response".into(),
            )
        } else {
            ("200 OK", RESPONSE.into())
        }
    });
    let config = parse_config(
        &(CONFIG.replace(
            "@ENDPOINT@",
            &format!("http://127.0.0.1:{}/v1", endpoint.port),
        ) + "\n[review]\ngate='shadow'\nmax_cost_usd=1\n[prices.fixture-model]\ninput=1\noutput=1\n"),
        Some(&f.context.home),
        &f.context.repo,
    )
    .unwrap();
    let overrides = ModelStats::new();
    let opts = f.options(&config, &overrides, Mode::Branch(Some("main")));
    let mut state = StateDb::open(&f.context.state).unwrap();
    // Incomplete reviewer usage is not eligible for writeback. Seed a measured
    // result for the same task before checking replay.
    for (id, reused) in [
        ("usage-gaps-cold", false),
        ("usage-gaps-seed", false),
        ("usage-gaps-warm", true),
    ] {
        let mut stdout = Vec::new();
        let result = run_local(
            &opts,
            CallbackInput {
                run_id: id,
                cancel: &CancellationToken::new(),
                state: Some(&mut state),
            },
            &mut stdout,
            &|_| {},
        )
        .await
        .unwrap();
        assert_eq!(result.status, RunStatus::Completed);
        let events = stream(&stdout);
        let terminal = events.last().unwrap();
        assert_eq!(
            terminal["stats"]["tasks_reused"],
            u64::from(reused),
            "{id}: {}",
            terminal["stats"]["cache"]
        );
        let run = state.get_run(id).unwrap().unwrap();
        let instances = run.metrics.instance_stats_json.unwrap();
        if id != "usage-gaps-cold" {
            assert!(!instances.contains("usage_gaps"));
        } else {
            assert_eq!(run.metrics.cost_complete, Some(false));
            let instances: Value = serde_json::from_str(&instances).unwrap();
            let attempts: Value =
                serde_json::from_str(&run.metrics.stage_attempts_json.unwrap()).unwrap();
            let reviewer = &instances[0]["provenance"]["attempts"][0]["usage_gaps"];
            let gate = &attempts[0]["usage_gaps"];
            assert_eq!(reviewer["reasons"], json!({"http_5xx":1}));
            assert_eq!(gate["reasons"], json!({"missing_usage":1}));
            assert!(events.iter().any(|event| {
                event["type"] == "task.completed"
                    && event["provenance"]["attempts"][0]["usage_gaps"] == *reviewer
            }));
            assert_eq!(terminal["stats"]["stage_attempts"][0]["usage_gaps"], *gate);
            let estimate: f64 = [reviewer, gate]
                .into_iter()
                .map(|gaps| {
                    let input = gaps["estimated_input_tokens"].as_u64().unwrap();
                    assert!(input > 0);
                    assert_eq!(gaps["estimated_output_tokens"], 2048);
                    (input + 2048) as f64 / 1_000_000.0
                })
                .sum();
            assert_eq!(terminal["stats"]["cost_estimated_usd"], estimate);
        }
    }
    let requests = endpoint.finish();
    assert_eq!(
        requests
            .iter()
            .filter(|body| body.contains("## Role instructions"))
            .count(),
        3
    );
}

#[tokio::test]
async fn local_state_cache_abort_cleanup() {
    let f = Fixture::new();
    let mut endpoint = Endpoint::start(true);
    let config = f.config(endpoint.port);
    let overrides = ModelStats::new();
    let opts = f.options(&config, &overrides, Mode::Staged);
    let cancel = CancellationToken::new();
    let mut state = StateDb::open(&f.context.state).unwrap();
    let mut stdout = Vec::new();
    let review = run_local(
        &opts,
        CallbackInput {
            run_id: "injected-cancel",
            cancel: &cancel,
            state: Some(&mut state),
        },
        &mut stdout,
        &|m| panic!("{m}"),
    );
    let cancel_after_dispatch = async {
        tokio::time::timeout(TEST_WATCHDOG, endpoint.requests.recv())
            .await
            .expect("review model did not dispatch before the fixture deadline")
            .expect("fixture endpoint closed before review dispatch");
        cancel.cancel();
    };
    let (result, _) = tokio::join!(review, cancel_after_dispatch);
    assert!(matches!(result, Err(CallbackError::Cancelled)));
    let run = state.get_run("injected-cancel").unwrap().unwrap();
    assert_eq!(run.status, "aborted");
    let instances: Value = serde_json::from_str(&run.metrics.instance_stats_json.unwrap()).unwrap();
    let gaps = &instances[0]["provenance"]["attempts"][0]["usage_gaps"];
    assert_eq!(gaps["reasons"], json!({"cancelled":1}));
    assert_eq!(gaps["estimated_output_tokens"], 2048);
    let terminal = stream(&stdout).pop().unwrap();
    assert_eq!(terminal["type"], "run.failed");
    assert_eq!(terminal["status"], "aborted");
    assert_eq!(terminal["run_id"], "injected-cancel");
    assert!(!f.context.repo.join(".revu/reports").exists());
    assert_eq!(f.git(&["show", ":sample.ts"]), "export const value = 3;\n");
    f.assert_clean();
    endpoint.finish();
}

#[tokio::test]
async fn local_state_cache_report_failure_and_append_failure() {
    let fixture = Fixture::new();
    let endpoint = Endpoint::start(false);
    let config = fixture.config(endpoint.port);
    let overrides = ModelStats::new();
    let opts = fixture.options(&config, &overrides, Mode::Staged);
    let cancel = CancellationToken::new();
    let mut state = StateDb::open(&fixture.context.state).unwrap();
    let diagnostics = std::cell::RefCell::new(Vec::new());
    let warn = |m: &str| diagnostics.borrow_mut().push(m.to_owned());
    state.connection().execute_batch("CREATE TRIGGER reject_event BEFORE INSERT ON run_events WHEN NEW.sequence >= 2 BEGIN SELECT RAISE(FAIL, 'fixture append failure'); END;").unwrap();
    let revu = fixture.context.repo.join(".revu");
    fs::create_dir(&revu).unwrap();
    fs::write(revu.join("reports"), "caller-owned").unwrap();
    let mut output = Vec::new();
    let result = run_local(
        &opts,
        CallbackInput {
            run_id: "report-failure",
            cancel: &cancel,
            state: Some(&mut state),
        },
        &mut output,
        &warn,
    )
    .await;
    assert!(result.unwrap_err().to_string().contains("mkdir"));
    let events = stream(&output);
    assert_eq!(events[0]["type"], "run.started");
    assert_eq!(events.last().unwrap()["type"], "run.failed");
    assert!(!events.iter().any(|event| event["type"] == "run.completed"));
    assert_eq!(
        state.get_run("report-failure").unwrap().unwrap().status,
        "failed"
    );
    let stored = state
        .list_output_events("report-failure", Default::default())
        .unwrap();
    assert_eq!(stored.len(), 1);
    assert_eq!(
        serde_json::from_str::<Value>(&stored[0].event.to_json()).unwrap(),
        events[0]
    );
    assert_eq!(
        diagnostics
            .into_inner()
            .iter()
            .filter(|s| s.contains("event persistence unavailable"))
            .count(),
        1
    );
    assert_eq!(
        fs::read_to_string(revu.join("reports")).unwrap(),
        "caller-owned"
    );
    fixture.assert_clean();
    assert_eq!(endpoint.finish().len(), 1);
}

#[tokio::test]
async fn local_state_cache_cleanup_warning_preserves_report_error() {
    let fixture = Fixture::new();
    let endpoint = Endpoint::start(false);
    let config = fixture.config(endpoint.port);
    let overrides = ModelStats::new();
    let wrapper = fixture.context.root().join("git-wrapper");
    shell_fixture(&wrapper, "#!/bin/sh\nif [ \"$9\" = worktree ] && [ \"${10}\" = remove ]; then printf 'injected removal failure\\n' >&2; exit 1; fi\nexec /usr/bin/git \"$@\"\n").unwrap();
    let git = Git::new(&fixture.env).with_executable(&wrapper);
    let mut opts = fixture.options(&config, &overrides, Mode::Staged);
    opts.git = &git;
    opts.format = OutputFormat::Text;
    let other = fixture.context.root().join("caller-worktree");
    fixture.git(&[
        "worktree",
        "add",
        "--detach",
        other.to_str().unwrap(),
        "HEAD",
    ]);
    let revu = fixture.context.repo.join(".revu");
    fs::create_dir(&revu).unwrap();
    fs::write(revu.join("reports"), "caller-owned").unwrap();
    let notes = std::cell::RefCell::new(Vec::new());
    let cancel = CancellationToken::new();
    let result = run_local(
        &opts,
        CallbackInput {
            run_id: "cleanup-warning",
            cancel: &cancel,
            state: None,
        },
        &mut Vec::new(),
        &|message| notes.borrow_mut().push(message.to_owned()),
    )
    .await;
    assert!(result.unwrap_err().to_string().starts_with("EEXIST:"));
    let notes = notes.into_inner();
    assert_eq!(
        notes
            .iter()
            .filter(|note| note.starts_with("Cleanup failed: worktree cleanup left registration:"))
            .count(),
        1
    );
    assert_eq!(
        fixture.git(&["show", ":sample.ts"]),
        "export const value = 3;\n"
    );
    assert_eq!(
        fs::read_to_string(other.join("sample.ts")).unwrap(),
        "export const value = 2;\n"
    );
    assert_eq!(fs::read_dir(&fixture.tmp).unwrap().count(), 0);
    fixture.git(&["worktree", "prune", "--expire", "now"]);
    assert_eq!(
        fixture
            .git(&["worktree", "list", "--porcelain"])
            .matches("worktree ")
            .count(),
        2
    );
    assert_eq!(endpoint.finish().len(), 1);
}

#[tokio::test]
async fn local_state_cache_run_start_failure_is_stateless() {
    let fixture = Fixture::new();
    let endpoint = Endpoint::start(false);
    let config = fixture.config(endpoint.port);
    let overrides = ModelStats::new();
    let mut opts = fixture.options(&config, &overrides, Mode::Staged);
    opts.format = OutputFormat::Text;
    let cancel = CancellationToken::new();
    let mut state = StateDb::open(&fixture.context.state).unwrap();
    state.connection().execute_batch("CREATE TRIGGER reject_run BEFORE INSERT ON runs BEGIN SELECT RAISE(FAIL, 'fixture start failure'); END;").unwrap();
    let notes = std::cell::RefCell::new(Vec::new());
    let mut output = Vec::new();
    let result = run_local(
        &opts,
        CallbackInput {
            run_id: "failed-start",
            cancel: &cancel,
            state: Some(&mut state),
        },
        &mut output,
        &|m| notes.borrow_mut().push(m.to_owned()),
    )
    .await
    .unwrap();
    assert_eq!(result.exit_code, 0);
    let notes = notes.into_inner();
    assert!(
        notes
            .iter()
            .any(|s| s.starts_with("State DB unavailable; cost guard and verifier memo disabled:"))
    );
    assert!(notes.iter().any(|s| s.starts_with("local cache: off (")));
    assert!(state.get_run("failed-start").unwrap().is_none());
    assert!(
        state
            .list_output_events("failed-start", Default::default())
            .unwrap()
            .is_empty()
    );
    fixture.assert_clean();
    assert_eq!(endpoint.finish().len(), 1);
}

#[test]
fn local_state_cache_legacy_learnings() {
    let f = Fixture::new();
    let repo = &f.context.repo;
    let alias = repo.join("legacy");
    fs::create_dir(&alias).unwrap();
    let key = repo_key(repo, None);
    // A slow checkout lookup must not silently drop the current directory's
    // legacy store. Keep the real repository and delay only that Git probe.
    let wrapper = f.context.root().join("slow-git");
    shell_fixture(
        &wrapper,
        r#"#!/bin/sh
if [ "$7 $8" = 'rev-parse --show-toplevel' ]; then
    /bin/sleep 1.1
fi
exec /usr/bin/git "$@"
"#,
    )
    .unwrap();
    let git = Git::new(&f.env).with_executable(&wrapper);
    let store = |path: &Path| {
        LearningStore::for_repo(
            LearningMode::User,
            &repo_key(path, None),
            path,
            &f.context.xdg_config,
        )
        .unwrap()
    };
    let primary = store(repo);
    let old = store(&alias);
    let learning = |statement: &str| -> AddLearning {
        serde_json::from_value::<revu_core::types::Learning>(json!({ "id":"L-0001", "kind":"preference", "scope":"path", "pattern":"*.ts", "statement":statement, "source":{"pr":1,"thread":statement,"author":"fixture"}, "created":"2025-01-01T00:00:00Z", "hits":0 })).unwrap().into()
    };
    let primary_id = primary.add(learning("Primary record.")).unwrap().id;
    let old_id = old.add(learning("Legacy record.")).unwrap().id;
    let old_second = old.add(learning("Second legacy record.")).unwrap().id;
    assert_eq!(primary_id, old_id);
    let memory = FileMemory::new(primary.clone());
    let projection = Projection::load(
        &memory,
        &git,
        &key,
        (repo, &alias),
        &f.context.xdg_config,
        true,
        &|m| panic!("{m}"),
    );
    assert_eq!(projection.learnings.len(), 3);
    assert_eq!(projection.learnings[0].id, primary_id);
    assert_eq!(projection.learnings[1].id, "L-9999");
    assert_eq!(projection.learnings[2].id, "L-9998");
    projection.record_hits(&memory, ["L-9999", "L-9998", "L-9999", &primary_id], &|m| {
        panic!("{m}")
    });
    let hits: BTreeMap<_, _> = old
        .load()
        .learnings
        .into_iter()
        .map(|learning| (learning.id, learning.hits))
        .collect();
    assert_eq!(hits[&old_id], 1);
    assert_eq!(hits[&old_second], 1);
    assert_eq!(primary.load().learnings[0].hits, 1);
    assert_eq!(
        Projection::load(
            &memory,
            &f.git,
            &key,
            (repo, &alias),
            &f.context.xdg_config,
            false,
            &|_| {}
        )
        .learnings
        .len(),
        1
    );
}
