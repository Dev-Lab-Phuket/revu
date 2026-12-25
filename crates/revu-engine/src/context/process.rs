use crate::input::git::stop_and_reap;
use std::{
    io::{self, Read, Write},
    os::unix::process::CommandExt,
    process::{Child, Command, ExitStatus, Stdio},
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
        mpsc::{self, Receiver, SyncSender},
    },
    time::{Duration, Instant},
};

pub(super) type Cancel<'a> = Option<&'a dyn Fn() -> bool>;
pub(super) fn check(cancel: Cancel<'_>) -> io::Result<()> {
    if cancel.is_some_and(|f| f()) {
        return Err(io::Error::new(
            io::ErrorKind::Interrupted,
            "context lookup cancelled",
        ));
    }
    Ok(())
}

pub(super) struct Process {
    child: Child,
    pub input: Option<SyncSender<(Vec<u8>, Option<u64>)>>,
    pub written: Arc<AtomicU64>,
    events: Receiver<io::Result<Output>>,
    pub deadline: Instant,
}

pub(super) enum Output {
    Stdout(Vec<u8>),
    Stderr(usize),
    EndStdout,
    EndStderr,
}

impl Process {
    pub fn spawn(
        command: &mut Command,
        timeout: Duration,
        stdin: bool,
        stderr: bool,
        cancel: Cancel<'_>,
    ) -> io::Result<Self> {
        check(cancel)?;
        let deadline = Instant::now() + timeout;
        let mut child = command
            .process_group(0)
            .stdin(if stdin { Stdio::piped() } else { Stdio::null() })
            .stdout(Stdio::piped())
            .stderr(if stderr {
                Stdio::piped()
            } else {
                Stdio::null()
            })
            .spawn()?;
        let (tx, events) = mpsc::sync_channel(2);
        spawn_reader(
            child.stdout.take().expect("piped stdout"),
            tx.clone(),
            false,
        );
        if let Some(stderr) = child.stderr.take() {
            spawn_reader(stderr, tx.clone(), true);
        }
        let writer = tx;
        let written = Arc::new(AtomicU64::new(0));
        let input = child.stdin.take().map(|mut pipe| {
            let (tx, rx) = mpsc::sync_channel::<(Vec<u8>, Option<u64>)>(2);
            let written = Arc::clone(&written);
            std::thread::spawn(move || {
                while let Ok((data, id)) = rx.recv() {
                    if let Err(err) = pipe.write_all(&data) {
                        let _ = writer.send(Err(err));
                        break;
                    }
                    if let Some(id) = id {
                        written.store(id, Ordering::Relaxed);
                    }
                }
            });
            tx
        });
        Ok(Self {
            child,
            input,
            written,
            events,
            deadline,
        })
    }

    pub(super) fn id(&self) -> u32 {
        self.child.id()
    }

    fn tick(&self, cancel: Cancel<'_>) -> io::Result<Duration> {
        check(cancel)?;
        let wait = self.deadline.saturating_duration_since(Instant::now());
        if wait.is_zero() {
            return Err(io::Error::new(
                io::ErrorKind::TimedOut,
                "context child timed out",
            ));
        }
        Ok(wait.min(Duration::from_millis(10)))
    }

    pub fn read(&self, cancel: Cancel<'_>) -> io::Result<Output> {
        loop {
            match self.events.recv_timeout(self.tick(cancel)?) {
                Ok(data) => return data,
                Err(mpsc::RecvTimeoutError::Timeout) => (),
                Err(mpsc::RecvTimeoutError::Disconnected) => {
                    return Err(io::Error::other("context child disconnected"));
                }
            }
        }
    }

    fn finish(&mut self, cancel: Cancel<'_>) -> io::Result<ExitStatus> {
        loop {
            let wait = self.tick(cancel)?;
            if let Some(status) = self.child.try_wait()? {
                return Ok(status);
            }
            std::thread::sleep(wait);
        }
    }
}

fn spawn_reader(
    mut pipe: impl Read + Send + 'static,
    events: SyncSender<io::Result<Output>>,
    stderr: bool,
) {
    std::thread::spawn(move || {
        let mut buf = [0; 8192];
        loop {
            let event = match pipe.read(&mut buf) {
                Ok(0) if stderr => Ok(Output::EndStderr),
                Ok(0) => Ok(Output::EndStdout),
                Ok(n) if stderr => Ok(Output::Stderr(n)),
                Ok(n) => Ok(Output::Stdout(buf[..n].to_vec())),
                Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                Err(e) => Err(e),
            };
            let done = !matches!(&event, Ok(Output::Stdout(_) | Output::Stderr(_)));
            if events.send(event).is_err() || done {
                break;
            }
        }
    });
}

impl Drop for Process {
    fn drop(&mut self) {
        // A helper can inherit the pipes even after its leader exits.
        stop_and_reap(&mut self.child);
    }
}

pub(super) fn capture(
    command: &mut Command,
    timeout: Duration,
    max: usize,
    cancel: Cancel<'_>,
) -> io::Result<(ExitStatus, Vec<u8>, bool)> {
    capture_streams_observing_spawn(command, timeout, max, cancel, false, |_| {})
        .map(|(status, stdout, _, truncated)| (status, stdout, truncated))
}

/// Run a child for its side effects. Drain both streams so it cannot block on
/// a full pipe, and keep only their combined size as a diagnostic.
pub(super) fn run_discarding_output(
    command: &mut Command,
    timeout: Duration,
    cancel: Cancel<'_>,
) -> io::Result<(ExitStatus, usize)> {
    let mut child = Process::spawn(command, timeout, false, true, cancel)?;
    let mut size = 0usize;
    let mut open = 2;
    while open != 0 {
        match child.read(cancel)? {
            Output::EndStdout | Output::EndStderr => open -= 1,
            Output::Stdout(bytes) => size = size.saturating_add(bytes.len()),
            Output::Stderr(count) => size = size.saturating_add(count),
        }
    }
    let status = child.finish(cancel)?;
    check(cancel)?;
    Ok((status, size))
}

pub(super) fn capture_streams_observing_spawn(
    command: &mut Command,
    timeout: Duration,
    max: usize,
    cancel: Cancel<'_>,
    stderr: bool,
    spawned: impl FnOnce(u32),
) -> io::Result<(ExitStatus, Vec<u8>, usize, bool)> {
    let mut child = Process::spawn(command, timeout, false, stderr, cancel)?;
    spawned(child.id());
    let mut out = Vec::new();
    let mut err = 0usize;
    let mut open = 1 + u8::from(stderr);
    while open != 0 {
        let bytes = match child.read(cancel)? {
            Output::EndStdout | Output::EndStderr => {
                open -= 1;
                continue;
            }
            Output::Stdout(bytes) => bytes,
            Output::Stderr(count) => {
                err = err.saturating_add(count);
                Vec::new()
            }
        };
        let left = max.saturating_sub(out.len().saturating_add(err));
        if err > max.saturating_sub(out.len()) || bytes.len() > left {
            out.extend_from_slice(&bytes[..left]);
            check(cancel)?;
            // The output cap itself is terminal; Drop stops and reaps the child.
            use std::os::unix::process::ExitStatusExt;
            return Ok((ExitStatus::from_raw(0), out, err, true));
        }
        out.extend_from_slice(&bytes);
    }
    let status = child.finish(cancel)?;
    check(cancel)?;
    Ok((status, out, err, false))
}
