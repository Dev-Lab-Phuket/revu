//! Offline captures of the TypeScript CLI against identical local Git fixtures.
use std::{
    fs, io,
    os::unix::fs::PermissionsExt,
    path::Path,
    process::{Command, Stdio},
};

use anyhow::{Context, Result, ensure};
use revu_core::test_support::{TestContext, shell_fixture};
use serde::Deserialize;
use std::collections::BTreeMap;

const SOURCE: &str = "reviews:\n  path_filters:\n    - '!skip/**'\n  path_instructions:\n    - path: src/a.ts\n      instructions: Keep APIs stable\n";
const LEARNING: &str = "- id: L-0001\n  kind: rule\n  scope: rule\n  pattern: src/a.ts\n  rule_id: coderabbit:src/a.ts#keep-apis-stable\n  statement: Keep it\n  source: { pr: 1, thread: t, author: me }\n  hits: 0\n  last_hit: null\n  created: 2026-01-01\n";
const GH: &str = "#!/bin/sh\nprintf 'synthetic auth failure\\n' >&2\nexit 1\n";
const CAPTURE: &str = include_str!("../../../../parity/ops/admin_files/reference.json");

#[derive(Deserialize)]
struct Expected {
    status: i32,
    stdout: String,
    stderr: String,
    files: BTreeMap<String, Option<String>>,
}

struct Sandbox {
    context: TestContext,
    bin: std::path::PathBuf,
}

impl Sandbox {
    fn new() -> Result<Self> {
        let context = TestContext::new()?;
        let bin = context.root().join("bin");
        fs::create_dir(&bin)?;
        shell_fixture(&bin.join("gh"), GH)?;
        fs::write(context.home.join("unusable"), "not a directory\n")?;
        Ok(Self { context, bin })
    }

    fn cli(&self, args: &[&str]) -> io::Result<std::process::Output> {
        self.command(env!("CARGO_BIN_EXE_revu")).args(args).output()
    }

    fn command(&self, name: &str) -> Command {
        let context = &self.context;
        let mut cmd = Command::new(name);
        cmd.env_clear()
            .env("PATH", format!("{}:/usr/bin:/bin", self.bin.display()))
            .env("HOME", &context.home)
            .env("XDG_CONFIG_HOME", &context.home)
            .env("XDG_DATA_HOME", &context.home)
            .env("REVU_STATE_PATH", context.home.join("unusable/state.db"))
            .env("TMPDIR", &context.home)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .env("GIT_CONFIG_SYSTEM", "/dev/null")
            .env("GIT_ALLOW_PROTOCOL", "")
            .env("GIT_TERMINAL_PROMPT", "0")
            .current_dir(&context.repo)
            .stdin(Stdio::null());
        cmd
    }

    fn seed_git(&self, shadowed: bool) -> Result<()> {
        for (path, body) in [
            (".coderabbit.yaml", SOURCE),
            ("src/a.ts", ""),
            ("skip/x.ts", ""),
            ("plain.ts", ""),
        ] {
            let path = self.context.repo.join(path);
            fs::create_dir_all(path.parent().unwrap())?;
            fs::write(path, body)?;
        }
        if shadowed {
            fs::write(self.context.repo.join(".revu.yaml"), SOURCE)?;
        }
        for args in [
            &["init", "-q"][..],
            &[
                "remote",
                "add",
                "origin",
                "https://github.com/test/revu.git",
            ],
            &["add", "."],
            &[
                "-c",
                "user.name=Fixture",
                "-c",
                "user.email=fixture@example.test",
                "commit",
                "-qm",
                "fixture",
            ],
        ] {
            let result = self.command("git").args(args).output()?;
            ensure!(
                result.status.success(),
                "fixture git failed: {}",
                String::from_utf8_lossy(&result.stderr)
            );
        }
        Ok(())
    }

    fn normalize(&self, output: &[u8]) -> String {
        String::from_utf8_lossy(output)
            .replace(self.context.repo.to_str().unwrap(), "<repo>")
            .replace(self.context.home.to_str().unwrap(), "<home>")
    }
}

