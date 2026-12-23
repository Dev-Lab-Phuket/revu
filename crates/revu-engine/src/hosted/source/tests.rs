use super::*;
use crate::hosted::contracts::{BoxFuture, MAX_SOURCE_BYTES, WorkerEvidence};
use serde_json::json;
use std::{collections::VecDeque, sync::Mutex};

const BASE: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const HEAD: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const MERGE: &str = "cccccccccccccccccccccccccccccccccccccccc";
const OLD: &str = "dddddddddddddddddddddddddddddddddddddddd";
const NEW: &str = "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
const SUBTREE: &str = "ffffffffffffffffffffffffffffffffffffffff";
const ADDED: &str = "ce013625030ba8dba906f756967f9e9ca394464a";
const REMOVED: &str = "3367afdbbf91e638efe983616377c60477cc6612";

fn run() -> RunIdentity {
    RunIdentity {
        run_id: "00000000-0000-4000-8000-000000000001".into(),
        installation_id: 1,
        repository_id: 2,
        pr: 3,
        base: BASE.into(),
        head: HEAD.into(),
    }
}

fn comparison() -> Value {
    json!({
        "status": "diverged", "behind_by": 1, "ahead_by": 1, "total_commits": 1,
        "base_commit": {"sha": BASE}, "merge_base_commit": {"sha": MERGE},
        "commits": [{"sha": HEAD}],
        "files": [
            {"filename": "z.txt", "sha": REMOVED, "status": "removed", "patch": "@@ -1 +0,0 @@\n-old", "additions": 0, "deletions": 1, "changes": 1},
            {"filename": "src/a.txt", "sha": ADDED, "status": "added", "patch": "@@ -0,0 +1 @@\n+hello\n", "additions": 1, "deletions": 0, "changes": 1}
        ]
    })
}

fn tree(sha: &str, entries: Value) -> Value {
    json!({"sha": sha, "truncated": false, "tree": entries})
}

fn file(path: &str, sha: &str, size: usize) -> Value {
    json!({"path": path, "sha": sha, "mode": "100644", "type": "blob", "size": size})
}

