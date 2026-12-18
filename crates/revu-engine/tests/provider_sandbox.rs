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

#[test]
fn providers_vcs_child_path_gh() {
    check_exec("gh");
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
