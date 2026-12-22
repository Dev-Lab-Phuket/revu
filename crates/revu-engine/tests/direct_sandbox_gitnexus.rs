#[path = "support/direct_sandbox.rs"]
mod fixture;

use revu_core::test_support::TestContext;
use revu_engine::{
    runner::contracts::BoxFuture,
    tools::{
        gitnexus::{self, GitNexusProvider},
        policy::{GitNexusBinding, ToolContext, ToolHandler, ToolPolicy},
        process::ProcessError,
    },
};
use serde_json::{Value, json};
use std::{
    fs,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio_util::sync::CancellationToken;

#[derive(Default)]
struct Log {
    calls: Mutex<Vec<(String, Value)>>,
    outputs: Mutex<Vec<Value>>,
}
struct Provider(Arc<Log>);
impl GitNexusProvider for Provider {
    fn call<'a>(
        &'a self,
        _binding: &'a GitNexusBinding,
        method: &'a str,
        arguments: Value,
        _cancel: &'a CancellationToken,
        timeout: Duration,
    ) -> BoxFuture<'a, Result<Value, ProcessError>> {
        Box::pin(async move {
            assert_eq!(timeout, Duration::from_secs(45));
            let symbol = arguments[if method == "impact" { "target" } else { "name" }]
                .as_str()
                .unwrap()
                .to_owned();
            self.0
                .calls
                .lock()
                .unwrap()
                .push((method.to_owned(), arguments));
            let text = match symbol.as_str() {
                "malformed" => "private provider output".into(),
                "oversized" => "x".repeat(16 * 1024 + 1),
                "stalled" | "cancelled" => {
                    tokio::time::sleep(Duration::from_secs(60)).await;
                    "late response".into()
                }
                _ => r#"{"z":2,"a":{"z":3,"a":1}}"#.into(),
            };
            Ok(json!({"content":[{"type":"text","text":text}]}))
        })
    }
}
struct Capture(Arc<Log>);
impl ToolHandler for Capture {
    fn call<'a>(
        &'a self,
        name: &'a str,
        input: &'a Value,
        context: &'a ToolContext<'a>,
    ) -> BoxFuture<'a, Value> {
        Box::pin(async move {
            let provider = Provider(self.0.clone());
            let cancel = CancellationToken::new();
            let stop = cancel.clone();
            let cancellation = (input["name"] == "cancelled").then(|| {
                tokio::spawn(async move {
                    tokio::time::sleep(Duration::from_millis(15)).await;
                    stop.cancel();
                })
            });
            let result = gitnexus::run(
                input,
                context,
                &provider,
                &cancel,
                name == "gitnexus_impact",
            )
            .await;
            if let Some(cancellation) = cancellation {
                cancellation.await.unwrap();
            }
            self.0.outputs.lock().unwrap().push(result.clone());
            result
        })
    }
}

fn fixture() -> (TestContext, GitNexusBinding) {
    let ctx = TestContext::new().unwrap();
    let source = ctx.root().join("source");
    fs::create_dir_all(source.join(".gitnexus")).unwrap();
    fs::write(source.join(".gitnexus/run.cjs"), "injected provider only").unwrap();
    fs::write(ctx.repo.join("visible.ts"), "").unwrap();
    fs::write(ctx.repo.join("ignored.ts"), "").unwrap();
    (ctx, GitNexusBinding::from_trusted_repo(&source).unwrap())
}

#[test]
fn direct_sandbox_gitnexus_mcp_subprocess() {
    // Seed ambient overrides in a separate test process; never mutate the
    // shared environment of the concurrent integration tests.
    let ctx = TestContext::new().unwrap();
    let result = std::process::Command::new(std::env::current_exe().unwrap())
        .args([
            "--ignored",
            "--exact",
            "mcp_subprocess_probe",
            "--nocapture",
        ])
        .env_clear()
        .env("PATH", std::env::var_os("PATH").unwrap())
        .env("TMPDIR", ctx.root())
        .env("HOME", &ctx.home)
        .env("GIT_DIR", "fixture-git-dir")
        .env("GIT_WORK_TREE", "fixture-work-tree")
        .current_dir(&ctx.repo)
        .output()
        .unwrap();
    assert!(
        result.status.success(),
        "{}\n{}",
        String::from_utf8_lossy(&result.stdout),
        String::from_utf8_lossy(&result.stderr),
    );
}

