use super::*;
use crate::hosted::{
    admission::{AuthorizedRepo, OperatorConfig, tests::config_fixture},
    contracts::ReviewRequest,
};
use rusqlite::{Connection, OpenFlags, params};
use serde_json::json;
#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;
use std::{
    path::{Path, PathBuf},
    sync::Mutex,
};

fn identity() -> PrIdentity {
    PrIdentity {
        installation_id: 1,
        repository_id: 2,
        pr: 3,
        base: "a".repeat(40),
        head: "b".repeat(40),
        changed_files: 1,
    }
}

fn fixture() -> (tempfile::TempDir, PathBuf) {
    let dir = tempfile::tempdir().unwrap();
    #[cfg(unix)]
    std::fs::set_permissions(dir.path(), std::fs::Permissions::from_mode(0o700)).unwrap();
    let path = dir.path().canonicalize().unwrap();
    (dir, path)
}

fn account(state: &mut HostedState, run: &RunIdentity) {
    state.reserve(run, 10, 20, 100).unwrap();
    state.reconcile(run, Some(2)).unwrap();
}

const BODY: &str = "Hosted Revu review\n\nNo verified findings.\n";

async fn publish_with_time_remaining(
    api: &Fake<'_>,
    state: &mut HostedState,
    run: &RunIdentity,
    body: &str,
    cancel: &CancellationToken,
) -> HostedResult<PublicationReceipt> {
    let deadline = Instant::now() + std::time::Duration::from_secs(60);
    publish_once(api, state, run, body, cancel, deadline).await
}

struct Fake<'a> {
    state_dir: &'a Path,
    run: &'a RunIdentity,
    authorized: bool,
    installed: bool,
    snapshot: PrIdentity,
    response: HostedResult<Value>,
    history: Mutex<Vec<&'static str>>,
    cancel_on_dispatch: Option<CancellationToken>,
    cancel_on_reauthorize: Option<CancellationToken>,
    policy: Option<(&'a OperatorConfig, &'a AuthorizedRepo)>,
    on_snapshot: Option<Box<dyn Fn() + Send + Sync + 'a>>,
}

impl<'a> Fake<'a> {
    fn new(state_dir: &'a Path, run: &'a RunIdentity) -> Self {
        Self {
            state_dir,
            run,
            authorized: true,
            installed: true,
            snapshot: identity(),
            response: Ok(json!({"id": 12, "state": "COMMENTED", "commit_id": identity().head})),
            history: Mutex::new(vec![]),
            cancel_on_dispatch: None,
            cancel_on_reauthorize: None,
            policy: None,
            on_snapshot: None,
        }
    }

    fn assert_history(&self, expected: &[&str]) {
        assert_eq!(&*self.history.lock().unwrap(), expected);
    }

    fn assert_committed_intent(&self) {
        // Observe the intent from a separate connection to the ledger.
        let db = Connection::open_with_flags(
            self.state_dir.join("hosted.sqlite3"),
            OpenFlags::SQLITE_OPEN_READ_ONLY,
        )
        .unwrap();
        let pending: bool = db
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM publication \
                 WHERE repository_id = ?1 AND pr = ?2 AND head = ?3 \
                 AND run_id = ?4 AND review_id IS NULL)",
                params![
                    self.run.repository_id,
                    self.run.pr,
                    self.run.head,
                    self.run.run_id
                ],
                |row| row.get(0),
            )
            .unwrap();
        assert!(pending, "matching unconfirmed intent must be committed");
    }
}

impl GitHubApi for Fake<'_> {
    fn request(&self, request: GitHubRequest) -> BoxFuture<'_, HostedResult<Value>> {
        Box::pin(async move {
            let GitHubRequest::CreateReview { number, head, body } = request else {
                panic!("not one review write")
            };
            assert_eq!(number, self.snapshot.pr);
            assert_eq!(head, self.snapshot.head);
            assert_eq!(body, BODY);
            self.assert_committed_intent();

            self.history.lock().unwrap().push("write");
            if let Some(cancel) = &self.cancel_on_dispatch {
                cancel.cancel();
                std::future::pending::<()>().await;
            }
            self.response
                .as_ref()
                .map(Clone::clone)
                .map_err(|err| HostedError(err.0))
        })
    }
}

