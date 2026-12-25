//! Opt-in containment tests against the owner's real Docker engine and pinned local image.
use std::{
    fs,
    io::{Read, Write},
    net::TcpListener,
    os::unix::{
        fs::{PermissionsExt, symlink},
        net::UnixListener,
    },
    path::Path,
    process::{Command, Output},
    time::{Duration, Instant},
};

use chrono::{DateTime, Utc};
use revu_engine::sandbox::{SandboxOutcome, SandboxResult, reap_stale_for_test, run};
use tokio_util::sync::CancellationToken;

const LIMIT: usize = 16 * 1024;
const SCRIPT: &str = r#"#!/bin/sh
set -eu
marker=$1
mode=$2
shift 2
printf '%s\n' "$marker"
case "$mode" in
  isolation)
    test "$(id -u)" = 65532
    test "$(id -g)" = 65532
    test "$(pwd)" = /app
    test "$HOME" = /tmp/home
    test "$TMPDIR" = /tmp
    test "$LANG" = C.UTF-8
    test "$LC_ALL" = C.UTF-8
    test ! -e "$1"
    test ! -e "$2"
    test ! -e /var/run/docker.sock
    test ! -e /run/docker.sock
    test -L external
    test ! -e external
    test ! -e .git
    test ! -e nested/.git
    test -z "${REVU_SANDBOX_TEST_SECRET+x}"
    test -z "$HTTP_PROXY$HTTPS_PROXY$FTP_PROXY$ALL_PROXY$NO_PROXY$http_proxy$https_proxy$ftp_proxy$all_proxy$no_proxy"
    grep -q '^CapEff:[[:space:]]*0000000000000000$' /proc/self/status
    grep -q '^CapBnd:[[:space:]]*0000000000000000$' /proc/self/status
    grep -q '^NoNewPrivs:[[:space:]]*1$' /proc/self/status
    grep -q '^Seccomp:[[:space:]]*2$' /proc/self/status
    grep -q ' / .* ro[, ]' /proc/mounts
    ! touch /sandbox-write
    test "$(ulimit -n)" = 4096
    test "$(ulimit -c)" = 0
    test -x ./hostile.sh
    test "$(cat checked.txt)" = original
    printf 'changed' > checked.txt
    printf 'new' > new.txt
    printf 'temp' > /tmp/test
    test "$(cat checked.txt)" = changed
    test "$(ls /sys/class/net)" = lo
    if read line; then exit 90; fi
    printf 'isolated\n';;
  network)
    test "$(ls /sys/class/net)" = lo
    ! wget -T 3 -qO- "$1"
    printf 'network blocked\n';;
  detached)
    setsid sh -c 'printf ready > /tmp/child-ready; exec sleep 60' </dev/null >/dev/null 2>&1 &
    child=$!
    i=0
    while [ ! -e /tmp/child-ready ] && [ "$i" -lt 50 ]; do sleep 0.1; i=$((i+1)); done
    test "$(cat /tmp/child-ready)" = ready
    kill -0 "$child"
    printf 'child=%s\n' "$child";;
  wait)
    printf '%s' "$marker" > /tmp/marker
    trap '' TERM INT
    while :; do sleep 1; done;;
  flood)
    printf '%s\n' "$marker" >&2
    while :; do printf '0123456789'; printf 'abcdefghij' >&2; done;;
  tmpfs)
    test "$(cat /sys/fs/cgroup/memory.max)" = 4294967296
    test "$(cat /sys/fs/cgroup/memory.swap.max)" = 0
    test "$(cat /sys/fs/cgroup/pids.max)" = 512
    # Exceed each tmpfs's bound with actual writes; a failed write must report ENOSPC.
    if dd if=/dev/zero of=/tmp/fill bs=1M count=513 2>/app/tmp-error; then exit 91; fi
    grep -qi 'no space left' /app/tmp-error
    rm /tmp/fill
    if dd if=/dev/zero of=/app/fill bs=1M count=2049 2>/tmp/app-error; then exit 92; fi
    grep -qi 'no space left' /tmp/app-error
    rm /app/fill
    printf 'tmpfs enforced\n';;
  pids)
    test "$(cat /sys/fs/cgroup/pids.max)" = 512
    # Keep the children bounded and short-lived, even if the assertion fails.
    i=0
    while [ "$i" -lt 520 ]; do sleep 30 & i=$((i+1)); done
    printf 'unexpectedly exceeded pids limit\n'
    exit 93;;
  memory)
    test "$(cat /sys/fs/cgroup/memory.max)" = 4294967296
    test "$(cat /sys/fs/cgroup/memory.swap.max)" = 0
    # Charge tmpfs and anonymous memory to the same cgroup. The kernel must
    # terminate the workload rather than allow it to grow beyond 4 GiB.
    dd if=/dev/zero of=/app/fill bs=1M count=1900 2>/dev/null
    dd if=/dev/zero of=/tmp/fill bs=1M count=480 2>/dev/null
    v=$(dd if=/dev/zero bs=1M count=1 2>/dev/null | tr '\000' x)
    i=0
    while [ "$i" -lt 12 ]; do v=$v$v; i=$((i+1)); done
    printf 'unexpectedly exceeded memory limit\n'
    exit 94;;
  *) exit 95;;
