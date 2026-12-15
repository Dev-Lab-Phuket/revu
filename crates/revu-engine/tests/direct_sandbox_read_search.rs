#[path = "support/direct_sandbox.rs"]
mod fixture;

use revu_core::test_support::TestContext;
use revu_engine::{
    runner::contracts::BoxFuture,
    tools::{
        dispatch::SandboxTools,
        gitnexus::McpProvider,
        policy::{ToolContext, ToolHandler, ToolPolicy},
        process::{ProcessOptions, ProcessResult, ProcessRunner},
    },
};
use serde_json::{Value, json};
use std::{
    fs,
    sync::{Arc, Mutex},
};

struct Capture {
    tools: SandboxTools,
    results: Arc<Mutex<Vec<Value>>>,
}
impl ToolHandler for Capture {
    fn call<'a>(
        &'a self,
        name: &'a str,
        input: &'a Value,
        context: &'a ToolContext<'a>,
    ) -> BoxFuture<'a, Value> {
        Box::pin(async move {
            let value = if input["path"] == "denied.txt" {
                revu_engine::tools::read::run_with_open(
                    input,
                    context,
                    &tokio_util::sync::CancellationToken::new(),
                    false,
                    |path| {
                        Err(std::io::Error::new(
                            std::io::ErrorKind::PermissionDenied,
                            path.display().to_string(),
                        ))
                    },
                )
            } else {
                self.tools.call(name, input, context).await
            };
            self.results.lock().unwrap().push(value.clone());
            value
        })
    }
}

async fn results(ctx: &TestContext, tools: SandboxTools, calls: &[(&str, Value)]) -> Vec<Value> {
    let results = Arc::new(Mutex::new(Vec::new()));
    fixture::run(
        ctx,
        ToolPolicy::new(&["**/secret.txt".into()], None),
        Box::new(Capture {
            tools,
            results: results.clone(),
        }),
        "reviewer",
        None,
        calls,
    )
    .await
    .unwrap();
    Arc::try_unwrap(results).unwrap().into_inner().unwrap()
}

#[tokio::test]
async fn direct_sandbox_read_file_containment_and_failures() {
    let ctx = TestContext::new().unwrap();
    fs::write(ctx.repo.join("visible.txt"), "first\r\nsecond\n").unwrap();
    fs::write(ctx.repo.join("secret.txt"), "do not disclose").unwrap();
    fs::write(ctx.root().join("outside.txt"), "do not disclose").unwrap();
    fs::create_dir(ctx.repo.join("directory")).unwrap();
    fs::write(ctx.repo.join("denied.txt"), "do not disclose").unwrap();
    let mut calls = vec![
        ("read_file", json!({"path":"visible.txt"})),
        (
            "read_file",
            json!({"path":"visible.txt","start_line":3,"end_line":4}),
        ),
    ];
    calls.extend(
        [
            "secret.txt",
            "../outside.txt",
            "missing",
            "directory",
            "denied.txt",
        ]
        .map(|path| ("read_file", json!({"path":path}))),
    );
    let got = results(&ctx, SandboxTools::default(), &calls).await;
    assert_eq!(
        got[0],
        json!({"ok":true,"path":"visible.txt","start_line":1,"end_line":2,"content":"first\nsecond","truncated":false})
    );
    assert_eq!(
        got[1],
        json!({"ok":false,"error":"range starts beyond end of file"})
    );
    assert_eq!(got[2..], vec![json!({"ok":false,"error":"read failed"}); 5]);
}

#[tokio::test]
async fn direct_sandbox_read_file_limits() {
    let ctx = TestContext::new().unwrap();
    let bytes = format!(
        "{}{}",
        ("x".repeat(1999) + "\n").repeat(131),
        "x".repeat(144)
    );
    let files = [
        "x\n".repeat(400),
        "x\n".repeat(401),
        "x".repeat(2000),
        "x".repeat(2001),
        bytes.clone(),
        bytes + "x",
    ];
    let calls: Vec<_> = files
        .iter()
        .enumerate()
        .map(|(i, text)| {
            let path = format!("f{i}");
            fs::write(ctx.repo.join(&path), text).unwrap();
            ("read_file", json!({"path":path}))
        })
        .collect();
    let got = results(&ctx, SandboxTools::default(), &calls).await;
    for (index, value) in got.iter().enumerate() {
        assert_eq!(value["ok"], true);
        assert_eq!(value["truncated"], index % 2 == 1);
        assert_eq!(value.get("notice").is_some(), index % 2 == 1);
    }
    let (pairs, remainder) = got.as_chunks::<2>();
    assert!(remainder.is_empty());
    for pair in pairs {
        assert_eq!(pair[0]["content"], pair[1]["content"]);
    }
}

#[tokio::test]
async fn direct_sandbox_read_signatures_uses_reference_parser() {
    let ctx = TestContext::new().unwrap();
    let source = "export function greet(): string {\n  return 'BODY';\n}\n";
    fs::write(ctx.repo.join("source.ts"), source).unwrap();
    let got = results(
        &ctx,
        SandboxTools::default(),
        &[("read_signatures", json!({"path":"source.ts"}))],
    )
    .await;
    let expected = serde_json::to_value(revu_core::input::declarations::parse_declarations(
        "source.ts",
        source,
    ))
    .unwrap();
    assert_eq!(got[0]["status"], expected["status"]);
    assert_eq!(got[0]["declarations"], expected["declarations"]);
    assert_eq!(got[0]["declarations"][0]["name"], "greet");
    assert!(!got[0].to_string().contains("BODY"));
}

