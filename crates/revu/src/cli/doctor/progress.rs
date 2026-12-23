use std::{
    io::{self, Write},
    sync::mpsc::{self, RecvTimeoutError, Sender},
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};

#[derive(Default)]
pub(super) struct Progress(Option<(Sender<Step>, JoinHandle<()>)>);

struct Step {
    label: &'static str,
    count: Option<(usize, usize)>,
}

const CLEAR_LINE: &str = "\r\x1b[2K";

impl Progress {
    pub(super) fn start() -> Self {
        let start = Instant::now();
        let (send, receive) = mpsc::channel();
        let thread = thread::Builder::new().spawn(move || {
            let mut step = Step {
                label: "Checking configuration",
                count: None,
            };
            let mut stderr = io::stderr();
            loop {
                let elapsed = start.elapsed();
                let mut stderr = stderr.lock();
                let _ = write!(stderr, "{CLEAR_LINE}\x1b[?7l{}", step.label);
                if let Some((done, total)) = step.count {
                    let _ = write!(stderr, " {done}/{total}");
                }
                let _ = write!(stderr, " ({}s)\x1b[?7h", elapsed.as_secs());
                let _ = stderr.flush();
                drop(stderr);
                match receive.recv_timeout(
                    Duration::from_secs(1) - Duration::from_nanos(elapsed.subsec_nanos().into()),
                ) {
                    Ok(next) => step = receive.try_iter().last().unwrap_or(next),
                    Err(RecvTimeoutError::Timeout) => (),
                    Err(RecvTimeoutError::Disconnected) => break,
                }
            }
            let _ = write!(stderr, "{CLEAR_LINE}");
            let _ = stderr.flush();
        });
        Self(thread.ok().map(|thread| (send, thread)))
    }

    pub(super) fn set(&self, label: &'static str, count: Option<(usize, usize)>) {
        if let Some((send, _)) = &self.0 {
            let _ = send.send(Step { label, count });
        }
    }
}

impl Drop for Progress {
    fn drop(&mut self) {
        if let Some((send, thread)) = self.0.take() {
            drop(send);
            let _ = thread.join();
        }
    }
}
