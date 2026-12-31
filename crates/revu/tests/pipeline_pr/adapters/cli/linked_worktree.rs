use super::*;

fn worktree(fixture: &Fixture) -> PathBuf {
    let checkout = fixture.ctx.root().join("topic worktree");
    fixture
        .ctx
        .git(&[
            "worktree",
            "add",
            "--detach",
            checkout.to_str().unwrap(),
            &fixture.info.head_sha,
        ])
        .unwrap();
    let subdir = checkout.join("nested");
    fs::create_dir(&subdir).unwrap();
    subdir
}

fn configured(fixture: &Fixture, extra: &[PathBuf]) -> String {
    let mut links = vec![fixture.linked.display().to_string()];
    links.extend(extra.iter().map(|p| p.display().to_string()));
    let mut config = format!(
        "[[repos]]\npath = {:?}\nlinked = {links:?}\n",
        fixture.ctx.repo.to_str().unwrap()
    );
    for path in &links {
        config.push_str(&format!("[[repos]]\npath = {path:?}\n"));
    }
    config
}

fn git(fixture: &Fixture, cwd: &Path, args: &[&str]) {
    fixture
        .git
        .text(cwd, args, GitOptions::default())
        .unwrap()
        .unwrap();
}

fn run<'a>(
    fixture: &'a Fixture,
    listener: &TcpListener,
    config: &str,
    command: &[&str],
    cwd: &Path,
    state_from: Option<&Path>,
) -> TestChild<'a> {
    let args: &[&str] = if command[0] == "pr" {
        &["--dry-run"]
    } else {
        &[]
    };
    let child = launch_review_from(fixture, listener, "", config, command, "text", args, cwd);
    if let Some(state) = state_from {
        fs::copy(state, child.root().join("state.db")).unwrap();
    }
    fs::write(child.root().join("fixture-ready"), "").unwrap();
    child
}

fn assert_text(child: &mut TestChild<'_>, statuses: &[&str]) -> String {
    let output = child.wait_output().unwrap();
    let stderr = String::from_utf8(output.stderr).unwrap();
    assert_statuses(&stderr, statuses);
    assert!(output.status.success(), "{stderr}");
    stderr
}

fn assert_statuses(stderr: &str, statuses: &[&str]) {
    let lines: Vec<_> = stderr
        .lines()
        .filter(|line| line.starts_with("Linked repositor"))
        .collect();
    assert_eq!(lines, statuses, "{stderr}");
}

fn reviewer(listener: &TcpListener, child: &mut TestChild<'_>) -> String {
    let request = model_turn(listener, child, |_| format!("{LENSES}\n```json\n[]\n```"));
    messages(&request)
}

fn assert_consumer(prompt: &str, file: &str) {
    let (_, evidence) = prompt.split_once("## Linked repository evidence").unwrap();
    let (_, evidence) = evidence.split_once("```json\n").unwrap();
    let evidence: Value = serde_json::from_str(evidence.split_once("\n```").unwrap().0).unwrap();
    let [consumer] = evidence["consumers"].as_array().unwrap().as_slice() else {
        panic!("expected one consumer: {evidence}");
    };
    assert_eq!(consumer["file"], file);
    assert_eq!(consumer["line"], 2);
    assert_eq!(consumer["symbol"], "prSymbol");
}

#[test]
fn pipeline_cli_linked_worktree_local_and_pr_show_consumer_and_cache_status() {
    let mut fixture = Fixture::new();
    let app = fixture.ctx.root().join("app");
    fs::rename(&fixture.linked, &app).unwrap();
    fixture.linked = app;
    let metadata = fixture.ctx.root().join("separate metadata");
    git(
        &fixture,
        &fixture.ctx.repo,
        &["init", "--separate-git-dir", metadata.to_str().unwrap()],
    );
    assert_inherited_consumer_and_cache_status(&fixture);
}

#[test]
fn pipeline_cli_linked_worktree_inherits_from_primary_with_symlinked_git_directory() {
    let fixture = Fixture::new();
    let metadata = fixture.ctx.root().join("external metadata");
    let dot_git = fixture.ctx.repo.join(".git");
    fs::rename(&dot_git, &metadata).unwrap();
    symlink(&metadata, &dot_git).unwrap();
    assert_inherited_consumer_and_cache_status(&fixture);
}

