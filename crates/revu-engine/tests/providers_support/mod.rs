//! Shared subprocess fixture: pass `env()` to injected provider constructors.
#![allow(dead_code)]

pub mod http;

use revu_core::child_env::ChildEnv;
use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use tempfile::TempDir;

pub fn assert_reaped(file: &Path) {
    let pid = fs::read_to_string(file)
        .unwrap_or_else(|error| panic!("missing child PID fixture {}: {error}", file.display()));
    assert_pid_reaped(pid.trim().parse().expect("invalid child PID fixture"));
}

pub fn assert_pid_reaped(pid: u32) {
    let output = Command::new("/bin/kill")
        .args(["-0", &pid.to_string()])
        .output()
        .unwrap();
    assert!(!output.status.success(), "child {pid} still exists");
}

pub struct Sandbox {
    root: TempDir,
}

impl Sandbox {
    pub fn new() -> Self {
        let root = tempfile::tempdir().unwrap();
        for name in [
            "bin",
            "home",
            "config",
            "data",
            "state",
            "cache",
            "tmp",
            "checkout",
            "credentials",
            "gh-config",
        ] {
            fs::create_dir(root.path().join(name)).unwrap();
        }
        Self { root }
    }

    pub fn path(&self, name: &str) -> PathBuf {
        self.root.path().join(name)
    }

    pub fn checkout(&self) -> PathBuf {
        self.path("checkout")
    }

    pub fn fake(&self, name: &str, script: &str) -> PathBuf {
        assert!(!name.is_empty() && Path::new(name).components().count() == 1);
        assert!(name.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-'));
        let path = self.path("bin").join(name);
        fs::write(&path, format!("#!/bin/sh\nset -eu\n{script}\n")).unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o700)).unwrap();
        path
    }

    pub fn env(&self) -> ChildEnv {
        [
            ("PATH", "bin"),
            ("HOME", "home"),
            ("XDG_CONFIG_HOME", "config"),
            ("XDG_DATA_HOME", "data"),
            ("XDG_STATE_HOME", "state"),
            ("XDG_CACHE_HOME", "cache"),
            ("TMPDIR", "tmp"),
            ("REVU_STATE_PATH", "state/state.db"),
            ("GH_CONFIG_DIR", "gh-config"),
            ("GIT_CONFIG_GLOBAL", "config/gitconfig"),
        ]
        .into_iter()
        .map(|(key, dir)| (key.into(), self.path(dir).into_os_string()))
        .chain([("GIT_CONFIG_NOSYSTEM".into(), "1".into())])
        .collect()
    }

    pub fn command(&self, executable: impl AsRef<Path>) -> Command {
        let mut command = Command::new(executable.as_ref());
        command
            .env_clear()
            .envs(self.env())
            .current_dir(self.checkout());
        command
    }
}
