use super::*;
use revu_core::test_support::TestContext;
use revu_engine::input::{
    git::{Git, GitOptions, local::PrepareContext},
    pr::{PrRequest, PreparePrOptions, prepare_pr_input},
};
use revu_engine::output::github::{CommentSide, GithubReviewPlan, InlineReviewComment};

#[test]
fn providers_vcs_review_sticky_mutations_and_partial_publication() {
    let script = r#"
case "$*" in
  'api user --jq .login') printf 'revu-fixture\n';;
  'api repos/example/project/issues/12/comments --paginate --slurp') /bin/cat markers;;
  'api repos/example/project/pulls/12/reviews --method POST --input -') /bin/cat > review; printf '{"id":20}';;
  'api repos/example/project/pulls/12/reviews/20/comments --paginate --slurp') /bin/cat comment-ids;;
  'api repos/example/project/issues/12/comments --method POST --input -'|'api repos/example/project/issues/comments/11 --method PATCH --input -')
    /bin/cat > summary; [ ! -f fail ]; test $? -eq 0 || exit 8; printf '{"id":11}';;
  *) exit 90;;
esac"#;
    let fp = "e".repeat(40);
    let comment = InlineReviewComment {
        fingerprint: fp.clone(),
        path: "src/main.rs".into(),
        line: 8,
        end_line: Some(10),
        side: CommentSide::Right,
        body: format!("finding\n\n<!-- revu:{fp} -->"),
    };
    let invalid = InlineReviewComment {
        path: "../bad".into(),
        ..comment.clone()
    };
    for (markers, inline, receipts, summary_fail) in [
        (0, true, Some(1), false),
        (1, true, Some(1), false),
        (2, true, Some(1), false),
        (0, true, None, false),
        (0, true, Some(0), false),
        (1, true, Some(2), false),
        (1, true, Some(1), true),
        (0, false, Some(1), false),
        (1, false, Some(1), false),
    ] {
        let fake = Fake::new(script);
        let mut dumped =
            vec![json!({"id":99,"body":SUMMARY_MARKER,"user":{"login":"contributor"}})];
        dumped.extend((0..markers).map(
            |index| json!({"id":11+index,"body":SUMMARY_MARKER,"user":{"login":"Revu-Fixture"}}),
        ));
        let pages: Vec<_> = dumped.into_iter().map(|comment| vec![comment]).collect();
        fs::write(fake.path("markers"), json!(pages).to_string()).unwrap();
        if let Some(receipts) = receipts {
            let listed: Vec<_> = (0..receipts)
                .map(|index| json!({"id":300+index,"body":comment.body}))
                .collect();
            fs::write(fake.path("comment-ids"), json!([listed]).to_string()).unwrap();
        }
        let listing_fail = receipts != Some(1);
        if summary_fail {
            fs::write(fake.path("fail"), "").unwrap();
        }
        let mut plan = GithubReviewPlan {
            findings: vec![],
            inline: vec![],
            overflow: vec![],
            comments: vec![invalid.clone()],
        };
        if inline {
            plan.comments.push(comment.clone());
        }
        let pr = reference();
        let result = run(fake.gh.post_review(
            &pr,
            ReviewPost {
                commit_id: "head-fixture",
                event: "COMMENT",
                summary: "summary\n\n<!-- revu:summary -->",
                // A stale receipt pointing at another author's marker is not authority.
                existing_summary_id: Some("99"),
                plan: &plan,
                context: None,
            },
            WriteOptions::default(),
        ));
        let calls = fake.calls();
        assert!(calls.contains("/issues/12/comments --paginate --slurp"));
        assert!(!calls.contains("/comments/99 --method PATCH"));
        if markers == 2 {
            assert!(result.is_err());
            assert!(!calls.contains("--method"));
            continue;
        }
        assert_eq!(
            calls.matches("/reviews --method POST").count(),
            usize::from(inline)
        );
        if listing_fail || summary_fail {
            assert!(matches!(result, Err(GhError::Partial { .. })));
        } else {
            let result = result.unwrap();
            assert_eq!(result.review_id.as_deref(), inline.then_some("20"));
            assert_eq!(
                result.comment_ids.get(&fp).map(String::as_str),
                inline.then_some("300")
            );
            assert_eq!(result.summary_id, "11");
        }
        assert_eq!(
            calls.matches("/comments --method POST").count(),
            usize::from(markers == 0 && !listing_fail)
        );
        assert_eq!(
            calls.matches("/comments/11 --method PATCH").count(),
            usize::from(markers == 1 && !listing_fail)
        );
        if inline {
            let review: Value =
                serde_json::from_str(&fs::read_to_string(fake.path("review")).unwrap()).unwrap();
            assert_eq!(review["commit_id"], "head-fixture");
            assert_eq!(review["event"], "COMMENT");
            let body: Value =
                serde_json::from_str(include_str!("../fixtures/providers_vcs/review-body.json"))
                    .unwrap();
            assert_eq!(review["body"], body);
            assert_eq!(
                review["comments"],
                json!([{"path":"src/main.rs","start_line":8,"start_side":"RIGHT","line":10,"side":"RIGHT","body":comment.body}])
            );
        }
        if !listing_fail {
            let summary: Value =
                serde_json::from_str(&fs::read_to_string(fake.path("summary")).unwrap()).unwrap();
            assert_eq!(
                summary["body"],
                "summary\n\n<!-- revu:summary -->\n\n### Skipped invalid inline comments\n\n1 invalid inline comment was skipped. See run report for full details."
            );
        }
    }
    let fake = Fake::new("exit 90");
    let plan = GithubReviewPlan {
        findings: vec![],
        inline: vec![],
        overflow: vec![],
        comments: vec![comment],
    };
    let oversized = "é".repeat(30_001);
    for (event, commit, summary, id) in [
        ("APPROVE", "head", "good", None),
        ("COMMENT", "", "good", None),
        ("COMMENT", "head", oversized.as_str(), None),
        ("COMMENT", "head", "good", Some("bad\n")),
    ] {
        assert!(
            run(fake.gh.post_review(
                &reference(),
                ReviewPost {
                    commit_id: commit,
                    event,
                    summary,
                    existing_summary_id: id,
                    plan: &plan,
                    context: None
                },
                WriteOptions::default()
            ))
            .is_err()
        );
    }
    assert!(
        run(fake.gh.reply(
            &PrRef {
                repo: "../project".into(),
                ..reference()
            },
            "T",
            "body",
            WriteOptions::default()
        ))
        .is_err()
    );
    assert!(
        run(fake
            .gh
            .resolve_thread(&reference(), "", WriteOptions::default()))
        .is_err()
    );
    assert!(fake.calls().is_empty());
}