struct Script(Mutex<VecDeque<(&'static str, Value)>>);

impl Script {
    fn new(steps: impl IntoIterator<Item = (&'static str, Value)>) -> Self {
        Self(Mutex::new(steps.into_iter().collect()))
    }

    fn drained(&self) {
        assert!(self.0.lock().unwrap().is_empty());
    }
}

impl GitHubApi for Script {
    fn request(&self, request: GitHubRequest) -> BoxFuture<'_, HostedResult<Value>> {
        Box::pin(async move {
            let (expected, response) = self
                .0
                .lock()
                .unwrap()
                .pop_front()
                .expect("unexpected request");
            match request {
                GitHubRequest::Compare { base, head } => {
                    assert_eq!((base.as_str(), head.as_str()), (BASE, HEAD));
                    assert_eq!(expected, "compare");
                }
                GitHubRequest::Commit { sha } => assert_eq!(format!("commit:{sha}"), expected),
                GitHubRequest::Tree { sha } => assert_eq!(format!("tree:{sha}"), expected),
                GitHubRequest::Blob { sha } => assert_eq!(format!("blob:{sha}"), expected),
                _ => panic!("source must not use another route"),
            }
            Ok(response)
        })
    }
}

fn steps() -> Vec<(&'static str, Value)> {
    vec![
        ("compare", comparison()),
        (
            "commit:cccccccccccccccccccccccccccccccccccccccc",
            json!({"sha": MERGE, "tree": {"sha": OLD}}),
        ),
        (
            "commit:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
            json!({"sha": HEAD, "tree": {"sha": NEW}}),
        ),
        (
            "tree:dddddddddddddddddddddddddddddddddddddddd",
            tree(
                OLD,
                json!([file("z.txt", REMOVED, 4), file("unrelated", OLD, 99)]),
            ),
        ),
        (
            "tree:eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
            tree(
                NEW,
                json!([{"path": "src", "sha": SUBTREE, "mode": "040000", "type": "tree"}]),
            ),
        ),
        (
            "tree:ffffffffffffffffffffffffffffffffffffffff",
            tree(SUBTREE, json!([file("a.txt", ADDED, 6)])),
        ),
        (
            "blob:ce013625030ba8dba906f756967f9e9ca394464a",
            json!({"sha": ADDED, "size": 6, "encoding": "base64", "content": "aGVs\nbG8K\n", "url": "https://unused.invalid"}),
        ),
        (
            "blob:3367afdbbf91e638efe983616377c60477cc6612",
            json!({"sha": REMOVED, "size": 4, "encoding": "base64", "content": "b2xkCg=="}),
        ),
    ]
}

#[tokio::test]
async fn brokers_only_pinned_paths_and_builds_independent_evidence() {
    let api = Script::new(steps());
    let run = run();
    let brokered = fetch_source(&api, &run, 2, &CancellationToken::new())
        .await
        .unwrap();
    api.drained();
    assert_eq!(brokered.input.run, run);
    assert_eq!(brokered.input.merge_base, MERGE);
    assert_eq!(
        brokered.input.files[0]
            .after
            .as_ref()
            .unwrap()
            .content_base64,
        "aGVsbG8K"
    );
    assert!(brokered.input.files[0].before.is_none());
    assert_eq!(
        brokered.input.files[1].before.as_ref().unwrap().sha,
        REMOVED
    );
    assert!(brokered.input.files[1].after.is_none());
    assert_eq!(brokered.scope.head_lines["src/a.txt"], [1].into());
    assert!(brokered.scope.head_lines["z.txt"].is_empty());
    let diff = "diff --git a/src/a.txt b/src/a.txt\n--- /dev/null\n+++ b/src/a.txt\n@@ -0,0 +1 @@\n+hello\ndiff --git a/z.txt b/z.txt\n--- a/z.txt\n+++ /dev/null\n@@ -1 +0,0 @@\n-old\n";
    let mut evidence = WorkerEvidence {
        run,
        diff: diff.into(),
    };
    brokered.scope.verify_worker(&evidence).unwrap();
    evidence.diff = diff.replace("+hello", "+forged");
    assert!(brokered.scope.verify_worker(&evidence).is_err());
}

const EMPTY: &str = "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391";

/// One file "a.txt" compared between the two root trees.
fn single_file(change: Value, before: Value, after: Value) -> Vec<(&'static str, Value)> {
    let mut comparison = comparison();
    comparison["files"] = json!([change]);
    let mut steps = steps();
    steps.truncate(5);
    steps[0].1 = comparison;
    steps[3].1 = tree(OLD, before);
    steps[4].1 = tree(NEW, after);
    steps
}

#[tokio::test]
async fn empty_files_need_no_patch_but_other_missing_patches_refuse() {
    for (status, before, after, diff) in [
        (
            "added",
            json!([]),
            json!([file("a.txt", EMPTY, 0)]),
            "diff --git a/a.txt b/a.txt\n--- /dev/null\n+++ b/a.txt\n",
        ),
        (
            "removed",
            json!([file("a.txt", EMPTY, 0)]),
            json!([]),
            "diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ /dev/null\n",
        ),
    ] {
        let change = json!({"filename": "a.txt", "sha": EMPTY, "status": status, "additions": 0, "deletions": 0, "changes": 0});
        let mut steps = single_file(change, before, after);
        steps.push((
            "blob:e69de29bb2d1d6434b8b29ae775ad8c2e48c5391",
            json!({"sha": EMPTY, "size": 0, "encoding": "base64", "content": ""}),
        ));
        let api = Script::new(steps);
        let brokered = fetch_source(&api, &run(), 1, &CancellationToken::new())
            .await
            .unwrap();
        api.drained();
        assert_eq!(brokered.scope.expected_diff, diff);
        assert!(brokered.scope.head_lines["a.txt"].is_empty());
    }

    // GitHub reports a binary addition the same way. Its size gives it away
    // before the blob is read.
    let change = json!({"filename": "a.txt", "sha": ADDED, "status": "added", "additions": 0, "deletions": 0, "changes": 0});
    let api = Script::new(single_file(
        change,
        json!([]),
        json!([file("a.txt", ADDED, 6)]),
    ));
    assert!(
        fetch_source(&api, &run(), 1, &CancellationToken::new())
            .await
            .is_err()
    );
    api.drained();
}

#[test]
fn max_size_diff_can_end_with_an_empty_addition() {
    let first = "diff --git a/a.txt b/a.txt\n--- /dev/null\n+++ b/a.txt\n";
    let hunk = "@@ -0,0 +1 @@\n+";
    let last = "diff --git a/z.txt b/z.txt\n--- /dev/null\n+++ b/z.txt\n";
    let text = "x".repeat(MAX_DIFF_BYTES - first.len() - hunk.len() - last.len() - 1);
    let patch = format!("{hunk}{text}");
    let mut comparison = comparison();
    comparison["files"] = json!([
        {"filename": "z.txt", "sha": EMPTY, "status": "added", "additions": 0, "deletions": 0, "changes": 0},
        {"filename": "a.txt", "status": "added", "patch": patch, "additions": 1, "deletions": 0, "changes": 1}
    ]);
    let (_, _, scope) = comparison_scope(&comparison, &run(), 2).unwrap();
    assert_eq!(scope.expected_diff.len(), MAX_DIFF_BYTES);
    assert_eq!(scope.expected_diff, format!("{first}{patch}\n{last}"));
}

#[tokio::test]
async fn text_edit_may_also_change_the_executable_bit() {
    let change = json!({"filename": "a.txt", "sha": ADDED, "status": "modified", "patch": "@@ -1 +1 @@\n-old\n+hello", "additions": 1, "deletions": 1, "changes": 2});
    let mut after = file("a.txt", ADDED, 6);
    after["mode"] = json!("100755");
    let blobs = [steps()[7].clone(), steps()[6].clone()];
    let mut edited = single_file(
        change.clone(),
        json!([file("a.txt", REMOVED, 4)]),
        json!([after]),
    );
    edited.extend(blobs);
    let api = Script::new(edited);
    let brokered = fetch_source(&api, &run(), 1, &CancellationToken::new())
        .await
        .unwrap();
    api.drained();
    assert_eq!(brokered.scope.head_lines["a.txt"], [1].into());

    // A change of file type is still refused.
    after["mode"] = json!("120000");
    let api = Script::new(single_file(
        change,
        json!([file("a.txt", REMOVED, 4)]),
        json!([after]),
    ));
    assert!(
        fetch_source(&api, &run(), 1, &CancellationToken::new())
            .await
            .is_err()
    );
}

#[test]
fn head_evidence_excludes_context_and_deletions_across_hunks() {
    let patch = "@@ -1,3 +1,3 @@\n same\n-old\n+new\n context\n@@ -5,0 +6 @@\n+last\n\\ No newline at end of file";
    let metadata = json!({"additions": 2, "deletions": 1, "changes": 3});
    assert_eq!(
        patch::added_head_lines(patch, ChangeKind::Modified, &metadata).unwrap(),
        [2, 6].into()
    );
    let inconsistent = patch.replace("-5,0", "-4,0");
    assert!(patch::added_head_lines(&inconsistent, ChangeKind::Modified, &metadata).is_err());
}

#[tokio::test]
async fn incomplete_and_unsupported_comparisons_never_reach_object_reads() {
    for (path, wrong) in [
        ("/commits/0/sha", json!(BASE)),
        ("/base_commit/sha", json!(MERGE)),
        ("/merge_base_commit/sha", json!(HEAD)),
        ("/total_commits", json!(2)),
        ("/ahead_by", json!(251)),
        ("/files", json!([])),
        ("/files/0/filename", json!("src/A.txt")),
        ("/files/0/filename", json!("src")),
        ("/files/0/filename", json!(".Git/x")),
        ("/files/0/status", json!("renamed")),
        ("/files/0/patch", Value::Null),
        ("/files/1/patch", json!("@@ -0,0 +1,2 @@\n+hello")),
        ("/files/1/patch", json!("@@ -0,0 +4294967295,2 @@\n+x\n+y")),
        ("/files/1/patch", json!("@@ -0,0 +1 @@\n+hello\n\n")),
        ("/files/1/additions", json!(2)),
    ] {
        let mut comparison = comparison();
        *comparison.pointer_mut(path).unwrap() = wrong;
        let api = Script::new([("compare", comparison)]);
        assert!(
            fetch_source(&api, &run(), 2, &CancellationToken::new())
                .await
                .is_err(),
            "accepted {path}"
        );
        api.drained();
    }
}

#[tokio::test]
async fn forged_truncated_and_nonregular_objects_refuse_before_returning_source() {
    for (i, path, wrong) in [
        (2, "/sha", json!(BASE)),
        (3, "/truncated", json!(true)),
        (4, "/tree/0/mode", json!("160000")),
        (5, "/tree/0/sha", json!(REMOVED)),
        (5, "/tree/0/mode", json!("120000")),
        (5, "/tree/0/size", json!(MAX_SOURCE_BYTES)),
        (
            5,
            "/tree",
            json!([file("a.txt", ADDED, 6), file("A.txt", ADDED, 6)]),
        ),
        (
            5,
            "/tree",
            json!([file("a.txt", ADDED, 6), file("a.txt", ADDED, 6)]),
        ),
        (6, "/sha", json!(REMOVED)),
        (6, "/size", json!(7)),
        (6, "/encoding", json!("utf-8")),
        (6, "/content", json!("aGV=")),
        (7, "/content", json!("b2xkCh==")),
    ] {
        let mut steps = steps();
        steps.truncate(i + 1);
        *steps[i].1.pointer_mut(path).unwrap() = wrong;
        let api = Script::new(steps);
        assert!(
            fetch_source(&api, &run(), 2, &CancellationToken::new())
                .await
                .is_err(),
            "accepted {path}"
        );
        api.drained();
    }
}

#[tokio::test]
async fn cancelled_or_invalid_request_does_not_read_source() {
    let api = Script::new([]);
    let cancel = CancellationToken::new();
    let mut invalid = run();
    invalid.head = "https://invalid.example/".into();
    assert!(fetch_source(&api, &invalid, 2, &cancel).await.is_err());
    assert!(
        fetch_source(&api, &run(), MAX_FILES + 1, &cancel)
            .await
            .is_err()
    );
    cancel.cancel();
    assert!(fetch_source(&api, &run(), 2, &cancel).await.is_err());
}
