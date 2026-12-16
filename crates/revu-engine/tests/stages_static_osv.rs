use std::{
    cell::RefCell,
    collections::VecDeque,
    fs,
    path::Path,
    rc::Rc,
    sync::atomic::{AtomicUsize, Ordering},
};

use revu_core::types::{ReviewInput, ReviewMode, StaticStatus};
use revu_engine::stages::r#static::{
    StaticStageOptions,
    osv::{OsvBody, OsvFuture, OsvRequest, OsvResponse, OsvTransport, run_osv_lockfile_check},
    run_static_stage,
};
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;

struct Body {
    chunks: VecDeque<Vec<u8>>,
    drops: Rc<AtomicUsize>,
    stall: bool,
}
impl Drop for Body {
    fn drop(&mut self) {
        self.drops.fetch_add(1, Ordering::Relaxed);
    }
}
impl OsvBody for Body {
    fn next_chunk(&mut self) -> OsvFuture<'_, Option<Vec<u8>>> {
        Box::pin(async move {
            if self.stall {
                std::future::pending().await
            } else {
                Ok(self.chunks.pop_front())
            }
        })
    }
}

#[derive(Default)]
struct Osv {
    requests: RefCell<Vec<(String, Option<Value>)>>,
    responses: RefCell<VecDeque<(u16, Vec<u8>, bool)>>,
    drops: Rc<AtomicUsize>,
}
impl Osv {
    fn new(responses: impl IntoIterator<Item = (u16, Vec<u8>, bool)>) -> Self {
        Self {
            responses: RefCell::new(responses.into_iter().collect()),
            ..Self::default()
        }
    }
}
impl OsvTransport for Osv {
    fn request<'a>(&'a self, request: OsvRequest<'a>) -> OsvFuture<'a, OsvResponse> {
        Box::pin(async move {
            self.requests
                .borrow_mut()
                .push((request.url.into(), request.json_body));
            let (status, bytes, stall) = self
                .responses
                .borrow_mut()
                .pop_front()
                .expect("unexpected OSV call");
            Ok(OsvResponse {
                status,
                redirected: false,
                body: Box::new(Body {
                    chunks: [bytes].into(),
                    drops: self.drops.clone(),
                    stall,
                }),
            })
        })
    }
}
fn response(value: Value) -> (u16, Vec<u8>, bool) {
    (200, serde_json::to_vec(&value).unwrap(), false)
}
fn input(root: &Path, files: &[&str]) -> ReviewInput {
    ReviewInput {
        repo: "fixture/revu".into(),
        cwd: root.to_str().unwrap().into(),
        mode: ReviewMode::Pr,
        pr: Some(1),
        base_sha: "b".repeat(40),
        head_sha: "a".repeat(40),
        hunks: vec![],
        changed_files: files.iter().map(|s| s.to_string()).collect(),
        author_instructions: None,
        source_snapshot: None,
    }
}
const LOCK: &str = r#"{
  "lockfileVersion": 3,
  "packages": {
    "": { "name": "fixture" },
    "node_modules/chosen": {
      "version": "1.2.3",
      "resolved": "https://registry.npmjs.org/chosen/-/chosen-1.2.3.tgz"
    },
    "node_modules/other": {
      "version": "3.2.1",
      "resolved": "https://registry.npmjs.org/other/-/other-3.2.1.tgz"
    }
  }
}
"#;

#[tokio::test]
async fn stages_static_osv_selected_packages_request_locations_and_partial_details() {
    let root = tempfile::tempdir().unwrap();
    fs::write(root.path().join("package-lock.json"), LOCK).unwrap();
    let raw = input(root.path(), &["package-lock.json"]);
    let filtered = input(root.path(), &[]);
    let fixture: Value =
        serde_json::from_str(include_str!("../../../parity/stages/static/osv.json")).unwrap();
    for partial in [false, true] {
        let osv = Osv::new(if partial {
            vec![
                response(json!({"results":[{"vulns":[{"id":"OSV-1"},{"id":"OSV-2"}]}]})),
                response(json!({"id":"OSV-1"})),
                response(json!({"id":"not-the-requested-id"})),
            ]
        } else {
            vec![
                response(json!({"results":[{"vulns":[{"id":"OSV-1"}]}]})),
                response(json!({"id":"OSV-1"})),
            ]
        });
        let rows = run_static_stage(
            &[],
            &filtered,
            StaticStageOptions {
                builtin_input: Some(&raw),
                osv_packages: &["chosen".into()],
                osv_transport: Some(&osv),
                ..StaticStageOptions::default()
            },
        )
        .await
        .unwrap();
        let result = &rows[2];
        assert_eq!(
            result.status,
            if partial {
                StaticStatus::Failed
            } else {
                StaticStatus::Ok
            }
        );
        assert_eq!(
            result.detail.as_deref(),
            Some(if partial {
                "incomplete OSV response"
            } else {
                "1 coverage exclusions"
            })
        );
        assert_eq!(result.findings.len(), 1);
        let mut finding = serde_json::to_value(&result.findings[0]).unwrap();
        finding.as_object_mut().unwrap().remove("id");
        assert_eq!(finding, fixture["finding"]);
        let calls = osv.requests.borrow();
        assert_eq!(calls.len(), if partial { 3 } else { 2 });
        assert_eq!(calls[0].0, "https://api.osv.dev/v1/querybatch");
        assert_eq!(calls[0].1.as_ref(), Some(&fixture["query"]));
        assert_eq!(
            calls[1],
            ("https://api.osv.dev/v1/vulns/OSV-1".into(), None)
        );
        assert_eq!(osv.drops.load(Ordering::Relaxed), calls.len());
    }
}