impl PublicationApi for Fake<'_> {
    fn authorized(&self) -> bool {
        self.authorized
    }

    fn reauthorize(&self) -> HostedResult<()> {
        self.assert_committed_intent();
        self.history.lock().unwrap().push("reauthorize");
        if let Some(cancel) = &self.cancel_on_reauthorize {
            cancel.cancel();
        }
        if let Some((config, repo)) = self.policy {
            config.reauthorize_publication(repo)?;
        }
        Ok(())
    }

    fn recheck(&self) -> BoxFuture<'_, HostedResult<()>> {
        Box::pin(async {
            self.history.lock().unwrap().push("installation");
            self.installed
                .then_some(())
                .ok_or(HostedError("fixture installation revoked"))
        })
    }

    fn current(&self, pr: u64) -> BoxFuture<'_, HostedResult<PrIdentity>> {
        Box::pin(async move {
            self.history.lock().unwrap().push("snapshot");
            assert_eq!(pr, self.snapshot.pr);
            if let Some(change) = &self.on_snapshot {
                change();
            }
            Ok(self.snapshot.clone())
        })
    }
}

#[tokio::test]
async fn refreshes_then_posts_once_and_persists_matching_receipt() {
    let (_dir, path) = fixture();
    let mut state = HostedState::open(&path).unwrap();
    let run = identity().new_run();
    let api = Fake::new(&path, &run);
    let cancel = CancellationToken::new();
    account(&mut state, &run);
    let receipt = publish_with_time_remaining(&api, &mut state, &run, BODY, &cancel)
        .await
        .unwrap();
    assert_eq!(
        receipt,
        PublicationReceipt {
            review_id: 12,
            head: run.head.clone()
        }
    );
    api.assert_history(&["installation", "snapshot", "reauthorize", "write"]);
    drop(state);
    let mut state = HostedState::open(&path).unwrap();
    let replay = Fake::new(&path, &run);
    assert!(
        publish_with_time_remaining(&replay, &mut state, &run, BODY, &cancel)
            .await
            .is_err()
    );
    replay.assert_history(&["installation", "snapshot"]);

    // A confirmed receipt is not an uncertain intent for a subsequent head.
    let snapshot = PrIdentity {
        head: "c".repeat(40),
        ..identity()
    };
    let next_run = snapshot.new_run();
    let next = Fake {
        response: Ok(json!({"id": 13, "state": "COMMENTED", "commit_id": snapshot.head})),
        snapshot,
        ..Fake::new(&path, &next_run)
    };
    account(&mut state, &next_run);
    assert_eq!(
        publish_with_time_remaining(&next, &mut state, &next_run, BODY, &cancel)
            .await
            .unwrap()
            .review_id,
        13
    );
}

#[tokio::test]
async fn no_write_without_authorization_fresh_identity_accounting_or_on_precancel() {
    let (_dir, path) = fixture();
    let mut state = HostedState::open(&path).unwrap();
    let run = identity().new_run();
    let cancel = CancellationToken::new();
    let api = Fake::new(&path, &run);
    assert!(
        publish_with_time_remaining(&api, &mut state, &run, BODY, &cancel)
            .await
            .is_err()
    );
    api.assert_history(&["installation", "snapshot"]);
    account(&mut state, &run);
    for (api, expected) in [
        (
            Fake {
                authorized: false,
                ..Fake::new(&path, &run)
            },
            &[][..],
        ),
        (
            Fake {
                installed: false,
                ..Fake::new(&path, &run)
            },
            &["installation"][..],
        ),
        (
            Fake {
                snapshot: PrIdentity {
                    head: "c".repeat(40),
                    ..identity()
                },
                ..Fake::new(&path, &run)
            },
            &["installation", "snapshot"][..],
        ),
        (
            Fake {
                snapshot: PrIdentity {
                    base: "d".repeat(40),
                    ..identity()
                },
                ..Fake::new(&path, &run)
            },
            &["installation", "snapshot"][..],
        ),
        (
            Fake {
                snapshot: PrIdentity {
                    repository_id: 4,
                    ..identity()
                },
                ..Fake::new(&path, &run)
            },
            &["installation", "snapshot"][..],
        ),
        (
            Fake {
                snapshot: PrIdentity {
                    installation_id: 4,
                    ..identity()
                },
                ..Fake::new(&path, &run)
            },
            &["installation", "snapshot"][..],
        ),
    ] {
        assert!(
            publish_with_time_remaining(&api, &mut state, &run, BODY, &cancel)
                .await
                .is_err()
        );
        api.assert_history(expected);
    }
    let api = Fake::new(&path, &run);
    for body in ["", "bad\r\n", &"x".repeat(MAX_COMMENT_BYTES + 1)] {
        assert!(
            publish_with_time_remaining(&api, &mut state, &run, body, &cancel)
                .await
                .is_err()
        );
    }
    cancel.cancel();
    assert!(
        publish_with_time_remaining(&api, &mut state, &run, BODY, &cancel)
            .await
            .is_err()
    );
    api.assert_history(&[]);
    // None of these pre-dispatch refusals minted an intent.
    assert!(
        publish_with_time_remaining(&api, &mut state, &run, BODY, &CancellationToken::new())
            .await
            .is_ok()
    );
}

