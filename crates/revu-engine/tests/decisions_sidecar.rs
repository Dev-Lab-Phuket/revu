use std::{
    pin::pin,
    sync::{Arc, Mutex},
    task::{Context, Waker},
    time::Duration,
};

use revu_engine::{
    runner::{
        decision::{
            DecisionCancellation, DecisionClient, DecisionQuestions, HTTP_IN_FLIGHT_LIMIT,
            LayaHttpDecisionClient,
        },
        decision_factory::DecisionClients,
    },
    stages::{
        decision_coordinator::DecisionCoordinator,
        decision_state::read_decision_calibration,
        gate::{GateFile, GateSource, GateTreatment, run_gate},
    },
};
use serde_json::{Map, Value, json};
use tokio::{
    net::{TcpListener, TcpStream},
    sync::{mpsc, oneshot},
    task::JoinHandle,
    time::{advance, pause, resume, timeout},
};

const TEST_WAIT: Duration = Duration::from_secs(3);
const OK: &str = "200 OK";

type Response = (String, Option<oneshot::Receiver<()>>);

struct Request {
    method: String,
    path: String,
    body: Option<Value>,
    respond: oneshot::Sender<Response>,
}

impl Request {
    fn chunked(self, chunks: &[&str]) {
        use std::fmt::Write as _;

        let mut reply = String::from(
            "HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n",
        );
        for chunk in chunks {
            write!(reply, "{:x}\r\n{chunk}\r\n", chunk.len()).unwrap();
        }
        reply.push_str("0\r\n\r\n");
        let _ = self.respond.send((reply, None));
    }

    fn stall_after_headers(self) -> oneshot::Sender<()> {
        let (finish, held) = oneshot::channel();
        let headers = "HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: 1\r\n\r\n";
        self.respond.send((headers.into(), Some(held))).unwrap();
        finish
    }

    fn json(self, status: &str, value: Value) {
        self.raw(status, &value.to_string(), "");
    }
    fn raw(self, status: &str, body: &str, headers: &str) {
        let reply = format!(
            "HTTP/1.1 {status}\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n{headers}\r\n{body}",
            body.len()
        );
        let _ = self.respond.send((reply, None));
    }
}

struct Server {
    url: String,
    requests: mpsc::UnboundedReceiver<Request>,
    task: JoinHandle<()>,
}

impl Server {
    async fn start() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let (tx, requests) = mpsc::unbounded_channel();
        let task = tokio::spawn(async move {
            let mut clients = tokio::task::JoinSet::new();
            loop {
                tokio::select! {
                    accepted = listener.accept() => {
                        let (socket, _) = accepted.unwrap();
                        clients.spawn(handle(socket, tx.clone()));
                    }
                    _ = clients.join_next(), if !clients.is_empty() => {}
                }
            }
        });
        Self {
            url,
            requests,
            task,
        }
    }

    async fn next(&mut self, path: &str) -> Request {
        let req = timeout(TEST_WAIT, self.requests.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(req.path, path);
        req
    }

    async fn quiet(&mut self) {
        assert!(
            timeout(Duration::from_millis(35), self.requests.recv())
                .await
                .is_err()
        );
    }
}

impl Drop for Server {
    fn drop(&mut self) {
        self.task.abort();
    }
}

