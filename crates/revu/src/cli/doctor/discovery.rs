//! Model discovery is advisory, unaffiliated with the inference runner.

use std::{collections::BTreeSet, env, time::Duration};

use revu_core::config::Config;
use revu_engine::runner::{
    http::{HttpClient, TransportError},
    routing::TrustedRoutes,
};
use serde_json::Value;

use super::{CheckOutput, concurrent, progress::Progress};

#[cfg(test)]
const MAX_BYTES: usize = 256 * 1024;
const UNAVAILABLE: &str = "Model discovery unavailable, invalid, timed out or exceeded 256 KiB; not a runtime requirement";

pub(super) async fn run(output: &mut CheckOutput, config: &Config, progress: &Progress) {
    run_with_env(output, config, progress, &|name| env::var(name).ok()).await;
}

async fn run_with_env(
    output: &mut CheckOutput,
    config: &Config,
    progress: &Progress,
    lookup_env: &dyn Fn(&str) -> Option<String>,
) {
    let trusted = TrustedRoutes::from_config(config);
    let client = HttpClient::new();
    let endpoints: Vec<_> = config["engine"]["direct"]["endpoints"]
        .as_object()
        .into_iter()
        .flatten()
        .filter(|(_, endpoint)| endpoint["transport"] == "openai-compatible")
        .collect();
    concurrent::run(
        output,
        endpoints.into_iter(),
        progress,
        "Checking model endpoints",
        |(alias, endpoint)| {
            inspect_endpoint(config, &trusted, &client, alias, endpoint, lookup_env)
        },
    )
    .await;
}

async fn inspect_endpoint(
    config: &Config,
    trusted: &TrustedRoutes,
    client: &Result<HttpClient, TransportError>,
    alias: &str,
    endpoint: &Value,
    lookup_env: &dyn Fn(&str) -> Option<String>,
) -> CheckOutput {
    let mut output = CheckOutput::default();
    let url = endpoint["base_url"].as_str().unwrap_or_default();
    let result = match client {
        Ok(client) => {
            client
                .model_inventory(
                    url,
                    endpoint["api_key_env"].as_str(),
                    lookup_env,
                    Duration::from_secs(3),
                )
                .await
        }
        Err(_) => Err(TransportError::Network),
    };
    let name = format!("models:{alias}");
    match result.and_then(|body| decode(&body)) {
        Err(TransportError::Authentication) => output.check(
            "warn",
            name,
            "Model discovery skipped: configured API key environment variable is unset",
        ),
        Err(TransportError::Http { status, .. }) => output.check(
            "warn",
            name,
            format_args!("Model discovery unavailable (HTTP {status}); not a runtime requirement"),
        ),
        Err(_) => output.check("warn", name, UNAVAILABLE),
        Ok(ids) => {
            let models: BTreeSet<_> = config["models"]
                .as_object()
                .into_iter()
                .flat_map(|models| models.values())
                .filter_map(Value::as_str)
                .chain(
                    endpoint["model_map"]
                        .as_object()
                        .into_iter()
                        .flat_map(|items| items.keys().map(String::as_str)),
                )
                .collect();
            let mut targets = 0;
            let mut missing = 0;
            // Resolve with the Direct matcher but never apply a fallback.
            for model in models {
                if let Ok(routes) = trusted.freeze_with_cooldown(&[model], |_| Ok(None))
                    && let Some(route) = routes.get(model).filter(|route| route.alias() == alias)
                {
                    targets += 1;
                    missing += usize::from(!ids.contains(route.model()));
                }
            }
            output.check(if missing == 0 { "pass" } else { "warn" }, name, format_args!("GET /models: {} IDs; {targets} effective model targets checked; {missing} absent; discovery does not prove tool support or entitlement", ids.len()));
        }
    }
    output
}

fn decode(body: &[u8]) -> Result<BTreeSet<String>, TransportError> {
    let invalid = TransportError::Protocol("invalid model inventory");
    let payload: Value = serde_json::from_slice(body)
        .map_err(|_| TransportError::Protocol("invalid model inventory"))?;
    let data = payload["data"].as_array().ok_or(invalid)?;
    Ok(data
        .iter()
        .filter_map(|entry| entry["id"].as_str().map(str::to_owned))
        .collect())
}

#[cfg(test)]
mod tests {
    use std::{
        io::{BufRead, BufReader, Read, Write},
        net::TcpListener,
        thread,
        time::Instant,
    };

    use revu_core::config::parse_config;

    use super::*;

    #[test]
    fn admin_state_discovery_blocks_unkeyed_or_policy_refused_requests() {
        let runtime = super::super::runtime().unwrap();
        for proxy in [false, true] {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            listener.set_nonblocking(true).unwrap();
            let port = listener.local_addr().unwrap().port();
            let config = parse_config(&format!("[engine.direct.endpoints.fixture]\ntransport='openai-compatible'\nbase_url='http://127.0.0.1:{port}/v1'\napi_key_env='FIXTURE_KEY'\n[engine.direct.models]\n'**'='fixture'"), None, std::path::Path::new("/")).unwrap();
            let mut output = CheckOutput::default();
            runtime.block_on(run_with_env(
                &mut output,
                &config,
                &Progress::default(),
                &|name| match name {
                    "HTTP_PROXY" if proxy => Some("http://127.0.0.1:1".into()),
                    "FIXTURE_KEY" if proxy => Some("must-not-leak".into()),
                    _ => None,
                },
            ));
            assert!(
                matches!(listener.accept(), Err(error) if error.kind() == std::io::ErrorKind::WouldBlock)
            );
            assert!(output.outcome.stdout.contains(if proxy {
                UNAVAILABLE
            } else {
                "environment variable is unset"
            }));
            assert!(!output.outcome.stdout.contains("must-not-leak"));
        }
    }