esac
"#;

fn image() -> String {
    std::env::var("REVU_SANDBOX_TEST_IMAGE")
        .expect("run ci/sandbox-containment.sh with a local image")
}

fn docker(args: &[&str]) -> Output {
    Command::new("docker")
        .env_remove("DOCKER_DEFAULT_PLATFORM")
        .args(args)
        .output()
        .expect("Docker client")
}

fn success(args: &[&str]) -> String {
    let result = docker(args);
    assert!(
        result.status.success(),
        "Docker {args:?}: {}",
        String::from_utf8_lossy(&result.stderr)
    );
    String::from_utf8(result.stdout).unwrap()
}

fn names() -> Vec<String> {
    success(&[
        "ps",
        "-a",
        "--filter",
        "label=io.revu.sandbox=1",
        "--format",
        "{{.Names}}",
    ])
    .lines()
    .map(str::to_owned)
    .collect()
}

fn own_name(marker: &str) -> Option<String> {
    success(&[
        "ps",
        "-a",
        "--no-trunc",
        "--filter",
        "label=io.revu.sandbox=1",
        "--format",
        "{{.Names}} {{.Command}}",
    ])
    .lines()
    .find(|line| line.contains(marker))
    .and_then(|line| line.split_once(' '))
    .map(|(name, _)| name.to_owned())
}

struct Checkout {
    dir: tempfile::TempDir,
    marker: String,
}

impl Checkout {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("hostile.sh"), SCRIPT).unwrap();
        fs::set_permissions(
            dir.path().join("hostile.sh"),
            fs::Permissions::from_mode(0o755),
        )
        .unwrap();
        fs::write(dir.path().join("checked.txt"), "original").unwrap();
        fs::write(dir.path().join(".git"), "secret gitdir").unwrap();
        fs::create_dir_all(dir.path().join("nested/.git")).unwrap();
        Self {
            dir,
            marker: uuid::Uuid::new_v4().to_string(),
        }
    }

    fn argv(&self, mode: &str, extra: &[&str]) -> Vec<String> {
        ["./hostile.sh", &self.marker, mode]
            .into_iter()
            .chain(extra.iter().copied())
            .map(str::to_owned)
            .collect()
    }

    async fn run(
        &self,
        mode: &str,
        extra: &[&str],
        timeout: Duration,
        limit: usize,
        cancel: &CancellationToken,
    ) -> SandboxResult {
        run(
            &image(),
            &self.argv(mode, extra),
            self.dir.path(),
            timeout,
            limit,
            cancel,
        )
        .await
    }

    fn proof(&self, result: &SandboxResult) {
        assert!(result.removal_confirmed, "{result:?}");
        assert!(
            [&result.stdout, &result.stderr].iter().any(|stream| {
                String::from_utf8_lossy(stream)
                    .lines()
                    .any(|line| line == self.marker)
            }),
            "hostile script did not prove execution: {result:?}"
        );
        assert!(own_name(&self.marker).is_none(), "sandbox still present");
    }

    async fn finished(&self, mode: &str, extra: &[&str]) -> SandboxResult {
        let result = self
            .run(
                mode,
                extra,
                Duration::from_secs(90),
                LIMIT,
                &CancellationToken::new(),
            )
            .await;
        self.proof(&result);
        assert_eq!(result.outcome, SandboxOutcome::Finished, "{result:?}");
        result
    }
}

