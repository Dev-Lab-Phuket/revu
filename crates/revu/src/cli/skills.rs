//! Local-only installation of the original bundled skill assets.
mod files;

use std::{
    env, fs, io,
    path::{Path, PathBuf},
};

use clap::ArgMatches;
use revu_engine::tools::evidence::digest_input;

use super::{Outcome, flag, value};
use files::{directories, read, snapshot, unchanged, write};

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
    directory: PathBuf,
    exists: bool,
    body: Option<String>,
    receipt: Option<String>,
    owned: bool,
}

impl Entry {
    fn read(root: &Path, name: &'static str, text: &'static str) -> io::Result<Self> {
        let directory = root.join(name);
        let exists = directories(&directory, false)?;
        let (body, receipt) = if exists {
            (
                read(&directory.join("SKILL.md"))?,
                read(&directory.join(".revu-skill.json"))?,
            )
        } else {
            (None, None)
        };
        let sha = receipt
            .as_deref()
            .map(|text| receipt_digest(text, name))
            .transpose()?;
        let owned = sha.is_some_and(|sha| body.as_deref().is_some_and(|body| digest(body) == sha));
        Ok(Self {
            name,
            text,
            directory,
            exists,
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
            self.directory.display()
        ))
    }

    fn recheck(&self, body: &Path, receipt: &Path, installing: bool) -> io::Result<()> {
        if read(body)? != self.body || read(receipt)? != self.receipt {
            return Err(self.conflict(installing));
        }
        Ok(())
    }

    fn install(&self, force: bool) -> io::Result<String> {
        if self.exists && !force {
            return Ok(format!("skipped existing {}", self.directory.display()));
        }
        directories(&self.directory, true)?;
        let body = self.directory.join("SKILL.md");
        let receipt = self.directory.join(".revu-skill.json");
        self.recheck(&body, &receipt, true)?;
        write(&body, self.text)?;
        write(
            &receipt,
            &format!(
                "{{\"owner\":\"revu\",\"version\":1,\"skill\":\"{}\",\"sha256\":\"{}\"}}\n",
                self.name,
                digest(self.text)
            ),
        )?;
        Ok(format!("installed {}", body.display()))
    }

    fn uninstall(&self) -> io::Result<String> {
        if !self.owned {
            return Ok(format!(
                "preserved modified, unmanaged or absent {}",
                self.directory.display()
            ));
        }
        directories(&self.directory, false)?;
        let body = self.directory.join("SKILL.md");
        let receipt = self.directory.join(".revu-skill.json");
        let body_info = snapshot(&body)?;
        let receipt_info = snapshot(&receipt)?;
        self.recheck(&body, &receipt, false)?;
        unchanged(&body, body_info.as_ref())?;
        fs::remove_file(&body)?;
        unchanged(&receipt, receipt_info.as_ref())?;
        fs::remove_file(&receipt)?;
        match fs::remove_dir(&self.directory) {
            Ok(()) => (),
            Err(error)
                if matches!(
                    error.kind(),
                    io::ErrorKind::DirectoryNotEmpty | io::ErrorKind::AlreadyExists
                ) => {}
            Err(error) => return Err(error),
        }
        Ok(format!("uninstalled {}", body.display()))
    }
}

fn digest(text: &str) -> String {
    digest_input(text).sha256
}

fn receipt_digest(text: &str, skill: &str) -> io::Result<String> {
    let invalid = || io::Error::other(format!("invalid Revu ownership receipt: {skill}"));
    let value: serde_json::Value = serde_json::from_str(text).map_err(|_| invalid())?;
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
