//! Local-only installation of the original bundled skill assets.
mod files;

use std::{
    env, fs, io,
    path::{Path, PathBuf},
};

use clap::ArgMatches;
use revu_engine::tools::evidence::digest_input;

use super::{Outcome, flag, value};
use files::{Directory, Snapshot, Stage};

const ASSETS: [(&str, &str); 3] = [
    (
        "revu-review",
        include_str!("../../../../skills/revu-review/SKILL.md"),
    ),
    (
        "revu-loop",
        include_str!("../../../../skills/revu-loop/SKILL.md"),
    ),
    (
        "revu-feedback",
        include_str!("../../../../skills/revu-feedback/SKILL.md"),
    ),
];

pub(super) fn dispatch(names: &[&str], args: &ArgMatches) -> Option<Outcome> {
    let ["skills", action @ ("install" | "uninstall")] = names else {
        return None;
    };
    let target = value(args, "to")?;
    let home = env::home_dir().unwrap_or_else(|| PathBuf::from("."));
    let mut outcome = Outcome::default();
    if let Err(error) = run(
        &home,
        target,
        *action == "install",
        flag(args, "force"),
        &mut outcome.stdout,
    ) {
        outcome.stderr = format!("{error}\n");
        outcome.code = 1;
    }
    Some(outcome)
}

fn run(home: &Path, target: &str, install: bool, force: bool, out: &mut String) -> io::Result<()> {
    let relative = match target {
        "claude" => ".claude/skills",
        "opencode" => ".config/opencode/skills",
        "codex" | "universal" => ".agents/skills",
        _ => {
            return Err(io::Error::other(
                "--to must be claude|opencode|codex|universal",
            ));
        }
    };
    let home = home.canonicalize()?;
    if !home.is_dir() {
        return Err(io::Error::other(format!(
            "unsafe skill home: {}",
            home.display()
        )));
    }
    if home.parent().is_none() {
        return Err(io::Error::other("skill home must not be a filesystem root"));
    }
    if relative == ".agents/skills" {
        out.push_str("codex and universal share ~/.agents/skills\n");
    }
    if !install && force {
        return Err(io::Error::other("uninstall does not support --force"));
    }
    let root = home.join(relative);
    let entries = ASSETS
        .iter()
        .map(|&(name, text)| Entry::read(&root, name, text))
        .collect::<io::Result<Vec<_>>>()?;
    for entry in entries {
        let message = if install {
            entry.install(force)?
        } else {
            entry.uninstall()?
        };
        out.push_str(&message);
        out.push('\n');
    }
    Ok(())
}

struct Entry {
    name: &'static str,
    text: &'static str,
    directory: Directory,
    body: Option<Snapshot>,
    receipt: Option<Snapshot>,
    owned: bool,
}

impl Entry {
    fn read(root: &Path, name: &'static str, text: &'static str) -> io::Result<Self> {
        let directory = Directory::read(root.join(name))?;
        let body = Snapshot::read(&directory.body())?;
        let receipt = Snapshot::read(&directory.receipt())?;
        let sha = receipt
            .as_ref()
            .map(|snapshot| receipt_digest(&snapshot.bytes, name))
            .transpose()?;
        let owned =
            sha.is_some_and(|sha| body.as_ref().is_some_and(|body| digest(&body.bytes) == sha));
        Ok(Self {
            name,
            text,
            directory,
            body,
            receipt,
            owned,
        })
    }

    fn conflict(&self, installing: bool) -> io::Error {
        let operation = if installing {
            "installation"
        } else {
            "uninstall"
        };
        io::Error::other(format!(
            "skill changed during {operation}: {}",
            self.directory.path.display()
        ))
    }

    fn recheck(&self, directory: &Directory, installing: bool) -> io::Result<()> {
        if !directory.unchanged()?
            || !Snapshot::unchanged(&directory.body(), &self.body)?
            || !Snapshot::unchanged(&directory.receipt(), &self.receipt)?
        {
            return Err(self.conflict(installing));
        }
        Ok(())
    }

