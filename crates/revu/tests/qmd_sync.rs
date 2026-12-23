use std::{
    ffi::OsStr,
    fs,
    io::{Read, Write},
    os::unix::fs::{PermissionsExt, symlink},
    path::{Path, PathBuf},
    process::Output,
    sync::{Arc, Mutex},
    thread,
    time::{Duration, Instant},
};

use anyhow::{Context, Result, ensure};
use portable_pty::{CommandBuilder, PtySize, native_pty_system};
use revu_core::test_support::{ChildLimits, TestContext, shell_fixture};

struct Fixture {
    ctx: TestContext,
    config: PathBuf,
}

impl Fixture {
    fn new() -> Self {
        let ctx = TestContext::new().unwrap();
        let root = ctx.root();
        let config = root.join("revu/config.toml");
        for dir in ["bin", "cache/qmd", "revu", "show"] {
            fs::create_dir_all(root.join(dir)).unwrap();
        }
        fs::write(root.join("cache/qmd/index.sqlite"), b"").unwrap();
        shell_fixture(&root.join("bin/gh"), "exit 1").unwrap();
        shell_fixture(
            &root.join("bin/qmd"),
            r#"
[ "$PWD" = / ] && [ -z "$INDEX_PATH" ] || exit 2
printf '%s\n' "$*" >> "$XDG_CONFIG_HOME/calls"
case "$*" in
  '--index index collection list')
      if [ -f "$XDG_CONFIG_HOME/concurrent.toml" ]; then
          cp "$XDG_CONFIG_HOME/concurrent.toml" "$XDG_CONFIG_HOME/revu/config.toml" || exit 2
      fi
      cat "$XDG_CONFIG_HOME/list";;
  '--index index collection show '*) cat "$XDG_CONFIG_HOME/show/$5";;
  '--index index ls '*) printf 'No files found in collection: %s\n' "$4";;
  *) exit 2;;
esac
"#,
        )
        .unwrap();
        Self { ctx, config }
    }

    fn git(&self, path: &Path, args: &[&str]) {
        let args: Vec<_> = args.iter().map(OsStr::new).collect();
        let output = self
            .ctx
            .spawn_in("git", &args, ChildLimits::default(), path)
            .unwrap()
            .output()
            .unwrap();
        assert!(output.status.success(), "{output:?}");
    }

    fn repo(&self, path: &Path, url: &str) {
        fs::create_dir_all(path).unwrap();
        self.git(path, &["init", "-q", "--template="]);
        self.git(path, &["remote", "add", "origin", url]);
    }

    fn inventory(&self, rows: &[(&str, Option<&Path>)]) {
        let mut list = format!("Collections ({}):\n\n", rows.len());
        for (name, path) in rows {
            list.push_str(&format!("{name} (qmd://{name}/)\n  Pattern:  **/*.md\n  Ignore:   private.md\n  Files:    0\n  Updated:  just now\n\n"));
            if let Some(path) = path {
                fs::write(self.ctx.root().join("show").join(name), format!(
                    "Collection: {name}\n  Path:     {}\n  Pattern:  **/*.md\n  Include:  yes (default)\n",
                    path.display(),
                )).unwrap();
            }
        }
        fs::write(self.ctx.root().join("list"), list).unwrap();
    }

    fn run(&self, cwd: &Path, args: &[&str]) -> Output {
        let command = [
            OsStr::new("-c"),
            OsStr::new(r#"export PATH="$1/bin:$PATH" XDG_CONFIG_HOME="$1" XDG_CACHE_HOME="$1/cache" INDEX_PATH="$1/wrong-index"; shift; exec "$@""#),
            OsStr::new("qmd-fixture"),
            self.ctx.root().as_os_str(),
            OsStr::new(env!("CARGO_BIN_EXE_revu")),
        ].into_iter().chain(args.iter().map(OsStr::new)).collect::<Vec<_>>();
        self.ctx
            .spawn_in("/bin/sh", &command, ChildLimits::default(), cwd)
            .unwrap()
            .output()
            .unwrap()
    }
}

