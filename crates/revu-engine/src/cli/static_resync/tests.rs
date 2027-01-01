use super::*;
use crate::{
    stages::r#static::CiSource,
    state::db::transactions::{FinishRun, RunStatus, SuccessfulPost},
};
use revu_core::{
    child_env::ChildEnv,
    test_support::{TestContext, shell_fixture},
};
use serde_json::{Value, json};
use std::{fs, time::Duration};

const REPO: &str = "owner/repo";
const FINISHED: &str = "2026-06-01T00:00:00Z";
const CUTOFF: &str = "2026-06-02T00:00:00Z";
const PATCH: &str = "api repos/owner/repo/issues/comments/77 --method PATCH --input -";
const SUMMARY: &str = "<!-- revu:summary -->\n\nKeep this review text.\n\n### Static tools\n\n| Tool | Status | Findings | Detail |\n| --- | --- | ---: | --- |\n| docker-lint | ok | 0 | Docker result |\n| lint | pending | 0 |  |\n\n### Static checks\n\n| Tool | Status | Findings | Detail |\n| --- | --- | ---: | --- |\n| builtin | skipped | 0 | retained check |\n| lint | pending | 0 |  |\n\nFooter\n";

struct Fixture {
    ctx: TestContext,
    pr: PrInfo,
    gh: Gh,
    ci_tool: &'static str,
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
        if [ -f "$base/ci-error" ]; then exit 1; fi
        if [ -f "$base/ci" ]; then /bin/cat "$base/ci"; else
            printf '%s\n' '{"check_runs":[{"id":5,"name":"lint","status":"completed","conclusion":"success","output":{"annotations_count":0}}]}'
        fi ;;
    'api repos/owner/repo/check-runs/5/annotations --paginate --slurp') printf '%s\n' '[[]]' ;;
    *actions/runs?head_sha=*) /bin/cat "$base/workflow" ;;
    *actions/runs/5/artifacts?*) printf '%s\n' '[{"total_count":0,"artifacts":[]}]' ;;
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
        let fixture = Self {
            ctx,
            pr,
            gh,
            ci_tool: "lint",
        };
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
        self.refresh_at(CUTOFF, &mut |_| {}).await
    }

    async fn refresh_at(
        &self,
        now: &str,
        diagnostic: &mut dyn FnMut(&str),
    ) -> Result<(), ProviderError> {
        self.refresh_source(now, diagnostic, CiSource::Annotations)
            .await
    }

    async fn refresh_source(
        &self,
        now: &str,
        diagnostic: &mut dyn FnMut(&str),
        source: CiSource,
    ) -> Result<(), ProviderError> {
        let mut state = self.db();
        let prior = state.get_pr_state(REPO, 1).unwrap().unwrap();
        let tools = [
            StaticToolConfig {
                name: self.ci_tool.into(),
                runner: StaticRunnerKind::Ci,
                source: Some(source),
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
            now: now.parse().unwrap(),
            diagnostic,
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

fn post_summary(f: &Fixture, run: &str, head: &str, status: RunStatus, body: &str) {
    seed_run(f, run, "running", None);
    f.db()
        .record_successful_post(SuccessfulPost {
            repo: REPO,
            pr: 1,
            head_sha: head,
            summary_comment_id: "77",
            run_id: run,
            findings: &[],
            static_pending: true,
            summary_markdown: Some(body),
            continuity: Default::default(),
            finish: FinishRun {
                status,
                finished_at: Some(FINISHED),
                ..Default::default()
            },
        })
        .unwrap();
    f.remote(&[comment(77, body, "revu[bot]")]);
}

fn seed_run(f: &Fixture, id: &str, status: &str, finished: Option<&str>) {
    f.db()
        .connection()
        .execute(
            "INSERT INTO runs (id,repo,pr,mode,status,started_at,updated_at,finished_at)
         VALUES (?1,?2,1,'pr',?3,?4,?4,?5)",
            (id, REPO, status, FINISHED, finished),
        )
        .unwrap();
}

#[tokio::test]
async fn static_resync_ages_from_the_posted_run_and_expires_only_pending_rows() {
    let (tools, checks) = SUMMARY.split_once("### Static checks").unwrap();
    let pending = "| lint | pending | 0 |  |";
    let pending_with_findings = "| lint | pending | 2 |  |";
    let terminal = "| lint | failed | 1 | Keep terminal evidence |";
    for (template, pending_row) in [
        (
            format!(
                "{}### Static checks{}",
                tools.replace(pending, pending_with_findings),
                checks.replace(pending, terminal)
            ),
            pending_with_findings,
        ),
        (
            format!(
                "{}### Static checks{checks}",
                tools.replace(pending, terminal)
            ),
            pending,
        ),
    ] {
        let f = Fixture::new();
        let original = template.replace("\nFooter\n", "\n");
        post_summary(
            &f,
            "1234abcd-posted",
            &f.pr.head_sha,
            RunStatus::Completed,
            &original,
        );
        seed_run(&f, "1234abcd-unrelated", "completed", Some(CUTOFF));
        f.write("ci", r#"{"check_runs":[]}"#);

        f.refresh_at("2026-06-01T23:59:59.999Z", &mut |note| panic!("{note}"))
            .await
            .unwrap();
        assert!(f.row().static_pending);
        assert!(f.calls().contains("check_name=lint"));
        assert!(f.patched_body().contains("check run not created yet"));
        // Restore the receipt with a final row in one table and a pending row in the other.
        f.db()
            .connection()
            .execute("UPDATE prs SET summary_markdown = ?", [&original])
            .unwrap();
        f.remote(&[comment(77, &original, "revu[bot]")]);
        f.write("calls", "");

        f.refresh_at(CUTOFF, &mut |note| panic!("{note}"))
            .await
            .unwrap();
        let expected = original.replace(
            pending_row,
            "| lint | skipped | 0 | CI refresh stopped after 24 hours |",
        );
        assert_eq!(f.patched_body(), expected);
        assert_eq!(f.row().summary_markdown.as_deref(), Some(expected.as_str()));
        assert!(!f.row().static_pending);
        assert_eq!(f.owner(), None);
        assert!(!f.calls().contains("check_name="));
        f.writes(1);
        let calls = f.calls();
        f.refresh().await.unwrap();
        assert_eq!(f.calls(), calls);
    }
}

#[tokio::test]
async fn static_resync_updates_and_expires_partial_or_refused_posts_on_a_new_head() {
    for status in [RunStatus::Partial, RunStatus::Refused] {
        let f = Fixture::new();
        let old_head = "c".repeat(40);
        post_summary(&f, "completed", &old_head, RunStatus::Completed, SUMMARY);
        f.refresh().await.unwrap();
        assert!(f.calls().is_empty(), "old summary must not be refreshed");
        assert!(f.row().static_pending);

        post_summary(&f, "new-post", &f.pr.head_sha, status, SUMMARY);
        assert_eq!(
            f.row().last_reviewed_sha.as_deref(),
            Some(old_head.as_str())
        );
        assert_eq!(f.row().summary_run_id.as_deref(), Some("new-post"));
        assert_eq!(
            f.row().summary_head_sha.as_deref(),
            Some(f.pr.head_sha.as_str())
        );
        f.write(
            "ci",
            r#"{"check_runs":[{"name":"lint","status":"queued"}]}"#,
        );
        f.refresh_at("2026-06-01T23:59:59.999Z", &mut |note| panic!("{note}"))
            .await
            .unwrap();
        let pending = f.apply_patch();
        assert!(pending.contains("check run not completed yet"));
        assert!(f.row().static_pending);

        f.refresh().await.unwrap();
        assert!(
            f.patched_body()
                .contains("CI refresh stopped after 24 hours")
        );
        assert!(!f.row().static_pending);
        assert_eq!(f.row().summary_run_id.as_deref(), Some("new-post"));
        assert_eq!(
            f.row().summary_head_sha.as_deref(),
            Some(f.pr.head_sha.as_str())
        );
        f.writes(2);
    }
}

#[tokio::test]
async fn static_resync_expires_ci_row_with_same_name_as_final_builtin() {
    let mut f = Fixture::new();
    f.ci_tool = "osv";
    let summary = SUMMARY.replace("| lint |", "| osv |").replace(
        "| builtin | skipped | 0 | retained check |",
        "| osv | ok | 0 | retained check |",
    );
    post_summary(&f, "posted", &f.pr.head_sha, RunStatus::Completed, &summary);

    f.refresh().await.unwrap();
    let expected = summary.replace(
        "| osv | pending | 0 |  |",
        "| osv | skipped | 0 | CI refresh stopped after 24 hours |",
    );
    assert_eq!(f.patched_body(), expected);
    assert_eq!(f.row().summary_markdown.as_deref(), Some(expected.as_str()));
    assert!(!f.row().static_pending);
    f.writes(1);
}

#[tokio::test]
async fn static_resync_accepts_already_landed_expiry_with_duplicate_tool_name() {
    let mut f = Fixture::new();
    f.ci_tool = "osv";
    let summary = SUMMARY.replace("| lint |", "| osv |").replace(
        "| builtin | skipped | 0 | retained check |",
        "| osv | ok | 0 | retained check |",
    );
    post_summary(&f, "posted", &f.pr.head_sha, RunStatus::Completed, &summary);
    let expired = summary.replace(
        "| osv | pending | 0 |  |",
        "| osv | skipped | 0 | CI refresh stopped after 24 hours |",
    );
    f.remote(&[comment(77, &expired, "revu[bot]")]);

    f.refresh().await.unwrap();

    assert_eq!(f.row().summary_markdown.as_deref(), Some(expired.as_str()));
    assert!(!f.row().static_pending);
    assert_eq!(f.calls().matches("pr view 1").count(), 1);
    f.writes(0);
}

#[tokio::test]
async fn static_resync_expiry_respects_the_comment_body_limit() {
    let pending = "| lint | pending | 0 | check run not created yet |";
    let skipped = "| lint | skipped | 0 | CI refresh stopped after 24 hours |";
    let template = SUMMARY.replace("| lint | pending | 0 |  |", pending);
    for (size, patch) in [(59_984, true), (59_990, false)] {
        let f = Fixture::new();
        let original = template.replace(
            "Keep this review text.",
            &format!(
                "Keep this review text.{}",
                "x".repeat(size - template.len())
            ),
        );
        post_summary(
            &f,
            "1234abcd-posted",
            &f.pr.head_sha,
            RunStatus::Completed,
            &original,
        );
        assert_eq!(original.len(), size);
        assert_eq!(original.matches(pending).count(), 2);
        let expired = original.replace(pending, skipped);
        assert_eq!(expired.len(), size + 16);

        let mut notes = Vec::new();
        f.head(&"c".repeat(40));
        let error = f.refresh_at(CUTOFF, &mut |_| {}).await.unwrap_err();
        let reason = if patch {
            "beforeWrite rejected"
        } else {
            "PR head moved"
        };
        assert!(error.to_string().contains(reason), "{size}: {error}");
        assert_eq!(f.calls().matches("pr view 1").count(), 1);
        assert!(f.row().static_pending);
        f.writes(0);
        f.head(&f.pr.head_sha);
        f.refresh_at(CUTOFF, &mut |note| notes.push(note.to_owned()))
            .await
            .unwrap();

        let expected = if patch {
            assert_eq!(f.patched_body(), expired);
            assert!(notes.is_empty());
            expired
        } else {
            assert!(notes.iter().any(|note| note.contains("body limit")));
            original
        };
        assert_eq!(f.row().summary_markdown.as_deref(), Some(expected.as_str()));
        assert!(!f.row().static_pending);
        assert_eq!(f.owner(), None);
        assert!(!f.calls().contains("check_name="));
        f.writes(usize::from(patch));
        let calls = f.calls();
        f.refresh().await.unwrap();
        assert_eq!(f.calls(), calls);
    }
}

#[tokio::test]
async fn static_resync_missing_id_run_or_valid_finish_keeps_polling() {
    for (id, run) in [
        (None, None),
        (Some("posted"), None),
        (Some("posted"), Some(("completed", Some("invalid")))),
        (Some("posted"), Some(("running", None))),
    ] {
        let f = Fixture::new();
        f.db()
            .connection()
            .execute("UPDATE prs SET summary_run_id = ?", [id])
            .unwrap();
        if let Some((status, finished)) = run {
            seed_run(&f, "posted", status, finished);
        }
        f.write(
            "ci",
            r#"{"check_runs":[{"name":"lint","status":"queued"}]}"#,
        );
        let mut notes = Vec::new();
        f.refresh_at(CUTOFF, &mut |note| notes.push(note.to_owned()))
            .await
            .unwrap();
        assert!(notes[0].contains("no posted run with a valid finish time"));
        assert!(f.calls().contains("check_name=lint"));
        assert!(!f.calls().contains("/annotations"));
        let body = f.patched_body();
        assert_eq!(
            body.matches("| lint | pending | 0 | check run not completed yet |")
                .count(),
            2
        );
        assert_eq!(f.row().summary_markdown.as_deref(), Some(body.as_str()));
        assert!(f.row().static_pending);
        f.writes(1);
    }
}

#[tokio::test]
async fn static_resync_retries_a_failed_check_request_that_initial_review_reports_failed() {
    let f = Fixture::new();
    post_summary(&f, "posted", &f.pr.head_sha, RunStatus::Completed, SUMMARY);
    f.write("ci-error", "");
    let tool = StaticToolConfig {
        name: "lint".into(),
        runner: StaticRunnerKind::Ci,
        source: Some(CiSource::Annotations),
        check: Some("lint".into()),
        cmd: None,
        image: None,
        artifact: None,
        format: None,
    };
    let input = ReviewInput {
        repo: REPO.into(),
        cwd: f.ctx.repo.to_string_lossy().into_owned(),
        mode: ReviewMode::Pr,
        pr: Some(1),
        base_sha: f.pr.base_sha.clone(),
        head_sha: f.pr.head_sha.clone(),
        hunks: vec![],
        changed_files: vec![],
        author_instructions: None,
        source_snapshot: None,
    };
    let rows = run_static_stage(
        &[tool],
        &input,
        StaticStageOptions {
            vcs: Some(&f.gh),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert_eq!(rows[0].status, StaticStatus::Failed);
    assert_eq!(
        rows[0].detail.as_deref(),
        Some("CI evidence request failed")
    );

    let now = "2026-06-01T12:00:00Z";
    f.refresh_at(now, &mut |note| panic!("{note}"))
        .await
        .unwrap();
    let pending = f.apply_patch();
    assert!(pending.contains("| lint | pending | 0 | CI evidence request failed |"));
    assert!(f.row().static_pending);
    fs::remove_file(f.ctx.repo.join("ci-error")).unwrap();
    f.refresh_at(now, &mut |note| panic!("{note}"))
        .await
        .unwrap();
    let completed = f.patched_body();
    assert!(completed.contains("| lint | ok | 0 |  |"));
    assert_eq!(
        f.row().summary_markdown.as_deref(),
        Some(completed.as_str())
    );
    assert!(!f.row().static_pending);
    f.writes(2);
}

#[tokio::test]
async fn static_resync_malformed_check_response_is_failed() {
    let f = Fixture::new();
    f.write("ci", "{");
    f.refresh().await.unwrap();
    assert!(
        f.patched_body()
            .contains("| lint | failed | 0 | gh malformed response: check runs |")
    );
    assert!(!f.row().static_pending);
    f.writes(1);
}

#[tokio::test]
async fn static_resync_artifact_pending_and_missing_match_the_initial_stage() {
    for (status, pending) in [
        (None, true),
        (Some("in_progress"), true),
        (Some("completed"), false),
    ] {
        let f = Fixture::new();
        let runs: Vec<_> = status
            .into_iter()
            .map(|status| json!({"id":5,"head_sha":f.pr.head_sha,"status":status}))
            .collect();
        f.write(
            "workflow",
            &json!([{"total_count":runs.len(),"workflow_runs":runs}]).to_string(),
        );
        f.refresh_source(CUTOFF, &mut |_| {}, CiSource::Artifact)
            .await
            .unwrap();
        let row = if pending {
            "| lint | pending | 0 | workflow or artifact listing not ready |"
        } else {
            "| lint | skipped | 0 | artifact missing from completed workflows |"
        };
        let body = f.patched_body();
        assert_eq!(body.matches(row).count(), 2);
        assert_eq!(f.row().static_pending, pending);
        assert_eq!(f.row().summary_markdown.as_deref(), Some(body.as_str()));
        assert_eq!(f.calls().contains("runs/5/artifacts"), !pending);
        assert!(!f.calls().contains("/zip"));
        f.writes(1);
    }
}

#[tokio::test]
async fn static_resync_expiry_without_rows_clears_only_the_flag_and_checks_head() {
    let f = Fixture::new();
    let original = "<!-- revu:summary -->\n\nNo CI rows.\n";
    post_summary(
        &f,
        "1234abcd-posted",
        &f.pr.head_sha,
        RunStatus::Completed,
        original,
    );
    f.head(&"c".repeat(40));
    assert!(
        f.refresh()
            .await
            .unwrap_err()
            .to_string()
            .contains("head moved")
    );
    assert!(f.row().static_pending);
    f.head(&f.pr.head_sha);
    f.refresh().await.unwrap();
    assert_eq!(f.row().summary_markdown.as_deref(), Some(original));
    assert!(!f.row().static_pending);
    assert!(!f.calls().contains("check_name="));
    f.writes(0);
}

fn comment(id: u64, body: &str, login: &str) -> Value {
    json!({"id":id,"body":body,"user":{"login":login}})
}

#[tokio::test]
async fn static_resync_oversized_refresh_keeps_the_body_and_updates_pending() {
    let now = "2026-06-01T23:59:59.999Z";
    let stored_row = "| lint | pending | 0 |  |";
    for (ci, updated_row, pending) in [
        (
            r#"{"check_runs":[{"id":5,"name":"lint","status":"completed","conclusion":"failure","output":{"annotations_count":0}}]}"#,
            "| lint | failed | 0 | check run failed or incomplete |",
            false,
        ),
        (
            r#"{"check_runs":[]}"#,
            "| lint | pending | 0 | check run not created yet |",
            true,
        ),
    ] {
        let f = Fixture::new();
        let original = SUMMARY.replace(
            "Keep this review text.",
            &format!(
                "Keep this review text.{}",
                "x".repeat(GITHUB_COMMENT_BODY_LIMIT - SUMMARY.len())
            ),
        );
        assert_eq!(original.len(), GITHUB_COMMENT_BODY_LIMIT);
        assert!(original.replace(stored_row, updated_row).len() > GITHUB_COMMENT_BODY_LIMIT);
        post_summary(
            &f,
            "1234abcd-posted",
            &f.pr.head_sha,
            RunStatus::Completed,
            &original,
        );
        f.write("ci", ci);

        let mut notes = Vec::new();
        f.refresh_at(now, &mut |note| notes.push(note.to_owned()))
            .await
            .unwrap();

        assert_eq!(notes.len(), 1);
        assert!(notes[0].contains("body limit"));
        assert_eq!(f.row().summary_markdown.as_deref(), Some(original.as_str()));
        assert_eq!(f.row().static_pending, pending);
        assert_eq!(f.calls().matches("pr view 1").count(), 1);
        assert_eq!(f.owner(), None);
        f.writes(0);

        f.refresh_at(now, &mut |_| {}).await.unwrap();
        assert_eq!(
            f.calls().matches("check_name=lint").count(),
            1 + usize::from(pending)
        );
        f.writes(0);
    }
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
        "summary_head_sha = 'other'",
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