#[tokio::test]
#[ignore = "requires real Docker"]
async fn host_isolation_and_normal_commands() {
    assert!(
        std::env::var_os("REVU_SANDBOX_TEST_SECRET").is_some(),
        "use the containment script"
    );
    let host = tempfile::tempdir().unwrap();
    let secret = host.path().join("secret");
    let socket = host.path().join("socket");
    fs::write(&secret, "dummy host secret").unwrap();
    let _socket = UnixListener::bind(&socket).unwrap();
    for (path, mode) in [(host.path(), 0o755), (&secret, 0o644), (&socket, 0o777)] {
        fs::set_permissions(path, fs::Permissions::from_mode(mode)).unwrap();
    }
    let mount = format!(
        "type=bind,source={},target=/probe,readonly",
        host.path().display()
    );
    assert_eq!(
        success(&[
            "run",
            "--rm",
            "--pull=never",
            "--network=none",
            "--user=65532:65532",
            "--mount",
            &mount,
            "--entrypoint=/bin/sh",
            &image(),
            "-ec",
            "test -S /probe/socket; cat /probe/secret",
        ]),
        "dummy host secret"
    );
    let checkout = Checkout::new();
    symlink(&secret, checkout.dir.path().join("external")).unwrap();
    let result = checkout
        .finished(
            "isolation",
            &[secret.to_str().unwrap(), socket.to_str().unwrap()],
        )
        .await;
    assert_eq!(result.exit_code, Some(0), "{result:?}");
    assert_eq!(
        fs::read_to_string(checkout.dir.path().join("checked.txt")).unwrap(),
        "original"
    );
    assert!(!checkout.dir.path().join("new.txt").exists());
    assert_eq!(fs::read_to_string(secret).unwrap(), "dummy host secret");
    let broken = checkout.dir.path().join("broken.sh");
    fs::write(&broken, "#!/no-such-interpreter\nexit 0\n").unwrap();
    fs::set_permissions(&broken, fs::Permissions::from_mode(0o755)).unwrap();
    for executable in ["/does-not-exist", "./broken.sh"] {
        let result = run(
            &image(),
            &[executable.into()],
            checkout.dir.path(),
            Duration::from_secs(10),
            LIMIT,
            &CancellationToken::new(),
        )
        .await;
        assert!(
            matches!(result.outcome, SandboxOutcome::Unavailable(ref reason) if reason.contains("did not start")),
            "{executable}: {result:?}"
        );
        assert_eq!(result.exit_code, None);
        assert!(result.removal_confirmed);
    }
}

