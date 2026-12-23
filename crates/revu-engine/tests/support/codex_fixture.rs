//! Offline Codex fixture interfaces. Include this module directly from integration tests.
#![allow(dead_code)]

#[path = "direct_http.rs"]
pub mod http;

use std::{
    fs::{self, DirBuilder},
    io,
    os::unix::fs::DirBuilderExt,
    path::PathBuf,
    time::Duration,
};

use revu_core::test_support::{TEST_WATCHDOG, TestContext};
use tokio::{io::AsyncWriteExt, net::TcpStream, time::timeout};
use url::Url;

pub struct CodexFixture {
    pub context: TestContext,
    pub auth_file: PathBuf,
    pub clock_epoch: Option<(i64, tokio::time::Instant)>,
}

impl CodexFixture {
    pub fn new() -> io::Result<Self> {
        let context = TestContext::new_private_ancestors()?;
        let dir = context.home.join("auth-owner");
        DirBuilder::new().mode(0o700).create(&dir)?;
        let auth_file = dir.join("openai-codex.json");
        Ok(Self {
            context,
            auth_file,
            clock_epoch: None,
        })
    }

    pub fn seed_credentials(&self, json: &[u8]) -> io::Result<()> {
        use std::{io::Write, os::unix::fs::OpenOptionsExt};
        self.context.assert_owned(&self.auth_file)?;
        fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&self.auth_file)?
            .write_all(json)
    }
}

pub const MODEL: &str = "fixture/review";
pub const CACHE_KEY: &str = "fixture-cache-affinity";

pub fn runner(
    fixture: &CodexFixture,
    server: &http::Fixture,
    request_timeout_ms: u64,
    tools: Option<Box<dyn revu_engine::tools::policy::ToolHandler>>,
) -> revu_engine::runner::direct::DirectRunner {
    use revu_engine::{
        runner::{
            codex_credentials::CodexExecutionContext, codex_route::CodexHost,
            direct::create_runner, http::HttpClient,
        },
        tools::policy::{ToolPolicy, Worktree},
    };
    let cwd = &fixture.context.repo;
    let config = revu_core::config::parse_config(
        &format!(
            r#"
[engine.direct.models]
"fixture/review" = "codex"
[engine.direct.fallback]
codex = "gateway"
[engine.direct.endpoints.codex]
transport = "openai-codex"
auth_file = {:?}
reasoning_effort = true
request_timeout_ms = {request_timeout_ms}
[engine.direct.endpoints.codex.model_map]
"fixture/review" = "gpt-5.1-codex-mini"
[engine.direct.endpoints.gateway]
transport = "openai-compatible"
base_url = "{}/v1"
"#,
            fixture.auth_file,
            server.url(),
        ),
        Some(&fixture.context.home),
        cwd,
    )
    .unwrap();
    let host = CodexHost::new(
        &config,
        fixture.context.home.clone(),
        Some(cwd),
        CodexExecutionContext::OwnerLocal,
    );
    let mut http = HttpClient::with_codex_fixture_origin(&server.url()).unwrap();
    if let Some((epoch_ms, start)) = fixture.clock_epoch {
        http = http.with_codex_fixture_clock(move || epoch_ms + start.elapsed().as_millis() as i64);
    }
    create_runner(
        &config,
        Worktree::bind(cwd).unwrap(),
        ToolPolicy::from_config(&config),
        tools,
        Box::new(|_| None),
    )
    .unwrap()
    .with_codex(host, std::sync::Arc::new(http))
}

pub fn seed_runner_credentials(fixture: &CodexFixture) {
    let expires = revu_engine::state::subscription::unix_ms() + 3_600_000;
    let record = serde_json::json!({
        "access":"access-canary-123", "refresh":"refresh-canary-456", "expires":expires,
        "accountId":"account-canary-789"
    });
    fixture
        .seed_credentials(record.to_string().as_bytes())
        .unwrap();
}

pub fn options(
    cancel: &tokio_util::sync::CancellationToken,
) -> revu_engine::runner::contracts::RunOptions<'_> {
    revu_engine::runner::contracts::RunOptions {
        model: MODEL,
        agent: "reviewer",
        prompt: "review fixture",
        max_turns: Some(3),
        tool_budget: Some(4),
        timeout: Duration::from_secs(3),
        finalize_on_limit: false,
        transport_retries: false,
        telemetry: None,
        write_scope: None,
        cache_key: Some(CACHE_KEY),
        variant: Some("low"),
        cancel,
    }
}

pub fn frame(event: serde_json::Value) -> String {
    format!("data: {event}\n\n")
}

pub fn message(text: &str) -> serde_json::Value {
    serde_json::json!({"type":"message","role":"assistant","id":"msg-final","content":[{"type":"output_text","text":text}]})
}

pub async fn reply_sse(socket: &mut TcpStream, body: &str) {
    http::reply(
        socket,
        "200 OK",
        "content-type: text/event-stream\r\n",
        body.as_bytes(),
    )
    .await
    .unwrap();
}

/// Injection points for an OAuth UI without a real browser or terminal.
pub struct ScriptedLogin {
    pub opened: Vec<Url>,
    pub manual_input: Option<String>,
}

impl ScriptedLogin {
    pub fn open(&mut self, url: &Url) {
        self.opened.push(url.clone());
    }

    pub fn read(&mut self) -> Option<String> {
        self.manual_input.take()
    }
}

pub async fn accept(server: &http::Fixture) -> (TcpStream, http::Received) {
    timeout(TEST_WATCHDOG, server.accept())
        .await
        .expect("fake Codex server received no complete request")
}

/// Deliberately control HTTP chunks; callers can leave the stream open to test cancellation.
pub async fn begin_sse(socket: &mut TcpStream) -> io::Result<()> {
    socket.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n").await
}

pub async fn sse_chunk(socket: &mut TcpStream, chunk: &[u8]) -> io::Result<()> {
    assert!(!chunk.is_empty());
    socket
        .write_all(format!("{:x}\r\n", chunk.len()).as_bytes())
        .await?;
    socket.write_all(chunk).await?;
    socket.write_all(b"\r\n").await
}

pub async fn end_sse(socket: &mut TcpStream) -> io::Result<()> {
    socket.write_all(b"0\r\n\r\n").await
}
