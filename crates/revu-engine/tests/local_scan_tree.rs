use std::{fs, path::Path, process::Command};

use revu_core::types::{Finding, FindingKind, FindingSource, Severity, Verdict};
use revu_engine::{
    input::{
        git::{Git, GitOptions, local::PrepareContext},
        scan::prepare_scan_input,
    },
    scan::{
        ownership::{Codeowners, Ownership},
        persist::{Persistence, ScanReport},
        resolution::{Evidence, PathFate, Resolution, parse_fates},
        tree::{ScanTree, TreeError},
    },
    state::{
        StateDb,
        db::{
            scan::{ScanFindingStatus, ScanLocation},
            transactions::StartRun,
        },
    },
};
use tokio_util::sync::CancellationToken;

const NOW: &str = "2026-01-01T00:00:00.000Z";
const REPO: &str = "owner/repo";
const FP: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

fn git(cwd: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .current_dir(cwd)
        .env_clear()
        .env("PATH", std::env::var_os("PATH").unwrap())
        .env("HOME", cwd.join("test-home"))
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .args(args)
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "{args:?}: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8(out.stdout).unwrap().trim().to_owned()
}

fn init(root: &Path) {
    git(root, &["init", "-q"]);
    git(root, &["config", "user.name", "Owner"]);
    git(root, &["config", "user.email", "owner@example.test"]);
}

fn commit(root: &Path, label: &str) -> String {
    git(root, &["add", "-A"]);
    git(root, &["commit", "-qm", label]);
    git(root, &["rev-parse", "HEAD"])
}

fn finding(fp: &str, path: &str) -> Finding {
    Finding {
        id: "finding".into(),
        source: FindingSource::Correctness,
        kind: FindingKind::Bug,
        severity: Severity::High,
        file: path.into(),
        line: 2,
        end_line: Some(2),
        rule_id: None,
        title: "Finding".into(),
        body: "Details".into(),
        suggestion: None,
        suggestion_base: None,
        confidence: 0.99,
        fingerprint: Some(fp.into()),
        custom_agent_name: None,
        verdict: Verdict::Real,
        seen_in: None,
        verifier_reason: None,
    }
}

#[test]
fn local_scan_head_scope_includes_unchanged_files_and_excludes_dirty_content() {
    let root = tempfile::tempdir().unwrap();
    let tmp = tempfile::tempdir().unwrap();
    let cwd = root.path();
    init(cwd);
    fs::write(cwd.join("unchanged.rs"), "unchanged_committed\n").unwrap();
    commit(cwd, "first");
    fs::write(cwd.join("last.rs"), "last_committed\n").unwrap();
    let head = commit(cwd, "second");
    fs::write(cwd.join("last.rs"), "staged_secret\n").unwrap();
    git(cwd, &["add", "last.rs"]);
    fs::write(cwd.join("last.rs"), "unstaged_secret\n").unwrap();
    fs::write(cwd.join("untracked.rs"), "untracked_secret\n").unwrap();
    let git = Git::new(&Default::default());
    let input = prepare_scan_input(
        PrepareContext {
            git: &git,
            tmp: tmp.path(),
            options: GitOptions::default(),
            diagnostic: &|_| {},
        },
        cwd,
    )
    .unwrap();
    assert_eq!(input.prepared.input.head_sha, head);
    let files: Vec<_> = input
        .files
        .iter()
        .map(|file| (file.path.as_str(), file.text.as_str()))
        .collect();
    assert_eq!(
        files,
        [
            ("last.rs", "last_committed\n"),
            ("unchanged.rs", "unchanged_committed\n")
        ]
    );
    input.prepared.cleanup(&git).unwrap();
}

