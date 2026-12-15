use super::*;

#[test]
fn providers_vcs_issue_inventory_and_feedback_caps() {
    let fake = Fake::new(
        r#"
case "$*" in
  'api --method GET repos/example/project/issues?state=all&per_page=100&page='*) page=${4##*=}; /bin/cat "issue-$page";;
  'api repos/example/project/issues/3 --method PATCH -f title=Updated -f body='*) /bin/cat updated;;
  'api repos/example/project/issues --method POST -f title=New -f body='*) /bin/cat new;;
  'api --method GET repos/example/project/issues/12/comments --paginate --slurp -f per_page=100'*) /bin/cat comments;;
  'api --method GET repos/example/project/issues/comments/12') /bin/cat comment;;
  'api --method GET repos/example/project/issues/comments/404') printf 'HTTP 404' >&2; exit 1;;
  'api repos/example/project/issues/12/comments --method POST --input -') /bin/cat > comment-input; /bin/cat comment;;
  'api --method GET repos/example/project/issues/comments/12/reactions -f per_page=10 -f page='*) page=${8##*=}; /bin/cat "react-$page";;
  'api repos/example/project/issues/comments/12/reactions --method POST --input -') /bin/cat > reaction-input; printf '{"id":89}';;
  'api repos/example/project/issues/comments/12/reactions/89 --method DELETE') printf '';;
  'api repos/example/project/issues/comments/12/reactions/99 --method DELETE') printf 'HTTP 404' >&2; exit 1;;
  *) exit 90;;
