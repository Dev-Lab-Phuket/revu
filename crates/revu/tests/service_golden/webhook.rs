use std::{
    io,
    pin::Pin,
    sync::Mutex,
    task::{Context, Poll},
    time::Duration,
};

use revu_core::test_support::TestContext;
use revu_engine::{
    state::StateDb,
    webhook::{
        RepositoryIdentity, RetryCoordinates, RetryResult, WebhookHandler, WebhookMode,
        WebhookOptions, WebhookRequest, WebhookResponse, WebhookSecret, load_webhook_secret,
        retry_delivery,
    },
};
use serde_json::json;
use tokio::io::{AsyncRead, ReadBuf};

use super::support;

#[cfg(unix)]
#[test]
fn service_webhook_startup_refusals_before_listener() {
    use revu_core::test_support::ChildLimits;
    use std::{ffi::OsStr, fs, os::unix::fs::PermissionsExt};
    let vectors = [
        (
            "0.0.0.0:8787",
            false,
            include_str!(
                "../../../../parity/service/service_webhook/expected/service_webhook_serve_nonloopback.json"
            ),
        ),
        (
            "missing-port",
            false,
            include_str!(
                "../../../../parity/service/service_webhook/expected/service_webhook_serve_invalid_listen.json"
            ),
        ),
        (
            "127.0.0.2:8787",
            true,
            include_str!(
                "../../../../parity/service/service_webhook/expected/service_webhook_serve_receive_auth.json"
            ),
        ),
        (
            "[::1]:8787",
            false,
            include_str!(
                "../../../../parity/service/service_webhook/expected/service_webhook_serve_ack_auth.json"
            ),
        ),
        (
            "localhost:8787",
            false,
            include_str!(
                "../../../../parity/service/service_webhook/expected/service_webhook_serve_execute_auth.json"
            ),
        ),
    ];
    for (listen, private, raw) in vectors {
        let spec: support::CliGolden = serde_json::from_str(raw).unwrap();
        let case = TestContext::new().unwrap();
        let config = case.root().join("config.toml");
        let secret = case.root().join("private");
        if private {
            fs::write(&secret, "fixture only\n").unwrap();
            fs::set_permissions(&secret, fs::Permissions::from_mode(0o600)).unwrap();
        }
        fs::write(
            &config,
            format!(
                "[webhook]\nlisten = {listen:?}\nsecret_file = {:?}\n",
                secret.to_str().unwrap()
            ),
        )
        .unwrap();
        let mut args = vec![OsStr::new("--config"), config.as_os_str()];
        args.extend(spec.args.iter().map(OsStr::new));
        let result = case
            .spawn(env!("CARGO_BIN_EXE_revu"), &args, ChildLimits::default())
            .unwrap()
            .output()
            .unwrap();
        assert_eq!(result.status.code(), Some(spec.status), "{listen}");
        assert_eq!(result.stdout, spec.stdout.as_bytes(), "{listen}");
        assert_eq!(result.stderr, spec.stderr.as_bytes(), "{listen}");
    }
}

const PATH: &str = "/github/webhooks";
const SECRET: &[u8] = b"offline-fixture";

fn handler(mode: WebhookMode, cap: usize, queue: u32, per_pr: u32) -> WebhookHandler {
    WebhookHandler::new(
        WebhookOptions {
            mode,
            max_body_bytes: cap,
            max_queue: queue,
            max_queue_per_pr: per_pr,
            ..Default::default()
        },
        WebhookSecret::from_bytes(SECRET),
        vec![RepositoryIdentity {
            repo: "Owner/Repo".into(),
            installation_id: "7".into(),
            expected_bot_login: "revu[bot]".into(),
        }],
    )
    .unwrap()
}

fn sign(body: &[u8]) -> String {
    let vectors: serde_json::Value = serde_json::from_str(include_str!(
        "../../../../parity/service/service_webhook/expected/signatures.json"
    ))
    .unwrap();
    if body.len() == 1_048_576 {
        return vectors["exact_cap"].as_str().unwrap().into();
    }
    vectors["bodies"][std::str::from_utf8(body).unwrap()]
        .as_str()
        .unwrap()
        .into()
}

fn request<'a>(signature: &'a str, id: &'a str) -> WebhookRequest<'a> {
    WebhookRequest {
        method: "POST",
        path: PATH,
        content_type: Some("Application/JSON ; charset=utf-8"),
        content_length: None,
        signature: Some(signature),
        event: Some("issue_comment"),
        delivery_id: Some(id),
    }
}

fn outcome(response: WebhookResponse, status: u16, expected: &str) {
    assert_eq!(response.status, status);
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&response.json()).unwrap(),
        json!({"outcome":expected})
    );
}

fn event(pr: u64, id: u64) -> serde_json::Value {
    json!({"action":"created","repository":{"full_name":"OWNER/REPO"},"installation":{"id":7},
        "issue":{"number":pr,"pull_request":{}},"comment":{"id":id,"created_at":"2026-12-16T12:00:00Z",
        "body":"@revu review","user":{"login":"author","type":"User"}}})
}

async fn send(
    handler: &WebhookHandler,
    state: &Mutex<StateDb>,
    id: &str,
    payload: serde_json::Value,
) -> WebhookResponse {
    let body = payload.to_string();
    handler
        .handle(state, request(&sign(body.as_bytes()), id), body.as_bytes())
        .await
}

struct NoRead;
impl AsyncRead for NoRead {
    fn poll_read(
        self: Pin<&mut Self>,
        _: &mut Context<'_>,
        _: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        panic!("body was read before route/method/drain checks")
    }
}

struct Broken;
impl AsyncRead for Broken {
    fn poll_read(
        self: Pin<&mut Self>,
        _: &mut Context<'_>,
        _: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        Poll::Ready(Err(io::ErrorKind::UnexpectedEof.into()))
    }
}