#[test]
fn local_scan_codeowners_and_blame() {
    let root = tempfile::tempdir().unwrap();
    let cwd = root.path();
    init(cwd);
    fs::create_dir(cwd.join(".github")).unwrap();
    fs::create_dir(cwd.join("docs")).unwrap();
    fs::write(cwd.join("CODEOWNERS"), "* @root\n").unwrap();
    fs::write(cwd.join("docs/CODEOWNERS"), "* @docs\n").unwrap();
    fs::write(cwd.join(".github/CODEOWNERS"), "*.rs @all\n/owned.rs @specific @second\n[unsupported] @ignored\ninvalid.txt not-an-owner\n").unwrap();
    fs::write(cwd.join("owned.rs"), "first\nsecond\n").unwrap();
    fs::write(cwd.join("plain.txt"), "first\nsecond\n").unwrap();
    let head = commit(cwd, "owners");
    fs::write(cwd.join(".github/CODEOWNERS"), "* @dirty\n").unwrap();
    fs::write(cwd.join("plain.txt"), "dirty\n").unwrap();
    let git = Git::new(&Default::default());
    let tree = ScanTree::read(&git, cwd, &head, &|| false).unwrap();
    let codeowners = Codeowners::read(&git, cwd, &tree, &|| false);
    assert_eq!(
        codeowners.diagnostics,
        [
            ".github/CODEOWNERS:3: invalid pattern",
            ".github/CODEOWNERS:4: invalid owners"
        ]
    );
    let owners = Ownership {
        git: &git,
        root: cwd,
        head: &head,
        codeowners: &codeowners,
        fallback: Some("fallback"),
        cancelled: &|| false,
    };
    let owner = owners.resolve("owned.rs", 2);
    assert_eq!(
        (owner.owner.as_deref(), owner.source),
        (Some("@specific"), "codeowners")
    );
    let owner = owners.resolve("plain.txt", 2);
    assert_eq!(
        (owner.owner.as_deref(), owner.source),
        (Some("owner@example.test"), "blame")
    );
    let owner = owners.resolve("plain.txt", 100);
    assert_eq!(
        (owner.owner.as_deref(), owner.source),
        (Some("@fallback"), "fallback")
    );
    for (path, line) in [("../owned.rs", 1), ("C:owned.rs", 1), ("owned.rs", 0)] {
        assert_eq!(
            owners.resolve(path, line).diagnostics,
            ["invalid finding location"]
        );
    }
}

#[test]
fn local_scan_atomic_rename_and_resolution() {
    let root = tempfile::tempdir().unwrap();
    let cwd = root.path();
    init(cwd);
    fs::write(cwd.join("old.rs"), "first\nanchor\nthird\nfourth\nfifth\n").unwrap();
    let first = commit(cwd, "prior");
    let old = git(cwd, &["rev-parse", "HEAD:old.rs"]);
    fs::rename(cwd.join("old.rs"), cwd.join("renamed.rs")).unwrap();
    fs::write(
        cwd.join("copy1.rs"),
        "first\nanchor\nthird\nfourth\nfifth\n",
    )
    .unwrap();
    fs::copy(cwd.join("copy1.rs"), cwd.join("copy2.rs")).unwrap();
    fs::write(
        cwd.join("renamed.rs"),
        "added\nfirst\nanchor\nthird\nfourth\nfifth\n",
    )
    .unwrap();
    let second = commit(cwd, "rename fixture");
    let git = Git::new(&Default::default());
    let tree = ScanTree::read(&git, cwd, &second, &|| false).unwrap();
    let evidence = Evidence {
        git: &git,
        root: cwd,
        tree: &tree,
        cancelled: &|| false,
    };
    assert_eq!(tree.blobs[&old], ["copy1.rs", "copy2.rs"]);
    let location = ScanLocation {
        path: "old.rs".into(),
        blob: old.clone(),
        line: 2,
        end_line: Some(2),
    };
    let fate = parse_fates(b"R084\0old.rs\0renamed.rs\0").unwrap();
    let expected = ScanLocation {
        path: "renamed.rs".into(),
        blob: tree.paths["renamed.rs"].clone(),
        line: 3,
        end_line: Some(3),
    };
    assert_eq!(
        evidence.resolve(&location, fate.get("old.rs"), true),
        Resolution::Moved(expected.clone())
    );
    assert_eq!(
        evidence.resolve(&location, None, true),
        Resolution::Unavailable
    );
    assert_eq!(
        evidence.resolve(&location, Some(&PathFate::Deleted), true),
        Resolution::Unavailable
    );
    assert!(parse_fates(b"D\0old.rs\0Rbad\0a\0b\0").is_none());
    fs::write(
        cwd.join("renamed.rs"),
        "added\nfirst\nthird\nfourth\nfifth\n",
    )
    .unwrap();
    let third = commit(cwd, "remove the whole anchored range");
    let tree = ScanTree::read(&git, cwd, &third, &|| false).unwrap();
    let evidence = Evidence {
        git: &git,
        root: cwd,
        tree: &tree,
        cancelled: &|| false,
    };
    assert_eq!(evidence.resolve(&expected, None, true), Resolution::Fixed);
    assert_eq!(
        evidence.resolve(&expected, None, false),
        Resolution::Unavailable
    );
    assert_eq!(
        evidence.resolve(
            &ScanLocation {
                line: 199,
                end_line: None,
                ..expected
            },
            None,
            true
        ),
        Resolution::Unavailable
    );
    assert_ne!(first, third);
}

