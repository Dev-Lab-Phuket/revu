#[path = "support/codex_fixture.rs"]
mod fixture;

use base64::{
    Engine,
    engine::general_purpose::{STANDARD_NO_PAD, URL_SAFE_NO_PAD},
};
use revu_engine::runner::{
    codex_auth::{AuthError, LoginUi, login},
    codex_auth_lock::CodexAuthMutation,
    codex_credentials::{CodexCredentialStore, CodexExecutionContext, PersistenceStep},
    codex_oauth::{CLIENT_ID, OAuthError, REDIRECT_URI, ROTATION_WARNING},
    codex_refresh::{CodexAuthTask, RefreshError},
    http::HttpClient,
};
use sha2::{Digest, Sha256};
use std::{
    cell::RefCell, collections::HashMap, future::pending, net::SocketAddr, sync::Arc,
    time::Duration,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    time::{Instant, timeout},
};
use tokio_util::sync::CancellationToken;
use url::Url;

const NOW: i64 = 1_800_000;
fn now() -> i64 {
    NOW
}
fn deadline() -> Instant {
    Instant::now() + Duration::from_secs(5)
}
fn auth(f: &fixture::CodexFixture) -> CodexCredentialStore {
    CodexCredentialStore::new(
        &f.auth_file,
        &f.context.home,
        &[],
        CodexExecutionContext::OwnerLocal,
    )
    .unwrap()
}
fn token_reply(seconds: serde_json::Value) -> Vec<u8> {
    let payload = STANDARD_NO_PAD
        .encode(br#"{"https://api.openai.com/auth":{"chatgpt_account_id":"short"}}"#);
    serde_json::to_vec(&serde_json::json!({"access_token": format!("x.{payload}.x"), "refresh_token": "rotated", "expires_in": seconds})).unwrap()
}
fn decode(value: &[u8]) -> HashMap<String, String> {
    url::form_urlencoded::parse(value).into_owned().collect()
}

#[derive(Clone, Copy)]
enum Mode {
    Callback,
    Manual,
    WrongManualState,
    BrowserRefused,
    AwaitCancellation,
}
struct Ui {
    mode: Mode,
    events: RefCell<Vec<&'static str>>,
    url: RefCell<Option<Url>>,
    listener: RefCell<Option<TcpListener>>,
    callback: SocketAddr,
}
impl Ui {
    fn new(mode: Mode, callback: SocketAddr, listener: Option<TcpListener>) -> Self {
        Self {
            mode,
            events: RefCell::default(),
            url: RefCell::default(),
            listener: RefCell::new(listener),
            callback,
        }
    }
}

async fn local_listener() -> TcpListener {
    TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))
        .await
        .unwrap()
}
impl LoginUi for Ui {
    async fn callback_listener(&self) -> Option<TcpListener> {
        let listener = self.listener.borrow_mut().take();
        if matches!(self.mode, Mode::Manual) {
            let error = TcpListener::bind(self.callback).await.unwrap_err();
            assert_eq!(error.kind(), std::io::ErrorKind::AddrInUse);
            None
        } else {
            listener
        }
    }

    fn warning(&self, text: &str) {
        assert_eq!(text, ROTATION_WARNING);
        self.events.borrow_mut().push("warning");
    }
    async fn authorize(&self, value: &str) -> Result<(), OAuthError> {
        assert_eq!(&*self.events.borrow(), &["warning"]);
        self.events.borrow_mut().push("browser");
        let url = Url::parse(value).unwrap();
        let params = url.query_pairs().into_owned().collect::<HashMap<_, _>>();
        *self.url.borrow_mut() = Some(url);
        if matches!(self.mode, Mode::BrowserRefused) {
            return Err(OAuthError::Browser);
        }
        if matches!(self.mode, Mode::Callback) {
            for (path, status) in [
                (format!("/other?code=x&state={}", params["state"]), "404"),
                ("/auth/callback?code=x".into(), "400"),
                ("/auth/callback?code=x&state=wrong".into(), "400"),
                (format!("/auth/callback?state={}", params["state"]), "400"),
                (
                    format!(
                        "/auth/callback?error=denied&code=x&state={}",
                        params["state"]
                    ),
                    "400",
                ),
                (
                    format!("/auth/callback?code=code%2B%26&state={}", params["state"]),
                    "200",
                ),
            ] {
                let mut socket = TcpStream::connect(self.callback).await.unwrap();
                socket
                    .write_all(format!("GET {path} HTTP/1.1\r\nHost: localhost\r\n\r\n").as_bytes())
                    .await
                    .unwrap();
                let mut reply = String::new();
                socket.read_to_string(&mut reply).await.unwrap();
                assert!(reply.starts_with(&format!("HTTP/1.1 {status}")));
                assert!(!reply.contains("denied") && !reply.contains("code%2B"));
            }
        }
        Ok(())
    }
    async fn read_hidden(&self) -> Result<String, OAuthError> {
        assert_eq!(&*self.events.borrow(), &["warning", "browser"]);
        self.events.borrow_mut().push("manual");
        match self.mode {
            Mode::Manual => Ok("code+&".into()),
            Mode::WrongManualState => Ok(format!("{REDIRECT_URI}?code=secret&state=wrong")),
            _ => pending().await,
        }
    }
}

