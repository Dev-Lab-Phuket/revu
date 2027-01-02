use revu_core::child_env::ChildEnv;
use revu_core::input::{ReviewMode, repo_contracts::ChangeStatus};
use revu_core::test_support::{TEST_WATCHDOG, TestContext, origin_git_shim, shell_fixture};
use revu_engine::cli::local_repo::{
    legacy_review_directories_for_test, local_review_root, optional_review_root, safe_repo_key,
};
use revu_engine::input::git::local::{
    PrepareContext, PreparedInput, prepare_all_changes_input, prepare_branch_input,
    prepare_commit_input, prepare_staged_input,
};
use revu_engine::input::git::snapshot::{
    RecordedSnapshotCapture, SnapshotUnavailable, capture_index_snapshot, snapshot_digest,
};
use revu_engine::input::git::{Git, GitError, GitOptions};
use revu_engine::input::pr::base_recovery::ensure_base_commit;
use revu_engine::input::pr::{PrRequest, PrScope, PreparePrOptions, prepare_pr_input};
use revu_engine::input::pr_provider::{PrInfo, PrRef, ProviderError, VcsProvider};
use revu_engine::input::scan::{
    SCAN_MAX_FILE_BYTES, ScanExclusionReason as Exclusion, prepare_scan_input,
};
use revu_engine::vcs::{Gh, GhError, Operation, TokenSource};
use std::cell::Cell;
use std::fs;
use std::io;
use std::os::unix::fs::symlink;
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

const APP_TOKEN: &str = "fixture-app-token";
const APP_HEADER: &str = "Authorization: Basic eC1hY2Nlc3MtdG9rZW46Zml4dHVyZS1hcHAtdG9rZW4=";
const APP_URL: &str = "https://github.com/owner/repo.git";

#[derive(Default)]
struct AppToken(AtomicUsize, bool);

impl TokenSource for AppToken {
    fn token<'a>(&'a self, repo: &'a str) -> Operation<'a, String> {
        Box::pin(async move {
            assert_eq!(repo, "owner/repo");
            if self.0.fetch_add(1, Ordering::Relaxed) == 1 && self.1 {
                return Err(GhError::Failed("fixture token lookup failed"));
            }
            Ok(APP_TOKEN.into())
        })
    }
}

struct Fixture {
    test: TestContext,
    git: Git,
}

impl Fixture {
    fn new() -> Self {
        let test = TestContext::new().unwrap();
        let mut env = ChildEnv::from([
            ("PATH".into(), "/usr/bin:/bin".into()),
            ("LC_ALL".into(), "C".into()),
        ]);
        env.insert("TMPDIR".into(), test.root().into());
        env.insert("HOME".into(), test.home.as_path().into());
        env.insert("XDG_CONFIG_HOME".into(), test.xdg_config.as_path().into());
        env.insert(
            "REVU_STATE_PATH".into(),
            test.root().join("state.db").into(),
        );
        let f = Self {
            test,
            git: Git::new(&env),
        };
        f.run(&["init", "-b", "fixture"]);
        f.run(&["config", "user.name", "Fixture"]);
        f.run(&["config", "user.email", "fixture@example.invalid"]);
        f
    }
    fn repo(&self) -> &Path {
        &self.test.repo
    }
    fn ctx(&self) -> PrepareContext<'_> {
        PrepareContext {
            git: &self.git,
            tmp: self.test.root(),
            options: GitOptions {
                timeout: Some(TEST_WATCHDOG),
                ..GitOptions::default()
            },
            diagnostic: &|msg| panic!("{msg}"),
        }
    }
    fn run(&self, args: &[&str]) -> String {
        String::from_utf8(self.test.git(args).unwrap().stdout)
            .unwrap()
            .trim_end()
            .into()
    }
    fn write(&self, path: &str, content: impl AsRef<[u8]>) {
        let path = self.repo().join(path);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, content).unwrap();
    }
    fn commit(&self, msg: &str) -> String {
        self.run(&["add", "-A"]);
        self.run(&["commit", "--allow-empty", "-m", msg]);
        self.run(&["rev-parse", "HEAD"])
    }
    fn cleanup(&self, input: PreparedInput) {
        let path = input.cwd().to_owned();
        let registration = self.run(&["worktree", "list", "--porcelain"]);
        assert!(
            path.is_dir() && registration.contains(path.to_str().unwrap()),
            "{registration}"
        );
        input.cleanup(&self.git).unwrap();
        assert!(!path.parent().unwrap().exists());
        let registration = self.run(&["worktree", "list", "--porcelain"]);
        assert!(!registration.contains(path.to_str().unwrap()));
        assert!(self.repo().join(".git").exists());
    }
    fn assert_clean(&self) {
        assert!(self.repo().join(".git").exists());
        assert_eq!(
            self.run(&["worktree", "list", "--porcelain"])
                .lines()
                .filter(|s| s.starts_with("worktree "))
                .count(),
            1
        );
        assert!(!fs::read_dir(self.test.root()).unwrap().flatten().any(|e| {
            e.file_name()
                .to_string_lossy()
                .starts_with("revu-worktree-")
                || e.file_name().to_string_lossy().starts_with("revu-pr-")
        }));
    }
}

#[test]
fn repo_git_identity_and_legacy_aliases() {
    let f = Fixture::new();
    f.write("tracked/inner/file", "x\n");
    f.write("nested/file", "x\n");
    f.commit("start");
    f.write("untracked/file", "x\n");
    f.run(&["-C", "nested", "init"]);
    let root = f.repo().canonicalize().unwrap();
    let sub = local_review_root(&f.git, &root.join("tracked"), f.ctx().options).unwrap();
    assert_eq!(sub, root);
    let fallback = safe_repo_key(&f.git, &root, f.ctx().options).unwrap();
    assert!(fallback.starts_with("local/") && fallback.len() == 18);
    assert_eq!(
        safe_repo_key(&f.git, &sub, f.ctx().options).unwrap(),
        fallback
    );
    for origin in [
        "https://github.com/Owner/Repo.git",
        "ssh://git@github.com/Owner/Repo.GIT/",
        "git@github.com:Owner/Repo",
    ] {
        f.run(&["config", "remote.origin.url", origin]);
        assert_eq!(
            safe_repo_key(&f.git, &root, f.ctx().options).unwrap(),
            "owner/repo"
        );
    }
    for origin in [
        "",
        "https://other.invalid/Owner/Repo",
        "https://github.com/-owner/Repo",
        "https://github.com/Owner/../Repo",
    ] {
        f.run(&["config", "remote.origin.url", origin]);
        assert_eq!(
            safe_repo_key(&f.git, &root, f.ctx().options).unwrap(),
            fallback
        );
    }
    // Verify alias selection separately from the UI's best-effort time budget.
    assert_eq!(
        legacy_review_directories_for_test(&f.git, &root, TEST_WATCHDOG),
        [root.join("tracked"), root.join("tracked/inner")]
    );
    assert!(legacy_review_directories_for_test(&f.git, f.test.root(), TEST_WATCHDOG).is_empty());
    let error = prepare_branch_input(f.ctx(), f.test.root(), None)
        .unwrap_err()
        .to_string();
    assert!(
        error.contains("git rev-parse --show-toplevel failed"),
        "{error}"
    );
    f.assert_clean();
}

#[test]
fn repo_git_identity_accepts_an_ordinary_non_checkout() {
    let f = Fixture::new();
    let dir = f.test.root();
    let root = optional_review_root(&f.git, dir, Default::default()).unwrap();
    assert_eq!(root, None);
    assert_eq!(
        safe_repo_key(&f.git, dir, Default::default()).unwrap(),
        revu_core::input::repo_identity::repo_key(dir, None)
    );
    let git = wrapper(
        &f,
        r#"if [ "$7 $8" = 'rev-parse --show-toplevel' ]; then
    [ "$LC_ALL" = C ] || exit 99
    printf '%s\n' 'fatal: not a git repository (or any parent up to mount point /)' 'Stopping at filesystem boundary (GIT_DISCOVERY_ACROSS_FILESYSTEM not set).' >&2
    exit 128
fi"#,
    );
    assert_eq!(
        optional_review_root(&git, dir, Default::default()).unwrap(),
        None
    );
}

#[test]
fn repo_git_identity_propagates_origin_lookup_failures() {
    let f = Fixture::new();
    let bin = f.test.root().join("bin");
    let mut env = ChildEnv::from([("HOME".into(), f.test.home.as_os_str().into())]);
    env.insert(
        "XDG_CONFIG_HOME".into(),
        f.test.xdg_config.as_os_str().into(),
    );
    env.insert(
        "PATH".into(),
        format!("{}:/usr/bin:/bin", bin.display()).into(),
    );
    let git = Git::new(&env);
    let default = GitOptions::default();
    let check = |git: &Git, options, cause: &str| {
        let error = safe_repo_key(git, f.repo(), options).unwrap_err();
        let message = error.to_string();
        assert!(message.starts_with("cannot resolve repository identity: "));
        assert!(message.contains(cause), "{error}");
        match error {
            GitError::RepositoryIdentity(source) => *source,
            error => panic!("{error:?}"),
        }
    };
    origin_git_shim(&bin, "exec /bin/sleep 30").unwrap();
    let short = GitOptions {
        timeout: Some(Duration::from_millis(100)),
        ..default
    };
    assert!(matches!(
        check(&git, short, "timed out"),
        GitError::Timeout { .. }
    ));
    let cancelled = GitOptions {
        cancelled: Some(&|| true),
        ..default
    };
    assert!(matches!(
        safe_repo_key(&git, f.repo(), cancelled),
        Err(GitError::Cancelled)
    ));
    origin_git_shim(&bin, "printf 'too long'; exit 0").unwrap();
    let capped = GitOptions {
        stdout_limit: Some(3),
        ..default
    };
    assert!(matches!(
        check(&git, capped, "output limit"),
        GitError::OutputLimit(_)
    ));
    let missing = git.clone().with_executable(bin.join("missing"));
    let spawn = check(&missing, default, "No such file or directory");
    assert!(matches!(spawn, GitError::Io(error) if error.kind() == io::ErrorKind::NotFound));
    for (action, code) in [
        ("printf 'unreadable config' >&2; exit 1", 1),
        ("printf 'invalid config' >&2; exit 128", 128),
        ("kill -TERM $$", -1),
    ] {
        origin_git_shim(&bin, action).unwrap();
        let source = check(&git, default, &format!("exit {code}"));
        assert!(matches!(source, GitError::Exit { code: actual, .. } if actual == code));
    }
}

