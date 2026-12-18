#![cfg(feature = "test-support")]

use revu_core::test_support::{ChildLimits, TestContext};
use std::ffi::OsStr;
use std::fs;
use std::os::unix::fs::symlink;
use std::os::unix::process::ExitStatusExt;
use std::process::Command;
use std::thread;
use std::time::Duration;

#[test]
fn base_isolation_owned_paths_and_teardown() {
    let before = std::env::vars_os().collect::<std::collections::BTreeMap<_, _>>();
    let [a, b] = thread::scope(|scope| {
        let a = scope.spawn(|| TestContext::new().unwrap());
        let b = scope.spawn(|| TestContext::new().unwrap());
        [a.join().unwrap(), b.join().unwrap()]
    });
    for (a, b) in [
        (&a.home, &b.home),
        (&a.xdg_config, &b.xdg_config),
        (&a.xdg_data, &b.xdg_data),
        (&a.state, &b.state),
        (&a.repo, &b.repo),
    ] {
        assert_ne!(a, b);
    }
    for name in ["state.db", "state.db-wal", "state.db-shm"] {
        fs::write(b.root().join(name), name).unwrap();
    }
    let escape = a.root().join("escape");
    symlink(b.root(), &escape).unwrap();
    let dangling = a.root().join("dangling");
    symlink(b.root().join("does-not-exist"), &dangling).unwrap();
    for path in [
        b.state.clone(),
        escape.join("new.db"),
        dangling.join("new.db"),
    ] {
        assert!(a.assert_owned(&path).is_err());
    }
    assert!(a.assert_owned(&a.repo.join("new.db")).is_ok());
    let a_root = a.root().to_owned();
    a.close().unwrap();
    assert!(!a_root.exists());
    for name in ["state.db", "state.db-wal", "state.db-shm"] {
        assert_eq!(fs::read(b.root().join(name)).unwrap(), name.as_bytes());
    }
    assert_eq!(
        std::env::vars_os().collect::<std::collections::BTreeMap<_, _>>(),
        before
    );
}

fn args<'a>(words: &[&'a str]) -> Vec<&'a OsStr> {
    words.iter().copied().map(OsStr::new).collect()
}

#[test]
#[ignore = "invoked in the isolated child only"]
fn child_temp_directory_probe() {
    for name in [
        "HOME",
        "XDG_CONFIG_HOME",
        "XDG_DATA_HOME",
        "TMPDIR",
        "REVU_STATE_PATH",
        "CONTEXT7_API_KEY",
        "OPENAI_API_KEY",
        "HTTPS_PROXY",
        "GIT_DIR",
        "GIT_CONFIG_COUNT",
    ] {
        if let Some(value) = std::env::var_os(name) {
            println!("{name}={}", value.to_string_lossy());
        }
    }
    println!("cwd={}", std::env::current_dir().unwrap().display());
    println!("temp_api={}", std::env::temp_dir().display());
}

#[test]
fn base_isolation_child_environment_and_git() {
    let exe = std::env::current_exe().unwrap();
    let parent_fixture = TestContext::new().unwrap();
    let result = Command::new(exe)
        .args([
            "--ignored",
            "--exact",
            "seeded_environment_probe",
            "--nocapture",
        ])
        .env_clear()
        .current_dir(&parent_fixture.repo)
        .env("TMPDIR", parent_fixture.root())
        .env("CONTEXT7_API_KEY", "fixture")
        .env("OPENAI_API_KEY", "fixture")
        .env("HTTPS_PROXY", "fixture")
        .env("GIT_DIR", "fixture")
        .env("GIT_CONFIG_COUNT", "fixture")
        .output()
        .unwrap();
    assert!(
        result.status.success(),
        "{}\n{}",
        String::from_utf8_lossy(&result.stdout),
        String::from_utf8_lossy(&result.stderr)
    );
}

#[test]
#[ignore = "invoked with seeded ambient variables by the isolation test"]
fn seeded_environment_probe() {
    let fixture = TestContext::new().unwrap();
    let cwd = std::env::current_dir().unwrap();
    let exe = std::env::current_exe().unwrap();
    for key in [
        "CONTEXT7_API_KEY",
        "OPENAI_API_KEY",
        "HTTPS_PROXY",
        "GIT_DIR",
        "GIT_CONFIG_COUNT",
    ] {
        assert_eq!(std::env::var(key).as_deref(), Ok("fixture"));
    }
    let probe = fixture
        .spawn(
            exe,
            &args(&[
                "--ignored",
                "--exact",
                "child_temp_directory_probe",
                "--nocapture",
            ]),
            ChildLimits::default(),
        )
        .unwrap();
    let root = probe.root().to_owned();
    let result = probe.output().unwrap();
    assert!(result.status.success());
    let text = String::from_utf8(result.stdout).unwrap();
    for name in ["HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "TMPDIR"] {
        assert!(
            text.lines()
                .any(|l| l == format!("{name}={}", root.display())),
            "{text}"
        );
    }
    assert!(text.contains(&format!("REVU_STATE_PATH={}/state.db", root.display())));
    for key in [
        "CONTEXT7_API_KEY=",
        "OPENAI_API_KEY=",
        "HTTPS_PROXY=",
        "GIT_DIR=",
        "GIT_CONFIG_COUNT=",
    ] {
        assert!(!text.lines().any(|l| l.starts_with(key)));
    }
    assert!(text.contains(&format!("cwd={}", root.display())));
    assert!(text.contains(&format!("temp_api={}", root.display())));
    assert!(!root.exists());
    fixture.git(&["init", "-q"]).unwrap();
    fixture
        .git(&[
            "config",
            "remote.origin.url",
            "https://github.com/test/repo.git",
        ])
        .unwrap();
    assert!(fixture.repo.join(".git/config").is_file());
    assert_eq!(std::env::current_dir().unwrap(), cwd);
    assert_eq!(std::env::var("OPENAI_API_KEY").as_deref(), Ok("fixture"));
}

