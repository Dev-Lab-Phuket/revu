use std::{
    collections::HashSet,
    fs,
    io::{Read, Write},
    net::TcpListener,
    os::unix::fs::symlink,
    sync::mpsc,
    time::{Duration, SystemTime},
};

use revu_engine::{
    output::documentation::{
        DocumentationAssessment, DocumentationCandidateKind, DocumentationCandidateRecord,
        DocumentationClaimRecord, DocumentationDisposition, DocumentationInventoryResult,
        DocumentationOutputScope, DocumentationSpan, documentation_candidate_digest,
        documentation_claim_id, documentation_output, documentation_receipt_digest,
        inventory_group_id, qualify_documentation,
    },
    stages::documentation::{
        Context7Options, DOCUMENTATION_BODY_MAX_BYTES, DOCUMENTATION_EVIDENCE_MAX_BYTES,
        DocumentationProvider, InventoryStatus, LookupStatus, PACKAGE_LOCK_MAX_BYTES,
        collect_public_packages, probe_context7, retrieve_documentation,
    },
};
use serde_json::{Value, json};

use super::{EXTENDED, Sandbox, Server, TS, data, finding, runtime};

const KEY: &str = "standalone-fixture-key";
const TIMEOUT: Duration = Duration::from_secs(2);
const LIB: &str = "{\"results\":[{\"id\":\"/npm/react\",\"title\":\"React\",\"state\":\"finalized\",\"versions\":[\"19.0.0\"]}]}";
const REPLY: &str = "{\"infoSnippets\":[{\"pageId\":\"https://context7.com/react\",\"content\":\"Read https://secret.example/path then token=hidden and standalone-fixture-key\"},{\"pageId\":\"https://unapproved.example/x\",\"content\":\"unusable\"}]}";

fn clock() -> SystemTime {
    SystemTime::UNIX_EPOCH + Duration::from_millis(1_767_323_045_000)
}

fn options() -> Context7Options {
    Context7Options {
        enabled: true,
        api_key: Some(KEY.into()),
        clock,
    }
}

fn provider(server: &Server) -> DocumentationProvider {
    DocumentationProvider::with_loopback(options(), &server.origin(), TIMEOUT).unwrap()
}

fn serve(server: &Server, replies: &[(u16, &str)]) -> Vec<super::providers_support::http::Request> {
    replies
        .iter()
        .map(|(status, body)| server.reply(*status, body).unwrap())
        .collect()
}

fn assert_no_requests(server: &Server) {
    // A responder would observe a delayed dispatch too; no request reaches the loopback port.
    assert_eq!(
        server.reply(200, LIB).unwrap_err().kind(),
        std::io::ErrorKind::WouldBlock
    );
}

pub(super) fn oracle() {
    let server = Server::bind();
    let provider = provider(&server);
    std::thread::scope(|scope| {
        let captured = scope.spawn(|| serve(&server, &[(200, LIB), (200, REPLY)]));
        let output = runtime().block_on(probe_context7(&provider));
        assert_eq!(
            serde_json::to_value(output).unwrap(),
            data(EXTENDED)["result"]
        );
        let expected = data(TS);
        for (request, item) in captured
            .join()
            .unwrap()
            .iter()
            .zip(expected["documentationRequests"].as_array().unwrap())
        {
            let url = url::Url::parse(&format!("{}{}", server.origin(), request.target)).unwrap();
            assert_eq!(request.method, "GET");
            assert!(request.body.is_empty());
            assert_eq!(
                request.header("authorization"),
                Some("Bearer standalone-fixture-key")
            );
            assert_eq!(url.path(), item["path"]);
            let actual = url
                .query_pairs()
                .map(|(k, v)| (k.into_owned(), Value::String(v.into_owned())))
                .collect::<serde_json::Map<_, _>>();
            assert_eq!(Value::Object(actual), item["query"]);
        }
    });
    let denied = Server::bind();
    let denied_provider =
        DocumentationProvider::with_loopback(options(), &denied.origin(), TIMEOUT).unwrap();
    std::thread::scope(|scope| {
        let request = scope.spawn(|| denied.reply(401, KEY).unwrap());
        let output = runtime().block_on(probe_context7(&denied_provider));
        assert_eq!(output.status, LookupStatus::Unauthenticated);
        assert_eq!(output.requests.attempted, 1);
        assert!(!serde_json::to_string(&output).unwrap().contains(KEY));
        assert_eq!(
            request.join().unwrap().target,
            "/api/v2/libs/search?libraryName=react"
        );
    });
}