#[test]
fn qmd_sync_detects_multiple_repos_including_linked_worktrees_and_doctor_resolves() {
    let fixture = Fixture::new();
    let repo = &fixture.ctx.repo;
    fixture.repo(repo, "https://github.com/Owner/Main.git");
    let other = fixture.ctx.root().join("other");
    fixture.repo(&other, "git@github.com:Owner/Other.git");
    fixture.git(
        &other,
        &[
            "-c",
            "user.name=Fixture",
            "-c",
            "user.email=test@example.invalid",
            "commit",
            "-qm",
            "fixture",
            "--allow-empty",
        ],
    );
    let linked = fixture.ctx.root().join("linked");
    fixture.git(
        &other,
        &[
            "worktree",
            "add",
            "--quiet",
            "--detach",
            linked.to_str().unwrap(),
        ],
    );
    let docs = linked.join("folder with spaces");
    fs::create_dir(&docs).unwrap();
    fixture.inventory(&[
        ("z-docs", Some(repo)),
        ("linked", Some(&docs)),
        ("a-docs", Some(repo)),
    ]);
    fs::write(
        fixture.ctx.root().join("show/linked"),
        format!(
            "Collection: linked\n  Path:     {}\n  Pattern:  **/*.md\n  Include:  yes (default)\n  Update:   cat <<'EOF'\n  Path:     {}\nEOF\n  Contexts: 0\n",
            docs.display(),
            repo.display(),
        ),
    )
    .unwrap();
    let relative = ["qmd", "sync", "--config", "chosen.toml", "--yes"];
    fs::write(
        repo.join("chosen.toml"),
        "# generated next to the checkout\ncontext = { provider  =  'git' }\n",
    )
    .unwrap();
    let output = fixture.run(repo, &relative);
    assert!(output.status.success(), "{output:?}");
    assert!(!fixture.config.exists());
    let text = fs::read_to_string(repo.join("chosen.toml")).unwrap();
    assert!(
        text.starts_with("# generated next to the checkout\ncontext = { provider  =  'git'"),
        "{text}"
    );
    let config = revu_core::config::parse_config(&text, None, repo).unwrap();
    assert_eq!(config["context"]["qmd"], true);
    assert_eq!(
        config["context"]["qmd_collections"],
        serde_json::json!({
            "owner/main": ["a-docs", "z-docs"], "owner/other": ["linked"]
        })
    );
    let second = fixture.run(repo, &relative);
    assert!(second.status.success(), "{second:?}");
    assert_eq!(second.stdout, b"QMD collections are up to date.\n");
    assert_eq!(fs::read_to_string(repo.join("chosen.toml")).unwrap(), text);

    let output = fixture.run(
        &linked,
        &[
            "doctor",
            "--config",
            repo.join("chosen.toml").to_str().unwrap(),
        ],
    );
    let stdout = String::from_utf8(output.stdout).unwrap();
    assert!(stdout.contains("[pass] config:"), "{stdout}");
    assert!(
        stdout.contains("[pass] qmd:linked: available (0 indexed documents)"),
        "{stdout}"
    );
    assert!(!stdout.contains("qmd:a-docs"), "{stdout}");
}

