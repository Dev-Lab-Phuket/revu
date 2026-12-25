use super::*;
use std::{fs, os::unix::fs::PermissionsExt};

struct Fixture {
    dir: tempfile::TempDir,
    source: tempfile::TempDir,
}

impl Fixture {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let source = tempfile::tempdir().unwrap();
        let executable = dir.path().join("docker");
        fs::write(&executable, r#"#!/bin/sh
id=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
young=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb
case "$1 $2" in
  'info --format')
    [ -z "${REVU_SANDBOX_TEST_CLIENT_SECRET+x}${HTTPS_PROXY+x}" ] || exit 1
    printf 'linux true true true true true 8 ["name=seccomp,profile=builtin"]\n'
    [ "$MODE" != bad_clock ] || { printf 'invalid clock\n'; exit 0; }
    printf '2000-01-01T01:00:00Z\n';;
  'image inspect')
    [ "$MODE" != missing ] || exit 1
    printf '{"Id":"sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","Config":{}}\n';;
  'container create')
    printf 'created\n' >> "$STATE/creates"
    [ "$MODE" != lost_create ] || exit 1
    shift 2
    while [ "$#" -gt 0 ]; do
      case "$1" in
        --name) shift; printf '%s\n' "$1" > "$STATE/name";;
        revu-started-*) printf '%s\n' "$1" > "$STATE/marker";;
      esac
      shift
    done
    printf '%s\n' "$id";;
  'container start')
    /bin/cat "$STATE/marker" >&2
    printf 'out'; printf 'err' >&2; exit 7;;
  'container inspect')
    if [ "$MODE" = stale ]; then
      case "$6" in
        "$id") printf '%s 2000-01-01T00:00:00Z\n' "$id";;
        "$young") printf '%s 2000-01-01T00:59:00Z\n' "$young";;
        *) exit 1;;
      esac
    else
      printf '{"Running":false,"OOMKilled":false,"ExitCode":7,"Error":""}\n'
    fi;;
  'container ls')
    case "$6" in
      label=*)
        if [ "$MODE" = slow_ready ]; then
          printf 'started\n' > "$STATE/ready-started"
          exec /bin/sleep 14
        elif [ "$MODE" = stale ]; then
          printf '%s old\n%s young\n' "$id" "$young"
        elif [ -f "$STATE/name" ]; then
          printf '%s %s\n' "$id" "$(/bin/cat "$STATE/name")"
        fi;;
      "id=$id")
        if [ "$MODE" = stale ]; then
          [ -f "$STATE/removed" ] || printf '%s\n' "$id"
        else
          [ ! -f "$STATE/name" ] || printf '%s\n' "$id"
        fi;;
      "id=$young") printf '%s\n' "$young";;
      *) exit 1;;
    esac;;
  'container rm')
    [ "$6" = "$id" ] && [ "$MODE" != fail_remove ] || exit 1
    if [ "$MODE" = stale ]; then
      printf '%s\n' "$6" > "$STATE/removed"
    else
      /bin/rm -f "$STATE/name"
    fi;;
  *) exit 1;;
esac
"#).unwrap();
        fs::set_permissions(&executable, fs::Permissions::from_mode(0o700)).unwrap();
        Self { dir, source }
    }

    fn docker(&self, mode: &str) -> Docker {
        Docker::fixture(
            self.dir.path().join("docker"),
            vec![
                ("STATE".into(), self.dir.path().as_os_str().into()),
                ("MODE".into(), mode.into()),
            ],
        )
    }

    async fn run(
        &self,
        mode: &str,
        timeout: Duration,
        limit: usize,
        cancel: &CancellationToken,
        pending: &mut Option<PendingRemoval>,
    ) -> SandboxResult {
        execute(
            &self.docker(mode),
            2,
            "image".into(),
            vec!["tool".into()],
            self.source.path().canonicalize().unwrap(),
            Instant::now() + timeout,
            limit,
            cancel,
            pending,
        )
        .await
    }

    fn absent(&self) {
        assert!(!self.dir.path().join("name").exists());
    }
}

