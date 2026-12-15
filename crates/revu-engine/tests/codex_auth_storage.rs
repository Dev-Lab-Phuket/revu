#[path = "support/codex_fixture.rs"]
mod fixture;

use revu_engine::runner::{
    codex_auth::{CodexStatus, logout, status},
    codex_auth_lock::{CodexAuthMutation, LockError},
    codex_credentials::{
        CodexCredentialStore, CodexCredentials, CodexExecutionContext, CredentialError,
        PersistenceStep,
    },
};
use std::{
    fs,
    io::BufRead,
    os::unix::fs::{MetadataExt, PermissionsExt, symlink},
    path::Path,
    time::Duration,
};
use tokio::time::Instant;
use tokio_util::sync::CancellationToken;

fn seed() -> CodexCredentials {
    CodexCredentials {
        access: "fixture-access".into(),
        refresh: "fixture-refresh".into(),
        expires: 1_800_000.0,
        account_id: Some("ab".into()),
    }
}
fn store(path: &Path, home: &Path) -> CodexCredentialStore {
    CodexCredentialStore::new(path, home, &[], CodexExecutionContext::OwnerLocal).unwrap()
}
async fn write(store: &CodexCredentialStore, value: &CodexCredentials) -> Result<(), LockError> {
    let lock = CodexAuthMutation::acquire(
        store,
        Instant::now() + Duration::from_secs(2),
        &CancellationToken::new(),
    )
    .await?;
    let result = lock.write(value).map_err(LockError::from);
    lock.finish(result).await
}

#[tokio::test]
async fn codex_auth_private_store_fails_closed_but_corrupt_record_can_be_replaced_or_removed() {
    let f = fixture::CodexFixture::new().unwrap();
    let home = &f.context.home;
    let store = store(&f.auth_file, home);
    assert!(matches!(
        CodexCredentialStore::new(&f.auth_file, home, &[], CodexExecutionContext::Hosted),
        Err(CredentialError::Context)
    ));
    assert!(matches!(
        CodexCredentialStore::new(
            &home.join(".config/revu/auth/other.json"),
            home,
            &[],
            CodexExecutionContext::OwnerLocal
        ),
        Err(CredentialError::Reserved)
    ));
    assert_eq!(status(&store).unwrap(), CodexStatus::SignedOut);
    f.seed_credentials(b"secret malformed content").unwrap();
    assert_eq!(status(&store), Err(CredentialError::Corrupt));
    write(&store, &seed()).await.unwrap();
    let text = status(&store).unwrap().text(1_800_000);
    assert_eq!(
        text,
        "openai-codex: logged in; expiry 1970-01-01T00:30:00.000Z (expired); permissions owned 0700 directory / 0600 file"
    );
    assert_eq!(fs::metadata(store.path()).unwrap().mode() & 0o7777, 0o600);
    assert_eq!(
        fs::metadata(store.path().parent().unwrap()).unwrap().mode() & 0o7777,
        0o700
    );
    fs::write(store.path(), vec![b'x'; 16_385]).unwrap();
    assert_eq!(status(&store), Err(CredentialError::Oversized));
    let cancel = CancellationToken::new();
    for _ in 0..2 {
        logout(&store, Instant::now() + Duration::from_secs(2), &cancel)
            .await
            .unwrap();
    }
    assert_eq!(status(&store).unwrap(), CodexStatus::SignedOut);
    let target = home.join("unlink-target");
    fs::write(&target, "do not touch").unwrap();
    fs::set_permissions(&target, fs::Permissions::from_mode(0o600)).unwrap();
    symlink(&target, store.path()).unwrap();
    assert!(
        logout(&store, Instant::now() + Duration::from_secs(2), &cancel)
            .await
            .is_err()
    );
    fs::remove_file(store.path()).unwrap();
    fs::hard_link(&target, store.path()).unwrap();
    assert!(write(&store, &seed()).await.is_err());
    fs::remove_file(store.path()).unwrap();
    fs::create_dir(store.path()).unwrap();
    assert!(status(&store).is_err());
    assert_eq!(fs::read_to_string(target).unwrap(), "do not touch");
}

