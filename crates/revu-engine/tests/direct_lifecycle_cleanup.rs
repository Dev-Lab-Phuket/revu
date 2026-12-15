use std::time::Duration;

#[tokio::test]
async fn direct_lifecycle_cleanup_reaps_tool_subprocess_after_cap_timeout_or_cancel() {
    use revu_core::test_support::TestContext;
    use revu_engine::tools::process::{ProcessError, ProcessOptions, run_process};
    use tokio_util::sync::CancellationToken;

    let context = TestContext::new().unwrap();
    let exact = run_process(
        &["/bin/sh", "-c", "printf abc"],
        ProcessOptions {
            cwd: &context.repo,
            git: false,
            timeout: Duration::from_secs(2),
            max_output_bytes: 3,
            cancel: &CancellationToken::new(),
        },
    )
    .await
    .unwrap();
    assert_eq!(exact.stdout, "abc");
    assert!(!exact.truncated);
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