#[tokio::test]
async fn codex_auth_callback_and_manual_entry_use_original_pkce_and_exact_form() {
    let fixture = fixture::CodexFixture::new().unwrap();
    fixture.seed_credentials(b"corrupt credentials").unwrap();
    let store = auth(&fixture);
    let server = fixture::http::Fixture::bind().await;
    let client = HttpClient::with_codex_fixture_origin(&server.url()).unwrap();
    let mut states = Vec::new();
    for mode in [
        Mode::Callback,
        Mode::Manual,
        Mode::WrongManualState,
        Mode::BrowserRefused,
    ] {
        let listener = local_listener().await;
        let address = listener.local_addr().unwrap();
        // Use a genuinely occupied port without depending on the owner's OAuth port.
        let (listener, occupied) = if matches!(mode, Mode::Manual) {
            (None, Some(listener))
        } else {
            (Some(listener), None)
        };
        let ui = Ui::new(mode, address, listener);
        let cancel = CancellationToken::new();
        let login = login(&store, &client, &ui, deadline(), &cancel, now, None);
        if matches!(mode, Mode::Callback | Mode::Manual) {
            let (result, ()) = tokio::join!(login, async {
                let (mut socket, request) = fixture::accept(&server).await;
                assert_eq!(request.path, "/oauth/token");
                assert_eq!(request.method, "POST");
                assert_eq!(
                    request.headers["content-type"],
                    "application/x-www-form-urlencoded"
                );
                let form = decode(&request.body);
                assert_eq!(form.len(), 5);
                assert_eq!(form["grant_type"], "authorization_code");
                assert_eq!(form["client_id"], CLIENT_ID);
                assert_eq!(form["code"], "code+&");
                assert_eq!(form["redirect_uri"], REDIRECT_URI);
                let verifier = &form["code_verifier"];
                assert_eq!(URL_SAFE_NO_PAD.decode(verifier).unwrap().len(), 32);
                let url = ui.url.borrow().clone().unwrap();
                assert_eq!(
                    url.origin().ascii_serialization(),
                    "https://auth.openai.com"
                );
                assert_eq!(url.path(), "/oauth/authorize");
                let params = url.query_pairs().into_owned().collect::<HashMap<_, _>>();
                for (key, value) in [
                    ("response_type", "code"),
                    ("client_id", CLIENT_ID),
                    ("scope", "openid profile email offline_access"),
                    ("redirect_uri", REDIRECT_URI),
                    ("code_challenge_method", "S256"),
                    ("id_token_add_organizations", "true"),
                    ("codex_cli_simplified_flow", "true"),
                    ("originator", "revu"),
                ] {
                    assert_eq!(params[key], value);
                }
                assert_eq!(
                    params["code_challenge"],
                    URL_SAFE_NO_PAD.encode(Sha256::digest(verifier))
                );
                assert_eq!(params["state"].len(), 32);
                assert!(!states.contains(&params["state"]));
                states.push(params["state"].clone());
                fixture::http::reply(
                    &mut socket,
                    "200 OK",
                    "",
                    &token_reply(serde_json::json!(60)),
                )
                .await
                .unwrap();
            });
            result.unwrap();
            let credentials = store.snapshot().unwrap().unwrap().credentials;
            assert_eq!(credentials.expires, NOW as f64 + 60_000.0);
            assert_eq!(credentials.account_id.as_deref(), Some("short"));
        } else {
            let before = store.snapshot().unwrap().unwrap();
            assert!(login.await.is_err());
            assert!(store.snapshot().unwrap().unwrap().same_generation(&before));
        }
        drop(occupied);
        assert!(TcpStream::connect(address).await.is_err());
        assert!(
            timeout(Duration::from_millis(30), server.accept())
                .await
                .is_err()
        );
    }
    let listener = local_listener().await;
    let address = listener.local_addr().unwrap();
    let ui = Ui::new(Mode::AwaitCancellation, address, Some(listener));
    let cancel = CancellationToken::new();
    let before = store.snapshot().unwrap().unwrap();
    let (result, ()) = tokio::join!(
        login(&store, &client, &ui, deadline(), &cancel, now, None),
        async {
            let mut stream = TcpStream::connect(address).await.unwrap();
            stream
                .write_all(b"GET /auth/callback HTTP/1.1\r\n")
                .await
                .unwrap();
            cancel.cancel();
            let mut buf = [0u8; 1];
            assert!(matches!(
                timeout(Duration::from_secs(1), stream.read(&mut buf)).await,
                Ok(Ok(0) | Err(_))
            ));
        }
    );
    assert!(result.is_err());
    assert!(TcpStream::connect(address).await.is_err());
    assert!(store.snapshot().unwrap().unwrap().same_generation(&before));
    assert!(
        timeout(Duration::from_millis(30), server.accept())
            .await
            .is_err()
    );
}