#[tokio::test]
async fn codex_auth_failures_before_rename_preserve_old_record_and_after_mutation_report_uncertain_durability()
 {
    let f = fixture::CodexFixture::new().unwrap();
    let store = store(&f.auth_file, &f.context.home);
    write(&store, &seed()).await.unwrap();
    let next = CodexCredentials {
        access: "fixture-next".into(),
        ..seed()
    };
    let old = fs::read(store.path()).unwrap();
    for fail in [
        PersistenceStep::Write,
        PersistenceStep::FileSync,
        PersistenceStep::Rename,
    ] {
        let inject: fn(PersistenceStep) -> bool = match fail {
            PersistenceStep::Write => |s| s == PersistenceStep::Write,
            PersistenceStep::FileSync => |s| s == PersistenceStep::FileSync,
            _ => |s| s == PersistenceStep::Rename,
        };
        let broken = store.clone().with_fault(inject);
        assert!(matches!(
            write(&broken, &next).await,
            Err(LockError::Credentials(CredentialError::Persist))
        ));
        assert_eq!(fs::read(store.path()).unwrap(), old);
        assert!(
            fs::read_dir(store.path().parent().unwrap())
                .unwrap()
                .all(|p| !p
                    .unwrap()
                    .file_name()
                    .to_string_lossy()
                    .starts_with(".codex-tmp-"))
        );
    }
    let broken = store
        .clone()
        .with_fault(|s| s == PersistenceStep::DirectorySync);
    assert!(matches!(
        write(&broken, &next).await,
        Err(LockError::Credentials(CredentialError::Persist))
    ));
    assert_eq!(
        store.snapshot().unwrap().unwrap().credentials.access,
        next.access
    );
    let lock = CodexAuthMutation::acquire(
        &broken,
        Instant::now() + Duration::from_secs(2),
        &CancellationToken::new(),
    )
    .await
    .unwrap();
    assert_eq!(lock.logout(), Err(CredentialError::Logout));
    assert!(matches!(
        CodexAuthMutation::acquire(
            &store,
            Instant::now() + Duration::from_millis(30),
            &CancellationToken::new()
        )
        .await,
        Err(LockError::Busy)
    ));
    lock.finish::<_, LockError>(Ok(())).await.unwrap();
    assert_eq!(status(&store).unwrap(), CodexStatus::SignedOut);
    write(&store, &seed()).await.unwrap();
}

#[tokio::test]
#[ignore = "explicit parity/codex/auth/run.py subprocess driver only"]
async fn auth_mixed_runtime_child() {
    let root = std::env::current_dir().unwrap();
    assert!(
        root.file_name()
            .unwrap()
            .to_string_lossy()
            .starts_with(".revu-test-mixed-")
    );
    let home = root.join("fixture-home");
    let store = store(&home.join("auth-owner/openai-codex.json"), &home);
    let action = std::env::var("REVU_MIXED_ACTION").unwrap();
    match action.as_str() {
        "mutation-init" => {
            write(&store, &seed()).await.unwrap();
            println!("mixed: seeded");
        }
        "read" => {
            let value = store.snapshot().unwrap().unwrap().credentials;
            assert!(
                value.access == "fixture-access"
                    && value.refresh == "fixture-refresh"
                    && value.expires == 1_800_000.0
                    && value.account_id.as_deref() == Some("ab")
            );
            println!("mixed: read");
        }
        "mutation-hold" | "mutation-probe" => {
            let timeout = if action == "mutation-probe" {
                100
            } else {
                2_000
            };
            match CodexAuthMutation::acquire(
                &store,
                Instant::now() + Duration::from_millis(timeout),
                &CancellationToken::new(),
            )
            .await
            {
                Ok(lock) => {
                    if action == "mutation-hold" {
                        println!("mixed: holding");
                        assert_eq!(
                            std::io::stdin().lock().lines().next().unwrap().unwrap(),
                            "release"
                        );
                    } else {
                        println!("mixed: admitted");
                    }
                    lock.finish::<_, LockError>(Ok(())).await.unwrap();
                }
                Err(LockError::Busy) if action == "mutation-probe" => println!("mixed: busy"),
                _ => panic!("mutation fixture failed"),
            }
        }
        "refresh" => {
            let port: u16 = std::env::var("REVU_MIXED_NOW").unwrap().parse().unwrap();
            let http = revu_engine::runner::http::HttpClient::with_codex_fixture_origin(&format!(
                "http://127.0.0.1:{port}"
            ))
            .unwrap();
            let task = revu_engine::runner::codex_refresh::CodexAuthTask::new(
                store,
                std::sync::Arc::new(http),
            )
            .with_clock(|| 1_700_000);
            println!("mixed: started");
            let snapshot = task
                .acquire(
                    Instant::now() + Duration::from_secs(6),
                    &CancellationToken::new(),
                )
                .await
                .unwrap();
            assert!(snapshot.credentials.refresh == "fixture-rotated");
            println!("mixed: acquired");
        }
        _ => panic!("unexpected fixture action"),
    }
}
