use std::{
    cell::{Cell, RefCell},
    collections::{HashMap, HashSet},
};

use revu_core::types::{FindingKind, Severity, Verdict};
use revu_engine::{
    feedback::{
        finding::{FeedbackState, select_open_thread_findings},
        trust::*,
    },
    vcs::{CollaboratorPermission as Permission, PrRef, ReviewThread, ThreadComment},
};

#[derive(Default)]
struct Fake {
    calls: RefCell<Vec<String>>,
    failure: Cell<bool>,
}
impl PermissionProvider for Fake {
    fn permission<'a>(&'a self, _: &'a PrRef, login: &'a str) -> PermissionFuture<'a> {
        Box::pin(async move {
            self.calls.borrow_mut().push(login.into());
            if self.failure.get() {
                return Err(std::io::Error::other("offline provider").into());
            }
            Ok(match normalize_login(login).as_str() {
                "writer" => Some(Permission::Write),
                "reader" => Some(Permission::Read),
                _ => None,
            })
        })
    }
}

#[tokio::test]
async fn stages_feedback_spend_checks_distinguish_author_teacher_and_collaborator() {
    use RevuCommand::*;
    let reference = PrRef {
        repo: "fixture/revu".into(),
        number: 1,
    };
    let teachers = HashSet::from(["teacher".into()]);
    let fake = Fake::default();
    let mut permissions = HashMap::new();
    let mut errors = Vec::new();
    let mut notice = |s| errors.push(s);
    for (author, command, association, flags, expected) in [
        (" PR-AUTHOR ", Fix, None, 0, true),
        ("Teacher", Ignore, None, 0, true),
        ("PR-Author", Review, None, 0, false),
        ("Teacher", Question, None, 0, false),
        ("Stranger", Ultrareview, Some("COLLABORATOR"), 0, true),
        ("Writer", Review, None, 0, true),
        (" writer ", Question, None, 0, true),
        ("Reader", Ignore, None, 0, false),
        (" reader ", Review, None, 0, false),
        ("Writer", Review, Some("OWNER"), 1, false),
        ("Writer", Review, Some("OWNER"), 2, false),
        ("Writer", Review, Some("OWNER"), 4, false),
    ] {
        let actor = CommandActor {
            command,
            association,
            is_self: flags & 1 != 0,
            author_is_bot: flags & 2 != 0,
            performed_via_github_app: flags & 4 != 0,
            pr_author: "pr-author",
            teachers: &teachers,
        };
        let input = PermissionInput {
            author,
            permissions: &mut permissions,
            provider: &fake,
            reference: &reference,
            on_failure: Some(&mut notice),
        };
        assert_eq!(
            authorize_command(input, actor).await,
            expected,
            "{author} {command:?} {flags}"
        );
    }
    assert_eq!(
        *fake.calls.borrow(),
        ["PR-Author", "Teacher", "Writer", "Reader"]
    );
    assert_eq!(
        errors,
        [
            "permission missing for PR-Author",
            "permission missing for Teacher"
        ]
    );
}

#[tokio::test]
async fn stages_feedback_permission_failures_and_unsupported_lookup_are_not_cached() {
    struct Unsupported;
    impl PermissionProvider for Unsupported {}
    let reference = PrRef {
        repo: "fixture/revu".into(),
        number: 1,
    };
    let fake = Fake::default();
    fake.failure.set(true);
    let mut permissions = HashMap::new();
    let mut failures = Vec::new();
    let mut notice = |s| failures.push(s);
    for provider in [&Unsupported as &dyn PermissionProvider, &fake] {
        assert!(
            !is_spend_trusted_actor(PermissionInput {
                author: "writer",
                permissions: &mut permissions,
                provider,
                reference: &reference,
                on_failure: Some(&mut notice)
            })
            .await
        );
        assert!(permissions.is_empty());
    }
    assert_eq!(
        failures,
        [
            "permission missing for writer",
            "permission check failed for writer: offline provider"
        ]
    );
    fake.failure.set(false);
    assert!(
        is_spend_trusted_actor(PermissionInput {
            author: "Writer",
            permissions: &mut permissions,
            provider: &fake,
            reference: &reference,
            on_failure: None
        })
        .await
    );
    assert_eq!(*fake.calls.borrow(), ["writer", "Writer"]);
    assert_eq!(permissions.get("writer"), Some(&true));
    assert!(is_revu_authored("body", " REVU[bot] ", Some("revu[bot]")));
    assert!(is_revu_authored("<!-- revu:ack -->\nbody", "actor", None));
    assert!(!is_revu_authored("body", "actor", None));
}

fn thread(fp: Option<&str>, resolved: bool, body: Option<&str>) -> ReviewThread {
    ReviewThread {
        id: "thread".into(),
        fingerprint: fp.map(Into::into),
        file: None,
        line: None,
        start_line: None,
        original_line: None,
        original_start_line: None,
        original_commit: None,
        side: None,
        resolved,
        outdated: false,
        minimized: false,
        viewer_can_resolve: None,
        comments: body
            .into_iter()
            .map(|body| ThreadComment {
                id: "comment".into(),
                database_id: None,
                body: body.into(),
                author: "revu[bot]".into(),
                author_type: "Bot".into(),
                created_at: None,
                path: None,
                original_line: None,
                original_start_line: None,
                original_commit_id: None,
            })
            .collect(),
    }
}

#[test]
fn stages_feedback_only_rebuilds_matching_unresolved_threads_without_new_identity() {
    let fixture: serde_json::Value = serde_json::from_str(include_str!(
        "../../../parity/stages/feedback/findings.json"
    ))
    .unwrap();
    let fp = "a".repeat(40);
    let missing_body = "b".repeat(40);
    let resolved = "c".repeat(40);
    let missing_thread = "d".repeat(40);
    let text = fixture["body"].as_str().unwrap();
    let states: Vec<_> = [&fp, &missing_body, &resolved, &missing_thread]
        .iter()
        .map(|fp| FeedbackState {
            fingerprint: (**fp).clone(),
            comment_id: "original".into(),
            severity: Severity::Medium,
            file: "src/main.rs".into(),
            line: 42,
            rule_id: Some("rule-example".into()),
        })
        .collect();
    let findings = select_open_thread_findings(
        &states,
        &[
            thread(Some(&resolved), true, Some("resolved")),
            thread(Some(&fp), false, Some(text)),
            thread(Some(&missing_body), false, None),
            thread(None, false, Some("unmatched")),
        ],
    );
    assert_eq!(
        serde_json::to_value(&findings).unwrap(),
        fixture["expected"]
    );
    assert_eq!(findings.len(), 2);
    assert!(
        findings
            .iter()
            .all(|f| f.verdict == Verdict::Real && f.kind == FindingKind::RuleViolation)
    );
}