#[tokio::test]
async fn local_scan_incomplete_does_not_resolve() {
    let root = tempfile::tempdir().unwrap();
    let cwd = root.path();
    init(cwd);
    fs::write(cwd.join("first.rs"), "line1\nanchor\nline3\n").unwrap();
    fs::write(cwd.join("excluded.rs"), "line1\nanchor\nline3\n").unwrap();
    let first = commit(cwd, "first");
    let state = StateDb::open(":memory:").unwrap();
    let git = Git::new(&Default::default());
    let cancel = CancellationToken::new();
    let report_path = cwd.join(".git/report.md");
    fs::write(&report_path, "readable report").unwrap();
    let persistence = Persistence {
        git: &git,
        state: &state,
        owner: "owner",
        now: NOW,
        lease_now: &|| NOW.to_owned(),
        fallback_owner: None,
    };
    let second_fp = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    let third_fp = "cccccccccccccccccccccccccccccccccccccccc";
    let outside = "dddddddddddddddddddddddddddddddddddddddd";
    let apply = |id: &str,
                 head: &str,
                 files: &[String],
                 exclusions: &[String],
                 findings: &[Finding],
                 complete: bool| {
        state
            .start_run(StartRun {
                id,
                repo: REPO,
                mode: "scan",
                pr: None,
                pid: None,
                started_at: Some(NOW),
                metrics: Default::default(),
            })
            .unwrap();
        assert!(
            state
                .acquire_scan_lease(REPO, "owner", head, NOW, 1000)
                .unwrap()
        );
        persistence.commit(&ScanReport {
            run_id: id,
            repo: REPO,
            root: cwd,
            head,
            files,
            exclusions,
            findings,
            complete,
            report_path: &report_path,
            cancel: &cancel,
        })
    };
    let initial = [finding(FP, "first.rs"), finding(second_fp, "excluded.rs")];
    assert_eq!(
        apply(
            "first",
            &first,
            &["first.rs".into(), "excluded.rs".into()],
            &[],
            &initial,
            true
        )
        .unwrap()
        .persisted,
        2
    );
    fs::remove_file(cwd.join("first.rs")).unwrap();
    fs::write(cwd.join("excluded.rs"), "line1\nline3\n").unwrap();
    fs::write(cwd.join("new.rs"), "line1\nnew anchor\n").unwrap();
    let head = commit(cwd, "remove and add");
    let findings = [finding(third_fp, "new.rs"), finding(outside, "excluded.rs")];
    let result = apply(
        "partial",
        &head,
        &["new.rs".into()],
        &["excluded.rs".into()],
        &findings,
        false,
    )
    .unwrap();
    assert_eq!(result.persisted, 1);
    assert_eq!(result.fixed, 0);
    let mut result = result;
    let report = ScanReport {
        run_id: "partial",
        repo: REPO,
        root: cwd,
        head: &head,
        files: &["new.rs".into()],
        exclusions: &["excluded.rs".into()],
        findings: &findings,
        complete: false,
        report_path: &report_path,
        cancel: &cancel,
    };
    let unusable_gh = revu_engine::vcs::Gh::new("/cannot-exist/gh", &Default::default());
    assert!(
        persistence
            .reconcile(
                &report,
                &mut result,
                Some(REPO),
                Some(&unusable_gh),
                true,
                Default::default()
            )
            .await
            .is_none()
    );
    assert!(result.diagnostics.contains(&"issues skipped".into()));
    result.diagnostics.retain(|note| note != "issues skipped");
    assert_eq!(
        result.diagnostics,
        ["scan findings outside reviewed scope: 1"]
    );
    assert!(state.get_scan_finding(REPO, outside).unwrap().is_none());
    assert_eq!(
        state.get_scan_finding(REPO, FP).unwrap().unwrap().status,
        ScanFindingStatus::Open
    );
    let result = apply(
        "complete",
        &head,
        &["new.rs".into()],
        &["excluded.rs".into()],
        &findings,
        true,
    )
    .unwrap();
    assert_eq!(result.fixed, 1);
    assert_eq!(
        state
            .get_scan_finding(REPO, second_fp)
            .unwrap()
            .unwrap()
            .status,
        ScanFindingStatus::Open
    );
    assert_eq!(
        state
            .get_scan_finding(REPO, third_fp)
            .unwrap()
            .unwrap()
            .status,
        ScanFindingStatus::Open
    );
    assert_eq!(fs::read_to_string(report_path).unwrap(), "readable report");
}

