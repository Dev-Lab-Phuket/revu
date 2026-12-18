#[path = "support/codex_fixture.rs"]
mod fixture;

use std::{os::unix::fs::symlink, time::Duration};

use revu_engine::state::subscription::{Error, SubscriptionCoordinator};
use tokio_util::sync::CancellationToken;

#[tokio::test]
async fn codex_admission_alias_capacity_and_cancelled_waiter() {
    let fixture = fixture::CodexFixture::new().unwrap();
    let alias = fixture.context.root().join("alias");
    symlink(fixture.auth_file.parent().unwrap(), &alias).unwrap();
    let actual = SubscriptionCoordinator::new(&fixture.auth_file, 1).unwrap();
    let peer = SubscriptionCoordinator::new(&alias.join("openai-codex.json"), 1).unwrap();
    let resized = SubscriptionCoordinator::new(&fixture.auth_file, 2).unwrap();
    assert_eq!(actual.gate_path(), peer.gate_path());
    let cancel = CancellationToken::new();
    let executor = std::thread::current().id();
    let held = actual
        .admit_with_clock(Duration::ZERO, &cancel, move || {
            assert_ne!(std::thread::current().id(), executor);
            revu_engine::state::subscription::unix_ms()
        })
        .await
        .unwrap();
    assert!(matches!(
        peer.admit(Duration::ZERO, &cancel).await,
        Err(Error::Busy)
    ));
    assert!(matches!(
        resized.admit(Duration::ZERO, &cancel).await,
        Err(Error::ActiveCapacity)
    ));
    let waiter = CancellationToken::new();
    let (result, ()) = tokio::join!(peer.admit(Duration::from_secs(2), &waiter), async {
        tokio::time::sleep(Duration::from_millis(40)).await;
        waiter.cancel();
    });
    assert!(matches!(result, Err(Error::Aborted)));
    assert!(matches!(
        peer.admit(Duration::from_millis(30), &cancel).await,
        Err(Error::Busy)
    ));
    held.release().unwrap();
    let first = resized.admit(Duration::ZERO, &cancel).await.unwrap();
    let second = resized.admit(Duration::ZERO, &cancel).await.unwrap();
    assert!(matches!(
        resized.admit(Duration::ZERO, &cancel).await,
        Err(Error::Busy)
    ));
    first.release().unwrap();
    second.release().unwrap();
    assert!(actual.slot_path(1).unwrap().exists());
}