fn assert_inherited_consumer_and_cache_status(fixture: &Fixture) {
    let subdir = worktree(fixture);
    let checkout = subdir.parent().unwrap();
    fs::write(
        checkout.join("api.ts"),
        "export function prSymbol() { return 1; }\n",
    )
    .unwrap();
    fs::write(
        fixture.linked.join("consumer.ts"),
        "// real consumer\nprSymbol();\n",
    )
    .unwrap();
    git(fixture, &fixture.linked, &["add", "consumer.ts"]);
    git(fixture, &fixture.linked, &["commit", "-qm", "consumer"]);
    // The CLI launcher gives git and remote IO a fixture-only PATH. Keep the
    // tiny search adapter on that PATH and produce matches from real content.
    fixture.script(
        &fixture.bin.join("rg"),
        "case \"$*\" in *prSymbol*) exec grep -nH -w prSymbol ./consumer.ts;; esac\nexit 1",
    );
    // These primary settings must not suppress the review or change its profile.
    let gateway = fixture.ctx.root().join("graphql-gateway");
    let axis = fixture.ctx.root().join("axis");
    let config = configured(fixture, &[gateway.clone(), axis.clone()]).replacen(
        "linked = ",
        "ignore = ['api.ts']\nprofile = 'standard'\nlinked = ",
        1,
    );
    for command in [&["changes"][..], &["pr", "7"][..]] {
        let endpoint = listener();
        let mut first = run(fixture, &endpoint, &config, command, &subdir, None);
        let prompt = reviewer(&endpoint, &mut first);
        assert_consumer(&prompt, "./consumer.ts");
        let name = fixture.linked.file_name().unwrap().to_str().unwrap();
        let status = format!("Linked repository #1 ({name}): searched (1 retained)");
        let statuses = [
            status.as_str(),
            "Linked repository #2 (graphql-gateway): unavailable (checkout unavailable)",
            "Linked repository #3 (axis): unavailable (checkout unavailable)",
        ];
        let stderr = assert_text(&mut first, &statuses);
        for path in [&fixture.linked, &gateway, &axis] {
            assert!(!stderr.contains(path.to_str().unwrap()), "{stderr}");
        }

        let mut cached = run(
            fixture,
            &endpoint,
            &config,
            command,
            &subdir,
            Some(&first.root().join("state.db")),
        );
        let mut calls = 0;
        let deadline = Instant::now() + Duration::from_secs(20);
        let stderr = thread::scope(|scope| {
            // Drain the bounded child output queue while servicing any unexpected model calls.
            let output = scope.spawn(|| assert_text(&mut cached, &statuses));
            while !output.is_finished() {
                assert!(Instant::now() < deadline, "cache replay timed out");
                match endpoint.accept() {
                    Ok((stream, _)) => {
                        stream.set_nonblocking(false).unwrap();
                        stream
                            .set_read_timeout(Some(Duration::from_secs(3)))
                            .unwrap();
                        calls += usize::from(
                            handle_request(
                                stream,
                                &mut Some(|_: &Value| {
                                    json!({"message":{"content":format!("{LENSES}\n```json\n[]\n```")},"finish_reason":"stop"})
                                }),
                            )
                            .is_some(),
                        );
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(5))
                    }
                    Err(e) => panic!("{e}"),
                }
            }
            output.join().unwrap()
        });
        assert_eq!(calls, 0, "{command:?}: {stderr}");
        let db = StateDb::open(cached.root().join("state.db")).unwrap();
        let reused: i64 = db
            .connection()
            .query_row(
                "SELECT SUM(tasks_reused) FROM runs WHERE status = 'completed'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(reused, 1, "{command:?}");
    }
}

