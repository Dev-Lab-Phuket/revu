// Invoked explicitly by the local mixed-runtime driver, not by Cargo acceptance.
use std::{
    io::{self, Write},
    path::Path,
    time::Duration,
};

use revu_engine::state::subscription::{Classification, Error, SubscriptionCoordinator, unix_ms};
use rusqlite::Connection;
use tokio_util::sync::CancellationToken;

#[tokio::test]
#[ignore = "offline mixed-runtime subprocess entry point"]
async fn mixed_runtime_coordinator_child() {
    let root = std::env::current_dir().unwrap();
    assert!(
        root.file_name()
            .unwrap()
            .to_string_lossy()
            .starts_with(".revu-test-mixed-")
    );
    let auth = root.join("fixture-home/auth-owner/openai-codex.json");
    let command = std::env::var("REVU_MIXED_ACTION").unwrap();
    let cancel = CancellationToken::new();
    let coordinator = SubscriptionCoordinator::new(&auth, 1).unwrap();
    let output = |message: &str| {
        println!("mixed: {message}");
        io::stdout().flush().unwrap();
    };
    match command.as_str() {
        "inspect" => {
            let now = std::env::var("REVU_MIXED_NOW")
                .ok()
                .map_or_else(unix_ms, |s| s.parse().unwrap());
            let cooldown = coordinator
                .cooldown(now, Duration::ZERO, &cancel)
                .await
                .unwrap();
            match cooldown {
                Some(value) => output(&format!(
                    "{} {}",
                    value.classification.as_str(),
                    value.resets_at
                )),
                None => output("clear"),
            }
        }
        "probe" => match coordinator.admit(Duration::ZERO, &cancel).await {
            Err(Error::Busy) => output("busy"),
            Err(Error::Deferred(value)) => output(&format!(
                "deferred {} {}",
                value.classification.as_str(),
                value.resets_at
            )),
            Ok(lease) => {
                lease.release().unwrap();
                output("admitted");
            }
            Err(error) => panic!("{error}"),
        },
        "hold" | "publish" | "failed-publication" => {
            let mut lease = coordinator
                .admit(Duration::from_secs(2), &cancel)
                .await
                .unwrap();
            if command == "hold" {
                output("holding");
                let mut release = String::new();
                io::stdin().read_line(&mut release).unwrap();
                assert_eq!(release.trim(), "release");
            } else {
                let blocker = (command == "failed-publication").then(|| {
                    let db = Connection::open(coordinator.gate_path()).unwrap();
                    db.execute_batch("BEGIN IMMEDIATE").unwrap();
                    db
                });
                let now = unix_ms();
                let reset = now + 60_000;
                let published = lease
                    .observe_exhaustion(
                        Classification::Known,
                        Some(reset),
                        now,
                        Duration::ZERO,
                        &cancel,
                    )
                    .await;
                if blocker.is_some() {
                    assert_eq!(published, Err(Error::Busy));
                    output(&format!("pending {reset}"));
                    let mut release = String::new();
                    io::stdin().read_line(&mut release).unwrap();
                    if release.trim() == "crash" {
                        std::process::exit(7);
                    }
                } else {
                    assert_eq!(published.unwrap().resets_at, reset);
                    output(&format!("known {reset}"));
                }
            }
            lease.release().unwrap();
        }
        "mutation-probe" => {
            let db = Connection::open(auth.with_file_name("openai-codex.json.lock")).unwrap();
            db.busy_timeout(Duration::ZERO).unwrap();
            match db.execute_batch("BEGIN IMMEDIATE") {
                Ok(()) => {
                    db.execute_batch("COMMIT").unwrap();
                    output("admitted");
                }
                Err(error)
                    if error.sqlite_error_code() == Some(rusqlite::ErrorCode::DatabaseBusy) =>
                {
                    output("busy");
                }
                Err(error) => panic!("unexpected mutation lock error: {error}"),
            }
        }
        "mutation-hold" => {
            // Native lock interoperability only; the credential lane owns actual mutation.
            let path = auth.with_file_name("openai-codex.json.lock");
            assert!(Path::new(&path).is_file());
            let db = Connection::open(path).unwrap();
            db.execute_batch("BEGIN IMMEDIATE").unwrap();
            output("holding");
            let mut release = String::new();
            io::stdin().read_line(&mut release).unwrap();
            assert_eq!(release.trim(), "release");
            db.execute_batch("COMMIT").unwrap();
        }
        _ => panic!("unknown mixed fixture action"),
    }
}
