use std::fs;
use std::path::Path;

use revu_core::test_support::TestContext;
use revu_engine::runner::laya_bundle::{
    BundleStatus, derive_model_id, inspect_bundle, stage_bundle, verify_bundle,
};
use serde_json::{Value, json};

fn manifest() -> Value {
    serde_json::from_str(include_str!(
        "../../../parity/decisions/bundle-manifest.json"
    ))
    .unwrap()
}

fn source(root: &Path) {
    let fixture: Value =
        serde_json::from_str(include_str!("../../../parity/decisions/bundle.json")).unwrap();
    fs::create_dir_all(root.join("tokenizer")).unwrap();
    for (name, bytes) in fixture["artifacts"].as_object().unwrap() {
        fs::write(root.join(name), bytes.as_str().unwrap()).unwrap();
    }
    fs::write(
        root.join("manifest.json"),
        json!({
            "exporter": {"revision":"abcdef1"}, "checkpoint": {"revision":"1234567"},
        })
        .to_string(),
    )
    .unwrap();
}

#[test]
fn decisions_bundle_matches_typescript_manifest_and_derives_new_identity_for_changed_bytes() {
    let fixture = TestContext::new().unwrap();
    let input = fixture.root().join("source");
    let dest = fixture.root().join("dest");
    source(&input);
    let staged = stage_bundle(&input, &dest).unwrap();
    assert!(!dest.exists());
    let mut actual = serde_json::to_value(staged.bundle().manifest()).unwrap();
    assert_eq!(actual["source"]["source_dir"], input.to_str().unwrap());
    actual["source"]["source_dir"] = json!("/fixture/export");
    assert_eq!(actual, manifest());
    let hashes: Value =
        serde_json::from_str(include_str!("../../../parity/decisions/bundle.json")).unwrap();
    assert_eq!(
        derive_model_id(
            hashes["hashes"]
                .as_array()
                .unwrap()
                .iter()
                .rev()
                .map(|v| v.as_str().unwrap())
        ),
        hashes["reversed_model_id"]
    );
    staged.publish().unwrap();
    assert_eq!(
        verify_bundle(&dest).unwrap().manifest().model_id,
        actual["model_id"]
    );

    // Reference setup hashes the copied bytes, not optional source manifest entries.
    fs::write(
        input.join("manifest.json"),
        json!({
            "exporter_commit":"abcdef1", "revision":"1234567", "files": actual["files"],
        })
        .to_string(),
    )
    .unwrap();
    fs::write(input.join("laya.onnx"), "fAke onnx\n").unwrap();
    let changed = fixture.root().join("changed");
    let bundle = stage_bundle(&input, &changed).unwrap().publish().unwrap();
    assert_ne!(bundle.manifest().model_id, actual["model_id"]);
    assert_eq!(
        bundle.manifest().files["laya.onnx"].size,
        actual["files"]["laya.onnx"]["size"].as_u64().unwrap()
    );
    assert_ne!(
        bundle.manifest().files["laya.onnx"].sha256,
        actual["files"]["laya.onnx"]["sha256"]
    );
    assert_eq!(fs::read(changed.join("laya.onnx")).unwrap(), b"fAke onnx\n");
    assert_no_staging(fixture.root());
}

#[test]
fn decisions_bundle_copy_records_actual_size_without_a_source_manifest_size_requirement() {
    let fixture = TestContext::new().unwrap();
    let input = fixture.root().join("source");
    let parent = fixture.root().join("installs");
    source(&input);
    fs::OpenOptions::new()
        .write(true)
        .open(input.join("laya.onnx.data"))
        .unwrap()
        .set_len(128 * 1024)
        .unwrap();

    let destination = parent.join("dest");
    let staged = stage_bundle(&input, &destination).unwrap();
    assert!(!destination.exists());
    let entry = &staged.bundle().manifest().files["laya.onnx.data"];
    assert_eq!(entry.size, 128 * 1024);
    use sha2::{Digest, Sha256};
    let input_bytes = fs::read(input.join("laya.onnx.data")).unwrap();
    assert_eq!(
        entry.sha256,
        revu_core::digest::lower_hex(&Sha256::digest(&input_bytes))
    );
    let original = manifest();
    assert_ne!(staged.bundle().manifest().model_id, original["model_id"]);
    staged.publish().unwrap();
    assert_eq!(
        fs::read(destination.join("laya.onnx.data")).unwrap(),
        input_bytes
    );
    assert_no_staging(&parent);
}

