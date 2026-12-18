use std::{
    fs::{File, OpenOptions},
    future::Future,
    io::{self, IsTerminal, Read, Write},
    os::unix::fs::OpenOptionsExt,
    process::Stdio,
    time::Duration,
};

use rustix::termios::{OptionalActions, Termios, tcgetattr, tcsetattr};
use tokio::{
    process::Command,
    signal::unix::{SignalKind, signal},
    time::{Instant, sleep},
};
use tokio_util::sync::CancellationToken;

use super::{AuthError, LOGIN_TIMEOUT, LoginUi, MAX_OWNER_INPUT, MUTATION_TIMEOUT, OAuthError};

pub(super) fn run<F: Future<Output = Result<(), AuthError>>>(
    login: bool,
    action: impl FnOnce(Instant, CancellationToken) -> F,
) -> Result<(), AuthError> {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|_| OAuthError::Startup)?;
    runtime.block_on(async {
        if login
            && (!io::stdin().is_terminal()
                || !io::stdout().is_terminal()
                || std::env::var_os("CI").is_some_and(|s| !s.is_empty()))
        {
            return Err(OAuthError::Input.into());
        }
        let mut interrupt = signal(SignalKind::interrupt()).map_err(|_| OAuthError::Startup)?;
        let mut terminate = signal(SignalKind::terminate()).map_err(|_| OAuthError::Startup)?;
        let cancel = CancellationToken::new();
        let deadline = Instant::now()
            + if login {
                LOGIN_TIMEOUT
            } else {
                MUTATION_TIMEOUT
            };
        let operation = action(deadline, cancel.clone());
        tokio::pin!(operation);
        tokio::select! {
            biased;
            _ = interrupt.recv() => (),
            _ = terminate.recv() => (),
            result = &mut operation => return result,
        }
        cancel.cancel();
        operation.await
    })
}

pub(super) struct OwnerTerminal;
impl LoginUi for OwnerTerminal {
    fn warning(&self, text: &str) {
        println!("{text}");
    }

    async fn authorize(&self, url: &str) -> Result<(), OAuthError> {
        let launcher = if cfg!(target_os = "macos") {
            "/usr/bin/open"
        } else {
            "/usr/bin/xdg-open"
        };
        let status = Command::new(launcher)
            .arg(url)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .status()
            .await
            .map_err(|_| OAuthError::Browser)?;
        if status.success() {
            Ok(())
        } else {
            Err(OAuthError::Browser)
        }
    }

    async fn read_hidden(&self) -> Result<String, OAuthError> {
        let mut terminal = RawTerminal::open()?;
        let mut stdout = io::stdout();
        write!(stdout, "If browser callback is unavailable, paste the authorization code/redirect here (hidden), then Enter: ").and_then(|()| stdout.flush()).map_err(|_| OAuthError::Input)?;
        let mut code = Vec::new();
        let mut buffer = [0; 128];
        loop {
            match terminal.file.read(&mut buffer) {
                Ok(0) => return Err(OAuthError::Input),
                Ok(count) => {
                    for &byte in &buffer[..count] {
                        match byte {
                            b'\x03' | b'\x04' => return Err(OAuthError::Cancelled),
                            b'\r' | b'\n' => {
                                return String::from_utf8(code).map_err(|_| OAuthError::Input);
                            }
                            b'\x7f' | b'\x08' => {
                                while code.pop().is_some_and(|b| b & 0xc0 == 0x80) {}
                            }
                            byte => {
                                if code.len() == MAX_OWNER_INPUT {
                                    return Err(OAuthError::Input);
                                }
                                code.push(byte);
                            }
                        }
                    }
                }
                Err(err) if err.kind() == io::ErrorKind::WouldBlock => {
                    sleep(Duration::from_millis(20)).await
                }
                Err(err) if err.kind() == io::ErrorKind::Interrupted => continue,
                Err(_) => return Err(OAuthError::Input),
            }
        }
    }
}

struct RawTerminal {
    file: File,
    original: Termios,
}
impl RawTerminal {
    fn open() -> Result<Self, OAuthError> {
        let file = OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NONBLOCK | libc::O_NOCTTY)
            .open("/dev/tty")
            .map_err(|_| OAuthError::Input)?;
        let original = tcgetattr(&file).map_err(|_| OAuthError::Input)?;
        let mut raw = original.clone();
        raw.make_raw();
        tcsetattr(&file, OptionalActions::Now, &raw).map_err(|_| OAuthError::Input)?;
        Ok(Self { file, original })
    }
}
impl Drop for RawTerminal {
    fn drop(&mut self) {
        // Discard unread paste bytes rather than returning them to the shell.
        while let Err(rustix::io::Errno::INTR) =
            tcsetattr(&self.file, OptionalActions::Flush, &self.original)
        {}
        println!();
    }
}
