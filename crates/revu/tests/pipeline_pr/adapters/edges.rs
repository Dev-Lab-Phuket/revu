use super::*;

#[tokio::test]
async fn pipeline_pr_wrong_snapshot_revision_is_unavailable() {
    let fixture = Fixture::new();
    let (pinned, selected) = fixture.pinned();
    let config = parse_config(
        "[context]\nprovider = 'gitnexus'",
        Some(&fixture.ctx.home),
        &fixture.ctx.repo,
    )
    .unwrap();
    let cancel = CancellationToken::new();
    let mut options = PrSnapshotOptions {
        config: &config,
        env: &fixture.env,
        tmp: &fixture.tmp,
        cancel: &cancel,
        force: false,
        trivial: false,
        admission_refused: true,
    };
    assert!(matches!(
        pinned
            .prepare_context_snapshot(&selected.input, &options)
            .await
            .unwrap(),
        Some(SnapshotPreparation::NotApplicable(
            "graph-independent admission refusal"
        ))
    ));
    options.admission_refused = false;
    let mut missing_env = fixture.env.clone();
    missing_env.insert("PATH".into(), fixture.bin.as_os_str().to_owned());
    let missing = PrSnapshotOptions {
        env: &missing_env,
        ..options
    };
    assert!(matches!(
        pinned
            .prepare_context_snapshot(&selected.input, &missing)
            .await
            .unwrap(),
        Some(SnapshotPreparation::Unavailable(
            "snapshot installed Node/GitNexus unavailable"
        ))
    ));
    fixture.install_analyzer(true);
    let snapshot = pinned
        .prepare_context_snapshot(&selected.input, &options)
        .await
        .unwrap()
        .unwrap();
    assert!(matches!(
        snapshot,
        SnapshotPreparation::Unavailable("snapshot graph SHA missing or mismatched")
    ));
    let risk = pinned
        .context_risk(&selected, Some(&snapshot), &options)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(risk.report.status, Status::Unavailable);
    assert!(risk.report.entries.is_empty());
    assert_eq!(
        risk.report.notes.unwrap(),
        ["snapshot graph SHA missing or mismatched"]
    );
    pinned.prepared.cleanup(&fixture.git).unwrap();
    assert_eq!(fs::read_dir(&fixture.tmp).unwrap().count(), 0);
}

#[tokio::test]
async fn pipeline_pr_disabled_context_does_not_dispatch() {
    let fixture = Fixture::new();
    let (pinned, selected) = fixture.pinned();
    fixture.install_analyzer(true);
    let config = parse_config(
        "[context]\nprovider = 'git'",
        Some(&fixture.ctx.home),
        &fixture.ctx.repo,
    )
    .unwrap();
    let cancel = CancellationToken::new();
    let options = PrSnapshotOptions {
        config: &config,
        env: &fixture.env,
        tmp: &fixture.tmp,
        cancel: &cancel,
        force: false,
        trivial: false,
        admission_refused: false,
    };
    assert!(
        pinned
            .prepare_context_snapshot(&selected.input, &options)
            .await
            .unwrap()
            .is_none()
    );
    assert!(
        pinned
            .collect_linked_context(&selected.input, &[], false, &fixture.env, &cancel)
            .await
            .unwrap()
            .is_none()
    );
    pinned.prepared.cleanup(&fixture.git).unwrap();
    assert_eq!(fs::read_dir(&fixture.tmp).unwrap().count(), 0);
}