#[tokio::test]
async fn interrupted_readiness_is_not_cached() {
    let f = Fixture::new();
    let cache = Readiness::new();
    let cancel = CancellationToken::new();
    let deadline = Instant::now() + Duration::from_secs(10);
    let started = f.dir.path().join("ready-started");
    let (result, ()) = tokio::join!(
        ready(&cache, &cancel, deadline, || Ok(f.docker("slow_ready"))),
        async {
            tokio::time::timeout_at(deadline, async {
                while !started.exists() {
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
            })
            .await
            .expect("Docker stale-container lookup started");
            cancel.cancel();
        },
    );
    assert_eq!(result.err().unwrap().outcome, SandboxOutcome::Cancelled);
    assert!(cache.get().is_none());

    let cancel = CancellationToken::new();
    let deadline = Instant::now() + Duration::from_millis(200);
    let result = ready(&cache, &cancel, deadline, || Ok(f.docker("slow_ready"))).await;
    assert_eq!(result.err().unwrap().outcome, SandboxOutcome::TimedOut);
    assert!(cache.get().is_none());

    let deadline = Instant::now() + Duration::from_secs(5);
    let (_, cpus) = ready(&cache, &cancel, deadline, || Ok(f.docker("normal")))
        .await
        .unwrap();
    assert_eq!(*cpus, 2);
}

#[tokio::test]
async fn docker_client_does_not_inherit_host_environment() {
    const SECRET: &str = "REVU_SANDBOX_TEST_CLIENT_SECRET";
    const PROXY: &str = "https://dummy.invalid:8080";
    if std::env::var(SECRET).as_deref() == Ok("dummy secret") {
        assert_eq!(std::env::var("HTTPS_PROXY").as_deref(), Ok(PROXY));
        assert_eq!(Fixture::new().docker("normal").ready().await.unwrap(), 2);
        return;
    }
    let child = std::process::Command::new(std::env::current_exe().unwrap())
        .args([
            "--exact",
            "sandbox::tests::docker_client_does_not_inherit_host_environment",
        ])
        .env_clear()
        .env(SECRET, "dummy secret")
        .env("HTTPS_PROXY", PROXY)
        .output()
        .unwrap();
    let stdout = String::from_utf8_lossy(&child.stdout);
    assert!(
        child.status.success() && stdout.contains("1 passed"),
        "{stdout}\n{}",
        String::from_utf8_lossy(&child.stderr)
    );
}

#[tokio::test]
async fn missing_docker_and_image() {
    let f = Fixture::new();
    let missing = Docker::fixture(f.dir.path().join("missing"), vec![]);
    assert!(missing.ready().await.unwrap_err().contains("unavailable"));
    let result = f
        .run(
            "missing",
            Duration::from_secs(5),
            100,
            &CancellationToken::new(),
            &mut None,
        )
        .await;
    assert!(
        matches!(result.outcome, SandboxOutcome::Unavailable(ref reason) if reason.contains("docker pull"))
    );
    f.absent();
}

#[tokio::test]
async fn completion_at_exact_output_limit() {
    let f = Fixture::new();
    let result = f
        .run(
            "normal",
            Duration::from_secs(5),
            6,
            &CancellationToken::new(),
            &mut None,
        )
        .await;
    assert_eq!(result.outcome, SandboxOutcome::Finished);
    assert_eq!(result.exit_code, Some(7));
    assert_eq!(result.stdout, b"out");
    assert_eq!(result.stderr, b"err");
    assert!(result.removal_confirmed);
    f.absent();
}

#[tokio::test]
async fn unconfirmed_removal_blocks_creation_until_cleanup_succeeds() {
    let f = Fixture::new();
    let cancel = CancellationToken::new();
    let timeout = Duration::from_secs(5);
    let mut pending = None;
    let result = f
        .run("fail_remove", timeout, 100, &cancel, &mut pending)
        .await;
    assert!(!result.removal_confirmed);
    assert_eq!(result.exit_code, None);
    assert!(
        matches!(result.outcome, SandboxOutcome::Unavailable(ref reason) if reason.contains("removal"))
    );
    assert!(f.dir.path().join("name").exists());

    let result = f
        .run("fail_remove", timeout, 100, &cancel, &mut pending)
        .await;
    assert!(!result.removal_confirmed);
    assert!(
        matches!(result.outcome, SandboxOutcome::Unavailable(reason) if reason.contains("previous sandbox"))
    );
    let creates = f.dir.path().join("creates");
    assert_eq!(fs::read_to_string(&creates).unwrap(), "created\n");

    let result = f.run("normal", timeout, 100, &cancel, &mut pending).await;
    assert_eq!(result.outcome, SandboxOutcome::Finished);
    assert!(result.removal_confirmed && pending.is_none());
    assert_eq!(fs::read_to_string(creates).unwrap(), "created\ncreated\n");
    f.absent();
}

#[tokio::test]
async fn create_spawn_failure_does_not_block_the_next_run() {
    let f = Fixture::new();
    let cancel = CancellationToken::new();
    let timeout = Duration::from_secs(5);
    let mut pending = None;
    // Only create receives argv. An embedded NUL makes spawning the client fail.
    let result = execute(
        &f.docker("normal"),
        2,
        "image".into(),
        vec!["tool".into(), "invalid\0argument".into()],
        f.source.path().canonicalize().unwrap(),
        Instant::now() + timeout,
        100,
        &cancel,
        &mut pending,
    )
    .await;
    assert_eq!(
        result.outcome,
        SandboxOutcome::Unavailable("could not start Docker client for container create".into())
    );
    assert!(result.removal_confirmed && pending.is_none());
    assert!(!f.dir.path().join("creates").exists());

    let result = f.run("normal", timeout, 100, &cancel, &mut pending).await;
    assert_eq!(result.outcome, SandboxOutcome::Finished);
    assert!(result.removal_confirmed && pending.is_none());
}

#[tokio::test]
async fn ambiguous_create_is_not_cleared_by_a_missing_name() {
    let f = Fixture::new();
    let cancel = CancellationToken::new();
    let timeout = Duration::from_secs(5);
    let mut pending = None;
    let result = f
        .run("lost_create", timeout, 100, &cancel, &mut pending)
        .await;
    assert!(!result.removal_confirmed);
    f.absent();
    let result = f.run("normal", timeout, 100, &cancel, &mut pending).await;
    assert!(!result.removal_confirmed);
    assert_eq!(
        fs::read_to_string(f.dir.path().join("creates")).unwrap(),
        "created\n"
    );
}

#[tokio::test]
async fn stale_recovery_uses_engine_clock_and_container_identity() {
    let f = Fixture::new();
    assert_eq!(f.docker("stale").ready().await.unwrap(), 2);
    assert_eq!(
        fs::read_to_string(f.dir.path().join("removed")).unwrap(),
        "a".repeat(64) + "\n"
    );
    assert_eq!(
        f.docker("bad_clock").ready().await.unwrap_err(),
        "Docker engine clock unavailable"
    );
}
