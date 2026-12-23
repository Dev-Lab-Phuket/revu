//! Host-trusted Docker CLI and container construction. Never invoke a shell on the host.
use std::{
    ffi::{OsStr, OsString},
    os::unix::fs::PermissionsExt,
    path::{Path, PathBuf},
    time::Duration,
};

use chrono::{DateTime, Utc};
use serde::Deserialize;
use tokio::process::Command;
use tokio_util::sync::CancellationToken;

use crate::tools::process::{ProcessOptions, run_command};

pub(super) const LABEL: &str = "io.revu.sandbox=1";
const ENV_KEYS: &[&str] = &[
    "HOME",
    "DOCKER_HOST",
    "DOCKER_CONTEXT",
    "DOCKER_CONFIG",
    "XDG_RUNTIME_DIR",
];
const SETUP: &str = "set -e\nmkdir -p /tmp/home\ntar -xf - -C /app\ncd /app\ncommand -v \"$2\" >/dev/null\nprintf '%s\\n' \"$1\" >&2\nshift\nexec \"$@\" </dev/null";
const APP_TMPFS: &str =
    "/app:rw,exec,nosuid,nodev,size=2147483648,nr_inodes=131072,uid=65532,gid=65532,mode=0755";
const TMP_TMPFS: &str =
    "/tmp:rw,exec,nosuid,nodev,size=536870912,nr_inodes=65536,uid=65532,gid=65532,mode=0700";

#[derive(Clone)]
pub(super) struct Docker {
    executable: PathBuf,
    env: Vec<(OsString, OsString)>,
    pub(super) timeout: Duration,
}

impl Docker {
    pub(super) fn resolve(checkout: &Path) -> Result<Self, String> {
        let path = std::env::var_os("PATH").unwrap_or_default();
        let dirs: Vec<_> = std::env::split_paths(&path)
            .filter(|p| p.is_absolute())
            .filter_map(|p| p.canonicalize().ok())
            .filter(|p| !p.starts_with(checkout))
            .collect();
        let executable = dirs
            .iter()
            .find_map(|dir| {
                let file = dir.join("docker");
                let target = file.canonicalize().ok()?;
                let meta = target.metadata().ok()?;
                // OrbStack's docker is a multicall binary: preserve argv[0].
                (meta.is_file()
                    && meta.permissions().mode() & 0o111 != 0
                    && !target.starts_with(checkout))
                .then_some(file)
            })
            .ok_or("Docker executable not found outside the checkout")?;
        let mut env: Vec<_> = ENV_KEYS
            .iter()
            .filter_map(|key| std::env::var_os(key).map(|value| (OsString::from(key), value)))
            .collect();
        env.push((
            "PATH".into(),
            std::env::join_paths(dirs).map_err(|_| "invalid Docker PATH")?,
        ));
        Ok(Self {
            executable,
            env,
            timeout: Duration::from_secs(15),
        })
    }

    pub(super) fn safe_for(&self, checkout: &Path) -> bool {
        self.executable
            .canonicalize()
            .is_ok_and(|target| !target.starts_with(checkout))
            && !self.executable.starts_with(checkout)
            && self
                .env
                .iter()
                .filter(|(key, _)| key == OsStr::new("PATH"))
                .all(|(_, path)| std::env::split_paths(path).all(|dir| !dir.starts_with(checkout)))
    }

    pub(super) fn command(&self) -> Command {
        let mut command = Command::new(&self.executable);
        command
            .env_clear()
            .envs(self.env.iter().map(|(k, v)| (k, v)))
            .current_dir("/")
            .kill_on_drop(true);
        command
    }