#[test]
fn base_isolation_cleans_descendants_after_success_and_timeout() {
    let fixture = TestContext::new().unwrap();
    for cleanup in ["drop", "cancel", "timeout"] {
        let script = if cleanup == "timeout" {
            "/bin/sleep 10 & echo $! > worker.pid; wait"
        } else {
            "/bin/sleep 10 </dev/null >/dev/null 2>&1 & echo $!; exit 0"
        };
        let mut child = fixture
            .spawn(
                "/bin/sh",
                &args(&["-c", script]),
                ChildLimits {
                    timeout: Duration::from_secs(1),
                    ..ChildLimits::default()
                },
            )
            .unwrap();
        let root = child.root().to_owned();
        let pid = if cleanup == "timeout" {
            let deadline = std::time::Instant::now() + Duration::from_secs(1);
            let pid = loop {
                if let Ok(text) = fs::read_to_string(root.join("worker.pid"))
                    && let Ok(pid) = text.trim().parse::<u32>()
                {
                    break pid;
                }
                assert!(std::time::Instant::now() < deadline, "worker never started");
                thread::sleep(Duration::from_millis(10));
            };
            assert_eq!(
                child.wait_output().unwrap_err().kind(),
                std::io::ErrorKind::TimedOut
            );
            drop(child);
            pid
        } else {
            let output = child.wait_output().unwrap();
            assert!(output.status.success());
            let pid = std::str::from_utf8(&output.stdout)
                .unwrap()
                .trim()
                .parse::<u32>()
                .unwrap();
            if cleanup == "cancel" {
                assert!(child.cancel().unwrap().success());
            } else {
                drop(child);
            }
            pid
        };
        assert!(!root.exists());
        let deadline = std::time::Instant::now() + Duration::from_secs(2);
        loop {
            let status = Command::new("/bin/ps")
                .args(["-o", "stat=", "-p", &pid.to_string()])
                .output()
                .unwrap();
            // An orphaned zombie is dead; its reaping is the system's responsibility.
            let state = String::from_utf8_lossy(&status.stdout);
            if state.trim().is_empty() || state.trim_start().starts_with('Z') {
                break;
            }
            assert!(
                std::time::Instant::now() < deadline,
                "{cleanup}: worker {pid} still running"
            );
            thread::sleep(Duration::from_millis(10));
        }
    }
}

#[test]
fn base_isolation_launch_deadline_cap_and_cancel_cleanup() {
    let fixture = TestContext::new().unwrap();
    let initial = fs::read_dir(fixture.root()).unwrap().count();
    for name in ["state.db", "state.db-wal", "state.db-shm"] {
        fs::write(fixture.root().join(name), name).unwrap();
    }
    let fail = fixture
        .spawn("/nonexistent-revu-probe", &[], ChildLimits::default())
        .err()
        .unwrap();
    assert_eq!(fail.kind(), std::io::ErrorKind::NotFound);
    assert_eq!(fs::read_dir(fixture.root()).unwrap().count(), initial + 3);
    let sibling = fixture
        .spawn("/bin/sleep", &args(&["30"]), ChildLimits::default())
        .unwrap();
    let sibling_root = sibling.root().to_owned();
    let mut sibling = sibling;
    for (program, argv, limits, message) in [
        (
            "/bin/sleep",
            args(&["30"]),
            ChildLimits {
                timeout: Duration::from_millis(30),
                output_bytes: 128,
            },
            "deadline",
        ),
        (
            "/usr/bin/yes",
            args(&[]),
            ChildLimits {
                timeout: Duration::from_secs(2),
                output_bytes: 128,
            },
            "output cap",
        ),
    ] {
        let child = fixture.spawn(program, &argv, limits).unwrap();
        let root = child.root().to_owned();
        assert!(child.output().unwrap_err().to_string().contains(message));
        assert!(!root.exists());
    }
    let child = fixture
        .spawn("/bin/sleep", &args(&["30"]), ChildLimits::default())
        .unwrap();
    let pid = child.id();
    let root = child.root().to_owned();
    assert_eq!(child.cancel().unwrap().signal(), Some(9));
    assert!(!root.exists());
    assert!(
        !Command::new("/bin/kill")
            .args(["-0", &pid.to_string()])
            .stderr(std::process::Stdio::null())
            .status()
            .unwrap()
            .success()
    );
    assert!(sibling.try_wait().unwrap().is_none());
    assert!(sibling_root.is_dir());
    sibling.cancel().unwrap();
    for name in ["state.db", "state.db-wal", "state.db-shm"] {
        assert_eq!(
            fs::read(fixture.root().join(name)).unwrap(),
            name.as_bytes()
        );
    }
}