#[test]
fn admin_files_typescript_git_and_warning() -> Result<()> {
    let expected: BTreeMap<String, Expected> = serde_json::from_str(CAPTURE)?;
    for (name, args) in [
        (
            "rules",
            &["rules", "plain.ts", "skip/x.ts", "src/a.ts", "./src/a.ts"][..],
        ),
        (
            "rules-shadowed",
            &["rules", "plain.ts", "skip/x.ts", "src/a.ts", "./src/a.ts"],
        ),
        ("migrate-abort", &["rules", "migrate", "--dir", "."]),
        ("migrate-apply", &["rules", "migrate", "--yes"]),
        ("migrate-learning", &["rules", "migrate", "--yes"]),
        ("init-auth-warning", &["init"]),
    ] {
        let sandbox = Sandbox::new()?;
        if name != "init-auth-warning" {
            sandbox.seed_git(name == "rules-shadowed")?;
        }
        if name == "migrate-learning" {
            let file = sandbox.context.home.join("revu/learnings/test~revu.yaml");
            fs::create_dir_all(file.parent().unwrap())?;
            fs::write(file, LEARNING)?;
        }
        let output = sandbox.cli(args)?;
        let expected = &expected[name];
        assert_eq!(
            output.status.code(),
            Some(expected.status),
            "{name}: {}",
            sandbox.normalize(&output.stderr)
        );
        assert_eq!(
            sandbox.normalize(&output.stdout),
            expected.stdout,
            "{name}: stdout"
        );
        assert_eq!(
            sandbox.normalize(&output.stderr),
            expected.stderr,
            "{name}: stderr"
        );
        for (path, expected) in &expected.files {
            let path = path
                .replace("<repo>", sandbox.context.repo.to_str().unwrap())
                .replace("<home>", sandbox.context.home.to_str().unwrap());
            match expected {
                Some(expected) => {
                    let expected = if name == "init-auth-warning"
                        && path.ends_with("/revu/config.toml")
                    {
                        expected.replace(
                            "[memory]\nprovider = \"file\"\n",
                            "[memory]\nprovider = \"file\" # Set to \"hindsight\" to opt in.\n\n# Hindsight is used only when memory.provider = \"hindsight\" and enabled is true.\n# [hindsight]\n# enabled = true\n",
                        )
                    } else {
                        expected.clone()
                    };
                    assert_eq!(
                        sandbox.normalize(&fs::read(&path).with_context(|| path.clone())?),
                        expected,
                        "{name}: {path}"
                    );
                }
                None => assert!(!Path::new(&path).exists(), "{name}: unexpected {path}"),
            }
        }
        if name == "init-auth-warning" {
            let target = sandbox.context.home.join("revu/config.toml");
            assert_mode(&target, 0o600)?;
            assert_mode(target.parent().unwrap(), 0o700)?;
            assert!(!sandbox.context.home.join("revu/engine").exists());
            let bytes = fs::read(&target)?;
            let existing = sandbox.cli(&["init"])?;
            assert!(existing.status.success());
            assert!(
                sandbox
                    .normalize(&existing.stdout)
                    .starts_with("existing <home>/revu/config.toml\n")
            );
            assert_eq!(fs::read(target)?, bytes);
        }
    }
    Ok(())
}

#[test]
fn admin_files_rules_first_use_without_prompt_and_with_yes() -> Result<()> {
    let sandbox = Sandbox::new()?;
    sandbox.seed_git(false)?;
    fs::remove_file(sandbox.context.repo.join(".coderabbit.yaml"))?;
    let plain = sandbox.cli(&["rules", "plain.ts"])?;
    assert!(plain.status.success());
    assert!(
        sandbox
            .normalize(&plain.stdout)
            .starts_with("--- <repo>/.revu.yaml\n")
    );
    assert!(
        sandbox
            .normalize(&plain.stdout)
            .ends_with("plain.ts: 0 rules\n")
    );
    assert!(
        !sandbox
            .normalize(&plain.stdout)
            .contains("repo init declined")
    );
    let target = sandbox.context.repo.join(".revu.yaml");
    assert!(!target.exists());
    let yes = sandbox.cli(&["rules", "--yes", "plain.ts"])?;
    assert!(yes.status.success());
    assert!(
        sandbox
            .normalize(&yes.stdout)
            .starts_with("--- <repo>/.revu.yaml\n")
    );
    let source = "$schema: https://raw.githubusercontent.com/Dev-Lab-Phuket/revu/main/docs/revu.schema.json\nrevu: {}\n";
    assert_eq!(fs::read_to_string(target)?, source);
    Ok(())
}

