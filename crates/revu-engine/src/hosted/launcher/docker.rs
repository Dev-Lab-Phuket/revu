mod inspect;

use super::{CLEANUP, HostedResult, Path, UNAVAILABLE};
use serde_json::Value;
use std::{ffi::OsStr, io, path::PathBuf, process::Stdio, sync::Arc, time::Duration};
use tokio::{
    io::{AsyncRead, AsyncReadExt},
    process::Command,
};

pub(super) const COMMAND_TIMEOUT: Duration = Duration::from_secs(15);
const COMMAND_OUTPUT: usize = 256 * 1024;
const OWNER_LABEL: &str = "io.revu.hosted.worker=v1";
const PLATFORM_USER: &str = "65532:65532";
const WORKER: &str = "/usr/local/bin/revu-worker";

#[derive(Clone)]
pub(super) struct Docker {
    executable: PathBuf,
    config: Arc<tempfile::TempDir>,
    #[cfg(test)]
    command_timeout: Duration,
}

pub(super) enum CommandFailure {
    NotSpawned,
    Unconfirmed,
}

impl Docker {
    pub(super) fn local() -> HostedResult<Self> {
        if !cfg!(target_os = "linux") || !local_socket() {
            return Err(UNAVAILABLE);
        }
        let executable = ["/usr/bin/docker", "/usr/local/bin/docker"]
            .into_iter()
            .map(PathBuf::from)
            .find(|path| path.is_file())
            .ok_or(UNAVAILABLE)?;
        // Never load the caller's Docker contexts, proxy settings, or credential helpers.
        let config = Arc::new(tempfile::tempdir_in("/tmp").map_err(|_| UNAVAILABLE)?);
        Ok(Self {
            executable,
            config,
            #[cfg(test)]
            command_timeout: COMMAND_TIMEOUT,
        })
    }

    #[cfg(all(test, unix))]
    pub(super) fn fixture(
        executable: PathBuf,
        config: Arc<tempfile::TempDir>,
        timeout: Duration,
    ) -> Self {
        Self {
            executable,
            config,
            command_timeout: timeout,
        }
    }

    pub(super) fn command(&self) -> Command {
        let mut command = Command::new(&self.executable);
        command
            .env_clear()
            .current_dir("/")
            .arg("--config")
            .arg(self.config.path())
            .args(["--host", "unix:///var/run/docker.sock"])
            .kill_on_drop(true);
        command
    }