#[test]
fn providers_vcs_check_annotations_and_artifact_states() {
    let fake = Fake::new(
        r#"
case "$*" in
  'api repos/example/project/commits/'*'/check-runs --method GET -f check_name=lint') /bin/cat runs;;
  'api repos/example/project/check-runs/7/annotations --paginate --slurp') printf '%s' '[[{"path":"a"}],[{"path":"b"}]]';;
  'api repos/example/project/check-runs/8/annotations --paginate --slurp') printf '%s' '[[{"path":"c"}]]';;
  'api repos/example/project/check-runs/10/annotations --paginate --slurp') printf '%s' '[[]]';;
  'api repos/example/project/actions/runs?head_sha='*'&per_page=100 --paginate --slurp') /bin/cat workflow;;
  'api repos/example/project/actions/runs/50/artifacts?'*) printf '%s' '[{"total_count":0,"artifacts":[]}]';;
  'api repos/example/project/actions/runs/51/artifacts?'*) printf '%s' '[{"total_count":1,"artifacts":[{"id":51,"name":"report","expired":false}]}]';;
  'api repos/example/project/actions/runs/52/artifacts?'*) printf 'transient failure' >&2; exit 1;;
  'api repos/example/project/actions/runs/53/artifacts?'*) printf '%s' '[{"total_count":1,"artifacts":[]}]';;
  'api repos/example/project/actions/runs/54/artifacts?'*) printf '%s' '[{"total_count":1,"artifacts":[{"id":54,"name":"report","expired":false}]}]';;
  'api repos/example/project/actions/artifacts/51/zip') printf 'downloaded';;
  *) exit 90;;