fn seed(f: &fixture::CodexFixture, remaining_ms: i64) {
    f.seed_credentials(serde_json::to_string(&serde_json::json!({"access": "test", "refresh": "current", "expires": NOW + remaining_ms})).unwrap().as_bytes()).unwrap();
}

#[tokio::test]
async fn codex_auth_exact_proactive_threshold_without_reactive_or_new_generation() {
    for (remaining, should_exchange) in [(300_001, false), (300_000, true), (299_999, true)] {
        let f = fixture::CodexFixture::new().unwrap();
        seed(&f, remaining);
        let s = auth(&f);
        let server = fixture::http::Fixture::bind().await;
        let task = CodexAuthTask::new(
            s.clone(),
            Arc::new(HttpClient::with_codex_fixture_origin(&server.url()).unwrap()),
        )
        .with_clock(now);
        let cancel = CancellationToken::new();
        let before = s.snapshot().unwrap().unwrap();
        let (result, ()) = tokio::join!(task.acquire(deadline(), &cancel), async {
            if should_exchange {
                let (mut socket, request) = fixture::accept(&server).await;
                let form = decode(&request.body);
                assert_eq!(form.len(), 3);
                assert_eq!(form["grant_type"], "refresh_token");
                assert_eq!(form["client_id"], CLIENT_ID);
                assert_eq!(form["refresh_token"], "current");
                fixture::http::reply(
                    &mut socket,
                    "200 OK",
                    "",
                    &token_reply(serde_json::json!(600)),
                )
                .await
                .unwrap();
            }
        });
        let result = result.unwrap();
        assert_eq!(result.same_generation(&before), !should_exchange);
        assert!(!task.reactive_refresh_used());
        assert!(
            timeout(Duration::from_millis(30), server.accept())
                .await
                .is_err()
        );
    }
}

#[tokio::test]
async fn codex_auth_invalid_or_refused_refresh_does_not_replace_record_or_retry() {
    let malformed = b"secret fixture, not JSON".to_vec();
    let cases = [
        ("403 Forbidden", "", malformed.clone()),
        (
            "302 Found",
            "Location: http://127.0.0.1:1/refused\r\n",
            malformed.clone(),
        ),
        ("200 OK", "", malformed),
        ("200 OK", "", token_reply(serde_json::json!("600"))),
        ("200 OK", "", token_reply(serde_json::json!(0))),
        (
            "200 OK",
            "",
            br#"{"access_token":"fixture","refresh_token":"rotated","expires_in":600}"#.to_vec(),
        ),
        ("200 OK", "", vec![b'x'; 65_537]),
    ];
    let cases = cases.map(|(status, headers, reply)| (status, headers, reply, false));
    let save_failure = ("200 OK", "", token_reply(serde_json::json!(600)), true);
    for (status, headers, reply, fail_save) in cases.into_iter().chain([save_failure]) {
        let f = fixture::CodexFixture::new().unwrap();
        seed(&f, 0);
        let mut store = auth(&f);
        if fail_save {
            store = store.with_fault(|step| step == PersistenceStep::Rename);
        }
        let before = std::fs::read(&f.auth_file).unwrap();
        let server = fixture::http::Fixture::bind().await;
        let task = CodexAuthTask::new(
            store.clone(),
            Arc::new(HttpClient::with_codex_fixture_origin(&server.url()).unwrap()),
        )
        .with_clock(now);
        let cancel = CancellationToken::new();
        let (result, ()) = tokio::join!(task.acquire(deadline(), &cancel), async {
            let (mut socket, _) = fixture::accept(&server).await;
            let _ = fixture::http::reply(&mut socket, status, headers, &reply).await;
        });
        if fail_save {
            let Err(error @ RefreshError::SaveRotation) = result else {
                panic!("expected save failure")
            };
            assert!(
                error
                    .to_string()
                    .contains("run `revu auth login openai-codex`")
            );
        } else {
            assert!(matches!(result, Err(RefreshError::Expired)));
        }
        assert_eq!(std::fs::read(&f.auth_file).unwrap(), before);
        assert!(matches!(
            task.acquire(deadline(), &cancel).await,
            Err(RefreshError::Expired)
        ));
        assert!(
            timeout(Duration::from_millis(25), server.accept())
                .await
                .is_err()
        );
    }
}