#[test]
fn repo_git_identity_does_not_treat_other_root_exit_128_as_absence() {
    let f = Fixture::new();
    let git = wrapper(
        &f,
        r#"
if [ "$7 $8" = 'rev-parse --show-toplevel' ]; then
    printf 'fatal: repository root unavailable\n' >&2
    exit 128
fi"#,
    );
    let error = optional_review_root(&git, f.repo(), Default::default()).unwrap_err();
    assert!(matches!(error, GitError::RepositoryIdentity(source)
        if matches!(*source, GitError::Exit { code: 128, .. })));
}

fn initial_changes(f: &Fixture) -> String {
    f.write("remove", "delete me\n");
    f.write("rename", "name stays in contents\n");
    f.write("tracked", "base\n");
    f.write("bytes", b"a\0b");
    f.commit("base")
}

fn mixed_changes(f: &Fixture) {
    f.run(&["mv", "rename", "renamed"]);
    f.run(&["rm", "remove"]);
    f.write("tracked", "captured\n");
    f.write("bytes", b"a\0c");
}

fn assert_mixed(input: &PreparedInput) {
    assert_eq!(
        input.input.changed_files,
        ["bytes", "remove", "rename", "renamed", "tracked"]
    );
    assert!(
        input
            .prepared_changes
            .iter()
            .any(|change| change.status == ChangeStatus::Renamed
                && change.old_path.as_deref() == Some("rename")
                && change.new_path.as_deref() == Some("renamed"))
    );
    assert!(
        input
            .prepared_changes
            .iter()
            .any(|change| change.status == ChangeStatus::Deleted
                && change.old_path.as_deref() == Some("remove"))
    );
    assert!(
        !input
            .input
            .hunks
            .iter()
            .any(|hunk| hunk.file == "bytes" || hunk.file == "renamed")
    );
    let deleted = input
        .input
        .hunks
        .iter()
        .find(|hunk| hunk.file == "remove")
        .unwrap();
    assert_eq!(deleted.new_lines, 0);
    assert!(deleted.added_lines.is_empty());
    assert!(!input.cwd().join("remove").exists());
    assert_eq!(fs::read(input.cwd().join("bytes")).unwrap(), b"a\0c");
    assert_eq!(
        fs::read_to_string(input.cwd().join("renamed")).unwrap(),
        "name stays in contents\n"
    );
}

#[test]
fn repo_git_branch_and_commit_hold_revisions_and_cleanup() {
    let f = Fixture::new();
    let base = initial_changes(&f);
    f.run(&["branch", "main"]);
    mixed_changes(&f);
    let head = f.commit("captured");
    f.write("tracked", "dirty\n");
    let branch = prepare_branch_input(f.ctx(), f.repo(), None).unwrap();
    assert_eq!(branch.input.mode, ReviewMode::Branch);
    assert_eq!(
        (&branch.input.base_sha, &branch.input.head_sha),
        (&base, &head)
    );
    assert_mixed(&branch);
    f.run(&["update-ref", "refs/heads/main", &head]);
    let next = f.commit("move HEAD");
    assert_ne!(head, next);
    assert_eq!(
        fs::read_to_string(branch.cwd().join("tracked")).unwrap(),
        "captured\n"
    );
    f.cleanup(branch);
    let commit = prepare_commit_input(f.ctx(), f.repo(), &head).unwrap();
    assert_eq!(commit.input.mode, ReviewMode::Branch);
    assert_eq!(
        (&commit.input.base_sha, &commit.input.head_sha),
        (&base, &head)
    );
    assert_mixed(&commit);
    f.cleanup(commit);
    let root = prepare_commit_input(f.ctx(), f.repo(), &base).unwrap();
    assert_eq!(
        root.input.base_sha,
        "4b825dc642cb6eb9a060e54bf8d69288fbee4904"
    );
    assert_eq!(
        root.input.changed_files,
        ["bytes", "remove", "rename", "tracked"]
    );
    f.cleanup(root);
}

#[test]
fn repo_git_branch_reviewed_source_and_output_bound() {
    use revu_engine::input::reviewed_source::{
        ReviewedSource, load_reviewed_sources, read_reviewed_source,
    };
    let f = Fixture::new();
    f.write("base", "base\n");
    let base = f.commit("base");
    let content: String = (1..=401)
        .map(|line| format!("export const value{line} = {line};\n"))
        .collect();
    f.write("large.ts", &content);
    f.commit("large change");
    let input = prepare_branch_input(f.ctx(), f.repo(), Some(&base)).unwrap();
    f.write("large.ts", "dirty replacement\n");
    let hunks = &input.input.hunks;
    let sources = load_reviewed_sources(
        hunks,
        |file| {
            read_reviewed_source(
                &input.source_reader(&f.git),
                file,
                hunks,
                TEST_WATCHDOG,
                None,
            )
        },
        None,
    )
    .unwrap();
    assert_eq!(sources["large.ts"], ReviewedSource::Ok { text: content });
    f.cleanup(input);
    let context = PrepareContext {
        options: GitOptions {
            stdout_limit: Some(1024),
            ..f.ctx().options
        },
        ..f.ctx()
    };
    let failure = prepare_branch_input(context, f.repo(), Some(&base)).unwrap_err();
    assert!(
        failure
            .to_string()
            .contains("git output exceeded its bound")
    );
    f.assert_clean();
}

#[test]
fn repo_git_default_base_priority() {
    let f = Fixture::new();
    let refs = [
        "refs/heads/master",
        "refs/heads/main",
        "refs/remotes/origin/master",
        "refs/remotes/origin/main",
        "refs/remotes/origin/special",
    ];
    let mut commits = Vec::new();
    for (n, reference) in refs.iter().enumerate() {
        f.write("value", format!("{n}\n"));
        let sha = f.commit("base candidate");
        f.run(&["update-ref", reference, &sha]);
        commits.push(sha);
    }
    f.run(&["symbolic-ref", "refs/remotes/origin/HEAD", refs[4]]);
    f.write("value", "review\n");
    let head = f.commit("head");
    for i in (0..refs.len()).rev() {
        let input = prepare_branch_input(f.ctx(), f.repo(), None).unwrap();
        assert_eq!(input.input.base_sha, commits[i]);
        assert_eq!(input.input.head_sha, head);
        assert!(
            input.input.hunks[0]
                .text
                .contains(&format!("-{i}\n+review"))
        );
        f.cleanup(input);
        f.run(&["update-ref", "-d", refs[i]]);
    }
    assert!(prepare_branch_input(f.ctx(), f.repo(), None).is_err());
    f.assert_clean();
}

#[test]
fn repo_git_staged_and_changes_snapshot_pins_the_reviewed_bytes() {
    let f = Fixture::new();
    let head = initial_changes(&f);
    f.write("tracked", "unstaged only\n");
    assert_eq!(
        prepare_staged_input(f.ctx(), f.repo())
            .unwrap_err()
            .to_string(),
        "no staged changes"
    );
    f.assert_clean();
    f.run(&["restore", "tracked"]);
    f.write("untracked", "excluded\n");
    assert_eq!(
        prepare_all_changes_input(f.ctx(), f.repo())
            .unwrap_err()
            .to_string(),
        "no tracked changes"
    );
    f.assert_clean();
    mixed_changes(&f);
    f.run(&["add", "bytes", "tracked"]);
    f.write("tracked", "worktree post-image\n");
    let staged = prepare_staged_input(f.ctx(), f.repo()).unwrap();
    let changes = prepare_all_changes_input(f.ctx(), f.repo()).unwrap();
    for input in [&staged, &changes] {
        assert_mixed(input);
        assert_eq!(input.input.mode, ReviewMode::Staged);
        assert_eq!(input.input.head_sha, head);
        assert_eq!(input.input.base_sha, head);
        assert!(!input.cwd().join("untracked").exists());
    }
    f.write("tracked", "later mutation\n");
    f.run(&["add", "tracked"]);
    for (input, expected) in [(staged, "captured"), (changes, "worktree post-image")] {
        let snapshot = input.snapshot.snapshot().unwrap();
        assert_eq!(input.input.source_snapshot.as_ref(), Some(snapshot));
        assert_eq!(snapshot.digest, snapshot_digest(snapshot).unwrap());
        let patch = &snapshot.patch;
        assert!(patch.contains(&format!("+{expected}\n")) && !patch.contains("later mutation"));
        assert_eq!(
            snapshot
                .entries
                .iter()
                .map(|entry| entry.path.as_str())
                .collect::<Vec<_>>(),
            ["bytes", "remove", "rename", "renamed", "tracked"]
        );
        assert!(snapshot.entries[1].deleted && snapshot.entries[2].deleted);
        assert_eq!(
            fs::read_to_string(input.cwd().join("tracked")).unwrap(),
            format!("{expected}\n")
        );
        f.cleanup(input);
    }
}

