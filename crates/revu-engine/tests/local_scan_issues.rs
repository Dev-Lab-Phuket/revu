use std::{
    cell::{Cell, RefCell},
    collections::BTreeMap,
};

use revu_core::scan::issues::scan_issue_marker;
use revu_engine::{
    scan::issues::{
        IssuePlan, IssueProvider, ReconciliationStatus, issue_title, managed_body,
        reconcile_scan_issues, replace_managed,
    },
    state::{
        StateDb,
        db::scan::{
            ScanFinding, ScanFindingRow, ScanFindingStatus, ScanIssueLink, ScanLocation,
            ScanWritePlan,
        },
    },
    vcs::{Issue, IssueInventory, IssuePatch, WriteOptions},
};

const REPO: &str = "owner/repo";
const HEAD: &str = "1111111111111111111111111111111111111111";
const NOW: &str = "2026-01-01T00:00:00.000Z";
const START: &str = "<!-- revu:managed:start -->";
const END: &str = "<!-- revu:managed:end -->";

fn finding(n: u64) -> ScanFinding {
    let location = ScanLocation {
        path: "file.rs".into(),
        blob: HEAD.into(),
        line: 1,
        end_line: None,
    };
    ScanFinding {
        fingerprint: format!("{n:040x}"),
        original: location.clone(),
        current: location,
        rule_id: None,
        source: "correctness".into(),
        kind: "bug".into(),
        severity: "high".into(),
        title: format!("Finding {n}"),
        body: "details".into(),
        suggestion: None,
        confidence: 0.9,
        verdict: "real".into(),
        owner: None,
        owner_source: "none".into(),
    }
}

fn row(finding: ScanFinding, status: ScanFindingStatus) -> ScanFindingRow {
    ScanFindingRow {
        id: finding.fingerprint.clone(),
        repo: REPO.into(),
        first_run_id: "first".into(),
        last_run_id: "last".into(),
        first_seen_head: HEAD.into(),
        last_seen_head: HEAD.into(),
        finding,
        status,
        issue: ScanIssueLink::default(),
        created_at: NOW.into(),
        updated_at: NOW.into(),
        fixed_at: None,
    }
}

fn issue(number: u64, title: &str, body: &str, state: &str) -> Issue {
    Issue {
        number,
        title: title.into(),
        body: body.into(),
        state: state.into(),
        state_reason: None,
        html_url: format!("https://github.com/{REPO}/issues/{number}"),
        updated_at: NOW.into(),
    }
}

fn marked(number: u64, finding: &ScanFinding, state: &str) -> Issue {
    let marker = scan_issue_marker(REPO, &finding.fingerprint).unwrap();
    issue(
        number,
        &issue_title(&finding.title),
        &format!("{marker}\n\n{}", managed_body(finding)),
        state,
    )
}

#[derive(Default)]
struct Recording {
    items: RefCell<BTreeMap<u64, Issue>>,
    calls: RefCell<Vec<(String, u64)>>,
    fail: Cell<Option<&'static str>>,
    incomplete: Cell<bool>,
    unavailable: Cell<bool>,
    after_create: RefCell<Option<Box<dyn FnOnce()>>>,
}

impl Recording {
    fn record(&self, repo: &str, operation: &str, number: u64) -> Result<(), &'static str> {
        assert_eq!(repo, REPO);
        self.calls.borrow_mut().push((operation.into(), number));
        if self.fail.get() == Some(operation) {
            self.fail.set(None);
            return Err("permission denied");
        }
        Ok(())
    }
}

impl IssueProvider for Recording {
    type Error = &'static str;
    fn can_reconcile(&self) -> bool {
        !self.unavailable.get()
    }
    async fn list(&self, repo: &str) -> Result<IssueInventory, Self::Error> {
        self.record(repo, "list", 0)?;
        Ok(IssueInventory {
            issues: self
                .items
                .borrow()
                .values()
                .map(|i| issue(i.number, &i.title, &i.body, &i.state))
                .collect(),
            complete: !self.incomplete.get(),
        })
    }
    async fn create(
        &self,
        repo: &str,
        title: &str,
        body: &str,
        _: WriteOptions<'_>,
    ) -> Result<Issue, Self::Error> {
        let number = self.items.borrow().keys().next_back().copied().unwrap_or(0) + 1;
        self.record(repo, "create", number)?;
        self.items
            .borrow_mut()
            .insert(number, issue(number, title, body, "open"));
        if let Some(after_create) = self.after_create.borrow_mut().take() {
            after_create();
        }
        Ok(issue(number, title, body, "open"))
    }
    async fn update(
        &self,
        repo: &str,
        number: u64,
        patch: IssuePatch<'_>,
        _: WriteOptions<'_>,
    ) -> Result<Issue, Self::Error> {
        self.record(
            repo,
            if patch.state.is_some() {
                "close"
            } else {
                "update"
            },
            number,
        )?;
        let mut items = self.items.borrow_mut();
        let old = items.get_mut(&number).unwrap();
        if let Some(title) = patch.title {
            old.title = title.into();
        }
        if let Some(body) = patch.body {
            old.body = body.into();
        }
        if let Some(state) = patch.state {
            assert_eq!(patch.state_reason, Some("completed"));
            old.state = state.into();
        }
        Ok(issue(number, &old.title, &old.body, &old.state))
    }
}

