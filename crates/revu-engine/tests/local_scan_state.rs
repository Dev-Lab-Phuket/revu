use revu_engine::{
    scan::lease::{LeaseError, LeaseHandoff, ScanLease},
    state::{
        StateDb,
        db::scan::{ScanFinding, ScanFindingStatus, ScanIssueLink, ScanLocation, ScanWritePlan},
    },
};

const HEAD: &str = "1111111111111111111111111111111111111111";
const NEXT: &str = "2222222222222222222222222222222222222222";
const FP: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const NOW: &str = "2026-01-01T00:00:00.000Z";
const FRESH: &str = "2026-01-01T00:00:00.750Z";
const BEFORE_EXPIRY: &str = "2026-01-01T00:00:01.749Z";
const EXPIRED: &str = "2026-01-01T00:00:01.750Z";

fn finding(path: &str) -> ScanFinding {
    let location = ScanLocation {
        path: path.into(),
        blob: HEAD.into(),
        line: 3,
        end_line: None,
    };
    ScanFinding {
        fingerprint: FP.into(),
        original: location.clone(),
        current: location,
        rule_id: None,
        source: "correctness".into(),
        kind: "bug".into(),
        severity: "high".into(),
        title: "Test title".into(),
        body: "Test body".into(),
        suggestion: None,
        confidence: 0.9,
        verdict: "real".into(),
        owner: None,
        owner_source: "none".into(),
    }
}

#[test]
fn local_scan_lease_contention_renewal_expiry_ownership_and_repo_isolation() {
    let tmp = tempfile::tempdir().unwrap();
    let path = tmp.path().join("state.db");
    let first = StateDb::open(&path).unwrap();
    let second = StateDb::open(&path).unwrap();
    assert!(
        first
            .acquire_scan_lease("Owner/Repo", "first", HEAD, NOW, 1_000)
            .unwrap()
    );
    assert!(
        !second
            .acquire_scan_lease("owner/repo", "second", NEXT, FRESH, 1_000)
            .unwrap()
    );
    assert!(
        second
            .acquire_scan_lease("owner/other", "second", HEAD, FRESH, 1_000)
            .unwrap()
    );
    assert!(
        first
            .renew_scan_lease("owner/repo", "first", HEAD, FRESH)
            .unwrap()
    );
    assert!(
        !second
            .acquire_scan_lease("owner/repo", "second", NEXT, BEFORE_EXPIRY, 1_000)
            .unwrap()
    );
    assert!(
        !second
            .release_scan_lease("owner/repo", "second", HEAD)
            .unwrap()
    );
    assert!(
        second
            .acquire_scan_lease("owner/repo", "second", NEXT, EXPIRED, 1_000)
            .unwrap()
    );
    assert!(
        !first
            .renew_scan_lease("owner/repo", "first", HEAD, EXPIRED)
            .unwrap()
    );
    assert!(
        !first
            .release_scan_lease("owner/repo", "first", HEAD)
            .unwrap()
    );
    assert!(second.has_scan_lease("owner/repo", "second", NEXT).unwrap());
    assert!(
        second
            .release_scan_lease("owner/repo", "second", NEXT)
            .unwrap()
    );
    assert!(
        second
            .has_scan_lease("owner/other", "second", HEAD)
            .unwrap()
    );
}

#[test]
fn local_scan_lease_handoff_checks_repository_and_head_and_never_releases_caller_lease() {
    let state = StateDb::open(":memory:").unwrap();
    let quiet = |_: &str| {};
    assert!(
        state
            .acquire_scan_lease("owner/repo", "caller", HEAD, NOW, 1_000)
            .unwrap()
    );
    for (repo, head) in [("owner/wrong", HEAD), ("owner/repo", NEXT)] {
        assert!(matches!(
            ScanLease::begin(
                &state,
                "owner/repo",
                HEAD,
                NOW,
                Some(LeaseHandoff {
                    repo,
                    owner: "caller",
                    head
                }),
                &quiet
            ),
            Err(LeaseError::Mismatch)
        ));
    }
    assert!(matches!(
        ScanLease::begin(&state, "owner/repo", HEAD, NOW, None, &quiet),
        Err(LeaseError::Contended)
    ));
    let handed = ScanLease::begin(
        &state,
        "owner/repo",
        HEAD,
        NOW,
        Some(LeaseHandoff {
            repo: "owner/repo",
            owner: "caller",
            head: HEAD,
        }),
        &quiet,
    )
    .unwrap();
    assert_eq!(handed.owner(), "caller");
    drop(handed);
    assert!(state.has_scan_lease("owner/repo", "caller", HEAD).unwrap());
    assert!(
        state
            .release_scan_lease("owner/repo", "caller", HEAD)
            .unwrap()
    );
    let owned = ScanLease::begin(&state, "owner/repo", HEAD, NOW, None, &quiet).unwrap();
    let owner = owned.owner().to_owned();
    drop(owned);
    assert!(!state.has_scan_lease("owner/repo", &owner, HEAD).unwrap());
}