#[tokio::test]
async fn service_webhook_http_validation_precedence_and_hmac() {
    let state = Mutex::new(StateDb::open(":memory:").unwrap());
    let handler = handler(WebhookMode::ReceiveOnly, 32, 100, 10);
    let signature = sign(b"[");
    let mut req = request(&signature, "");
    req.path = "/wrong";
    req.method = "GET";
    outcome(handler.handle(&state, req, NoRead).await, 404, "not found");
    req.path = PATH;
    outcome(
        handler.handle(&state, req, NoRead).await,
        405,
        "method not allowed",
    );
    req.method = "POST";
    req.content_type = None;
    outcome(
        handler.handle(&state, req, Broken).await,
        400,
        "incomplete body",
    );
    outcome(
        handler.handle(&state, req, &[b'x'; 33][..]).await,
        413,
        "body too large",
    );
    outcome(
        handler.handle(&state, req, &b"{"[..]).await,
        415,
        "JSON required",
    );
    req.content_type = Some("application/json");
    outcome(
        handler.handle(&state, req, &b"{"[..]).await,
        401,
        "unauthorized",
    );
    outcome(
        handler.handle(&state, req, &b"["[..]).await,
        400,
        "missing envelope",
    );
    req.delivery_id = Some("delivery");
    outcome(
        handler.handle(&state, req, &b"["[..]).await,
        400,
        "invalid JSON",
    );
    req.signature = None;
    outcome(
        handler.handle(&state, req, &b"["[..]).await,
        401,
        "unauthorized",
    );
    req.signature = Some("sha256=xyz");
    outcome(
        handler.handle(&state, req, &b"["[..]).await,
        401,
        "unauthorized",
    );
    handler.drain();
    outcome(handler.handle(&state, req, NoRead).await, 503, "draining");
    req.method = "GET";
    outcome(
        handler.handle(&state, req, NoRead).await,
        405,
        "method not allowed",
    );
    req.path = "/wrong";
    outcome(handler.handle(&state, req, NoRead).await, 404, "not found");
    assert!(
        state
            .lock()
            .unwrap()
            .webhook_status()
            .unwrap()
            .recent
            .is_empty()
    );
}

#[tokio::test]
async fn service_webhook_listener_checks_content_length_before_admission() {
    use revu_engine::webhook::serve_listener;
    use std::sync::Arc;
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::{TcpListener, TcpStream},
    };
    use tokio_util::sync::CancellationToken;

    let state = Arc::new(Mutex::new(StateDb::open(":memory:").unwrap()));
    let handler = Arc::new(handler(WebhookMode::ReceiveOnly, 4096, 100, 10));
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let stop = CancellationToken::new();
    let server_stop = stop.clone();
    let server_state = state.clone();
    let server = tokio::spawn(async move {
        serve_listener(listener, handler, server_state, &server_stop)
            .await
            .unwrap();
    });
    let body = event(1, 2).to_string();
    let signature = sign(body.as_bytes());
    tokio::time::timeout(Duration::from_secs(5), async {
        for (length, status, expected) in [
            (body.len() + 1, "400 Bad Request", "incomplete body"),
            (body.len(), "202 Accepted", "observed"),
        ] {
            let request = format!("POST {PATH} HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: {length}\r\nX-Hub-Signature-256: {signature}\r\nX-GitHub-Event: issue_comment\r\nX-GitHub-Delivery: framing\r\n\r\n{body}");
            let mut socket = TcpStream::connect(address).await.unwrap();
            socket.write_all(request.as_bytes()).await.unwrap();
            socket.shutdown().await.unwrap();
            let mut response = String::new();
            socket.read_to_string(&mut response).await.unwrap();
            let (head, reply) = response.split_once("\r\n\r\n").unwrap();
            assert_eq!(head.lines().next().unwrap(), format!("HTTP/1.1 {status}"));
            assert_eq!(serde_json::from_str::<serde_json::Value>(reply).unwrap(), json!({"outcome":expected}));
            assert_eq!(state.lock().unwrap().webhook_status().unwrap().recent.len(), usize::from(length == body.len()));
        }
    }).await.unwrap();
    stop.cancel();
    server.await.unwrap();
}

#[tokio::test]
async fn service_webhook_default_cap_and_inflight_abort() {
    let state = Mutex::new(StateDb::open(":memory:").unwrap());
    let handler = handler(WebhookMode::ReceiveOnly, 1_048_576, 100, 10);
    assert_eq!(WebhookOptions::default().max_body_bytes, 1_048_576);
    let mut body = vec![b' '; 1_048_576];
    body[..2].copy_from_slice(b"{}");
    let signature = sign(&body);
    let req = WebhookRequest {
        event: Some("ping"),
        content_length: Some(body.len() as u64),
        ..request(&signature, "cap")
    };
    outcome(
        handler.handle(&state, req, body.as_slice()).await,
        200,
        "ping",
    );
    body.push(b' ');
    let req = WebhookRequest {
        content_length: Some(body.len() as u64),
        ..req
    };
    outcome(
        handler.handle(&state, req, body.as_slice()).await,
        413,
        "body too large",
    );
    let (reader, writer) = tokio::io::duplex(8);
    let mut in_flight = std::pin::pin!(handler.handle(&state, req, reader));
    assert!(
        tokio::time::timeout(Duration::from_millis(1), &mut in_flight)
            .await
            .is_err()
    );
    handler.abort_pending();
    outcome(in_flight.await, 503, "draining");
    drop(writer);
}