#[test]
fn local_scan_long_deletion_reuses_git_evidence_across_findings() {
    use std::os::unix::fs::PermissionsExt;

    let root = tempfile::tempdir().unwrap();
    let cwd = root.path();
    init(cwd);
    fs::write(
        cwd.join("a.rs"),
        format!("first\n{}last\n", "x\n".repeat(50_000)),
    )
    .unwrap();
    let old = commit(cwd, "before");
    fs::write(cwd.join("a.rs"), "first\nlast\n").unwrap();
    let new = commit(cwd, "delete anchored range");
    let trace = cwd.join("calls");
    let wrapper = cwd.join("git-fixture");
    fs::write(
        &wrapper,
        "#!/bin/sh\nprintf '%s\\n' \"$*\" >> \"$TRACE_FILE\"\nexec git \"$@\"\n",
    )
    .unwrap();
    fs::set_permissions(&wrapper, fs::Permissions::from_mode(0o755)).unwrap();
    let env = [
        ("PATH".into(), std::env::var_os("PATH").unwrap()),
        ("HOME".into(), cwd.join("test-home").into_os_string()),
        ("TRACE_FILE".into(), trace.clone().into_os_string()),
    ]
    .into_iter()
    .collect();
    let git = Git::new(&env).with_executable(wrapper);
    let state = StateDb::open(":memory:").unwrap();
    let cancel = CancellationToken::new();
    let persistence = Persistence {
        git: &git,
        state: &state,
        owner: "owner",
        now: NOW,
        lease_now: &|| NOW.into(),
        fallback_owner: None,
    };
    let apply = |id: &str, head: &str, findings: &[Finding]| {
        assert!(
            state
                .acquire_scan_lease(REPO, "owner", head, NOW, 1000)
                .unwrap()
        );
        state
            .start_run(StartRun {
                id,
                repo: REPO,
                mode: "scan",
                pr: None,
                pid: None,
                started_at: Some(NOW),
                metrics: Default::default(),
            })
            .unwrap();
        persistence
            .commit(&ScanReport {
                run_id: id,
                repo: REPO,
                root: cwd,
                head,
                files: &["a.rs".into()],
                exclusions: &[],
                findings,
                complete: true,
                report_path: cwd,
                cancel: &cancel,
            })
            .unwrap()
    };
    let findings: Vec<_> = (1..=32)
        .map(|i| Finding {
            end_line: Some(50_001),
            ..finding(&format!("{i:040x}"), "a.rs")
        })
        .collect();
    assert_eq!(apply("old", &old, &findings).persisted, findings.len());
    fs::write(&trace, "").unwrap();
    assert_eq!(apply("new", &new, &[]).fixed, findings.len());
    let calls = fs::read_to_string(trace).unwrap();
    assert_eq!(
        calls.lines().filter(|line| line.contains(" diff ")).count(),
        1,
        "{calls}"
    );
    assert_eq!(
        calls
            .lines()
            .filter(|line| line.contains(" cat-file "))
            .count(),
        4,
        "{calls}"
    );
}

#[test]
fn local_scan_tree_rejects_invalid_missing_and_oversize_evidence() {
    let head = "a".repeat(40);
    for line in [
        format!("120000 blob {head}\tlink\0"),
        format!("100644 blob {head}\t../outside\0"),
        format!("100644 blob {head}\tfile"),
        format!("100644 blob {head}\tfile\0").repeat(2),
    ] {
        assert!(matches!(
            ScanTree::parse(&head, line.as_bytes()),
            Err(TreeError::UnsafeEntry)
        ));
    }
    assert!(matches!(
        ScanTree::parse(&head, &vec![0; 3 * 1024 * 1024 + 1]),
        Err(TreeError::TooLarge)
    ));
    let root = tempfile::tempdir().unwrap();
    init(root.path());
    assert!(matches!(
        ScanTree::read(&Git::new(&Default::default()), root.path(), &head, &|| {
            false
        }),
        Err(TreeError::MissingHead)
    ));
}
