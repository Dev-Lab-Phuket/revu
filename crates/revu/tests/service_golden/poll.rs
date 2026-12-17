use std::{ffi::OsStr, fs, path::Path};

use revu_core::test_support::{ChildLimits, TestContext};
use serde_json::Value;

#[test]
fn poll_offline_cursor_compare_and_swap_uses_decimal_order() {
    use revu_engine::state::{StateDb, db::service::CommandCursor};

    let db = StateDb::open(":memory:").unwrap();
    let at = "2026-01-01T00:00:00.000Z";
    let cursor = |since_id| CommandCursor {
        since: at,
        since_id,
    };
    db.initialize_command_cutoff("o/r", 3, cursor("99"), "98", at)
        .unwrap();
    db.initialize_command_cutoff("o/r", 3, cursor("101"), "100", at)
        .unwrap();
    assert!(
        db.advance_command_cursor("o/r", 3, cursor("100"), Some(cursor("99")), at)
            .unwrap()
    );
    assert!(
        !db.advance_command_cursor("o/r", 3, cursor("101"), Some(cursor("99")), at)
            .unwrap()
    );
    assert!(
        !db.advance_command_cursor("o/r", 3, cursor("99"), None, at)
            .unwrap()
    );
}

const FIXTURES: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../parity/service/poll_offline/expected"
);
const PLIST: &str = "Library/LaunchAgents/com.revu.poll.plist";

fn fixture(name: &str) -> Value {
    serde_json::from_slice(&fs::read(format!("{FIXTURES}/{name}.json")).unwrap()).unwrap()
}

fn run(name: &str, setup: &str) -> (Value, std::process::Output, TestContext) {
    let golden = fixture(name);
    let ctx = TestContext::new().unwrap();
    let script = r#"
set -eu
sandbox=$PWD
export HOME="$sandbox" REVU_SERVICE_FIXTURE="$sandbox" PATH="$sandbox/bin:/usr/bin:/bin"
mkdir -p "$sandbox/bin"
: > "$sandbox/config.toml"
mode=$1
shift
case "$mode" in
  bad-origin)
    git init -q
    printf '[[repos]]\npath = "%s"\npoll = true\n' "$sandbox" > "$sandbox/config.toml"
    cat > "$sandbox/bin/gh" <<'GH'
#!/bin/sh
printf '%s\n' "$*" >> "$REVU_SERVICE_FIXTURE/gh.calls"
printf '%s\n' maintainer
GH
    chmod 700 "$sandbox/bin/gh" ;;
  launchd-*)
    export REVU_LAUNCHD_FAIL=${mode#launchd-}
    cat > "$sandbox/bin/launchctl" <<'CTL'
#!/bin/sh
printf '%s\n' "$*" >> "$REVU_SERVICE_FIXTURE/launchctl.calls"
if [ "$1" = bootout ]; then exit 3; fi
if [ "$1" = "$REVU_LAUNCHD_FAIL" ]; then printf '%s\n' "$1 failed" >&2; exit 4; fi
CTL
    chmod 700 "$sandbox/bin/launchctl" ;;
esac
revu=$1
shift
exec "$revu" --config "$sandbox/config.toml" "$@"
"#;
    let args: Vec<_> = [
        "-c",
        script,
        "poll-fixture",
        setup,
        env!("CARGO_BIN_EXE_revu"),
    ]
    .into_iter()
    .chain(
        golden["args"]
            .as_array()
            .unwrap()
            .iter()
            .map(|arg| arg.as_str().unwrap()),
    )
    .map(OsStr::new)
    .collect();
    let mut child = ctx
        .spawn_in("/bin/sh", &args, ChildLimits::default(), &ctx.repo)
        .unwrap();
    let result = child.wait_output().unwrap();
    drop(child);
    let normalized = |bytes: &[u8]| {
        String::from_utf8_lossy(bytes).replace(ctx.repo.to_str().unwrap(), "<sandbox>")
    };
    assert_eq!(
        result.status.code().map(i64::from),
        golden["status"].as_i64(),
        "{name}: {}",
        normalized(&result.stderr)
    );
    assert_eq!(
        normalized(&result.stdout),
        golden["stdout"].as_str().unwrap(),
        "{name}"
    );
    assert_eq!(
        normalized(&result.stderr),
        golden["stderr"].as_str().unwrap(),
        "{name}"
    );
    assert_eq!(
        fs::read(ctx.repo.join("gh.calls"))
            .ok()
            .map(|bytes| normalized(&bytes))
            .as_deref(),
        golden["artifacts"]["gh.calls"].as_str()
    );
    (golden, result, ctx)
}

