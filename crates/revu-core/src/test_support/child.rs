use super::TestContext;
use std::ffi::OsStr;
use std::io::{self, Read};
use std::os::unix::process::CommandExt;
use std::path::Path;
use std::process::{Child, Command, ExitStatus, Output, Stdio};
use std::sync::mpsc::{self, Receiver};
use std::thread;
use std::time::{Duration, Instant};
use tempfile::TempDir;

/// A hang guard for fixture I/O and subprocesses, not an operation timeout.
pub const TEST_WATCHDOG: Duration = Duration::from_secs(60);

#[derive(Debug, Clone, Copy)]
pub struct ChildLimits {
    pub timeout: Duration,
    pub output_bytes: usize,
}

impl Default for ChildLimits {
    fn default() -> Self {
        Self {
            timeout: TEST_WATCHDOG,
            output_bytes: 1024 * 1024,
        }
    }
}

pub struct TestChild<'a> {
    _owner: &'a TestContext,
    root: Option<TempDir>,
    child: Child,
    limits: ChildLimits,
    started: Instant,
    events: Receiver<Event>,
    group_live: bool,
}

enum Event {
    Data(usize, Vec<u8>),
    End,
    Error(io::Error),
}

impl TestContext {
    pub fn spawn<'a>(
        &'a self,
        program: impl AsRef<OsStr>,
        args: &[&OsStr],
        limits: ChildLimits,
    ) -> io::Result<TestChild<'a>> {
        self.spawn_at(program, args, limits, None)
    }

    pub fn spawn_in<'a>(
        &'a self,
        program: impl AsRef<OsStr>,
        args: &[&OsStr],
        limits: ChildLimits,
        cwd: &Path,
    ) -> io::Result<TestChild<'a>> {
        self.assert_owned(cwd)?;
        self.spawn_at(program, args, limits, Some(cwd))
    }

    fn spawn_at<'a>(
        &'a self,
        program: impl AsRef<OsStr>,
        args: &[&OsStr],
        limits: ChildLimits,
        cwd: Option<&Path>,
    ) -> io::Result<TestChild<'a>> {
        let root = tempfile::Builder::new()
            .prefix("child-")
            .tempdir_in(self.root())?;
        let dir = root.path();
        let mut child = Command::new(program)
            .args(args)
            .current_dir(cwd.unwrap_or(dir))
            .env_clear()
            .env("PATH", "/usr/bin:/bin")
            .env("HOME", dir)
            .env("XDG_CONFIG_HOME", dir)
            .env("XDG_DATA_HOME", dir)
            .env("REVU_STATE_PATH", dir.join("state.db"))
            .env("TMPDIR", dir)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .env("GIT_CONFIG_SYSTEM", "/dev/null")
            .env("GIT_TERMINAL_PROMPT", "0")
            .env("GIT_ALLOW_PROTOCOL", "")
            // Each parallel CLI fixture needs its own runtime, not a pool per host core.
            .env("TOKIO_WORKER_THREADS", "2")
            .process_group(0)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()?;
        let (sender, events) = mpsc::sync_channel(2);
        drain(
            child.stdout.take().expect("piped stdout"),
            0,
            sender.clone(),
        );
        drain(child.stderr.take().expect("piped stderr"), 1, sender);
        Ok(TestChild {
            _owner: self,
            root: Some(root),
            child,
            limits,
            started: Instant::now(),
            events,
            group_live: true,
        })
    }

    pub fn git(&self, args: &[&str]) -> io::Result<Output> {
        let args: Vec<_> = args.iter().map(OsStr::new).collect();
        let result = self
            .spawn_in("git", &args, ChildLimits::default(), &self.repo)?
            .output()?;
        if result.status.success() {
            Ok(result)
        } else {
            Err(io::Error::other(format!(
                "git {}: {}",
                result.status,
                String::from_utf8_lossy(&result.stderr)
            )))
        }
    }
}

fn drain(mut pipe: impl Read + Send + 'static, stream: usize, sender: mpsc::SyncSender<Event>) {
    thread::spawn(move || {
        let mut buffer = [0u8; 8192];
        loop {
            let event = match pipe.read(&mut buffer) {
                Ok(0) => Event::End,
                Ok(n) => Event::Data(stream, buffer[..n].to_vec()),
                Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                Err(e) => Event::Error(e),
            };
            let done = !matches!(event, Event::Data(..));
            if sender.send(event).is_err() || done {
                break;
            }
        }
    });
}

impl TestChild<'_> {
    pub fn root(&self) -> &Path {
        self.root
            .as_ref()
            .expect("child directory was already cleaned up")
            .path()
    }
    pub fn id(&self) -> u32 {
        self.child.id()
    }
    pub fn try_wait(&mut self) -> io::Result<Option<ExitStatus>> {
        let status = self.child.try_wait()?;
        if status.is_some() {
            // The leader exited, but it can still have descendants. Clean up
            // now rather than retaining the group ID until a later drop.
            self.kill_group();
        }
        Ok(status)
    }

    pub fn cancel(mut self) -> io::Result<ExitStatus> {
        self.kill_and_wait()
    }

    fn kill_group(&mut self) {
        if self.group_live {
            self.group_live = false;
            // Only signal the process group created for this child, not sibling probes.
            let _ = Command::new("/bin/kill")
                .args(["-KILL", "--", &format!("-{}", self.child.id())])
                .env_clear()
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status();
        }
    }

    fn kill_and_wait(&mut self) -> io::Result<ExitStatus> {
        self.kill_group();
        let _ = self.child.kill();
        self.child.wait()
    }

    pub fn output(mut self) -> io::Result<Output> {
        self.wait_output()
    }

    /// Keep the fixture directory available to inspect after a successful wait.
    pub fn wait_output(&mut self) -> io::Result<Output> {
        let result = self.collect_output();
        if result.is_err() {
            let _ = self.kill_and_wait();
            self.root.take();
        }
        result
    }

    fn collect_output(&mut self) -> io::Result<Output> {
        let (mut ended, mut total) = (0, 0usize);
        let mut streams = [Vec::new(), Vec::new()];
        loop {
            let remaining = self.limits.timeout.saturating_sub(self.started.elapsed());
            if remaining.is_zero() {
                return Err(io::Error::new(
                    io::ErrorKind::TimedOut,
                    "test child exceeded deadline",
                ));
            }
            if ended == 2
                && let Some(status) = self.try_wait()?
            {
                let [stdout, stderr] = streams;
                return Ok(Output {
                    status,
                    stdout,
                    stderr,
                });
            }
            match self
                .events
                .recv_timeout(remaining.min(Duration::from_millis(10)))
            {
                Ok(Event::Data(stream, data)) => {
                    total = total.saturating_add(data.len());
                    if total > self.limits.output_bytes {
                        return Err(io::Error::other("test child exceeded output cap"));
                    }
                    streams[stream].extend(data);
                }
                Ok(Event::End) => ended += 1,
                Ok(Event::Error(error)) => return Err(error),
                Err(mpsc::RecvTimeoutError::Timeout) => (),
                Err(mpsc::RecvTimeoutError::Disconnected) if ended == 2 => {
                    thread::sleep(remaining.min(Duration::from_millis(10)))
                }
                Err(mpsc::RecvTimeoutError::Disconnected) => {
                    return Err(io::Error::other("test child output was lost"));
                }
            }
        }
    }
}

impl Drop for TestChild<'_> {
    fn drop(&mut self) {
        let _ = self.kill_and_wait();
    }
}