#[test]
fn qmd_sync_preserves_manual_mappings_format_mode_and_explicit_opt_out() {
    let f = Fixture::new();
    let repo = &f.ctx.repo;
    f.repo(repo, "https://github.com/owner/repo.git");
    let missing = f.ctx.root().join("missing");
    let plain = f.ctx.root().join("plain");
    fs::create_dir(&plain).unwrap();
    let mut rows = vec![
        ("manual-z", Some(plain.as_path())),
        ("manual-a", Some(missing.as_path())),
        ("-bad", None),
    ];
    for name in ["c7", "c6", "c5", "c4", "c3", "c2", "c1"] {
        rows.push((name, Some(repo)));
    }
    f.inventory(&rows);
    let original = concat!(
        "# header\r\n[context] # wiki\r\nprovider  =  'git' # private-canary\r\nqmd = false\r\n",
        "\r\n[context.qmd_collections] # mappings\r\n'owner/repo'  = ['manual-z', 'stale', 'manual-a'] # keep\r\n",
        "'owner/manual' = [ 'c1' ] # manual cross-repo collection\r\n'owner/stale' = ['gone']\r\n",
        "\r\n[memory]\r\nprovider = 'file' # keep",
    );
    fs::write(&f.config, original).unwrap();
    fs::set_permissions(&f.config, fs::Permissions::from_mode(0o640)).unwrap();
    let preview = f.run(repo, &["qmd", "sync"]);
    assert!(preview.status.success(), "{preview:?}");
    assert_eq!(fs::read_to_string(&f.config).unwrap(), original);
    assert_eq!(
        String::from_utf8(preview.stdout).unwrap(),
        concat!(
            " [context.qmd_collections]\n",
            "-\"owner/repo\" = [\"manual-z\", \"stale\", \"manual-a\"]\n",
            "+\"owner/repo\" = [\"manual-z\", \"manual-a\", \"c1\", \"c2\", \"c3\", \"c4\", \"c5\", \"c6\"]\n",
            "-\"owner/stale\" = [\"gone\"]\n",
        )
    );
    let applied = f.run(repo, &["qmd", "sync", "--yes"]);
    assert!(applied.status.success(), "{applied:?}");
    let warnings = String::from_utf8(applied.stderr).unwrap();
    for warning in [
        "\"-bad\": invalid Revu collection name",
        "\"manual-a\": collection folder is missing",
        "\"manual-z\": could not find exactly one GitHub origin for its folder",
        "\"c7\" for owner/repo: limit of 8 collections",
        "QMD is still switched off",
    ] {
        assert!(warnings.contains(warning), "{warnings}");
    }
    let expected = original
        .replace(
            "['manual-z', 'stale', 'manual-a']",
            "['manual-z', 'manual-a', \"c1\", \"c2\", \"c3\", \"c4\", \"c5\", \"c6\"]",
        )
        .replace("'owner/stale' = ['gone']\r\n", "");
    assert_eq!(fs::read_to_string(&f.config).unwrap(), expected);
    assert_eq!(
        fs::metadata(&f.config).unwrap().permissions().mode() & 0o777,
        0o640
    );
}

#[test]
fn qmd_sync_interactive_confirmation_controls_config_write() -> Result<()> {
    let f = Fixture::new();
    let repo = &f.ctx.repo;
    f.repo(repo, "https://github.com/owner/repo.git");
    f.inventory(&[("docs", Some(repo))]);
    let original = b"# keep this comment\n[context]\nprovider = 'git'\n";
    fs::write(&f.config, original)?;

    let run = |answer: &[u8]| -> Result<()> {
        let pair = native_pty_system().openpty(PtySize {
            rows: 24,
            cols: 100,
            pixel_width: 0,
            pixel_height: 0,
        })?;
        let mut reader = pair.master.try_clone_reader()?;
        let mut writer = pair.master.take_writer()?;
        let mut command = CommandBuilder::new(env!("CARGO_BIN_EXE_revu"));
        command.args(["qmd", "sync"]);
        command.cwd(repo);
        command.env_clear();
        command.env(
            "PATH",
            format!("{}/bin:/usr/bin:/bin", f.ctx.root().display()),
        );
        command.env("HOME", &f.ctx.home);
        command.env("XDG_CONFIG_HOME", f.ctx.root());
        command.env("XDG_CACHE_HOME", f.ctx.root().join("cache"));
        command.env("XDG_DATA_HOME", &f.ctx.xdg_data);
        command.env("XDG_STATE_HOME", &f.ctx.xdg_data);
        command.env("REVU_STATE_PATH", &f.ctx.state);
        command.env("TMPDIR", f.ctx.root());
        command.env("INDEX_PATH", f.ctx.root().join("wrong-index"));
        command.env("GIT_CONFIG_NOSYSTEM", "1");
        command.env("GIT_CONFIG_GLOBAL", "/dev/null");
        command.env("GIT_CONFIG_SYSTEM", "/dev/null");
        command.env("GIT_TERMINAL_PROMPT", "0");
        command.env("GIT_ALLOW_PROTOCOL", "");
        command.env("TOKIO_WORKER_THREADS", "2");
        let mut child = pair.slave.spawn_command(command)?;
        drop(pair.slave);

        let output = Arc::new(Mutex::new(Vec::new()));
        let captured = output.clone();
        let drain = thread::spawn(move || {
            let mut buf = [0; 4096];
            while let Ok(n) = reader.read(&mut buf) {
                if n == 0 {
                    break;
                }
                let mut output = captured.lock().unwrap();
                let remaining = (1024 * 1024usize).saturating_sub(output.len());
                output.extend_from_slice(&buf[..n.min(remaining)]);
            }
        });
        let result = (|| -> Result<()> {
            let deadline = Instant::now() + Duration::from_secs(120);
            let mut sent = false;
            loop {
                const PROMPT: &[u8] = b"write QMD collection mappings? [y/N]";
                if !sent
                    && output
                        .lock()
                        .unwrap()
                        .windows(PROMPT.len())
                        .any(|w| w == PROMPT)
                {
                    writer.write_all(answer)?;
                    sent = true;
                }
                if let Some(status) = child.try_wait()? {
                    ensure!(sent, "child exited before answering the prompt");
                    ensure!(status.exit_code() == 0, "child exited with {status:?}");
                    return Ok(());
                }
                ensure!(
                    Instant::now() < deadline,
                    "PTY timed out (answer sent: {sent})"
                );
                thread::sleep(Duration::from_millis(10));
            }
        })();
        if result.is_err() {
            if let Some(group) = child
                .process_id()
                .and_then(|id| i32::try_from(id).ok())
                .and_then(rustix::process::Pid::from_raw)
            {
                let _ = rustix::process::kill_process_group(group, rustix::process::Signal::KILL);
            }
            let _ = child.kill();
            let _ = child.wait();
        }
        drop(writer);
        drop(pair.master);
        drain.join().expect("PTY reader thread");
        result.with_context(|| String::from_utf8_lossy(&output.lock().unwrap()).into_owned())
    };

    run(b"n\n")?;
    assert_eq!(fs::read(&f.config)?, original);
    run(b"y\n")?;
    let text = fs::read_to_string(&f.config)?;
    let config = revu_core::config::parse_config(&text, None, repo)?;
    assert_eq!(config["context"]["qmd"], true);
    assert_eq!(
        config["context"]["qmd_collections"],
        serde_json::json!({"owner/repo": ["docs"]})
    );
    Ok(())
}