#[test]
fn repo_git_snapshot_unavailability_and_cancellation() {
    let f = Fixture::new();
    f.write("base", "base\n");
    let head = f.commit("base");
    symlink("base", f.repo().join("link")).unwrap();
    f.run(&["add", "link"]);
    let staged = prepare_staged_input(f.ctx(), f.repo()).unwrap();
    assert_eq!(
        staged.snapshot,
        RecordedSnapshotCapture::Unavailable(SnapshotUnavailable::Unsafe)
    );
    assert!(staged.input.source_snapshot.is_none());
    assert!(
        capture_index_snapshot(
            &f.git,
            staged.cwd(),
            &[],
            GitOptions {
                cancelled: Some(&|| true),
                ..f.ctx().options
            }
        )
        .unwrap_err()
        .is_cancelled()
    );
    let unsafe_path =
        capture_index_snapshot(&f.git, staged.cwd(), &["../escape".into()], f.ctx().options)
            .unwrap();
    assert_eq!(
        unsafe_path,
        RecordedSnapshotCapture::Unavailable(SnapshotUnavailable::Unsafe)
    );
    let failed = capture_index_snapshot(&f.git, f.test.root(), &[], f.ctx().options).unwrap();
    assert_eq!(
        failed,
        RecordedSnapshotCapture::Unavailable(SnapshotUnavailable::CaptureFailed)
    );
    f.cleanup(staged);
    f.run(&["reset", "HEAD", "link"]);
    f.run(&[
        "update-index",
        "--add",
        "--cacheinfo",
        &format!("160000,{head},gitlink"),
    ]);
    let gitlink = prepare_staged_input(f.ctx(), f.repo()).unwrap();
    assert_eq!(
        gitlink.snapshot,
        RecordedSnapshotCapture::Unavailable(SnapshotUnavailable::Unsafe)
    );
    f.cleanup(gitlink);
    f.run(&["reset", "HEAD", "gitlink"]);
    f.write("huge", vec![b'x'; 4_000_010]);
    f.run(&["add", "huge"]);
    let large = prepare_staged_input(f.ctx(), f.repo()).unwrap();
    assert_eq!(
        large.snapshot,
        RecordedSnapshotCapture::Unavailable(SnapshotUnavailable::TooLarge)
    );
    f.cleanup(large);
}

fn wrapper(f: &Fixture, body: &str) -> Git {
    let path = f.test.root().join("controlled-git");
    shell_fixture(
        &path,
        format!("#!/bin/sh\n{body}\nexec /usr/bin/git \"$@\"\n"),
    )
    .unwrap();
    let mut env = ChildEnv::from([
        ("PATH".into(), "/usr/bin:/bin".into()),
        ("LC_ALL".into(), "C".into()),
    ]);
    env.insert("HOME".into(), f.test.home.as_path().into());
    env.insert("XDG_CONFIG_HOME".into(), f.test.xdg_config.as_path().into());
    env.insert(
        "REVU_STATE_PATH".into(),
        f.test.root().join("state.db").into(),
    );
    env.insert("TMPDIR".into(), f.test.root().into());
    Git::new(&env).with_executable(path)
}

#[test]
fn repo_git_child_env_separates_fetch_from_offline_children() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let (checkout, cwd) = (root.join("checkout"), root.join("checkout/nested"));
    fs::create_dir_all(&cwd).unwrap();
    fs::write(checkout.join(".git"), "gitdir: fixture\n").unwrap();
    shell_fixture(&checkout.join("git"), "exit 99").unwrap();
    shell_fixture(&cwd.join("git"), "exit 99").unwrap();
    let script = r#"printf '%s\t%s\t%s\n' "$*" "$(/usr/bin/env | /usr/bin/cut -d= -f1 | /usr/bin/paste -sd, -)" "${REVU_GIT_AUTH-unset}" >> "$HOME/log"
case " $* " in
    *' --version '*) printf 'git version 2.49.0\n';;
    *' --name-only '*) printf 'filter.a=b.required\000';;
    *' --show-origin '*) printf 'command line:\tfalse\n';;
    *' fetch '*' https://github.com/'*) printf 'remote: fixture denied\n' >&2; exit 1;;
esac"#;
    shell_fixture(&root.join("git"), script).unwrap();
    let base = "PATH HOME LANG LC_ALL TMPDIR XDG_CONFIG_HOME";
    let remote = "GH_TOKEN GITHUB_TOKEN SSH_AUTH_SOCK HTTPS_PROXY INHERITED_SECRET";
    let mut env: ChildEnv = base
        .split_whitespace()
        .chain(remote.split_whitespace())
        .map(|key| (key.into(), root.into()))
        .collect();
    for key in ["LANG", "LC_ALL"] {
        env.insert(key.into(), "C".into());
    }
    let options = GitOptions::default();
    Git::new(&env).bytes(root, &["version"], options).unwrap();
    let path = std::env::join_paths([checkout.as_path(), Path::new("."), root]).unwrap();
    env.insert("PATH".into(), path);
    let pr_git = Git::new(&env).for_pull_request();
    pr_git.bytes(&cwd, &["diff"], options).unwrap();
    pr_git.bytes(&cwd, &["fetch", "origin"], options).unwrap();
    let gh = Gh::new(root.join("unused"), &env)
        .app(Arc::new(AppToken::default()), None)
        .unwrap();
    let app_git = gh
        .fetch_git(&fake("", "").info, &cwd, &pr_git, options)
        .unwrap();
    let result = app_git.bytes(&cwd, &["fetch", APP_URL], options);
    let error = result.unwrap_err().to_string();
    let log = fs::read_to_string(root.join("log")).unwrap();
    let lines: Vec<_> = log.lines().collect();
    assert_eq!(lines.len(), 13);
    assert_eq!(lines[5..8], lines[9..12]);
    let git_flags = "-c core.quotePath=false -c diff.mnemonicPrefix=false -c diff.noprefix=false ";
    let prefix = "-c core.quotePath=false -c diff.mnemonicPrefix=false -c diff.noprefix=false --no-pager --no-optional-locks --no-replace-objects -c core.hooksPath=/dev/null -c core.fsmonitor=false -c core.attributesFile=/dev/null -c submodule.recurse=false -c diff.submodule=short -c fetch.recurseSubmodules=false -c maintenance.auto=false -c gc.auto=0 -c log.showSignature=false -c gpg.program=/dev/null -c gpg.openpgp.program=/dev/null -c gpg.x509.program=/dev/null -c gpg.ssh.program=/dev/null --no-lazy-fetch ";
    let encoded = APP_HEADER.rsplit_once(' ').unwrap().1;
    assert!(error.contains("remote: fixture denied"), "{error}");
    assert!(!error.contains(APP_TOKEN) && !error.contains(encoded));
    let app_args = format!(
        "-c credential.helper= -c url.{APP_URL}.insteadOf={APP_URL} -c http.{APP_URL}.extraHeader= --config-env=http.{APP_URL}.extraHeader=REVU_GIT_AUTH fetch --no-recurse-submodules --no-auto-maintenance {APP_URL}"
    );
    let sequence = "version --version --name-only --show-origin diff --version --name-only --show-origin fetch --version --name-only --show-origin fetch";
    for (index, (line, command)) in lines.iter().zip(sequence.split_whitespace()).enumerate() {
        let (args, rest) = line.split_once('\t').unwrap();
        let (names, auth) = rest.split_once('\t').unwrap();
        assert!(!args.contains(APP_TOKEN) && !args.contains(encoded));
        assert_eq!(auth, if index == 12 { APP_HEADER } else { "unset" });
        let assert_command = |suffix| assert_eq!(args.strip_prefix(prefix), Some(suffix));
        match index {
            5 | 9 => assert_eq!(args, format!("{git_flags}--no-lazy-fetch --version")),
            6 | 10 => assert_command("config --includes --null --name-only --list"),
            7 | 11 => assert_command("config --show-origin --get filter.a=b.required"),
            8 => assert_command("fetch --no-recurse-submodules --no-auto-maintenance origin"),
            12 => assert_command(&app_args),
            _ => (),
        }
        assert!(args.split_whitespace().any(|arg| arg == command), "{args}");
        let mut expected: std::collections::BTreeSet<_> = base.split_whitespace().collect();
        expected.extend((index != 0).then_some("GIT_NO_LAZY_FETCH"));
        expected.extend((1..=4).contains(&index).then_some("GIT_ALLOW_PROTOCOL"));
        if matches!(index, 3 | 4 | 7 | 8 | 11 | 12) {
            expected.extend("GIT_CONFIG_COUNT GIT_CONFIG_KEY_0 GIT_CONFIG_VALUE_0 GIT_CONFIG_KEY_1 GIT_CONFIG_VALUE_1 GIT_CONFIG_KEY_2 GIT_CONFIG_VALUE_2 GIT_CONFIG_KEY_3 GIT_CONFIG_VALUE_3".split_whitespace());
        }
        if command == "fetch" {
            expected.extend(remote.split_whitespace());
        }
        if index == 12 {
            expected.remove("GH_TOKEN");
            expected.remove("GITHUB_TOKEN");
            expected.extend(
                "GIT_ASKPASS GIT_TERMINAL_PROMPT GIT_ALLOW_PROTOCOL REVU_GIT_AUTH GIT_TRACE2 GIT_TRACE2_EVENT GIT_TRACE2_PERF"
                    .split_whitespace(),
            );
        }
        let actual = names
            .split(',')
            .filter(|key| !matches!(*key, "PWD" | "SHLVL" | "_"))
            .collect();
        assert_eq!(expected, actual, "{args}");
    }
}

#[test]
fn repo_git_checkout_discovery_uses_the_callers_deadline() {
    let f = Fixture::new();
    f.write("nested/file", "base\n");
    f.commit("base");
    let cwd = f.repo().join("nested");
    let git = wrapper(
        &f,
        r#"
if [ "$7 $8" = 'rev-parse --show-toplevel' ]; then
    /bin/sleep 1.1
fi"#,
    );
    let short = GitOptions {
        timeout: Some(Duration::from_millis(50)),
        ..GitOptions::default()
    };
    assert!(matches!(
        local_review_root(&git, &cwd, short),
        Err(revu_engine::input::git::GitError::Timeout { millis: 50, .. })
    ));
    assert_eq!(
        local_review_root(&git, &cwd, GitOptions::default()).unwrap(),
        f.repo()
    );
    assert_eq!(
        local_review_root(&git, &cwd, f.ctx().options).unwrap(),
        f.repo()
    );
}