esac"#,
    );
    let commit = "a".repeat(40);
    let check = |id, name, status, conclusion, count| json!({"id":id,"name":name,"status":status,"conclusion":conclusion,"output":{"annotations_count":count}});
    for (runs, status, paths) in [
        (
            vec![check(10, "lint", "completed", "success", 0)],
            CheckStatus::Ok,
            vec![],
        ),
        (
            vec![check(9, "other", "completed", "success", 0)],
            CheckStatus::Missing,
            vec![],
        ),
        (
            vec![check(7, "lint", "queued", "", 0)],
            CheckStatus::Pending,
            vec![],
        ),
        (
            vec![check(7, "lint", "completed", "failure", 2)],
            CheckStatus::Failed,
            vec!["a", "b"],
        ),
        (
            vec![check(7, "lint", "completed", "success", 1)],
            CheckStatus::Failed,
            vec!["a", "b"],
        ),
        (
            vec![
                check(9, "other", "completed", "success", 0),
                check(7, "lint", "completed", "success", 2),
                check(8, "lint", "completed", "neutral", 1),
            ],
            CheckStatus::Ok,
            vec!["a", "b", "c"],
        ),
    ] {
        fs::write(fake.path("runs"), json!({"check_runs":runs}).to_string()).unwrap();
        let got = run(fake
            .gh
            .check_run_annotations("example/project", &commit, "lint"))
        .unwrap();
        assert_eq!(got.status, status);
        assert_eq!(
            got.annotations
                .iter()
                .map(|a| a.path.as_str())
                .collect::<Vec<_>>(),
            paths
        );
    }
    for (ids, total, expected) in [
        (vec![vec![]], 0, ArtifactStatus::Pending),
        (vec![vec![54]], 2, ArtifactStatus::Pending),
        (vec![vec![50]], 2, ArtifactStatus::Missing),
        (vec![vec![50]], 3, ArtifactStatus::Pending),
        (vec![vec![52]], 2, ArtifactStatus::Pending),
        (vec![vec![53]], 2, ArtifactStatus::Pending),
        (vec![vec![54, 50]], 3, ArtifactStatus::Pending),
        (vec![vec![54, 50], vec![51]], 4, ArtifactStatus::Ok),
    ] {
        let pages: Vec<_> = ids
            .into_iter()
            .enumerate()
            .map(|(index, ids)| {
                let mut runs = Vec::new();
                if index == 0 && total != 0 {
                    runs.push(json!({"id":999,"head_sha":"b".repeat(40)}));
                }
                runs.extend(ids.into_iter().map(|id| {
                    let status = if id == 54 { "in_progress" } else { "completed" };
                    json!({"id":id,"head_sha":commit,"status":status})
                }));
                json!({"workflow_runs":runs,"total_count":total})
            })
            .collect();
        fs::write(fake.path("workflow"), json!(pages).to_string()).unwrap();
        let before = fake.calls().len();
        assert_eq!(
            run(fake.gh.download_artifact(
                "example/project",
                &commit,
                "report",
                &fake.path("artifact")
            ))
            .unwrap(),
            expected
        );
        assert_eq!(
            fake.path("artifact").exists(),
            expected == ArtifactStatus::Ok
        );
        let calls = fake.calls();
        assert_eq!(
            calls[before..].contains("/zip"),
            expected == ArtifactStatus::Ok
        );
        assert!(!calls[before..].contains("runs/54/artifacts"));
    }
    let calls = fake.calls();
    assert!(!calls.contains("check-runs/9/"));
    assert!(!calls.contains("runs/999/artifacts"));
    assert!(calls.contains("actions/artifacts/51/zip"));
}

