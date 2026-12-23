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
case "$1 $2" in
  'image inspect')
    [ "$MODE" != missing ] || exit 1
    printf '{"Id":"sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","Config":{}}\n';;
  'container create')
    shift 2
    while [ "$#" -gt 0 ]; do
      case "$1" in
        --name) shift; printf '%s\n' "$1" > "$STATE/name";;
        revu-started-*) printf '%s\n' "$1" > "$STATE/marker";;
      esac
      shift
    done
    printf 'created\n';;
  'container start')
    /bin/cat "$STATE/marker" >&2
    case "$MODE" in
      hang) trap '' TERM INT; while :; do /bin/sleep 1; done;;
      flood) while :; do printf '0123456789'; printf 'abcdefghij' >&2; done;;
      oom) exit 137;;
      *) printf 'out'; printf 'err' >&2; exit 7;;
    esac;;
  'container inspect')
    if [ "$MODE" = oom ]; then
      printf '{"Running":false,"OOMKilled":true,"ExitCode":137,"Error":""}\n'
    else
      printf '{"Running":false,"OOMKilled":false,"ExitCode":7,"Error":""}\n'
    fi;;
  'container ls') [ ! -f "$STATE/name" ] || /bin/cat "$STATE/name";;
  'container rm') [ "$MODE" != fail_remove ] || exit 1; /bin/rm -f "$STATE/name";;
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
        )
        .await
    }

    fn absent(&self) {
        assert!(!self.dir.path().join("name").exists());
    }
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
        )
        .await;
    assert!(
        matches!(result.outcome, SandboxOutcome::Unavailable(ref reason) if reason.contains("docker pull"))
    );
    f.absent();
}

#[tokio::test]
async fn completion_and_oom_are_distinct() {
    let f = Fixture::new();
    let cancel = CancellationToken::new();
    let result = f.run("normal", Duration::from_secs(5), 6, &cancel).await;
    assert_eq!(result.outcome, SandboxOutcome::Finished);
    assert_eq!(result.exit_code, Some(7));
    assert_eq!(result.stdout, b"out");
    assert_eq!(result.stderr, b"err");
    assert!(result.removal_confirmed);
    f.absent();
    let result = f.run("oom", Duration::from_secs(5), 100, &cancel).await;
    assert_eq!(result.outcome, SandboxOutcome::OutOfMemory);
    assert!(result.removal_confirmed);
    f.absent();
}

#[tokio::test]
async fn timeout_cancellation_and_output_cap_remove_container() {
    let f = Fixture::new();
    let cancel = CancellationToken::new();
    let result = f.run("hang", Duration::from_secs(1), 100, &cancel).await;
    assert_eq!(result.outcome, SandboxOutcome::TimedOut);
    assert!(result.removal_confirmed);
    f.absent();
    let result = f.run("flood", Duration::from_secs(5), 100, &cancel).await;
    assert_eq!(result.outcome, SandboxOutcome::OutputLimit);
    assert!(result.stdout.len() + result.stderr.len() <= 100);
    assert!(result.removal_confirmed);
    f.absent();
    let run = f.run("hang", Duration::from_secs(10), 100, &cancel);
    let stop = async {
        while !f.dir.path().join("name").exists() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        cancel.cancel();
    };
    let (result, ()) = tokio::join!(run, stop);
    assert_eq!(result.outcome, SandboxOutcome::Cancelled);
    assert!(result.removal_confirmed);
    f.absent();
}

#[tokio::test]
async fn unconfirmed_removal_cannot_pass() {
    let f = Fixture::new();
    let result = f
        .run(
            "fail_remove",
            Duration::from_secs(5),
            100,
            &CancellationToken::new(),
        )
        .await;
    assert!(!result.removal_confirmed);
    assert_eq!(result.exit_code, None);
    assert!(
        matches!(result.outcome, SandboxOutcome::Unavailable(ref reason) if reason.contains("removal"))
    );
    assert!(f.dir.path().join("name").exists());
}
