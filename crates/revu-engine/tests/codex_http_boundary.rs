#[path = "support/codex_fixture.rs"]
mod fixture;

use std::time::Duration;

use fixture::{accept, begin_sse, end_sse, http, sse_chunk};
use revu_engine::runner::{
    codex_secrets::CodexSecrets,
    deadline::RequestDeadline,
    http::{CODEX_RESPONSES_URL, CODEX_TOKEN_URL, CodexHttpRequest, HttpClient, TransportError},
};
use serde_json::json;
use tokio::time::{Instant, timeout};
use tokio_util::sync::CancellationToken;

fn deadline(duration: Duration) -> RequestDeadline {
    let now = Instant::now();
    RequestDeadline::new(now, now + duration, duration)
}

#[tokio::test]
async fn codex_auth_token_boundary_uses_form_and_never_follows_redirect() {
    assert_eq!(CODEX_TOKEN_URL, "https://auth.openai.com/oauth/token");
    let server = http::Fixture::bind().await;
    let client = HttpClient::with_codex_fixture_origin(&server.url()).unwrap();
    let cancel = CancellationToken::new();
    let server_side = async {
        let (mut socket, request) = accept(&server).await;
        assert_eq!(request.method, "POST");
        assert_eq!(request.path, "/oauth/token");
        assert_eq!(
            request.headers["content-type"],
            "application/x-www-form-urlencoded"
        );
        assert_eq!(
            request.body,
            b"grant_type=refresh_token&refresh_token=fixture%2Btoken"
        );
        http::reply(
            &mut socket,
            "307 Temporary Redirect",
            "Location: /second\r\n",
            b"",
        )
        .await
        .unwrap();
        assert!(
            timeout(Duration::from_millis(60), server.accept())
                .await
                .is_err()
        );
    };
    let (result, ()) = tokio::join!(
        client.codex_token(
            &[
                ("grant_type", "refresh_token"),
                ("refresh_token", "fixture+token")
            ],
            deadline(Duration::from_secs(2)),
            &cancel
        ),
        server_side
    );
    assert_eq!(result.unwrap_err(), TransportError::Redirect);
}

#[tokio::test]
async fn codex_auth_token_failure_is_one_post_and_body_is_bounded() {
    for (status, expected) in [
        (
            "503 Service Unavailable",
            TransportError::Http {
                status: 503,
                retry_after: None,
            },
        ),
        (
            "200 OK",
            TransportError::Protocol("Codex response exceeds size limit"),
        ),
    ] {
        let server = http::Fixture::bind().await;
        let client = HttpClient::with_codex_fixture_origin(&server.url()).unwrap();
        let cancel = CancellationToken::new();
        let server_side = async {
            let (mut socket, _) = accept(&server).await;
            let size = if status.starts_with("200") { 65_537 } else { 0 };
            http::reply(&mut socket, status, "", &vec![b'x'; size])
                .await
                .unwrap();
            assert!(
                timeout(Duration::from_millis(60), server.accept())
                    .await
                    .is_err()
            );
        };
        let (result, ()) = tokio::join!(
            client.codex_token(
                &[("grant_type", "refresh_token")],
                deadline(Duration::from_secs(2)),
                &cancel
            ),
            server_side,
        );
        assert_eq!(result.unwrap_err(), expected);
    }
}

fn fixture_secrets() -> CodexSecrets {
    let mut secrets = CodexSecrets::default();
    secrets.observe("fixture-access", "fixture-refresh", Some("fixture-account"));
    secrets
}

#[tokio::test]
async fn codex_sse_request_is_json_and_body_stops_on_cancellation_or_timeout() {
    assert_eq!(
        CODEX_RESPONSES_URL,
        "https://chatgpt.com/backend-api/codex/responses"
    );
    let secrets = fixture_secrets();
    for expected in [TransportError::Aborted, TransportError::Timeout] {
        let server = http::Fixture::bind().await;
        let client = HttpClient::with_codex_fixture_origin(&server.url()).unwrap();
        let cancel = CancellationToken::new();
        let body = json!({"model":"fixture-model","stream":true});
        let server_side = async {
            let (mut socket, request) = accept(&server).await;
            assert_eq!(request.method, "POST");
            assert_eq!(request.path, "/backend-api/codex/responses");
            assert_eq!(request.headers["content-type"], "application/json");
            assert_eq!(request.headers["accept"], "text/event-stream");
            assert_eq!(request.headers["authorization"], "Bearer fixture-access");
            assert_eq!(request.headers["chatgpt-account-id"], "fixture-account");
            assert_eq!(
                serde_json::from_slice::<serde_json::Value>(&request.body).unwrap(),
                body
            );
            begin_sse(&mut socket).await.unwrap();
            sse_chunk(&mut socket, b"data: {").await.unwrap();
            if expected == TransportError::Aborted {
                cancel.cancel();
            }
            let mut bytes = [0];
            use tokio::io::AsyncReadExt;
            let read = timeout(Duration::from_secs(2), socket.read(&mut bytes))
                .await
                .unwrap();
            assert!(matches!(read, Ok(0) | Err(_)));
            assert!(
                timeout(Duration::from_millis(60), server.accept())
                    .await
                    .is_err()
            );
        };
        let (result, ()) = tokio::join!(
            client.codex_responses(
                CodexHttpRequest {
                    body: &body,
                    access: "fixture-access",
                    account_id: "fixture-account",
                    session_id: "fixture-session",
                    secrets: &secrets
                },
                deadline(Duration::from_millis(400)),
                &cancel,
                |_, _| Ok(())
            ),
            server_side
        );
        assert_eq!(result.unwrap_err(), expected);
    }
}

#[tokio::test]
async fn codex_sse_response_chunks_reach_one_bounded_accumulator() {
    let server = http::Fixture::bind().await;
    let client = HttpClient::with_codex_fixture_origin(&server.url()).unwrap();
    let mut received = Vec::new();
    let secrets = fixture_secrets();
    let body = json!({"stream":true});
    let cancel = CancellationToken::new();
    let server_side = async {
        let (mut socket, _) = accept(&server).await;
        begin_sse(&mut socket).await.unwrap();
        sse_chunk(&mut socket, b"data: {").await.unwrap();
        sse_chunk(&mut socket, b"}\n\n").await.unwrap();
        end_sse(&mut socket).await.unwrap();
    };
    let (result, ()) = tokio::join!(
        client.codex_responses(
            CodexHttpRequest {
                body: &body,
                access: "fixture-access",
                account_id: "fixture-account",
                session_id: "fixture-session",
                secrets: &secrets
            },
            deadline(Duration::from_secs(2)),
            &cancel,
            |head, bytes| {
                assert_eq!(head.status, 200);
                received.extend_from_slice(bytes);
                Ok(())
            }
        ),
        server_side
    );
    assert_eq!(result.unwrap().status, 200);
    assert_eq!(received, b"data: {}\n\n");
}