#[test]
fn repo_git_patch_failure_and_abort_cleanup() {
    let f = Fixture::new();
    initial_changes(&f);
    f.write("tracked", "changed\n");
    f.run(&["add", "tracked"]);
    let previous = f.run(&["diff", "--cached"]);
    let git = wrapper(
        &f,
        "case \" $* \" in *' apply '*) printf 'invalid patch' | /usr/bin/git apply --index --binary; exit $?;; esac",
    );
    let context = PrepareContext {
        git: &git,
        ..f.ctx()
    };
    let error = prepare_staged_input(context, f.repo()).unwrap_err();
    assert!(
        error.to_string().contains("apply --index --binary failed"),
        "{error:#?}"
    );
    f.assert_clean();
    let git = wrapper(
        &f,
        r#"
case " $* " in
  *' worktree add '*)
    /usr/bin/git "$@" || exit $?
    touch "$TMPDIR/registered"
    exec /bin/sleep 30;;
esac"#,
    );
    let marker = f.test.root().join("registered");
    let cancel = || marker.exists();
    let context = PrepareContext {
        git: &git,
        options: GitOptions {
            cancelled: Some(&cancel),
            ..f.ctx().options
        },
        ..f.ctx()
    };
    assert!(
        prepare_staged_input(context, f.repo())
            .unwrap_err()
            .to_string()
            .contains("cancelled")
    );
    assert!(
        marker.exists(),
        "cancellation must follow successful worktree creation"
    );
    f.assert_clean();
    assert_eq!(f.run(&["diff", "--cached"]), previous);
    assert_eq!(
        fs::read_to_string(f.repo().join("tracked")).unwrap(),
        "changed\n"
    );
}

struct Fake {
    info: PrInfo,
    head: String,
    calls: Cell<usize>,
    metadata_error: Option<&'static str>,
    checkout_error: bool,
}

impl VcsProvider for Fake {
    fn pr_info(&self, _: &PrRef) -> Result<PrInfo, ProviderError> {
        self.metadata_error.map_or_else(
            || Ok(self.info.clone()),
            |err| Err(io::Error::other(err).into()),
        )
    }
    fn checkout_worktree(
        &self,
        _: &PrInfo,
        cwd: &Path,
        repo: &Path,
        git: &Git,
        opts: GitOptions<'_>,
    ) -> Result<(), ProviderError> {
        self.calls.set(self.calls.get() + 1);
        revu_engine::input::worktree::populate_pr_worktree(git, repo, cwd, &self.head, opts)?;
        if self.checkout_error {
            return Err(io::Error::other("fixture checkout denied").into());
        }
        Ok(())
    }
}

#[test]
fn repo_git_pr_disables_helpers_but_local_checkout_keeps_filters() {
    let f = Fixture::new();
    f.write(".gitattributes", "clean.txt filter=clean-canary\nsmudge.txt filter=smudge-canary\nprocess.txt filter=process-canary\nconditional.txt filter=conditional-canary\nconverted.txt diff=conversion\nopaque.txt -diff\n");
    for file in [
        "clean.txt",
        "smudge.txt",
        "process.txt",
        "conditional.txt",
        "converted.txt",
        "opaque.txt",
    ] {
        f.write(file, "before\n");
    }
    f.write("binary.dat", b"before\0binary");
    let base = f.commit("base");
    for file in [
        "clean.txt",
        "smudge.txt",
        "process.txt",
        "conditional.txt",
        "converted.txt",
        "opaque.txt",
    ] {
        f.write(file, "after\n");
    }
    f.write("binary.dat", b"after\0binary");
    let head = f.commit("head");
    f.run(&[
        "config",
        "remote.origin.url",
        "https://github.com/owner/repo",
    ]);
    let root = f.test.root();
    let canaries = [
        "hook",
        "clean",
        "smudge",
        "process",
        "conditional",
        "textconv",
        "external",
        "fsmonitor",
    ];
    let command =
        |name: &str, action: &str| format!("printf x > '{}'; {action}", root.join(name).display());
    let hook = f.repo().join(".git/hooks/post-checkout");
    shell_fixture(&hook, command("hook", "exit 0")).unwrap();
    for (key, marker, action) in [
        ("filter.clean-canary.clean", "clean", "cat"),
        ("filter.smudge-canary.smudge", "smudge", "cat"),
        ("filter.process-canary.process", "process", "exit 1"),
        ("diff.conversion.textconv", "textconv", "cat \"$@\""),
        ("diff.external", "external", "exit 0"),
        ("core.fsmonitor", "fsmonitor", "exit 1"),
    ] {
        // A standalone script also accepts Git's appended textconv argument.
        let script = root.join(format!("{marker}.sh"));
        shell_fixture(&script, command(marker, action)).unwrap();
        if marker == "smudge" {
            fs::write(
                f.test.home.join(".gitconfig"),
                format!(
                    "[filter \"smudge-canary\"]\n\tclean = cat\n\tsmudge = {}\n\trequired = true\n",
                    script.display()
                ),
            )
            .unwrap();
        } else {
            f.run(&["config", key, script.to_str().unwrap()]);
        }
    }
    let conditional_script = root.join("conditional.sh");
    shell_fixture(&conditional_script, command("conditional", "cat")).unwrap();
    let conditional_config = root.join("conditional.gitconfig");
    fs::write(
        &conditional_config,
        format!(
            "[filter \"conditional-canary\"]\n\tclean = cat\n\tsmudge = {}\n\trequired = true\n",
            conditional_script.display()
        ),
    )
    .unwrap();
    let condition = format!(
        "includeIf.gitdir:{}/.git/worktrees/**.path",
        f.repo().canonicalize().unwrap().display()
    );
    f.run(&["config", &condition, conditional_config.to_str().unwrap()]);

    // Git can ignore an optional process filter's failed handshake. Require it
    // so plain and local checkouts fail after starting it, while PRs must
    // succeed without starting it.
    f.run(&["config", "filter.process-canary.required", "true"]);
    let process_control = root.join("process-positive-control");
    assert!(
        f.git
            .bytes(
                f.repo(),
                &[
                    "worktree",
                    "add",
                    "--detach",
                    process_control.to_str().unwrap(),
                    &head
                ],
                f.ctx().options
            )
            .is_err()
    );
    assert!(root.join("process").is_file());
    f.run(&["config", "--remove-section", "filter.process-canary"]);
    let _ = f.git.bytes(
        f.repo(),
        &[
            "worktree",
            "remove",
            "--force",
            process_control.to_str().unwrap(),
        ],
        f.ctx().options,
    );
    let plain = root.join("positive-control");
    f.git
        .bytes(
            f.repo(),
            &[
                "worktree",
                "add",
                "--detach",
                plain.to_str().unwrap(),
                &head,
            ],
            f.ctx().options,
        )
        .unwrap()
        .unwrap();
    let plain_git = |args: &[&str]| f.git.bytes(&plain, args, f.ctx().options);
    plain_git(&["add", "--renormalize", "."]).unwrap().unwrap();
    plain_git(&["diff", &base, &head]).unwrap().unwrap();
    plain_git(&["diff", "--no-ext-diff", &base, &head])
        .unwrap()
        .unwrap();
    plain_git(&["status", "--short"]).unwrap().unwrap();
    for marker in canaries {
        assert!(
            root.join(marker).is_file(),
            "plain Git must execute {marker}"
        );
        fs::remove_file(root.join(marker)).unwrap();
    }
    f.run(&["worktree", "remove", "--force", plain.to_str().unwrap()]);
    // Removal may consult the owner's fsmonitor; reset after the control.
    for marker in canaries {
        let _ = fs::remove_file(root.join(marker));
    }
    f.run(&[
        "config",
        "filter.process-canary.process",
        root.join("process.sh").to_str().unwrap(),
    ]);
    f.run(&["config", "filter.process-canary.required", "true"]);

    let provider = fake(&head, &base);
    let pr = prepare_pr_input(
        f.ctx(),
        f.repo(),
        PrRequest::Number(7),
        &provider,
        &PreparePrOptions::default(),
    )
    .unwrap();
    let prepared = &pr.prepared;
    assert!(prepared.git().is_pull_request());
    assert_eq!(
        fs::read_to_string(prepared.cwd().join("conditional.txt")).unwrap(),
        "after\n"
    );
    assert_eq!(
        fs::read_to_string(prepared.cwd().join("smudge.txt")).unwrap(),
        "after\n"
    );
    for file in ["opaque.txt", "binary.dat"] {
        assert!(prepared.input.changed_files.contains(&file.to_owned()));
        assert!(!prepared.input.hunks.iter().any(|h| h.file == file));
    }
    assert!(
        prepared
            .input
            .hunks
            .iter()
            .any(|h| h.file == "converted.txt" && h.text.contains("+after"))
    );
    let git = prepared.git();
    let cwd = prepared.cwd();
    git.bytes(cwd, &["diff", &base, &head], f.ctx().options)
        .unwrap()
        .unwrap();
    git.bytes(cwd, &["add", "--renormalize", "."], f.ctx().options)
        .unwrap()
        .unwrap();
    git.bytes(cwd, &["status", "--short"], f.ctx().options)
        .unwrap()
        .unwrap();
    git.bytes(
        cwd,
        &["-c", "core.filemode=true", "status", "--short"],
        f.ctx().options,
    )
    .unwrap()
    .unwrap();
    git.bytes(
        cwd,
        &["-c", "core.autocrlf=false", "diff", &base, &head],
        f.ctx().options,
    )
    .unwrap()
    .unwrap();
    git.bytes(
        cwd,
        &[
            "--literal-pathspecs",
            "diff",
            &base,
            &head,
            "--",
            "converted.txt",
        ],
        f.ctx().options,
    )
    .unwrap()
    .unwrap();
    assert!(matches!(
        git.bytes(
            cwd,
            &["-c", "core.fsmonitor=true", "status"],
            f.ctx().options
        ),
        Err(GitError::Policy(_))
    ));
    git.bytes(
        cwd,
        &["blame", &head, "--", "converted.txt"],
        f.ctx().options,
    )
    .unwrap()
    .unwrap();
    pr.prepared.cleanup(&f.git).unwrap();
    for marker in canaries {
        assert!(!root.join(marker).exists(), "PR executed {marker}");
    }

    assert!(prepare_branch_input(f.ctx(), f.repo(), Some(&base)).is_err());
    assert!(
        root.join("process").is_file(),
        "local Git lost process filter"
    );
    assert!(!root.join("hook").exists());
    f.run(&["config", "--remove-section", "filter.process-canary"]);
    let local = prepare_branch_input(f.ctx(), f.repo(), Some(&base)).unwrap();
    for marker in ["smudge", "conditional", "textconv"] {
        assert!(root.join(marker).exists(), "local Git lost {marker}");
    }
    assert!(
        !root.join("hook").exists(),
        "local worktree must not execute hooks"
    );
    local.cleanup(&f.git).unwrap();
    let _ = fs::remove_file(root.join("clean"));
    f.write("clean.txt", "local change\n");
    let changes = prepare_all_changes_input(f.ctx(), f.repo()).unwrap();
    assert!(
        root.join("clean").exists(),
        "local changes must keep clean filters"
    );
    assert!(!root.join("hook").exists());
    f.cleanup(changes);
    f.assert_clean();
}