esac"#,
    );
    let fingerprint = "a".repeat(40);
    let marker = format!("<!-- revu:scan:example/project:{fingerprint} -->");
    let issue = |number, title: &str, body: &str| json!({"number":number,"title":title,"body":body,"state":"open","state_reason":null,"html_url":format!("https://github.com/example/project/issues/{number}"),"updated_at":"2026-01-02T03:04:05Z"});
    let fixture_page =
        |name: &str, val: Value| fs::write(fake.path(name), val.to_string()).unwrap();
    fixture_page("new", issue(5, "New", &marker));
    fixture_page("updated", issue(3, "Updated", &marker));
    fixture_page("issue-1", json!([issue(3, "Old", &marker)]));
    run(async {
        assert_eq!(
            fake.gh
                .upsert_scan_issue(
                    "example/project",
                    &fingerprint,
                    "Updated",
                    "update body",
                    WriteOptions::default()
                )
                .await
                .unwrap()
                .number,
            3
        );
        fixture_page("issue-1", json!([]));
        assert_eq!(
            fake.gh
                .upsert_scan_issue(
                    "example/project",
                    &fingerprint,
                    "New",
                    "body",
                    WriteOptions::default()
                )
                .await
                .unwrap()
                .number,
            5
        );
        let mut first: Vec<_> = (4..103).map(|id| issue(id, "Other", "x")).collect();
        first.insert(0, issue(3, "Old", &marker));
        fixture_page("issue-1", json!(first));
        let inventory = fake.gh.list_issues("example/project").await.unwrap();
        assert!(!inventory.complete);
        assert_eq!(inventory.issues.first().unwrap().number, 3);
        assert!(
            fake.gh
                .upsert_scan_issue(
                    "example/project",
                    &"b".repeat(40),
                    "New",
                    "body",
                    WriteOptions::default()
                )
                .await
                .is_err()
        );
        for page in 2..=21 {
            fixture_page(&format!("issue-{page}"), json!(first));
        }
        let capped = fake.gh.list_issues("example/project").await.unwrap();
        assert!(!capped.complete);
        assert!(
            capped
                .issues
                .windows(2)
                .all(|issues| issues[0].number < issues[1].number)
        );
        assert_eq!(capped.issues.first().unwrap().number, 3);
        assert!(!fake.calls().contains("page=22"));
        let pr = reference();
        let comment = |id| json!({"id":id,"body":"hello","user":{"login":"revu[bot]","type":"Bot"},"author_association":"OWNER","performed_via_github_app":{"id":99},"created_at":"2026-01-02T03:04:05Z","updated_at":"2026-01-02T03:04:05Z"});
        fixture_page("comments", json!([[comment(1)], [comment(12)]]));
        fixture_page("comment", comment(12));
        let listed = fake
            .gh
            .list_issue_comments(&pr, Some("2026-01-02T03:04:05Z"), None)
            .await
            .unwrap();
        assert_eq!(
            listed.iter().map(|c| c.id.as_str()).collect::<Vec<_>>(),
            ["1", "12"]
        );
        assert_eq!(
            fake.gh.get_issue_comment(&pr, "12").await.unwrap().unwrap(),
            listed.into_iter().nth(1).unwrap()
        );
        assert!(
            fake.gh
                .get_issue_comment(&pr, "404")
                .await
                .unwrap()
                .is_none()
        );
        assert_eq!(
            fake.gh
                .post_issue_comment(&pr, "new comment", WriteOptions::default())
                .await
                .unwrap()
                .id,
            "12"
        );
        for page in 1..=10 {
            fixture_page(&format!("react-{page}"),json!((1..=10).map(|i| json!({"id":(page-1)*10+i,"user":{"login":"reviewer"},"content":"eyes"})).collect::<Vec<_>>()));
        }
        let reaction = fake
            .gh
            .list_issue_comment_reactions(&pr, "12", "eyes")
            .await
            .unwrap();
        assert_eq!(
            reaction
                .iter()
                .map(|item| item.id.parse::<usize>().unwrap())
                .collect::<Vec<_>>(),
            (1..=100).collect::<Vec<_>>()
        );
        assert!(
            !fake
                .calls()
                .lines()
                .any(|line| line.contains("reactions") && line.contains("page=11"))
        );
        assert_eq!(
            fake.gh
                .add_issue_comment_reaction(&pr, "12", "+1", WriteOptions::default())
                .await
                .unwrap()
                .as_deref(),
            Some("89")
        );
        assert_eq!(
            fake.gh
                .delete_issue_comment_reaction(&pr, "12", "89", WriteOptions::default())
                .await
                .unwrap(),
            ReactionDeletion::Deleted
        );
        assert_eq!(
            fake.gh
                .delete_issue_comment_reaction(&pr, "12", "99", WriteOptions::default())
                .await
                .unwrap(),
            ReactionDeletion::Missing
        );
    });
    assert_eq!(
        fake.calls().matches("--method POST -f title=New").count(),
        1
    );
    assert!(fake.calls().contains(&marker));
    assert_eq!(
        serde_json::from_str::<Value>(&fs::read_to_string(fake.path("comment-input")).unwrap())
            .unwrap(),
        json!({"body":"new comment"})
    );
    assert_eq!(
        serde_json::from_str::<Value>(&fs::read_to_string(fake.path("reaction-input")).unwrap())
            .unwrap(),
        json!({"content":"+1"})
    );
}

#[test]
fn providers_vcs_git_objects_requests_compare_and_ref_conflict() {
    let fake = Fake::new(
        r#"
case "$*" in
  'api repos/example/project/git/commits/'*' --method GET') /bin/cat parent;;
  'api repos/example/project/git/blobs --method POST --input -') /bin/cat > blob-input; /bin/cat blob;;
  'api repos/example/project/git/trees --method POST --input -') /bin/cat > tree-input; /bin/cat tree;;
  'api repos/example/project/git/commits --method POST --input -') /bin/cat > commit-input; /bin/cat commit;;
  'api repos/example/project/compare/'*' --method GET') /bin/cat compare;;
  'api repos/example/project/git/refs --method POST --input -') /bin/cat > ref-input; if [ -f conflict ]; then printf 'HTTP 422 Reference already exists' >&2; exit 1; fi; /bin/cat ref;;
  'api repos/example/project/git/ref/heads/fixture --method GET') /bin/cat ref;;
  *) exit 93;;
