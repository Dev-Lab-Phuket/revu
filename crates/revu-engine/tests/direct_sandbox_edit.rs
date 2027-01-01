#[path = "support/direct_sandbox.rs"]
mod fixture;

use revu_core::test_support::TestContext;
use revu_engine::{
    runner::contracts::{BoxFuture, RunError},
    tools::{
        edit,
        policy::{ToolContext, ToolHandler, ToolPolicy, Worktree},
    },
};
use serde_json::{Value, json};
use std::{
    fs,
    io::Write,
    sync::{Arc, Mutex},
};
use tokio_util::sync::CancellationToken;

#[derive(Default)]
struct Log(Mutex<Vec<Value>>);
struct Editor(Arc<Log>);
impl ToolHandler for Editor {
    fn call<'a>(
        &'a self,
        name: &'a str,
        input: &'a Value,
        context: &'a ToolContext<'a>,
    ) -> BoxFuture<'a, Value> {
        Box::pin(async move {
            assert_eq!(name, "edit_file");
            let signal = CancellationToken::new();
            let behavior = input["new_text"].as_str().unwrap();
            let result = edit::edit(
                input,
                context,
                &signal,
                |file, bytes| {
                    if behavior == "write-failure" {
                        return Err(std::io::ErrorKind::PermissionDenied.into());
                    }
                    file.write_all(bytes)?;
                    if behavior == "mode-drift" {
                        use std::os::unix::fs::PermissionsExt;
                        fs::set_permissions(
                            context.worktree().root().join("file"),
                            fs::Permissions::from_mode(0o755),
                        )?;
                    }
                    if behavior == "cancel" {
                        signal.cancel();
                    }
                    Ok(())
                },
                |temp, target| {
                    if behavior == "rename-failure" {
                        return Err(std::io::ErrorKind::PermissionDenied.into());
                    }
                    fs::rename(temp, target)
                },
            );
            self.0.0.lock().unwrap().push(result.clone());
            result
        })
    }
}

fn call(path: &str, old: &str, new: &str) -> (&'static str, Value) {
    (
        "edit_file",
        json!({"path":path,"old_text":old,"new_text":new}),
    )
}

#[tokio::test]
async fn direct_sandbox_edit_authority_and_noop() {
    let ctx = TestContext::new().unwrap();
    fs::write(ctx.repo.join("file"), "before").unwrap();
    fs::write(ctx.repo.join("other"), "before").unwrap();
    let worktree = Worktree::bind(&ctx.repo).unwrap();
    let scope = worktree
        .mint_write_scope(&["file".into()], &ToolPolicy::new(&[], None))
        .unwrap();
    let log = Arc::new(Log::default());
    let policy = || ToolPolicy::new(&[], None);
    let handler = || Box::new(Editor(log.clone()));
    let attempt = call("file", "before", "after");
    for (agent, invalid) in [("reviewer", Some(&scope)), ("fixer", None)] {
        let result = fixture::run(
            &ctx,
            policy(),
            handler(),
            agent,
            invalid,
            std::slice::from_ref(&attempt),
        )
        .await;
        assert!(matches!(result.unwrap_err().kind, RunError::Authority));
    }
    fixture::run(
        &ctx,
        policy(),
        handler(),
        "reviewer",
        None,
        std::slice::from_ref(&attempt),
    )
    .await
    .unwrap();
    assert!(log.0.lock().unwrap().is_empty());
    fixture::run(
        &ctx,
        policy(),
        handler(),
        "fixer",
        Some(&scope),
        &[
            call("other", "before", "after"),
            call("file", "before", "before"),
            attempt,
        ],
    )
    .await
    .unwrap();
    assert_eq!(
        *log.0.lock().unwrap(),
        [
            json!({"ok":false,"error":"PATH_DENIED"}),
            json!({"ok":true,"changed":false}),
            json!({"ok":true,"changed":true})
        ]
    );
    assert_eq!(fs::read_to_string(ctx.repo.join("file")).unwrap(), "after");
    assert_eq!(
        fs::read_to_string(ctx.repo.join("other")).unwrap(),
        "before"
    );

    let protected = [
        "pkg/.revu.yaml",
        "pkg/.REVU.YML",
        "pkg/.coderabbit.yaml",
        "pkg/.coderabbit.yml",
        "engine/settings",
    ];
    let paths: Vec<_> = protected.into_iter().chain(["pkg/sibling"]).collect();
    for path in &paths {
        let path = ctx.repo.join(path);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, "before").unwrap();
    }
    let scope = worktree
        .mint_write_scope(
            &paths.iter().map(|p| (*p).into()).collect::<Vec<_>>(),
            &policy(),
        )
        .unwrap();
    log.0.lock().unwrap().clear();
    let calls: Vec<_> = paths
        .iter()
        .map(|path| call(path, "before", "after"))
        .collect();
    fixture::run(&ctx, policy(), handler(), "fixer", Some(&scope), &calls)
        .await
        .unwrap();
    let results = log.0.lock().unwrap();
    assert_eq!(results.len(), paths.len());
    for (path, result) in protected.iter().zip(results.iter()) {
        assert_eq!(*result, json!({"ok":false,"error":"PATH_DENIED"}), "{path}");
        assert_eq!(fs::read(ctx.repo.join(path)).unwrap(), b"before");
    }
    assert_eq!(results.last().unwrap(), &json!({"ok":true,"changed":true}));
    assert_eq!(fs::read(ctx.repo.join("pkg/sibling")).unwrap(), b"after");
    for dir in ["pkg", "engine"] {
        assert!(!fs::read_dir(ctx.repo.join(dir)).unwrap().any(|entry| {
            entry
                .unwrap()
                .file_name()
                .to_string_lossy()
                .starts_with(".revu-edit-")
        }));
    }
}