#[tokio::test]
async fn codex_auth_saves_rotation_even_if_access_expires_before_use() {
    use std::sync::atomic::{AtomicUsize, Ordering};

    let f = fixture::CodexFixture::new().unwrap();
    seed(&f, 0);
    let store = auth(&f);
    let server = fixture::http::Fixture::bind().await;
    let reads = AtomicUsize::new(0);
    let client = HttpClient::with_codex_fixture_origin(&server.url())
        .unwrap()
        .with_codex_fixture_clock(move || {
            // Keep the initial read and reply validation at NOW; then expire the reply.
            if reads.fetch_add(1, Ordering::Relaxed) < 2 {
                NOW
            } else {
                NOW + 1000
            }
        });
    let task = CodexAuthTask::new(store.clone(), Arc::new(client));
    let cancel = CancellationToken::new();
    let reply = token_reply(serde_json::json!(1));
    let (result, ()) = tokio::join!(task.acquire(deadline(), &cancel), async {
        let (mut socket, request) = fixture::accept(&server).await;
        assert_eq!(request.path, "/oauth/token");
        fixture::http::reply(&mut socket, "200 OK", "", &reply)
            .await
            .unwrap();
    });
    assert!(matches!(result, Err(RefreshError::Expired)));
    let saved = store.snapshot().unwrap().unwrap().credentials;
    let reply: serde_json::Value = serde_json::from_slice(&reply).unwrap();
    assert_eq!(saved.access, reply["access_token"]);
    assert_eq!(saved.refresh, reply["refresh_token"]);
    assert_eq!(saved.expires, (NOW + 1000) as f64);
}