#[tokio::test]
async fn service_webhook_durable_admission_duplicate_queue_deletion_and_modes() {
    for (mode, persisted) in [
        (WebhookMode::ReceiveOnly, "observed"),
        (WebhookMode::AckOnly, "pending_ack"),
        (WebhookMode::Execute, "pending_ack"),
    ] {
        let state = Mutex::new(StateDb::open(":memory:").unwrap());
        let handler = handler(mode, 4096, 2, 1);
        let mut rejected = event(1, 2);
        rejected["installation"]["id"] = json!(12);
        outcome(
            send(&handler, &state, "wrong-installation", rejected).await,
            200,
            "ignored",
        );
        let mut rejected = event(1, 2);
        rejected["comment"]["user"]["type"] = json!("Bot");
        outcome(
            send(&handler, &state, "bot", rejected).await,
            200,
            "ignored",
        );
        let mut deleted = event(1, 2);
        deleted["action"] = json!("deleted");
        outcome(
            send(&handler, &state, "deleted", deleted.clone()).await,
            200,
            "ignored",
        );
        outcome(
            send(&handler, &state, "one", event(1, 2)).await,
            202,
            "observed",
        );
        outcome(
            send(&handler, &state, "one", event(1, 2)).await,
            200,
            "duplicate",
        );
        assert_eq!(
            state.lock().unwrap().webhook_status().unwrap().counts[persisted],
            1
        );
        if mode != WebhookMode::ReceiveOnly {
            outcome(
                send(&handler, &state, "two", event(1, 3)).await,
                503,
                "queue full",
            );
            outcome(
                send(&handler, &state, "three", event(2, 4)).await,
                202,
                "observed",
            );
            outcome(
                send(&handler, &state, "four", event(3, 5)).await,
                503,
                "queue full",
            );
            outcome(
                send(&handler, &state, "deleted", deleted).await,
                200,
                "cancelled",
            );
            outcome(
                send(&handler, &state, "two", event(1, 3)).await,
                202,
                "observed",
            );
        }
        let state = state.lock().unwrap();
        let effects = state.connection().query_row("SELECT (SELECT count(*) FROM pr_commands)+(SELECT count(*) FROM pr_command_reactions)",[],|row| row.get::<_,u32>(0)).unwrap();
        assert_eq!(effects, 0);
    }
}

#[tokio::test]
async fn service_webhook_expired_intake_owner_cannot_insert_or_withdraw() {
    use revu_engine::webhook::SERVICE_LEASE;

    let state = Mutex::new(StateDb::open(":memory:").unwrap());
    let old_at = "2026-01-01T00:00:00.000Z";
    let old = "expired-worker";
    let intake = handler(WebhookMode::AckOnly, 4096, 100, 10);
    outcome(
        send(&intake, &state, "accepted", event(1, 2)).await,
        202,
        "observed",
    );
    assert!(
        state
            .lock()
            .unwrap()
            .acquire_service_lease(SERVICE_LEASE, old, old_at)
            .unwrap()
    );
    let stale = handler(WebhookMode::AckOnly, 4096, 100, 10).with_owner(old.into());
    outcome(
        send(&stale, &state, "late", event(1, 3)).await,
        503,
        "draining",
    );
    let mut deletion = event(1, 2);
    deletion["action"] = json!("deleted");
    let stale = handler(WebhookMode::AckOnly, 4096, 100, 10).with_owner(old.into());
    outcome(
        send(&stale, &state, "withdraw", deletion).await,
        503,
        "draining",
    );
    let counts = state.lock().unwrap().webhook_status().unwrap().counts;
    assert_eq!(counts["pending_ack"], 1);
    assert_eq!(counts["cancelled"], 0);
}

#[tokio::test]
async fn service_webhook_writer_contention_restores_busy_timeout() {
    let case = TestContext::new().unwrap();
    let path = case.root().join("webhook-contention.sqlite");
    let first = StateDb::open(&path).unwrap();
    let second = StateDb::open(&path).unwrap();
    first
        .connection()
        .execute_batch("PRAGMA busy_timeout=731")
        .unwrap();
    second
        .connection()
        .execute_batch("BEGIN IMMEDIATE")
        .unwrap();
    let state = Mutex::new(first);
    let handler = handler(WebhookMode::AckOnly, 4096, 100, 10);
    let started = std::time::Instant::now();
    outcome(
        send(&handler, &state, "contended", event(1, 2)).await,
        500,
        "database failure",
    );
    assert!(started.elapsed() < Duration::from_millis(400));
    {
        let locked = state.lock().unwrap();
        assert_eq!(
            locked
                .connection()
                .query_row("PRAGMA busy_timeout", [], |row| row.get::<_, i64>(0))
                .unwrap(),
            731
        );
        assert!(locked.webhook_status().unwrap().recent.is_empty());
    }
    second.connection().execute_batch("ROLLBACK").unwrap();
    outcome(
        send(&handler, &state, "contended", event(1, 2)).await,
        202,
        "observed",
    );
}

// The debug build of the worker and GH transport nests large futures.
#[cfg(unix)]
fn run_worker_case<F: std::future::Future<Output = ()>>(case: impl FnOnce() -> F + Send + 'static) {
    std::thread::Builder::new()
        .stack_size(16 * 1024 * 1024)
        .spawn(move || {
            tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap()
                .block_on(case());
        })
        .unwrap()
        .join()
        .unwrap();
}

#[cfg(unix)]
#[test]
fn service_webhook_execute_fix_is_prompt_only_and_replay_safe() {
    run_worker_case(execute_fix_is_prompt_only_and_replay_safe);
}

