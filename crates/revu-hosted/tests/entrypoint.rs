use std::{fs, os::unix::fs::PermissionsExt, path::Path, process::Command};

fn hosted(cwd: &Path) -> Command {
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_revu-hosted"));
    cmd.current_dir(cwd)
        .env_clear()
        .env("HOME", cwd)
        .env("XDG_CONFIG_HOME", cwd)
        .env("XDG_STATE_HOME", cwd)
        .env("REVU_STATE_PATH", cwd.join("must-not-create.db"));
    cmd
}

#[test]
fn hosted_requires_explicit_request_and_does_not_discover_local_config() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    let local = root.join("revu");
    fs::create_dir(&local).unwrap();
    fs::write(local.join("config.toml"), "dummy local configuration").unwrap();
    let no_config = hosted(&root)
        .args([
            "--installation-id",
            "1",
            "--repo-id",
            "2",
            "--repo",
            "a/b",
            "--pr",
            "3",
        ])
        .output()
        .unwrap();
    assert!(!no_config.status.success());
    assert!(no_config.stdout.is_empty());
    assert!(
        String::from_utf8(no_config.stderr)
            .unwrap()
            .contains("--config")
    );

    let relative = hosted(&root)
        .args([
            "--config",
            "revu/config.toml",
            "--installation-id",
            "1",
            "--repo-id",
            "2",
            "--repo",
            "a/b",
            "--pr",
            "3",
        ])
        .output()
        .unwrap();
    assert!(!relative.status.success());
    assert!(relative.stdout.is_empty());
    assert!(
        String::from_utf8(relative.stderr)
            .unwrap()
            .contains("must exist, be absolute")
    );
    assert!(!root.join("must-not-create.db").exists());
}

#[test]
fn hosted_does_not_enable_on_ambient_credentials_or_print_private_config() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    let config = root.join("hosted.toml");
    let private_marker = "dummy-value-not-for-output";
    fs::write(&config, format!("enabled = false\n{private_marker}(")).unwrap();
    fs::set_permissions(&config, fs::Permissions::from_mode(0o600)).unwrap();
    let output = hosted(&root)
        .env("GITHUB_TOKEN", private_marker)
        .env("OPENAI_API_KEY", private_marker)
        .env("HTTPS_PROXY", "https://unused.invalid")
        .arg("--config")
        .arg(config)
        .args([
            "--installation-id",
            "1",
            "--repo-id",
            "2",
            "--repo",
            "a/b",
            "--pr",
            "3",
            "--post",
        ])
        .output()
        .unwrap();
    assert!(!output.status.success());
    assert!(output.stdout.is_empty());
    let stderr = String::from_utf8(output.stderr).unwrap();
    assert!(stderr.contains("invalid hosted configuration"));
    assert!(!stderr.contains(private_marker));
    assert!(!root.join("must-not-create.db").exists());
}