#[test]
fn decisions_bundle_installed_status_checks_manifest_identity_sizes_and_config() {
    let fixture = TestContext::new().unwrap();
    let root = fixture.root().join("bundle");
    assert!(matches!(
        inspect_bundle(None, false),
        BundleStatus::Unconfigured
    ));
    assert!(matches!(
        inspect_bundle(Some(&root), true),
        BundleStatus::Unconfigured
    ));
    assert!(matches!(
        inspect_bundle(Some(&root), false),
        BundleStatus::Missing
    ));
    source(&root);
    let file = root.join("revu-model.json");
    fs::write(&file, manifest().to_string()).unwrap();
    assert!(matches!(
        inspect_bundle(Some(&root), false),
        BundleStatus::Valid(_)
    ));
    for (pointer, value) in [
        ("/version", json!(2)),
        ("/model_id", json!("laya-onnx:typed-decisions@000000000000")),
        ("/head_max_len", json!(null)),
        ("/files/laya.onnx/size", json!(11)),
        ("/files/laya.onnx/sha256", json!("INVALID")),
        ("/files/laya.onnx/sha256", json!("0".repeat(64))),
        ("/source/exporter_commit", json!("invalid")),
    ] {
        let mut malformed = manifest();
        *malformed.pointer_mut(pointer).unwrap() = value;
        fs::write(&file, malformed.to_string()).unwrap();
        assert!(
            matches!(inspect_bundle(Some(&root), false), BundleStatus::Invalid),
            "{pointer}"
        );
    }
    fs::write(&file, "{").unwrap();
    assert!(verify_bundle(&root).is_err());
    fs::write(&file, manifest().to_string()).unwrap();
    fs::write(
        root.join("laya_config.json"),
        "{\"max_len\":2048,\"head_max_len\":41}\n",
    )
    .unwrap();
    assert!(
        verify_bundle(&root)
            .unwrap_err()
            .to_string()
            .contains("disagrees")
    );
    fs::write(
        root.join("laya_config.json"),
        "{\"max_len\":2048,\"head_max_len\":40}\n",
    )
    .unwrap();
    fs::remove_file(root.join("laya.onnx.data")).unwrap();
    assert!(matches!(
        inspect_bundle(Some(&root), false),
        BundleStatus::Invalid
    ));
}

#[cfg(unix)]
#[test]
fn decisions_bundle_refuses_symlinked_and_non_regular_artifacts() {
    use std::os::unix::fs::symlink;
    let fixture = TestContext::new().unwrap();
    let root = fixture.root().join("bundle");
    source(&root);
    fs::write(root.join("revu-model.json"), manifest().to_string()).unwrap();
    let dest = fixture.root().join("dest");
    let model = root.join("laya.onnx");
    let outside = fixture.root().join("outside");
    fs::rename(&model, &outside).unwrap();
    symlink(&outside, &model).unwrap();
    let refuse = || {
        assert!(verify_bundle(&root).is_err());
        assert!(
            stage_bundle(&root, &dest)
                .err()
                .unwrap()
                .to_string()
                .contains("unsafe or non-regular")
        );
        assert!(!dest.exists());
        assert_no_staging(fixture.root());
    };
    refuse();
    fs::remove_file(&model).unwrap();
    fs::create_dir(&model).unwrap();
    refuse();
    fs::remove_dir(&model).unwrap();
    fs::rename(&outside, &model).unwrap();
    fs::rename(root.join("tokenizer"), &outside).unwrap();
    symlink(&outside, root.join("tokenizer")).unwrap();
    refuse();
}