#[tokio::test]
async fn codex_auth_truncated_and_stalled_token_replies_are_bounded() {
    for stalled in [false, true] {
        let f = fixture::CodexFixture::new().unwrap();
        seed(&f, 0);
        let store = auth(&f);
        let before = store.snapshot().unwrap().unwrap();
        let server = fixture::http::Fixture::bind().await;
        let task = CodexAuthTask::new(
            store.clone(),
            Arc::new(HttpClient::with_codex_fixture_origin(&server.url()).unwrap()),
        )
        .with_clock(now);
        let cancel = CancellationToken::new();
        // Freeze the request deadline through lock acquisition and socket I/O.
        // The blocking guard prevents Tokio from auto-advancing while awaiting I/O.
        tokio::time::pause();
        let (release_clock, hold_clock) = std::sync::mpsc::channel();
        let clock_guard =
            tokio::task::spawn_blocking(move || hold_clock.recv_timeout(Duration::from_secs(10)));
        let (result, ()) = tokio::join!(
            task.acquire(Instant::now() + Duration::from_millis(300), &cancel),
            async {
                let (mut socket, _) = fixture::accept(&server).await;
                socket.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 500\r\nConnection: close\r\n\r\n{malformed token fixture").await.unwrap();
                if stalled {
                    tokio::time::resume();
                    let mut byte = [0u8; 1];
                    assert!(matches!(
                        timeout(Duration::from_secs(5), socket.read(&mut byte)).await,
                        Ok(Ok(0) | Err(_))
                    ));
                }
            }
        );
        // The truncated reply must fail on EOF without needing the deadline.
        if !stalled {
            tokio::time::resume();
        }
        release_clock.send(()).unwrap();
        clock_guard.await.unwrap().unwrap();
        assert!(matches!(result, Err(RefreshError::Expired)));
        assert!(store.snapshot().unwrap().unwrap().same_generation(&before));
        assert!(
            timeout(Duration::from_millis(25), server.accept())
                .await
                .is_err()
        );
    }
}

#[tokio::test]
async fn codex_auth_cancellation_preserves_dispatched_rotation() {
    let f = fixture::CodexFixture::new().unwrap();
    seed(&f, 0);
    let store = auth(&f);
    let server = fixture::http::Fixture::bind().await;
    let task = CodexAuthTask::new(
        store.clone(),
        Arc::new(HttpClient::with_codex_fixture_origin(&server.url()).unwrap()),
    )
    .with_clock(now);
    let lock = CodexAuthMutation::acquire(&store, deadline(), &CancellationToken::new())
        .await
        .unwrap();
    let cancel = CancellationToken::new();
    let (waiting, ()) = tokio::join!(task.acquire(deadline(), &cancel), async {
        assert!(
            timeout(Duration::from_millis(30), server.accept())
                .await
                .is_err()
        );
        cancel.cancel();
    });
    assert!(matches!(waiting, Err(RefreshError::Lock(_))));
    lock.finish::<_, revu_engine::runner::codex_auth_lock::LockError>(Ok(()))
        .await
        .unwrap();
    for drop_waiter in [false, true] {
        if drop_waiter {
            std::fs::remove_file(&f.auth_file).unwrap();
            seed(&f, 0);
        }
        let before = store.snapshot().unwrap().unwrap();
        let cancel = CancellationToken::new();
        let mut waiter = Box::pin(task.acquire(deadline(), &cancel));
        let (mut socket, request) = tokio::select! {
            request = fixture::accept(&server) => request,
            _ = &mut waiter => panic!("rotation completed before POST"),
        };
        assert_eq!(request.path, "/oauth/token");
        if !drop_waiter {
            cancel.cancel();
        }
        let waiter = (!drop_waiter).then_some(waiter);
        assert!(
            CodexAuthMutation::acquire(
                &store,
                Instant::now() + Duration::from_millis(35),
                &CancellationToken::new()
            )
            .await
            .is_err()
        );
        let reply = token_reply(serde_json::json!(600));
        fixture::http::reply(&mut socket, "200 OK", "", &reply)
            .await
            .unwrap();
        if let Some(waiter) = waiter {
            assert!(matches!(waiter.await, Err(RefreshError::Cancelled)));
        }
        let after = task
            .acquire(deadline(), &CancellationToken::new())
            .await
            .unwrap();
        assert!(!after.same_generation(&before));
        let reply: serde_json::Value = serde_json::from_slice(&reply).unwrap();
        assert_eq!(after.credentials.access, reply["access_token"]);
        assert_eq!(after.credentials.refresh, reply["refresh_token"]);
        assert!(
            timeout(Duration::from_millis(30), server.accept())
                .await
                .is_err()
        );
    }
}

#[tokio::test]
async fn codex_auth_login_rejects_already_expired_reply_without_replacing_saved_login() {
    let f = fixture::CodexFixture::new().unwrap();
    seed(&f, 600_000);
    let before = std::fs::read(&f.auth_file).unwrap();
    let store = auth(&f);
    let server = fixture::http::Fixture::bind().await;
    let client = HttpClient::with_codex_fixture_origin(&server.url()).unwrap();
    let cancel = CancellationToken::new();
    let listener = local_listener().await;
    let ui = Ui::new(
        Mode::Callback,
        listener.local_addr().unwrap(),
        Some(listener),
    );
    let (result, ()) = tokio::join!(
        login(&store, &client, &ui, deadline(), &cancel, now, None),
        async {
            let (mut socket, request) = fixture::accept(&server).await;
            assert_eq!(decode(&request.body)["grant_type"], "authorization_code");
            fixture::http::reply(
                &mut socket,
                "200 OK",
                "",
                &token_reply(serde_json::json!(0)),
            )
            .await
            .unwrap();
        }
    );
    assert!(matches!(result, Err(AuthError::OAuth(OAuthError::Reply))));
    assert_eq!(std::fs::read(&f.auth_file).unwrap(), before);
}