fn lockfile() -> String {
    json!({"lockfileVersion":3,"packages":{
        "node_modules/react":{"version":"19.0.0","resolved":"https://registry.npmjs.org/react/-/react-19.0.0.tgz"},
        "node_modules/private":{"version":"1.2.3","resolved":"https://private.example/a/token"},
        "node_modules/with-link":{"version":"1.0.0","resolved":"https://registry.npmjs.org/with-link/-/with-link-1.0.0.tgz","link":true},
        "node_modules/unapproved":{"version":"1.0.0","resolved":"https://registry.npmjs.org/unapproved/-/unapproved-1.0.0.tgz"}
    }}).to_string()
}

#[test]
fn providers_memory_docs_no_request_without_qualified_package_and_api() {
    let sandbox = Sandbox::new();
    let root = sandbox.checkout();
    let path = root.join("package-lock.json");
    let approved = HashSet::from(["react".into(), "private".into(), "with-link".into()]);
    assert_eq!(
        collect_public_packages(&root, &approved).status,
        InventoryStatus::Unavailable
    );
    fs::write(&path, lockfile()).unwrap();
    let inventory = collect_public_packages(&root, &approved);
    assert_eq!(inventory.status, InventoryStatus::Partial);
    let react = inventory.resolve("react", None);
    assert!(react.is_some());
    let server = Server::bind();
    let provider = provider(&server);
    let runtime = runtime();
    for package in [
        None,
        inventory.resolve("private", None),
        inventory.resolve("with-link", None),
        inventory.resolve("unapproved", None),
        inventory.resolve("react", Some("18.0.0")),
    ] {
        let result = runtime.block_on(provider.lookup("claim", package, "useState"));
        assert_eq!(result.status, LookupStatus::Unavailable);
        assert_eq!(result.requests.attempted, 0);
    }
    for api in [
        "private path",
        "https://example.invalid",
        "secret=123",
        "useState()",
        "",
        &"a".repeat(483),
    ] {
        let result = runtime.block_on(provider.lookup("claim", react, api));
        assert_eq!(result.status, LookupStatus::Unavailable);
        assert_eq!(result.requests.attempted, 0);
    }
    fs::write(&path, vec![b' '; PACKAGE_LOCK_MAX_BYTES + 1]).unwrap();
    assert_eq!(
        collect_public_packages(&root, &approved).status,
        InventoryStatus::Unavailable
    );
    let outside = sandbox.path("state/escape.json");
    fs::write(&outside, lockfile()).unwrap();
    fs::remove_file(&path).unwrap();
    symlink(outside, &path).unwrap();
    assert_eq!(
        collect_public_packages(&root, &approved).status,
        InventoryStatus::Unavailable
    );
    assert_no_requests(&server);
}