#[tokio::test]
#[ignore = "invoked with Git overrides by the subprocess test"]
async fn mcp_subprocess_probe() {
    assert_eq!(std::env::var("GIT_DIR").as_deref(), Ok("fixture-git-dir"));
    let (_ctx, binding) = fixture();
    fs::write(binding.launcher(), MCP_FIXTURE).unwrap();
    let cancel = CancellationToken::new();
    let call = |name| {
        gitnexus::McpProvider.call(
            &binding,
            "context",
            json!({"name":name,"repo":"untrusted"}),
            &cancel,
            Duration::from_secs(5),
        )
    };
    assert_eq!(
        call("Bélow").await.unwrap(),
        json!({"content":[{"type":"text","text":"{\"ok\":true}"}]}),
    );
    assert_eq!(call("Above").await, Err(ProcessError::Io));
}

const MCP_FIXTURE: &str = r#"
const assert = require('node:assert/strict');
assert.equal(process.argv[2], 'mcp');
assert.equal(Object.keys(process.env).some(key => key.startsWith('GIT_')), false);
let buffer = Buffer.alloc(0);
let step = 0;
function send(message) {
  const body = JSON.stringify(message);
  process.stdout.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
}
process.stdin.on('data', chunk => {
  buffer = Buffer.concat([buffer, chunk]);
  for (;;) {
    const end = buffer.indexOf('\r\n\r\n');
    if (end === -1) return;
    const header = /^Content-Length: (\d+)$/.exec(buffer.subarray(0, end).toString());
    assert.ok(header);
    const last = end + 4 + Number(header[1]);
    if (buffer.length < last) return;
    const message = JSON.parse(buffer.subarray(end + 4, last));
    buffer = buffer.subarray(last);
    assert.equal(message.jsonrpc, '2.0');
    switch (++step) {
      case 1:
        assert.equal(message.method, 'initialize');
        assert.equal(message.id, 1);
        assert.equal(message.params.protocolVersion, '2024-11-05');
        send({jsonrpc: '2.0', id: 1, result: {protocolVersion: '2024-11-05'}});
        break;
      case 2:
        assert.equal(message.method, 'notifications/initialized');
        assert.equal(message.id, undefined);
        break;
      case 3: {
        assert.equal(message.method, 'tools/call');
        assert.equal(message.id, 2);
        assert.equal(message.params.name, 'context');
        const args = message.params.arguments;
        assert.equal(args.repo, process.cwd());
        assert.ok(args.name === 'Bélow' || args.name === 'Above');
        // Neither stream alone reaches 128 KiB. Only Above exceeds it in total.
        const noise = 'x'.repeat((args.name === 'Above' ? 100 : 48) * 1024);
        process.stderr.write(noise, () => {
          send({jsonrpc: '2.0', method: 'notifications/message', params: {data: noise}});
          // Above stays open: a missing cap must time out, not return an I/O error on EOF.
          if (args.name === 'Bélow') {
            send({jsonrpc: '2.0', id: 2, result: {content: [{type: 'text', text: '{"ok":true}'}]}});
          }
        });
        break;
      }
      default: assert.fail('unexpected request');
    }
  }
});
"#;