#[tokio::test]
async fn policy_refusal_after_intent_commit_withdraws_without_dispatch() {
    let (_config_dir, config_path, settings) = config_fixture();
    let settings = format!("{settings}allow_post = true\n");
    std::fs::write(&config_path, &settings).unwrap();
    let config = OperatorConfig::load(&config_path).unwrap();
    let repo = config
        .authorize(&ReviewRequest {
            installation_id: 3,
            repository_id: 5,
            slug: "owner/repo".into(),
            pr: 7,
            post: true,
        })
        .unwrap();
    let snapshot = PrIdentity {
        installation_id: 3,
        repository_id: 5,
        pr: 7,
        ..identity()
    };
    let run = snapshot.new_run();
    let path = config.state_dir();
    let mut state = HostedState::open(path).unwrap();
    account(&mut state, &run);

    for (changed, expected) in [
        (
            Some(settings.replace("enabled = true", "enabled = false")),
            "hosted review is not enabled",
        ),
        (
            Some(settings.replacen("allow_post = true", "allow_post = false", 1)),
            "hosted publication is not authorized",
        ),
        (
            Some(settings.trim_end_matches("allow_post = true\n").to_owned()),
            "hosted publication is not authorized",
        ),
        (
            Some(settings.replace("installation_id = 3", "installation_id = 4")),
            "hosted repository is not authorized",
        ),
        (
            Some(settings.replace("repository_id = 5", "repository_id = 6")),
            "hosted repository is not authorized",
        ),
        (
            Some(settings.replace("owner/repo", "owner/other")),
            "hosted repository is not authorized",
        ),
        (
            Some(settings.replace("app_id = 9", "app_id = 10")),
            "hosted publication operator identity changed",
        ),
        (
            Some(settings.replace("app.key", "api.key")),
            "hosted publication operator identity changed",
        ),
        (
            None,
            "hosted paths must exist, be absolute and contain no symlinks",
        ),
    ] {
        let api = Fake {
            snapshot: snapshot.clone(),
            policy: Some((&config, &repo)),
            on_snapshot: Some(Box::new(|| match &changed {
                Some(contents) => std::fs::write(&config_path, contents).unwrap(),
                None => std::fs::remove_file(&config_path).unwrap(),
            })),
            ..Fake::new(path, &run)
        };
        assert_eq!(
            publish_with_time_remaining(&api, &mut state, &run, BODY, &CancellationToken::new())
                .await
                .unwrap_err()
                .0,
            expected
        );
        api.assert_history(&["installation", "snapshot", "reauthorize"]);
        state.check_publication(&run).unwrap();
    }

    // Recreate the trusted file and verify unchanged policy succeeds through
    // the same path, with the fake observing committed intent at dispatch.
    // GitHub slugs ignore case, so a case-only edit changes no authorization.
    std::fs::write(&config_path, settings.replace("owner/repo", "Owner/Repo")).unwrap();
    std::fs::set_permissions(&config_path, std::fs::Permissions::from_mode(0o600)).unwrap();
    let api = Fake {
        snapshot,
        policy: Some((&config, &repo)),
        ..Fake::new(path, &run)
    };
    publish_with_time_remaining(&api, &mut state, &run, BODY, &CancellationToken::new())
        .await
        .unwrap();
    api.assert_history(&["installation", "snapshot", "reauthorize", "write"]);
}

#[tokio::test]
async fn uncertain_write_cannot_replay_after_restart_even_at_a_new_head() {
    for response in [
        Err(HostedError("fixture timeout")),
        Ok(json!({"id": 12, "state": "COMMENTED", "commit_id": "wrong"})),
        Ok(json!({"id": 12, "state": "APPROVED", "commit_id": identity().head})),
        Ok(json!({"id": 0, "state": "COMMENTED", "commit_id": identity().head})),
    ] {
        let (_dir, path) = fixture();
        let mut state = HostedState::open(&path).unwrap();
        let run = identity().new_run();
        account(&mut state, &run);
        let api = Fake {
            response,
            ..Fake::new(&path, &run)
        };
        let cancel = CancellationToken::new();
        assert_eq!(
            publish_with_time_remaining(&api, &mut state, &run, BODY, &cancel)
                .await
                .unwrap_err()
                .0,
            UNCERTAIN.0
        );
        api.assert_history(&["installation", "snapshot", "reauthorize", "write"]);
        drop(state);
        let mut state = HostedState::open(&path).unwrap();
        let snapshot = PrIdentity {
            head: "c".repeat(40),
            ..identity()
        };
        let next_run = snapshot.new_run();
        let next = Fake {
            snapshot,
            ..Fake::new(&path, &next_run)
        };
        account(&mut state, &next_run);
        assert!(
            publish_with_time_remaining(&next, &mut state, &next_run, BODY, &cancel)
                .await
                .is_err()
        );
        next.assert_history(&["installation", "snapshot"]);
    }
}