    pub(super) async fn text(&self, args: &[&str]) -> Result<String, String> {
        let mut command = self.command();
        command.args(args);
        let result = run_command(
            command,
            ProcessOptions {
                cwd: Path::new("/"),
                git: false,
                timeout: self.timeout,
                max_output_bytes: 256 * 1024,
                cancel: &CancellationToken::new(),
            },
        )
        .await
        .map_err(|_| "Docker client did not complete")?;
        if result.truncated {
            return Err("Docker client output exceeded its limit".into());
        }
        if result.exit_code != 0 {
            // Only host-authored descriptions escape the CLI boundary.
            let reason = if result.stderr.contains("permission denied") {
                "permission denied"
            } else if result.stderr.contains("Cannot connect")
                || result.stderr.contains("cannot connect")
            {
                "cannot connect to engine"
            } else if result.stderr.contains("context") {
                "Docker context unavailable"
            } else if result.stderr.contains("template") {
                "Docker response format unsupported"
            } else {
                "command failed"
            };
            return Err(format!(
                "Docker client {reason} (exit {})",
                result.exit_code
            ));
        }
        Ok(result.stdout)
    }

    pub(super) async fn ready(&self) -> Result<u32, String> {
        let info = self.text(&["info", "--format", "{{.OSType}} {{.MemoryLimit}} {{.SwapLimit}} {{.PidsLimit}} {{.CPUCfsQuota}} {{.CPUCfsPeriod}} {{.NCPU}} {{json .SecurityOptions}}"])
            .await.map_err(|reason| format!("Docker engine is unavailable: {reason}"))?;
        readiness(&info)
    }

    pub(super) async fn image(&self, image: &str) -> Result<String, String> {
        let data = self.text(&["image", "inspect", "--format", "{{json .}}", "--", image])
            .await.map_err(|_| format!("local Docker image {image:?} unavailable; run docker pull or build the image first"))?;
        let data: serde_json::Value =
            serde_json::from_str(&data).map_err(|_| "invalid Docker image information")?;
        // A Dockerfile VOLUME would implicitly create a writable volume even without -v.
        if data["Config"]["Volumes"]
            .as_object()
            .is_some_and(|v| !v.is_empty())
        {
            return Err(
                "Docker image declares volumes; use an image without VOLUME instructions".into(),
            );
        }
        let id = data["Id"]
            .as_str()
            .and_then(|id| id.strip_prefix("sha256:"))
            .filter(|id| hex_id(id))
            .ok_or("invalid local Docker image ID")?;
        Ok(format!("sha256:{id}"))
    }

    async fn labelled(&self) -> Result<Vec<String>, String> {
        let list = self
            .text(&[
                "container",
                "ls",
                "--all",
                "--no-trunc",
                "--filter",
                &format!("label={LABEL}"),
                "--format",
                "{{.Names}}",
            ])
            .await?;
        Ok(list.lines().map(str::to_owned).collect())
    }

    // Only a labelled container is eligible for removal, including recovery.
    pub(super) async fn remove(&self, name: &str) -> bool {
        let Ok(names) = self.labelled().await else {
            return false;
        };
        if names.iter().any(|found| found == name) {
            let _ = self
                .text(&["container", "rm", "--force", "--volumes", "--", name])
                .await;
        }
        // A failed rm is harmless only if absence is confirmed independently.
        self.text(&[
            "container",
            "ls",
            "--all",
            "--filter",
            &format!("name=^/{name}$"),
            "--format",
            "{{.Names}}",
        ])
        .await
        .is_ok_and(|names| !names.lines().any(|found| found == name))
    }

    pub(super) async fn reap_stale(
        &self,
        now: DateTime<Utc>,
        in_scope: impl Fn(&str) -> bool,
    ) -> Result<(), String> {
        for name in self
            .labelled()
            .await?
            .into_iter()
            .filter(|name| in_scope(name))
        {
            let created = self
                .text(&[
                    "container",
                    "inspect",
                    "--format",
                    "{{.Created}}",
                    "--",
                    &name,
                ])
                .await;
            let Ok(created) = created else {
                // A concurrent cleanup may have removed it since the listing.
                if self.labelled().await?.contains(&name) {
                    return Err("could not determine sandbox creation time".into());
                }
                continue;
            };
            let created = DateTime::parse_from_rfc3339(created.trim())
                .map_err(|_| "invalid Docker creation timestamp")?;
            if now.signed_duration_since(created) > chrono::Duration::minutes(45)
                && !self.remove(&name).await
            {
                return Err("stale sandbox removal could not be confirmed".into());
            }
        }
        Ok(())
    }