#[test]
fn local_scan_existing_migration_restores_scan_api_without_bump() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("state.db");
    let db = StateDb::open(&path).unwrap();
    db.connection()
        .execute_batch("DROP TABLE scan_findings; DROP TABLE scan_leases; PRAGMA user_version = 27")
        .unwrap();
    drop(db);
    let db = StateDb::open(&path).unwrap();
    let version: i64 = db
        .connection()
        .pragma_query_value(None, "user_version", |row| row.get(0))
        .unwrap();
    assert_eq!(version, 32);
    assert!(
        db.acquire_scan_lease("owner/repo", "first", HEAD, NOW, 1000)
            .unwrap()
    );
    assert!(
        db.list_scan_findings("owner/repo", None)
            .unwrap()
            .is_empty()
    );
}

#[test]
fn local_scan_lease_and_repo_isolation() {
    let tmp = tempfile::tempdir().unwrap();
    let path = tmp.path().join("state.db");
    drop(StateDb::open(&path).unwrap());
    let state = StateDb::open(&path).unwrap();
    let version: i64 = state
        .connection()
        .pragma_query_value(None, "user_version", |r| r.get(0))
        .unwrap();
    assert_eq!(version, 32);
    let plan = |repo: &str, owner: &str, fixed: &[String], upserts: &[ScanFinding]| {
        state.apply_scan_write_plan(&ScanWritePlan {
            repo,
            owner,
            head: HEAD,
            run_id: "run",
            now: NOW,
            fixed,
            upserts,
        })
    };
    assert!(
        state
            .acquire_scan_lease("o/left", "lease", HEAD, NOW, 1000)
            .unwrap()
    );
    assert!(
        state
            .acquire_scan_lease("o/right", "right", HEAD, NOW, 1000)
            .unwrap()
    );
    let original = finding("old.rs");
    assert_eq!(
        plan("o/left", "lease", &[], std::slice::from_ref(&original))
            .unwrap()
            .upserted,
        1
    );
    let first = state.get_scan_finding("o/left", FP).unwrap().unwrap();
    assert!(state.get_scan_finding("o/right", FP).unwrap().is_none());
    assert!(
        !state
            .update_scan_finding_issue("o/right", FP, &ScanIssueLink::default(), NOW)
            .unwrap()
    );
    let other = finding("other.rs");
    plan("o/right", "right", &[], &[other]).unwrap();
    let fixed = [FP.to_owned()];
    assert!(plan("o/left", "old-owner", &fixed, &[]).is_err());
    let invalid = ScanFinding {
        title: String::new(),
        ..original.clone()
    };
    assert!(plan("o/left", "lease", &fixed, &[invalid]).is_err());
    assert_eq!(
        state.get_scan_finding("o/left", FP).unwrap(),
        Some(first.clone())
    );
    assert_eq!(plan("o/left", "lease", &fixed, &[]).unwrap().fixed, 1);
    assert_eq!(
        state
            .get_scan_finding("o/left", FP)
            .unwrap()
            .unwrap()
            .status,
        ScanFindingStatus::Fixed
    );
    let moved = ScanFinding {
        current: finding("new.rs").current,
        ..original
    };
    plan("o/left", "lease", &[], &[moved]).unwrap();
    let reopened = state.get_scan_finding("o/left", FP).unwrap().unwrap();
    assert_eq!(reopened.id, first.id);
    assert_eq!(reopened.finding.original, first.finding.original);
    assert_eq!(reopened.finding.current.path, "new.rs");
    assert_eq!(reopened.status, ScanFindingStatus::Open);
    assert_eq!(reopened.fixed_at, None);
    assert_eq!(state.list_scan_findings("o/left", None).unwrap().len(), 1);
    assert_eq!(
        state
            .get_scan_finding("o/right", FP)
            .unwrap()
            .unwrap()
            .finding
            .current
            .path,
        "other.rs"
    );
}