#[cfg(unix)]
#[tokio::test]
async fn direct_sandbox_edit_atomic_failures_cancellation_and_mode() {
    use std::os::unix::fs::PermissionsExt;
    for (source, old, new, expected, contents) in [
        (
            &b"original\n"[..],
            "none",
            "x",
            "STALE_CONTENT",
            &b"original\n"[..],
        ),
        (&b"aaa"[..], "aa", "x", "STALE_CONTENT", &b"aaa"[..]),
        (&b"\xff"[..], "a", "x", "CONTENT_INVALID", &b"\xff"[..]),
        (
            &b"original\n"[..],
            "original",
            "write-failure",
            "IO_FAILED",
            &b"original\n"[..],
        ),
        (
            &b"original\n"[..],
            "original",
            "rename-failure",
            "IO_FAILED",
            &b"original\n"[..],
        ),
        (
            &b"original\n"[..],
            "original",
            "mode-drift",
            "STALE_CONTENT",
            &b"original\n"[..],
        ),
        (
            &b"original\n"[..],
            "original",
            "cancel",
            "ABORTED",
            &b"original\n"[..],
        ),
        (
            &b"original\n"[..],
            "original",
            "updated",
            "",
            &b"updated\n"[..],
        ),
    ] {
        let ctx = TestContext::new().unwrap();
        let file = ctx.repo.join("file");
        fs::write(&file, source).unwrap();
        fs::set_permissions(&file, fs::Permissions::from_mode(0o751)).unwrap();
        let log = Arc::new(Log::default());
        let policy = ToolPolicy::new(&[], None);
        let scope = Worktree::bind(&ctx.repo)
            .unwrap()
            .mint_write_scope(&["file".into()], &policy)
            .unwrap();
        fixture::run(
            &ctx,
            policy,
            Box::new(Editor(log.clone())),
            "fixer",
            Some(&scope),
            &[call("file", old, new)],
        )
        .await
        .unwrap();
        let result = &log.0.lock().unwrap()[0];
        assert_eq!(
            *result,
            if expected.is_empty() {
                json!({"ok":true,"changed":true})
            } else {
                json!({"ok":false,"error":expected})
            }
        );
        assert_eq!(fs::read(&file).unwrap(), contents);
        assert_eq!(
            fs::metadata(&file).unwrap().permissions().mode() & 0o777,
            if new == "mode-drift" { 0o755 } else { 0o751 }
        );
        assert!(fs::read_dir(&ctx.repo).unwrap().all(|entry| {
            !entry
                .unwrap()
                .file_name()
                .to_string_lossy()
                .starts_with(".revu-edit-")
        }));
    }
}

#[cfg(unix)]
#[tokio::test]
async fn direct_sandbox_edit_rejects_permissions_changed_after_authorization() {
    use std::os::unix::fs::PermissionsExt;

    let ctx = TestContext::new().unwrap();
    let file = ctx.repo.join("file");
    fs::write(&file, "before").unwrap();
    fs::set_permissions(&file, fs::Permissions::from_mode(0o644)).unwrap();
    let policy = ToolPolicy::new(&[], None);
    let scope = Worktree::bind(&ctx.repo)
        .unwrap()
        .mint_write_scope(&["file".into()], &policy)
        .unwrap();
    fs::set_permissions(&file, fs::Permissions::from_mode(0o755)).unwrap();
    let log = Arc::new(Log::default());
    fixture::run(
        &ctx,
        policy,
        Box::new(Editor(log.clone())),
        "fixer",
        Some(&scope),
        &[call("file", "before", "after")],
    )
    .await
    .unwrap();
    assert_eq!(
        *log.0.lock().unwrap(),
        [json!({"ok":false,"error":"PATH_DENIED"})]
    );
    assert_eq!(fs::read_to_string(&file).unwrap(), "before");
    assert_eq!(
        fs::metadata(&file).unwrap().permissions().mode() & 0o777,
        0o755
    );
}

#[tokio::test]
async fn direct_sandbox_edit_refuses_oversized_replacement() {
    let ctx = TestContext::new().unwrap();
    let file = ctx.repo.join("file");
    let data = format!("{}!", "x".repeat(edit::MAX_FIX_FILE_BYTES - 1));
    fs::write(&file, &data).unwrap();
    let log = Arc::new(Log::default());
    let policy = ToolPolicy::new(&[], None);
    let scope = Worktree::bind(&ctx.repo)
        .unwrap()
        .mint_write_scope(&["file".into()], &policy)
        .unwrap();
    fixture::run(
        &ctx,
        policy,
        Box::new(Editor(log.clone())),
        "fixer",
        Some(&scope),
        &[call("file", "!", "!!")],
    )
    .await
    .unwrap();
    assert_eq!(
        log.0.lock().unwrap()[0],
        json!({"ok":false,"error":"FILE_TOO_LARGE"})
    );
    assert_eq!(fs::read_to_string(file).unwrap(), data);
}