#[test]
fn local_scan_issue_managed_rendering_preserves_human_text_and_exact_marker() {
    let mut finding = finding(1);
    finding.title = "\t#Title\x7f & `code`".into();
    assert_eq!(issue_title(&finding.title), "\\#Title \\& \\`code\\`");
    assert_eq!(issue_title(&"🦀".repeat(100)).len(), 240);
    let marker = scan_issue_marker(REPO, &finding.fingerprint).unwrap();
    let old = format!("human before\n{marker}\n{START}old{END}\nhuman after");
    let updated = replace_managed(&old, &managed_body(&finding), &marker).unwrap();
    assert!(updated.starts_with(&format!("human before\n{marker}\n{START}")));
    assert!(updated.ends_with(&format!("{END}\nhuman after")));
    for invalid in [
        format!("{marker} no delimiters"),
        format!("{marker}{END}text{START}"),
        format!("{marker}{START}{START}{END}"),
    ] {
        assert!(replace_managed(&invalid, &managed_body(&finding), &marker).is_none());
    }
    finding.body = format!("{marker}{}", "🦀".repeat(20_000));
    let rendered = replace_managed(&old, &managed_body(&finding), &marker).unwrap();
    assert!(rendered.len() <= 60_000);
    assert_eq!(rendered.matches(&marker).count(), 1);
    assert_eq!(rendered.matches(START).count(), 1);
    assert_eq!(rendered.matches(END).count(), 1);
    assert!(rendered.contains("[revu: body truncated]"));
}

#[tokio::test]
async fn local_scan_managed_issues() {
    let provider = Recording::default();
    let mut active = row(finding(1), ScanFindingStatus::Open);
    active.finding.title = "Changed".into();
    active.issue.number = Some(3);
    let mut fixed = row(finding(2), ScanFindingStatus::Fixed);
    fixed.issue.number = Some(5);
    let mut previous = finding(1);
    previous.title = "Old".into();
    for item in [
        marked(1, &previous, "open"),
        marked(3, &previous, "open"),
        issue(4, "human", "unrelated", "open"),
        marked(5, &fixed.finding, "open"),
        marked(6, &fixed.finding, "open"),
    ] {
        provider.items.borrow_mut().insert(item.number, item);
    }
    fn plan<'a>(active: &'a [ScanFindingRow], fixed: &'a [ScanFindingRow]) -> IssuePlan<'a> {
        IssuePlan {
            repo: REPO,
            active,
            fixed,
            close_resolved: true,
        }
    }
    let result = reconcile_scan_issues(
        plan(std::slice::from_ref(&active), std::slice::from_ref(&fixed)),
        &provider,
        WriteOptions::default(),
        || true,
        |_, _| Ok::<_, &str>(true),
    )
    .await;
    assert_eq!(result.updated, [3]);
    assert!(result.closed.is_empty());
    assert_eq!(result.diagnostics.len(), 2);
    assert_eq!(provider.items.borrow()[&4].title, "human");
    active.issue.number = Some(4);
    let result = reconcile_scan_issues(
        plan(std::slice::from_ref(&active), &[]),
        &provider,
        WriteOptions::default(),
        || true,
        |_, _| Ok::<_, &str>(true),
    )
    .await;
    assert!(result.updated.is_empty());
    assert!(result.created.is_empty());
    provider.calls.borrow_mut().clear();
    let steps = Cell::new(0);
    let result = reconcile_scan_issues(
        plan(&[row(finding(9), ScanFindingStatus::Open), active], &[]),
        &provider,
        WriteOptions::default(),
        || {
            steps.set(steps.get() + 1);
            steps.get() == 1
        },
        |_, _| Ok::<_, &str>(true),
    )
    .await;
    assert_eq!(result.status, ReconciliationStatus::Skipped);
    assert_eq!(*provider.calls.borrow(), [("list".into(), 0)]);
}

