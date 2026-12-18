use std::{ffi::OsStr, fs};

use revu_core::test_support::{ChildLimits, TestContext};
use revu_engine::state::StateDb;
use serde_json::Value;

use super::local::{CONFIG, SETUP};

pub fn diagnostics() -> anyhow::Result<()> {
    let ctx = TestContext::new()?;
    let output = ctx
        .spawn_in(
            "/bin/sh",
            &[OsStr::new("-c"), OsStr::new(SETUP)],
            ChildLimits::default(),
            &ctx.repo,
        )?
        .output()?;
    anyhow::ensure!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let fake = std::net::TcpListener::bind("127.0.0.1:0")?;
    fake.set_nonblocking(true)?;
    let config = ctx.root().join("fixture.toml");
    fs::write(
        &config,
        CONFIG.replace("@ENDPOINT@", &format!("http://{}/v1", fake.local_addr()?)),
    )?;
    let repo = "fixture/local-review";
    let state = StateDb::open(&ctx.state)?;
    let head = String::from_utf8(ctx.git(&["rev-parse", "HEAD"])?.stdout)?;
    let now = chrono::DateTime::<chrono::Utc>::from(std::time::SystemTime::now()).to_rfc3339();
    assert!(state.acquire_scan_lease(repo, "fixture-owner", head.trim(), &now, 86_400_000)?);
    let runs = || {
        state
            .connection()
            .query_row("SELECT count(*) FROM runs", [], |row| row.get::<_, i64>(0))
    };
    let before = runs()?;
    let expected: Value =
        serde_json::from_str(include_str!("../golden/local_scan/diagnostics.json"))?;
    for (name, path) in [
        ("required_state", OsStr::new("invalid-relative-path")),
        ("lease_contention", ctx.state.as_os_str()),
    ] {
        let command = [
            OsStr::new("-c"),
            OsStr::new(r#"export REVU_STATE_PATH="$1"; shift; exec "$@""#),
            OsStr::new("local-scan-golden"),
            path,
            OsStr::new(env!("CARGO_BIN_EXE_revu")),
            OsStr::new("--config"),
            config.as_os_str(),
            OsStr::new("scan"),
            OsStr::new("--persist"),
        ];
        let output = ctx
            .spawn_in("/bin/sh", &command, ChildLimits::default(), &ctx.repo)?
            .output()?;
        super::compare_status(
            expected[name]["status"].as_i64().unwrap() as i32,
            output.status.code(),
        )?;
        super::compare(
            "stdout",
            expected[name]["stdout"].as_str().unwrap().as_bytes(),
            &output.stdout,
        )?;
        super::compare(
            "stderr",
            expected[name]["stderr"].as_str().unwrap().as_bytes(),
            &output.stderr,
        )?;
        assert!(
            fake.accept()
                .is_err_and(|error| error.kind() == std::io::ErrorKind::WouldBlock)
        );
    }
    assert!(state.has_scan_lease(repo, "fixture-owner", head.trim())?);
    assert_eq!(before, runs()?);
    Ok(())
}