#[test]
fn qmd_sync_reports_kept_names_detected_for_another_repo() {
    let f = Fixture::new();
    let repo = &f.ctx.repo;
    f.repo(repo, "https://github.com/owner/b.git");
    let plain = f.ctx.root().join("plain");
    fs::create_dir(&plain).unwrap();
    f.inventory(&[("docs", Some(repo)), ("manual", Some(&plain))]);
    let original =
        "[context]\nqmd = true\n[context.qmd_collections]\n'owner/a' = ['docs', 'manual']\n";
    fs::write(&f.config, original).unwrap();
    let run = || f.run(repo, &["qmd", "sync", "--yes"]);
    let assert_note = |out: &Output| {
        assert!(out.status.success(), "{out:?}");
        let stderr = String::from_utf8_lossy(&out.stderr);
        let notes: Vec<_> = stderr
            .lines()
            .filter(|line| line.starts_with("Kept QMD collection"))
            .collect();
        assert_eq!(
            notes,
            [
                "Kept QMD collection \"docs\" for owner/a, but its folder belongs to owner/b. Remove it from the config if that is not intended."
            ]
        );
    };
    assert_note(&run());
    let text = fs::read_to_string(&f.config).unwrap();
    let config = revu_core::config::parse_config(&text, None, repo).unwrap();
    assert_eq!(
        config["context"]["qmd_collections"],
        serde_json::json!({
            "owner/a": ["docs", "manual"], "owner/b": ["docs"]
        })
    );
    let second = run();
    assert_note(&second);
    assert_eq!(second.stdout, b"QMD collections are up to date.\n");
    assert_eq!(fs::read_to_string(&f.config).unwrap(), text);
}