#[test]
fn providers_memory_docs_transport_degradation_and_selection() {
    let runtime = runtime();
    let unavailable = Server::bind();
    let origin = unavailable.origin();
    drop(unavailable);
    let p = DocumentationProvider::with_loopback(options(), &origin, TIMEOUT).unwrap();
    let offline = runtime.block_on(probe_context7(&p));
    assert_eq!(offline.status, LookupStatus::Unavailable);
    assert_eq!(offline.requests.attempted, 1);
    let server = Server::bind();
    for (options, expected) in [
        (Context7Options::default(), LookupStatus::Disabled),
        (
            Context7Options {
                enabled: true,
                ..Default::default()
            },
            LookupStatus::Unauthenticated,
        ),
    ] {
        let p = DocumentationProvider::with_loopback(options, &server.origin(), TIMEOUT).unwrap();
        let result = runtime.block_on(probe_context7(&p));
        assert_eq!(result.status, expected);
        assert_eq!(result.requests.attempted, 0);
    }
    let wrong = "{\"results\":[{\"id\":\"/npm/react\",\"title\":\"React\",\"state\":\"finalized\",\"versions\":[\"18.0.0\"]},{\"id\":\"/npm/react-dom\",\"title\":\"React Dom\",\"state\":\"finalized\",\"versions\":[\"19.0.0\"]}]}";
    let row = data(LIB)["results"][0].to_string();
    let ambiguous = format!("{{\"results\":[{row},{row}]}}");
    let oversized = " ".repeat(DOCUMENTATION_BODY_MAX_BYTES + 1);
    std::thread::scope(|scope| {
        let cases = [
            (403, KEY, LookupStatus::Unauthenticated),
            (429, KEY, LookupStatus::RateLimited),
            (500, KEY, LookupStatus::Unavailable),
            (302, KEY, LookupStatus::Unavailable),
            (200, "{", LookupStatus::Malformed),
            (200, &oversized, LookupStatus::Oversized),
            (200, wrong, LookupStatus::Unavailable),
            (200, &ambiguous, LookupStatus::Ambiguous),
        ];
        for (status, body, expected) in cases {
            let server = &server;
            let captured = scope.spawn(move || server_ref_reply(server, status, body));
            let p = provider(server);
            let result = runtime.block_on(probe_context7(&p));
            assert_eq!(result.status, expected, "status of {status}");
            assert_eq!(result.requests.attempted, 1);
            assert!(result.evidence.is_none());
            assert_eq!(
                captured.join().unwrap(),
                "/api/v2/libs/search?libraryName=react"
            );
        }
    });
    let library = format!(
        "{{\"results\":[{row},{{\"id\":\"/packages/react\",\"title\":\"Wrong version\",\"state\":\"finalized\",\"versions\":[\"18.0.0\"]}}]}}"
    );
    let library = library.replace("/npm/react\"", "/npm/r%65act\"");
    let first = format!(
        "{library}{}",
        " ".repeat(DOCUMENTATION_BODY_MAX_BYTES - library.len())
    );
    let large_evidence = json!({"infoSnippets":[{"pageId":"react-docs","content":"é".repeat(DOCUMENTATION_EVIDENCE_MAX_BYTES)},{"pageId":"next","content":"more"}]}).to_string();
    std::thread::scope(|scope| {
        let capture = scope.spawn(|| serve(&server, &[(200, &first), (200, &large_evidence)]));
        let output = runtime.block_on(probe_context7(&provider(&server)));
        assert_eq!(output.status, LookupStatus::Ok);
        let evidence = output.evidence.unwrap();
        assert_eq!(
            evidence.evidence[0].excerpt.len(),
            DOCUMENTATION_EVIDENCE_MAX_BYTES
        );
        assert_eq!(evidence.omitted, 1);
        assert!(
            capture.join().unwrap()[1]
                .target
                .contains("libraryId=%2Fnpm%2Freact%2F19.0.0")
        );
    });
}

fn server_ref_reply(server: &Server, status: u16, body: &str) -> String {
    server.reply(status, body).unwrap().target
}

