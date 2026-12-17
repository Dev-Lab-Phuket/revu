use super::*;
use std::os::unix::fs::{PermissionsExt, symlink};

#[test]
fn tui_actions_editor_uses_one_executable_fixed_argv_and_boundary() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().canonicalize().unwrap();
    let source = root.join("a file.rs");
    fs::write(&source, "fn main() {}\n").unwrap();
    let bin = root.join("editor");
    fs::write(
        &bin,
        "#!/bin/sh\nprintf '%s\n' \"$1\" \"$2\" \"${CONTEXT7_API_KEY-unset}\" \"${REVU_STATE_PATH-unset}\" \"${FIXTURE_API_KEY-unset}\" > \"$CAPTURE\"\n",
    )
    .unwrap();
    fs::set_permissions(&bin, fs::Permissions::from_mode(0o700)).unwrap();
    let capture = root.join("argv");
    let mut env = ChildEnv::from([
        ("EDITOR".into(), bin.clone().into_os_string()),
        ("CAPTURE".into(), capture.clone().into_os_string()),
        ("CONTEXT7_API_KEY".into(), "fixture-sentinel".into()),
        ("REVU_STATE_PATH".into(), "fixture-state".into()),
        ("FIXTURE_API_KEY".into(), "fixture-sentinel".into()),
    ]);
    assert_eq!(editor(&root, "a file.rs", 17, &env).unwrap(), source);
    assert_eq!(
        fs::read_to_string(&capture).unwrap(),
        format!("+17\n{}\nunset\nunset\nunset\n", source.display())
    );
    fs::remove_file(&capture).unwrap();
    let reference: serde_json::Value = serde_json::from_str(include_str!(
        "../../../../../tests/golden/tui/terminal.json"
    ))
    .unwrap();
    let messages = reference["editor"]["failures"].as_array().unwrap();
    let outside = tempfile::NamedTempFile::new().unwrap();
    symlink(outside.path(), root.join("outside.rs")).unwrap();
    for (index, file, line) in [
        (0, "../a file.rs", 1),
        (1, "outside.rs", 1),
        (3, "a file.rs", 0),
    ] {
        assert_eq!(
            editor(&root, file, line, &env).unwrap_err(),
            messages[index]["message"]
        );
    }
    env.insert("EDITOR".into(), format!("{} --flag", bin.display()).into());
    assert_eq!(
        editor(&root, "a file.rs", 1, &env).unwrap_err(),
        messages[2]["message"]
    );
    env.insert("EDITOR".into(), "./editor".into());
    assert!(editor(&root, "a file.rs", 1, &env).is_err());
    env.insert("EDITOR".into(), "editor".into());
    env.insert("PATH".into(), ".:".into());
    assert!(editor(&root, "a file.rs", 1, &env).is_err());
    assert!(!capture.exists());
}

#[tokio::test]
async fn tui_actions_clipboard_falls_through_in_order_and_renders_before_spawn() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let bin = root.join("bin");
    fs::create_dir(&bin).unwrap();
    for (name, code) in [("pbcopy", "exit 1"), ("xclip", "/bin/cat > \"$OUTPUT\"")] {
        let path = bin.join(name);
        fs::write(
            &path,
            format!("#!/bin/sh\nprintf '%s\n' '{name}' \"$*\" >> \"$TRACE\"\n{code}\n"),
        )
        .unwrap();
        fs::set_permissions(path, fs::Permissions::from_mode(0o700)).unwrap();
    }
    let trace = root.join("trace");
    let output = root.join("clipboard");
    let env = ChildEnv::from([
        ("PATH".into(), bin.into_os_string()),
        ("TRACE".into(), trace.clone().into_os_string()),
        ("OUTPUT".into(), output.clone().into_os_string()),
    ]);
    let cancel = CancellationToken::new();
    assert!(matches!(
        copy(root, &env, 1, &cancel, || Err("renderer error".into())).await,
        Receipt::Failed(_)
    ));
    assert!(!trace.exists());
    let payload = "exact payload\n\n";
    assert!(matches!(
        copy(root, &env, 2, &cancel, || Ok(payload.into())).await,
        Receipt::Committed {
            value: Copied {
                count: 2,
                destination: CopyDestination::Clipboard
            },
            ..
        }
    ));
    assert_eq!(
        fs::read_to_string(trace).unwrap(),
        "pbcopy\n\nxclip\n-selection clipboard\n"
    );
    assert_eq!(fs::read_to_string(output).unwrap(), payload);
    assert!(!root.join(".revu").exists());
}