#[test]
fn decisions_bundle_competing_destination_is_preserved_and_staging_removed() {
    let fixture = TestContext::new().unwrap();
    let input = fixture.root().join("source");
    let dest = fixture.root().join("dest");
    source(&input);
    let staged = stage_bundle(&input, &dest).unwrap();
    fs::create_dir(&dest).unwrap();
    fs::write(dest.join("owner"), "competing installer").unwrap();
    assert_eq!(
        staged.publish().unwrap_err().kind(),
        std::io::ErrorKind::AlreadyExists
    );
    assert_eq!(
        fs::read_to_string(dest.join("owner")).unwrap(),
        "competing installer"
    );
    assert_no_staging(fixture.root());
    #[cfg(unix)]
    {
        let dangling = fixture.root().join("dangling");
        std::os::unix::fs::symlink(fixture.root().join("does-not-exist"), &dangling).unwrap();
        assert_eq!(
            stage_bundle(&input, &dangling).err().unwrap().kind(),
            std::io::ErrorKind::AlreadyExists
        );
        assert!(fs::symlink_metadata(dangling).unwrap().is_symlink());
    }
}

#[cfg(unix)]
#[test]
fn decisions_bundle_permission_failures_preserve_source_and_existing_paths() {
    use std::os::unix::fs::PermissionsExt;

    struct Restore<'a>(&'a Path, fs::Permissions);
    impl Drop for Restore<'_> {
        fn drop(&mut self) {
            fs::set_permissions(self.0, self.1.clone()).unwrap();
        }
    }
    fn mode(path: &Path, mode: u32) -> Restore<'_> {
        let old = fs::metadata(path).unwrap().permissions();
        fs::set_permissions(path, fs::Permissions::from_mode(mode)).unwrap();
        Restore(path, old)
    }
    let fixture = TestContext::new().unwrap();
    let input = fixture.root().join("source");
    source(&input);
    let parent = fixture.root().join("installs");
    fs::create_dir(&parent).unwrap();
    let dest = parent.join("dest");
    let manifest_path = input.join("manifest.json");
    let expected = fs::read(&manifest_path).unwrap();
    {
        let _restore = mode(&manifest_path, 0o000);
        if fs::File::open(&manifest_path).is_ok() {
            // Root can bypass DAC; do not simulate a successful permission test.
            return;
        }
        assert_eq!(
            stage_bundle(&input, &dest).err().unwrap().kind(),
            std::io::ErrorKind::PermissionDenied
        );
    }
    assert!(!dest.exists());
    assert_eq!(fs::read(&manifest_path).unwrap(), expected);
    {
        let _restore = mode(&parent, 0o500);
        assert_eq!(
            stage_bundle(&input, &dest).err().unwrap().kind(),
            std::io::ErrorKind::PermissionDenied
        );
    }
    assert!(!dest.exists());
    assert_no_staging(&parent);
    let staged = stage_bundle(&input, &dest).unwrap();
    let staging_path = staged.bundle().dir().to_owned();
    {
        let _restore = mode(&parent, 0o500);
        assert_eq!(
            staged.publish().unwrap_err().kind(),
            std::io::ErrorKind::PermissionDenied
        );
        assert!(!dest.exists());
    }
    // Removal of the staging directory itself was denied by parent mode.
    if staging_path.exists() {
        fs::remove_dir_all(staging_path).unwrap();
    }
    assert_no_staging(&parent);
    assert_eq!(fs::read(manifest_path).unwrap(), expected);
}