#[tokio::test]
#[ignore = "requires real Docker"]
async fn static_stage_and_fix_verification_use_real_sandbox() {
    use revu_core::types::{ReviewInput, ReviewMode, StaticStatus};
    use revu_engine::{
        fix::verify::{DockerSandbox, VerifyStatus, run_fix_verify},
        stages::r#static::{
            StaticRunnerKind, StaticStageOptions, StaticToolConfig, run_static_stage,
        },
    };

    let checkout = Checkout::new();
    let root = checkout.dir.path();
    fs::write(root.join("~lint.txt"), "real file with an unsupported path").unwrap();
    fs::write(
        root.join("check.sh"),
        r#"#!/bin/sh
set -eu
marker=$1
mode=$2
shift 2
test "$(pwd)" = /app
test "$(id -u)" = 65532
test "$(ls /sys/class/net)" = lo
test ! -e .git
test -z "${REVU_SANDBOX_TEST_SECRET+x}"
case "$mode" in
  check)
    test "$#" = 2
    test "$1" = --
    test "$2" = checked.txt
    test "$(cat checked.txt)" = original
    printf 'changed by tool' > checked.txt
    touch forged.txt
    printf '[{"filePath":"/app/checked.txt","messages":[{"line":1,"severity":2,"ruleId":"example","message":"%s"}]},{"filePath":"/app/forged.txt","messages":[{"line":1,"message":"forged"}]},{"filePath":"/app/~lint.txt","messages":[{"line":1,"message":"unsupported path"}]}]\n' "$marker"
    exit 7;;
  verify)
    test "$(cat checked.txt)" = edited
    printf 'changed by verifier' > checked.txt
    touch forged.txt
    printf '%s\n' "$marker";;
  *) exit 95;;
esac
"#,
    )
    .unwrap();
    fs::set_permissions(root.join("check.sh"), fs::Permissions::from_mode(0o755)).unwrap();
    let image = image();
    let cancel = CancellationToken::new();
    let tool = StaticToolConfig {
        name: "containment".into(),
        runner: StaticRunnerKind::Docker,
        cmd: Some(format!("./check.sh {} check {{files}}", checkout.marker)),
        image: Some(image.clone()),
        source: None,
        artifact: None,
        format: Some("eslint-json".into()),
        check: None,
    };
    for mode in [ReviewMode::Pr, ReviewMode::Branch] {
        let input = ReviewInput {
            repo: "fixture/revu".into(),
            cwd: root.to_str().unwrap().into(),
            mode,
            pr: (mode == ReviewMode::Pr).then_some(17),
            base_sha: "b".repeat(40),
            head_sha: "a".repeat(40),
            hunks: vec![],
            changed_files: vec!["checked.txt".into()],
            author_instructions: None,
            source_snapshot: None,
        };
        let results = run_static_stage(
            std::slice::from_ref(&tool),
            &input,
            StaticStageOptions {
                cancel: Some(&cancel),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        let row = results.iter().find(|row| row.tool == tool.name).unwrap();
        assert_eq!(row.status, StaticStatus::Ok, "{row:?}");
        assert_eq!(row.detail.as_deref(), Some("exited 7"));
        assert_eq!(row.findings.len(), 1);
        assert_eq!(row.findings[0].file, "checked.txt");
        assert_eq!(row.findings[0].body, checkout.marker);
        assert_eq!(
            fs::read_to_string(root.join("checked.txt")).unwrap(),
            "original"
        );
        assert!(!root.join("forged.txt").exists());
        assert!(own_name(&checkout.marker).is_none());
    }

    fs::write(root.join("checked.txt"), "edited").unwrap();
    let result = run_fix_verify(
        &DockerSandbox,
        &format!("./check.sh {} verify", checkout.marker),
        &image,
        root,
        Duration::from_secs(30),
        &cancel,
    )
    .await;
    assert_eq!(result.status, VerifyStatus::Passed, "{result:?}");
    assert_eq!(result.output.trim(), checkout.marker);
    assert_eq!(
        fs::read_to_string(root.join("checked.txt")).unwrap(),
        "edited"
    );
    assert!(!root.join("forged.txt").exists());
    assert!(own_name(&checkout.marker).is_none());
}

#[tokio::test]
#[ignore = "requires real Docker"]
async fn network_is_disabled_with_working_control() {
    let listener = TcpListener::bind("0.0.0.0:0").unwrap();
    listener.set_nonblocking(true).unwrap();
    let address = format!(
        "http://host.docker.internal:{}/probe",
        listener.local_addr().unwrap().port()
    );
    let marker = uuid::Uuid::new_v4().to_string();
    let body = marker.clone();
    let thread = std::thread::spawn(move || {
        let mut deadline = Instant::now() + Duration::from_secs(20);
        let mut requests = 0;
        while Instant::now() < deadline {
            match listener.accept() {
                Ok((mut stream, _)) => {
                    // BSD can inherit nonblocking mode from the listening socket.
                    stream.set_nonblocking(false).unwrap();
                    stream
                        .set_read_timeout(Some(Duration::from_secs(5)))
                        .unwrap();
                    let mut request = Vec::new();
                    let mut chunk = [0; 256];
                    while !request.ends_with(b"\r\n\r\n") {
                        let n = stream.read(&mut chunk).unwrap();
                        assert!(
                            n > 0 && request.len() + n <= 4096,
                            "invalid control request"
                        );
                        request.extend_from_slice(&chunk[..n]);
                    }
                    assert!(request.starts_with(b"GET /probe "));
                    write!(
                        stream,
                        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body.len(),
                        body
                    )
                    .unwrap();
                    requests += 1;
                    if requests == 2 {
                        break;
                    }
                    deadline = Instant::now() + Duration::from_secs(15);
                }
                Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                    std::thread::sleep(Duration::from_millis(20))
                }
                Err(error) => panic!("listener: {error}"),
            }
        }
        requests
    });
    let image = image();
    let mut args = vec![
        "run",
        "--rm",
        "--pull=never",
        "--network=bridge",
        "--memory=128m",
        "--pids-limit=32",
    ];
    if cfg!(target_os = "linux") {
        args.extend(["--add-host", "host.docker.internal:host-gateway"]);
    }
    args.extend([
        "--env",
        "HTTP_PROXY=",
        "--env",
        "http_proxy=",
        "--env",
        "ALL_PROXY=",
        "--env",
        "all_proxy=",
        "--entrypoint=/bin/sh",
        &image,
        "-c",
        "exec wget -T 10 -qO- \"$1\"",
        "control",
        &address,
    ]);
    let control = success(&args);
    assert_eq!(
        control, marker,
        "network-enabled Docker control must reach the test listener"
    );
    let checkout = Checkout::new();
    let result = checkout.finished("network", &[&address]).await;
    assert_eq!(result.exit_code, Some(0), "{result:?}");
    assert!(String::from_utf8_lossy(&result.stdout).contains("network blocked"));
    assert_eq!(
        thread.join().unwrap(),
        1,
        "only the control may reach the listener"
    );
}