#[test]
fn repo_git_pr_legacy_git_refuses_promisor_repository_but_reads_complete_repo() {
    let f = Fixture::new();
    let head = initial_changes(&f);
    let legacy = wrapper(
        &f,
        r#"if [ -n "${GIT_CONFIG_COUNT+x}" ]; then
    printf 'legacy fixture requires command-line configuration overrides\n' >&2; exit 1
fi
for arg in "$@"; do
    if [ "$arg" = --no-lazy-fetch ]; then
        printf 'unknown option: --no-lazy-fetch\n' >&2; exit 129
    fi
done"#,
    )
    .for_pull_request();
    assert_eq!(
        legacy
            .resolve_commit(f.repo(), "HEAD", f.ctx().options)
            .unwrap(),
        head
    );
    f.run(&["config", "filter.fixture.required", "true"]);
    assert_eq!(
        legacy
            .text(
                f.repo(),
                &["config", "--get", "filter.fixture.required"],
                f.ctx().options
            )
            .unwrap()
            .unwrap()
            .trim(),
        "false"
    );
    f.run(&["config", "filter.fixture=ambiguous.required", "true"]);
    assert_eq!(
        f.git
            .for_pull_request()
            .text(
                f.repo(),
                &["config", "--get", "filter.fixture=ambiguous.required"],
                f.ctx().options
            )
            .unwrap()
            .unwrap()
            .trim(),
        "false"
    );
    let error = legacy
        .resolve_commit(f.repo(), "HEAD", f.ctx().options)
        .unwrap_err();
    assert!(
        error
            .to_string()
            .contains("filter name cannot be safely overridden"),
        "{error}"
    );
    f.run(&["config", "--unset", "filter.fixture=ambiguous.required"]);
    f.run(&["config", "remote.origin.promisor", "true"]);
    let error = legacy
        .resolve_commit(f.repo(), "HEAD", f.ctx().options)
        .unwrap_err();
    assert!(
        error
            .to_string()
            .contains("legacy Git cannot disable lazy fetching for promisor sources")
    );
}

#[test]
fn repo_git_pr_fetch_preserves_url_rewriting_without_network() {
    let f = Fixture::new();
    let base = initial_changes(&f);
    let origin = f.test.root().join("origin.git");
    let target = f.test.root().join("target");
    fs::create_dir(&target).unwrap();
    let git = &f.git;
    let opts = f.ctx().options;
    git.bytes(
        f.test.root(),
        &["init", "--bare", origin.to_str().unwrap()],
        opts,
    )
    .unwrap()
    .unwrap();
    git.bytes(
        f.repo(),
        &["push", origin.to_str().unwrap(), "HEAD:refs/heads/main"],
        opts,
    )
    .unwrap()
    .unwrap();
    git.bytes(&target, &["init"], opts).unwrap().unwrap();
    let url = "https://github.com/owner/repo.git";
    let rewrite = format!("url.file://{}.insteadOf", origin.display());
    for (key, value) in [
        ("remote.origin.url", url),
        (rewrite.as_str(), url),
        ("protocol.file.allow", "always"),
    ] {
        git.bytes(&target, &["config", key, value], opts)
            .unwrap()
            .unwrap();
    }
    let config_before = fs::read(target.join(".git/config")).unwrap();
    let fetch_head = target.join(".git/FETCH_HEAD");
    fs::write(&fetch_head, "previous fetch\n").unwrap();
    assert!(git.resolve_commit(&target, &base, opts).is_err());
    ensure_base_commit(git, &target, &base, "main", TEST_WATCHDOG, opts).unwrap();
    assert_eq!(git.resolve_commit(&target, &base, opts).unwrap(), base);
    assert_eq!(fs::read_to_string(fetch_head).unwrap(), "previous fetch\n");
    assert_eq!(fs::read(target.join(".git/config")).unwrap(), config_before);

    git.bytes(
        &target,
        &["config", "core.alternateRefsCommand", "/usr/bin/true"],
        opts,
    )
    .unwrap()
    .unwrap();
    let config_before = fs::read(target.join(".git/config")).unwrap();
    let error = git
        .for_pull_request()
        .bytes(&target, &["fetch", "origin", "main"], opts)
        .unwrap_err();
    assert!(matches!(error, GitError::Policy(_)));
    assert!(
        error
            .to_string()
            .contains("custom alternate reference commands")
    );
    assert_eq!(fs::read(target.join(".git/config")).unwrap(), config_before);
}

#[test]
fn repo_git_pr_comparison_output_limit() {
    use revu_engine::input::git::PR_COMPARISON_LIMIT;
    assert_eq!(PR_COMPARISON_LIMIT, 64 * 1024 * 1024);
    let f = Fixture::new();
    // Each stream fits the individual bound, but their combined output does not.
    let git = wrapper(
        &f,
        "case \" $* \" in *' diff '*) /bin/dd if=/dev/zero bs=1048576 count=33 2>/dev/null; /bin/dd if=/dev/zero bs=1048576 count=33 >&2 2>/dev/null; exit 0;; esac",
    );
    f.write("file.txt", "before\n");
    let base = f.commit("base");
    f.write("file.txt", format!("{}\n", "x".repeat(4096)));
    let head = f.commit("head");
    f.run(&[
        "config",
        "remote.origin.url",
        "https://github.com/owner/repo",
    ]);
    let provider = fake(&head, &base);
    let context = PrepareContext {
        git: &git,
        ..f.ctx()
    };
    let error = prepare_pr_input(
        context,
        f.repo(),
        PrRequest::Number(7),
        &provider,
        &PreparePrOptions::default(),
    )
    .unwrap_err();
    assert!(error.to_string().contains("exceeded its bound"), "{error}");
    f.assert_clean();
    let pr = prepare_pr_input(
        f.ctx(),
        f.repo(),
        PrRequest::Number(7),
        &provider,
        &PreparePrOptions::default(),
    )
    .unwrap();
    assert!(pr.prepared.input.hunks[0].text.contains(&"x".repeat(4096)));
    // Ask's existing narrower caller-supplied limit still produces an omitted
    // comparison, not the hard PR limit error.
    assert!(
        pr.prepared
            .git()
            .bytes(
                pr.prepared.cwd(),
                &["diff", &base, &head],
                GitOptions {
                    stdout_limit: Some(256),
                    ..f.ctx().options
                }
            )
            .unwrap()
            .is_none()
    );
    f.cleanup(pr.prepared);
}

fn fake(head: &str, base: &str) -> Fake {
    Fake {
        info: PrInfo {
            repo: "owner/repo".into(),
            number: 7,
            head_sha: head.into(),
            base_sha: base.into(),
            base_ref: "main".into(),
        },
        head: head.into(),
        calls: Cell::new(0),
        metadata_error: None,
        checkout_error: false,
    }
}

#[test]
fn repo_git_pr_identity_mismatch_and_provider_errors_cleanup() {
    let f = Fixture::new();
    let base = initial_changes(&f);
    mixed_changes(&f);
    let head = f.commit("head");
    f.run(&[
        "config",
        "remote.origin.url",
        "https://github.com/Owner/Repo.git",
    ]);
    let mut provider = fake(&head, &base);
    let run = |provider: &Fake| {
        prepare_pr_input(
            f.ctx(),
            f.repo(),
            PrRequest::Number(7),
            provider,
            &PreparePrOptions::default(),
        )
    };
    for detail in ["offline", "permission denied"] {
        provider.metadata_error = Some(detail);
        assert_eq!(run(&provider).unwrap_err().to_string(), detail);
    }
    provider.metadata_error = None;
    let bad = PrRef {
        repo: "other/repo".into(),
        number: 7,
    };
    assert!(
        prepare_pr_input(
            f.ctx(),
            f.repo(),
            PrRequest::Ref(&bad),
            &provider,
            &PreparePrOptions::default()
        )
        .unwrap_err()
        .to_string()
        .contains("does not match PR base other/repo")
    );
    provider.info.repo = bad.repo;
    assert!(
        run(&provider)
            .unwrap_err()
            .to_string()
            .contains("does not match PR base other/repo")
    );
    assert_eq!(provider.calls.get(), 0);
    f.assert_clean();
    provider.info.repo = "owner/repo".into();
    provider.checkout_error = true;
    assert_eq!(
        run(&provider).unwrap_err().to_string(),
        "fixture checkout denied"
    );
    f.assert_clean();
    provider.checkout_error = false;
    provider.head.clone_from(&base);
    assert_eq!(
        run(&provider).unwrap_err().to_string(),
        format!("PR checkout HEAD mismatch: expected {head}, got {base}")
    );
    f.assert_clean();
    provider.head.clone_from(&head);
    let pr = run(&provider).unwrap();
    assert_eq!(pr.target_base_sha, base);
    assert_eq!(pr.prepared.input.head_sha, head);
    assert_eq!(pr.prepared.input.mode, ReviewMode::Pr);
    assert_eq!(pr.prepared.input.pr, Some(7));
    assert_mixed(&pr.prepared);
    f.cleanup(pr.prepared);
}

