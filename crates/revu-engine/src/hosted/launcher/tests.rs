use super::*;

fn run() -> RunIdentity {
    RunIdentity {
        run_id: uuid::Uuid::new_v4().to_string(),
        installation_id: 1,
        repository_id: 2,
        pr: 3,
        base: "a".repeat(40),
        head: "b".repeat(40),
    }
}

fn dummy(run: RunIdentity) -> SourceInput {
    SourceInput {
        merge_base: run.base.clone(),
        run,
        files: vec![SourceFile {
            path: "dummy.txt".into(),
            kind: ChangeKind::Added,
            before: None,
            after: Some(Blob {
                sha: "ce013625030ba8dba906f756967f9e9ca394464a".into(),
                content_base64: "aGVsbG8K".into(),
            }),
            patch: "@@ -0,0 +1 @@\n+hello".into(),
        }],
    }
}

#[tokio::test]
async fn wire_rejects_oversized_header_without_waiting_for_payload() {
    use tokio::io::AsyncWriteExt;

    let (mut reader, mut writer) = tokio::io::duplex(4);
    let header = (MAX_OUTPUT_FRAME as u32 + 1).to_be_bytes();
    writer.write_all(&header).await.unwrap();
    let result = tokio::time::timeout(Duration::from_secs(5), wire::ready(&mut reader))
        .await
        .expect("oversized frames must be rejected from their header alone");
    assert_eq!(result.unwrap_err().0, PROTOCOL.0);
}

#[tokio::test]
async fn wire_rejects_wrong_order_wrong_run_and_trailing_bytes() {
    let run = run();
    let mut evidence = WorkerEvidence {
        run: run.clone(),
        diff: "dummy diff".into(),
    };
    let frame = |evidence: WorkerEvidence| {
        encode_frame(
            &WorkerMessage::Evidence {
                version: VERSION,
                evidence,
            },
            MAX_OUTPUT_FRAME,
        )
        .unwrap()
    };
    let valid = frame(evidence.clone());
    assert!(wire::ready(&mut valid.as_slice()).await.is_err());
    let exchange = |bytes: Vec<u8>| {
        let input = dummy(run.clone());
        async move { wire::exchange(tokio::io::sink(), &mut bytes.as_slice(), input).await }
    };
    assert_eq!(exchange(valid.clone()).await.unwrap(), evidence);
    evidence.run.head = "c".repeat(40);
    assert!(exchange(frame(evidence)).await.is_err());
    let mut trailing = valid;
    trailing.push(0);
    assert!(exchange(trailing).await.is_err());

    let mut failed = encode_frame(
        &WorkerMessage::Failed {
            version: VERSION,
            run: run.clone(),
            code: WorkerFailure::InvalidSource,
        },
        MAX_OUTPUT_FRAME,
    )
    .unwrap();
    assert_eq!(
        exchange(failed.clone()).await.unwrap_err().0,
        "hosted worker refused inconsistent source"
    );
    failed.push(0);
    assert_eq!(exchange(failed).await.unwrap_err().0, PROTOCOL.0);
}

#[cfg(unix)]
fn shell(script: &str, file: &Path) -> Child {
    tokio::process::Command::new("/bin/sh")
        .arg("-c")
        .arg(script)
        .arg(file)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .unwrap()
}

#[cfg(unix)]
#[tokio::test]
async fn startup_distinguishes_empty_exit_from_a_broken_protocol() {
    for script in ["exit 0", "exit 1"] {
        let mut child = shell(script, Path::new("unused"));
        let error = await_ready(&mut child).await.err().unwrap();
        assert_eq!(error.0, UNAVAILABLE.0, "{script}");
    }

    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("ready");
    let frame = encode_frame(
        &WorkerMessage::Ready {
            version: VERSION + 1,
        },
        MAX_OUTPUT_FRAME,
    )
    .unwrap();
    std::fs::write(&path, frame).unwrap();
    let mut child = shell("/bin/cat \"$0\"; exec /bin/cat", &path);
    let result = tokio::time::timeout(Duration::from_secs(5), await_ready(&mut child))
        .await
        .expect("invalid Ready must not wait for worker exit");
    assert_eq!(result.err().unwrap().0, PROTOCOL.0);
    assert!(child.try_wait().unwrap().is_none());
}