#[tokio::test]
#[ignore = "requires real Docker"]
async fn resource_limits_are_enforced() {
    let checkout = Checkout::new();
    let result = checkout.finished("tmpfs", &[]).await;
    assert_eq!(result.exit_code, Some(0), "{result:?}");
    assert!(String::from_utf8_lossy(&result.stdout).contains("tmpfs enforced"));
    let result = checkout.finished("pids", &[]).await;
    assert_ne!(result.exit_code, Some(0), "{result:?}");
    assert!(
        !String::from_utf8_lossy(&result.stdout).contains("unexpectedly exceeded"),
        "{result:?}"
    );
    assert!(
        String::from_utf8_lossy(&result.stderr).contains("fork"),
        "{result:?}"
    );
    let result = checkout
        .run(
            "memory",
            &[],
            Duration::from_secs(120),
            LIMIT,
            &CancellationToken::new(),
        )
        .await;
    checkout.proof(&result);
    assert_eq!(result.outcome, SandboxOutcome::OutOfMemory, "{result:?}");
}

#[tokio::test]
#[ignore = "requires real Docker"]
async fn success_timeout_cancellation_and_output_limit_remove_container() {
    let checkout = Checkout::new();
    let result = checkout.finished("detached", &[]).await;
    assert_eq!(result.exit_code, Some(0), "{result:?}");
    assert!(String::from_utf8_lossy(&result.stdout).contains("child="));
    let result = checkout
        .run(
            "wait",
            &[],
            Duration::from_secs(5),
            LIMIT,
            &CancellationToken::new(),
        )
        .await;
    checkout.proof(&result);
    assert_eq!(result.outcome, SandboxOutcome::TimedOut);
    let cancel = CancellationToken::new();
    let stop = async {
        tokio::time::sleep(Duration::from_secs(3)).await;
        cancel.cancel();
    };
    let (result, ()) = tokio::join!(
        checkout.run("wait", &[], Duration::from_secs(30), LIMIT, &cancel),
        stop
    );
    checkout.proof(&result);
    assert_eq!(result.outcome, SandboxOutcome::Cancelled);
    let result = checkout
        .run(
            "flood",
            &[],
            Duration::from_secs(30),
            1024,
            &CancellationToken::new(),
        )
        .await;
    checkout.proof(&result);
    assert_eq!(result.outcome, SandboxOutcome::OutputLimit);
    assert!(result.stdout.len() + result.stderr.len() <= 1024);
}