#[test]
fn repo_git_pr_fetch_sequence_never_substitutes_tip() {
    let f = Fixture::new();
    let head = initial_changes(&f);
    let missing = "1234567890abcdef1234567890abcdef12345678";
    // Both attempts use the same timeout. Leave headroom for the successful
    // fallback under load and block the exact fetch well beyond that timeout.
    let fetch_timeout = Duration::from_secs(10);
    let git = wrapper(
        &f,
        &format!(
            r#"
case " $* " in
  *' cat-file -e {missing}^{{commit}} '*) test -f "$TMPDIR/present"; exit $?;;
esac
case " $* " in
  *' fetch '*)
    for target in "$@"; do :; done
    printf '%s\n' "$target" >> "$TMPDIR/fetches"
    mode=
    IFS= read -r mode < "$TMPDIR/mode"
    if [ "$target" = '{missing}' ]; then
        case "$mode" in exact) : > "$TMPDIR/present"; exit 0;; timeout) exec /bin/sleep 60;; *) exit 1;; esac
    fi
    if [ "$mode" = failed ]; then printf '%s' 'fallback fetch failed' >&2; exit 5; fi
    if [ "$mode" != moved ]; then : > "$TMPDIR/present"; fi
    exit 0;;
esac"#
        ),
    );
    let mark = f.test.root().join("present");
    let log = f.test.root().join("fetches");
    ensure_base_commit(
        &git,
        f.repo(),
        &head,
        "main",
        fetch_timeout,
        f.ctx().options,
    )
    .unwrap();
    assert!(!log.exists());
    for (mode, ref_name, expected_log, expected_error) in [
        ("exact", "main", format!("{missing}\n"), None),
        ("fallback", "main", format!("{missing}\nmain\n"), None),
        ("timeout", "main", format!("{missing}\nmain\n"), None),
        (
            "moved",
            "main",
            format!("{missing}\nmain\n"),
            Some(format!(
                "PR checkout is missing required base commit {missing}"
            )),
        ),
        (
            "failed",
            "main",
            format!("{missing}\nmain\n"),
            Some(
                "git fetch --no-tags --no-write-fetch-head --quiet origin main failed (exit 5): fallback fetch failed"
                    .into(),
            ),
        ),
        (
            "fallback",
            "--option",
            format!("{missing}\n"),
            Some("unsafe PR base ref: --option".to_owned()),
        ),
    ] {
        let _ = fs::remove_file(&mark);
        let _ = fs::remove_file(&log);
        fs::write(f.test.root().join("mode"), format!("{mode}\n")).unwrap();
        let result = ensure_base_commit(
            &git,
            f.repo(),
            missing,
            ref_name,
            fetch_timeout,
            f.ctx().options,
        );
        assert_eq!(
            result.err().map(|err| err.to_string()),
            expected_error,
            "{mode}"
        );
        assert_eq!(fs::read_to_string(&log).unwrap(), expected_log, "{mode}");
    }
    f.assert_clean();
}

#[test]
fn repo_git_pr_recovered_advertised_base_is_not_the_moved_tip() {
    let f = Fixture::new();
    f.write("a.ts", "first\n");
    let merge = f.commit("merge");
    f.write("a.ts", "pinned head\n");
    let head = f.commit("PR");
    f.run(&["switch", "-c", "target", &merge]);
    f.write("a.ts", "advertised target\n");
    let target = f.commit("advertised");
    f.write("a.ts", "moved target\n");
    f.commit("moved tip");
    let origin = f.test.root().join("base-origin.git");
    f.git
        .bytes(
            f.repo(),
            &[
                "-c",
                "protocol.file.allow=always",
                "clone",
                "--bare",
                "--no-local",
                ".",
                origin.to_str().unwrap(),
            ],
            f.ctx().options,
        )
        .unwrap()
        .unwrap();
    let mut provider = fake(&head, &target);
    provider.info.base_ref = "target".into();
    for mode in ["exact", "fallback", "moved"] {
        if mode == "moved" {
            // The origin no longer advertises a branch containing the requested object.
            f.run(&[
                "-C",
                origin.to_str().unwrap(),
                "update-ref",
                "refs/heads/target",
                &head,
            ]);
        }
        let source = f.test.root().join(mode);
        f.git
            .bytes(
                f.repo(),
                &[
                    "-c",
                    "protocol.file.allow=always",
                    "clone",
                    "--no-local",
                    "--single-branch",
                    "--branch",
                    "fixture",
                    origin.to_str().unwrap(),
                    source.to_str().unwrap(),
                ],
                f.ctx().options,
            )
            .unwrap()
            .unwrap();
        let source = source.canonicalize().unwrap();
        let url = "https://github.com/Owner/Repo";
        f.run(&[
            "-C",
            source.to_str().unwrap(),
            "config",
            "remote.origin.url",
            url,
        ]);
        f.run(&[
            "-C",
            source.to_str().unwrap(),
            "config",
            &format!("url.file://{}.insteadOf", origin.display()),
            url,
        ]);
        assert!(
            f.git
                .resolve_commit(&source, &target, f.ctx().options)
                .is_err()
        );
        let wrapper = wrapper(
            &f,
            &format!(
                r#"
case " $* " in
  *' fetch '*)
    test "$PWD" = '{}' || exit 2
    for target in "$@"; do :; done
    printf '%s\n' "$target" >> "$TMPDIR/attempts"
    if [ '{mode}' != exact ] && [ "$target" = '{target}' ]; then exit 1; fi
    exec /usr/bin/git -c protocol.file.allow=always "$@";;
esac"#,
                source.display()
            ),
        );
        let context = PrepareContext {
            git: &wrapper,
            ..f.ctx()
        };
        let result = prepare_pr_input(
            context,
            &source,
            PrRequest::Number(7),
            &provider,
            &PreparePrOptions::default(),
        );
        if mode == "moved" {
            assert_eq!(
                result.unwrap_err().to_string(),
                format!("PR checkout is missing required base commit {target}")
            );
        } else {
            let pr = result.unwrap();
            assert_eq!(pr.target_base_sha, target);
            assert_eq!(pr.prepared.input.base_sha, merge);
            assert_eq!(pr.prepared.input.head_sha, head);
            assert_eq!(pr.prepared.input.changed_files, ["a.ts"]);
            assert!(pr.prepared.input.hunks[0].text.ends_with("+pinned head"));
            let owned = pr.prepared.cwd().parent().unwrap().to_owned();
            assert!(owned.exists());
            pr.prepared.cleanup(&f.git).unwrap();
            assert!(!owned.exists());
        }
        let log = f.test.root().join("attempts");
        assert_eq!(
            fs::read_to_string(&log).unwrap(),
            if mode == "exact" {
                format!("{target}\n")
            } else {
                format!("{target}\ntarget\n")
            }
        );
        fs::remove_file(log).unwrap();
        let registration = f.run(&[
            "-C",
            source.to_str().unwrap(),
            "worktree",
            "list",
            "--porcelain",
        ]);
        assert_eq!(
            registration
                .lines()
                .filter(|line| line.starts_with("worktree "))
                .collect::<Vec<_>>(),
            [format!("worktree {}", source.display())],
            "{mode}: {registration}"
        );
        f.assert_clean();
    }
}

#[test]
fn repo_git_pr_base_arrives_with_pinned_head() {
    pr_fetch_fixture(false);
    pr_fetch_fixture(true);
}