#[tokio::test]
async fn startup_keeps_a_partly_read_ready_frame_when_stderr_closes() {
    use std::task::{Context, Waker};
    use tokio::io::AsyncWriteExt;

    let frame = encode_frame(&WorkerMessage::Ready { version: VERSION }, MAX_OUTPUT_FRAME).unwrap();
    let (mut reader, mut writer) = tokio::io::duplex(1);
    let (close, closing) = tokio::sync::oneshot::channel();
    let (done, finished) = tokio::sync::oneshot::channel();
    let stderr = Stderr(tokio::spawn(async move {
        closing.await.unwrap();
        done.send(()).unwrap();
        Ok(())
    }));
    let ready = wait_for_ready(&mut reader, stderr);
    tokio::pin!(ready);

    let result = tokio::time::timeout(Duration::from_secs(5), async {
        writer.write_all(&frame[..1]).await.unwrap();
        assert!(
            ready
                .as_mut()
                .poll(&mut Context::from_waker(Waker::noop()))
                .is_pending()
        );
        // The one-byte buffer can accept another byte only if Ready consumed the first.
        writer.write_all(&frame[1..2]).await.unwrap();
        close.send(()).unwrap();
        finished.await.unwrap();
        assert!(
            ready
                .as_mut()
                .poll(&mut Context::from_waker(Waker::noop()))
                .is_pending()
        );

        let (result, ()) = tokio::join!(ready, async {
            writer.write_all(&frame[2..]).await.unwrap();
        });
        result
    })
    .await
    .expect("Ready must complete after the rest of the frame arrives");
    assert!(result.unwrap().is_none());
}

#[cfg(unix)]
#[tokio::test]
async fn invalid_reply_is_refused_while_the_worker_keeps_running() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("frames");
    let ready = WorkerMessage::Ready { version: VERSION };
    let mut frames = encode_frame(&ready, MAX_OUTPUT_FRAME).unwrap();
    frames.extend(frames.clone()); // A second Ready is not a terminal reply.
    std::fs::write(&path, frames).unwrap();
    let mut child = shell("cat \"$0\"; exec sleep 60", &path);
    let (stdout, stderr) = await_ready(&mut child).await.unwrap();
    let (_docker_dir, docker) = fake_docker();
    let run = run();
    let mut session = Session {
        owner: Owner {
            docker,
            name: "unused".into(),
            armed: false,
        },
        run: run.clone(),
        deadline: Instant::now() + Duration::from_secs(60),
        child,
        stdout,
        stderr,
        used: false,
    };
    let result = tokio::time::timeout(
        Duration::from_secs(10),
        session.materialize(dummy(run), CancellationToken::new()),
    )
    .await
    .expect("an invalid reply must not wait for worker exit");
    assert_eq!(result.unwrap_err().0, PROTOCOL.0);
}

#[tokio::test]
async fn pre_cancel_timeout_and_output_caps_fail_without_waiting_for_input() {
    use std::future::pending;

    let cancel = CancellationToken::new();
    cancel.cancel();
    let result: HostedResult<()> = within(Instant::now() + START_TIMEOUT, &cancel, pending()).await;
    assert_eq!(result.unwrap_err().0, CANCELLED.0);
    let result: HostedResult<()> =
        within(Instant::now(), &CancellationToken::new(), pending()).await;
    assert_eq!(result.unwrap_err().0, TIMEOUT.0);
    assert!(
        docker::read_bounded(&[0; MAX_STDERR + 1][..], MAX_STDERR)
            .await
            .is_err()
    );
    assert_eq!(
        docker::read_bounded(&[0; MAX_STDERR][..], MAX_STDERR)
            .await
            .unwrap()
            .len(),
        MAX_STDERR
    );
    let image = format!("revu-worker@sha256:{}", "a".repeat(64));
    assert!(DockerLauncher::new("revu-worker:latest").is_err());
    let error = match DockerLauncher::new(&image)
        .unwrap()
        .launch(run(), cancel)
        .await
    {
        Err(error) => error,
        Ok(_) => panic!("cancelled request launched a worker"),
    };
    assert_eq!(error.0, CANCELLED.0);
}

