mod bench_support;

use bench_support::{entry, golden};
use revu_engine::bench::{
    MAX_SNAPSHOT_BYTES,
    golden::{AlternateLocation, GoldenError, golden_path, read_golden, write_golden},
    record::{Target, golden_from_threads, record_with},
};
use revu_engine::vcs::{AllThreads, PrRef, ReviewThread, ThreadComment};
use std::{fs, os::unix::fs::symlink, sync::Barrier};

#[test]
fn bench_offline_golden_rejects_invalid_identity_ranges_and_symlinks() {
    let root = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    let mut g = golden();
    assert!(golden_path(root.path(), "../repo", 7).is_err());
    assert!(golden_path(root.path(), "owner/repo/else", 7).is_err());
    assert!(golden_path(root.path(), "owner/repo", 0).is_err());
    let target = golden_path(root.path(), &g.repo, g.pr).unwrap();
    let other = write_golden(outside.path(), &g).unwrap();
    let original = fs::read(&other).unwrap();
    symlink(outside.path().join(".revu"), root.path().join(".revu")).unwrap();
    assert!(matches!(
        read_golden(root.path(), &g.repo, g.pr),
        Err(GoldenError::Unsafe)
    ));
    assert!(matches!(
        write_golden(root.path(), &g),
        Err(GoldenError::Unsafe)
    ));
    assert_eq!(fs::read(&other).unwrap(), original);
    fs::remove_file(root.path().join(".revu")).unwrap();
    fs::create_dir_all(target.parent().unwrap()).unwrap();
    symlink(&other, &target).unwrap();
    assert!(matches!(
        read_golden(root.path(), &g.repo, g.pr),
        Err(GoldenError::Unsafe)
    ));
    fs::remove_file(&target).unwrap();
    fs::create_dir(&target).unwrap();
    assert!(matches!(
        read_golden(root.path(), &g.repo, g.pr),
        Err(GoldenError::Unsafe)
    ));
    fs::remove_dir(&target).unwrap();
    assert!(matches!(
        read_golden(root.path(), &g.repo, g.pr),
        Err(GoldenError::Missing)
    ));
    fs::write(&target, b"entries: [}").unwrap();
    assert!(matches!(
        read_golden(root.path(), &g.repo, g.pr),
        Err(GoldenError::Malformed(_))
    ));
    g.pr += 1;
    fs::write(&target, serde_yaml_ng::to_string(&g).unwrap()).unwrap();
    assert_eq!(
        read_golden(root.path(), &g.repo, 7)
            .unwrap_err()
            .to_string(),
        "golden identity mismatch"
    );
    g.pr -= 1;
    g.entries = vec![entry("same"), entry("same")];
    fs::write(&target, serde_yaml_ng::to_string(&g).unwrap()).unwrap();
    assert_eq!(
        read_golden(root.path(), &g.repo, 7)
            .unwrap_err()
            .to_string(),
        "duplicate thread_id"
    );
    g.entries.pop();
    g.entries[0].alternate_locations = Some(vec![AlternateLocation {
        file: "moved.ts".into(),
        line: Some(10),
        end_line: Some(9),
    }]);
    fs::write(&target, serde_yaml_ng::to_string(&g).unwrap()).unwrap();
    assert_eq!(
        read_golden(root.path(), &g.repo, 7)
            .unwrap_err()
            .to_string(),
        "invalid location range"
    );
}

#[test]
fn bench_offline_golden_byte_limit_and_single_publication() {
    let root = tempfile::tempdir().unwrap();
    let mut g = golden();
    let barrier = Barrier::new(2);
    let run = || {
        barrier.wait();
        write_golden(root.path(), &g)
    };
    let (a, b) = std::thread::scope(|s| {
        let a = s.spawn(run);
        let b = s.spawn(run);
        (a.join().unwrap(), b.join().unwrap())
    });
    let (path, conflict) = match (a, b) {
        (Ok(path), Err(e)) | (Err(e), Ok(path)) => (path, e),
        other => panic!("{other:?}"),
    };
    assert!(matches!(conflict, GoldenError::Conflict));
    assert_eq!(fs::read_dir(path.parent().unwrap()).unwrap().count(), 1);
    let original = fs::read(&path).unwrap();
    assert_eq!(read_golden(root.path(), &g.repo, g.pr).unwrap().golden, g);
    assert!(matches!(
        write_golden(root.path(), &g),
        Err(GoldenError::Conflict)
    ));
    assert_eq!(fs::read(&path).unwrap(), original);
    let mut padded = original;
    padded.push(b'#');
    padded.resize(MAX_SNAPSHOT_BYTES, b'x');
    fs::write(&path, &padded).unwrap();
    assert_eq!(
        read_golden(root.path(), &g.repo, g.pr).unwrap().bytes.len(),
        MAX_SNAPSHOT_BYTES
    );
    padded.push(b'x');
    fs::write(&path, &padded).unwrap();
    assert!(matches!(
        read_golden(root.path(), &g.repo, g.pr),
        Err(GoldenError::Oversized)
    ));
    g.pr += 1;
    let body = "x".repeat(16_384);
    g.entries = (0..1024)
        .map(|i| {
            let mut e = entry(&i.to_string());
            e.body = body.clone();
            e
        })
        .collect();
    assert!(matches!(
        write_golden(root.path(), &g),
        Err(GoldenError::Oversized)
    ));
    assert_eq!(fs::read_dir(path.parent().unwrap()).unwrap().count(), 1);
}

