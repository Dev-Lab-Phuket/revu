mod providers_support;

use providers_support::{Sandbox, http::Server};
use std::io::{Read, Write};
use std::net::TcpStream;
use std::time::Duration;

fn check_exec(name: &str) {
    let sandbox = Sandbox::new();
    let parent = std::env::var_os("PATH");
    sandbox.fake(name, "printf '%s\\n' \"$HOME\" \"$REVU_STATE_PATH\" \"$PWD\" \"${GH_TOKEN-unset}\" \"${CONTEXT7_API_KEY-unset}\" \"$1\"");
    let output = sandbox.command(name).arg("fixture").output().unwrap();
    assert!(output.status.success());
    let stdout = String::from_utf8(output.stdout).unwrap();
    let lines: Vec<_> = stdout.lines().collect();
    assert_eq!(lines[0], sandbox.path("home").to_str().unwrap());
    assert_eq!(lines[1], sandbox.path("state/state.db").to_str().unwrap());
    assert_eq!(
        std::path::Path::new(lines[2]).canonicalize().unwrap(),
        sandbox.checkout().canonicalize().unwrap()
    );
    assert_eq!(&lines[3..], ["unset", "unset", "fixture"]);
    assert_eq!(std::env::var_os("PATH"), parent);
}

#[tokio::test]
async fn providers_vcs_child_path_gh() {
    let sandbox = Sandbox::new();
    sandbox.fake(
        "gh",
        r#"/usr/bin/env | /usr/bin/cut -d= -f1 > "$HOME/gh-env"; printf '7\n'"#,
    );
    let keys = "ACTIVE_KEY UNUSED_KEY CONTEXT7_API_KEY GH_TOKEN SSH_AUTH_SOCK HTTPS_PROXY";
    let mut env = sandbox.env();
    env.extend(
        keys.split_whitespace()
            .map(|key| (key.into(), "fixture".into())),
    );
    let fixture = "[engine.direct]\n\
         endpoints.active = { transport = 'openai-compatible', base_url = 'http://127.0.0.1:1', api_key_env = 'ACTIVE_KEY' }\n\
         endpoints.unused = { transport = 'openai-compatible', base_url = 'http://127.0.0.1:1', api_key_env = 'UNUSED_KEY' }\n\
         models.'fixture/reviewer' = 'active'\n";
    let config = revu_core::config::parse_config(fixture, None, &sandbox.path("home")).unwrap();
    let gh = revu_engine::vcs::github_provider(&config, "gh", &env, None, None).unwrap();
    assert_eq!(gh.current_pr_number("/".as_ref(), None).await.unwrap(), 7);
    let names = std::fs::read_to_string(sandbox.path("home/gh-env")).unwrap();
    for (i, key) in keys.split_whitespace().enumerate() {
        assert_eq!(names.lines().any(|name| name == key), i >= 3, "{key}");
    }
}

#[test]
fn providers_context_child_path_gitnexus_lean_ctx_qmd() {
    for name in ["gitnexus", "lean-ctx", "qmd"] {
        check_exec(name);
    }
}

#[test]
fn providers_memory_docs_loopback_fixture() {
    let server = Server::bind();
    let origin = server.origin();
    std::thread::scope(|scope| {
        let worker = scope.spawn(|| server.reply(201, "{\"ok\":true}").unwrap());
        let mut client = TcpStream::connect(origin.strip_prefix("http://").unwrap()).unwrap();
        client
            .set_read_timeout(Some(Duration::from_secs(3)))
            .unwrap();
        client
            .write_all(
                b"POST /test?q=one HTTP/1.1\r\nContent-Length: 2\r\nX-Fixture: yes\r\n\r\n{}",
            )
            .unwrap();
        let mut response = String::new();
        client.read_to_string(&mut response).unwrap();
        let request = worker.join().unwrap();
        assert!(response.starts_with("HTTP/1.1 201 "));
        assert!(response.ends_with("\r\n\r\n{\"ok\":true}"));
        assert_eq!(request.method, "POST");
        assert_eq!(request.target, "/test?q=one");
        assert_eq!(request.header("x-fixture"), Some("yes"));
        assert_eq!(request.body, b"{}");
    });
}