fn fixture_git() -> (TestContext, Git) {
    let test = TestContext::new().unwrap();
    let git = Git::new(
        &[
            ("PATH".into(), "/usr/bin:/bin".into()),
            ("HOME".into(), test.home.as_path().into()),
            ("LC_ALL".into(), "C".into()),
        ]
        .into_iter()
        .collect(),
    );
    for args in [
        vec!["init", "-b", "caller"],
        vec!["config", "user.name", "Fixture"],
        vec!["config", "user.email", "fixture@example.invalid"],
        vec![
            "remote",
            "add",
            "origin",
            "https://github.com/example/project.git",
        ],
    ] {
        test.git(&args).unwrap();
    }
    (test, git)
}
fn commit(test: &TestContext, text: &str) -> String {
    fs::write(test.repo.join("source"), text).unwrap();
    test.git(&["add", "source"]).unwrap();
    test.git(&["commit", "-m", text.trim()]).unwrap();
    String::from_utf8(test.git(&["rev-parse", "HEAD"]).unwrap().stdout)
        .unwrap()
        .trim()
        .into()
}

pub(super) fn pr_selection_checkout_and_original_revision_excerpt() {
    let (test, git) = fixture_git();
    let base = commit(&test, "base\n");
    let head = commit(&test, "pinned\n");
    let tip = commit(&test, "moved\n");
    let fake = Fake::new(
        r#"
case "$*" in
  'pr view --json number --jq .number') printf '12\n';;
  'pr view 12 --repo example/project --json '*) /bin/cat pr;;
  'api graphql --input -')
    /bin/cat > request
    case "$(/bin/cat request)" in
      *'"after":null'*) /bin/cat first;;
      *'"after":"next-page"'*) /bin/cat second;;
      *) exit 90;;
    esac;;
  'pr diff 12 --patch --repo example/project') printf 'fixture-patch\n\n';;
  'api repos/example/project/contents/src/remote.rs -H Accept: application/vnd.github.raw --method GET -f ref='*) printf 'one\r\ntwo\r\nthree';;
  *) exit 89;;
esac"#,
    );
    let pull = json!({"number":12,"baseRefName":"main","baseRefOid":base,"headRefName":"feature","headRefOid":head,"author":{"login":"alice"},"headRepository":{"name":"project","nameWithOwner":"fork/project"},"headRepositoryOwner":{"login":"Fork"},"isCrossRepository":true,"state":"OPEN"});
    fs::write(fake.path("pr"), pull.to_string()).unwrap();
    let page = |numbers: std::ops::Range<u64>, more: bool| {
        let mut nodes: Vec<_> = numbers
            .map(|number| {
                let mut node = pull.clone();
                node["number"] = json!(number);
                node
            })
            .collect();
        let mut nonmatching = pull.clone();
        nonmatching["number"] = json!(99);
        nonmatching["author"]["login"] = json!("bob");
        nodes.push(nonmatching);
        let end = more.then_some("next-page");
        json!({"data":{"repository":{"pullRequests":{"nodes":nodes,"pageInfo":{"hasNextPage":more,"endCursor":end}}}}})
    };
    fs::write(fake.path("first"), page(12..42, true).to_string()).unwrap();
    fs::write(fake.path("second"), page(42..57, false).to_string()).unwrap();
    run(async {
        let inferred = fake.gh.select_pull(None, &test.repo, &git).await.unwrap();
        let explicit = fake
            .gh
            .select_pull(Some(&reference()), &test.repo, &git)
            .await
            .unwrap();
        assert_eq!(inferred, explicit);
        assert_eq!(explicit.head_repo.as_deref(), Some("fork/project"));
        assert_eq!(explicit.info.head_sha, head);
        assert_eq!(explicit.info.repo, "example/project");
        let pulls = fake
            .gh
            .open_pull_requests("example/project", Some("Alice"))
            .await
            .unwrap();
        assert_eq!(pulls.first(), Some(&explicit));
        assert_eq!(
            pulls
                .iter()
                .map(|pull| pull.info.number)
                .collect::<Vec<_>>(),
            (12..57).collect::<Vec<_>>()
        );
        let request: Value =
            serde_json::from_str(&fs::read_to_string(fake.path("request")).unwrap()).unwrap();
        assert_eq!(
            request["variables"],
            json!({"owner":"example","name":"project","after":"next-page"})
        );
        assert!(
            request["query"]
                .as_str()
                .unwrap()
                .contains("states: [OPEN]")
        );
        fs::write(fake.path("second"), page(42..57, true).to_string()).unwrap();
        assert!(matches!(
            fake.gh.open_pull_requests("example/project", None).await,
            Err(GhError::Malformed("PR list cursor"))
        ));
        assert_eq!(
            fake.gh.pr_diff(&reference()).await.unwrap(),
            "fixture-patch\n\n"
        );
        let before = fake.calls();
        let opts = |path| OriginalRef {
            sha: &head,
            path,
            line: 1,
            radius: Some(0),
            checkout: Some((&git, test.repo.as_path())),
        };
        assert_eq!(
            fake.gh
                .original_ref_excerpt(&reference(), opts("source"))
                .await
                .unwrap()
                .text,
            "1: pinned"
        );
        assert!(
            fake.gh
                .original_ref_excerpt(&reference(), opts("../source"))
                .await
                .is_err()
        );
        assert!(
            fake.gh
                .original_ref_excerpt(
                    &reference(),
                    OriginalRef {
                        sha: "main",
                        ..opts("source")
                    }
                )
                .await
                .is_err()
        );
        assert_eq!(before, fake.calls());
        let got = fake
            .gh
            .original_ref_excerpt(
                &reference(),
                OriginalRef {
                    line: 2,
                    ..opts("src/remote.rs")
                },
            )
            .await
            .unwrap();
        assert_eq!(got.text, "2: two");
        assert!(fake.calls().contains(&format!("ref={head}")));
    });
    let result = prepare_pr_input(
        PrepareContext {
            git: &git,
            tmp: test.root(),
            options: GitOptions {
                timeout: Some(Duration::from_secs(3)),
                ..Default::default()
            },
            diagnostic: &|message| panic!("{message}"),
        },
        &test.repo,
        PrRequest::Ref(&reference()),
        &fake.gh,
        &PreparePrOptions::default(),
    )
    .unwrap();
    let checkout = result.prepared.cwd().to_path_buf();
    assert_ne!(checkout, test.repo);
    assert_eq!(
        fs::read_to_string(checkout.join("source")).unwrap(),
        "pinned\n"
    );
    assert_eq!(
        git.resolve_commit(&checkout, "HEAD", GitOptions::default())
            .unwrap(),
        head
    );
    result.prepared.cleanup(&git).unwrap();
    assert!(!checkout.exists());
    assert_eq!(
        fs::read_to_string(test.repo.join("source")).unwrap(),
        "moved\n"
    );
    assert_eq!(
        git.resolve_commit(&test.repo, "HEAD", GitOptions::default())
            .unwrap(),
        tip
    );
}

