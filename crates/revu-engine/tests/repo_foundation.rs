use revu_core::child_env::ChildEnv;
use revu_core::input::repo_contracts::{BaseTreeReadOutcome, ChangeStatus};
use revu_core::test_support::{ChildLimits, TestContext};
use revu_engine::diff::parse::{DiffParseError, changed_paths, parse_unified_diff};
use revu_engine::input::git::{Git, GitError, GitOptions};
use revu_engine::input::reviewed_source::{BaseTreeReader, ReviewedSource, read_reviewed_source};
use revu_engine::input::worktree::{WorktreeError, cleanup_worktree, prepare_head_worktree};
use std::cell::RefCell;
use std::ffi::OsStr;
use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::time::Duration;

fn options() -> GitOptions<'static> {
    GitOptions {
        timeout: Some(Duration::from_secs(5)),
        ..GitOptions::default()
    }
}

fn env(context: &TestContext) -> ChildEnv {
    let mut env = ChildEnv::from([
        ("PATH".into(), "/usr/bin:/bin".into()),
        ("LC_ALL".into(), "C".into()),
    ]);
    for (key, path) in [
        ("HOME", &context.home),
        ("XDG_CONFIG_HOME", &context.xdg_config),
        ("XDG_DATA_HOME", &context.xdg_data),
        ("REVU_STATE_PATH", &context.state),
    ] {
        env.insert(key.into(), path.into());
    }
    env.insert("TMPDIR".into(), context.root().into());
    env
}

fn run(context: &TestContext, args: &[&str]) -> String {
    String::from_utf8(context.git(args).unwrap().stdout)
        .unwrap()
        .trim_end()
        .to_owned()
}

fn init(context: &TestContext) {
    run(context, &["init", "-b", "fixture"]);
    run(context, &["config", "user.name", "Fixture"]);
    run(
        context,
        &["config", "user.email", "fixture@example.invalid"],
    );
}

fn commit(context: &TestContext, message: &str) -> String {
    run(context, &["add", "--all"]);
    run(context, &["commit", "--allow-empty", "-m", message]);
    run(context, &["rev-parse", "HEAD"])
}

fn script(context: &TestContext, name: &str, body: &str) -> PathBuf {
    let path = context.root().join(name);
    fs::write(&path, format!("#!/bin/sh\n{body}\n")).unwrap();
    fs::set_permissions(&path, fs::Permissions::from_mode(0o700)).unwrap();
    path
}

fn assert_reaped(pid_file: &Path) {
    let pid = fs::read_to_string(pid_file).unwrap();
    let output = std::process::Command::new("/bin/kill")
        .args(["-0", pid.trim()])
        .env_clear()
        .output()
        .unwrap();
    assert!(!output.status.success(), "child {pid} still exists");
}

#[test]
fn repo_git_caps_and_deadlines() {
    let context = TestContext::new().unwrap();
    let command = script(
        &context,
        "controlled-git",
        "shift 6\ncase \"$1\" in\n exact) printf 1234;;\n over) printf 12345;;\n exit) printf reason >&2; exit 7;;\n hang) echo $$ > \"$TMPDIR/pid\"; exec /bin/sleep 30;;\nesac",
    );
    let git = Git::new(&env(&context)).with_executable(command);
    let limits = GitOptions {
        stdout_limit: Some(4),
        ..options()
    };
    assert_eq!(
        git.bytes(&context.repo, &["exact"], limits)
            .unwrap()
            .unwrap(),
        b"1234"
    );
    assert_eq!(git.bytes(&context.repo, &["over"], limits).unwrap(), None);
    assert!(
        matches!(git.bytes(&context.repo, &["exit"], limits), Err(GitError::Exit { code: 7, stderr, .. }) if stderr == "reason")
    );
    let result = git.bytes(
        &context.repo,
        &["hang"],
        GitOptions {
            timeout: Some(Duration::from_millis(500)),
            ..limits
        },
    );
    assert!(matches!(result, Err(GitError::Timeout { .. })));
    assert_reaped(&context.root().join("pid"));
}