#[test]
fn qmd_sync_refuses_to_prune_without_a_complete_inventory() {
    let f = Fixture::new();
    let repo = &f.ctx.repo;
    let run = || f.run(repo, &["qmd", "sync", "--yes"]);
    let assert_error = |out: Output, message: &str| {
        assert_eq!(out.status.code(), Some(1), "{out:?}");
        assert!(out.stdout.is_empty(), "{out:?}");
        let error = String::from_utf8(out.stderr).unwrap();
        assert!(error.contains(message), "{error}");
    };
    assert_error(run(), "run revu init first");
    let config = "[context.qmd_collections]\n'owner/repo' = ['stale']\n";
    fs::write(&f.config, config).unwrap();
    let list = f.ctx.root().join("list");
    for (text, message) in [
        (
            "No collections found. Run 'qmd collection add .' to create one.\n",
            "QMD has no collections",
        ),
        (
            "Collections (2):\ndocs (qmd://docs/)\n",
            "incomplete QMD collection list",
        ),
        ("docs (qmd://docs/)\n", "incomplete QMD collection list"),
        (
            "Collections (1):\ndocs (qmd://docs/)\nunknown line\n",
            "unrecognized or incomplete",
        ),
        (
            "Collections (1):\ndocs (qmd://docs/)\n",
            "collection show docs failed",
        ),
    ] {
        fs::write(&list, text).unwrap();
        assert_error(run(), message);
        assert_eq!(fs::read_to_string(&f.config).unwrap(), config);
    }
    fs::write(&list, "x".repeat(1024 * 1024 + 1)).unwrap();
    assert_error(run(), "collection list output was truncated");
    assert_eq!(fs::read_to_string(&f.config).unwrap(), config);

    fs::write(&list, "Collections (1):\ndocs (qmd://docs/)\n").unwrap();
    fs::write(
        f.ctx.root().join("show/docs"),
        "Collection: docs\n  Pattern: **/*.md\n",
    )
    .unwrap();
    assert_error(run(), "unrecognized QMD collection show output");
    assert_eq!(fs::read_to_string(&f.config).unwrap(), config);

    let index = f.ctx.root().join("cache/qmd/index.sqlite");
    fs::remove_file(&index).unwrap();
    let calls = f.ctx.root().join("calls");
    fs::remove_file(&calls).unwrap();
    assert_error(run(), "QMD host index is missing");
    assert!(!calls.exists() && !index.exists());
    assert_eq!(fs::read_to_string(&f.config).unwrap(), config);

    fs::write(&index, b"").unwrap();
    f.repo(repo, "https://github.com/owner/repo.git");
    f.inventory(&[("docs", Some(repo))]);
    let concurrent = "# saved by another editor during discovery\n";
    fs::write(f.ctx.root().join("concurrent.toml"), concurrent).unwrap();
    let output = run();
    assert_eq!(output.status.code(), Some(1), "{output:?}");
    assert!(
        String::from_utf8(output.stderr)
            .unwrap()
            .contains("config changed; QMD mappings not written")
    );
    assert_eq!(fs::read_to_string(&f.config).unwrap(), concurrent);
    assert_eq!(fs::read_dir(f.config.parent().unwrap()).unwrap().count(), 1);

    fs::remove_file(f.ctx.root().join("concurrent.toml")).unwrap();
    fs::remove_file(&calls).unwrap();
    let target = f.ctx.root().join("target.toml");
    fs::rename(&f.config, &target).unwrap();
    symlink(&target, &f.config).unwrap();
    assert_eq!(run().status.code(), Some(1));
    assert!(!calls.exists());
    assert_eq!(fs::read_to_string(&target).unwrap(), concurrent);
}

#[test]
fn qmd_sync_refuses_to_reorder_interleaved_dotted_settings() {
    let f = Fixture::new();
    let repo = &f.ctx.repo;
    f.repo(repo, "https://github.com/owner/repo.git");
    f.inventory(&[("docs", Some(repo))]);
    let original = "context.provider = 'git'\nmemory.provider = 'file'\ncontext.qmd = true\n";
    fs::write(&f.config, original).unwrap();
    let output = f.run(repo, &["qmd", "sync", "--yes"]);
    assert_eq!(output.status.code(), Some(1), "{output:?}");
    assert!(
        String::from_utf8(output.stderr)
            .unwrap()
            .contains("cannot preserve this TOML layout")
    );
    assert_eq!(fs::read_to_string(&f.config).unwrap(), original);
}