#[tokio::test]
async fn local_scan_issue_reconciliation_skips_incomplete_inventory_and_recovers_failed_linkage() {
    let provider = Recording::default();
    let active = [
        row(finding(1), ScanFindingStatus::Open),
        row(finding(2), ScanFindingStatus::Open),
    ];
    let plan = || IssuePlan {
        repo: REPO,
        active: &active,
        fixed: &[],
        close_resolved: false,
    };
    provider.unavailable.set(true);
    let result = reconcile_scan_issues(
        plan(),
        &provider,
        WriteOptions::default(),
        || true,
        |_, _| Ok::<_, &str>(true),
    )
    .await;
    assert_eq!(result.diagnostics, ["issue capability unavailable"]);
    assert!(provider.calls.borrow().is_empty());
    provider.unavailable.set(false);
    provider.incomplete.set(true);
    let result = reconcile_scan_issues(
        plan(),
        &provider,
        WriteOptions::default(),
        || true,
        |_, _| Ok::<_, &str>(true),
    )
    .await;
    assert_eq!(result.diagnostics, ["issue listing incomplete"]);
    assert!(provider.items.borrow().is_empty());
    provider.incomplete.set(false);
    provider.fail.set(Some("create"));
    let result = reconcile_scan_issues(
        plan(),
        &provider,
        WriteOptions::default(),
        || true,
        |_, _| Err::<bool, _>("disk write failed"),
    )
    .await;
    assert_eq!(result.created, [1]);
    let oracle: serde_json::Value = serde_json::from_str(include_str!(
        "../../revu/tests/golden/local_scan/diagnostics.json"
    ))
    .unwrap();
    let (_, operation, message) = &result.errors[0];
    assert_eq!(
        format!("{operation}: {message}"),
        oracle["issue_create_failure"]["diagnostic"]
            .as_str()
            .unwrap()
    );
    assert_eq!(
        result.errors.iter().map(|e| e.1).collect::<Vec<_>>(),
        ["create", "persist"]
    );
    let mut linked = Vec::new();
    let result = reconcile_scan_issues(
        plan(),
        &provider,
        WriteOptions::default(),
        || true,
        |fp, link| {
            linked.push((fp.to_owned(), link.number));
            Ok::<_, &str>(true)
        },
    )
    .await;
    assert_eq!(result.created, [2]);
    assert!(result.updated.is_empty());
    assert_eq!(linked, [(active[0].finding.fingerprint.clone(), Some(2))]);
    provider.items.borrow_mut().get_mut(&1).unwrap().state = "closed".into();
    let closed = [active[1].clone()];
    let mut closed = closed;
    closed[0].issue.number = Some(1);
    let result = reconcile_scan_issues(
        IssuePlan {
            active: &closed,
            ..plan()
        },
        &provider,
        WriteOptions::default(),
        || true,
        |_, _| Ok::<_, &str>(true),
    )
    .await;
    assert_eq!(result.created, [3]);
    assert_eq!(provider.items.borrow()[&1].state, "closed");
}

#[tokio::test]
async fn local_scan_issue_cap_and_fixed_backlog_drain_in_fingerprint_order() {
    let provider = Recording::default();
    let state = StateDb::open(":memory:").unwrap();
    assert!(
        state
            .acquire_scan_lease(REPO, "owner", HEAD, NOW, 1000)
            .unwrap()
    );
    let findings: Vec<_> = (1..=103).rev().map(finding).collect();
    let active: Vec<_> = findings
        .iter()
        .cloned()
        .map(|f| row(f, ScanFindingStatus::Open))
        .collect();
    let apply = |fixed: &[String], upserts: &[ScanFinding]| {
        state
            .apply_scan_write_plan(&ScanWritePlan {
                repo: REPO,
                owner: "owner",
                head: HEAD,
                now: NOW,
                run_id: "test",
                fixed,
                upserts,
            })
            .unwrap()
    };
    apply(&[], &findings);
    let link =
        |fp: &str, item: &ScanIssueLink| state.update_scan_finding_issue(REPO, fp, item, NOW);
    let result = reconcile_scan_issues(
        IssuePlan {
            repo: REPO,
            active: &active,
            fixed: &[],
            close_resolved: true,
        },
        &provider,
        WriteOptions::default(),
        || true,
        link,
    )
    .await;
    assert_eq!(result.diagnostics, ["findings capped"]);
    for (n, item) in provider.items.borrow().iter() {
        assert!(
            item.body
                .contains(&scan_issue_marker(REPO, &finding(*n).fingerprint).unwrap())
        );
    }
    assert_eq!(result.created, (1..=100).collect::<Vec<_>>());
    for n in 101..=103 {
        let item = marked(n, &finding(n), "open");
        link(
            &finding(n).fingerprint,
            &ScanIssueLink {
                number: Some(n as i64),
                url: Some(item.html_url.clone()),
                state: Some(item.state.clone()),
            },
        )
        .unwrap();
        provider.items.borrow_mut().insert(n, item);
    }
    let fingerprints: Vec<_> = findings.into_iter().map(|f| f.fingerprint).collect();
    apply(&fingerprints, &[]);
    for n in 1..=100 {
        provider.items.borrow_mut().get_mut(&n).unwrap().state = "closed".into();
    }
    for (attempt, expected) in [vec![], (101..=103).collect(), vec![]]
        .into_iter()
        .enumerate()
    {
        provider.calls.borrow_mut().clear();
        let fixed = state
            .list_fixed_scan_findings_with_open_issues(REPO, 100)
            .unwrap();
        let result = reconcile_scan_issues(
            IssuePlan {
                repo: REPO,
                active: &[],
                fixed: &fixed,
                close_resolved: true,
            },
            &provider,
            WriteOptions::default(),
            || true,
            link,
        )
        .await;
        assert_eq!(result.closed, expected);
        if attempt == 2 {
            assert!(provider.calls.borrow().is_empty());
        }
    }
}