#[tokio::test]
async fn direct_sandbox_glob_matches_paths_and_excludes_ignores() {
    let ctx = TestContext::new().unwrap();
    fs::create_dir(ctx.repo.join("src")).unwrap();
    for path in [
        "root.ts",
        "src/.hidden.ts",
        "src/main.js",
        "src/secret.txt",
        "src/other.txt",
    ] {
        fs::write(ctx.repo.join(path), "").unwrap();
    }
    let got = results(
        &ctx,
        SandboxTools::default(),
        &[("glob", json!({"pattern":"**/*.{ts,txt}"}))],
    )
    .await;
    assert_eq!(
        got,
        [json!({"ok":true,"paths":["root.ts","src/.hidden.ts","src/other.txt"],"truncated":false})]
    );
}

#[tokio::test]
async fn direct_sandbox_listing_one_level_and_path_caps() {
    let ctx = TestContext::new().unwrap();
    fs::create_dir(ctx.repo.join("src")).unwrap();
    fs::write(ctx.repo.join("secret.txt"), "").unwrap();
    for index in 0..200 {
        fs::write(ctx.repo.join(format!("src/{index:03}")), "").unwrap();
    }
    let got = results(
        &ctx,
        SandboxTools::default(),
        &[("list", json!({})), ("list", json!({"path":"src"}))],
    )
    .await;
    assert_eq!(got[0], json!({"ok":true,"paths":["src"],"truncated":false}));
    assert_eq!(got[1]["paths"].as_array().unwrap().len(), 200);
    assert_eq!(got[1]["truncated"], false);
    fs::write(ctx.repo.join("src/200"), "").unwrap();
    let more = results(
        &ctx,
        SandboxTools::default(),
        &[("list", json!({"path":"src"}))],
    )
    .await;
    assert_eq!(more[0]["paths"], got[1]["paths"]);
    assert_eq!(more[0]["truncated"], true);
}

#[tokio::test]
async fn direct_sandbox_glob_traversal_limit_counts_nonmatches() {
    let ctx = TestContext::new().unwrap();
    // Every entry, including nonmatches, counts toward the enumeration limit.
    for index in 0..49_999 {
        fs::write(ctx.repo.join(format!("a{index:05}")), "").unwrap();
    }
    fs::write(ctx.repo.join("z.ts"), "").unwrap();
    let calls = [("glob", json!({"pattern":"*.ts"}))];
    let at = results(&ctx, SandboxTools::default(), &calls).await;
    assert_eq!(at, [json!({"ok":true,"paths":["z.ts"],"truncated":false})]);
    fs::write(ctx.repo.join("b"), "").unwrap();
    let over = results(&ctx, SandboxTools::default(), &calls).await;
    assert_eq!(over[0]["ok"], true);
    assert_eq!(over[0]["truncated"], true);
    assert_eq!(
        over[0]["notice"],
        "Output truncated after 200 paths or 50000 visited entries."
    );
    // A truncated directory is sampled in filesystem order, then the sample is sorted.
    assert!(over[0]["paths"] == json!([]) || over[0]["paths"] == json!(["z.ts"]));
}

struct Grep;
impl ProcessRunner for Grep {
    fn run<'a>(
        &'a self,
        argv: &'a [&str],
        options: ProcessOptions<'a>,
    ) -> BoxFuture<'a, Result<ProcessResult, revu_engine::tools::process::ProcessError>> {
        Box::pin(async move {
            assert_eq!(argv[0], "rg");
            assert!(!options.git);
            let query = argv[argv.len() - 2];
            let line = |i, path| {
                json!({"type":"match","data":{"path":{"text":path},"lines":{"text":"match\n"},"line_number":i}}).to_string()
            };
            let output = match query {
                "empty" => ProcessResult {
                    exit_code: 1,
                    ..Default::default()
                },
                "failed" => ProcessResult {
                    exit_code: 2,
                    stderr: "secret host path".into(),
                    truncated: true,
                    ..Default::default()
                },
                "killed" => ProcessResult {
                    exit_code: 1,
                    stdout: [line(1, "visible.txt"), line(2, "secret.txt")].join("\n"),
                    truncated: true,
                    killed_for_output: true,
                    ..Default::default()
                },
                size => ProcessResult {
                    stdout: (1..=size.parse().unwrap())
                        .map(|i| line(i, "visible.txt"))
                        .collect::<Vec<_>>()
                        .join("\n"),
                    ..Default::default()
                },
            };
            Ok(output)
        })
    }
}

#[tokio::test]
async fn direct_sandbox_grep_outcomes_and_match_limit() {
    let ctx = TestContext::new().unwrap();
    fs::write(ctx.repo.join("visible.txt"), "match").unwrap();
    fs::write(ctx.repo.join("secret.txt"), "match").unwrap();
    let got = results(
        &ctx,
        SandboxTools::new(Box::new(Grep), Box::new(McpProvider)),
        &["empty", "failed", "killed", "100", "101"]
            .map(|pattern| ("grep", json!({"pattern":pattern}))),
    )
    .await;
    assert_eq!(got[0], json!({"ok":true,"matches":[],"truncated":false}));
    assert_eq!(got[1], json!({"ok":false,"error":"grep failed"}));
    assert_eq!(got[2]["matches"], json!(["visible.txt:1:match"]));
    assert_eq!(got[2]["truncated"], true);
    assert_eq!(got[3]["matches"].as_array().unwrap().len(), 100);
    assert_eq!(got[3]["truncated"], false);
    assert_eq!(got[4]["matches"], got[3]["matches"]);
    assert_eq!(got[4]["truncated"], true);
}