#[tokio::test]
async fn direct_sandbox_gitnexus_validates_paths_arguments_and_output() {
    let (ctx, binding) = fixture();
    let log = Arc::new(Log::default());
    let calls = [
        (
            "gitnexus_impact",
            json!({"symbol":"Widget","file":"visible.ts"}),
        ),
        ("gitnexus_context", json!({"name":"Widget"})),
        (
            "gitnexus_impact",
            json!({"symbol":"Widget","file":"ignored.ts"}),
        ),
        (
            "gitnexus_context",
            json!({"name":"Widget","file":"../source/.gitnexus/run.cjs"}),
        ),
        ("gitnexus_context", json!({"name":"malformed"})),
        ("gitnexus_context", json!({"name":"oversized"})),
    ];
    fixture::run(
        &ctx,
        ToolPolicy::new(&["ignored.ts".into()], Some(binding)),
        Box::new(Capture(log.clone())),
        "reviewer",
        None,
        &calls,
    )
    .await
    .unwrap();
    let recorded = log.calls.lock().unwrap();
    assert_eq!(recorded.len(), 4);
    assert_eq!(
        recorded[0],
        (
            "impact".into(),
            json!({"target":"Widget","direction":"upstream","maxDepth":2,"limit":20,"summaryOnly":true,"file_path":"visible.ts"})
        )
    );
    assert_eq!(
        recorded[1],
        (
            "context".into(),
            json!({"name":"Widget","include_content":false})
        )
    );
    let got = log.outputs.lock().unwrap();
    assert_eq!(
        got[..2],
        vec![json!({"ok":true,"result":"{\"a\":{\"a\":1,\"z\":3},\"z\":2}"}); 2]
    );
    assert_eq!(got[2], json!({"ok":false,"error":"gitnexus impact failed"}));
    assert_eq!(
        got[3..],
        vec![json!({"ok":false,"error":"gitnexus context failed"}); 3]
    );
}

#[tokio::test]
async fn direct_sandbox_gitnexus_refuses_unoffered_or_stale_bindings() {
    let (ctx, binding) = fixture();
    let log = Arc::new(Log::default());
    let calls = [("gitnexus_context", json!({"name":"Widget"}))];
    fixture::run(
        &ctx,
        ToolPolicy::new(&[], None),
        Box::new(Capture(log.clone())),
        "reviewer",
        None,
        &calls,
    )
    .await
    .unwrap();
    assert!(log.outputs.lock().unwrap().is_empty());
    fixture::run(
        &ctx,
        ToolPolicy::new(&[], Some(binding.clone())),
        Box::new(Capture(log.clone())),
        "verifier",
        None,
        &calls,
    )
    .await
    .unwrap();
    assert!(log.outputs.lock().unwrap().is_empty());
    fs::remove_file(binding.launcher()).unwrap();
    fixture::run(
        &ctx,
        ToolPolicy::new(&[], Some(binding)),
        Box::new(Capture(log.clone())),
        "reviewer",
        None,
        &calls,
    )
    .await
    .unwrap();
    assert!(log.calls.lock().unwrap().is_empty());
    assert_eq!(
        *log.outputs.lock().unwrap(),
        [json!({"ok":false,"error":"gitnexus context failed"})]
    );
}

#[tokio::test(start_paused = true)]
async fn direct_sandbox_gitnexus_timeout_and_cancellation_discard_late_results() {
    let (ctx, binding) = fixture();
    let log = Arc::new(Log::default());
    let calls = [
        ("gitnexus_context", json!({"name":"stalled"})),
        ("gitnexus_context", json!({"name":"cancelled"})),
    ];
    tokio::time::timeout(
        Duration::from_secs(46),
        fixture::run(
            &ctx,
            ToolPolicy::new(&[], Some(binding)),
            Box::new(Capture(log.clone())),
            "reviewer",
            None,
            &calls,
        ),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(log.calls.lock().unwrap().len(), 2);
    assert_eq!(
        *log.outputs.lock().unwrap(),
        [
            json!({"ok":false,"error":"gitnexus context failed"}),
            json!({"ok":false,"error":"aborted"})
        ]
    );
}