#[test]
fn providers_memory_docs_dedup_diagnostics_and_renderer() {
    let sandbox = Sandbox::new();
    let root = sandbox.checkout();
    fs::write(root.join("package-lock.json"), lockfile()).unwrap();
    let names = HashSet::from(["react".into()]);
    let packages = collect_public_packages(&root, &names);
    let package = packages.resolve("react", None);
    let mut finding = finding();
    finding.title = "useState updates state".into();
    finding.body = finding.title.clone();
    finding.verifier_reason = Some("Confirmed".into());
    let group = inventory_group_id(&finding);
    let digest = documentation_candidate_digest(&finding);
    let receipt = documentation_receipt_digest(&finding).unwrap();
    let claim = |field: &str| {
        let span = DocumentationSpan {
            field: field.into(),
            start: 0,
            end: finding.title.len(),
            assertion: finding.title.clone(),
            library: "react".into(),
            api: "useState".into(),
            version: "19.0.0".into(),
        };
        DocumentationClaimRecord {
            claim_id: documentation_claim_id(&group, &span),
            candidate_id: "candidate".into(),
            assertion: span.assertion.clone(),
            span,
            package: Some(json!({})),
            retrieval: None,
            resolved_version: None,
        }
    };
    let claims = vec![claim("title"), claim("body")];
    let server = Server::bind();
    let p = provider(&server);
    let duplicate = format!(
        "{{\"infoSnippets\":[{},{{\"pageId\":\"bad:\",\"content\":\"not evidence\"}}]}}",
        std::iter::repeat_n(
            "{\"pageId\":\"react-docs\",\"content\":\"Public evidence.\"}",
            2
        )
        .collect::<Vec<_>>()
        .join(",")
    );
    let mut inventory = DocumentationInventoryResult {
        candidates: vec![DocumentationCandidateRecord {
            candidate_id: "candidate".into(),
            group_id: group,
            digest,
            receipt_digest: Some(receipt.clone()),
            canonical_finding_id: finding.id.clone(),
            finding: finding.clone(),
            occurrences: vec![],
            kind: DocumentationCandidateKind::External,
            claims: claims.clone(),
            complete: true,
            suppression_reason: None,
            suppression_diagnostic_reason: None,
        }],
        claims,
        links: vec![],
        evidence: vec![],
        assessments: vec![],
        conflicting_evidence_ids: vec![],
        task_counts: revu_core::types::TaskCounts {
            planned: 0,
            completed: 0,
            successful: 0,
            failed: 0,
        },
        http: Default::default(),
        complete: true,
        suppression_reasons: vec![],
    };
    let mut forged = inventory.clone();
    forged.candidates[0].claims[0].claim_id = "forged claim".into();
    runtime().block_on(retrieve_documentation(&mut forged, Some(&p), &root, &names));
    assert_eq!(forged.http, Default::default());
    assert!(forged.evidence.is_empty());
    let original = inventory.clone();
    std::thread::scope(|scope| {
        let server_capture = scope.spawn(|| serve(&server, &[(200, LIB), (200, &duplicate)]));
        runtime().block_on(retrieve_documentation(
            &mut inventory,
            Some(&p),
            &root,
            &names,
        ));
        assert_eq!(server_capture.join().unwrap().len(), 2);
    });
    assert_eq!(
        (
            inventory.http.attempted,
            inventory.http.deduped,
            inventory.http.failures,
            inventory.http.omitted,
            inventory.http.unusable
        ),
        (2, 1, 0, 2, 2)
    );
    assert_eq!(inventory.evidence.len(), 1);
    assert_eq!(inventory.links.len(), 2);
    assert_ne!(inventory.links[0].claim_id, inventory.links[1].claim_id);
    assert_eq!(
        inventory.links[0].evidence_id,
        inventory.links[1].evidence_id
    );
    inventory.assessments = inventory
        .claims
        .iter()
        .map(|claim| DocumentationAssessment {
            claim_id: claim.claim_id.clone(),
            candidate_id: "candidate".into(),
            digest: receipt.clone(),
            result: DocumentationDisposition::Affirmative {
                evidence_id: inventory.evidence[0].evidence_id.clone(),
                excerpt: inventory.evidence[0].excerpt.clone(),
            },
        })
        .collect();
    let qualification = qualify_documentation(&inventory);
    let output = documentation_output(
        true,
        &[DocumentationOutputScope {
            inventory: &inventory,
            qualification: &qualification,
            findings: &[finding],
        }],
    );
    assert_eq!(output.diagnostics.unwrap().http, inventory.http);
    assert_eq!(output.evidence, inventory.evidence);
    assert_eq!(output.citations[0].claims.len(), 2);

    let degraded = Server::bind();
    let unavailable = degraded.origin();
    drop(degraded);
    let oversized = " ".repeat(DOCUMENTATION_BODY_MAX_BYTES + 1);
    let mut inventory = original.clone();
    std::thread::scope(|scope| {
        let replies = scope.spawn(|| serve(&server, &[(200, &oversized), (200, &oversized)]));
        // Use a fresh lifecycle rather than the successful cache above.
        let p = provider(&server);
        runtime().block_on(retrieve_documentation(
            &mut inventory,
            Some(&p),
            &root,
            &names,
        ));
        replies.join().unwrap();
    });
    assert_http_failures(&inventory, "oversized");
    let mut inventory = original;
    let p = DocumentationProvider::with_loopback(options(), &unavailable, TIMEOUT).unwrap();
    runtime().block_on(retrieve_documentation(
        &mut inventory,
        Some(&p),
        &root,
        &names,
    ));
    assert_http_failures(&inventory, "unavailable");

    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let p = DocumentationProvider::with_loopback(options(), &origin, Duration::from_millis(80))
        .unwrap();
    let mut timed = inventory.clone();
    timed.http = Default::default();
    std::thread::scope(|scope| {
        let stalled = scope.spawn(|| {
            for _ in 0..2 {
                let (mut stream, _) = listener.accept().unwrap();
                stream.set_read_timeout(Some(TIMEOUT)).unwrap();
                assert!(stream.read(&mut [0; 4096]).unwrap() > 0);
                stream
                    .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\nx")
                    .unwrap();
                assert_eq!(stream.read(&mut [0]).unwrap(), 0);
            }
        });
        runtime().block_on(retrieve_documentation(&mut timed, Some(&p), &root, &names));
        stalled.join().unwrap();
    });
    assert_http_failures(&timed, "timeout");

    let concurrent = Server::bind();
    let p = provider(&concurrent);
    std::thread::scope(|scope| {
        let requests = scope.spawn(|| serve(&concurrent, &[(200, LIB), (200, REPLY)]));
        let (a, b) = runtime().block_on(async {
            tokio::join!(
                p.lookup("left", package, "useState"),
                p.lookup("right", package, "useState")
            )
        });
        assert_eq!((a.requests.attempted, b.requests.deduped), (2, 1));
        assert_eq!(a.evidence.unwrap().links[0].claim_id, "left");
        assert_eq!(b.evidence.unwrap().links[0].claim_id, "right");
        assert_eq!(requests.join().unwrap().len(), 2);
    });
}

