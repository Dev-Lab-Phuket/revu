//! Compare stored-state command effects and streams with TypeScript captures.

use std::{ffi::OsStr, fs, path::Path, process::Output};

use revu_core::test_support::{ChildLimits, TestContext, origin_git_shim};
use revu_engine::state::StateDb;
use serde_json::{Value, json};

const START: &str = "2099-01-02T00:00:00.000Z";
const OLD: &str = "2000-01-02T00:00:00.000Z";
const HEALTHY: &str = "[engine.direct.endpoints.fixture]\ntransport = 'anthropic'\nbase_url = 'http://127.0.0.1:1'\nmax_tokens = 512\n[engine.direct.models]\n'**' = 'fixture'\n";
const SETUP: &str = r#"
    state=$REVU_STATE_PATH
    name=$1
    shift
    [ ! -f "$1" ] || cp "$1" "$state" || exit 99
    shift
    mkdir "$TMPDIR/tmp" || exit 99
    export TMPDIR="$TMPDIR/tmp"
    export PATH="$PWD/bin:$PATH"
    export CI=1
    case "$name" in
        prune-*) mkdir "$TMPDIR/revu-worktree-stale" && touch -t 200001020000 "$TMPDIR/revu-worktree-stale" || exit 99;;
        doctor-healthy) mkdir "$TMPDIR/revu-pr-orphan" || exit 99;;
        doctor-degraded) rmdir "$TMPDIR" || exit 99; export DOCTOR_FAKE_DENY=1;;
    esac
    exec "$@"
"#;