#[test]
fn repo_git_ambient_parent_overrides_are_discarded() {
    let context = TestContext::new().unwrap();
    init(&context);
    fs::write(context.repo.join("tracked"), "real index").unwrap();
    run(&context, &["add", "tracked"]);
    let exe = std::env::current_exe().unwrap();
    let parent = script(
        &context,
        "ambient-parent",
        "export GIT_DIR=/unintended GIT_WORK_TREE=/unintended GIT_INDEX_FILE=/unintended/index GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.bare GIT_CONFIG_VALUE_0=true\nexec \"$1\" --ignored --exact repo_git_ambient_probe",
    );
    let output = context
        .spawn_in(
            &parent,
            &[exe.as_os_str()],
            ChildLimits::default(),
            &context.repo,
        )
        .unwrap()
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{} {}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
}

#[test]
#[ignore = "launched by the isolated ambient override fixture"]
fn repo_git_ambient_probe() {
    assert_eq!(
        std::env::var_os("GIT_INDEX_FILE").as_deref(),
        Some(OsStr::new("/unintended/index"))
    );
    let cwd = std::env::current_dir().unwrap();
    let files = Git::default()
        .text(&cwd, &["ls-files", "-z"], options())
        .unwrap()
        .unwrap();
    assert_eq!(files, "tracked\0");
}

#[test]
fn repo_git_revision_priority_and_unrelated_history() {
    let context = TestContext::new().unwrap();
    init(&context);
    let git = Git::new(&env(&context));
    let repo = &context.repo;
    assert!(
        matches!(prepare_head_worktree(&git, repo, context.root(), options(), |_| {}), Err(WorktreeError::Git(GitError::Revision { revision, .. })) if revision == "HEAD")
    );
    let refs = [
        "refs/remotes/origin/custom",
        "refs/remotes/origin/main",
        "refs/remotes/origin/master",
        "refs/heads/main",
        "refs/heads/master",
    ];
    let ids: Vec<_> = refs
        .iter()
        .map(|reference| {
            let oid = commit(&context, reference);
            run(&context, &["update-ref", reference, &oid]);
            oid
        })
        .collect();
    run(
        &context,
        &["symbolic-ref", "refs/remotes/origin/HEAD", refs[0]],
    );
    for (reference, oid) in refs.into_iter().zip(ids) {
        assert_eq!(git.resolve_base(repo, None, options()).unwrap(), oid);
        run(&context, &["update-ref", "-d", reference]);
    }
    assert!(
        git.resolve_base(repo, None, options())
            .unwrap_err()
            .to_string()
            .contains("pass an explicit base")
    );
    for revision in ["unknown", "--help", "HEAD^{tree}"] {
        assert!(
            matches!(git.resolve_base(repo, Some(revision), options()), Err(GitError::Revision { revision: actual, .. }) if actual == revision)
        );
    }
    let base = git.resolve_commit(repo, "HEAD", options()).unwrap();
    let tree = git.resolve_tree(repo, &base, options()).unwrap();
    assert_eq!(run(&context, &["rev-parse", "HEAD^{tree}"]), tree);
    let unrelated = run(&context, &["commit-tree", &tree, "-m", "unrelated"]);
    let scratch = prepare_head_worktree(&git, repo, context.root(), options(), |_| {}).unwrap();
    let path = scratch.root().to_owned();
    let error = git
        .merge_base(scratch.cwd(), &base, &unrelated, options())
        .unwrap_err();
    assert!(matches!(error, GitError::MergeBase { .. }));
    scratch.cleanup_after_failure(&git, |message| panic!("{message}"));
    assert!(!path.exists());
}

