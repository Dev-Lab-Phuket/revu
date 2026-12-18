use std::{
    io,
    sync::{Arc, Mutex},
    time::Duration,
};

use tokio::{
    io::{AsyncBufRead, AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::{TcpListener, TcpStream},
    task::JoinSet,
};
use tokio_util::sync::CancellationToken;

use crate::state::StateDb;

use super::{
    WebhookHandler, WebhookRequest, WebhookResponse, lifecycle::SHUTDOWN_DEADLINE,
    server::read_body,
};

const MAX_HEADER: usize = 16 * 1024;
const MAX_CONNECTIONS: usize = 64;

pub async fn serve_listener(
    listener: TcpListener,
    handler: Arc<WebhookHandler>,
    state: Arc<Mutex<StateDb>>,
    cancel: &CancellationToken,
) -> io::Result<()> {
    let mut connections = JoinSet::new();
    let result = loop {
        tokio::select! {
            biased;
            () = cancel.cancelled() => break Ok(()),
            _ = connections.join_next(), if !connections.is_empty() => {},
            next = listener.accept(), if connections.len() < MAX_CONNECTIONS => {
                let (stream, peer) = match next {
                    Ok(connection) => connection,
                    Err(error) => break Err(error),
                };
                if !peer.ip().is_loopback() {
                    continue;
                }
                let (handler, state) = (handler.clone(), state.clone());
                connections.spawn(async move { let _ = exchange(stream, &handler, &state).await; });
            }
        }
    };
    handler.abort_pending();
    drop(listener);
    if tokio::time::timeout(SHUTDOWN_DEADLINE, async {
        while connections.join_next().await.is_some() {}
    })
    .await
    .is_err()
    {
        connections.shutdown().await;
    }
    result
}

async fn exchange(
    mut stream: TcpStream,
    handler: &WebhookHandler,
    state: &Mutex<StateDb>,
) -> io::Result<()> {
    let response = {
        let mut reader = BufReader::new(&mut stream);
        let mut headers = Vec::new();
        match tokio::time::timeout(
            Duration::from_secs(5),
            read_headers(&mut reader, &mut headers),
        )
        .await
        {
            Ok(Ok(())) => match parse_head(&headers) {
                Some((request, framing)) => {
                    handler
                        .handle_read(
                            state,
                            request,
                            read_framed(&mut reader, framing, handler.body_cap()),
                        )
                        .await
                }
                None => WebhookResponse::new(400, "incomplete body"),
            },
            Ok(Err(_)) => WebhookResponse::new(400, "incomplete body"),
            Err(_) => WebhookResponse::new(408, "incomplete body"),
        }
    };
    let body = response.json();
    let reason = match response.status {
        200 => "OK",
        202 => "Accepted",
        400 => "Bad Request",
        401 => "Unauthorized",
        404 => "Not Found",
        405 => "Method Not Allowed",
        408 => "Request Timeout",
        413 => "Content Too Large",
        415 => "Unsupported Media Type",
        503 => "Service Unavailable",
        _ => "Internal Server Error",
    };
    stream.write_all(format!("HTTP/1.1 {} {reason}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", response.status, body.len()).as_bytes()).await?;
    stream.shutdown().await
}

// Read only framing here. Route and method refusals never poll a body future.
async fn read_headers(
    reader: &mut (impl AsyncBufRead + Unpin),
    buffer: &mut Vec<u8>,
) -> io::Result<()> {
    loop {
        let mut line = Vec::new();
        read_line(reader, &mut line, MAX_HEADER - buffer.len()).await?;
        if line == b"\r\n" {
            return Ok(());
        }
        buffer.extend_from_slice(&line);
    }
}

async fn read_line(
    reader: &mut (impl AsyncBufRead + Unpin),
    line: &mut Vec<u8>,
    cap: usize,
) -> io::Result<()> {
    let limit = cap as u64;
    let count = (&mut *reader).take(limit).read_until(b'\n', line).await?;
    if count == 0 || !line.ends_with(b"\r\n") {
        return Err(incomplete());
    }
    Ok(())
}

#[derive(Clone, Copy)]
enum Framing {
    Length(u64),
    Chunks,
    Invalid,
}

fn parse_head(bytes: &[u8]) -> Option<(WebhookRequest<'_>, Framing)> {
    let mut lines = std::str::from_utf8(bytes).ok()?.split_terminator("\r\n");
    let mut first = lines.next()?.split(' ');
    let mut request = WebhookRequest {
        method: first.next()?,
        path: first.next()?,
        ..Default::default()
    };
    if !matches!(first.next(), Some("HTTP/1.0" | "HTTP/1.1"))
        || first.next().is_some()
        || !request.path.starts_with('/')
    {
        return None;
    }
    let mut content_length = None;
    let mut transfer = None;
    let mut framing_valid = true;
    for line in lines {
        let (name, value) = line.split_once(':')?;
        if name.is_empty()
            || !name
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"!#$%&'*+-.^_`|~".contains(&b))
        {
            return None;
        }
        let value = value.trim_matches([' ', '\t']);
        if value.bytes().any(|b| b != b'\t' && b.is_ascii_control()) {
            return None;
        }
        let target = match name.to_ascii_lowercase().as_str() {
            "content-type" => &mut request.content_type,
            "x-hub-signature-256" => &mut request.signature,
            "x-github-event" => &mut request.event,
            "x-github-delivery" => &mut request.delivery_id,
            "content-length" => &mut content_length,
            "transfer-encoding" => &mut transfer,
            _ => continue,
        };
        if target.replace(value).is_some() {
            framing_valid = false;
        }
    }
    let framing = match (framing_valid, transfer, content_length) {
        (true, Some(encoding), None) if encoding.eq_ignore_ascii_case("chunked") => Framing::Chunks,
        (true, None, Some(length))
            if !length.is_empty() && length.bytes().all(|b| b.is_ascii_digit()) =>
        {
            match length.parse() {
                Ok(length) => Framing::Length(length),
                Err(_) => Framing::Invalid,
            }
        }
        (true, None, None) => Framing::Length(0),
        _ => Framing::Invalid,
    };
    if let Framing::Length(n) = framing {
        request.content_length = content_length.map(|_| n);
    }
    Some((request, framing))
}