    async fn capture(&self, args: &[&OsStr]) -> Result<Vec<u8>, CommandFailure> {
        use CommandFailure::{NotSpawned, Unconfirmed};

        let mut child = self
            .command()
            .args(args)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|_| NotSpawned)?;
        #[cfg(not(test))]
        let timeout = COMMAND_TIMEOUT;
        #[cfg(test)]
        let timeout = self.command_timeout;
        tokio::time::timeout(timeout, async move {
            let stdout = child.stdout.take().ok_or(Unconfirmed)?;
            let stderr = child.stderr.take().ok_or(Unconfirmed)?;
            let (data, diagnostics) = tokio::try_join!(
                read_bounded(stdout, COMMAND_OUTPUT),
                read_bounded(stderr, COMMAND_OUTPUT),
            )
            .map_err(|_| Unconfirmed)?;
            // Docker warnings can indicate that a submitted resource control was discarded.
            if !diagnostics.is_empty() || !child.wait().await.map_err(|_| Unconfirmed)?.success() {
                return Err(Unconfirmed);
            }
            Ok(data)
        })
        .await
        .map_err(|_| Unconfirmed)?
    }

    async fn text(&self, args: &[&str]) -> HostedResult<String> {
        let args: Vec<_> = args.iter().map(OsStr::new).collect();
        let data = self.capture(&args).await.map_err(|_| UNAVAILABLE)?;
        String::from_utf8(data).map_err(|_| UNAVAILABLE)
    }

    async fn json(&self, args: &[&str]) -> HostedResult<Value> {
        serde_json::from_str(&self.text(args).await?).map_err(|_| UNAVAILABLE)
    }

    pub(super) async fn verify_daemon(&self) -> HostedResult<()> {
        inspect::daemon(&self.json(&["info", "--format", "{{json .}}"]).await?)
    }

    pub(super) async fn verify_image(&self, image: &str) -> HostedResult<String> {
        inspect::image(&self.json(&["image", "inspect", image]).await?, image)
    }

    pub(super) async fn create(
        &self,
        name: &str,
        image: &str,
        marker: Option<&Path>,
    ) -> Result<String, CommandFailure> {
        let args = [
            "container",
            "create",
            "--pull=never",
            "--name",
            name,
            "--label",
            OWNER_LABEL,
            "--network=none",
            "--ipc=private",
            "--cgroupns=private",
            "--user",
            PLATFORM_USER,
            "--read-only",
            "--cap-drop=ALL",
            "--security-opt=no-new-privileges=true",
            "--cpus=2",
            "--memory=1g",
            "--memory-swap=1g",
            "--pids-limit=64",
            "--shm-size=16m",
            "--log-driver=none",
            "--restart=no",
            "--ulimit=nofile=64:64",
            "--ulimit=core=0:0",
            "--ulimit=fsize=0:0",
            "--ulimit=msgqueue=0:0",
            "--env",
            "HOME=/",
            "--env",
            inspect::PATH_ENV,
            "--workdir=/",
            "--interactive",
            "--attach=stdin",
            "--attach=stdout",
            "--attach=stderr",
            "--entrypoint",
            WORKER,
            image,
        ];
        let mut args: Vec<_> = args.into_iter().map(OsStr::new).collect();
        if let Some(marker) = marker {
            args.extend([OsStr::new("--qualification-marker"), marker.as_os_str()]);
        }
        let data = self.capture(&args).await?;
        let id = str::from_utf8(&data)
            .map_err(|_| CommandFailure::Unconfirmed)?
            .trim();
        if !inspect::hex64(id) {
            return Err(CommandFailure::Unconfirmed);
        }
        Ok(id.into())
    }

    pub(super) async fn verify_container(
        &self,
        name: &str,
        id: &str,
        image: &str,
        image_id: &str,
        marker: Option<&Path>,
    ) -> HostedResult<()> {
        inspect::container(
            &self.json(&["container", "inspect", id]).await?,
            name,
            id,
            image,
            image_id,
            marker,
        )
    }

    async fn owned(&self) -> HostedResult<Vec<(String, String)>> {
        let data = self
            .text(&[
                "container",
                "ls",
                "--all",
                "--no-trunc",
                "--filter",
                &format!("label={OWNER_LABEL}"),
                "--format",
                "{{.ID}} {{.Names}}",
            ])
            .await?;
        data.lines()
            .map(|line| {
                let (id, name) = line.split_once(' ').ok_or(CLEANUP)?;
                if !inspect::hex64(id) || !owned_name(name) {
                    return Err(CLEANUP);
                }
                Ok((id.to_owned(), name.to_owned()))
            })
            .collect()
    }

    // True means the exact owned container was observed before verifying absence.
    pub(super) async fn remove_verified(&self, name: &str) -> HostedResult<bool> {
        let containers = self.owned().await.map_err(|_| CLEANUP)?;
        let owned = containers.iter().find(|(_, found)| found == name);
        if let Some((id, _)) = owned {
            // Another cleanup (including next-start recovery) may have won the race.
            // Regardless of the command status, require a fresh listing proving absence.
            let _ = self
                .text(&["container", "rm", "--force", "--volumes", id])
                .await;
        }
        if self
            .owned()
            .await
            .map_err(|_| CLEANUP)?
            .iter()
            .any(|(_, found)| found == name)
        {
            return Err(CLEANUP);
        }
        Ok(owned.is_some())
    }

    #[cfg(test)]
    pub(super) async fn verify_no_owned(&self) -> HostedResult<()> {
        if self.owned().await?.is_empty() {
            Ok(())
        } else {
            Err(CLEANUP)
        }
    }

    pub(super) async fn reap_orphans(&self) -> HostedResult<()> {
        let owned = self.owned().await.map_err(|_| CLEANUP)?;
        // This daemon is single-job. An unexpected number implies operator drift.
        if owned.len() > 1 {
            return Err(CLEANUP);
        }
        if let Some((_, name)) = owned.first() {
            self.remove_verified(name).await?;
        }
        Ok(())
    }
}

fn owned_name(name: &str) -> bool {
    let Some(id) = name.strip_prefix("revu-hosted-") else {
        return false;
    };
    uuid::Uuid::parse_str(id)
        .is_ok_and(|uuid| uuid.get_version_num() == 4 && uuid.to_string() == id)
}

fn local_socket() -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::FileTypeExt;
        Path::new("/var/run/docker.sock")
            .metadata()
            .is_ok_and(|m| m.file_type().is_socket())
    }
    #[cfg(not(unix))]
    false
}

pub(super) async fn read_bounded(
    stream: impl AsyncRead + Unpin,
    cap: usize,
) -> io::Result<Vec<u8>> {
    let mut out = Vec::new();
    stream.take((cap + 1) as u64).read_to_end(&mut out).await?;
    if out.len() > cap {
        return Err(io::ErrorKind::InvalidData.into());
    }
    Ok(out)
}