#[test]
fn pipeline_cli_linked_worktree_precedence_and_unrelated_or_forged_checkouts() {
    let fixture = Fixture::new();
    let subdir = worktree(&fixture);
    let checkout = subdir.parent().unwrap();
    fs::write(
        checkout.join("api.ts"),
        "export function prSymbol() { return 1; }\n",
    )
    .unwrap();
    let clone = fixture.ctx.root().join("unrelated clone");
    git(
        &fixture,
        fixture.ctx.root(),
        &[
            "clone",
            "-q",
            "--no-hardlinks",
            fixture.ctx.repo.to_str().unwrap(),
            clone.to_str().unwrap(),
        ],
    );
    git(
        &fixture,
        &clone,
        &[
            "remote",
            "set-url",
            "origin",
            "https://github.com/owner/repo.git",
        ],
    );
    fs::write(clone.join("api.ts"), "export function prSymbol() {}\n").unwrap();
    git(&fixture, &clone, &["add", "api.ts"]);
    let forged = fixture.ctx.root().join("forged");
    fs::create_dir(&forged).unwrap();
    fs::copy(checkout.join(".git"), forged.join(".git")).unwrap();
    fs::write(
        forged.join("api.ts"),
        "export function prSymbol() { return 2; }\n",
    )
    .unwrap();
    mark_linked_search(&fixture);
    let primary = configured(&fixture, &[]);
    let alias = fixture.ctx.root().join("checkout alias");
    symlink(checkout, &alias).unwrap();
    let explicit = format!(
        "{primary}[[repos]]\npath = {:?}\nlinked = []\n",
        alias.to_str().unwrap()
    );
    let unconfigured = "Linked repositories: skipped (no linked repositories configured)";
    let rejected = "Linked repositories: unavailable (worktree registration not verified)";
    for (command, cwd, config, status) in [
        (&["changes"][..], subdir.as_path(), &explicit, unconfigured),
        (&["pr", "7"][..], subdir.as_path(), &explicit, unconfigured),
        (&["changes"][..], clone.as_path(), &primary, unconfigured),
        (&["changes"][..], forged.as_path(), &primary, rejected),
    ] {
        let endpoint = listener();
        let mut child = run(&fixture, &endpoint, config, command, cwd, None);
        assert!(!reviewer(&endpoint, &mut child).contains("## Linked repository evidence"));
        assert_text(&mut child, &[status]);
        assert!(!child.root().join("unexpected-linked-search").exists());
    }

    let override_repo = fixture.ctx.root().join("override consumer");
    git(
        &fixture,
        fixture.ctx.root(),
        &[
            "clone",
            "-q",
            fixture.linked.to_str().unwrap(),
            override_repo.to_str().unwrap(),
        ],
    );
    fs::write(fixture.linked.join("primary.ts"), "\nprSymbol();\n").unwrap();
    fs::write(override_repo.join("override.ts"), "\nprSymbol();\n").unwrap();
    git(
        &fixture,
        &override_repo,
        &["config", "user.name", "Fixture"],
    );
    git(
        &fixture,
        &override_repo,
        &["config", "user.email", "fixture@example.invalid"],
    );
    for (repo, file) in [
        (&fixture.linked, "primary.ts"),
        (&override_repo, "override.ts"),
    ] {
        git(&fixture, repo, &["add", file]);
        git(&fixture, repo, &["commit", "-qm", "consumer"]);
    }
    fixture.script(
        &fixture.bin.join("rg"),
        r#"case "$*" in
    *prSymbol*)
        if [ -f ./primary.ts ]; then touch "$HOME/unexpected-linked-search"; fi
        exec grep -nH -w prSymbol ./*.ts ;;
esac
exit 1"#,
    );
    let override_path = override_repo.to_str().unwrap();
    let config = format!(
        "{primary}[[repos]]\npath = {:?}\nlinked = [{override_path:?}]\n[[repos]]\npath = {override_path:?}\n",
        alias.to_str().unwrap()
    );
    for command in [&["changes"][..], &["pr", "7"][..]] {
        let endpoint = listener();
        let mut child = run(&fixture, &endpoint, &config, command, &subdir, None);
        assert_consumer(&reviewer(&endpoint, &mut child), "./override.ts");
        assert_text(&mut child, &["Linked repository #1: searched (1 retained)"]);
        assert!(!child.root().join("unexpected-linked-search").exists());
    }

    let dot_git = fs::read_to_string(checkout.join(".git")).unwrap();
    let admin = Path::new(dot_git.trim_end().strip_prefix("gitdir: ").unwrap());
    let duplicate = admin.with_file_name("duplicate-registration");
    let second = fixture.ctx.root().join("second primary");
    fs::create_dir(&second).unwrap();
    symlink(fixture.ctx.repo.join(".git"), second.join(".git")).unwrap();
    let two_primaries = format!(
        "{primary}[[repos]]\npath = {:?}\n",
        second.to_str().unwrap()
    );
    for (defect, config) in [
        ("two primaries", &two_primaries),
        ("ambiguous", &primary),
        ("stale", &primary),
    ] {
        // The first case keeps the original valid registration.
        if defect == "ambiguous" {
            // Copy a registration directory to simulate duplicate claims.
            fs::create_dir(&duplicate).unwrap();
            for file in ["HEAD", "commondir", "gitdir"] {
                fs::copy(admin.join(file), duplicate.join(file)).unwrap();
            }
        }
        if defect == "stale" {
            fs::remove_dir_all(&duplicate).unwrap();
            fs::write(
                admin.join("gitdir"),
                forged.join("missing/.git").as_os_str().as_encoded_bytes(),
            )
            .unwrap();
        }
        let endpoint = listener();
        let mut child = run(&fixture, &endpoint, config, &["changes"], &subdir, None);
        assert!(
            !reviewer(&endpoint, &mut child).contains("## Linked repository evidence"),
            "{defect}"
        );
        assert_text(&mut child, &[rejected]);
        assert!(
            !child.root().join("unexpected-linked-search").exists(),
            "{defect}"
        );
    }
}

fn mark_linked_search(fixture: &Fixture) {
    // Keep the sentinel out of the working tree and avoid embedding paths in sh.
    fs::write(fixture.linked.join(".git/revu-linked-search-fixture"), "").unwrap();
    fixture.script(
        &fixture.bin.join("rg"),
        "if [ -f .git/revu-linked-search-fixture ]; then touch \"$HOME/unexpected-linked-search\"; fi\nexit 1",
    );
}

#[test]
fn pipeline_cli_linked_worktree_rejects_registration_redirected_by_symlink() {
    let fixture = Fixture::new();
    let subdir = worktree(&fixture);
    let checkout = subdir.parent().unwrap();
    let replacement = fixture.ctx.root().join("replacement");
    fs::create_dir(&replacement).unwrap();
    fs::copy(checkout.join(".git"), replacement.join(".git")).unwrap();
    fs::write(
        replacement.join("api.ts"),
        "export function prSymbol() { return 1; }\n",
    )
    .unwrap();
    fs::remove_dir_all(checkout).unwrap();
    symlink(&replacement, checkout).unwrap();
    mark_linked_search(&fixture);
    let config = configured(&fixture, &[]);
    for command in [&["changes"][..], &["pr", "7"][..]] {
        let endpoint = listener();
        let mut child = run(&fixture, &endpoint, &config, command, &replacement, None);
        assert!(!reviewer(&endpoint, &mut child).contains("## Linked repository evidence"));
        assert_text(
            &mut child,
            &["Linked repositories: unavailable (worktree registration not verified)"],
        );
        assert!(!child.root().join("unexpected-linked-search").exists());
    }
}

#[test]
fn pipeline_cli_linked_worktree_reports_verification_cap_in_both_modes() {
    let mut fixture = Fixture::new();
    let subdir = worktree(&fixture);
    let checkout = subdir.parent().unwrap();
    fs::write(
        checkout.join("api.ts"),
        "export function prSymbol() { return 1; }\n",
    )
    .unwrap();
    // The runner's Git cannot list worktrees; only the CLI's Git shim can.
    let runner_git = fixture.ctx.root().join("runner-git");
    fixture.script(
        &runner_git,
        "case \"$*\" in *'worktree list --porcelain -z') exit 99;; esac\nexec /usr/bin/git \"$@\"",
    );
    fixture.git = Git::new(&fixture.env).with_executable(runner_git);
    // Verification lists from the primary; cleanup can also list worktrees.
    fs::write(fixture.ctx.repo.join(".git/revu-listing-fixture"), "").unwrap();
    fixture.script(
        &fixture.bin.join("git"),
        r#"case "$*" in
  *'worktree list --porcelain -z')
    if [ -f .git/revu-listing-fixture ]; then
      /usr/bin/git "$@" > "$HOME/worktree-listing"
      exec /bin/cat "$HOME/worktree-listing"
    fi ;;
esac
exec /usr/bin/git "$@""#,
    );
    mark_linked_search(&fixture);
    let config = configured(&fixture, &[]);
    let verify = |fixture: &Fixture, over_limit: bool| {
        for command in [&["changes"][..], &["pr", "7"][..]] {
            let endpoint = listener();
            let mut child = run(fixture, &endpoint, &config, command, &subdir, None);
            let listing = child.root().join("worktree-listing");
            let request = model_turn(&endpoint, &mut child, |_| {
                // Check before review finishes so cleanup cannot supply the listing.
                let len = fs::metadata(&listing).unwrap().len();
                assert!(len > 0);
                assert_eq!(len > 256 * 1024, over_limit, "{command:?}");
                format!("{LENSES}\n```json\n[]\n```")
            });
            let prompt = messages(&request);
            let status = if over_limit {
                "Linked repositories: unavailable (worktree verification unavailable)"
            } else {
                "Linked repository #1 (linked): searched (0 retained)"
            };
            let stderr = assert_text(&mut child, &[status]);
            assert_eq!(
                prompt.contains("## Linked repository evidence"),
                !over_limit
            );
            assert!(!stderr.contains("private-lock-reason"), "{stderr}");
            assert_eq!(
                child.root().join("unexpected-linked-search").exists(),
                !over_limit
            );
        }
    };
    verify(&fixture, false);

    let reason = "private-lock-reason".repeat(5_500);
    for i in 0..3 {
        let locked = fixture.ctx.root().join(format!("locked-{i}"));
        let locked = locked.to_str().unwrap();
        git(
            &fixture,
            &fixture.ctx.repo,
            &[
                "worktree",
                "add",
                "--detach",
                locked,
                &fixture.info.head_sha,
            ],
        );
        git(
            &fixture,
            &fixture.ctx.repo,
            &["worktree", "lock", "--reason", &reason, locked],
        );
    }
    verify(&fixture, true);

    // Keep verification over its cap, but give both modes a nontrivial diff with no targets.
    fixture.info.base_sha = fixture.info.head_sha.clone();
    fs::write(checkout.join("api.ts"), "export function prSymbol() {}\n").unwrap();
    fs::write(checkout.join("internal.ts"), "const internal = 1;\n").unwrap();
    git(&fixture, checkout, &["add", "internal.ts"]);
    git(&fixture, checkout, &["commit", "-qm", "internal"]);
    fixture.info.head_sha = fixture
        .git
        .resolve_commit(checkout, "HEAD", GitOptions::default())
        .unwrap();
    fs::write(checkout.join("internal.ts"), "const internal = 2;\n").unwrap();
    for command in [&["changes"][..], &["pr", "7"][..]] {
        let endpoint = listener();
        let mut child = run(&fixture, &endpoint, &config, command, &subdir, None);
        assert!(!reviewer(&endpoint, &mut child).contains("## Linked repository evidence"));
        assert_text(
            &mut child,
            &["Linked repositories: skipped (no search targets)"],
        );
        assert!(!child.root().join("unexpected-linked-search").exists());
    }
}

#[test]
fn pipeline_cli_linked_worktree_reports_nonempty_trivial_pr_skip() {
    let mut fixture = Fixture::new();
    let subdir = worktree(&fixture);
    let checkout = subdir.parent().unwrap();
    fixture.info.base_sha = fixture.info.head_sha.clone();
    fs::write(checkout.join("api.ts"), "export function prSymbol() { }\n").unwrap();
    git(&fixture, checkout, &["commit", "-qam", "whitespace only"]);
    fixture.info.head_sha = fixture
        .git
        .resolve_commit(checkout, "HEAD", GitOptions::default())
        .unwrap();
    mark_linked_search(&fixture);
    let config = configured(&fixture, &[]);
    let endpoint = listener();
    let mut child = run(&fixture, &endpoint, &config, &["pr", "7"], &subdir, None);
    let output = child.wait_output().unwrap();
    let stderr = String::from_utf8(output.stderr).unwrap();
    let stdout = String::from_utf8(output.stdout).unwrap();
    assert!(output.status.success(), "{stderr}");
    assert_statuses(
        &stderr,
        &["Linked repository #1 (linked): skipped (trivial review)"],
    );
    assert!(
        stdout.contains("Skipped review: whitespace-only"),
        "{stdout}"
    );
    assert!(!child.root().join("unexpected-linked-search").exists());
}

#[test]
fn pipeline_cli_linked_worktree_reports_zero_missing_caps_and_skips() {
    let mut fixture = Fixture::new();
    let parent = fixture.ctx.root().join("parent with ' and \" quotes");
    fs::create_dir(&parent).unwrap();
    let linked = parent.join("linked");
    fs::rename(&fixture.linked, &linked).unwrap();
    fixture.linked = linked;
    let subdir = worktree(&fixture);
    let checkout = subdir.parent().unwrap();
    let missing: Vec<_> = (0..8)
        .map(|i| {
            fixture
                .ctx
                .root()
                .join(format!("missing-private-{i}\nunsafe"))
        })
        .collect();
    let config = configured(&fixture, &missing);
    mark_linked_search(&fixture);
    let endpoint = listener();

    fs::write(
        checkout.join("api.ts"),
        "export function prSymbol() { return 1; }\n",
    )
    .unwrap();
    let mut child = run(&fixture, &endpoint, &config, &["changes"], &subdir, None);
    reviewer(&endpoint, &mut child);
    let mut statuses = vec!["Linked repository #1 (linked): searched (0 retained)".to_owned()];
    statuses.extend(
        (2..=8).map(|i| format!("Linked repository #{i}: unavailable (checkout unavailable)")),
    );
    statuses.push("Linked repositories: 1 omitted (repository cap)".into());
    let stderr = assert_text(
        &mut child,
        &statuses.iter().map(String::as_str).collect::<Vec<_>>(),
    );
    assert!(!stderr.contains("missing-private-"), "{stderr}");
    assert!(child.root().join("unexpected-linked-search").exists());

    let config = configured(&fixture, &[]);
    fs::write(fixture.linked.join("dirty.ts"), "// untracked\n").unwrap();
    let mut child = run(&fixture, &endpoint, &config, &["pr", "7"], &subdir, None);
    reviewer(&endpoint, &mut child);
    assert_text(
        &mut child,
        &["Linked repository #1 (linked): partial (0 retained; checkout has uncommitted changes)"],
    );

    fs::write(checkout.join("internal.ts"), "const internal = 1;\n").unwrap();
    git(&fixture, checkout, &["add", "internal.ts"]);
    git(&fixture, checkout, &["commit", "-qm", "internal"]);
    for (source, reason) in [
        ("export function prSymbol() {}\n", "empty diff"),
        ("export function prSymbol() { }\n", "trivial review"),
        ("export function prSymbol() {}\n", "no search targets"),
    ] {
        fs::write(checkout.join("api.ts"), source).unwrap();
        if reason == "no search targets" {
            fs::write(checkout.join("internal.ts"), "const internal = 2;\n").unwrap();
        }
        let mut child = run(&fixture, &endpoint, &config, &["changes"], &subdir, None);
        if reason == "no search targets" {
            reviewer(&endpoint, &mut child);
        }
        let status = format!("Linked repository #1 (linked): skipped ({reason})");
        if reason == "empty diff" {
            let output = child.wait_output().unwrap();
            let stderr = String::from_utf8(output.stderr).unwrap();
            assert_eq!(output.status.code(), Some(1), "{stderr}");
            assert!(stderr.contains("no tracked changes"), "{stderr}");
            assert_statuses(&stderr, &[&status]);
        } else {
            assert_text(&mut child, &[&status]);
        }
        assert!(
            !child.root().join("unexpected-linked-search").exists(),
            "{reason}"
        );
    }

    // A dry-run incremental PR with nothing new exits before linked collection.
    let mut child = launch_review_from(
        &fixture,
        &endpoint,
        "",
        &config,
        &["pr", "7"],
        "text",
        &["--dry-run"],
        &subdir,
    );
    seed_review_at(&fixture, child.root(), &fixture.info.head_sha);
    fs::write(child.root().join("fixture-ready"), "").unwrap();
    assert_text(
        &mut child,
        &["Linked repository #1 (linked): skipped (empty diff)"],
    );
    assert!(!child.root().join("unexpected-linked-search").exists());
}
