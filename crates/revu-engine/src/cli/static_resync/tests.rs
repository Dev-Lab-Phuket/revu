use super::*;
use crate::stages::r#static::CiSource;
use revu_core::{
    child_env::ChildEnv,
    test_support::{TestContext, shell_fixture},
};
use serde_json::{Value, json};
use std::{fs, time::Duration};

const REPO: &str = "owner/repo";
const PATCH: &str = "api repos/owner/repo/issues/comments/77 --method PATCH --input -";
const SUMMARY: &str = "<!-- revu:summary -->\n\nKeep this review text.\n\n### Static tools\n\n| Tool | Status | Findings | Detail |\n| --- | --- | ---: | --- |\n| docker-lint | ok | 0 | Docker result |\n| lint | pending | 0 |  |\n\n### Static checks\n\n| Tool | Status | Findings | Detail |\n| --- | --- | ---: | --- |\n| builtin | skipped | 0 | retained check |\n| lint | pending | 0 |  |\n\nFooter\n";

struct Fixture {
    ctx: TestContext,
    pr: PrInfo,
    gh: Gh,
}

impl Fixture {
    fn new() -> Self {
        let ctx = TestContext::new().unwrap();
        let pr = PrInfo {
            repo: REPO.into(),
            number: 1,
            head_sha: "a".repeat(40),
            base_sha: "b".repeat(40),
            base_ref: "main".into(),
        };
        let bin = ctx.repo.join("gh");
        shell_fixture(&bin, r#"#!/bin/sh
set -eu
base=${0%/*}
printf '%s\n' "$*" >> "$base/calls"
pause_at() {
    if [ -f "$base/pause-$1" ]; then
        : > "$base/arrived"
        while [ ! -f "$base/resume" ]; do /bin/sleep .01; done
    fi
}
case "$*" in
    *check-runs*check_name=lint)
        pause_at ci
        printf '%s\n' '{"check_runs":[{"id":5,"name":"lint","status":"completed","conclusion":"success","output":{"annotations_count":0}}]}' ;;
    'api repos/owner/repo/check-runs/5/annotations --paginate --slurp') printf '%s\n' '[[]]' ;;
    'api user --jq .login') printf '%s\n' 'revu[bot]' ;;
    'api repos/owner/repo/issues/1/comments --paginate --slurp') /bin/cat "$base/remote" ;;
    'pr view 1 --repo owner/repo --json '*) pause_at head; /bin/cat "$base/head" ;;
    'api repos/owner/repo/issues/comments/77 --method PATCH --input -')
        /bin/cat > "$base/patch.json"
        if [ -f "$base/timeout-before" ]; then exec /bin/sleep 10; fi
        pause_at patch
        if [ -f "$base/timeout-after" ]; then exec /bin/sleep 10; fi
        printf '%s\n' '{"id":77}' ;;
    *) exit 42 ;;
esac
"#).unwrap();
        let gh = Gh::new(bin, &ChildEnv::new()).with_timeout(Duration::from_secs(2));
        let fixture = Self { ctx, pr, gh };
        fixture.db().connection().execute(
            "INSERT INTO prs(repo,number,last_reviewed_sha,summary_comment_id,summary_markdown,static_pending,updated_at)
             VALUES (?1,1,?2,'77',?3,1,'2026-01-01T00:00:00.000Z')",
            (REPO, &fixture.pr.head_sha, SUMMARY),
        ).unwrap();
        fixture.remote(&[comment(77, SUMMARY, "revu[bot]")]);
        fixture.head(&fixture.pr.head_sha);
        fixture
    }

    fn db(&self) -> StateDb {
        StateDb::open(&self.ctx.state).unwrap()
    }

    fn write(&self, file: &str, text: &str) {
        fs::write(self.ctx.repo.join(file), text).unwrap();
    }

    fn remote(&self, comments: &[Value]) {
        self.write("remote", &json!([comments]).to_string());
    }

    fn head(&self, sha: &str) {
        self.write(
            "head",
            &json!({"number":1,"baseRefName":"main","baseRefOid":self.pr.base_sha,
            "headRefName":"feature","headRefOid":sha,"author":{"login":"alice"}})
            .to_string(),
        );
    }

    fn calls(&self) -> String {
        fs::read_to_string(self.ctx.repo.join("calls")).unwrap_or_default()
    }

    fn writes(&self, count: usize) {
        let calls = self.calls();
        assert_eq!(
            calls
                .lines()
                .filter(|line| line.contains("--method PATCH") || line.contains("--method POST"))
                .collect::<Vec<_>>(),
            vec![PATCH; count],
            "{calls}"
        );
    }

    fn row(&self) -> PrState {
        self.db().get_pr_state(REPO, 1).unwrap().unwrap()
    }

    fn patched_body(&self) -> String {
        let patch: Value =
            serde_json::from_slice(&fs::read(self.ctx.repo.join("patch.json")).unwrap()).unwrap();
        patch["body"].as_str().unwrap().into()
    }

    fn apply_patch(&self) -> String {
        let body = self.patched_body();
        self.remote(&[comment(77, &body, "revu[bot]")]);
        body
    }

    fn owner(&self) -> Option<String> {
        let db = self.db();
        let mut query = db
            .connection()
            .prepare("SELECT owner FROM pr_review_leases WHERE repo = ?1 AND pr = 1")
            .unwrap();
        query
            .query_map([REPO], |row| row.get(0))
            .unwrap()
            .next()
            .transpose()
            .unwrap()
    }

    async fn refresh(&self) -> Result<(), ProviderError> {
        let mut state = self.db();
        let prior = state.get_pr_state(REPO, 1).unwrap().unwrap();
        let tools = [
            StaticToolConfig {
                name: "lint".into(),
                runner: StaticRunnerKind::Ci,
                source: Some(CiSource::Annotations),
                check: Some("lint".into()),
                cmd: None,
                image: None,
                artifact: None,
                format: None,
            },
            StaticToolConfig {
                name: "docker-lint".into(),
                runner: StaticRunnerKind::Docker,
                source: None,
                check: None,
                cmd: Some("check {files}".into()),
                image: Some("fixture:tag".into()),
                artifact: None,
                format: Some("eslint-json".into()),
            },
        ];
        Box::pin(resync_static_summary(StaticResync {
            checkout: &self.ctx.repo,
            pr: &self.pr,
            provider: &self.gh,
            state: &mut state,
            tools: &tools,
            prior: &prior,
            tmp: self.ctx.root(),
            cancel: &CancellationToken::new(),
        }))
        .await
    }

    async fn at(&self, stage: &str, effect: impl FnOnce()) -> Result<(), ProviderError> {
        self.write(&format!("pause-{stage}"), "");
        let wait_for_gh = async {
            let deadline = std::time::Instant::now() + Duration::from_secs(4);
            while !self.ctx.repo.join("arrived").exists() {
                assert!(
                    std::time::Instant::now() < deadline,
                    "{stage}: {}",
                    self.calls()
                );
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            effect();
            self.write("resume", "");
        };
        let (result, ()) = tokio::join!(self.refresh(), wait_for_gh);
        result
    }
}

fn comment(id: u64, body: &str, login: &str) -> Value {
    json!({"id":id,"body":body,"user":{"login":login}})
}

#[tokio::test]
async fn poll_offline_static_resync_patches_only_the_summary_and_clears_pending() {
    let table = "| Tool | Status | Findings | Detail |\n| --- | --- | ---: | --- |\n| lint | pending | 0 |  |";
    let legacy = format!("<!-- revu:summary -->\n\nFooter\n### Static tools\n\n{table}\n");
    let legacy_with_checks = format!("{legacy}\n### Static checks\n\n{table}\n");
    for (summary, expected) in [
        (SUMMARY, SUMMARY),
        (legacy.as_str(), legacy_with_checks.as_str()),
    ] {
        let f = Fixture::new();
        f.db()
            .connection()
            .execute("UPDATE prs SET summary_markdown = ?1", [summary])
            .unwrap();
        f.remote(&[comment(77, summary, "revu[bot]")]);
        f.refresh().await.unwrap();
        let body = f.patched_body();
        assert_eq!(
            body,
            expected.replace("| lint | pending |", "| lint | ok |")
        );
        assert_eq!(f.row().summary_markdown.as_deref(), Some(body.as_str()));
        assert!(!f.row().static_pending);
        assert_eq!(f.calls().matches("pr view 1").count(), 1);
        assert_eq!(f.owner(), None);
        f.writes(1);
    }
}

#[tokio::test]
async fn static_resync_requires_a_pinned_snapshot_before_ci() {
    for change in [
        "last_reviewed_sha = NULL",
        "last_reviewed_sha = 'other'",
        "summary_comment_id = NULL",
        "summary_markdown = NULL",
    ] {
        let f = Fixture::new();
        f.db()
            .connection()
            .execute(&format!("UPDATE prs SET {change}"), [])
            .unwrap();
        let before = serde_json::to_value(f.row()).unwrap();
        f.refresh().await.unwrap();
        assert!(f.calls().is_empty());
        assert_eq!(serde_json::to_value(f.row()).unwrap(), before);
    }
}

#[tokio::test]
async fn static_resync_refuses_untrusted_comment_targets_and_edits() {
    for (comments, diagnostic) in [
        (vec![], "missing"),
        (vec![comment(77, SUMMARY, "contributor")], "not owned"),
        (
            vec![
                comment(77, SUMMARY, "revu[bot]"),
                comment(78, SUMMARY, "Revu[bot]"),
            ],
            "multiple",
        ),
        (vec![comment(78, SUMMARY, "revu[bot]")], "ID does not match"),
        (
            vec![comment(
                77,
                &SUMMARY.replace("review text", "edited text"),
                "revu[bot]",
            )],
            "differs outside CI",
        ),
        (
            vec![comment(
                77,
                &SUMMARY.replace("Docker result", "edited Docker result"),
                "revu[bot]",
            )],
            "differs outside CI",
        ),
        (
            vec![comment(
                77,
                &format!("{SUMMARY}{}", "x".repeat(60_000)),
                "revu[bot]",
            )],
            "invalid body",
        ),
    ] {
        let f = Fixture::new();
        f.remote(&comments);
        assert!(
            f.refresh()
                .await
                .unwrap_err()
                .to_string()
                .contains(diagnostic),
            "{diagnostic}"
        );
        assert!(!f.calls().contains("pr view"));
        f.writes(0);
        assert_eq!(f.row().summary_markdown.as_deref(), Some(SUMMARY));
        assert!(f.row().static_pending);
        assert_eq!(f.owner(), None);
    }
}

#[tokio::test]
async fn static_resync_refuses_header_only_and_moved_static_checks_edits() {
    let stored = SUMMARY.replace("| builtin | skipped | 0 | retained check |\n", "");
    let (intro, table) = stored
        .strip_suffix("\n\nFooter\n")
        .unwrap()
        .split_once("\n\n### Static checks")
        .unwrap();
    for edited in [
        stored.replace(
            "---: | --- |\n| lint | pending | 0 |  |\n",
            "---: | --- |\n",
        ),
        format!("{intro}\n\nFooter\n\n### Static checks{table}\n"),
    ] {
        let f = Fixture::new();
        f.db()
            .connection()
            .execute("UPDATE prs SET summary_markdown = ?1", [&stored])
            .unwrap();
        assert_ne!(edited, stored);
        f.remote(&[comment(77, &edited, "revu[bot]")]);
        assert!(
            f.refresh()
                .await
                .unwrap_err()
                .to_string()
                .contains("differs outside CI")
        );
        assert!(!f.calls().contains("pr view"));
        f.writes(0);
        assert_eq!(f.row().summary_markdown.as_deref(), Some(stored.as_str()));
        assert!(f.row().static_pending);
        assert_eq!(f.owner(), None);
    }
}

#[tokio::test]
async fn static_resync_checks_snapshot_and_lease_after_ci_and_at_dispatch() {
    for (stage, change) in [
        ("ci", "lease"),
        ("ci", "row"),
        ("head", "lease"),
        ("head", "row"),
        ("head", "head"),
    ] {
        let f = Fixture::new();
        let result = f
            .at(stage, || {
                assert_eq!(f.owner().is_some(), stage == "head");
                let db = f.db();
                match change {
                    "lease" => {
                        if stage == "head" {
                            db.connection()
                                .execute("UPDATE pr_review_leases SET owner = 'competing'", [])
                                .unwrap();
                        } else {
                            let cutoff =
                                poll::stamp(chrono::Utc::now() - chrono::Duration::minutes(10));
                            assert!(
                                db.acquire_pull_lease(
                                    PullLease {
                                        repo: REPO,
                                        pr: 1,
                                        owner: "competing",
                                        kind: LeaseKind::Review
                                    },
                                    None,
                                    &cutoff
                                )
                                .unwrap()
                            );
                        }
                    }
                    "row" => {
                        db.connection()
                            .execute("UPDATE prs SET summary_markdown = 'competing summary'", [])
                            .unwrap();
                    }
                    "head" => f.head(&"c".repeat(40)),
                    _ => unreachable!(),
                }
            })
            .await;
        if stage == "ci" {
            result.unwrap();
        } else {
            assert!(result.is_err());
        }
        f.writes(0);
        assert_eq!(
            f.calls().matches("pr view 1").count(),
            usize::from(stage == "head")
        );
        assert_eq!(
            f.row().summary_markdown.as_deref(),
            Some(if change == "row" {
                "competing summary"
            } else {
                SUMMARY
            })
        );
        assert!(f.row().static_pending);
        assert_eq!(
            f.owner().as_deref(),
            (change == "lease").then_some("competing")
        );
    }
}

#[tokio::test]
async fn static_resync_clears_unchanged_pending_only_after_the_live_head_check() {
    let f = Fixture::new();
    let terminal = SUMMARY.replace("| lint | pending |", "| lint | ok |");
    f.db()
        .connection()
        .execute("UPDATE prs SET summary_markdown = ?1", [&terminal])
        .unwrap();
    f.remote(&[comment(77, &terminal, "revu[bot]")]);
    f.head(&"c".repeat(40));
    assert!(f.refresh().await.is_err());
    assert!(f.row().static_pending);
    f.head(&f.pr.head_sha);
    f.refresh().await.unwrap();
    assert!(!f.row().static_pending);
    assert_eq!(f.row().summary_markdown.as_deref(), Some(terminal.as_str()));
    assert_eq!(f.calls().matches("pr view 1").count(), 2);
    f.writes(0);
}

#[tokio::test]
async fn static_resync_recovers_from_ambiguous_patch_and_lost_cas() {
    let compact = "<!-- revu:summary -->\n\nKeep this review text.\n\nFooter\n";
    for (failure, stored) in [
        ("timeout-before", SUMMARY),
        ("timeout-after", SUMMARY),
        ("lost-lease", SUMMARY),
        ("lost-lease", compact),
    ] {
        let f = Fixture::new();
        f.db()
            .connection()
            .execute("UPDATE prs SET summary_markdown = ?1", [stored])
            .unwrap();
        f.remote(&[comment(77, stored, "revu[bot]")]);
        if failure.starts_with("timeout") {
            f.write(failure, "");
        }
        let result = f.at("patch", || {
            f.apply_patch();
            if failure == "lost-lease" {
                f.db()
                    .connection()
                    .execute("DELETE FROM pr_review_leases", [])
                    .unwrap();
            }
        });
        let error = if failure == "timeout-before" {
            f.refresh().await
        } else {
            result.await
        }
        .unwrap_err();
        assert!(
            error.to_string().contains(if failure == "lost-lease" {
                "lease lost"
            } else {
                "timed out"
            }),
            "{error}"
        );
        assert!(f.row().static_pending);
        assert_eq!(f.row().summary_markdown.as_deref(), Some(stored));
        f.writes(1);
        if failure.starts_with("timeout") {
            fs::remove_file(f.ctx.repo.join(failure)).unwrap();
        }
        f.refresh().await.unwrap();
        let expected = if stored == compact {
            let table = "| Tool | Status | Findings | Detail |\n| --- | --- | ---: | --- |\n| lint | ok | 0 |  |";
            format!("{stored}\n### Static tools\n\n{table}\n\n### Static checks\n\n{table}\n")
        } else {
            stored.replace("| lint | pending | 0 |  |", "| lint | ok | 0 |  |")
        };
        assert_eq!(f.patched_body(), expected);
        assert!(!f.row().static_pending);
        assert_eq!(f.row().summary_markdown.as_deref(), Some(expected.as_str()));
        f.writes(if failure == "timeout-before" { 2 } else { 1 });
        assert_eq!(f.calls().matches("pr view 1").count(), 2);
        assert_eq!(f.owner(), None);
    }
}