async fn handle(socket: TcpStream, tx: mpsc::UnboundedSender<Request>) -> Option<()> {
    let mut bytes = Vec::new();
    let (method, path, body) = loop {
        socket.readable().await.ok()?;
        let mut chunk = [0; 4096];
        match socket.try_read(&mut chunk) {
            Ok(0) => return None,
            Ok(n) => bytes.extend_from_slice(&chunk[..n]),
            Err(err) if err.kind() == std::io::ErrorKind::WouldBlock => continue,
            Err(_) => return None,
        }
        let Some(header_end) = bytes.windows(4).position(|w| w == b"\r\n\r\n") else {
            continue;
        };
        let header = std::str::from_utf8(&bytes[..header_end]).ok()?;
        let length = header
            .lines()
            .skip(1)
            .filter_map(|line| line.split_once(':'))
            .find(|(name, _)| name.eq_ignore_ascii_case("content-length"))
            .map_or(0, |(_, value)| value.trim().parse::<usize>().unwrap());
        let start = header_end + 4;
        if bytes.len() < start + length {
            continue;
        }
        let mut request = header.lines().next()?.split_whitespace();
        let method = request.next()?.to_owned();
        let path = request.next()?.to_owned();
        let body = (length != 0).then(|| {
            assert!(
                header
                    .to_ascii_lowercase()
                    .contains("content-type: application/json")
            );
            serde_json::from_slice(&bytes[start..start + length]).unwrap()
        });
        break (method, path, body);
    };
    let (respond, reply) = oneshot::channel();
    tx.send(Request {
        method,
        path,
        body,
        respond,
    })
    .ok()?;
    let (reply, hold_open) = reply.await.ok()?;
    let mut rest = reply.as_bytes();
    while !rest.is_empty() {
        socket.writable().await.ok()?;
        match socket.try_write(rest) {
            Ok(0) => return None,
            Ok(n) => rest = &rest[n..],
            Err(err) if err.kind() == std::io::ErrorKind::WouldBlock => {}
            Err(_) => return None,
        }
    }
    if let Some(hold_open) = hold_open {
        let _ = hold_open.await;
    }
    Some(())
}

fn fixture() -> Value {
    serde_json::from_str(include_str!("../../../parity/decisions/sidecar.json")).unwrap()
}

fn questions() -> DecisionQuestions {
    serde_json::from_value(fixture()["messages"][1]["body"]["questions"].clone()).unwrap()
}
fn state() -> Map<String, Value> {
    fixture()["messages"][1]["body"]["state"]
        .as_object()
        .unwrap()
        .clone()
}
fn client(url: &str, deadline: Duration) -> (Arc<LayaHttpDecisionClient>, Arc<Mutex<Vec<String>>>) {
    let warnings = Arc::new(Mutex::new(Vec::new()));
    let sink = warnings.clone();
    let client = LayaHttpDecisionClient::new(
        url,
        deadline,
        Arc::new(move |message| sink.lock().unwrap().push(message.into())),
    );
    (Arc::new(client), warnings)
}
fn launch(
    client: &Arc<LayaHttpDecisionClient>,
    id: usize,
    cancel: DecisionCancellation,
) -> JoinHandle<Option<revu_engine::runner::decision::DecisionResult>> {
    let client = client.clone();
    tokio::spawn(async move {
        client
            .decide(
                &Map::from_iter([("id".into(), json!(id))]),
                &questions(),
                &cancel,
            )
            .await
    })
}

#[tokio::test]
async fn decisions_sidecar_matches_typescript_fixture() {
    let mut server = Server::start().await;
    let (client, warnings) = client(&format!("{}/ignored?query=ignored", server.url), TEST_WAIT);
    let script = fixture();
    let request = async {
        let health = server.next("/health").await;
        assert_eq!(health.method, script["messages"][0]["method"]);
        assert!(health.body.is_none());
        health.json(OK, script["health"].clone());
        let route = server.next("/route").await;
        assert_eq!(route.method, script["messages"][1]["method"]);
        assert_eq!(route.body.as_ref(), Some(&script["messages"][1]["body"]));
        route.json(OK, script["route"].clone());
    };
    let state = state();
    let questions = questions();
    let cancellation = DecisionCancellation::default();
    let (result, ()) = tokio::join!(client.decide(&state, &questions, &cancellation), request);
    let result = result.unwrap();
    assert_eq!(json!(result.answers), script["result"]["answers"]);
    assert_eq!(json!(result.model), script["result"]["model"]);
    assert!(warnings.lock().unwrap().is_empty());
}