esac"#,
    );
    let base = "a".repeat(40);
    let old_tree = "b".repeat(40);
    let tree = "c".repeat(40);
    let head = "d".repeat(40);
    let blob = "ce013625030ba8dba906f756967f9e9ca394464a";
    let author = CommitAuthor {
        name: "Fixture".into(),
        email: "fixture@example.invalid".into(),
        date: "2026-01-02T03:04:05Z".into(),
    };
    let fixture = |name, value: Value| fs::write(fake.path(name), value.to_string()).unwrap();
    fixture("parent", json!({"sha":base,"tree":{"sha":old_tree}}));
    fixture("blob", json!({"sha":blob}));
    fixture("tree", json!({"sha":tree}));
    fixture(
        "commit",
        json!({"sha":head,"tree":{"sha":tree},"parents":[{"sha":base}],"author":author,"committer":author,"verification":{"reason":"unsigned"}}),
    );
    fixture(
        "compare",
        json!({"ahead_by":1,"total_commits":1,"commits":[{"sha":head,"parents":[{"sha":base}]}],"files":[{"status":"removed","filename":"old"},{"status":"renamed","filename":"new","previous_filename":"prev"}]}),
    );
    fixture(
        "ref",
        json!({"ref":"refs/heads/fixture","object":{"sha":head}}),
    );
    run(async {
        let created = fake
            .gh
            .create_commit_from_files(
                "example/project",
                &base,
                "new commit",
                &author,
                &[CommitFile {
                    path: "source",
                    mode: "100644",
                    text: "hello\n",
                }],
                WriteOptions::default(),
            )
            .await
            .unwrap();
        assert_eq!(
            (
                created.commit_sha,
                created.tree_sha,
                created.base_tree_sha,
                created.blob_count
            ),
            (head.clone(), tree.clone(), old_tree.clone(), 1)
        );
        let compared = fake
            .gh
            .compare_commits("example/project", &base, &head)
            .await
            .unwrap();
        assert_eq!(
            (compared.parent, compared.head),
            (base.clone(), head.clone())
        );
        assert_eq!(compared.files[0].status, "deleted");
        assert_eq!(compared.files[1].path, "new");
        assert_eq!(compared.files[1].previous_path.as_deref(), Some("prev"));
        assert_eq!(
            fake.gh
                .create_ref("example/project", "fixture", &head, WriteOptions::default())
                .await
                .unwrap()
                .status,
            RefStatus::Created
        );
        fs::write(fake.path("conflict"), "").unwrap();
        assert_eq!(
            fake.gh
                .create_ref("example/project", "fixture", &head, WriteOptions::default())
                .await
                .unwrap()
                .status,
            RefStatus::Exists
        );
        assert!(
            fake.gh
                .create_ref("example/project", "fixture", &base, WriteOptions::default())
                .await
                .unwrap_err()
                .to_string()
                .contains("branch ref conflict")
        );
    });
    let payload = |name| {
        serde_json::from_str::<Value>(&fs::read_to_string(fake.path(name)).unwrap()).unwrap()
    };
    assert_eq!(
        payload("blob-input"),
        json!({"content":"hello\n","encoding":"utf-8"})
    );
    assert_eq!(
        payload("tree-input"),
        json!({"base_tree":old_tree,"tree":[{"type":"blob","sha":blob,"mode":"100644","path":"source"}]})
    );
    assert_eq!(
        payload("commit-input"),
        json!({"message":"new commit","parents":[base],"tree":tree,"author":author,"committer":author})
    );
    assert_eq!(
        payload("ref-input"),
        json!({"ref":"refs/heads/fixture","sha":base})
    );
    assert!(!fake.calls().contains("PATCH"));
    assert_eq!(
        fake.calls()
            .matches("git/ref/heads/fixture --method GET")
            .count(),
        2
    );
}