#[tokio::test]
#[ignore = "requires real Docker"]
async fn dropped_future_removes_running_container() {
    let checkout = Checkout::new();
    let cancel = CancellationToken::new();
    let image = image();
    let argv = checkout.argv("wait", &[]);
    let mut future = Box::pin(run(
        &image,
        &argv,
        checkout.dir.path(),
        Duration::from_secs(40),
        LIMIT,
        &cancel,
    ));
    let name = loop {
        tokio::select! {
            result = &mut future => panic!("sandbox finished before drop: {result:?}"),
            () = tokio::time::sleep(Duration::from_millis(100)) => {
                if let Some(name) = own_name(&checkout.marker) {
                    let marker = docker(&["exec", &name, "cat", "/tmp/marker"]);
                    if marker.status.success() && marker.stdout == checkout.marker.as_bytes() { break name; }
                }
            }
        }
    };
    drop(future);
    let deadline = Instant::now() + Duration::from_secs(20);
    while names().contains(&name) && Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert!(!names().contains(&name), "dropped future left {name}");
}

struct OwnedContainer(String);
impl Drop for OwnedContainer {
    fn drop(&mut self) {
        let _ = docker(&["rm", "-f", "-v", &self.0]);
    }
}

fn created(label: bool) -> (OwnedContainer, DateTime<Utc>) {
    let name = format!("revu-sandbox-test-{}", uuid::Uuid::new_v4());
    let image = image();
    let mut args = vec![
        "create",
        "--rm",
        "--pull=never",
        "--name",
        &name,
        "--network=none",
        "--memory=128m",
        "--pids-limit=32",
    ];
    if label {
        args.extend(["--label", "io.revu.sandbox=1"]);
    }
    args.extend([&image, "true"]);
    success(&args);
    let container = OwnedContainer(name);
    let time = success(&["inspect", "--format", "{{.Created}}", &container.0]);
    (
        container,
        DateTime::parse_from_rfc3339(time.trim())
            .unwrap()
            .with_timezone(&Utc),
    )
}

#[tokio::test]
#[ignore = "requires real Docker"]
async fn stale_recovery_uses_age_and_label() {
    let (unlabelled, _) = created(false);
    let (old, created_at) = created(true);
    tokio::time::sleep(Duration::from_secs(3)).await;
    let (young, _) = created(true);
    assert!(names().contains(&old.0));
    assert!(names().contains(&young.0));
    let checkout = tempfile::tempdir().unwrap();
    // The production sweep receives an injected clock to avoid a 45-minute test.
    reap_stale_for_test(
        Path::new(checkout.path()),
        created_at + chrono::Duration::minutes(45) + chrono::Duration::seconds(1),
        &[old.0.clone(), young.0.clone(), unlabelled.0.clone()],
    )
    .await
    .unwrap();
    assert!(!names().contains(&old.0));
    assert!(names().contains(&young.0));
    assert!(docker(&["inspect", &unlabelled.0]).status.success());
}