    pub(super) async fn state(&self, name: &str) -> Result<State, String> {
        let text = self
            .text(&[
                "container",
                "inspect",
                "--format",
                "{{json .State}}",
                "--",
                name,
            ])
            .await?;
        serde_json::from_str(&text).map_err(|_| "invalid Docker container state".into())
    }

    #[cfg(test)]
    pub(super) fn fixture(executable: PathBuf, env: Vec<(OsString, OsString)>) -> Self {
        Self {
            executable,
            env,
            timeout: Duration::from_millis(500),
        }
    }
}

fn readiness(info: &str) -> Result<u32, String> {
    let mut fields = info.trim().splitn(8, ' ');
    if fields.next() != Some("linux") {
        return Err("Docker must use a Linux engine".into());
    }
    for limit in ["memory", "swap", "process", "CPU quota", "CPU period"] {
        if fields.next() != Some("true") {
            return Err(format!("Docker engine does not support {limit} limits"));
        }
    }
    let cpus = fields
        .next()
        .and_then(|n| n.parse::<u32>().ok())
        .filter(|n| *n > 0)
        .ok_or("Docker engine CPU count unavailable")?;
    let security: Vec<String> = serde_json::from_str(fields.next().unwrap_or(""))
        .map_err(|_| "Docker engine security information unavailable")?;
    if !security.iter().any(|s| s == "name=seccomp,profile=builtin") {
        return Err("Docker engine must use the built-in seccomp profile".into());
    }
    Ok(cpus.min(2))
}

fn hex_id(id: &str) -> bool {
    id.len() == 64 && id.bytes().all(|b| b.is_ascii_hexdigit())
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
pub(super) struct State {
    pub(super) running: bool,
    #[serde(rename = "OOMKilled")]
    pub(super) oom_killed: bool,
    pub(super) exit_code: i32,
    pub(super) error: String,
}

pub(super) fn create_args(
    name: &str,
    image_id: &str,
    cpus: u32,
    marker: &str,
    argv: &[String],
) -> Vec<String> {
    let mut args: Vec<String> = [
        "container",
        "create",
        "--pull=never",
        "--name",
        name,
        "--label",
        LABEL,
        "--network=none",
        "--ipc=private",
        "--cgroupns=private",
        "--cap-drop=ALL",
        "--security-opt=no-new-privileges=true",
        "--read-only",
        "--user=65532:65532",
        "--memory=4g",
        "--memory-swap=4g",
        "--cpus",
        &cpus.to_string(),
        "--pids-limit=512",
        "--shm-size=64m",
        "--ulimit",
        "nofile=4096:4096",
        "--ulimit",
        "core=0:0",
        "--log-driver=none",
        "--no-healthcheck",
        "--init",
        "--interactive",
        "--workdir=/",
        "--tmpfs",
        APP_TMPFS,
        "--tmpfs",
        TMP_TMPFS,
        "--entrypoint=/bin/sh",
        "--env",
        "HOME=/tmp/home",
        "--env",
        "TMPDIR=/tmp",
        "--env",
        "LANG=C.UTF-8",
        "--env",
        "LC_ALL=C.UTF-8",
    ]
    .into_iter()
    .map(str::to_owned)
    .collect();
    for proxy in [
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "FTP_PROXY",
        "ALL_PROXY",
        "NO_PROXY",
        "http_proxy",
        "https_proxy",
        "ftp_proxy",
        "all_proxy",
        "no_proxy",
    ] {
        args.extend(["--env".into(), format!("{proxy}=")]);
    }
    args.extend(
        [image_id, "-c", SETUP, "revu-sandbox", marker]
            .into_iter()
            .map(str::to_owned),
    );
    args.extend_from_slice(argv);
    args
}

#[cfg(test)]
mod tests;
