use std::{ffi::OsStr, fs, net::TcpListener, path::Path};

use regex::Regex;
use revu_core::test_support::{ChildLimits, TestContext, origin_git_shim};
use revu_engine::state::StateDb;
use serde::Deserialize;

use super::local::{CONFIG, SETUP};

#[derive(Deserialize)]
struct Expected {
    name: String,
    args: Vec<String>,
    stdout: String,
    stderr: String,
    status: i32,
}

pub fn run() {
    let cases: Vec<Expected> =
        serde_json::from_str(include_str!("../golden/local_review/preflight.json")).unwrap();
    let fixture = TestContext::new().unwrap();
    let endpoint = TcpListener::bind("127.0.0.1:0").unwrap();
    endpoint.set_nonblocking(true).unwrap();
    let port = endpoint.local_addr().unwrap().port();
    let config = fixture.root().join("fixture.toml");
    fs::write(
        &config,
        CONFIG.replace("@ENDPOINT@", &format!("http://127.0.0.1:{port}/v1")),
    )
    .unwrap();
    let setup = |argv: &[&str], path: &Path| {
        let argv: Vec<_> = argv.iter().map(OsStr::new).collect();
        let output = fixture
            .spawn_in("/bin/sh", &argv, ChildLimits::default(), path)
            .unwrap()
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
    };
    setup(&["-c", SETUP], &fixture.repo);
    let bin = fixture.root().join("bin");
    origin_git_shim(&bin, "printf 'origin unavailable\\n' >&2; exit 128").unwrap();
    let args: Vec<_> = [
        "-c",
        r#"export PATH="$1:$PATH"; shift; exec "$@""#,
        "identity-preflight",
        bin.to_str().unwrap(),
        env!("CARGO_BIN_EXE_revu"),
        "--config",
        config.to_str().unwrap(),
        "staged",
        "--output-format",
        "stream-json",
    ]
    .into_iter()
    .map(OsStr::new)
    .collect();
    let mut child = fixture
        .spawn_in("/bin/sh", &args, ChildLimits::default(), &fixture.repo)
        .unwrap();
    let state = child.root().join("state.db");
    let output = child.wait_output().unwrap();
    assert_eq!(output.status.code(), Some(1), "{output:?}");
    assert!(output.stdout.is_empty(), "{output:?}");
    assert_eq!(
        String::from_utf8(output.stderr).unwrap().trim_end(),
        "cannot resolve repository identity: git config --get remote.origin.url failed (exit 128): origin unavailable"
    );
    let snapshot = StateDb::open_read_only(&state).unwrap();
    let runs: i64 = snapshot
        .state()
        .connection()
        .query_row("SELECT count(*) FROM runs", [], |row| row.get(0))
        .unwrap();
    assert_eq!(runs, 0);
    assert!(
        endpoint
            .accept()
            .is_err_and(|error| error.kind() == std::io::ErrorKind::WouldBlock)
    );
    let bare = fixture.root().join("bare.git");
    fs::create_dir(&bare).unwrap();
    setup(
        &[
            "-c",
            "git init --bare -q --template= && git config remote.origin.url https://github.com/fixture/bare.git",
        ],
        &bare,
    );
    let bare_args = [
        OsStr::new("--config"),
        config.as_os_str(),
        OsStr::new("staged"),
        OsStr::new("--output-format"),
        OsStr::new("stream-json"),
    ];
    let revu = env!("CARGO_BIN_EXE_revu");
    let mut child = fixture
        .spawn_in(revu, &bare_args, ChildLimits::default(), &bare)
        .unwrap();
    let output = child.wait_output().unwrap();
    assert_eq!(output.status.code(), Some(1), "{output:?}");
    let events: Vec<serde_json::Value> = std::str::from_utf8(&output.stdout)
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    let [started, failed] = events.as_slice() else {
        panic!("expected two events: {events:?}; {output:?}");
    };
    assert_eq!(started["type"], "run.started");
    assert_eq!(started["repo"], "fixture/bare");
    assert_eq!(failed["type"], "run.failed");
    assert_eq!(failed["run_id"], started["run_id"]);
    let reason = "this operation must be run in a work tree";
    assert!(failed["error"].as_str().unwrap().contains(reason));
    assert_eq!(failed["stats"]["attempts"], 0);
    let snapshot = StateDb::open_read_only(child.root().join("state.db")).unwrap();
    let rows: i64 = snapshot
        .state()
        .connection()
        .query_row("SELECT count(*) FROM runs", [], |row| row.get(0))
        .unwrap();
    assert_eq!(rows, 1);
    let run_id = started["run_id"].as_str().unwrap();
    let run = snapshot.state().get_run(run_id).unwrap().unwrap();
    assert_eq!(run.repo, "fixture/bare");
    assert_eq!(run.status, "failed");
    assert!(matches!(endpoint.accept(), Err(e) if e.kind() == std::io::ErrorKind::WouldBlock));

    let id = Regex::new(r#"("run_id":")[0-9a-f-]{36}"#).unwrap();
    let ts = Regex::new(r#"("ts":")[^"\n]+"#).unwrap();
    let local_key = Regex::new(r"local/[0-9a-f]{12}").unwrap();
    let normalize = |raw: &[u8]| {
        let text = std::str::from_utf8(raw)
            .unwrap()
            .replace(fixture.root().to_str().unwrap(), "<sandbox>");
        let text = id.replace_all(&text, "${1}<uuid>");
        let text = ts.replace_all(&text, "${1}<timestamp>");
        local_key
            .replace_all(&text, "local/<path-hash>")
            .into_owned()
    };
    let unborn = fixture.root().join("unborn");
    fs::create_dir(&unborn).unwrap();
    setup(&["-c", "git init -q --template="], &unborn);
    let outside = fixture.root().join("outside");
    fs::create_dir(&outside).unwrap();
    let mut empty = false;
    for expected in cases {
        let mut args = vec![OsStr::new("--config"), config.as_os_str()];
        args.extend(expected.args.iter().map(OsStr::new));
        if expected.name.starts_with("empty_") {
            if !empty {
                setup(&["-c", "git reset --hard HEAD"], &fixture.repo);
                empty = true;
            }
            args.extend([OsStr::new("--output-format"), OsStr::new("stream-json")]);
        }
        let cwd = match expected.name.as_str() {
            "not_repo" => &outside,
            "unborn_scan" => &unborn,
            _ => &fixture.repo,
        };
        let mut child = fixture
            .spawn_in(
                env!("CARGO_BIN_EXE_revu"),
                &args,
                ChildLimits::default(),
                cwd,
            )
            .unwrap();
        let output = child.wait_output().unwrap();
        assert_eq!(
            output.status.code(),
            Some(expected.status),
            "{}",
            expected.name
        );
        assert_eq!(
            normalize(&output.stderr),
            expected.stderr,
            "{} stderr",
            expected.name
        );
        assert_eq!(
            normalize(&output.stdout),
            expected.stdout,
            "{} stdout",
            expected.name
        );
        assert!(!fixture.repo.join(".revu/reports").exists());
        assert!(
            endpoint
                .accept()
                .is_err_and(|error| error.kind() == std::io::ErrorKind::WouldBlock),
            "{} dispatched",
            expected.name
        );
    }
}