fn pr_fetch_fixture(app: bool) {
    let f = Fixture::new();
    f.write("a.ts", "original\n");
    let initial = f.commit("original");
    f.run(&["switch", "-c", if app { "app-base" } else { "topic" }]);
    f.write("a.ts", "advertised base\n");
    let base = f.commit("advertised base");
    if app {
        f.run(&["switch", "-c", "topic", &initial]);
        let helper = format!(
            "[credential]\nhelper = !/usr/bin/touch \"$HOME/helper-ran\"\n[trace2]\nnormalTarget = {0}\neventTarget = {0}\nperfTarget = {0}\nenvVars = REVU_GIT_AUTH\n",
            f.test.root().join("git-trace").display(),
        );
        fs::write(f.test.home.join(".gitconfig"), helper).unwrap();
    }
    f.write("a.ts", "pinned head\n");
    let head = f.commit("PR");
    let source = f.test.root().join("source");
    f.git
        .bytes(
            f.repo(),
            &[
                "-c",
                "protocol.file.allow=always",
                "clone",
                "--no-local",
                "--single-branch",
                "--branch",
                "fixture",
                ".",
                source.to_str().unwrap(),
            ],
            f.ctx().options,
        )
        .unwrap()
        .unwrap();
    let source = source.canonicalize().unwrap();
    let url = "https://github.com/owner/repo";
    f.run(&[
        "-C",
        source.to_str().unwrap(),
        "config",
        "remote.origin.url",
        url,
    ]);
    f.run(&[
        "-C",
        source.to_str().unwrap(),
        "config",
        &format!("url.file://{}.insteadOf", f.repo().display()),
        url,
    ]);
    assert_eq!(
        f.git
            .resolve_commit(&source, "HEAD", f.ctx().options)
            .unwrap(),
        initial
    );
    let lookup = |oid: &str| f.git.resolve_commit(&source, oid, f.ctx().options);
    for revision in [&base, &head] {
        assert!(
            f.git
                .resolve_commit(&source, revision, f.ctx().options)
                .is_err()
        );
    }
    let git = wrapper(
        &f,
        &format!(
            r#"
case " $* " in
  *' fetch '*)
    test "$PWD" = '{}' || exit 2
    for arg do address=$target; target=$arg; done
    if [ '{app}' = true ]; then
        printf '%s\t%s\t%s\n' "$address" "$target" "$REVU_GIT_AUTH" >> "$TMPDIR/attempts"
        test "$GIT_ALLOW_PROTOCOL:$GIT_TERMINAL_PROMPT:${{GIT_ASKPASS-unset}}" = https:0: || exit 2
        set -- "$@" --
        while [ "$1" != fetch ]; do arg=$1; shift; set -- "$@" "$arg"; done
        while [ "$1" != -- ]; do shift; done
        shift
        printf 'protocol=https\nhost=github.com\n\n' | /usr/bin/git "$@" credential fill >/dev/null 2>&1
        unset REVU_GIT_AUTH GIT_ALLOW_PROTOCOL
        exec /usr/bin/git -c protocol.file.allow=always fetch --no-write-fetch-head '{}' "$target"
    fi
    printf '%s\n' "$target" >> "$TMPDIR/attempts"
    test "$target" = '{head}' || exit 1
    exec /usr/bin/git -c protocol.file.allow=always "$@";;
esac"#,
            source.display(),
            f.repo().display()
        ),
    );
    let gh = f.test.root().join("gh");
    let metadata = serde_json::json!({
        "number":7, "baseRefName":"moved", "baseRefOid":base,
        "headRefName":"topic", "headRefOid":head, "author":{"login":"fixture"}
    });
    shell_fixture(&gh, format!("printf '%s\\n' '{}'", metadata)).unwrap();
    let config = source.join(".git/config");
    let before = fs::read(&config).unwrap();
    let env = ChildEnv::from([("HOME".into(), f.test.home.as_path().into())]);
    let ctx = PrepareContext {
        git: &git,
        ..f.ctx()
    };
    let run = |p: &Gh| prepare_pr_input(ctx, &source, PrRequest::Number(7), p, &Default::default());
    let log = f.test.root().join("attempts");
    let tokens = Arc::new(AppToken::default());
    let mut provider = Gh::new(&gh, &env);
    if app {
        let denied = Gh::new(&gh, &env)
            .app(Arc::new(AppToken(AtomicUsize::new(0), true)), None)
            .unwrap();
        assert_eq!(
            run(&denied).unwrap_err().to_string(),
            "GitHub App token acquisition failed"
        );
        assert!(!log.exists());
        provider = provider.app(tokens.clone(), Some("other/repo")).unwrap();
    }
    let pr = run(&provider).unwrap();
    assert_eq!(pr.target_base_sha, base);
    assert_eq!(
        &pr.prepared.input.base_sha,
        if app { &initial } else { &base }
    );
    assert_eq!(pr.prepared.input.head_sha, head);
    assert_eq!(pr.prepared.input.changed_files, ["a.ts"]);
    assert_eq!(
        fs::read_to_string(pr.prepared.cwd().join("a.ts")).unwrap(),
        "pinned head\n"
    );
    let expected = if app {
        assert_eq!(tokens.0.load(Ordering::Relaxed), 2);
        assert_eq!(lookup(&base).unwrap(), base);
        assert_eq!(lookup(&head).unwrap(), head);
        assert!(!f.test.home.join("helper-ran").exists());
        let trace = fs::read_to_string(f.test.root().join("git-trace")).unwrap();
        assert!(!trace.is_empty() && !trace.contains(APP_HEADER));
        format!("{APP_URL}\t{head}\t{APP_HEADER}\n{APP_URL}\t{base}\t{APP_HEADER}\n")
    } else {
        format!("{head}\n")
    };
    assert_eq!(fs::read_to_string(&log).unwrap(), expected);
    assert_eq!(fs::read(config).unwrap(), before);
    pr.prepared.cleanup(&f.git).unwrap();
    if app {
        fs::remove_file(&log).unwrap();
        let local_tokens = Arc::new(AppToken(AtomicUsize::new(0), true));
        let local = Gh::new(&gh, &env).app(local_tokens.clone(), None).unwrap();
        let pr = run(&local).unwrap();
        // Metadata uses the first token; a second lookup for Git would fail.
        assert_eq!(local_tokens.0.load(Ordering::Relaxed), 1);
        assert!(!log.exists());
        pr.prepared.cleanup(&f.git).unwrap();

        f.run(&["switch", "app-base"]);
        let missing = f.commit("new advertised base");
        assert!(lookup(&missing).is_err());
        let mut metadata = metadata;
        metadata["baseRefOid"] = serde_json::json!(missing);
        shell_fixture(&gh, format!("printf '%s\\n' '{}'", metadata)).unwrap();
        let calls = tokens.0.load(Ordering::Relaxed);
        let pr = run(&provider).unwrap();
        assert_eq!(tokens.0.load(Ordering::Relaxed), calls + 2); // Metadata and Git fetch.
        assert_eq!(pr.target_base_sha, missing);
        assert_eq!(
            fs::read_to_string(&log).unwrap(),
            format!("{APP_URL}\t{missing}\t{APP_HEADER}\n")
        );
        pr.prepared.cleanup(&f.git).unwrap();
    }
    f.assert_clean();
}

#[test]
fn repo_git_pr_incremental_noops_and_profile_restoration() {
    let f = Fixture::new();
    f.write("keep.ts", "base\n");
    let merge = f.commit("merge base");
    f.write("keep.ts", "prior\n");
    let prior = f.commit("prior review");
    let prior_tree = f.run(&["rev-parse", "HEAD^{tree}"]);
    f.write("ignore.txt", "new\n");
    let head = f.commit("delta");
    let tree = f.run(&["rev-parse", "HEAD^{tree}"]);
    f.run(&["switch", "-c", "target", &merge]);
    f.write("base-only", "base moved\n");
    let target = f.commit("target base");
    f.run(&[
        "config",
        "remote.origin.url",
        "https://github.com/Owner/Repo",
    ]);
    let provider = fake(&head, &target);
    let ignore = vec!["ignore.txt".to_owned()];
    let run = |opts: PreparePrOptions<'_>| {
        prepare_pr_input(f.ctx(), f.repo(), PrRequest::Number(7), &provider, &opts).unwrap()
    };
    for (fresh, stronger, reviewed_tree, expected, reason) in [
        (
            false,
            false,
            prior_tree.as_str(),
            PrScope::Incremental,
            "prior head available",
        ),
        (
            false,
            false,
            tree.as_str(),
            PrScope::Incremental,
            "unchanged rewrite",
        ),
        (
            true,
            false,
            prior_tree.as_str(),
            PrScope::Full,
            "re-review requested with --fresh",
        ),
        (
            false,
            true,
            prior_tree.as_str(),
            PrScope::Full,
            "profile deep stronger than last reviewed standard",
        ),
    ] {
        let opts = PreparePrOptions {
            incremental_from: Some(&prior),
            reviewed_base_sha: Some(&merge),
            reviewed_tree_oid: Some(reviewed_tree),
            fresh,
            requested_profile: stronger.then_some("deep"),
            reviewed_profile: Some("standard"),
            selection_options: revu_engine::input::selection::SelectionOptions {
                review_ignore: Some(&ignore),
                ..Default::default()
            },
            ..Default::default()
        };
        let pr = run(opts);
        assert_eq!(pr.scope, expected);
        assert_eq!(pr.scope_reason, reason);
        assert_eq!(pr.prepared.input.head_sha, head);
        assert_eq!(pr.prepared.input.base_sha, merge);
        assert_eq!(pr.target_base_sha, target);
        assert_eq!(pr.full_added_lines["keep.ts"], [1]);
        assert_eq!(pr.full_hunk_spans["keep.ts"][0].start, 1);
        assert_eq!(pr.full_hunk_spans["keep.ts"][0].end, 1);
        match reason {
            "prior head available" => {
                assert_eq!(pr.scoped_files.as_deref().unwrap(), ["ignore.txt"]);
                let [delta] = pr.delta_hunks.as_deref().unwrap() else {
                    panic!("expected one delta hunk")
                };
                let [retained] = pr.prepared.input.hunks.as_slice() else {
                    panic!("expected one intersecting full-PR hunk")
                };
                assert_eq!(
                    (delta.file.as_str(), delta.added_lines.as_slice()),
                    ("ignore.txt", &[1][..])
                );
                assert_eq!(retained, delta);
                let selected = revu_engine::input::selection::select_review_input(
                    &f.git,
                    &pr.prepared.input,
                    revu_engine::input::selection::SelectionOptions {
                        review_ignore: Some(&ignore),
                        ..Default::default()
                    },
                );
                assert!(selected.input.hunks.is_empty());
            }
            "unchanged rewrite" => assert!(pr.prepared.input.hunks.is_empty()),
            _ => assert_eq!(pr.prepared.input.hunks.len(), 2),
        }
        f.cleanup(pr.prepared);
    }
}

#[test]
fn repo_git_pr_delta_context_excludes_reviewed_additions_and_ignored_files() {
    let f = Fixture::new();
    f.write("api.ts", "base\n");
    let base = f.commit("base");
    f.write("api.ts", "base\nfunction reviewedEarlier() {}\n");
    let prior = f.commit("prior review");
    f.write(
        "api.ts",
        "base\nfunction reviewedEarlier() {}\nfunction pushedNow() {}\n",
    );
    f.write("ignore.txt", "ignored\n");
    let head = f.commit("delta");
    f.run(&[
        "config",
        "remote.origin.url",
        "https://github.com/Owner/Repo",
    ]);
    let opts = PreparePrOptions {
        incremental_from: Some(&prior),
        reviewed_base_sha: Some(&base),
        ..Default::default()
    };
    let provider = fake(&head, &base);
    let pr = prepare_pr_input(f.ctx(), f.repo(), PrRequest::Number(7), &provider, &opts).unwrap();
    assert_eq!(pr.scope, PrScope::Incremental);
    let mut selected = pr.prepared.input.clone();
    selected.hunks.retain(|hunk| hunk.file == "api.ts");
    let added = |input: &revu_core::types::ReviewInput| {
        let [hunk] = input.hunks.as_slice() else {
            panic!("expected one hunk")
        };
        assert_eq!(hunk.file, "api.ts");
        hunk.added_lines.clone()
    };
    assert_eq!(added(&selected), [2, 3]);
    assert_eq!(added(&pr.delta_context_input(&selected).unwrap()), [3]);
    f.cleanup(pr.prepared);
}

