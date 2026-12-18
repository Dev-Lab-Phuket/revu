use std::time::Duration;

use revu_core::{
    test_support::TestContext,
    types::{Billing, LearningKind, LearningScope, LearningSource, MatchedRule},
};
use revu_engine::{
    memory::{
        learning_conflicts::{ConflictClassifier, assess_learning_conflicts},
        learnings::{AddLearning, LearningStore},
    },
    runner::{
        contracts::{BoxFuture, RunError, RunFailure, RunMeta, RunOptions, RunResult, Runner},
        routing::RouteError,
    },
};
use tokio_util::sync::CancellationToken;

struct Classifier(Vec<Option<&'static str>>);

impl Runner for Classifier {
    fn freeze_routes(&mut self, _: &[&str]) -> Result<(), RouteError> {
        Ok(())
    }
    fn signature(&self, _: &str, _: &str) -> Option<String> {
        None
    }
    fn execution_signature(&self, _: &str, _: &str) -> Option<String> {
        None
    }
    fn billing_for_model(&self, _: &str) -> Option<Billing> {
        None
    }
    fn run<'a>(
        &'a mut self,
        options: RunOptions<'a>,
    ) -> BoxFuture<'a, Result<RunResult, RunFailure>> {
        assert_eq!(options.agent, "classifier");
        assert!(options.write_scope.is_none());
        assert_eq!(options.tool_budget, Some(0));
        let value = self.0.remove(0);
        Box::pin(async move {
            value
                .map(|text| RunResult {
                    text: text.into(),
                    meta: RunMeta::default(),
                })
                .ok_or_else(|| RunFailure {
                    kind: RunError::Aborted,
                    meta: Box::default(),
                })
        })
    }
}

fn rule(id: &str) -> MatchedRule {
    MatchedRule {
        rule_id: id.into(),
        path: "**".into(),
        instructions: "Use the guard".into(),
        source: ".revu.yaml".into(),
        docs: Vec::new(),
    }
}

#[tokio::test]
async fn ops_learnings_conflicts_reports_unknown_and_preserves_established_partial_results() {
    let fixture = TestContext::new().unwrap();
    let store = LearningStore::new(&fixture.repo.join("learnings.yaml")).unwrap();
    store
        .add(AddLearning {
            kind: LearningKind::Rule,
            scope: LearningScope::Repo,
            pattern: "**".into(),
            rule_id: Some("primary".into()),
            aliases: Some(vec!["alias".into()]),
            statement: "Keep the existing guard".into(),
            source: LearningSource {
                author: "test".into(),
                thread: "test".into(),
                pr: 0,
                origin: None,
            },
        })
        .unwrap();
    let bytes = std::fs::read(store.path()).unwrap();
    assert_eq!(store.match_many(&["a.rs".into()], Some("alias")).len(), 1);
    let result = assess_learning_conflicts(&store, Ok((vec![rule("alias")], false)), None).await;
    assert_eq!(
        (result.status, result.total, result.examined),
        ("unknown", 1, 0)
    );
    let cancel = CancellationToken::new();
    let yes = Some("```json\n{\"conflict\":true,\"reason\":\"Incompatible\"}\n```");
    for (rules, replies, status, examined) in [
        (vec![], vec![], "unknown", 0),
        (vec![rule("alias")], vec![yes], "ok", 1),
        (
            vec![rule("alias"), rule("other")],
            vec![yes, None],
            "partial",
            1,
        ),
        (
            vec![rule("alias"), rule("other")],
            vec![yes, Some("invalid")],
            "partial",
            2,
        ),
    ] {
        let mut fake = Classifier(replies);
        let result = assess_learning_conflicts(
            &store,
            Ok((rules, false)),
            Some(ConflictClassifier {
                runner: &mut fake,
                model: "fake",
                changed_files: &[],
                timeout: Duration::from_secs(1),
                cancel: &cancel,
            }),
        )
        .await;
        assert_eq!(
            (result.status, result.total, result.examined),
            (status, 1, examined)
        );
        assert_eq!(result.conflicts.len(), usize::from(examined > 0));
        if let Some(conflict) = result.conflicts.first() {
            assert_eq!(
                (conflict.id.as_str(), conflict.rule_id.as_str()),
                ("L-0001", "alias")
            );
        }
    }
    assert_eq!(std::fs::read(store.path()).unwrap(), bytes);
}

