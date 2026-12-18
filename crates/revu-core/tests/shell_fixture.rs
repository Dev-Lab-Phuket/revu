use revu_core::test_support::{TestContext, shell_fixture};
use std::{fs, process::Command};

#[test]
fn generated_shell_body_can_launch_while_open_for_writing() {
    let ctx = TestContext::new().unwrap();
    let path = ctx.root().join("fake tool");
    shell_fixture(
        &path,
        "#!/bin/sh\nval=7; printf '%s\\n' \"$0\" \"$@\"; exit \"$val\"\n",
    )
    .unwrap();
    // An inherited writable descriptor has the same effect on exec as a
    // writable descriptor held by the parent. Keep it open across the launch
    // rather than depending on the scheduler to hit a fork/exec window.
    let body = ctx.root().join("fake tool.body");
    let writer = fs::OpenOptions::new().write(true).open(&body).unwrap();
    #[cfg(target_os = "linux")]
    {
        use std::os::unix::fs::PermissionsExt;
        // Negative control: direct exec of the generated file fails with
        // exactly ETXTBSY, not merely a missing execute permission.
        fs::set_permissions(&body, fs::Permissions::from_mode(0o700)).unwrap();
        // Python uses a fork/exec error pipe here, which preserves the
        // original errno even on systems whose posix_spawn returns 127.
        let direct = Command::new("/usr/bin/python3")
            .args(["-c", "import errno, subprocess, sys\ntry:\n subprocess.run([sys.argv[1]], preexec_fn=lambda: None, check=True)\nexcept OSError as e:\n assert e.errno == errno.ETXTBSY, e\nelse:\n raise AssertionError('expected ETXTBSY')"])
            .arg(&body)
            .output().unwrap();
        assert!(
            direct.status.success(),
            "{}",
            String::from_utf8_lossy(&direct.stderr)
        );
    }
    let output = Command::new(&path)
        .env_clear()
        .arg("argument with spaces")
        .output()
        .unwrap();
    assert_eq!(output.status.code(), Some(7));
    assert_eq!(
        output.stdout,
        format!("{}\nargument with spaces\n", path.display()).as_bytes()
    );
    assert!(output.stderr.is_empty());
    drop(writer);
    shell_fixture(&path, "printf updated").unwrap();
    let output = Command::new(&path).env_clear().output().unwrap();
    assert!(output.status.success());
    assert_eq!(output.stdout, b"updated");
}