#[test]
fn repo_git_worktree_lifecycle_and_cancellation() {
    let context = TestContext::new().unwrap();
    init(&context);
    fs::write(context.repo.join("tracked"), "committed").unwrap();
    let head = commit(&context, "initial");
    let git = Git::new(&env(&context));
    let unrelated = context.root().join("unrelated");
    run(
        &context,
        &[
            "worktree",
            "add",
            "--detach",
            unrelated.to_str().unwrap(),
            &head,
        ],
    );
    fs::write(context.repo.join("tracked"), "staged").unwrap();
    run(&context, &["add", "tracked"]);
    fs::write(context.repo.join("tracked"), "unstaged").unwrap();
    let status = run(&context, &["status", "--porcelain"]);
    let index = run(&context, &["write-tree"]);
    let worktree = prepare_head_worktree(&git, &context.repo, context.root(), options(), |m| {
        panic!("{m}")
    })
    .unwrap();
    let path = worktree.cwd().to_owned();
    assert_eq!(worktree.head(), head);
    assert_eq!(
        fs::read_to_string(path.join("tracked")).unwrap(),
        "committed"
    );
    assert!(run(&context, &["worktree", "list", "--porcelain"]).contains(path.to_str().unwrap()));
    worktree.cleanup(&git).unwrap();
    assert!(!path.exists());

    let slow_git = script(
        &context,
        "slow-git",
        "shift 6\nif [ \"$1:$2\" = worktree:add ]; then\n /usr/bin/git \"$@\" || exit $?\n printf '%s\\n' \"$4\" > \"$TMPDIR/allocated\"\n echo $$ > \"$TMPDIR/cancel-pid\"\n exec /bin/sleep 30\nfi\nexec /usr/bin/git \"$@\"",
    );
    let cancel_git = Git::new(&env(&context)).with_executable(slow_git);
    let cancel = || context.root().join("cancel-pid").exists();
    let result = prepare_head_worktree(
        &cancel_git,
        &context.repo,
        context.root(),
        GitOptions {
            cancelled: Some(&cancel),
            ..options()
        },
        |m| panic!("{m}"),
    );
    assert!(matches!(
        result,
        Err(WorktreeError::Git(GitError::Cancelled))
    ));
    assert_reaped(&context.root().join("cancel-pid"));
    let allocated = fs::read_to_string(context.root().join("allocated")).unwrap();
    assert!(!Path::new(allocated.trim()).exists());
    let listing = run(&context, &["worktree", "list", "--porcelain"]);
    assert!(!listing.contains(allocated.trim()));
    assert!(!listing.contains(path.to_str().unwrap()));
    assert!(listing.contains(unrelated.to_str().unwrap()));
    assert_eq!(
        fs::read_to_string(unrelated.join("tracked")).unwrap(),
        "committed"
    );
    assert_eq!(run(&context, &["rev-parse", "HEAD"]), head);
    assert_eq!(run(&context, &["write-tree"]), index);
    assert_eq!(run(&context, &["status", "--porcelain"]), status);
    assert_eq!(
        fs::read_to_string(context.repo.join("tracked")).unwrap(),
        "unstaged"
    );
}

#[test]
fn repo_git_worktree_denial_preserves_primary_error_and_outside_path() {
    let context = TestContext::new().unwrap();
    init(&context);
    commit(&context, "initial");
    let git = Git::new(&env(&context));
    let sentinel = context.root().join("outside");
    fs::write(&sentinel, "keep").unwrap();
    assert!(matches!(
        prepare_head_worktree(&git, &context.repo, &sentinel, options(), |_| {}),
        Err(WorktreeError::Create(_))
    ));
    let root = context.root().join("revu-worktree-test");
    fs::create_dir(&root).unwrap();
    let outside = context.root().join("outside-dir");
    fs::create_dir(&outside).unwrap();
    fs::write(outside.join("sentinel"), "keep").unwrap();
    let linked = root.join("owned-looking");
    std::os::unix::fs::symlink(&outside, &linked).unwrap();
    assert!(matches!(
        cleanup_worktree(&git, &context.repo, &linked, &root, context.root()),
        Err(WorktreeError::UnsafePath)
    ));
    assert_eq!(
        fs::read_to_string(outside.join("sentinel")).unwrap(),
        "keep"
    );

    let denied = script(
        &context,
        "denied-git",
        "shift 6\ncase \"$1:$2\" in\n worktree:add) printf '%s\\n' \"$4\" > \"$TMPDIR/denied-path\"; mkdir \"$4\"; printf primary >&2; exit 8;;\n worktree:list) printf cleanup >&2; exit 9;;\nesac\nexec /usr/bin/git \"$@\"",
    );
    let diagnostics = RefCell::new(Vec::new());
    let failing_git = Git::new(&env(&context)).with_executable(denied);
    let result = prepare_head_worktree(
        &failing_git,
        &context.repo,
        context.root(),
        options(),
        |m| diagnostics.borrow_mut().push(m.to_owned()),
    );
    assert!(
        matches!(result, Err(WorktreeError::Git(GitError::Exit { code: 8, stderr, .. })) if stderr == "primary")
    );
    assert!(
        !Path::new(
            fs::read_to_string(context.root().join("denied-path"))
                .unwrap()
                .trim()
        )
        .exists()
    );
    let diagnostics = diagnostics.into_inner();
    assert_eq!(diagnostics.len(), 1);
    assert!(diagnostics[0].starts_with("worktree cleanup failed:"));
    assert!(diagnostics[0].ends_with("cleanup"));
}