#[tokio::test]
async fn stages_static_osv_disabled_deleted_unsupported_and_unsafe_lockfiles_do_not_send() {
    let root = tempfile::tempdir().unwrap();
    let lock = root.path().join("package-lock.json");
    fs::write(&lock, LOCK).unwrap();
    let osv = Osv::default();
    let cancel = CancellationToken::new();
    let changed = input(root.path(), &["package-lock.json"]);
    let allow = ["chosen".into()];
    assert_eq!(
        run_osv_lockfile_check(&changed, &[], Some(&osv), &cancel)
            .await
            .detail
            .as_deref(),
        Some("disabled")
    );
    fs::remove_file(&lock).unwrap();
    assert_eq!(
        run_osv_lockfile_check(&changed, &allow, Some(&osv), &cancel)
            .await
            .detail
            .as_deref(),
        Some("no applicable allowlisted packages")
    );
    fs::write(&lock, r#"{"lockfileVersion":1}"#).unwrap();
    assert_eq!(
        run_osv_lockfile_check(&changed, &allow, Some(&osv), &cancel)
            .await
            .detail
            .as_deref(),
        Some("1 coverage exclusions")
    );
    fs::write(&lock, r#"{"lockfileVersion":4}"#).unwrap();
    assert_eq!(
        run_osv_lockfile_check(&changed, &allow, Some(&osv), &cancel)
            .await
            .detail
            .as_deref(),
        Some("incomplete lockfile coverage")
    );
    fs::write(
        &lock,
        r#"{"lockfileVersion":3,"packages":{"node_modules/chosen":true}}"#,
    )
    .unwrap();
    assert_eq!(
        run_osv_lockfile_check(&changed, &allow, Some(&osv), &cancel)
            .await
            .status,
        StaticStatus::Failed
    );
    fs::write(&lock, r#"{"lockfileVersion":3,"packages":{"node_modules/chosen":{"name":"not-chosen","version":"1.2.3"}}}"#).unwrap();
    assert_eq!(
        run_osv_lockfile_check(&changed, &allow, Some(&osv), &cancel)
            .await
            .status,
        StaticStatus::Failed
    );
    let unsafe_path = input(root.path(), &["../package-lock.json"]);
    assert_eq!(
        run_osv_lockfile_check(&unsafe_path, &allow, Some(&osv), &cancel)
            .await
            .status,
        StaticStatus::Failed
    );
    assert!(osv.requests.borrow().is_empty());
}

#[tokio::test(start_paused = true)]
async fn stages_static_osv_deadline_status_body_limits_and_release() {
    let root = tempfile::tempdir().unwrap();
    fs::write(root.path().join("package-lock.json"), LOCK).unwrap();
    let changed = input(root.path(), &["package-lock.json"]);
    let allow = ["chosen".into()];
    let batch = || response(json!({"results":[{"vulns":[{"id":"OSV-1"}]}]}));
    for (responses, count) in [
        (vec![(200, vec![], true)], 1),
        (vec![(429, vec![], false)], 1),
        (vec![(200, vec![b'x'; 1024 * 1024 + 1], false)], 1),
        (vec![batch(), (200, vec![b'x'; 256 * 1024 + 1], false)], 2),
        (
            vec![
                batch(),
                response(json!({"id":"OSV-1","withdrawn": "not a date"})),
            ],
            2,
        ),
    ] {
        let osv = Osv::new(responses);
        let row =
            run_osv_lockfile_check(&changed, &allow, Some(&osv), &CancellationToken::new()).await;
        assert_eq!(row.status, StaticStatus::Failed);
        assert_eq!(row.detail.as_deref(), Some("incomplete OSV response"));
        assert!(row.findings.is_empty());
        assert_eq!(osv.requests.borrow().len(), count);
        assert_eq!(osv.drops.load(Ordering::Relaxed), count);
    }
}