#[test]
fn poll_offline_cli_modes_and_inventory_diagnostic() {
    for (case, setup) in [
        ("empty_once", "none"),
        ("modes_conflict", "none"),
        ("invalid_model_precedes_conflict", "none"),
        ("bad_origin", "bad-origin"),
    ] {
        run(&format!("poll_offline_{case}"), setup);
    }
}

#[test]
fn poll_offline_launchd_artifacts_and_failure_order() {
    for (case, failure, exists) in [
        ("install", "none", true),
        ("uninstall", "none", false),
        ("bootstrap_fails", "bootstrap", true),
        ("kickstart_fails", "kickstart", true),
    ] {
        let name = format!("poll_offline_launchd_{case}");
        let (golden, _, ctx) = run(&name, &format!("launchd-{failure}"));
        let log = fs::read_to_string(ctx.repo.join("launchctl.calls"))
            .unwrap()
            .replace(ctx.repo.to_str().unwrap(), "<sandbox>");
        let normalize_uid = |text: &str| {
            regex::Regex::new(r"gui/[0-9]+")
                .unwrap()
                .replace_all(text, "gui/<uid>")
                .into_owned()
        };
        assert_eq!(
            normalize_uid(&log),
            normalize_uid(golden["artifacts"]["launchctl.calls"].as_str().unwrap()),
            "{name}"
        );
        let plist = ctx.repo.join(PLIST);
        assert_eq!(plist.exists(), exists, "{name}");
        if exists {
            let body = fs::read_to_string(plist)
                .unwrap()
                .replace(ctx.repo.to_str().unwrap(), "<sandbox>");
            let expected = golden["artifacts"][PLIST].as_str().unwrap();
            let replace_first_arg = |text: &str| {
                text.lines()
                    .enumerate()
                    .map(|(index, line)| {
                        if index == 7 {
                            "    <string><runtime></string>"
                        } else {
                            line
                        }
                    })
                    .collect::<Vec<_>>()
                    .join("\n")
            };
            let executable = Path::new(env!("CARGO_BIN_EXE_revu"))
                .canonicalize()
                .unwrap();
            assert_eq!(
                body.lines().nth(7).unwrap(),
                format!("    <string>{}</string>", executable.display())
            );
            assert_eq!(
                replace_first_arg(&body),
                replace_first_arg(expected),
                "{name}"
            );
        }
    }
}