#[cfg(unix)]
fn fake_docker() -> (std::sync::Arc<tempfile::TempDir>, docker::Docker) {
    use std::{process::Command, sync::Arc};

    let dir = Arc::new(tempfile::tempdir().unwrap());
    let executable = dir.path().join("docker");
    let script = r#"#!/bin/sh
set -eu
[ "$1" = --config ] && [ "$3" = --host ]
cd "$2"
shift 4
case "$1 $2" in
    'info --format')
        printf '%s\n' '{"OSType":"linux","CgroupVersion":"2","MemoryLimit":true,"SwapLimit":true,"PidsLimit":true,"CpuCfsPeriod":true,"CpuCfsQuota":true,"DefaultRuntime":"runc","SecurityOptions":["name=seccomp,profile=builtin"]}'
        ;;
    'image inspect')
        printf '[{"Id":"sha256:%064d","Os":"linux","RepoDigests":["%s"],"Config":{}}]\n' 1 "$3"
        ;;
    'container ls')
        [ "$5" = --filter ] && [ "$6" = label=io.revu.hosted.worker=v1 ] || exit 1
        printf 'ls\n' >> calls
        if [ -f owned ]; then /bin/cat owned; fi
        ;;
    'container create')
        [ "$4" = --name ] && [ "$6" = --label ] && [ "$7" = io.revu.hosted.worker=v1 ] || exit 1
        printf 'create\n' >> calls
        [ ! -e owned ] || exit 1
        if [ -f timeout ]; then
            printf '%064d %s\n' 1 "$5" > pending
            exec /bin/sleep 60
        fi
        if [ -f pause ]; then
            : > creating
            while [ ! -f release ]; do /bin/sleep 0.01; done
        fi
        if [ ! -f unlisted ]; then printf '%064d %s\n' 2 "$5" > owned; fi
        printf '%064d\n' 2
        ;;
    'container rm')
        [ "$3" = --force ] && [ "$4" = --volumes ] || exit 1
        read -r id name < owned
        [ "$5" = "$id" ] || exit 1
        printf 'rm %s\n' "$id" >> calls
        /bin/rm owned
        ;;
    *)
        printf 'unexpected %s %s\n' "$1" "$2" >> calls
        exit 1
        ;;
esac
"#;
    // A child writes the script so concurrent forks cannot inherit its writer and cause ETXTBSY.
    let status = Command::new("/bin/sh")
        .args([
            "-c",
            "printf '%s' \"$2\" > \"$1\" && /bin/chmod 700 \"$1\"",
            "sh",
        ])
        .arg(&executable)
        .arg(script)
        .status()
        .unwrap();
    assert!(status.success(), "creating fake Docker failed: {status}");
    let docker = docker::Docker::fixture(executable, dir.clone(), Duration::from_secs(5));
    (dir, docker)
}

#[cfg(unix)]
#[tokio::test]
async fn timed_out_create_remains_uncertain_until_late_registration_can_be_reaped() {
    use std::fs;

    let (dir, docker) = fake_docker();
    let path = dir.path();
    fs::write(path.join("timeout"), "").unwrap();
    let launcher = DockerLauncher::new(&format!("revu-worker@sha256:{}", "a".repeat(64))).unwrap();
    let result = launcher
        .start_on(docker.clone(), run(), CancellationToken::new(), None)
        .await;
    assert_eq!(
        result.err().expect("timed-out create must fail").0,
        CREATE_UNCERTAIN.0
    );
    // The preflight and both cleanup snapshots missed the still-pending request.
    assert_eq!(
        fs::read_to_string(path.join("calls")).unwrap(),
        "ls\ncreate\nls\nls\n"
    );
    assert!(!path.join("owned").exists());

    // Daemon-side registration completes after the first launcher has returned.
    fs::rename(path.join("pending"), path.join("owned")).unwrap();
    fs::remove_file(path.join("timeout")).unwrap();
    let next_launcher = DockerLauncher {
        after_create: Some(|_, cancel| cancel.cancel()),
        ..launcher
    };
    let result = next_launcher
        .start_on(docker, run(), CancellationToken::new(), None)
        .await;
    assert_eq!(
        result.err().expect("cancelled launch must fail").0,
        CANCELLED.0
    );
    assert_eq!(
        fs::read_to_string(path.join("calls")).unwrap(),
        format!(
            "ls\ncreate\nls\nls\nls\nls\nrm {:064}\nls\ncreate\nls\nrm {:064}\nls\n",
            1, 2
        ),
    );
    assert!(!path.join("owned").exists());
}

#[cfg(unix)]
#[tokio::test]
async fn failed_launch_requires_observing_a_confirmed_create_during_cleanup() {
    use std::fs;

    let (dir, docker) = fake_docker();
    fs::write(dir.path().join("unlisted"), "").unwrap();
    let launcher = DockerLauncher {
        after_create: Some(|_, cancel| cancel.cancel()),
        ..DockerLauncher::new(&format!("revu-worker@sha256:{}", "a".repeat(64))).unwrap()
    };
    let result = launcher
        .start_on(docker, run(), CancellationToken::new(), None)
        .await;
    assert_eq!(result.err().unwrap().0, CLEANUP.0);
    assert_eq!(
        fs::read_to_string(dir.path().join("calls")).unwrap(),
        "ls\ncreate\nls\nls\n"
    );
}