    #[test]
    fn admin_state_doctor_model_endpoints_run_concurrently_in_config_order() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let address = listener.local_addr().unwrap();
        let server = thread::spawn(move || {
            let deadline = Instant::now() + Duration::from_secs(2);
            let mut pending = std::collections::BTreeMap::new();
            for _ in 0..2 {
                let mut socket = loop {
                    match listener.accept() {
                        Ok((socket, _)) => break socket,
                        Err(error)
                            if error.kind() == std::io::ErrorKind::WouldBlock
                                && Instant::now() < deadline =>
                        {
                            thread::sleep(Duration::from_millis(5));
                        }
                        Err(error) => {
                            panic!("expected both inventory requests before replying: {error}")
                        }
                    }
                };
                socket.set_nonblocking(false).unwrap();
                socket
                    .set_read_timeout(Some(Duration::from_secs(2)))
                    .unwrap();
                let mut line = String::new();
                BufReader::new(&mut socket).read_line(&mut line).unwrap();
                pending.insert(line, socket);
            }
            for (alias, status) in [("second", 404), ("first", 503)] {
                let mut socket = pending
                    .remove(&format!("GET /{alias}/models HTTP/1.1\r\n"))
                    .unwrap();
                write!(
                    socket,
                    "HTTP/1.1 {status} status\r\nContent-Length: 0\r\n\r\n"
                )
                .unwrap();
            }
        });
        let config = parse_config(&format!("[engine.direct.endpoints.first]\ntransport='openai-compatible'\nbase_url='http://{address}/first'\n[engine.direct.endpoints.second]\ntransport='openai-compatible'\nbase_url='http://{address}/second'\n[engine.direct.models]\n'**'='first'"), None, std::path::Path::new("/")).unwrap();
        let mut output = CheckOutput::default();
        super::super::runtime().unwrap().block_on(run_with_env(
            &mut output,
            &config,
            &Progress::default(),
            &|_| None,
        ));
        server.join().unwrap();
        assert_eq!(output.outcome.code, 0);
        assert_eq!(
            output.outcome.stdout,
            "[warn] models:first: Model discovery unavailable (HTTP 503); not a runtime requirement\n[warn] models:second: Model discovery unavailable (HTTP 404); not a runtime requirement\n"
        );
    }

    #[test]
    fn admin_state_discovery_bounds_a_stalled_body() {
        use std::sync::mpsc;
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let (done, wait) = mpsc::channel();
        let server = thread::spawn(move || {
            let (mut socket, _) = listener.accept().unwrap();
            socket
                .set_read_timeout(Some(Duration::from_secs(1)))
                .unwrap();
            let mut request = [0; 8192];
            let read = socket.read(&mut request).unwrap();
            assert!(request[..read].starts_with(b"GET /models HTTP/1.1\r\n"));
            socket
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\n{")
                .unwrap();
            let _ = wait.recv_timeout(Duration::from_secs(2));
        });
        let runtime = super::super::runtime().unwrap();
        let client = HttpClient::new().unwrap();
        let result = runtime.block_on(client.model_inventory(
            &url,
            None,
            &|_| None,
            Duration::from_millis(100),
        ));
        done.send(()).unwrap();
        server.join().unwrap();
        assert_eq!(result, Err(TransportError::Timeout));
    }

    #[test]
    fn admin_state_discovery_dispatches_only_bounded_model_gets() {
        let runtime = super::super::runtime().unwrap();
        for (reply, expected) in [
            (
                "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n".to_owned(),
                "HTTP 404",
            ),
            (
                "HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\nwrong".to_owned(),
                "invalid, timed out",
            ),
            (
                format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n{}",
                    MAX_BYTES + 1,
                    "x".repeat(MAX_BYTES + 1)
                ),
                "exceeded 256 KiB",
            ),
            (
                {
                    let body = r#"{"data":[{"id":"unknown"}]}"#;
                    format!(
                        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n{body}",
                        body.len()
                    )
                },
                "absent; discovery",
            ),
        ] {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let port = listener.local_addr().unwrap().port();
            let server = thread::spawn(move || {
                let (mut socket, _) = listener.accept().unwrap();
                socket
                    .set_read_timeout(Some(Duration::from_secs(1)))
                    .unwrap();
                let mut command = [0; 8192];
                let bytes = socket.read(&mut command).unwrap();
                let request = std::str::from_utf8(&command[..bytes]).unwrap();
                assert!(
                    request.starts_with("GET /v1/models HTTP/1.1\r\n"),
                    "unexpected HTTP method/path"
                );
                let _ = socket.write_all(reply.as_bytes());
            });
            let config = parse_config(&format!("[engine.direct.endpoints.fixture]\ntransport='openai-compatible'\nbase_url='http://127.0.0.1:{port}/v1'\n[engine.direct.models]\n'**'='fixture'"), None, std::path::Path::new("/")).unwrap();
            let mut output = CheckOutput::default();
            runtime.block_on(run_with_env(
                &mut output,
                &config,
                &Progress::default(),
                &|_| None,
            ));
            server.join().unwrap();
            assert_eq!(output.outcome.code, 0);
            assert!(output.outcome.stdout.contains("[warn] models:fixture:"));
            assert!(
                output.outcome.stdout.contains(expected),
                "{}",
                output.outcome.stdout
            );
        }
    }
}