    fn install(&self, force: bool) -> io::Result<String> {
        if self.directory.exists() && !force {
            return Ok(format!(
                "skipped existing {}",
                self.directory.path.display()
            ));
        }
        let directory = self.directory.create()?;
        self.recheck(&directory, true)?;
        let receipt = format!(
            "{{\"owner\":\"revu\",\"version\":1,\"skill\":\"{}\",\"sha256\":\"{}\"}}\n",
            self.name,
            digest(self.text.as_bytes())
        );
        let body_stage = Stage::new(&directory.path, self.text.as_bytes())?;
        let receipt_stage = Stage::new(&directory.path, receipt.as_bytes())?;
        self.recheck(&directory, true)?;
        body_stage.publish(&directory.body(), self.body.is_some())?;
        if !directory.unchanged()? || !Snapshot::unchanged(&directory.receipt(), &self.receipt)? {
            return Err(self.conflict(true));
        }
        receipt_stage.publish(&directory.receipt(), self.receipt.is_some())?;
        Ok(format!("installed {}", directory.body().display()))
    }

    fn uninstall(&self) -> io::Result<String> {
        let directory = &self.directory;
        if !self.owned {
            return Ok(format!(
                "preserved modified, unmanaged or absent {}",
                directory.path.display()
            ));
        }
        self.recheck(directory, false)?;
        fs::remove_file(directory.body())?;
        if !directory.unchanged()? || !Snapshot::unchanged(&directory.receipt(), &self.receipt)? {
            return Err(self.conflict(false));
        }
        fs::remove_file(directory.receipt())?;
        match fs::remove_dir(&directory.path) {
            Ok(()) => (),
            Err(error)
                if matches!(
                    error.kind(),
                    io::ErrorKind::DirectoryNotEmpty | io::ErrorKind::AlreadyExists
                ) => {}
            Err(error) => return Err(error),
        }
        Ok(format!("uninstalled {}", directory.body().display()))
    }
}

fn digest(bytes: &[u8]) -> String {
    // The reference reads files as UTF-8 strings, including replacement characters.
    digest_input(&String::from_utf8_lossy(bytes)).sha256
}

fn receipt_digest(bytes: &[u8], skill: &str) -> io::Result<String> {
    let invalid = || io::Error::other(format!("invalid Revu ownership receipt: {skill}"));
    let value: serde_json::Value = serde_json::from_slice(bytes).map_err(|_| invalid())?;
    if value.get("owner").and_then(serde_json::Value::as_str) != Some("revu")
        || value.get("version").and_then(serde_json::Value::as_f64) != Some(1.0)
        || value.get("skill").and_then(serde_json::Value::as_str) != Some(skill)
    {
        return Err(invalid());
    }
    let sha = value["sha256"]
        .as_str()
        .filter(|sha| {
            sha.len() == 64
                && sha
                    .bytes()
                    .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
        })
        .ok_or_else(invalid)?;
    Ok(sha.into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use revu_core::test_support::TestContext;

    #[test]
    fn admin_files_skill_rechecks_body_and_receipt_identity_before_publication() -> io::Result<()> {
        let (name, payload) = ASSETS[0];
        for leaf in ["SKILL.md", ".revu-skill.json"] {
            let sandbox = TestContext::new()?;
            run(&sandbox.home, "claude", true, false, &mut String::new())?;
            let root = sandbox.home.join(".claude/skills");
            let path = root.join(name).join(leaf);
            let original = fs::read(&path)?;
            let install = Entry::read(&root, name, payload)?;
            let uninstall = Entry::read(&root, name, payload)?;
            // Keep the old inode alive so the new file cannot reuse it.
            fs::rename(&path, root.join(name).join("original"))?;
            fs::write(&path, &original)?;
            assert!(
                install
                    .install(true)
                    .unwrap_err()
                    .to_string()
                    .contains("changed")
            );
            assert!(
                uninstall
                    .uninstall()
                    .unwrap_err()
                    .to_string()
                    .contains("changed")
            );
            assert_eq!(fs::read(&path)?, original);
            assert_eq!(
                fs::read(root.join(name).join("SKILL.md"))?,
                payload.as_bytes()
            );
        }
        Ok(())
    }
}