fn assert_http_failures(inventory: &DocumentationInventoryResult, reason: &str) {
    let qualification = qualify_documentation(inventory);
    let output = documentation_output(
        true,
        &[DocumentationOutputScope {
            inventory,
            qualification: &qualification,
            findings: &[],
        }],
    );
    let http = output.diagnostics.unwrap().http;
    assert_eq!(
        (
            http.attempted,
            http.deduped,
            http.failures,
            http.omitted,
            http.unusable
        ),
        (2, 0, 2, 0, 0)
    );
    for claim in &inventory.claims {
        assert_eq!(
            claim.retrieval,
            Some(json!({"outcome":"failed","reason":reason}))
        );
    }
    assert!(output.evidence.is_empty());
}

#[test]
fn providers_memory_docs_cancellation_and_budget() {
    let server = Server::bind();
    let p = provider(&server);
    let sandbox = Sandbox::new();
    let root = sandbox.checkout();
    fs::write(root.join("package-lock.json"), lockfile()).unwrap();
    let packages = collect_public_packages(&root, &HashSet::from(["react".into()]));
    let react = packages.resolve("react", None);
    std::thread::scope(|scope| {
        let seen = scope.spawn(|| serve(&server, &[(429, "{}"); 60]));
        runtime().block_on(async {
            for _ in 0..60 {
                let lookup = p.lookup("unique", react, "sameFailedRequest").await;
                assert_eq!(lookup.status, LookupStatus::RateLimited);
                assert_eq!(lookup.requests.attempted, 1);
            }
            assert_eq!(
                p.lookup("over-cap", react, "newRequest")
                    .await
                    .requests
                    .attempted,
                0
            );
        });
        assert_eq!(seen.join().unwrap().len(), 60);
    });
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let p = DocumentationProvider::with_loopback(options(), &url, TIMEOUT).unwrap();
    let (accepted, ready) = mpsc::channel();
    std::thread::scope(|scope| {
        let listener_ref = &listener;
        let waiting = scope.spawn(move || {
            let sockets = (0..2)
                .map(|_| {
                    let (mut stream, _) = listener_ref.accept().unwrap();
                    stream.set_read_timeout(Some(TIMEOUT)).unwrap();
                    let mut bytes = [0; 4096];
                    assert!(stream.read(&mut bytes).unwrap() > 0);
                    stream
                })
                .collect::<Vec<_>>();
            accepted.send(()).unwrap();
            sockets
        });
        let result = runtime().block_on(async {
            let ready = tokio::task::spawn_blocking(move || ready.recv_timeout(TIMEOUT).unwrap());
            let cancel = async {
                ready.await.unwrap();
                p.cancel();
            };
            let (a, b, c, ()) = tokio::join!(
                p.lookup("a", react, "One"),
                p.lookup("b", react, "Two"),
                p.lookup("c", react, "Three"),
                cancel
            );
            [a, b, c]
        });
        assert!(result.iter().all(|r| r.status == LookupStatus::Timeout));
        assert_eq!(result.iter().map(|r| r.requests.attempted).sum::<u64>(), 2);
        let mut sockets = waiting.join().unwrap();
        for stream in &mut sockets {
            assert_eq!(stream.read(&mut [0]).unwrap(), 0);
        }
        listener.set_nonblocking(true).unwrap();
        assert_eq!(
            listener.accept().unwrap_err().kind(),
            std::io::ErrorKind::WouldBlock
        );
    });

    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let p =
        DocumentationProvider::with_loopback(options(), &url, Duration::from_millis(50)).unwrap();
    std::thread::scope(|scope| {
        let stalled = scope.spawn(|| {
            let (mut stream, _) = listener.accept().unwrap();
            stream.set_read_timeout(Some(TIMEOUT)).unwrap();
            assert!(stream.read(&mut [0; 4096]).unwrap() > 0);
            stream
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\nx")
                .unwrap();
            assert_eq!(stream.read(&mut [0]).unwrap(), 0);
        });
        let result = runtime().block_on(probe_context7(&p));
        assert_eq!(result.status, LookupStatus::Timeout);
        assert_eq!(result.requests.attempted, 1);
        stalled.join().unwrap();
    });
}