async fn read_framed(
    reader: &mut (impl AsyncBufRead + Unpin),
    framing: Framing,
    cap: usize,
) -> io::Result<Option<Vec<u8>>> {
    match framing {
        Framing::Invalid => Err(incomplete()),
        Framing::Length(length) => {
            let mut body = reader.take(length);
            let bytes = read_body(&mut body, cap).await?;
            if bytes.is_some() && body.limit() != 0 {
                Err(incomplete())
            } else {
                Ok(bytes)
            }
        }
        Framing::Chunks => {
            let mut bytes = Vec::new();
            let mut line = Vec::new();
            loop {
                line.clear();
                read_line(reader, &mut line, 1024).await?;
                let size = line[..line.len() - 2]
                    .split(|b| *b == b';')
                    .next()
                    .ok_or_else(incomplete)?;
                if size.is_empty() || !size.iter().all(u8::is_ascii_hexdigit) {
                    return Err(incomplete());
                }
                let size =
                    u64::from_str_radix(std::str::from_utf8(size).map_err(|_| incomplete())?, 16)
                        .map_err(|_| incomplete())?;
                if size == 0 {
                    let mut trailers = Vec::new();
                    read_headers(reader, &mut trailers).await?;
                    return Ok(Some(bytes));
                }
                let mut chunk = (&mut *reader).take(size);
                let Some(part) = read_body(&mut chunk, cap - bytes.len()).await? else {
                    return Ok(None);
                };
                if chunk.limit() != 0 {
                    return Err(incomplete());
                }
                bytes.extend(part);
                let mut end = [0; 2];
                reader.read_exact(&mut end).await?;
                if end != *b"\r\n" {
                    return Err(incomplete());
                }
            }
        }
    }
}

fn incomplete() -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, "incomplete body")
}