#[cfg(unix)]
async fn execute_fix_is_prompt_only_and_replay_safe() {
    use revu_core::{config::load_config, types::ModelStats};
    use revu_engine::{
        feedback::{command_host::CommandHost, commands::parse_command},
        state::db::service::{CommandKey, PollClaim},
        webhook::{SERVICE_LEASE, WorkerPolicy, run_command_worker},
    };
    use std::{fs, os::unix::fs::PermissionsExt};
    use tokio_util::sync::CancellationToken;
    let fixture = TestContext::new().unwrap();
    let vcs_script = fixture.root().join("gh");
    let config = fixture.root().join("config.toml");
    fs::write(&config, "").unwrap();
    let config = load_config(
        Some(&config),
        Some(&fixture.home),
        Some(&fixture.xdg_config),
        &fixture.repo,
    )
    .unwrap();
    let at = revu_engine::cli::poll::stamp(chrono::Utc::now());
    let head = "b".repeat(40);
    let pull = json!({"number":1,"baseRefName":"main","baseRefOid":"a".repeat(40),"headRefName":"branch","headRefOid":head,"author":{"login":"author"},"state":"OPEN"});
    let live = json!({"id":2,"body":"@revu fix","user":{"login":"author","type":"User"},"author_association":"OWNER","created_at":at,"updated_at":at});
    let posted = json!({"id":5,"body":"fixture","user":{"login":"revu[bot]","type":"Bot"},"author_association":"NONE","created_at":at,"updated_at":at});
    let listing = json!({"data":{"repository":{"pullRequest":{"reviewThreads":{"pageInfo":{"hasNextPage":false},"nodes":[]}}}}});
    fs::write(&vcs_script,format!(r#"#!/bin/sh
set -eu
root=${{0%/*}}
printf '%s\n' "$*" >> "$root/calls"
case "$*" in
'pr view '*) printf '%s\n' '{pull}' ;;
'api --method GET repos/owner/repo/issues/comments/2') printf '%s\n' '{live}' ;;
'api graphql --input -') /bin/cat >/dev/null; printf '%s\n' '{listing}' ;;
'api repos/owner/repo/issues/1/comments --method POST'*) /bin/cat > "$root/reply"; printf '%s\n' '{posted}' ;;
'api --method GET repos/owner/repo/issues/comments/2/reactions '*) printf '[]\n' ;;
'api repos/owner/repo/issues/comments/2/reactions --method POST'*) /bin/cat >/dev/null; printf '{{"id":12}}\n' ;;
*) exit 97;;
esac
"#)).unwrap();
    fs::set_permissions(&vcs_script, fs::Permissions::from_mode(0o700)).unwrap();
    let env = Default::default();
    let vcs = revu_engine::vcs::Gh::new(vcs_script.as_os_str(), &env);
    let mut db = StateDb::open(&fixture.state).unwrap();
    let parsed = parse_command("@revu fix").unwrap();
    let key = CommandKey {
        repo: "owner/repo",
        pr: 1,
        comment_id: "2",
    };
    assert!(
        db.acquire_service_lease(SERVICE_LEASE, "worker", &at)
            .unwrap()
    );
    // A deferred webhook owns the retry until it is due. Queued, acknowledged
    // work may be won by either lane; the receipt must prevent a second run.
    db.connection().execute("INSERT INTO webhook_deliveries(delivery_id,event,repo,pr,comment_id,actor,body_digest,command,created_at,received_at,status,updated_at,acknowledged_at,retry_phase,next_attempt_at)
        VALUES ('fix','issue_comment','owner/repo',1,'2','author',?1,'fix',?2,?2,'deferred',?2,?2,'execution','9999-01-01T00:00:00.000Z')",(&parsed.digest,&at)).unwrap();
    assert!(
        !db.claim_poll_command(
            PollClaim {
                key,
                command: &parsed,
                actor: "author",
                head: &head,
                created_at: &at,
                token: "poll"
            },
            &at
        )
        .unwrap()
    );
    db.connection()
        .execute(
            "UPDATE webhook_deliveries SET next_attempt_at=NULL WHERE delivery_id='fix'",
            [],
        )
        .unwrap();
    let state = Mutex::new(db);
    let options = json!({"post":true,"fix_agent":true});
    let overrides = ModelStats::default();
    let policies = [WorkerPolicy {
        repo: "owner/repo".into(),
        expected_bot_login: "revu[bot]".into(),
        teachers: Default::default(),
        max_age_hours: 24.0,
    }];
    let handler = handler(WebhookMode::Execute, 4096, 100, 10);
    let stop = CancellationToken::new();
    let host = |_: &str| {
        Some(CommandHost {
            config: &config,
            config_dir: &fixture.xdg_config,
            repo: &options,
            checkout: &fixture.repo,
            state_path: &fixture.state,
            tmp: fixture.root(),
            home: Some(&fixture.home),
            env: &env,
            overrides: &overrides,
            provider: &vcs,
            cancel: &stop,
        })
    };
    let finished = async {
        loop {
            if state.lock().unwrap().webhook_status().unwrap().counts["done"] == 1 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        stop.cancel();
    };
    let (result, ()) = tokio::time::timeout(Duration::from_secs(5), async {
        tokio::join!(
            Box::pin(run_command_worker(
                &handler,
                &state,
                &vcs,
                "worker",
                &policies,
                &stop,
                WebhookMode::Execute,
                &host
            )),
            finished
        )
    })
    .await
    .unwrap();
    result.unwrap();
    let mut db = state.into_inner().unwrap();
    let receipt = db.command_receipt(key).unwrap().unwrap();
    assert_eq!(receipt.status, "completed");
    assert_eq!(receipt.reply.as_deref(), Some("No open revu findings."));
    assert!(receipt.dispatched_at.is_some());
    assert!(receipt.reply_posted_at.is_some());
    assert!(
        !db.claim_poll_command(
            PollClaim {
                key,
                command: &parsed,
                actor: "author",
                head: &head,
                created_at: &at,
                token: "late-poll"
            },
            &at
        )
        .unwrap()
    );
    let post: serde_json::Value =
        serde_json::from_slice(&fs::read(fixture.root().join("reply")).unwrap()).unwrap();
    assert_eq!(
        post["body"],
        "No open revu findings.\n\n<!-- revu:command-reply:2 -->"
    );
    let calls = fs::read_to_string(fixture.root().join("calls")).unwrap();
    assert_eq!(
        calls
            .lines()
            .filter(|line| line.contains("issues/1/comments --method POST"))
            .count(),
        1
    );
    assert!(!calls.contains("git/refs"));
}

#[cfg(unix)]
#[test]
fn service_webhook_fractional_config_age_expires_before_remote_lookup() {
    run_worker_case(|| async {
        use revu_core::config::parse_config;
        use revu_engine::webhook::{SERVICE_LEASE, WorkerPolicy, run_command_worker};
        use tokio_util::sync::CancellationToken;
        let case = TestContext::new().unwrap();
        let config = parse_config(
            "[webhook]\nmax_command_age_hours=0.5",
            Some(&case.home),
            &case.repo,
        )
        .unwrap();
        let no_gh = case.root().join("missing-gh");
        let vcs = revu_engine::vcs::Gh::new(no_gh.as_os_str(), &Default::default());
        let state = Mutex::new(StateDb::open(&case.state).unwrap());
        let handler = handler(WebhookMode::AckOnly, 4096, 100, 10);
        let owner = "fractional-age-worker";
        let now = chrono::Utc::now();
        let stamp = |t: chrono::DateTime<chrono::Utc>| {
            t.to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
        };
        assert!(
            state
                .lock()
                .unwrap()
                .acquire_service_lease(SERVICE_LEASE, owner, &stamp(now))
                .unwrap()
        );
        outcome(
            send(&handler, &state, "fractional", event(1, 2)).await,
            202,
            "observed",
        );
        state
            .lock()
            .unwrap()
            .connection()
            .execute(
                "UPDATE webhook_deliveries SET created_at=?1",
                [stamp(now - chrono::Duration::minutes(45))],
            )
            .unwrap();
        let policies = [WorkerPolicy {
            repo: "owner/repo".into(),
            expected_bot_login: "revu[bot]".into(),
            teachers: Default::default(),
            max_age_hours: config["webhook"]["max_command_age_hours"].as_f64().unwrap(),
        }];
        let stop = CancellationToken::new();
        let settled = async {
            loop {
                if state.lock().unwrap().webhook_status().unwrap().counts["expired"] == 1 {
                    stop.cancel();
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        };
        let (result, ()) = tokio::time::timeout(revu_core::test_support::TEST_WATCHDOG, async {
            tokio::join!(
                Box::pin(run_command_worker(
                    &handler,
                    &state,
                    &vcs,
                    owner,
                    &policies,
                    &stop,
                    WebhookMode::AckOnly,
                    &|_| None
                )),
                settled
            )
        })
        .await
        .unwrap();
        result.unwrap();
    });
}

#[cfg(unix)]
#[test]
fn service_webhook_ack_worker_revalidates_and_recovers_ambiguous_eyes() {
    run_worker_case(ack_worker_recovers_ambiguous_eyes);
}

#[cfg(unix)]
async fn ack_worker_recovers_ambiguous_eyes() {
    use revu_engine::webhook::{SERVICE_LEASE, WorkerPolicy, run_command_worker};
    use std::{collections::HashSet, fs, os::unix::fs::PermissionsExt, sync::Arc};
    use tokio_util::sync::CancellationToken;

    let case = TestContext::new().unwrap();
    let script = case.root().join("fake-gh");
    let trace = case.root().join("calls");
    let at = chrono::DateTime::<chrono::Utc>::from(std::time::SystemTime::now())
        .to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    let live = |id, body: &str, author| {
        json!({"id":id,"body":body,"user":{"login":author,"type":"User"},"author_association":"OWNER","created_at":at,"updated_at":at}).to_string()
    };
    let pull = json!({"number":1,"baseRefName":"main","baseRefOid":"a".repeat(40),"headRefName":"branch","headRefOid":"b".repeat(40),"author":{"login":"author"},"state":"OPEN"});
    fs::write(
        &script,
        format!(
            r#"#!/bin/sh
printf '%s\n' "$*" >> '{}'
case "$*" in
'pr view '*) printf '%s\n' '{pull}' ;;
'api --method GET repos/owner/repo/issues/comments/2') printf '%s\n' '{}' ;;
'api repos/owner/repo/issues/comments/2/reactions --method POST'*)
    case "$(/bin/cat)" in
    *eyes*) printf '%s\n' 'response lost' >&2; exit 1 ;;
    *confused*) printf '%s\n' '{{"id":44}}' ;;
    *) exit 98 ;;
    esac ;;
'api repos/owner/repo/issues/1/comments --method POST'*) /bin/cat > '{}'; printf '%s\n' '{}' ;;
'api repos/owner/repo/issues/comments/2/reactions/33 --method DELETE'*) printf '{{}}\n' ;;
'api --method GET repos/owner/repo/issues/comments/2/reactions '*content=eyes)
    if [ -f '{}' ]; then
        printf '%s\n' '[{{"id":99,"content":"eyes","user":{{"login":"someone-else"}}}},{{"id":33,"content":"eyes","user":{{"login":"Revu[bot]"}}}}]'
    else
        : > '{}'
        printf '[]\n'
    fi ;;
'api --method GET repos/owner/repo/issues/comments/2/reactions '*content=confused) printf '[]\n' ;;
'api --method GET repos/owner/repo/issues/comments/2/reactions '*content=confused) printf '[]\n' ;;
*) exit 97 ;;
esac
"#,
            trace.display(),
            live(2, "@revu review\nLive edit", "author"),
            case.root().join("reply-input").display(),
            live(9, "fixture reply", "revu[bot]"),
            case.root().join("eyes-listed").display(),
            case.root().join("eyes-listed").display()
        ),
    )
    .unwrap();
    fs::set_permissions(&script, fs::Permissions::from_mode(0o700)).unwrap();
    let vcs = revu_engine::vcs::Gh::new(script.as_os_str(), &Default::default());
    let state = Arc::new(Mutex::new(StateDb::open(&case.state).unwrap()));
    let handler = handler(WebhookMode::AckOnly, 4096, 100, 10);
    let owner = "fixture-worker";
    assert!(
        state
            .lock()
            .unwrap()
            .acquire_service_lease(SERVICE_LEASE, owner, &at)
            .unwrap()
    );
    outcome(
        send(&handler, &state, "ack", event(1, 2)).await,
        202,
        "observed",
    );
    state
        .lock()
        .unwrap()
        .connection()
        .execute("UPDATE webhook_deliveries SET created_at=?1", [&at])
        .unwrap();
    let policies = [WorkerPolicy {
        repo: "owner/repo".into(),
        expected_bot_login: "revu[bot]".into(),
        teachers: HashSet::new(),
        max_age_hours: 24.0,
    }];
    let stop = CancellationToken::new();
    let finished = async {
        loop {
            let closed = {
                let state = state.lock().unwrap();
                state.webhook_status().unwrap().counts["done"] == 1
                    && state
                        .connection()
                        .query_row("SELECT acked_at IS NOT NULL FROM pr_commands", [], |r| {
                            r.get::<_, bool>(0)
                        })
                        .unwrap()
            };
            if closed {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        outcome(
            send(&handler, &state, "ack", event(1, 2)).await,
            200,
            "duplicate",
        );
        stop.cancel();
    };
    let (result, ()) = tokio::time::timeout(Duration::from_secs(6), async {
        tokio::join!(
            Box::pin(run_command_worker(
                &handler,
                &state,
                &vcs,
                owner,
                &policies,
                &stop,
                WebhookMode::AckOnly,
                &|_| None,
            )),
            finished
        )
    })
    .await
    .unwrap();
    result.unwrap();
    let calls = fs::read_to_string(trace).unwrap();
    assert_eq!(
        calls
            .lines()
            .filter(|line| line.starts_with("api repos/owner/repo/issues/1/comments --method POST"))
            .count(),
        1
    );
    assert_eq!(
        calls
            .lines()
            .filter(|line| line
                .starts_with("api repos/owner/repo/issues/comments/2/reactions/33 --method DELETE"))
            .count(),
        1
    );
    let reply = fs::read_to_string(case.root().join("reply-input")).unwrap();
    let reply: serde_json::Value = serde_json::from_str(&reply).unwrap();
    assert_eq!(
        reply["body"],
        "revu received `@revu review`; execution disabled (ack-only mode).\n\n<!-- revu:command-reply:2 -->"
    );
    let state = state.lock().unwrap();
    let (status, digest, generation, acked): (String, String, i64, bool) = state
        .connection()
        .query_row(
            "SELECT status,body_digest,webhook_claim_generation,acked_at IS NOT NULL FROM pr_commands",
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .unwrap();
    assert!(acked);
    assert!(state.connection().query_row(
        "SELECT removed_at IS NOT NULL AND deleted_reaction_id='33' FROM pr_command_reactions WHERE content='eyes'",
        [], |r| r.get::<_, bool>(0),
    ).unwrap());
    assert!(!calls.contains("reactions/99 --method DELETE"));
    assert_eq!(
        calls
            .lines()
            .filter(|line| line.ends_with("content=eyes"))
            .count(),
        2
    );
    assert_eq!(status, "refused");
    assert_eq!(generation, 2);
    assert_eq!(
        digest,
        revu_engine::feedback::commands::command_digest("@revu review")
    );
}

#[cfg(unix)]
#[test]
fn service_webhook_ack_worker_restart_reconciles_reply_or_reports_expiry() {
    run_worker_case(ack_worker_recovers_reply);
}

#[cfg(unix)]
async fn ack_worker_recovers_reply() {
    use revu_engine::webhook::{SERVICE_LEASE, WorkerPolicy, run_command_worker};
    use std::{fs, os::unix::fs::PermissionsExt};
    use tokio_util::sync::CancellationToken;

    for (remotely_posted, window_expired, permanent) in [
        (true, false, false),
        (false, false, false),
        (false, false, true),
        (false, true, false),
    ] {
        let case = TestContext::new().unwrap();
        let script = case.root().join("fake-gh");
        let trace = case.root().join("calls");
        let clock = chrono::DateTime::<chrono::Utc>::from(std::time::SystemTime::now());
        let at = clock.to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        let expired = (clock - chrono::Duration::hours(25))
            .to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        let reply = "revu received `@revu review`; execution disabled (ack-only mode).";
        let remote = json!([[{
            "id": 9, "body": format!("{reply}\n\n<!-- revu:command-reply:2 -->"),
            "user": {"login": "revu[bot]", "type": "Bot"}, "author_association": "NONE",
            "created_at": at, "updated_at": at,
        }]]);
        fs::write(
            &script,
            format!(
                r#"#!/bin/sh
printf '%s\n' "$*" >> '{}'
case "$*" in
'api --method GET repos/owner/repo/issues/1/comments '*) printf '%s\n' '{}' ;;
'api repos/owner/repo/issues/1/comments --method POST'*) /bin/cat > /dev/null; printf '%s\n' '{}' >&2; exit 1 ;;
'api --method GET repos/owner/repo/issues/comments/2/reactions '*content=confused) printf '[]\n' ;;
'api repos/owner/repo/issues/comments/2/reactions --method POST'*) /bin/cat > /dev/null; printf '%s\n' '{{"id":44}}' ;;
*) exit 97 ;;
esac
"#,
                trace.display(),
                if remotely_posted {
                    remote.to_string()
                } else {
                    "[[]]".into()
                },
                if permanent { "HTTP 403: conversation locked" } else { "HTTP 502: temporarily unavailable" },
            ),
        )
        .unwrap();
        fs::set_permissions(&script, fs::Permissions::from_mode(0o700)).unwrap();
        let vcs = revu_engine::vcs::Gh::new(script.as_os_str(), &Default::default());
        // Durable snapshot after the POST was dispatched but before its result was saved.
        {
            let state = StateDb::open(&case.state).unwrap();
            let db = state.connection();
            let started = if window_expired { &expired } else { &at };
            db.execute(
                "INSERT INTO prs(repo,number,updated_at) VALUES ('owner/repo',1,?1)",
                [started],
            )
            .unwrap();
            db.execute("INSERT INTO pr_commands(repo,pr,comment_id,command,actor,target_head,body_digest,created_at,updated_at,status,reply,reply_kind,execution_lane,delivery_started_at,reply_attempted_at,delivery_attempts,next_delivery_at)
                VALUES ('owner/repo',1,'2','review','author',?1,?2,?3,?3,'refused',?4,'text','webhook',?3,?3,1,?3)",
                ["b".repeat(40).as_str(), "d".repeat(64).as_str(), started, reply]).unwrap();
        }
        let state = Mutex::new(StateDb::open(&case.state).unwrap());
        let handler = handler(WebhookMode::AckOnly, 4096, 100, 10);
        let owner = "restarted-worker";
        assert!(
            state
                .lock()
                .unwrap()
                .acquire_service_lease(SERVICE_LEASE, owner, &at)
                .unwrap()
        );
        let policies = [WorkerPolicy {
            repo: "owner/repo".into(),
            expected_bot_login: "revu[bot]".into(),
            teachers: Default::default(),
            max_age_hours: 24.0,
        }];
        let stop = CancellationToken::new();
        let settled = async {
            loop {
                let finished = state
                    .lock()
                    .unwrap()
                    .connection()
                    .query_row(
                        "SELECT acked_at IS NOT NULL OR stuck_at IS NOT NULL OR delivery_error IS NOT NULL FROM pr_commands",
                        [],
                        |r| r.get::<_, bool>(0),
                    )
                    .unwrap();
                if finished {
                    stop.cancel();
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        };
        // This only guards fixture subprocess I/O against a hang; the worker
        // has no six-second delivery commitment. Keep the receipt assertions
        // below and include the fake gh trace if it never settles.
        let (result, ()) = tokio::time::timeout(revu_core::test_support::TEST_WATCHDOG, async {
            tokio::join!(
                Box::pin(run_command_worker(
                    &handler,
                    &state,
                    &vcs,
                    owner,
                    &policies,
                    &stop,
                    WebhookMode::AckOnly,
                    &|_| None,
                )),
                settled
            )
        })
        .await
        .unwrap_or_else(|_| panic!("worker did not settle (posted={remotely_posted}, expired={window_expired}, permanent={permanent}); calls: {:?}", fs::read_to_string(&trace)));
        result.unwrap();
        let calls = fs::read_to_string(trace).unwrap();
        assert!(calls.contains("api --method GET repos/owner/repo/issues/1/comments "));
        let should_retry = !remotely_posted && !window_expired;
        assert_eq!(
            calls
                .lines()
                .filter(
                    |line| line.starts_with("api repos/owner/repo/issues/1/comments --method POST")
                )
                .count(),
            usize::from(should_retry)
        );
        let state = state.lock().unwrap();
        let (id, attempts, due, error): (Option<String>, u32, Option<String>, Option<String>) = state
            .connection()
            .query_row(
                "SELECT reply_comment_id,delivery_attempts,next_delivery_at,delivery_error FROM pr_commands",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .unwrap();
        assert_eq!(attempts, 1 + u32::from(should_retry));
        assert_eq!(due.is_some(), should_retry && !permanent);
        let status = state.webhook_status().unwrap();
        if should_retry && permanent {
            assert!(id.is_none());
            assert_eq!(status.stuck.len(), 1);
            assert_eq!(status.stuck[0].comment_id, "2");
            assert_eq!(error.as_deref(), Some("Command reply write failed"));
            continue;
        }
        if should_retry {
            assert!(id.is_none());
            assert!(status.stuck.is_empty());
            assert_eq!(error.as_deref(), Some("Command reply write failed"));
            assert!(due.as_deref().is_some_and(|due| due > at.as_str()));
            continue;
        }
        if remotely_posted {
            assert_eq!(id.as_deref(), Some("9"));
            assert!(status.stuck.is_empty());
        } else {
            assert!(id.is_none());
            assert_eq!(status.stuck.len(), 1);
            assert_eq!(status.stuck[0].comment_id, "2");
            assert_eq!(
                status.stuck[0].reason.as_deref(),
                Some("Command reply retry window expired")
            );
        }
    }
}

#[cfg(unix)]
#[test]
fn service_webhook_secret_private_and_no_final_symlink() {
    use std::{
        fs,
        os::unix::fs::{PermissionsExt, symlink},
    };
    let case = TestContext::new().unwrap();
    let path = case.root().join("private");
    fs::write(&path, b"offline-fixture\r\n").unwrap();
    fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();
    let secret = load_webhook_secret(&path).unwrap();
    assert!(revu_engine::webhook::verify_signature(
        b"{}",
        Some(&sign(b"{}")),
        &secret
    ));
    let link = case.root().join("link");
    symlink(&path, &link).unwrap();
    assert!(load_webhook_secret(&link).is_err());
    fs::set_permissions(&path, fs::Permissions::from_mode(0o640)).unwrap();
    assert!(load_webhook_secret(&path).is_err());
    fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();
    fs::write(&path, b" \n").unwrap();
    assert!(load_webhook_secret(&path).is_err());
    assert!(load_webhook_secret(case.root()).is_err());
}

#[test]
fn service_webhook_retry_preserves_result_and_only_rearms_retired_cleanup() {
    let mut state = StateDb::open(":memory:").unwrap();
    let c = state.connection();
    c.execute_batch("INSERT INTO prs(repo,number,updated_at) VALUES ('owner/repo',1,'2026-12-16T12:00:00.000Z');
        INSERT INTO pr_commands(repo,pr,comment_id,command,actor,target_head,body_digest,created_at,updated_at,status,result,retirement_reason,stuck_at) VALUES ('owner/repo',1,'2','review','actor','','','2026-12-16T12:00:00.000Z','2026-12-16T12:00:00.000Z','completed','old result','unconfigured','2026-12-16T12:00:00.000Z');
        INSERT INTO command_effects (repo,pr,comment_id,effect,started_at,attempts,stuck_at) VALUES
        ('owner/repo',1,'2','eyes-delete','2026-12-16T12:00:00.000Z',4,'2026-12-16T12:00:00.000Z'),
        ('owner/repo',1,'2','ack-add','2026-12-16T12:00:00.000Z',4,'2026-12-16T12:00:00.000Z');").unwrap();
    let retry = |state: &mut StateDb| {
        retry_delivery(
            state,
            RetryCoordinates::parse("OWNER/REPO", "1", "2").unwrap(),
        )
        .unwrap()
    };
    let at = chrono::DateTime::<chrono::Utc>::from(std::time::SystemTime::now())
        .to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    state.connection().execute("INSERT INTO command_effect_leases(repo,pr,comment_id,owner,renewed_at) VALUES ('owner/repo',1,'2','active-op',?1)", [&at]).unwrap();
    assert_eq!(retry(&mut state), RetryResult::InProgress);
    assert_eq!(state.webhook_status().unwrap().stuck.len(), 1);
    state
        .connection()
        .execute(
            "DELETE FROM command_effect_leases WHERE owner='active-op'",
            [],
        )
        .unwrap();
    assert_eq!(retry(&mut state), RetryResult::Rearmed);
    let evidence = state
        .connection()
        .query_row(
            "SELECT result,status,retirement_reason FROM pr_commands",
            [],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                ))
            },
        )
        .unwrap();
    assert_eq!(
        evidence,
        (
            "old result".into(),
            "completed".into(),
            "unconfigured".into()
        )
    );
    for (effect, attempts) in [("eyes-delete", 0), ("ack-add", 4)] {
        assert_eq!(
            state
                .connection()
                .query_row(
                    "SELECT attempts FROM command_effects WHERE effect=?1",
                    [effect],
                    |r| r.get::<_, u32>(0)
                )
                .unwrap(),
            attempts
        );
    }
}

#[test]
fn service_webhook_status_projects_twenty_recent_and_public_deferred_reason() {
    let state = StateDb::open(":memory:").unwrap();
    let conn = state.connection();
    for id in 1..=23 {
        conn.execute("INSERT INTO webhook_deliveries(delivery_id,event,repo,pr,comment_id,actor,body_digest,command,created_at,received_at,status,updated_at,retry_phase,last_error) VALUES (?1,'issue_comment','owner/repo',1,?1,'actor-private','digest-private','review','2026-12-16T12:00:00.000Z','2026-12-16T12:00:00.000Z',?2,'2026-12-16T12:00:00.000Z','metadata','raw-private')", (&format!("{id:02}"),if id==1 {"deferred"} else {"observed"})).unwrap();
    }
    let status = state.webhook_status().unwrap();
    assert_eq!(status.counts["observed"], 22);
    assert_eq!(status.counts["deferred"], 1);
    assert_eq!(status.recent.len(), 20);
    assert_eq!(status.recent.first().unwrap().delivery_id, "01");
    assert_eq!(status.recent.last().unwrap().delivery_id, "20");
    assert_eq!(status.deferred[0].reason, "pr_metadata_retry");
    let output = serde_json::to_string(&status).unwrap();
    for private in [
        "actor-private",
        "digest-private",
        "raw-private",
        "last_error",
        "signature",
    ] {
        assert!(!output.contains(private));
    }
    assert_eq!(
        conn.query_row("SELECT COUNT(*) FROM webhook_deliveries", [], |r| r
            .get::<_, i64>(0))
            .unwrap(),
        23
    );
}

#[test]
fn service_webhook_cli_status_and_retry_oracle() {
    let specs = [
        include_str!(
            "../../../../parity/service/service_webhook/expected/service_webhook_status_default.json"
        ),
        include_str!(
            "../../../../parity/service/service_webhook/expected/service_webhook_status_text.json"
        ),
        include_str!(
            "../../../../parity/service/service_webhook/expected/service_webhook_status_invalid.json"
        ),
        include_str!(
            "../../../../parity/service/service_webhook/expected/service_webhook_retry_invalid.json"
        ),
        include_str!(
            "../../../../parity/service/service_webhook/expected/service_webhook_retry_missing.json"
        ),
        include_str!(
            "../../../../parity/service/service_webhook/expected/service_webhook_serve_conflict.json"
        ),
    ];
    for raw in specs {
        let spec: support::CliGolden = serde_json::from_str(raw).unwrap();
        support::assert_cli(&spec, &spec.args);
        if spec.args.get(2).is_some_and(|arg| arg == "--output-format") {
            let mut alias = spec.args.clone();
            alias[2] = "--format".into();
            support::assert_cli(&spec, &alias);
        }
    }
}
