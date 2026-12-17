//! A bounded loopback model fixture shared by binary and golden tests.

use std::{
    io::{BufReader, Read, Write},
    net::{Ipv4Addr, TcpListener, TcpStream},
    sync::mpsc,
    thread,
    time::Duration,
};

use anyhow::{Result, ensure};
use revu_core::test_support::TEST_WATCHDOG;
use serde_json::Value;

pub(super) struct FakeModel {
    pub(super) port: u16,
    stop: mpsc::Sender<()>,
    worker: Option<thread::JoinHandle<Result<Vec<Value>>>>,
}

impl FakeModel {
    #[allow(dead_code)]
    pub(super) fn start() -> Result<Self> {
        Self::with_response(
            include_str!("../../../../parity/local/shared/model-response.json").to_owned(),
        )
    }

    pub(super) fn with_response(response: String) -> Result<Self> {
        Self::serving(Some(response), None)
    }

    #[allow(dead_code)]
    pub(super) fn holding() -> Result<(Self, mpsc::Receiver<()>)> {
        let (request, received) = mpsc::channel();
        Ok((Self::serving(None, Some(request))?, received))
    }

    fn serving(response: Option<String>, request: Option<mpsc::Sender<()>>) -> Result<Self> {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))?;
        let port = listener.local_addr()?.port();
        listener.set_nonblocking(true)?;
        let (stop, stopped) = mpsc::channel();
        let worker = thread::spawn(move || {
            let mut requests = Vec::new();
            loop {
                match listener.accept() {
                    Ok((connection, _)) => {
                        let (body, mut connection) = read_model_request(connection)?;
                        requests.push(body);
                        if let Some(response) = &response {
                            write!(
                                connection,
                                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{response}",
                                response.len()
                            )?;
                        } else {
                            request.as_ref().expect("held model receiver").send(())?;
                            // Hold the request until the PTY fixture finishes or unwinds.
                            stopped.recv()?;
                            return Ok(requests);
                        }
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => (),
                    Err(error) => return Err(error.into()),
                }
                if !matches!(
                    stopped.recv_timeout(Duration::from_millis(5)),
                    Err(mpsc::RecvTimeoutError::Timeout)
                ) {
                    return Ok(requests);
                }
            }
        });
        Ok(Self {
            port,
            stop,
            worker: Some(worker),
        })
    }

    pub(super) fn finish(&mut self) -> Result<Vec<Value>> {
        let _ = self.stop.send(());
        self.worker
            .take()
            .expect("model fixture has not been joined")
            .join()
            .map_err(|_| anyhow::anyhow!("model fixture panicked"))?
    }
}

impl Drop for FakeModel {
    fn drop(&mut self) {
        if self.worker.is_some() {
            let _ = self.finish();
        }
    }
}

fn read_model_request(socket: TcpStream) -> Result<(Value, TcpStream)> {
    socket.set_nonblocking(false)?;
    socket.set_read_timeout(Some(TEST_WATCHDOG))?;
    socket.set_write_timeout(Some(TEST_WATCHDOG))?;
    let mut reader = BufReader::new(socket);
    let mut head = Vec::new();
    while !head.ends_with(b"\r\n\r\n") {
        ensure!(
            head.len() < 16 * 1024,
            "model request headers exceed fixture bound"
        );
        let mut byte = [0];
        reader.read_exact(&mut byte)?;
        head.push(byte[0]);
    }
    let head = std::str::from_utf8(&head)?;
    ensure!(head.starts_with("POST /v1/chat/completions HTTP/1."));
    let len = head
        .lines()
        .filter_map(|line| line.split_once(':'))
        .find(|(key, _)| key.eq_ignore_ascii_case("content-length"))
        .ok_or_else(|| anyhow::anyhow!("missing content length"))?
        .1
        .trim()
        .parse::<usize>()?;
    ensure!(len <= 8 * 1024 * 1024, "model body exceeds fixture bound");
    let mut bytes = vec![0; len];
    reader.read_exact(&mut bytes)?;
    Ok((serde_json::from_slice(&bytes)?, reader.into_inner()))
}