#[test]
fn repo_git_diff_metadata_and_pinned_source() {
    let context = TestContext::new().unwrap();
    init(&context);
    for (name, bytes) in [
        ("a.txt", b"old\n".as_slice()),
        ("copy.txt", b"source of a copy\n"),
        ("rename.txt", b"source of a rename\n"),
        ("delete.txt", b"delete me\n"),
        ("bin", b"\0\xff"),
    ] {
        fs::write(context.repo.join(name), bytes).unwrap();
    }
    let base = commit(&context, "base");
    fs::write(context.repo.join("a.txt"), "new\n").unwrap();
    fs::write(context.repo.join("bin"), b"\0\x01").unwrap();
    fs::copy(
        context.repo.join("copy.txt"),
        context.repo.join("copied.txt"),
    )
    .unwrap();
    fs::rename(
        context.repo.join("rename.txt"),
        context.repo.join("renamed.txt"),
    )
    .unwrap();
    fs::remove_file(context.repo.join("delete.txt")).unwrap();
    let head = commit(&context, "head");
    let git = Git::new(&env(&context));
    let repo = &context.repo;
    let changes = git
        .prepared_changes(repo, &[&base, &head], options())
        .unwrap()
        .unwrap();
    let copy = changes
        .iter()
        .find(|change| change.status == ChangeStatus::Copied)
        .unwrap();
    assert_eq!(copy.old_path.as_deref(), Some("copy.txt"));
    assert_eq!(copy.new_path.as_deref(), Some("copied.txt"));
    assert!(
        changes
            .iter()
            .any(|change| change.status == ChangeStatus::Renamed)
    );
    assert_eq!(
        changed_paths(&changes),
        [
            "a.txt",
            "bin",
            "copied.txt",
            "delete.txt",
            "rename.txt",
            "renamed.txt"
        ]
    );
    let diff = git
        .text(
            repo,
            &["diff", "--no-ext-diff", "--find-renames", &base, &head],
            options(),
        )
        .unwrap()
        .unwrap();
    let hunks = parse_unified_diff(&diff).unwrap();
    assert!(!hunks.iter().any(|hunk| hunk.file == "bin"));
    assert!(
        hunks
            .iter()
            .any(|hunk| hunk.file == "delete.txt" && hunk.new_lines == 0)
    );
    fs::write(repo.join("a.txt"), "unreviewed checkout contents").unwrap();
    fs::write(repo.join("delete.txt"), "do not read me").unwrap();
    let reader = BaseTreeReader {
        git: &git,
        cwd: repo,
        tree: &head,
    };
    let deadline = Duration::from_secs(2);
    assert_eq!(
        reader.read("a.txt", 4, deadline, None).unwrap(),
        BaseTreeReadOutcome::Blob {
            bytes: b"new\n".to_vec(),
            size: 4
        }
    );
    assert_eq!(
        reader.read("a.txt", 3, deadline, None).unwrap(),
        BaseTreeReadOutcome::Oversized { size: 4 }
    );
    assert_eq!(
        read_reviewed_source(&reader, "a.txt", &hunks, deadline, None).unwrap(),
        ReviewedSource::Ok {
            text: "new\n".into()
        }
    );
    assert_eq!(
        read_reviewed_source(&reader, "delete.txt", &hunks, deadline, None).unwrap(),
        ReviewedSource::SnapshotUnavailable
    );
    assert_eq!(
        reader.read("bin", 2, deadline, None).unwrap(),
        BaseTreeReadOutcome::Blob {
            bytes: b"\0\x01".to_vec(),
            size: 2
        }
    );
    assert_eq!(
        parse_unified_diff("@@ -0,0 +1 @@\n+x"),
        Err(DiffParseError::HunkFile)
    );
    assert_eq!(
        parse_unified_diff("diff --git a/a b/a\n+++ not-b/a\n@@ -0,0 +1 @@\n+x"),
        Err(DiffParseError::FileMarker("not-b/a".into()))
    );
}