#[tokio::test]
async fn confirmed_write_with_failed_receipt_save_stays_blocked() {
    let (_dir, path) = fixture();
    let mut state = HostedState::open(&path).unwrap();
    let run = identity().new_run();
    account(&mut state, &run);
    Connection::open(path.join("hosted.sqlite3"))
        .unwrap()
        .execute_batch(
            "CREATE TRIGGER fail_receipt BEFORE UPDATE ON publication \
             BEGIN SELECT RAISE(ABORT, 'fixture receipt failure'); END;",
        )
        .unwrap();
    let api = Fake::new(&path, &run);
    let cancel = CancellationToken::new();
    assert_eq!(
        publish_with_time_remaining(&api, &mut state, &run, BODY, &cancel)
            .await
            .unwrap_err()
            .0,
        "hosted review was published but its receipt could not be saved; do not retry"
    );
    api.assert_history(&["installation", "snapshot", "reauthorize", "write"]);
    drop(state);

    let mut state = HostedState::open(&path).unwrap();
    let snapshot = PrIdentity {
        head: "c".repeat(40),
        ..identity()
    };
    let next_run = snapshot.new_run();
    account(&mut state, &next_run);
    let next = Fake {
        snapshot,
        ..Fake::new(&path, &next_run)
    };
    assert!(
        publish_with_time_remaining(&next, &mut state, &next_run, BODY, &cancel)
            .await
            .is_err()
    );
    next.assert_history(&["installation", "snapshot"]);
}

#[tokio::test]
async fn cancellation_that_prevents_dispatch_leaves_no_intent() {
    let (_dir, path) = fixture();
    let mut state = HostedState::open(&path).unwrap();
    let run = identity().new_run();
    account(&mut state, &run);
    let cancel = CancellationToken::new();
    let api = Fake {
        cancel_on_reauthorize: Some(cancel.clone()),
        ..Fake::new(&path, &run)
    };
    assert_eq!(
        publish_with_time_remaining(&api, &mut state, &run, BODY, &cancel)
            .await
            .unwrap_err()
            .0,
        CANCELLED.0
    );
    api.assert_history(&["installation", "snapshot", "reauthorize"]);
    let retry = Fake::new(&path, &run);
    publish_with_time_remaining(&retry, &mut state, &run, BODY, &CancellationToken::new())
        .await
        .unwrap();
}

#[tokio::test]
async fn expired_deadline_with_live_token_withdraws_without_dispatch() {
    let (_dir, path) = fixture();
    let mut state = HostedState::open(&path).unwrap();
    let run = identity().new_run();
    account(&mut state, &run);
    let cancel = CancellationToken::new();
    let api = Fake::new(&path, &run);
    let expired = Instant::now() - std::time::Duration::from_secs(1);
    assert_eq!(
        publish_once(&api, &mut state, &run, BODY, &cancel, expired)
            .await
            .unwrap_err()
            .0,
        "hosted review timed out"
    );
    api.assert_history(&["installation", "snapshot", "reauthorize"]);
    let retry = Fake::new(&path, &run);
    publish_with_time_remaining(&retry, &mut state, &run, BODY, &cancel)
        .await
        .unwrap();
    retry.assert_history(&["installation", "snapshot", "reauthorize", "write"]);
}

#[tokio::test]
async fn cancellation_after_dispatch_keeps_replay_blocked() {
    let (_dir, path) = fixture();
    let mut state = HostedState::open(&path).unwrap();
    let run = identity().new_run();
    account(&mut state, &run);
    let cancel = CancellationToken::new();
    let api = Fake {
        cancel_on_dispatch: Some(cancel.clone()),
        ..Fake::new(&path, &run)
    };
    assert_eq!(
        publish_with_time_remaining(&api, &mut state, &run, BODY, &cancel)
            .await
            .unwrap_err()
            .0,
        UNCERTAIN.0
    );
    api.assert_history(&["installation", "snapshot", "reauthorize", "write"]);
    let replay = Fake::new(&path, &run);
    assert!(
        publish_with_time_remaining(&replay, &mut state, &run, BODY, &CancellationToken::new())
            .await
            .is_err()
    );
    replay.assert_history(&["installation", "snapshot"]);
}