#[test]
fn providers_vcs_collaborator_permission_denies_unknown_and_missing() {
    let fake = Fake::new(
        r#"
case "$*" in
  'api repos/example/project/collaborators/actor/permission')
    if [ -f denied ]; then printf 'HTTP 403' >&2; exit 1; fi
    /bin/cat permission;;
  *) exit 89;;
esac"#,
    );
    run(async {
        for (value, permission) in [
            ("none", CollaboratorPermission::None),
            ("read", CollaboratorPermission::Read),
            ("triage", CollaboratorPermission::Triage),
            ("write", CollaboratorPermission::Write),
            ("maintain", CollaboratorPermission::Maintain),
            ("admin", CollaboratorPermission::Admin),
        ] {
            fs::write(
                fake.path("permission"),
                json!({"permission":value}).to_string(),
            )
            .unwrap();
            assert_eq!(
                fake.gh
                    .collaborator_permission(&reference(), "actor")
                    .await
                    .unwrap(),
                permission
            );
        }
        for value in [
            "{}",
            "[]",
            "null",
            "{\"permission\":true}",
            "{\"permission\":\"owner\"}",
            "not JSON",
        ] {
            fs::write(fake.path("permission"), value).unwrap();
            assert!(
                fake.gh
                    .collaborator_permission(&reference(), "actor")
                    .await
                    .is_err()
            );
        }
        fs::write(fake.path("denied"), "").unwrap();
        assert!(
            fake.gh
                .collaborator_permission(&reference(), "actor")
                .await
                .is_err()
        );
        let before = fake.calls();
        assert!(
            fake.gh
                .collaborator_permission(&reference(), "../actor")
                .await
                .is_err()
        );
        assert_eq!(before, fake.calls());
    });
}