mod lifecycle {
    use std::sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    };
    use std::time::Duration;

    use revu_engine::runner::{
        decision::{DecisionCancellation, DecisionClient},
        decision_onnx::{
            LayaOnnxDecisionClient, NativeOutput, NativeSession, OnnxOptions, SessionLoader,
            UNAVAILABLE,
        },
        laya_protocol::{DecisionQuestion, DecisionQuestions},
    };
    use serde_json::Map;
    use tokio::sync::oneshot;

    use super::*;

    struct Fake {
        closes: Arc<AtomicUsize>,
        calls: Arc<AtomicUsize>,
        infer: Box<dyn FnMut() -> Result<NativeOutput, String> + Send>,
    }

    impl NativeSession for Fake {
        fn infer(
            &mut self,
            _: &Map<String, Value>,
            _: &DecisionQuestions,
        ) -> Result<NativeOutput, String> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            (self.infer)()
        }

        fn close(&mut self) -> Result<(), String> {
            self.closes.fetch_add(1, Ordering::SeqCst);
            Ok(())
        }
    }

    fn options(fixture: &TestContext) -> OnnxOptions {
        let input = fixture.root().join("source");
        let dest = fixture.root().join("dest");
        source(&input);
        stage_bundle(&input, &dest).unwrap().publish().unwrap();
        OnnxOptions {
            model_dir: Some(dest),
            threads: 2,
            load_timeout: Duration::from_secs(2),
            ..OnnxOptions::default()
        }
    }

    fn questions() -> DecisionQuestions {
        DecisionQuestions::from_iter([(
            "q".into(),
            DecisionQuestion::Noul {
                instructions: "Answer".into(),
            },
        )])
    }

    fn answer(tokens: usize) -> NativeOutput {
        NativeOutput {
            body: json!({"answers":{"q":{"noul":0.75}}}),
            input_tokens: Some(tokens),
        }
    }

    fn single(session: Fake) -> SessionLoader {
        let session = Mutex::new(Some(session));
        Arc::new(move |_, threads| {
            assert_eq!(threads, 2);
            Ok(Box::new(
                session.lock().unwrap().take().expect("only one load"),
            ))
        })
    }

    async fn wait_closed(closes: &AtomicUsize) {
        tokio::time::timeout(Duration::from_secs(2), async {
            while closes.load(Ordering::SeqCst) == 0 {
                tokio::time::sleep(Duration::from_millis(2)).await;
            }
        })
        .await
        .unwrap();
        assert_eq!(closes.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn decisions_bundle_cancel_one_waiter_and_share_verified_load_with_token_boundaries() {
        let fixture = TestContext::new().unwrap();
        let (loaded_tx, loaded_rx) = oneshot::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel();
        let once = Mutex::new(Some((loaded_tx, release_rx)));
        let closes = Arc::new(AtomicUsize::new(0));
        let mut next = 2039;
        let session = single(Fake {
            closes: closes.clone(),
            calls: Arc::default(),
            infer: Box::new(move || {
                let output = answer(next);
                next += 1;
                Ok(output)
            }),
        });
        let loader = Arc::new(
            move |bundle: &revu_engine::runner::laya_bundle::VerifiedBundle, threads| {
                let (loaded, release) = once.lock().unwrap().take().expect("one load");
                loaded.send(()).unwrap();
                release.recv_timeout(Duration::from_secs(2)).unwrap();
                assert_eq!(bundle.manifest().model_id, manifest()["model_id"]);
                session(bundle, threads)
            },
        );
        let client = LayaOnnxDecisionClient::new(
            options(&fixture),
            loader,
            Arc::new(|m| panic!("unexpected {m}")),
        );
        let q = questions();
        let state = Map::new();
        let cancelled = DecisionCancellation::default();
        let keep = DecisionCancellation::default();
        let (first, second, ()) = tokio::join!(
            client.decide(&state, &q, &cancelled),
            client.decide(&state, &q, &keep),
            async {
                loaded_rx.await.unwrap();
                cancelled.cancel();
                release_tx.send(()).unwrap();
            }
        );
        assert!(first.is_none());
        let second = second.unwrap();
        assert_eq!(second.input_tokens, Some(2039.0));
        assert_eq!(second.truncated, Some(false));
        assert_eq!(
            serde_json::to_value(second.answers).unwrap(),
            json!({"q":{"p_true":0.75}})
        );
        let boundary = client.decide(&state, &q, &keep).await.unwrap();
        assert_eq!(boundary.input_tokens, Some(2040.0));
        assert_eq!(boundary.truncated, Some(true));
        client.try_close().unwrap();
        client.try_close().unwrap();
        assert_eq!(closes.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn decisions_bundle_invalid_load_and_late_session_fail_open_with_one_warning() {
        let fixture = TestContext::new().unwrap();
        let mut options = options(&fixture);
        options.load_timeout = Duration::from_millis(100);
        let closes = Arc::new(AtomicUsize::new(0));
        let session = single(Fake {
            closes: closes.clone(),
            calls: Arc::default(),
            infer: Box::new(|| panic!("late inference")),
        });
        let (release_tx, release_rx) = std::sync::mpsc::channel();
        let release_rx = Mutex::new(release_rx);
        let entered = Arc::new(AtomicUsize::new(0));
        let entered_by_loader = entered.clone();
        let loader = Arc::new(
            move |bundle: &revu_engine::runner::laya_bundle::VerifiedBundle, threads| {
                entered_by_loader.fetch_add(1, Ordering::SeqCst);
                release_rx
                    .lock()
                    .unwrap()
                    .recv_timeout(Duration::from_secs(2))
                    .unwrap();
                session(bundle, threads)
            },
        );
        let warnings = Arc::new(Mutex::new(Vec::new()));
        let captured = warnings.clone();
        let warn = Arc::new(move |m: &str| captured.lock().unwrap().push(m.to_owned()));
        let client = LayaOnnxDecisionClient::new(options.clone(), loader, warn.clone());
        let state = Map::new();
        let q = questions();
        let cancel = DecisionCancellation::default();
        let (a, b) = tokio::join!(
            client.decide(&state, &q, &cancel),
            client.decide(&state, &q, &cancel)
        );
        assert!(a.is_none() && b.is_none());
        assert_eq!(entered.load(Ordering::SeqCst), 1);
        assert_eq!(*warnings.lock().unwrap(), [UNAVAILABLE]);
        release_tx.send(()).unwrap();
        wait_closed(&closes).await;
        let invalid_dir = options.model_dir.as_ref().unwrap();
        fs::remove_file(invalid_dir.join("laya.onnx")).unwrap();
        let loader = Arc::new(|_: &revu_engine::runner::laya_bundle::VerifiedBundle, _| {
            panic!("invalid bundle reached loader")
        });
        let client = LayaOnnxDecisionClient::new(options, loader, warn);
        assert!(client.decide(&state, &q, &cancel).await.is_none());
        assert_eq!(*warnings.lock().unwrap(), [UNAVAILABLE, UNAVAILABLE]);
    }

    #[tokio::test]
    async fn decisions_bundle_late_inference_retains_slot_and_close_discards_waiters() {
        use std::task::{Context, Waker};
        use tokio::time::{advance, pause, resume, timeout};

        const WATCHDOG: Duration = Duration::from_secs(10);
        const INFERENCE_TIMEOUT: Duration = Duration::from_secs(60);
        // Keep handshake watchdogs on real time. Move the inference clock only
        // after observing that the request has reached the state under test.
        let expire_inference = || async {
            pause();
            advance(INFERENCE_TIMEOUT).await;
            resume();
        };

        for close_while_active in [false, true] {
            let fixture = TestContext::new().unwrap();
            let mut options = options(&fixture);
            options.load_timeout = WATCHDOG;
            options.timeout = INFERENCE_TIMEOUT;
            let closes = Arc::new(AtomicUsize::new(0));
            let calls = Arc::new(AtomicUsize::new(0));
            let (started_tx, started_rx) = oneshot::channel();
            let (release_tx, release_rx) = std::sync::mpsc::channel();
            let mut blocked = Some((started_tx, release_rx));
            let loader = single(Fake {
                closes: closes.clone(),
                calls: calls.clone(),
                infer: Box::new(move || {
                    if let Some((started, release)) = blocked.take() {
                        started
                            .send(())
                            .expect("test dropped inference-start signal");
                        release
                            .recv_timeout(WATCHDOG)
                            .expect("test did not release inference");
                    }
                    Ok(answer(42))
                }),
            });
            let client = LayaOnnxDecisionClient::new(options, loader, Arc::new(|_| {}));
            let q = questions();
            let state = Map::new();
            let never = DecisionCancellation::default();
            let mut active = client.decide(&state, &q, &never);
            tokio::select! {
                biased;
                started = timeout(WATCHDOG, started_rx) => {
                    started.expect("fake inference did not start").expect("inference-start signal dropped");
                }
                _ = &mut active => panic!("active request finished before fake inference started"),
            }

            let queued_cancel = DecisionCancellation::default();
            let mut queued = client.decide(&state, &q, &queued_cancel);
            assert!(
                queued
                    .as_mut()
                    .poll(&mut Context::from_waker(Waker::noop()))
                    .is_pending(),
                "queued request did not wait for the active inference slot"
            );
            if close_while_active {
                client.close();
            } else {
                queued_cancel.cancel();
            }
            let result = timeout(WATCHDOG, queued)
                .await
                .expect("queued request did not exit");
            assert!(result.is_none());
            assert_eq!(calls.load(Ordering::SeqCst), 1);
            if !close_while_active {
                assert!(
                    active
                        .as_mut()
                        .poll(&mut Context::from_waker(Waker::noop()))
                        .is_pending(),
                    "active request finished before its deadline"
                );
                expire_inference().await;
            }
            let result = timeout(WATCHDOG, active)
                .await
                .expect("active request did not exit");
            assert!(result.is_none());

            let mut next = client.decide(&state, &q, &never);
            if !close_while_active {
                assert!(
                    next.as_mut()
                        .poll(&mut Context::from_waker(Waker::noop()))
                        .is_pending(),
                    "timed-out inference relinquished its slot before finishing"
                );
                expire_inference().await;
            }
            let result = timeout(WATCHDOG, next)
                .await
                .expect("follow-up request did not exit");
            assert!(result.is_none());
            assert_eq!(calls.load(Ordering::SeqCst), 1);
            assert_eq!(closes.load(Ordering::SeqCst), 0);
            release_tx
                .send(())
                .expect("fake inference stopped before release");
            if !close_while_active {
                assert!(
                    timeout(WATCHDOG, client.decide(&state, &q, &never))
                        .await
                        .expect("inference slot was not reusable after release")
                        .is_some()
                );
                assert_eq!(calls.load(Ordering::SeqCst), 2);
                client.close();
            }
            timeout(WATCHDOG, async {
                while closes.load(Ordering::SeqCst) == 0 {
                    tokio::time::sleep(Duration::from_millis(2)).await;
                }
            })
            .await
            .expect("native session did not close");
            assert_eq!(closes.load(Ordering::SeqCst), 1);
        }
    }

    #[tokio::test]
    async fn decisions_bundle_late_failure_does_not_disable_the_session() {
        for cancel_active in [true, false] {
            let fixture = TestContext::new().unwrap();
            let mut options = options(&fixture);
            options.timeout = if cancel_active {
                Duration::from_secs(30)
            } else {
                Duration::from_millis(200)
            };
            let calls = Arc::new(AtomicUsize::new(0));
            let closes = Arc::new(AtomicUsize::new(0));
            let (started_tx, started_rx) = oneshot::channel();
            let (release_tx, release_rx) = std::sync::mpsc::channel();
            let mut blocked = Some((started_tx, release_rx));
            let loader = single(Fake {
                calls: calls.clone(),
                closes: closes.clone(),
                infer: Box::new(move || {
                    if let Some((started, release)) = blocked.take() {
                        started.send(()).unwrap();
                        release.recv_timeout(Duration::from_secs(5)).unwrap();
                        if cancel_active {
                            return Err("late native error".into());
                        }
                        return Ok(NativeOutput {
                            body: json!({"answers":{"q":{"noul":2}}}),
                            input_tokens: None,
                        });
                    }
                    Ok(answer(42))
                }),
            });
            let warnings = Arc::new(Mutex::new(Vec::new()));
            let captured = warnings.clone();
            let client = LayaOnnxDecisionClient::new(
                options,
                loader,
                Arc::new(move |message| captured.lock().unwrap().push(message.to_owned())),
            );
            let q = questions();
            let state = Map::new();
            let active = DecisionCancellation::default();
            let (result, ()) = tokio::time::timeout(Duration::from_secs(2), async {
                tokio::join!(client.decide(&state, &q, &active), async {
                    started_rx.await.unwrap();
                    if cancel_active {
                        active.cancel();
                    }
                })
            })
            .await
            .expect("caller must return while native inference is still blocked");
            assert!(result.is_none());
            assert_eq!(calls.load(Ordering::SeqCst), 1);
            assert_eq!(closes.load(Ordering::SeqCst), 0);

            release_tx.send(()).unwrap();
            let next = DecisionCancellation::default();
            let result = client.decide(&state, &q, &next).await.unwrap();
            assert_eq!(result.input_tokens, Some(42.0));
            assert_eq!(calls.load(Ordering::SeqCst), 2);
            if cancel_active {
                assert!(warnings.lock().unwrap().is_empty());
            } else {
                assert_eq!(
                    *warnings.lock().unwrap(),
                    ["decision ONNX inference timed out"]
                );
            }
            client.close();
            wait_closed(&closes).await;
        }
    }

    #[tokio::test]
    async fn decisions_bundle_invalid_answer_and_native_error_drain_waiters() {
        for malformed in [true, false] {
            let fixture = TestContext::new().unwrap();
            let closes = Arc::new(AtomicUsize::new(0));
            let calls = Arc::new(AtomicUsize::new(0));
            let loader = single(Fake {
                closes: closes.clone(),
                calls: calls.clone(),
                infer: Box::new(move || {
                    if malformed {
                        Ok(NativeOutput {
                            body: json!({"answers":{"q":{"noul":2}}}),
                            input_tokens: None,
                        })
                    } else {
                        Err("native error".into())
                    }
                }),
            });
            let warnings = Arc::new(AtomicUsize::new(0));
            let captured = warnings.clone();
            let closed_at_warning = Arc::new(AtomicUsize::new(0));
            let observed = closed_at_warning.clone();
            let close_counter = closes.clone();
            let client = LayaOnnxDecisionClient::new(
                options(&fixture),
                loader,
                Arc::new(move |warn| {
                    assert_eq!(warn, UNAVAILABLE);
                    observed.store(close_counter.load(Ordering::SeqCst), Ordering::SeqCst);
                    captured.fetch_add(1, Ordering::SeqCst);
                }),
            );
            let state = Map::new();
            let q = questions();
            let cancel = DecisionCancellation::default();
            let (a, b) = tokio::join!(
                client.decide(&state, &q, &cancel),
                client.decide(&state, &q, &cancel)
            );
            assert!(a.is_none() && b.is_none());
            assert_eq!(closed_at_warning.load(Ordering::SeqCst), 1);
            assert_eq!(closes.load(Ordering::SeqCst), 1);
            assert_eq!(calls.load(Ordering::SeqCst), 1);
            assert_eq!(warnings.load(Ordering::SeqCst), 1);
        }
    }
}

fn assert_no_staging(path: &Path) {
    assert!(!fs::read_dir(path).unwrap().any(|e| {
        e.unwrap()
            .file_name()
            .to_string_lossy()
            .starts_with(".revu-laya-")
    }));
}