#[test]
fn admin_files_skills_and_host_safety() -> Result<()> {
    let sandbox = Sandbox::new()?;
    fs::write(sandbox.context.repo.join("bad.toml"), "[bad\n")?;
    let output = sandbox.cli(&["init", "--config", "bad.toml"])?;
    assert!(!output.status.success());
    assert_eq!(fs::read(sandbox.context.repo.join("bad.toml"))?, b"[bad\n");
    let legacy = "[engine]\nrunner = \"opencode\"\n";
    fs::write(sandbox.context.repo.join("legacy.toml"), legacy)?;
    let rejected = sandbox.cli(&["init", "--config", "legacy.toml"])?;
    assert!(!rejected.status.success());
    assert!(
        sandbox
            .normalize(&rejected.stderr)
            .contains("OpenCode runner configuration")
    );
    assert_eq!(
        fs::read_to_string(sandbox.context.repo.join("legacy.toml"))?,
        legacy
    );
    std::os::unix::fs::symlink(&sandbox.context.home, sandbox.context.repo.join("link"))?;
    let output = sandbox.cli(&["init", "--config", "link/config.toml"])?;
    assert!(!output.status.success());
    assert!(sandbox.normalize(&output.stderr).contains("unsafe symlink"));
    assert!(!sandbox.context.home.join("config.toml").exists());
    for (target, destination) in [
        ("claude", ".claude/skills"),
        ("opencode", ".config/opencode/skills"),
        ("codex", ".agents/skills"),
        ("universal", ".agents/skills"),
    ] {
        let root = sandbox.context.home.join(destination);
        let installed =
            sandbox.cli(&["--config", "bad.toml", "skills", "install", "--to", target])?;
        assert!(
            installed.status.success(),
            "{}",
            sandbox.normalize(&installed.stderr)
        );
        let directory = root.join("revu-review");
        let receipt = directory.join(".revu-skill.json");
        let body = directory.join("SKILL.md");
        let contents = fs::read(&body)?;
        let owner = fs::read(&receipt)?;
        assert_mode(&body, 0o600)?;
        assert_mode(&receipt, 0o600)?;
        fs::write(directory.join("sibling"), "protected")?;
        fs::write(&body, "modified")?;
        let skipped = sandbox.cli(&["skills", "install", "--to", target])?;
        assert!(skipped.status.success());
        assert!(
            sandbox
                .normalize(&skipped.stdout)
                .contains("skipped existing")
        );
        assert_eq!(fs::read(&body)?, b"modified");
        let refused = sandbox.cli(&["skills", "uninstall", "--to", target, "--force"])?;
        assert!(!refused.status.success());
        assert_eq!(fs::read(&body)?, b"modified");
        assert_eq!(fs::read(&receipt)?, owner);
        let safe = sandbox.cli(&["skills", "uninstall", "--to", target])?;
        assert!(safe.status.success());
        assert!(
            sandbox
                .normalize(&safe.stdout)
                .contains("preserved modified, unmanaged or absent")
        );
        assert_eq!(fs::read(&body)?, b"modified");
        assert_eq!(fs::read(&receipt)?, owner);
        assert!(
            sandbox
                .cli(&["skills", "install", "--to", target, "--force"])?
                .status
                .success()
        );
        assert_mode(&body, 0o600)?;
        assert_mode(&receipt, 0o600)?;
        assert_eq!(fs::read(&body)?, contents);
        assert_eq!(fs::read(&receipt)?, owner);
        assert!(
            sandbox
                .cli(&["skills", "uninstall", "--to", target])?
                .status
                .success()
        );
        assert!(!body.exists());
        assert!(!receipt.exists());
        assert_eq!(fs::read(directory.join("sibling"))?, b"protected");
        fs::remove_dir_all(root)?;
    }
    Ok(())
}

#[test]
fn admin_files_skill_preflight_protects_every_entry() -> Result<()> {
    for kind in [
        "ancestor",
        "body-link",
        "receipt-link",
        "nonregular",
        "oversized",
        "malformed",
    ] {
        let sandbox = Sandbox::new()?;
        let root = sandbox.context.home.join(".claude/skills");
        let last = root.join("revu-feedback");
        let external = sandbox.context.repo.join("unchanged");
        fs::write(&external, "external")?;
        if kind == "ancestor" {
            let linked = sandbox.context.repo.join("linked");
            fs::create_dir(&linked)?;
            std::os::unix::fs::symlink(linked, sandbox.context.home.join(".claude"))?;
        } else {
            fs::create_dir_all(&last)?;
            match kind {
                "body-link" => fs::hard_link(&external, last.join("SKILL.md"))?,
                "receipt-link" => fs::hard_link(&external, last.join(".revu-skill.json"))?,
                "nonregular" => fs::create_dir(last.join("SKILL.md"))?,
                "oversized" => fs::write(last.join("SKILL.md"), vec![b'x'; 128 * 1024 + 1])?,
                "malformed" => fs::write(last.join(".revu-skill.json"), "{}\n")?,
                _ => unreachable!(),
            }
        }
        let result = sandbox.cli(&["skills", "install", "--to", "claude", "--force"])?;
        assert!(!result.status.success(), "accepted {kind}");
        assert!(result.stdout.is_empty());
        assert!(!root.join("revu-review").exists());
        assert!(!root.join("revu-loop").exists());
        assert_eq!(fs::read(&external)?, b"external");
    }
    Ok(())
}

fn assert_mode(path: &Path, mode: u32) -> Result<()> {
    assert_eq!(
        fs::metadata(path)?.permissions().mode() & 0o777,
        mode,
        "{}",
        path.display()
    );
    Ok(())
}
