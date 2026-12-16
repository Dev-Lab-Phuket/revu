use std::{fs, io, path::Path, process::Command};

use revu_core::test_support::TestContext;
use revu_engine::{
    memory::learnings::LearningStore,
    rules::migration::{self, MANIFEST},
};

const SOURCE: &str =
    "reviews:\n  path_instructions:\n    - path: src/a.ts\n      instructions: Keep APIs stable\n";
const LEARNING: &str = "- id: L-0001\n  kind: rule\n  scope: rule\n  pattern: src/a.ts\n  rule_id: coderabbit:src/a.ts#keep-apis-stable\n  statement: Keep it\n  source: { pr: 1, thread: t, author: me }\n  hits: 0\n  last_hit: null\n  created: 2026-01-01\n";

type Result<T = ()> = std::result::Result<T, Box<dyn std::error::Error>>;

fn git(root: &Path, args: &[&str]) -> io::Result<()> {
    let out = Command::new("git")
        .env_clear()
        .env("PATH", "/usr/bin:/bin")
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .current_dir(root)
        .args(args)
        .output()?;
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    Ok(())
}

fn fixture() -> Result<(TestContext, LearningStore)> {
    let ctx = TestContext::new()?;
    fs::create_dir(ctx.repo.join("src"))?;
    fs::write(ctx.repo.join("src/a.ts"), "witness")?;
    fs::write(ctx.repo.join(".coderabbit.yaml"), SOURCE)?;
    git(&ctx.repo, &["init", "-q"])?;
    git(&ctx.repo, &["add", "."])?;
    let store = LearningStore::new(&ctx.home.join("learnings.yaml"))?;
    fs::write(store.path(), LEARNING)?;
    Ok((ctx, store))
}

#[test]
fn admin_files_preview_binds_source_alias_inventory_and_learning() -> Result {
    for drift in ["source", "alias", "index", "learning", "destination"] {
        let (ctx, store) = fixture()?;
        let output = ctx.repo.join(".revu.yaml");
        let plan = migration::prepare(&ctx.repo, None, &store)?;
        assert!(
            plan.render()
                .contains("+  rule_id: yaml:src/a.ts#keep-apis-stable")
        );
        match drift {
            "source" => fs::write(
                ctx.repo.join(".coderabbit.yaml"),
                format!("{SOURCE}# drift\n"),
            )?,
            "alias" => fs::write(ctx.repo.join(".revu.yml"), "revu: {}\n")?,
            "index" => git(&ctx.repo, &["update-index", "--force-remove", "src/a.ts"])?,
            "learning" => fs::write(
                store.path(),
                LEARNING.replace("Keep it", "Keep this instead"),
            )?,
            "destination" => fs::write(&output, "competing output\n")?,
            _ => unreachable!(),
        }
        let before = fs::read(store.path())?;
        assert!(
            plan.publish(&store, true).is_err(),
            "drift accepted for {drift}"
        );
        assert!(!ctx.repo.join(MANIFEST).exists());
        assert_eq!(fs::read(store.path())?, before);
        if drift == "destination" {
            assert_eq!(fs::read(output)?, b"competing output\n");
        } else {
            assert!(!output.exists());
        }
    }
    Ok(())
}

#[test]
fn admin_files_pending_receipt_recovers_exact_output_and_learning_once() -> Result {
    let (ctx, store) = fixture()?;
    let plan = migration::prepare(&ctx.repo, None, &store)?;
    assert_eq!(plan.publish(&store, true)?, Some(1));
    assert_eq!(
        fs::read(ctx.repo.join(".coderabbit.yaml"))?,
        SOURCE.as_bytes()
    );
    let output = ctx.repo.join(".revu.yaml");
    let after = fs::read(&output)?;
    let learned = fs::read(store.path())?;
    let journal = ctx.repo.join(MANIFEST);
    // This is the exact durable state after publishing the output but before persisting progress.
    let mut receipt: serde_json::Value = serde_json::from_slice(&fs::read(&journal)?)?;
    receipt["status"] = "pending".into();
    receipt["configs"][0]["completed"] = false.into();
    fs::write(&journal, serde_json::to_vec(&receipt)?)?;
    assert_eq!(migration::recover(&ctx.repo, None, &store)?, Some(1));
    assert_eq!(migration::recover(&ctx.repo, None, &store)?, None);
    assert_eq!(fs::read(&output)?, after);
    assert_eq!(fs::read(store.path())?, learned);
    fs::remove_file(output)?;
    assert!(
        migration::recover(&ctx.repo, None, &store)
            .unwrap_err()
            .to_string()
            .contains("completed destination")
    );
    Ok(())
}

#[test]
fn admin_files_invalid_receipts_leave_store_and_source_untouched() -> Result {
    let (ctx, store) = fixture()?;
    let journal = ctx.repo.join(MANIFEST);
    fs::create_dir(journal.parent().unwrap())?;
    fs::write(&journal, b"{}\n")?;
    assert!(
        migration::recover(&ctx.repo, None, &store)
            .unwrap_err()
            .to_string()
            .contains("invalid migration manifest")
    );
    let foreign = ctx.home.join("unrelated");
    fs::write(&foreign, b"do not change")?;
    fs::remove_file(&journal)?;
    std::os::unix::fs::symlink(&foreign, &journal)?;
    assert!(
        migration::recover(&ctx.repo, None, &store)
            .unwrap_err()
            .to_string()
            .contains("symlink")
    );
    assert_eq!(fs::read(foreign)?, b"do not change");
    assert_eq!(fs::read(store.path())?, LEARNING.as_bytes());
    assert_eq!(
        fs::read(ctx.repo.join(".coderabbit.yaml"))?,
        SOURCE.as_bytes()
    );
    assert!(!ctx.repo.join(".revu.yaml").exists());
    Ok(())
}

#[test]
fn admin_files_scope_and_unproven_learning_fail_closed() -> Result {
    let (ctx, store) = fixture()?;
    let inner = ctx.repo.join("nested");
    fs::create_dir(&inner)?;
    git(&inner, &["init", "-q"])?;
    fs::write(inner.join(".coderabbit.yaml"), SOURCE)?;
    std::os::unix::fs::symlink(&inner, ctx.repo.join("link"))?;
    assert!(migration::prepare(&ctx.repo, Some("link"), &store).is_err());
    assert!(migration::prepare(&ctx.repo, Some("../home"), &store).is_err());
    fs::write(
        store.path(),
        LEARNING.replace("pattern: src/a.ts", "pattern: src/no-witness.ts"),
    )?;
    let before = fs::read(store.path())?;
    let plan = migration::prepare(&ctx.repo, None, &store)?;
    assert!(plan.render().contains("L-0001: no witness"));
    assert!(!plan.render().contains("nested/.revu.yaml"));
    assert_eq!(plan.publish(&store, true)?, Some(1));
    assert_eq!(fs::read(store.path())?, before);
    assert!(!inner.join(".revu.yaml").exists());
    Ok(())
}