#[tokio::test]
async fn tui_actions_clipboard_cancel_reaps_blocked_child_without_writing_fallback() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let bin = root.join("bin");
    fs::create_dir(&bin).unwrap();
    let script = bin.join("pbcopy");
    fs::write(
        &script,
        "#!/bin/sh\nprintf '%s\\n' \"$$\" > \"$PID_FILE\"\nexec /bin/sleep 30\n",
    )
    .unwrap();
    fs::set_permissions(script, fs::Permissions::from_mode(0o700)).unwrap();
    let pid_file = root.join("pid");
    let env = ChildEnv::from([
        ("PATH".into(), bin.into_os_string()),
        ("PID_FILE".into(), pid_file.clone().into_os_string()),
    ]);
    let cancel = CancellationToken::new();
    let stop = async {
        let pid = loop {
            if let Ok(value) = fs::read_to_string(&pid_file)
                && let Ok(pid) = value.trim().parse::<i32>()
            {
                break rustix::process::Pid::from_raw(pid).unwrap();
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        };
        cancel.cancel();
        pid
    };
    let (result, pid) = tokio::time::timeout(Duration::from_secs(3), async {
        tokio::join!(
            copy(root, &env, 1, &cancel, || Ok("x".repeat(1024 * 1024))),
            stop
        )
    })
    .await
    .unwrap();
    assert!(matches!(result, Receipt::Aborted(_)));
    assert_eq!(
        rustix::process::test_kill_process(pid),
        Err(rustix::io::Errno::SRCH)
    );
    assert!(!root.join(".revu").exists());
}

#[test]
fn tui_actions_atomic_fallback_preserves_previous_and_rejects_symlinks() {
    let repo = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    let external = outside.path().join("untouched");
    fs::write(&external, "outside").unwrap();
    let dir = repo.path().join(".revu");
    symlink(outside.path(), &dir).unwrap();
    assert!(publish(repo.path(), b"new", |file, bytes| file.write_all(bytes)).is_err());
    fs::remove_file(&dir).unwrap();
    let target = publish(repo.path(), b"old", |file, bytes| file.write_all(bytes)).unwrap();
    let reference: serde_json::Value = serde_json::from_str(include_str!(
        "../../../../../tests/golden/tui/terminal.json"
    ))
    .unwrap();
    assert_eq!(
        target,
        repo.path()
            .canonicalize()
            .unwrap()
            .join(reference["clipboard"]["fallback"].as_str().unwrap())
    );
    let error = publish(repo.path(), b"new", |file, bytes| {
        file.write_all(&bytes[..1])?;
        Err(io::Error::new(
            io::ErrorKind::Interrupted,
            "fixture interruption",
        ))
    })
    .unwrap_err();
    assert_eq!(error.to_string(), "fixture interruption");
    assert_eq!(fs::read(&target).unwrap(), b"old");
    assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);
    fs::remove_file(&target).unwrap();
    symlink(&external, &target).unwrap();
    assert!(publish(repo.path(), b"new", |file, bytes| file.write_all(bytes)).is_err());
    assert_eq!(fs::read(external).unwrap(), b"outside");
}

#[test]
fn tui_actions_fallback_parent_replacement_and_unlink_failure_keep_original_error() {
    let repo = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    let dir = repo.path().join(".revu");
    let moved = repo.path().join("original-revu");
    publish(repo.path(), b"old", |file, bytes| file.write_all(bytes)).unwrap();
    assert!(
        publish(repo.path(), b"new", |file, bytes| {
            fs::rename(&dir, &moved)?;
            symlink(outside.path(), &dir)?;
            file.write_all(bytes)
        })
        .is_err()
    );
    assert_eq!(fs::read(moved.join("fix-prompt.md")).unwrap(), b"old");
    assert_eq!(fs::read_dir(&moved).unwrap().count(), 1);
    assert_eq!(fs::read_dir(outside.path()).unwrap().count(), 0);
    let directory = File::open(&moved).unwrap();
    let attempted = std::cell::Cell::new(false);
    let error = publish_owned(
        &directory,
        b"new",
        |_, _| Err(io::Error::other("owned write failure")),
        |_| Ok(()),
        |_, _| {
            attempted.set(true);
            Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "denied unlink",
            ))
        },
    )
    .unwrap_err();
    assert!(attempted.get());
    assert_eq!(error.to_string(), "owned write failure");
    assert_eq!(fs::read(moved.join("fix-prompt.md")).unwrap(), b"old");
    assert_eq!(fs::read_dir(&moved).unwrap().count(), 2);
}