#[test]
fn poll_offline_runs_due_scan_once_and_releases_lease() {
    use crate::golden_harness::local::{CONFIG, Fake, SETUP};
    use revu_engine::state::StateDb;
    use std::time::Duration;

    let ctx = TestContext::new().unwrap();
    let output = ctx
        .spawn_in(
            "/bin/sh",
            &[OsStr::new("-c"), OsStr::new(SETUP)],
            ChildLimits {
                timeout: Duration::from_secs(30),
                ..ChildLimits::default()
            },
            &ctx.repo,
        )
        .unwrap()
        .output()
        .unwrap();
    assert!(output.status.success());
    let fake = Fake::start().unwrap();
    let config = ctx.repo.join("fixture.toml");
    fs::write(
        &config,
        format!(
            "{}\n[[repos]]\npath = {}\npoll = false\nscan = true\nscan_interval_minutes = 60\n",
            CONFIG.replace("@ENDPOINT@", &format!("http://127.0.0.1:{}/v1", fake.port)),
            serde_json::json!(ctx.repo)
        ),
    )
    .unwrap();
    let run = || {
        let args = [
            OsStr::new("-c"),
            OsStr::new("export REVU_STATE_PATH=$1; shift; exec \"$@\""),
            OsStr::new("poll-fixture"),
            ctx.state.as_os_str(),
            OsStr::new(env!("CARGO_BIN_EXE_revu")),
            OsStr::new("--config"),
            config.as_os_str(),
            OsStr::new("poll"),
            OsStr::new("--once"),
        ];
        ctx.spawn_in(
            "/bin/sh",
            &args,
            ChildLimits {
                timeout: Duration::from_secs(30),
                ..ChildLimits::default()
            },
            &ctx.repo,
        )
        .unwrap()
        .output()
        .unwrap()
    };
    let db = StateDb::open(&ctx.state).unwrap();
    let counts = || {
        db.connection().query_row("SELECT (SELECT count(*) FROM runs WHERE mode='scan' AND status='completed'), (SELECT count(*) FROM scan_leases)", [], |r| Ok((r.get::<_, u32>(0)?, r.get::<_, u32>(1)?))).unwrap()
    };
    let first = run();
    assert!(
        first.status.success(),
        "{}",
        String::from_utf8_lossy(&first.stderr)
    );
    assert_eq!(
        counts(),
        (1, 0),
        "{}",
        String::from_utf8_lossy(&first.stderr)
    );
    let second = run();
    assert!(
        second.status.success(),
        "{}",
        String::from_utf8_lossy(&second.stderr)
    );
    assert!(second.stdout.is_empty());
    assert!(second.stderr.is_empty());
    assert_eq!(counts(), (1, 0));
    assert!(fake.finish().unwrap() > 0);
}

#[test]
fn poll_offline_scheduler_and_watermark_decisions() {
    use chrono::{TimeZone, Utc};
    use revu_engine::cli::poll::{COMMENT_LIMIT, Cursor, scan_due};

    let reference = Utc.with_ymd_and_hms(2025, 1, 1, 0, 10, 0).unwrap();
    assert!(scan_due(Some("2025-01-01T00:00:00.000Z"), reference, 10).unwrap());
    assert!(!scan_due(Some("2025-01-01T00:00:00.001Z"), reference, 10).unwrap());
    assert_eq!(
        scan_due(Some("invalid"), reference, 10),
        Err("invalid scan run timestamp")
    );
    let a = Cursor::parse("2025-01-01T00:00:00Z", "9").unwrap();
    let b = Cursor::parse("2024-12-31T19:00:00-05:00", "010").unwrap();
    assert!(a < b);
    assert_eq!(b.id, "10");
    assert_eq!(COMMENT_LIMIT, 100);
}

#[test]
fn poll_offline_repeat_waits_after_work_and_stops_on_cancellation() {
    use revu_engine::cli::poll::repeat_with_sleep;
    use std::{cell::Cell, future, time::Duration};
    use tokio_util::sync::CancellationToken;

    let runtime = tokio::runtime::Builder::new_current_thread()
        .build()
        .unwrap();
    runtime.block_on(async {
        let cancel = CancellationToken::new();
        let passes = Cell::new(0);
        let waits = Cell::new(0);
        repeat_with_sleep(
            &cancel,
            async || {
                assert_eq!(passes.get(), waits.get());
                passes.set(passes.get() + 1);
                if passes.get() == 2 {
                    cancel.cancel();
                }
            },
            |duration| {
                assert_eq!(duration, Duration::from_secs(600));
                assert_eq!(passes.get(), 1);
                waits.set(waits.get() + 1);
                future::ready(())
            },
        )
        .await;
        assert_eq!((passes.get(), waits.get()), (2, 1));

        let cancel = CancellationToken::new();
        let passes = Cell::new(0);
        repeat_with_sleep(
            &cancel,
            async || passes.set(passes.get() + 1),
            |duration| {
                assert_eq!(duration, Duration::from_secs(600));
                cancel.cancel();
                future::pending()
            },
        )
        .await;
        assert_eq!(passes.get(), 1);
    });
}
