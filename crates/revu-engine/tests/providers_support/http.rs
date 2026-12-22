use std::io::{self, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::time::{Duration, Instant};

use revu_core::test_support::TEST_WATCHDOG;

const MAX_REQUEST: usize = 64 * 1024;
// A scripted exchange is not a request-timeout test. In particular, the
// next request can follow local Git, signing, or SQLite work on a loaded host.
const DEADLINE: Duration = TEST_WATCHDOG;

#[derive(Debug)]
pub struct Request {
    pub method: String,
    pub target: String,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

impl Request {
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(key, _)| key.eq_ignore_ascii_case(name))
            .map(|(_, value)| value.as_str())
    }
}

pub struct Server(TcpListener);

impl Server {
    pub fn bind() -> Self {
        let listener = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0)).unwrap();
        listener.set_nonblocking(true).unwrap();
        Self(listener)
    }

    pub fn origin(&self) -> String {
        format!("http://{}", self.0.local_addr().unwrap())
    }

    /// Respond to one scripted request. Use a scoped/background thread for clients
    /// that block waiting for the response. Only Content-Length bodies are supported.
    pub fn reply(&self, status: u16, body: &str) -> io::Result<Request> {
        self.reply_with(|_| (status, body))
    }

    pub fn reply_with<'a>(
        &self,
        response: impl FnOnce(&Request) -> (u16, &'a str),
    ) -> io::Result<Request> {
        self.reply_with_timeout(DEADLINE, response)
    }

    pub fn reply_with_timeout<'a>(
        &self,
        timeout: Duration,
        response: impl FnOnce(&Request) -> (u16, &'a str),
    ) -> io::Result<Request> {
        let deadline = Instant::now() + timeout;
        let mut stream = loop {
            match self.0.accept() {
                Ok((stream, _)) => break stream,
                Err(error)
                    if error.kind() == io::ErrorKind::WouldBlock && Instant::now() < deadline =>
                {
                    std::thread::sleep(Duration::from_millis(5));
                }
                Err(error) => return Err(error),
            }
        };
        stream.set_nonblocking(false)?;
        stream.set_write_timeout(Some(DEADLINE))?;
        // `timeout` only bounds the wait for a connection, so short polls stay safe.
        let request = read_request(&mut stream, Instant::now() + DEADLINE)?;
        let (status, body) = response(&request);
        write!(
            stream,
            "HTTP/1.1 {status} Fixture\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        )?;
        Ok(request)
    }
}

fn read_request(stream: &mut TcpStream, deadline: Instant) -> io::Result<Request> {
    let invalid = || io::Error::new(io::ErrorKind::InvalidData, "invalid HTTP fixture request");
    let mut buffer = Vec::new();
    let split = loop {
        if let Some(split) = buffer.windows(4).position(|bytes| bytes == b"\r\n\r\n") {
            break split;
        }
        read_more(stream, &mut buffer, deadline)?;
    };
    let headers = std::str::from_utf8(&buffer[..split]).map_err(|_| invalid())?;
    let mut lines = headers.split("\r\n");
    let mut start = lines.next().ok_or_else(invalid)?.split_ascii_whitespace();
    let method = start.next().ok_or_else(invalid)?.to_owned();
    let target = start.next().ok_or_else(invalid)?.to_owned();
    let headers = lines
        .map(|line| {
            let (name, value) = line.split_once(':').ok_or_else(invalid)?;
            Ok((name.to_owned(), value.trim().to_owned()))
        })
        .collect::<io::Result<Vec<_>>>()?;
    let mut request = Request {
        method,
        target,
        headers,
        body: Vec::new(),
    };
    if request.header("transfer-encoding").is_some() {
        return Err(invalid());
    }
    let length = request
        .header("content-length")
        .unwrap_or("0")
        .parse::<usize>()
        .map_err(|_| invalid())?;
    let body_start = split + 4;
    let end = body_start
        .checked_add(length)
        .filter(|end| *end <= MAX_REQUEST)
        .ok_or_else(invalid)?;
    while buffer.len() < end {
        read_more(stream, &mut buffer, deadline)?;
    }
    request.body.extend_from_slice(&buffer[body_start..end]);
    Ok(request)
}

fn read_more(stream: &mut TcpStream, buffer: &mut Vec<u8>, deadline: Instant) -> io::Result<()> {
    let remaining = deadline.saturating_duration_since(Instant::now());
    if remaining.is_zero() {
        return Err(io::Error::new(
            io::ErrorKind::TimedOut,
            "HTTP fixture deadline exceeded",
        ));
    }
    stream.set_read_timeout(Some(remaining))?;
    let mut bytes = [0; 4096];
    let n = stream.read(&mut bytes)?;
    if n == 0 || buffer.len() + n > MAX_REQUEST {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "truncated or oversized HTTP fixture request",
        ));
    }
    buffer.extend_from_slice(&bytes[..n]);
    Ok(())
}
