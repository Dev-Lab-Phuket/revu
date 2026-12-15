use std::{
    cell::Cell,
    future::{Future, pending},
    task::{Context, Waker},
    time::Duration,
};

use revu_engine::runner::{
    cleanup::{CleanupError, RunResource},
    contracts::{RunError, RunFailure, RunMeta},
    http::TransportError,
};

#[test]
fn direct_lifecycle_cleanup_releases_on_success_failure_and_drop() {
    let held = Cell::new(false);
    let released = Cell::new(0);
    let acquire = || {
        assert!(!held.replace(true));
        RunResource::new(|| {
            assert!(held.replace(false));
            released.set(released.get() + 1);
            Ok(())
        })
    };
    assert_eq!(acquire().finish(Ok::<_, ()>(5)), (Ok(5), None));
    assert_eq!(
        acquire().finish(Err::<(), _>("failure")),
        (Err("failure"), None)
    );
    let mut cancelled = Box::pin(async {
        let _resource = acquire();
        pending::<()>().await;
    });
    assert!(
        cancelled
            .as_mut()
            .poll(&mut Context::from_waker(Waker::noop()))
            .is_pending()
    );
    assert!(held.get());
    drop(cancelled);
    assert!(!held.get());
    assert_eq!(released.get(), 3);
    drop(acquire());
    assert_eq!(released.get(), 4);
}

#[test]
fn direct_lifecycle_cleanup_failure_keeps_execution_failure_and_usage() {
    let mut meta = RunMeta {
        steps: 1,
        usage_complete: false,
        ..RunMeta::default()
    };
    meta.usage.input = 12;
    meta.usage.first_turn_cache_read = Some(3);
    let error = RunFailure {
        kind: RunError::Transport(TransportError::Network),
        meta: Box::new(meta),
    };
    let resource = RunResource::new(|| Err(CleanupError));
    let (result, cleanup) = resource.finish(Err::<(), _>(error));
    let original = result.unwrap_err();
    assert!(matches!(
        original.kind,
        RunError::Transport(TransportError::Network)
    ));
    assert_eq!(original.meta.steps, 1);
    assert_eq!(original.meta.usage.input, 12);
    assert_eq!(original.meta.usage.first_turn_cache_read, Some(3));
    assert!(!original.meta.usage_complete);
    assert_eq!(cleanup, Some(CleanupError));
}

#[tokio::test]
async fn direct_lifecycle_cleanup_reaps_tool_subprocess_after_cap_timeout_or_cancel() {
    use revu_core::test_support::TestContext;
    use revu_engine::tools::process::{ProcessError, ProcessOptions, run_process};
    use tokio_util::sync::CancellationToken;

    let context = TestContext::new().unwrap();
    for (mode, command) in [
        (
            "cap",
            "printf '%s' \"$$\" > child-pid; while :; do printf '1234567890'; done",
        ),
        (
            "timeout",
            "printf '%s' \"$$\" > child-pid; exec /bin/sleep 60",
        ),
        (
            "cancel",
            "printf '%s' \"$$\" > child-pid; exec /bin/sleep 60",
        ),
    ] {
        let pid_file = context.repo.join("child-pid");
        let cancel = CancellationToken::new();
        let argv = ["/bin/sh", "-c", command];
        let process = run_process(
            &argv,
            ProcessOptions {
                cwd: &context.repo,
                git: false,
                cancel: &cancel,
                timeout: Duration::from_millis(if mode == "timeout" { 300 } else { 3000 }),
                max_output_bytes: 64,
            },
        );
        let controller = async {
            if mode == "cancel" {
                tokio::time::timeout(Duration::from_secs(2), async {
                    loop {
                        if std::fs::read_to_string(&pid_file).is_ok_and(|pid| !pid.is_empty()) {
                            break;
                        }
                        tokio::time::sleep(Duration::from_millis(5)).await;
                    }
                })
                .await
                .unwrap();
                cancel.cancel();
            }
        };
        let (result, ()) = tokio::join!(process, controller);
        match mode {
            "cap" => {
                let result = result.unwrap();
                assert!(result.truncated && result.killed_for_output);
                assert_eq!(result.stdout.len(), 64);
            }
            "timeout" => assert!(matches!(result, Err(ProcessError::Timeout))),
            _ => assert!(matches!(result, Err(ProcessError::Aborted))),
        }
        let pid: u32 = std::fs::read_to_string(&pid_file).unwrap().parse().unwrap();
        let status = std::process::Command::new("/bin/kill")
            .args(["-0", &pid.to_string()])
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .unwrap();
        assert!(!status.success(), "tool process survived {mode}");
        std::fs::remove_file(&pid_file).unwrap();
    }
}