#[test]
fn bench_offline_capture_requires_completion_and_revisions_and_accepts_empty_threads() {
    let root = tempfile::tempdir().unwrap();
    let g = golden();
    let target = Target {
        root: root.path().into(),
        reference: PrRef {
            repo: g.repo.clone(),
            number: g.pr,
        },
    };
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    let captured = |complete, head, base| AllThreads {
        complete,
        reasons: vec![],
        repo: g.repo.clone(),
        pr: g.pr,
        head_sha: head,
        base_sha: base,
        threads: vec![],
    };
    for evidence in [
        captured(false, Some(g.head_sha.clone()), Some(g.base_sha.clone())),
        captured(true, None, Some(g.base_sha.clone())),
        captured(true, Some(g.head_sha.clone()), None),
    ] {
        let result = rt.block_on(record_with(
            &target,
            async |_| Ok(evidence),
            g.captured_at.clone(),
        ));
        assert_eq!(result.unwrap_err().to_string(), "incomplete thread capture");
        assert!(!root.path().join(".revu").exists());
    }
    for reason in ["capture timed out", "capture unsupported", "capture failed"] {
        let error = rt
            .block_on(record_with(
                &target,
                async |_| Err(reason.into()),
                g.captured_at.clone(),
            ))
            .unwrap_err();
        assert_eq!(error.to_string(), reason);
        assert!(!root.path().join(".revu").exists());
    }
    let (_, value) = rt
        .block_on(record_with(
            &target,
            async |_| {
                Ok(captured(
                    true,
                    Some(g.head_sha.clone()),
                    Some(g.base_sha.clone()),
                ))
            },
            g.captured_at.clone(),
        ))
        .unwrap();
    assert_eq!(value, g);
    assert_eq!(read_golden(root.path(), &g.repo, g.pr).unwrap().golden, g);
}

#[test]
fn bench_offline_capture_sanitizes_authored_inline_evidence() {
    let g = golden();
    let marker = format!("<!-- revu:{} -->", "a".repeat(40));
    let comment = ThreadComment {
        id: "root".into(),
        author: "robot".into(),
        author_type: "Bot".into(),
        created_at: None,
        path: None,
        original_line: None,
        original_start_line: None,
        original_commit_id: None,
        body: format!(
            concat!(
                "Fixture title\nFixture evidence",
                "\n\n<!-- revu-suggestion:v1 -->\n<details>\n<summary>Proposed fix</summary>\n\n",
                "Mechanically matched to reviewed source; not semantic approval of the fix.\n\n",
                "```diff\n-old\n+new\n```\n</details>\n<!-- /revu-suggestion:v1 -->",
                "\n\n<sub>Custom agent: fixture</sub><!-- revu:custom-agent:v1 -->",
                "\n\n<!-- revu-agent-prompt:v1 -->\n<details>\n<summary>Prompt for AI agents</summary>\n\n",
                "```text\nPrompt evidence\n```\n</details>\n\n{}"
            ),
            marker
        ),
    };
    let all = AllThreads {
        complete: true,
        reasons: vec![],
        repo: g.repo,
        pr: g.pr,
        head_sha: Some(g.head_sha),
        base_sha: Some(g.base_sha),
        threads: vec![ReviewThread {
            id: "thread".into(),
            fingerprint: None,
            file: Some("a.ts".into()),
            line: Some(3),
            start_line: Some(1),
            original_line: None,
            original_start_line: None,
            original_commit: None,
            side: Some("RIGHT".into()),
            resolved: false,
            outdated: false,
            minimized: false,
            viewer_can_resolve: None,
            comments: vec![comment],
        }],
    };
    let recorded = golden_from_threads(all, g.captured_at).unwrap();
    assert_eq!(recorded.entries[0].title, "Fixture title");
    assert_eq!(
        recorded.entries[0].body,
        format!("Fixture title\nFixture evidence\n\n{marker}")
    );
    assert_eq!(recorded.entries[0].end_line, Some(3));
}