#[tokio::test]
async fn local_scan_lease_takeover_after_successful_create_does_not_save_link() {
    let provider = Recording::default();
    let owned = std::rc::Rc::new(Cell::new(true));
    let owned_after_create = owned.clone();
    *provider.after_create.borrow_mut() = Some(Box::new(move || owned_after_create.set(false)));
    let result = reconcile_scan_issues(
        IssuePlan {
            repo: REPO,
            active: &[row(finding(1), ScanFindingStatus::Open)],
            fixed: &[],
            close_resolved: true,
        },
        &provider,
        WriteOptions::default(),
        || owned.get(),
        |_, _| -> Result<bool, &str> { panic!("stale lease saved issue link") },
    )
    .await;
    assert_eq!(result.status, ReconciliationStatus::Skipped);
    assert_eq!(
        *provider.calls.borrow(),
        [("list".into(), 0), ("create".into(), 1)]
    );
    assert!(provider.items.borrow().contains_key(&1));
}

#[tokio::test]
async fn local_scan_gh_adapter_fences_writes_after_app_token_wait() {
    use revu_engine::vcs::{Cancellation, Gh, GhError, Operation, TokenSource};
    use std::sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    };
    use tokio::sync::Notify;

    #[derive(Default)]
    struct PendingToken {
        started: Notify,
        ready: Notify,
    }
    impl TokenSource for PendingToken {
        fn token<'a>(&'a self, _: &'a str) -> Operation<'a, String> {
            Box::pin(async {
                self.started.notify_one();
                self.ready.notified().await;
                Ok("fixture-token".into())
            })
        }
    }
    // A child would exit successfully with malformed output; neither case may spawn it.
    for cancel_write in [false, true] {
        let source = Arc::new(PendingToken::default());
        let gh = Gh::new("/usr/bin/true", &Default::default())
            .app(source.clone(), Some(REPO))
            .unwrap();
        let cancel = Cancellation::default();
        let lease_owned = AtomicBool::new(true);
        let fence = || -> Operation<'_, ()> {
            Box::pin(async {
                if lease_owned.load(Ordering::SeqCst) {
                    Ok(())
                } else {
                    Err(GhError::Failed("lost lease"))
                }
            })
        };
        let (result, ()) = tokio::time::timeout(std::time::Duration::from_secs(3), async {
            tokio::join!(
                IssueProvider::update(
                    &gh,
                    REPO,
                    1,
                    IssuePatch {
                        state: Some("closed"),
                        state_reason: Some("completed"),
                        ..Default::default()
                    },
                    WriteOptions {
                        cancellation: Some(&cancel),
                        before_write: Some(&fence)
                    }
                ),
                async {
                    source.started.notified().await;
                    if cancel_write {
                        cancel.cancel();
                    } else {
                        lease_owned.store(false, Ordering::SeqCst);
                    }
                    source.ready.notify_one();
                }
            )
        })
        .await
        .expect("App write did not reach authentication");
        assert!(result.unwrap_err().not_dispatched());
    }
}

#[tokio::test]
async fn local_scan_marker_and_managed_section_do_not_authorize_unlinked_issues() {
    let provider = Recording::default();
    let active = row(finding(1), ScanFindingStatus::Open);
    let unlinked = row(finding(2), ScanFindingStatus::Fixed);
    let mut fixed = row(finding(3), ScanFindingStatus::Fixed);
    fixed.issue.number = Some(15);
    for (number, row) in [(11, &active), (12, &unlinked), (13, &fixed)] {
        provider
            .items
            .borrow_mut()
            .insert(number, marked(number, &row.finding, "open"));
    }
    let result = reconcile_scan_issues(
        IssuePlan {
            repo: REPO,
            active: &[active],
            fixed: &[unlinked, fixed],
            close_resolved: true,
        },
        &provider,
        WriteOptions::default(),
        || true,
        |_, _| -> Result<bool, &str> { panic!("unlinked issue was adopted") },
    )
    .await;
    assert!(result.closed.is_empty());
    assert!(result.updated.is_empty());
    assert_eq!(*provider.calls.borrow(), [("list".into(), 0)]);
}
