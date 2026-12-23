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
  verify)
    test "$(cat checked.txt)" = edited
    printf 'verification ok\n';;
  linter)
    test "$1" = 'a; echo NOT_EXECUTED'
    printf '/app/checked.txt:1: example\n'
    exit 7;;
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
            String::from_utf8_lossy(&result.stdout)
                .lines()
                .any(|line| line == self.marker),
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
    let result = checkout.finished("linter", &["a; echo NOT_EXECUTED"]).await;
    assert_eq!(result.exit_code, Some(7));
    assert!(String::from_utf8_lossy(&result.stdout).contains("/app/checked.txt:1: example"));
    fs::write(checkout.dir.path().join("checked.txt"), "edited").unwrap();
    let result = checkout.finished("verify", &[]).await;
    assert_eq!(result.exit_code, Some(0));
    assert!(String::from_utf8_lossy(&result.stdout).contains("verification ok"));
    let result = run(
        &image(),
        &["/does-not-exist".into()],
        checkout.dir.path(),
        Duration::from_secs(10),
        LIMIT,
        &CancellationToken::new(),
    )
    .await;
    assert!(
        matches!(result.outcome, SandboxOutcome::Unavailable(_)),
        "{result:?}"
    );
    assert!(result.removal_confirmed);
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
        let deadline = Instant::now() + Duration::from_secs(20);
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
                    return Some(listener);
                }
                Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                    std::thread::sleep(Duration::from_millis(20))
                }
                Err(error) => panic!("listener: {error}"),
            }
        }
        None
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
    // Keep the same listener open for the denied request.
    let _listener = thread.join().unwrap().expect("control reached listener");
    let checkout = Checkout::new();
    let result = checkout.finished("network", &[&address]).await;
    assert_eq!(result.exit_code, Some(0), "{result:?}");
    assert!(String::from_utf8_lossy(&result.stdout).contains("network blocked"));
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
    assert!(
        names().is_empty(),
        "do not run stale recovery proof alongside other sandbox processes"
    );
    let (old, created_at) = created(true);
    let (unlabelled, _) = created(false);
    tokio::time::sleep(Duration::from_secs(3)).await;
    let (young, _) = created(true);
    let current = names();
    assert!(
        current
            .iter()
            .all(|name| name == &old.0 || name == &young.0)
    );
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