fn seed(path: &Path, doctor: bool) {
    let state = StateDb::open(path).unwrap();
    let db = state.connection();
    let token = format!("ghp_{}", "a".repeat(36));
    let instance = json!({"reviewer":"correctness","chunk":0,"sample":1,"tokens_est":7,"task_id":"task","model":format!("model/{token}"),
        "usage_detail_complete":false,"cache_read_complete":false,"endpoint":"actual","fallback_from":"original","read_targets":{"caller":2,"other_changed":0,"chunk":0,"unrelated":0,"unknown":0}});
    db.execute_batch(&format!(r#"
        INSERT INTO runs (id,repo,mode,started_at,finished_at,updated_at,status,planned,completed,successful,failed,tokens_input,tokens_cache_read,tokens_output,cost_usd,cost_complete,instance_stats_json,skipped_json) VALUES
        ('run-new','o/r','branch','{START}','{START}','{START}','completed',2,2,1,1,19,0,3,0.12,0,'[{}]','{{"guidelines":2}}'),
        ('run-other','other/r','branch','{START}','{START}','{START}','completed',0,2,1,1,19,0,3,0.12,0,'[]','{{}}'),
        ('run-old','o/r','branch','{OLD}','2000-01-02T00:00:10.000Z','{OLD}','completed',2,2,1,1,19,0,3,0.12,0,'[]','{{}}');
        INSERT INTO decisions(id,run_id,repo,question,subject_key,state_digest,state_json,model,mode,used,latency_ms,created_at) VALUES ('decision','run-new','o/r','gate','x',printf('%064d',0),'{{}}','m','active',1,12,'{START}');
        INSERT INTO chunk_results(chunk_key,repo,run_id,created_at,findings_json,usage_json,verified) VALUES
        ('cache-old','o/r','run-new','{OLD}','[]','{{}}',1),('cache-other','other/r','run-new','{START}','[]','{{}}',1);
        INSERT INTO reviewer_outputs VALUES ('run-new','task','Bearer retained-secret {token}',1,0), ('run-old','old-output','expired',NULL,0);
    "#, instance)).unwrap();
    let event = json!({"type":"run.started","ts":START,"run_id":"run-new","mode":"branch","repo":"o/r","profile":"standard","reason":"Bearer event-secret",
        "plan":{"reviewers":["correctness"],"chunks":1,"samples":{"correctness":1},"review_runs":1,"verify":false}, "rerun":{"chunks":[{"version":9},{"version":2,"chunk":{"id":"legacy","files":[format!("x/{token}.ts")]}}]}});
    db.execute(
        "INSERT INTO run_events VALUES ('run-new', 1, ?)",
        [event.to_string()],
    )
    .unwrap();
    if doctor {
        db.execute(&format!("INSERT INTO runs(id,repo,mode,started_at,updated_at,status,planned,completed,pid) VALUES ('stalled','o/r','branch','{OLD}','{OLD}','running',8,2,?1),('progress','o/r','branch','{START}','{START}','running',8,1,?2)"), [dead_pid(), std::process::id()]).unwrap();
    }
}

#[test]
fn admin_state_stalled_runs_preview_apply_and_flag_conflicts() {
    let ctx = TestContext::new().unwrap();
    seed(&ctx.state, true);
    StateDb::open(&ctx.state)
        .unwrap()
        .connection()
        .execute(
            "UPDATE runs SET started_at = ? WHERE id = 'stalled'",
            [(chrono::Utc::now() - chrono::TimeDelta::days(90)).to_rfc3339()],
        )
        .unwrap();
    let baseline = fs::read(&ctx.state).unwrap();
    let invoke = |args: &[&str]| {
        let mut invocation = vec![
            "-c",
            SETUP,
            "stalled_test",
            "stalled",
            ctx.state.to_str().unwrap(),
            env!("CARGO_BIN_EXE_revu"),
            "prune",
            "--stalled-runs",
        ];
        invocation.extend_from_slice(args);
        let argv = invocation.into_iter().map(OsStr::new).collect::<Vec<_>>();
        let mut child = ctx
            .spawn_in("/bin/sh", &argv, ChildLimits::default(), &ctx.repo)
            .unwrap();
        let output = child.wait_output().unwrap();
        (child, output)
    };
    let (child, preview) = invoke(&["--dry-run"]);
    assert!(preview.status.success(), "{preview:?}");
    assert_eq!(
        preview.stdout,
        b"would abort stalled o/r branch, age 2160h\n"
    );
    assert!(preview.stderr.is_empty());
    let path = child.root().join("state.db");
    assert_eq!(fs::read(&path).unwrap(), baseline);
    assert!(!path.with_extension("db-wal").exists());
    assert!(!path.with_extension("db-shm").exists());

    let (child, applied) = invoke(&[]);
    assert!(applied.status.success(), "{applied:?}");
    assert_eq!(applied.stdout, b"aborted stalled o/r branch, age 2160h\n");
    let applied_path = child.root().join("state.db");
    let snapshot = StateDb::open_read_only(&applied_path).unwrap();
    assert_eq!(
        snapshot.state().get_run("stalled").unwrap().unwrap().status,
        "aborted"
    );
    assert_eq!(
        snapshot
            .state()
            .get_run("progress")
            .unwrap()
            .unwrap()
            .status,
        "running"
    );
    fs::copy(applied_path, &ctx.state).unwrap();
    let (_, again) = invoke(&[]);
    assert!(again.status.success(), "{again:?}");
    assert_eq!(again.stdout, b"no stalled runs\n");

    for conflict in ["--database", "--compact", "--confirm"] {
        let (_, output) = invoke(&[conflict]);
        assert_eq!(output.status.code(), Some(1));
        assert!(output.stdout.is_empty());
        assert!(
            String::from_utf8(output.stderr)
                .unwrap()
                .contains("--stalled-runs cannot be combined")
        );
    }
}

fn dead_pid() -> u32 {
    let mut child = std::process::Command::new("/bin/sh")
        .args(["-c", "exit 0"])
        .spawn()
        .unwrap();
    let pid = child.id();
    assert!(child.wait().unwrap().success());
    pid
}

fn normalize(mut text: String, sandbox: &Path, repo: &Path) -> String {
    text = text
        .replace(sandbox.to_str().unwrap(), "<sandbox>")
        .replace(repo.to_str().unwrap(), "<root>");
    let bytes = text.as_bytes();
    let mut clock = Vec::new();
    for (index, window) in bytes.windows(24).enumerate() {
        if window[4] == b'-'
            && window[10] == b'T'
            && window[23] == b'Z'
            && let Ok(value) = std::str::from_utf8(window)
            && value != START
            && value != OLD
            && chrono::DateTime::parse_from_rfc3339(value).is_ok()
        {
            clock.push(index);
        }
    }
    for index in clock.into_iter().rev() {
        text.replace_range(index..index + 24, "<clock>");
    }
    for separator in [", age ", ", updated "] {
        let mut at = 0;
        while let Some(index) = text[at..].find(separator) {
            let start = at + index + separator.len();
            let len = text[start..]
                .find(|c: char| !(c.is_ascii_digit() || matches!(c, 's' | 'm' | 'h')))
                .unwrap_or(text.len() - start);
            text.replace_range(start..start + len, "<clock>");
            at = start + "<clock>".len();
        }
    }
    text
}

fn persisted(path: &Path) -> Value {
    if !path.exists() {
        return Value::Null;
    }
    let snapshot = StateDb::open_read_only(path).unwrap();
    let db = snapshot.state().connection();
    let column = |sql| {
        db.prepare(sql)
            .unwrap()
            .query_map([], |row| row.get::<_, String>(0))
            .unwrap()
            .map(|row| [row.unwrap()])
            .collect::<Vec<_>>()
    };
    json!({"runs":column("SELECT id FROM runs ORDER BY id"), "cache":column("SELECT chunk_key FROM chunk_results ORDER BY chunk_key"), "outputs":column("SELECT task_id FROM reviewer_outputs ORDER BY task_id")})
}

fn json_numbers(mut value: Value) -> Value {
    match &mut value {
        Value::Number(n) if n.is_f64() => {
            if let Some(f) = n
                .as_f64()
                .filter(|n| n.abs() <= 9_007_199_254_740_991.0 && n.fract() == 0.0)
            {
                return json!(f as i64);
            }
        }
        Value::Array(values) => values.iter_mut().for_each(|v| *v = json_numbers(v.take())),
        Value::Object(values) => values
            .values_mut()
            .for_each(|v| *v = json_numbers(v.take())),
        _ => (),
    }
    value
}

fn compare(case: &Value, name: &str, out: Output, child: &Path, repo: &Path) {
    assert_eq!(
        out.status.code(),
        Some(case["status"].as_u64().unwrap() as i32),
        "{name}: {}",
        String::from_utf8_lossy(&out.stdout)
    );
    let stdout = normalize(String::from_utf8(out.stdout).unwrap(), child, repo);
    let stderr = normalize(String::from_utf8(out.stderr).unwrap(), child, repo);
    assert_eq!(stderr, case["stderr"].as_str().unwrap(), "{name}");
    let expected = &case["stdout"];
    if expected.is_object() {
        let actual: Value = serde_json::from_str(&stdout).unwrap();
        assert_eq!(
            json_numbers(actual),
            json_numbers(expected.clone()),
            "{name}"
        );
    } else if name.starts_with("doctor-") {
        fn projection(text: &str) -> Vec<String> {
            text.lines()
                .map(|line| {
                    if line.starts_with("[pass] sdk:openai-codex:")
                        || line.starts_with("[pass] native:openai-codex:")
                    {
                        "[pass] codex-runtime".into()
                    } else if let Some((head, _)) = line.split_once("; valid=0; unavailable:") {
                        format!("{head}; valid=0; unavailable")
                    } else if line
                        .starts_with("[warn] orphan-worktrees: candidate discovery failed:")
                    {
                        "[warn] orphan-worktrees: candidate discovery failed".into()
                    } else {
                        line.to_owned()
                    }
                })
                .collect()
        }
        assert_eq!(
            projection(&stdout),
            projection(expected.as_str().unwrap()),
            "{name}"
        );
    } else {
        assert_eq!(stdout, expected.as_str().unwrap(), "{name}");
    }
    assert_eq!(
        persisted(&child.join("state.db")),
        case["persisted"],
        "{name} database"
    );
    if let Some(retained) = case["stale_retained"].as_bool() {
        assert_eq!(
            child.join("tmp/revu-worktree-stale").exists(),
            retained,
            "{name}"
        );
    }
    if name == "doctor-healthy" {
        assert!(child.join("tmp/revu-pr-orphan").is_dir());
    }
    if name.starts_with("doctor-") {
        let snapshot = StateDb::open_read_only(child.join("state.db")).unwrap();
        assert_eq!(
            snapshot.state().get_run("stalled").unwrap().unwrap().status,
            "running"
        );
    }
}

#[test]
fn admin_state_scoped_clear_fails_closed_on_origin_timeout() {
    let ctx = TestContext::new().unwrap();
    ctx.git(&["init", "-q"]).unwrap();
    ctx.git(&["config", "remote.origin.url", "https://github.com/O/R.git"])
        .unwrap();
    seed(&ctx.state, false);
    let bin = ctx.root().join("bin");
    origin_git_shim(&bin, "exec /bin/sleep 30").unwrap();
    let clear = |path: &Path, scope: &[&str]| {
        let mut command = vec![
            OsStr::new("-c"),
            OsStr::new(r#"export REVU_STATE_PATH="$1" PATH="$2:$PATH"; shift 2; exec "$@""#),
            OsStr::new("cache-clear"),
            ctx.state.as_os_str(),
            path.as_os_str(),
            OsStr::new(env!("CARGO_BIN_EXE_revu")),
            OsStr::new("cache"),
            OsStr::new("clear"),
        ];
        command.extend(scope.iter().map(OsStr::new));
        ctx.spawn_in("/bin/sh", &command, ChildLimits::default(), &ctx.repo)
            .unwrap()
            .output()
            .unwrap()
    };
    let scoped = ["--repo", "."];
    let failed = clear(&bin, &scoped);
    assert_eq!(failed.status.code(), Some(1), "{failed:?}");
    assert!(failed.stdout.is_empty());
    let error = String::from_utf8(failed.stderr).unwrap();
    assert!(error.starts_with("cannot resolve repository identity: git timed out"));
    assert!(error.trim_end().ends_with("config --get remote.origin.url"));
    let both = json!([["cache-old"], ["cache-other"]]);
    assert_eq!(persisted(&ctx.state)["cache"], both);

    let padded = format!("https://github.com/O/R.git{}", " ".repeat(4096));
    ctx.git(&["config", "remote.origin.url", &padded]).unwrap();
    let retry = clear(Path::new("/usr/bin"), &scoped);
    assert_eq!(retry.status.code(), Some(0), "{retry:?}");
    assert_eq!(retry.stdout, b"cleared 1 cached result\n");
    assert!(retry.stderr.is_empty());
    assert_eq!(persisted(&ctx.state)["cache"], json!([["cache-other"]]));

    let marker = bin.join("git-called");
    fs::remove_file(&marker).unwrap();
    let unscoped = clear(&bin, &[]);
    assert_eq!(unscoped.status.code(), Some(0), "{unscoped:?}");
    assert_eq!(unscoped.stdout, b"cleared 1 cached result\n");
    assert!(unscoped.stderr.is_empty());
    assert!(!marker.exists(), "unscoped clear invoked Git");
    assert_eq!(persisted(&ctx.state)["cache"], json!([]));
}

#[test]
fn admin_state_reference_cli_streams_and_effects() {
    let reference: Value =
        serde_json::from_str(include_str!("../golden/admin_state/reference.json")).unwrap();
    for (name, case) in reference.as_object().unwrap() {
        let ctx = if name.starts_with("doctor-") {
            TestContext::new_private_ancestors().unwrap()
        } else {
            TestContext::new().unwrap()
        };
        let bin = ctx.repo.join("bin");
        fs::create_dir(&bin).unwrap();
        let gh = bin.join("gh");
        revu_core::test_support::shell_fixture(&gh, b"#!/bin/sh\n[ \"$1 $2\" = 'auth status' ] || exit 98\n[ ${DOCTOR_FAKE_DENY:-0} = 0 ] || exit 1\nprintf 'gh ok\\n'\n").unwrap();
        fs::write(ctx.repo.join("doctor.toml"), HEALTHY).unwrap();
        fs::write(ctx.repo.join("doctor-bad.toml"), "").unwrap();
        if name == "cache-clear-scope" {
            assert!(ctx.git(&["init", "-q"]).unwrap().status.success());
            assert!(
                ctx.git(&["config", "remote.origin.url", "https://github.com/O/R.git"])
                    .unwrap()
                    .status
                    .success()
            );
        }
        if !name.starts_with("days-")
            && !name.starts_with("prune-")
            && !name.starts_with("invalid-")
            && !matches!(name.as_str(), "inspect-missing" | "cache-clear-blank")
        {
            seed(
                &ctx.state,
                name.starts_with("doctor-") || name == "compact-busy",
            );
        }
        let args = case["args"]
            .as_array()
            .unwrap()
            .iter()
            .map(|arg| {
                arg.as_str()
                    .unwrap()
                    .replace("<root>", ctx.repo.to_str().unwrap())
            })
            .collect::<Vec<_>>();
        let mut invocation: Vec<&OsStr> = [
            "-c",
            SETUP,
            "admin_state",
            name,
            ctx.state.to_str().unwrap(),
            env!("CARGO_BIN_EXE_revu"),
        ]
        .into_iter()
        .map(OsStr::new)
        .collect();
        invocation.extend(args.iter().map(OsStr::new));
        let mut child = ctx
            .spawn_in("/bin/sh", &invocation, ChildLimits::default(), &ctx.repo)
            .unwrap();
        let root = child.root().to_owned();
        let output = child.wait_output().unwrap();
        if name == "db-preview" {
            assert_eq!(
                fs::read(root.join("state.db")).unwrap(),
                fs::read(&ctx.state).unwrap(),
                "dry-run changed source database bytes"
            );
            assert!(!root.join("state.db-wal").exists());
            assert!(!root.join("state.db-shm").exists());
        }
        if name == "cache-clear-unmatched" {
            // Unlike the TypeScript capture, a missing cwd is a spawn error, not no origin.
            assert_eq!(output.status.code(), Some(1));
            assert!(output.stdout.is_empty());
            assert!(
                String::from_utf8(output.stderr)
                    .unwrap()
                    .starts_with("cannot resolve repository identity: ")
            );
            assert_eq!(persisted(&root.join("state.db")), case["persisted"]);
        } else {
            compare(case, name, output, &root, &ctx.repo);
        }
    }
}