#[tokio::test]
async fn ops_learnings_conflicts_distinguishes_load_failures_from_empty_stores() {
    use revu_engine::memory::learning_conflicts::unclassified;
    let fixture = TestContext::new().unwrap();
    let store = LearningStore::new(&fixture.repo.join("learnings.yaml")).unwrap();
    let cancel = CancellationToken::new();
    for (contents, status, reason) in [
        (None, "ok", None),
        (Some("[]"), "ok", None),
        (Some("["), "unknown", Some("malformed learning YAML")),
        (Some("not: list"), "unknown", Some("top-level YAML")),
        (Some("- invalid"), "unknown", Some("entry 0")),
        (Some("directory"), "unknown", Some("not a regular file")),
    ] {
        if let Some(contents) = contents {
            if contents == "directory" {
                std::fs::create_dir(store.path()).unwrap();
            } else {
                std::fs::write(store.path(), contents).unwrap();
            }
        }
        let mut fake = Classifier(vec![]);
        let assessed = assess_learning_conflicts(
            &store,
            Ok((vec![rule("alias")], false)),
            Some(ConflictClassifier {
                runner: &mut fake,
                model: "fake",
                changed_files: &[],
                timeout: Duration::from_secs(1),
                cancel: &cancel,
            }),
        )
        .await;
        for result in [
            assessed,
            unclassified(&store, Ok((vec![rule("alias")], false))),
        ] {
            assert_eq!(
                (result.status, result.total, result.examined),
                (status, 0, 0)
            );
            assert!(result.conflicts.is_empty());
            assert!(!result.truncated);
            match reason {
                Some(reason) => assert!(result.reason.unwrap().contains(reason)),
                None => assert!(result.reason.is_none()),
            }
        }
        if store.path().is_dir() {
            std::fs::remove_dir(store.path()).unwrap();
        } else if store.path().exists() {
            std::fs::remove_file(store.path()).unwrap();
        }
    }
    store
        .add(AddLearning {
            kind: LearningKind::Rule,
            scope: LearningScope::Repo,
            pattern: "**".into(),
            rule_id: Some("alias".into()),
            aliases: None,
            statement: "Keep the existing guard".into(),
            source: LearningSource {
                author: "test".into(),
                thread: "test".into(),
                pr: 0,
                origin: None,
            },
        })
        .unwrap();
    let mixed = format!(
        "{}\n- invalid\n",
        std::fs::read_to_string(store.path()).unwrap()
    );
    std::fs::write(store.path(), &mixed).unwrap();
    let yes = Some("```json\n{\"conflict\":true,\"reason\":\"Incompatible\"}\n```");
    let mut fake = Classifier(vec![yes]);
    let result = assess_learning_conflicts(
        &store,
        Ok((vec![rule("alias")], false)),
        Some(ConflictClassifier {
            runner: &mut fake,
            model: "fake",
            changed_files: &[],
            timeout: Duration::from_secs(1),
            cancel: &cancel,
        }),
    )
    .await;
    assert_eq!(
        (result.status, result.total, result.examined),
        ("partial", 1, 1)
    );
    assert!(result.truncated);
    assert!(result.reason.unwrap().contains("entry 1"));
    assert_eq!(result.conflicts.len(), 1);
    assert_eq!(
        (
            result.conflicts[0].id.as_str(),
            result.conflicts[0].rule_id.as_str()
        ),
        ("L-0001", "alias")
    );
    let unclassified = unclassified(&store, Ok((vec![rule("alias")], false)));
    assert_eq!(
        (
            unclassified.status,
            unclassified.total,
            unclassified.examined
        ),
        ("partial", 1, 0)
    );
    assert!(unclassified.reason.unwrap().contains("entry 1"));
    assert_eq!(std::fs::read_to_string(store.path()).unwrap(), mixed);
}