#[test]
fn repo_git_pr_delta_context_excludes_merged_base_hunks_in_selected_files() {
    assert_merged_base_delta_context(false);
}

#[test]
fn repo_git_pr_delta_context_excludes_upstream_lines_in_mixed_hunk() {
    assert_merged_base_delta_context(true);
}

fn assert_merged_base_delta_context(mixed: bool) {
    let f = Fixture::new();
    let tail = format!("anchor\n{}base end\n", "context\n".repeat(12));
    let base_text = format!("base start\n{tail}");
    f.write("api.ts", &base_text);
    let base = f.commit("base");
    f.run(&["switch", "-c", "target"]);
    f.write(
        "api.ts",
        format!("base start\nfunction upstreamOnly() {{}}\n{tail}"),
    );
    let target = f.commit("upstream addition");
    f.run(&["switch", "fixture"]);
    let reviewed = format!("{base_text}function reviewedEarlier() {{}}\n");
    f.write("api.ts", &reviewed);
    let prior = f.commit("prior review");
    let pushed = if mixed {
        reviewed.replace("anchor\n", "anchor\nfunction pushedNow() {}\n")
    } else {
        format!("{reviewed}function pushedNow() {{}}\n")
    };
    f.write("api.ts", pushed);
    f.commit("PR addition");
    f.run(&["merge", "--no-edit", "target"]);
    let head = f.run(&["rev-parse", "HEAD"]);
    f.run(&[
        "config",
        "remote.origin.url",
        "https://github.com/Owner/Repo",
    ]);
    let opts = PreparePrOptions {
        incremental_from: Some(&prior),
        reviewed_base_sha: Some(&base),
        ..Default::default()
    };
    let provider = fake(&head, &target);
    let pr = prepare_pr_input(f.ctx(), f.repo(), PrRequest::Number(7), &provider, &opts).unwrap();
    assert_eq!(pr.scope, PrScope::Incremental);
    let delta = pr.delta_hunks.as_deref().unwrap();
    let expected = if mixed {
        let [pushed] = delta else {
            panic!("expected one mixed upstream and PR delta hunk");
        };
        assert!(pushed.text.contains("+function upstreamOnly()"));
        assert!(pushed.text.contains("+function pushedNow()"));
        assert_eq!(pushed.added_lines, [2, 4]);
        let mut expected = pushed.clone();
        expected.text = expected.text.replace("\n+function upstreamOnly() {}", "");
        expected.new_lines -= 1;
        expected.added_lines = vec![4];
        expected
    } else {
        let [upstream, pushed] = delta else {
            panic!("expected separate upstream and PR delta hunks");
        };
        assert_eq!(upstream.file, "api.ts");
        assert_eq!(pushed.file, "api.ts");
        assert!(upstream.text.contains("+function upstreamOnly()"));
        assert!(pushed.text.contains("+function pushedNow()"));
        pushed.clone()
    };
    let input = pr.delta_context_input(&pr.prepared.input).unwrap();
    assert_eq!(input.hunks, [expected]);
    f.cleanup(pr.prepared);
}

#[test]
fn repo_git_pr_missing_prior_uses_blobs_without_dropping_failed_files() {
    let f = Fixture::new();
    f.write("good.ts", "base good\n");
    f.write("bad.ts", "base bad\n");
    let base = f.commit("base");
    let old_good = f.run(&["rev-parse", "HEAD:good.ts"]);
    f.write("good.ts", "new good\n");
    f.write("bad.ts", "new bad\n");
    let head = f.commit("head");
    f.run(&[
        "config",
        "remote.origin.url",
        "https://github.com/Owner/Repo",
    ]);
    let fake = fake(&head, &base);
    let missing = "1234567890abcdef1234567890abcdef12345678";
    let evidence = std::collections::BTreeMap::from([
        ("bad.ts".into(), missing.into()),
        ("good.ts".into(), old_good),
    ]);
    for (reviewed_base, blobs, reason) in [
        (
            Some(base.as_str()),
            None,
            "reviewed blob evidence unavailable",
        ),
        (
            None,
            Some(&evidence),
            "reviewed merge base unavailable, prior head missing",
        ),
        (
            Some(base.as_str()),
            Some(&evidence),
            "prior head unavailable; compared blobs",
        ),
    ] {
        let opts = PreparePrOptions {
            incremental_from: Some(missing),
            reviewed_base_sha: reviewed_base,
            reviewed_blobs: blobs,
            ..Default::default()
        };
        let pr = prepare_pr_input(f.ctx(), f.repo(), PrRequest::Number(7), &fake, &opts).unwrap();
        assert_eq!(pr.scope_reason, reason);
        assert_eq!(pr.prepared.input.hunks.len(), 2);
        if reason == "prior head unavailable; compared blobs" {
            assert_eq!(pr.scope, PrScope::Incremental);
            assert_eq!(pr.scoped_files.as_deref().unwrap(), ["bad.ts", "good.ts"]);
            assert_eq!(
                pr.delta_unverifiable_files
                    .as_ref()
                    .unwrap()
                    .iter()
                    .collect::<Vec<_>>(),
                ["bad.ts"]
            );
            let hunks = pr.delta_hunks.as_ref().unwrap();
            assert_eq!(hunks.len(), 1);
            assert_eq!(hunks[0].file, "good.ts");
            assert_eq!(hunks[0].added_lines, [1]);
            // A file without a verified delta keeps its full hunk.
            let input = pr.delta_context_input(&pr.prepared.input).unwrap();
            let files: Vec<_> = input.hunks.iter().map(|h| h.file.as_str()).collect();
            assert_eq!(files, ["bad.ts", "good.ts"]);
        } else {
            assert_eq!(pr.scope, PrScope::Full);
        }
        f.cleanup(pr.prepared);
    }
}

#[test]
fn repo_git_scan_all_excluded_retains_head() {
    let f = Fixture::new();
    f.write("z-empty", "");
    f.write("a-binary", b"\0!");
    let head = f.commit("all excluded");
    let scan = prepare_scan_input(f.ctx(), f.repo()).unwrap();
    assert_eq!(scan.prepared.input.head_sha, head);
    assert!(scan.files.is_empty());
    assert!(scan.prepared.input.hunks.is_empty());
    assert!(scan.prepared.input.changed_files.is_empty());
    assert_eq!(
        scan.exclusions
            .iter()
            .map(|ex| (ex.file.as_str(), ex.reason))
            .collect::<Vec<_>>(),
        [
            ("a-binary", Exclusion::Binary),
            ("z-empty", Exclusion::Empty)
        ]
    );
    f.cleanup(scan.prepared);
}

#[test]
fn repo_git_scan_exclusions_and_read_failure_cleanup() {
    let f = Fixture::new();
    f.write(".gitattributes", "attr.txt binary\n");
    f.write("attr.txt", "includes\n");
    f.write("weird", [0x61, 0xff, 0x62]);
    f.write("binary", b"a\0b");
    f.write("empty", b"");
    f.write("unsafe\\name", "x\n");
    f.write("oversize", vec![b'a'; SCAN_MAX_FILE_BYTES + 1]);
    symlink("attr.txt", f.repo().join("link")).unwrap();
    let root = f.commit("files");
    f.run(&[
        "update-index",
        "--add",
        "--cacheinfo",
        &format!("160000,{root},gitlink"),
    ]);
    f.run(&["commit", "-m", "gitlink"]);
    let head = f.run(&["rev-parse", "HEAD"]);
    f.write("attr.txt", "staged\n");
    f.run(&["add", "attr.txt"]);
    f.write("attr.txt", "unstaged\n");
    f.write("untracked", "excluded\n");
    let scan = prepare_scan_input(f.ctx(), f.repo()).unwrap();
    assert_eq!(scan.prepared.input.head_sha, head);
    assert_eq!(scan.prepared.input.base_sha, head);
    assert_eq!(
        scan.prepared.input.changed_files,
        [".gitattributes", "attr.txt", "weird"]
    );
    assert_eq!(scan.files[1].text, "includes\n");
    assert_eq!(scan.files[2].text, "a�b");
    assert_eq!(scan.prepared.input.hunks[2].text, "@@ -0,0 +1,1 @@\n+a�b");
    assert_eq!(
        scan.exclusions
            .iter()
            .map(|ex| (ex.file.as_str(), ex.reason))
            .collect::<Vec<_>>(),
        [
            ("binary", Exclusion::Binary),
            ("empty", Exclusion::Empty),
            ("gitlink", Exclusion::Submodule),
            ("link", Exclusion::Symlink),
            ("oversize", Exclusion::Oversize),
            ("unsafe\\name", Exclusion::Unsafe)
        ]
    );
    f.cleanup(scan.prepared);
    let git = wrapper(
        &f,
        r#"
        case " $* " in *" ls-tree -r -z "*) /bin/rm -- attr.txt;; esac
    "#,
    );
    let error = prepare_scan_input(
        PrepareContext {
            git: &git,
            ..f.ctx()
        },
        f.repo(),
    )
    .unwrap_err();
    assert!(
        matches!(error, revu_engine::input::git::local::PrepareError::Io(e)
        if e.kind() == io::ErrorKind::NotFound)
    );
    f.assert_clean();
}