#[tokio::test]
async fn decisions_sidecar_factory_wires_configured_backend_into_gate() {
    use revu_core::{config::parse_config, test_support::TestContext};
    let mut server = Server::start().await;
    let ctx = TestContext::new().unwrap();
    let options = |toml| parse_config(toml, Some(ctx.root()), &ctx.repo).unwrap();
    let clients = DecisionClients::default();
    let warn: revu_engine::runner::decision::DecisionWarning =
        Arc::new(|message| panic!("{message}"));
    assert!(
        clients
            .create(
                &options("")["decisions"],
                Some(ctx.root()),
                &ctx.repo,
                warn.clone()
            )
            .is_none()
    );
    let default_url = options("[decisions]\nbackend = 'laya-http'");
    assert_eq!(default_url["decisions"]["url"], "http://127.0.0.1:7791");
    let config = options(&format!(
        "[decisions]\nbackend = 'laya-http'\nurl = {:?}\n[decisions.gate]\nmode = 'active'\n",
        server.url
    ));
    std::fs::create_dir(ctx.repo.join("decisions")).unwrap();
    std::fs::write(ctx.repo.join("decisions/calibration.json"),
        r#"[{"model":"test-model","question":"gate","options":["full","light","skip"],"instructions_version":"2","temperature":1}]"#).unwrap();
    let config = &config["decisions"];
    let client = clients.create(config, Some(ctx.root()), &ctx.repo, warn.clone());
    let calibration = read_decision_calibration(&ctx.repo);
    let coordinator = DecisionCoordinator {
        config,
        client: client.as_deref(),
        calibration: &calibration,
        recorder: None,
        repo: "owner/repo",
        run_id: None,
        warn: &warn,
    };
    let file = GateFile {
        path: "src/lib.rs",
        classification: "source",
        ..GateFile::default()
    };
    let cancel = DecisionCancellation::default();
    let requests = async {
        server
            .next("/health")
            .await
            .json(OK, json!({"model":"test-model"}));
        let route = server.next("/route").await;
        assert_eq!(route.body.as_ref().unwrap()["state"]["path"], file.path);
        route.json(OK, json!({"answers":{"gate":{"choice":"light","probabilities":{"full":0,"light":1,"skip":0}}}}));
    };
    let (result, ()) = tokio::join!(
        run_gate(&file, false, None, Some(&coordinator), &cancel, async {
            panic!("gate should not fall back")
        }),
        requests
    );
    assert_eq!(result, (GateTreatment::Light, GateSource::Decision));
    assert_eq!(coordinator.model(), "test-model");
}

#[tokio::test]
async fn decisions_sidecar_cancelled_caller_does_not_restart_shared_health() {
    let mut server = Server::start().await;
    let (client, warnings) = client(&server.url, TEST_WAIT);
    let cancelled = DecisionCancellation::default();
    let first = launch(&client, 0, cancelled.clone());
    let health = server.next("/health").await;
    cancelled.cancel();
    assert!(first.await.unwrap().is_none());
    let second = launch(&client, 1, DecisionCancellation::default());
    health.json(OK, fixture()["health"].clone());
    server
        .next("/route")
        .await
        .json(OK, fixture()["route"].clone());
    assert!(second.await.unwrap().is_some());
    assert!(warnings.lock().unwrap().is_empty());
}

#[tokio::test]
async fn decisions_sidecar_rejects_invalid_urls_and_redirects() {
    let mut server = Server::start().await;
    for url in [
        "not a URL".into(),
        "http://127.0.0.1:99999".into(),
        server.url.replace("127.0.0.1", "localhost"),
        server.url.replace("127.0.0.1", "127.0.0.1.evil.invalid"),
        server.url.replace("http", "https"),
        server.url.replace("//", "//user:secret@"),
        server.url.replace("//", "//@"),
        server.url.replace("127.0.0.1", "127.1"),
    ] {
        let (client, _) = client(&url, TEST_WAIT);
        assert!(
            launch(&client, 0, DecisionCancellation::default())
                .await
                .unwrap()
                .is_none()
        );
    }
    server.quiet().await;
    let mut target = Server::start().await;
    for endpoint in ["/health", "/route"] {
        let (client, _) = client(&server.url, TEST_WAIT);
        let work = launch(&client, 0, DecisionCancellation::default());
        if endpoint == "/route" {
            server
                .next("/health")
                .await
                .json(OK, fixture()["health"].clone());
        }
        server.next(endpoint).await.raw(
            "307 Temporary Redirect",
            "",
            &format!("Location: {}/target\r\n", target.url),
        );
        assert!(timeout(TEST_WAIT, work).await.unwrap().unwrap().is_none());
        target.quiet().await;
    }
}

#[tokio::test]
async fn decisions_sidecar_invalid_or_unsuccessful_route_does_not_poison_healthy_client() {
    let mut server = Server::start().await;
    let (client, warnings) = client(&server.url, TEST_WAIT);
    let good = fixture()["route"].clone();
    let mut invalid = vec![("503 Unavailable", good.to_string()), (OK, "{".into())];
    let mut missing = good.clone();
    missing["answers"].as_object_mut().unwrap().remove("sample");
    invalid.push((OK, missing.to_string()));
    for (path, value) in [
        ("/answers/extra", json!({"noul": 0.5})),
        ("/answers/sample/type", json!("score")),
        ("/answers/sample/noul", json!(1.1)),
        ("/answers/gate/probabilities", json!({"full": 1})),
        ("/answers/gate/probabilities/full", json!(0.6)),
        ("/answers/gate/probabilities/full", json!(-0.1)),
        ("/answers/gate/choice", json!("skip")),
    ] {
        let (parent, key) = path.rsplit_once('/').unwrap();
        let mut bad = good.clone();
        bad.pointer_mut(parent).unwrap()[key] = value;
        invalid.push((OK, bad.to_string()));
    }
    for (index, (status, body)) in invalid.into_iter().enumerate() {
        let work = launch(&client, index, DecisionCancellation::default());
        if index == 0 {
            server
                .next("/health")
                .await
                .json(OK, fixture()["health"].clone());
        }
        server.next("/route").await.raw(status, &body, "");
        assert!(timeout(TEST_WAIT, work).await.unwrap().unwrap().is_none());
    }
    let work = launch(&client, 42, DecisionCancellation::default());
    server.next("/route").await.json(OK, good);
    assert!(work.await.unwrap().is_some());
    assert!(warnings.lock().unwrap().is_empty());
}

#[tokio::test]
async fn decisions_sidecar_accepts_large_chunked_responses_without_a_separate_byte_cap() {
    let mut server = Server::start().await;
    let (client, warnings) = client(&server.url, TEST_WAIT);
    let good = fixture()["route"].to_string();
    let half = 32 * 1024;
    let first_padding = " ".repeat(half);
    for id in 0..3 {
        let work = launch(&client, id, DecisionCancellation::default());
        if id == 0 {
            server
                .next("/health")
                .await
                .json(OK, fixture()["health"].clone());
        }
        let route = server.next("/route").await;
        if id < 2 {
            let last_padding = " ".repeat(half - good.len() + id);
            route.chunked(&[&good, &first_padding, &last_padding]);
        } else {
            route.raw(OK, &good, "");
        }
        assert!(work.await.unwrap().is_some(), "request {id}");
    }
    assert!(warnings.lock().unwrap().is_empty());
}

#[tokio::test]
async fn decisions_sidecar_bounded_fifo_cancellation_and_disposal() {
    let mut server = Server::start().await;
    let (client, warnings) = client(&server.url, TEST_WAIT);
    let pre = DecisionCancellation::default();
    pre.cancel();
    assert!(launch(&client, 99, pre).await.unwrap().is_none());
    server.quiet().await;

    let active_cancel = DecisionCancellation::default();
    let mut workers = vec![launch(&client, 0, active_cancel.clone())];
    server
        .next("/health")
        .await
        .json(OK, fixture()["health"].clone());
    let active = server.next("/route").await;
    for id in 1..HTTP_IN_FLIGHT_LIMIT {
        workers.push(launch(&client, id, DecisionCancellation::default()));
    }
    let mut blocked = Vec::new();
    for _ in 1..HTTP_IN_FLIGHT_LIMIT {
        blocked.push(server.next("/route").await);
    }

    let questions = questions();
    let cancellation = DecisionCancellation::default();
    let queued_cancel = DecisionCancellation::default();
    let states = (0..40)
        .map(|id| Map::from_iter([("id".into(), json!(id + 100))]))
        .collect::<Vec<_>>();
    let mut queued = Vec::new();
    for (id, state) in states.iter().enumerate() {
        let mut future = client.decide(
            state,
            &questions,
            if id == 0 {
                &queued_cancel
            } else {
                &cancellation
            },
        );
        assert!(
            future
                .as_mut()
                .poll(&mut Context::from_waker(Waker::noop()))
                .is_pending()
        );
        queued.push(future);
    }
    server.quiet().await;
    queued_cancel.cancel();
    assert!(queued.remove(0).await.is_none());
    active_cancel.cancel();
    assert!(workers.remove(0).await.unwrap().is_none());
    drop(active);

    for (id, future) in queued.iter_mut().take(2).enumerate() {
        let responding = async {
            let route = server.next("/route").await;
            assert_eq!(route.body.as_ref().unwrap()["state"]["id"], 101 + id);
            route.json(OK, fixture()["route"].clone());
        };
        let (answer, ()) = tokio::join!(future, responding);
        assert!(answer.is_some());
    }
    queued.drain(..2);
    // Poll one admitted waiter into a blocked route before closing.
    let mut first = pin!(queued.remove(0));
    let (answer, held) = tokio::select! {
        answer = &mut first => (answer, None),
        held = server.next("/route") => (None, Some(held)),
    };
    assert!(answer.is_none() && held.is_some());
    client.close();
    assert!(timeout(TEST_WAIT, first).await.unwrap().is_none());
    for worker in workers {
        assert!(timeout(TEST_WAIT, worker).await.unwrap().unwrap().is_none());
    }
    for waiter in queued {
        assert!(timeout(TEST_WAIT, waiter).await.unwrap().is_none());
    }
    assert!(
        launch(&client, 999, DecisionCancellation::default())
            .await
            .unwrap()
            .is_none()
    );
    server.quiet().await;
    assert!(warnings.lock().unwrap().is_empty());
}

#[tokio::test]
async fn decisions_sidecar_health_failures_break_once_and_drain() {
    for (status, body) in [
        ("503 Unavailable", "{}"),
        (OK, "{"),
        (OK, "{\"ok\":true}"),
        (OK, "{\"model\":\" \"}"),
    ] {
        let mut server = Server::start().await;
        let (client, warnings) = client(&server.url, TEST_WAIT);
        let jobs: Vec<_> = (0..8)
            .map(|id| launch(&client, id, DecisionCancellation::default()))
            .collect();
        server.next("/health").await.raw(status, body, "");
        for job in jobs {
            assert!(timeout(TEST_WAIT, job).await.unwrap().unwrap().is_none());
        }
        assert!(
            launch(&client, 999, DecisionCancellation::default())
                .await
                .unwrap()
                .is_none()
        );
        server.quiet().await;
        assert_eq!(*warnings.lock().unwrap(), ["decision backend unavailable"]);
    }
    let socket = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = socket.local_addr().unwrap();
    drop(socket);
    let (client, warnings) = client(&format!("http://{addr}"), TEST_WAIT);
    for id in 0..2 {
        assert!(
            launch(&client, id, DecisionCancellation::default())
                .await
                .unwrap()
                .is_none()
        );
    }
    assert_eq!(*warnings.lock().unwrap(), ["decision backend unavailable"]);
}

#[tokio::test]
async fn decisions_sidecar_route_disconnect_drains_queue_but_preserves_active_routes() {
    let mut server = Server::start().await;
    let (client, warnings) = client(&server.url, TEST_WAIT);
    let failed = launch(&client, 0, DecisionCancellation::default());
    let script = fixture();
    server
        .next("/health")
        .await
        .json(OK, script["health"].clone());
    let disconnected = server.next("/route").await;
    let mut siblings = Vec::new();
    for id in 1..HTTP_IN_FLIGHT_LIMIT {
        let job = launch(&client, id, DecisionCancellation::default());
        siblings.push((job, server.next("/route").await));
    }
    let queued: Vec<_> = (HTTP_IN_FLIGHT_LIMIT..9)
        .map(|id| launch(&client, id, DecisionCancellation::default()))
        .collect();
    server.quiet().await;
    drop(disconnected);
    assert!(failed.await.unwrap().is_none());
    for job in queued {
        assert!(
            timeout(Duration::from_millis(250), job)
                .await
                .unwrap()
                .unwrap()
                .is_none()
        );
    }
    for (job, route) in siblings {
        route.json(OK, script["route"].clone());
        let answer = job.await.unwrap().unwrap();
        assert_eq!(json!(answer.answers), script["result"]["answers"]);
    }
    assert!(
        launch(&client, 999, DecisionCancellation::default())
            .await
            .unwrap()
            .is_none()
    );
    server.quiet().await;
    assert_eq!(*warnings.lock().unwrap(), ["decision backend unavailable"]);
}

#[tokio::test]
async fn decisions_sidecar_health_deadline_discards_late_result_and_opens_circuit() {
    let mut server = Server::start().await;
    let (client, warnings) = client(&server.url, Duration::from_millis(150));
    let work = launch(&client, 0, DecisionCancellation::default());
    let late = server.next("/health").await;
    assert!(timeout(TEST_WAIT, work).await.unwrap().unwrap().is_none());
    late.json(OK, fixture()["health"].clone());
    assert!(
        launch(&client, 1, DecisionCancellation::default())
            .await
            .unwrap()
            .is_none()
    );
    server.quiet().await;
    assert_eq!(*warnings.lock().unwrap(), ["decision backend timed out"]);
}

#[tokio::test]
async fn decisions_sidecar_pre_header_timeout_drains_saturated_queue_and_opens_circuit() {
    let mut server = Server::start().await;
    let (client, warnings) = client(&server.url, Duration::from_millis(400));
    let prime = launch(&client, 0, DecisionCancellation::default());
    let script = fixture();
    server
        .next("/health")
        .await
        .json(OK, script["health"].clone());
    server
        .next("/route")
        .await
        .json(OK, script["route"].clone());
    assert!(prime.await.unwrap().is_some());

    let jobs: Vec<_> = (1..=HTTP_IN_FLIGHT_LIMIT + 40)
        .map(|id| launch(&client, id, DecisionCancellation::default()))
        .collect();
    let mut held = Vec::new();
    for _ in 0..HTTP_IN_FLIGHT_LIMIT {
        held.push(server.next("/route").await);
    }
    timeout(Duration::from_millis(800), async {
        for job in jobs {
            assert!(job.await.unwrap().is_none());
        }
    })
    .await
    .expect("queued requests must not go through multiple timeout waves");
    for route in held {
        route.json(OK, script["route"].clone());
    }
    assert!(
        launch(&client, 999, DecisionCancellation::default())
            .await
            .unwrap()
            .is_none()
    );
    server.quiet().await;
    assert_eq!(*warnings.lock().unwrap(), ["decision backend timed out"]);
}

#[tokio::test]
async fn decisions_sidecar_body_timeout_does_not_open_circuit() {
    let mut server = Server::start().await;
    let (client, warnings) = client(&server.url, Duration::from_millis(250));
    let script = fixture();
    let stalled = launch(&client, 0, DecisionCancellation::default());
    server
        .next("/health")
        .await
        .json(OK, script["health"].clone());
    let held = server.next("/route").await.stall_after_headers();
    assert!(stalled.await.unwrap().is_none());
    drop(held);

    let next = launch(&client, 1, DecisionCancellation::default());
    server
        .next("/route")
        .await
        .json(OK, script["route"].clone());
    assert!(next.await.unwrap().is_some());
    assert!(warnings.lock().unwrap().is_empty());
}

#[tokio::test]
async fn decisions_sidecar_queue_wait_does_not_consume_the_route_deadline() {
    let mut server = Server::start().await;
    let (client, warnings) = client(&server.url, Duration::from_millis(250));
    let script = fixture();
    let state = state();
    let questions = questions();
    let cancel = DecisionCancellation::default();
    let mut active = Vec::new();
    let mut held = Vec::new();
    for id in 0..HTTP_IN_FLIGHT_LIMIT {
        let mut route = client.decide(&state, &questions, &cancel);
        if id == 0 {
            tokio::select! {
                req = server.next("/health") => req.json(OK, script["health"].clone()),
                _ = &mut route => panic!("decision finished before health responded"),
            }
        }
        tokio::select! {
            req = server.next("/route") => held.push(req),
            _ = &mut route => panic!("decision finished before route responded"),
        }
        active.push(route);
    }
    // Park the active futures so a route timer cannot release a slot or break the circuit.
    pause();
    let mut queued = client.decide(&state, &questions, &cancel);
    let pending = |future: &mut revu_engine::runner::decision::DecisionFuture<'_>| {
        assert!(
            future
                .as_mut()
                .poll(&mut Context::from_waker(Waker::noop()))
                .is_pending()
        );
    };
    pending(&mut queued);
    advance(Duration::from_secs(1)).await;
    pending(&mut queued);
    drop((active, held));
    resume();
    let responding = async {
        server
            .next("/route")
            .await
            .json(OK, script["route"].clone());
    };
    let (result, ()) = tokio::join!(queued, responding);
    assert!(result.unwrap().latency_ms < 250.0);
    assert!(warnings.lock().unwrap().is_empty());
}