#[cfg(unix)]
#[tokio::test]
async fn startup_cancellation_awaits_removal_without_attaching() {
    use std::fs;

    let (dir, docker) = fake_docker();
    fs::write(dir.path().join("pause"), "").unwrap();
    let launcher = DockerLauncher {
        // Do not let the Drop fallback hide missing awaited removal.
        after_create: Some(|owner, _| owner.armed = false),
        ..DockerLauncher::new(&format!("revu-worker@sha256:{}", "a".repeat(64))).unwrap()
    };
    let cancel = CancellationToken::new();
    let cancel_during_create = async {
        tokio::time::timeout(Duration::from_secs(10), async {
            while !dir.path().join("creating").exists() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("create reached fixture barrier");
        cancel.cancel();
        fs::write(dir.path().join("release"), "").unwrap();
    };
    let launch = launcher.start_on(docker, run(), cancel.clone(), None);
    tokio::pin!(launch);
    tokio::select! {
        result = &mut launch => match result {
            Err(error) => panic!("launch failed before cancellation: {}", error.0),
            Ok(_) => panic!("launch completed before cancellation"),
        },
        () = cancel_during_create => {}
    }
    let result = launch.await;
    assert_eq!(
        result.err().expect("cancelled launch must fail").0,
        CANCELLED.0
    );
    assert_eq!(
        std::fs::read_to_string(dir.path().join("calls")).unwrap(),
        format!("ls\ncreate\nls\nrm {:064}\nls\n", 2),
    );
    assert!(!dir.path().join("owned").exists());
}

// ci/hosted-containment.sh runs this test only with a preloaded image and dummy source.
#[tokio::test]
#[ignore = "requires qualified local Linux Docker and a preloaded worker image"]
async fn hosted_real_containment() {
    let image =
        std::env::var("REVU_CONTAINMENT_IMAGE").expect("set preloaded digest-pinned worker image");
    let marker = std::env::var_os("REVU_CONTAINMENT_MARKER").expect("set dummy host marker path");
    let marker = Path::new(&marker);
    let host_bytes = b"revu hosted containment dummy marker\n";
    assert_eq!(std::fs::read(marker).expect("host marker"), host_bytes);
    let launcher = DockerLauncher::new(&image).expect("pinned image reference");

    let id = run();
    let cancel = CancellationToken::new();
    let mut session = launcher
        .start(id.clone(), cancel.clone(), Some(marker))
        .await
        .expect("verified Linux daemon, preloaded worker image, inspect and runtime containment");
    let docker = session.owner.docker.clone();
    let result = session.materialize(dummy(id.clone()), cancel).await;
    Box::new(session)
        .cleanup()
        .await
        .expect("verified container removal");
    docker.verify_no_owned().await.expect("no leftover workers");
    let result = result.expect("bounded dummy evidence");
    assert_eq!(result.run, id);
    assert_eq!(
        result.diff,
        "diff --git a/dummy.txt b/dummy.txt\n--- /dev/null\n+++ b/dummy.txt\n@@ -0,0 +1 @@\n+hello\n"
    );
    assert_eq!(
        std::fs::read(marker).expect("host marker unchanged"),
        host_bytes
    );

    let id = run();
    let cancel = CancellationToken::new();
    let mut session = launcher
        .launch(id.clone(), cancel.clone())
        .await
        .expect("fresh isolated worker for cancellation");
    cancel.cancel();
    let result = session.materialize(dummy(id), cancel).await;
    session
        .cleanup()
        .await
        .expect("verified cancellation cleanup");
    docker.verify_no_owned().await.expect("no leftover workers");
    assert_eq!(result.unwrap_err().0, CANCELLED.0);

    let startup_cancel = DockerLauncher {
        after_create: Some(|owner, cancel| {
            // Keep best-effort Drop from masking a missing awaited removal.
            owner.armed = false;
            cancel.cancel();
        }),
        ..DockerLauncher::new(&image).expect("pinned image reference")
    };
    let id = run();
    let name = format!("revu-hosted-{}", id.run_id);
    let error = match startup_cancel.launch(id, CancellationToken::new()).await {
        Err(error) => error,
        Ok(session) => {
            session.cleanup().await.expect("unexpected worker removal");
            panic!("startup cancellation returned a ready worker");
        }
    };
    // Observe absence before any subsequent launch can reap orphans.
    let removal = docker.verify_no_owned().await;
    if removal.is_err() {
        docker
            .remove_verified(&name)
            .await
            .expect("fixture teardown");
    }
    removal.expect("failed launch must verify removal before returning");
    assert_eq!(error.0, CANCELLED.0);

    let mut abandoned = launcher
        .start(run(), CancellationToken::new(), Some(marker))
        .await
        .expect("worker for crash recovery fixture");
    let name = abandoned.owner.name.clone();
    abandoned.owner.armed = false; // Simulate abrupt controller exit without Drop cleanup.
    drop(abandoned);
    let recovery = launcher
        .start(run(), CancellationToken::new(), Some(marker))
        .await
        .expect("launch after orphan recovery");
    assert_ne!(name, recovery.owner.name);
    Box::new(recovery)
        .cleanup()
        .await
        .expect("verified recovery cleanup");
    docker.verify_no_owned().await.expect("no leftover workers");
}
