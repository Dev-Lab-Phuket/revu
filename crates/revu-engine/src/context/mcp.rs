use super::process::{Cancel, Output, Process, check};
use regex::Regex;
use serde_json::{Value, json};
use std::{
    io,
    process::Command,
    sync::{LazyLock, atomic::Ordering, mpsc::TrySendError},
    time::{Duration, Instant},
};

#[derive(Debug, thiserror::Error)]
pub enum McpError {
    #[error("{0}")]
    Transport(#[from] io::Error),
    #[error("MCP output exceeded limit")]
    Overflow,
    #[error("MCP response malformed")]
    Malformed,
    #[error("MCP tool returned an error")]
    Tool,
}

/// Owns one bounded exchange. Drop stops and reaps its process group, including
/// when initialization fails or the operation exits early.
pub struct McpSession<'a> {
    process: Process,
    cancel: Cancel<'a>,
    max: usize,
    total: usize,
    pending: Vec<u8>,
    next: u64,
    /// A matching response proves dispatch even if the writer has not recorded it yet.
    answered: u64,
}

impl<'a> McpSession<'a> {
    pub fn start(
        command: &mut Command,
        timeout: Duration,
        max: usize,
        cancel: Cancel<'a>,
    ) -> Result<Self, McpError> {
        Self::start_with_spawn_observer(command, timeout, max, cancel, |_| {})
    }

    #[cfg(feature = "test-support")]
    pub fn start_observing_spawn(
        command: &mut Command,
        timeout: Duration,
        max: usize,
        cancel: Cancel<'a>,
        spawned: impl FnOnce(u32),
    ) -> Result<Self, McpError> {
        Self::start_with_spawn_observer(command, timeout, max, cancel, spawned)
    }

    fn start_with_spawn_observer(
        command: &mut Command,
        timeout: Duration,
        max: usize,
        cancel: Cancel<'a>,
        spawned: impl FnOnce(u32),
    ) -> Result<Self, McpError> {
        if timeout.is_zero() || max == 0 {
            return Err(McpError::Malformed);
        }
        let process = Process::spawn(command, timeout, true, true, cancel)?;
        spawned(process.id());
        let mut session = Self {
            process,
            cancel,
            max,
            total: 0,
            pending: Vec::new(),
            next: 1,
            answered: 0,
        };
        let result = session.request("initialize", json!({"protocolVersion":"2024-11-05", "capabilities":{}, "clientInfo":{"name":"revu","version":"0"}}))?;
        if !result.is_object() {
            return Err(McpError::Malformed);
        }
        session.send(json!({"jsonrpc":"2.0","method":"notifications/initialized"}))?;
        Ok(session)
    }

    pub fn remaining(&self) -> Duration {
        self.process
            .deadline
            .saturating_duration_since(Instant::now())
    }

    pub(super) fn sent(&self) -> u64 {
        self.answered
            .max(self.process.written.load(Ordering::Relaxed))
    }

    pub fn call(&mut self, name: &str, args: Value) -> Result<Value, McpError> {
        self.request("tools/call", json!({"name": name, "arguments": args}))
    }

    fn request(&mut self, method: &str, params: Value) -> Result<Value, McpError> {
        let id = self.next;
        self.next += 1;
        self.send(json!({"jsonrpc":"2.0","id":id,"method":method,"params":params}))?;
        loop {
            check(self.cancel)?;
            if self.remaining().is_zero() {
                return Err(
                    io::Error::new(io::ErrorKind::TimedOut, "MCP deadline exceeded").into(),
                );
            }
            let message = match self.parse()? {
                Some(message) => message,
                None => {
                    match self.process.read(self.cancel)? {
                        Output::EndStdout => {
                            return Err(io::Error::new(
                                io::ErrorKind::UnexpectedEof,
                                "MCP closed during exchange",
                            )
                            .into());
                        }
                        Output::Stdout(next) => {
                            self.count(next.len())?;
                            self.pending.extend_from_slice(&next);
                        }
                        Output::Stderr(count) => self.count(count)?,
                        Output::EndStderr => (),
                    }
                    continue;
                }
            };
            if !message.is_object() || message["jsonrpc"] != "2.0" {
                return Err(McpError::Malformed);
            }
            if message.get("id").is_none() && message["method"].is_string() {
                continue;
            }
            if message["id"].as_u64() != Some(id) {
                return Err(McpError::Malformed);
            }
            self.answered = id;
            let result = message.get("result");
            let error = message.get("error");
            return match (result, error) {
                (Some(result), None) if result["isError"] == true => Err(McpError::Tool),
                (Some(result), None) => Ok(result.clone()),
                (None, Some(error)) if error.is_object() => Err(McpError::Tool),
                _ => Err(McpError::Malformed),
            };
        }
    }

    fn count(&mut self, bytes: usize) -> Result<(), McpError> {
        self.total = self
            .total
            .checked_add(bytes)
            .filter(|&n| n <= self.max)
            .ok_or(McpError::Overflow)?;
        Ok(())
    }

    fn parse(&mut self) -> Result<Option<Value>, McpError> {
        let bytes = &self.pending;
        let (start, end, consumed) = if bytes.starts_with(b"Content-Length:") {
            let Some(header) = bytes.windows(4).position(|b| b == b"\r\n\r\n") else {
                return Ok(None);
            };
            let len = std::str::from_utf8(&bytes[15..header])
                .ok()
                .and_then(|s| s.trim().parse::<usize>().ok())
                .ok_or(McpError::Malformed)?;
            if len > self.max {
                return Err(McpError::Overflow);
            }
            let start = header + 4;
            let end = start.checked_add(len).ok_or(McpError::Overflow)?;
            if end > bytes.len() {
                return Ok(None);
            }
            (start, end, end)
        } else {
            let Some(end) = bytes.iter().position(|&b| b == b'\n') else {
                return Ok(None);
            };
            (0, end, end + 1)
        };
        let value = serde_json::from_slice(&bytes[start..end]).map_err(|_| McpError::Malformed)?;
        self.pending.drain(..consumed);
        Ok(Some(value))
    }

    fn send(&self, message: Value) -> Result<(), McpError> {
        let body = serde_json::to_vec(&message).map_err(|_| McpError::Malformed)?;
        if body.len() > 128 * 1024 {
            return Err(McpError::Overflow);
        }
        let mut frame = format!("Content-Length: {}\r\n\r\n", body.len()).into_bytes();
        frame.extend(body);
        let mut frame = (frame, message["id"].as_u64());
        let input = self.process.input.as_ref().ok_or(McpError::Malformed)?;
        loop {
            check(self.cancel)?;
            if self.remaining().is_zero() {
                return Err(
                    io::Error::new(io::ErrorKind::TimedOut, "MCP deadline exceeded").into(),
                );
            }
            match input.try_send(frame) {
                Ok(()) => return Ok(()),
                Err(TrySendError::Full(waiting)) => {
                    frame = waiting;
                    std::thread::sleep(Duration::from_millis(5));
                }
                Err(TrySendError::Disconnected(_)) => {
                    return Err(
                        io::Error::new(io::ErrorKind::BrokenPipe, "MCP stdin closed").into(),
                    );
                }
            }
        }
    }
}

pub(super) fn unwrap_result(value: Value, text_limit: Option<usize>) -> Result<Value, McpError> {
    reject_tool_error(&value)?;
    let Some(content) = value.get("content") else {
        // Runner tool replies must use the installed server's text envelope.
        return if text_limit.is_some() {
            Err(McpError::Malformed)
        } else {
            Ok(value)
        };
    };
    let content = content
        .as_array()
        .filter(|rows| rows.len() == 1)
        .ok_or(McpError::Malformed)?;
    let row = &content[0];
    let text = row["text"]
        .as_str()
        .filter(|_| row["type"] == "text")
        .ok_or(McpError::Malformed)?;
    if text_limit.is_some_and(|limit| text.len() > limit) {
        return Err(McpError::Overflow);
    }
    let data = serde_json::from_str(json_prefix(text)?).map_err(|_| McpError::Malformed)?;
    reject_tool_error(&data)?;
    Ok(data)
}

fn reject_tool_error(value: &Value) -> Result<(), McpError> {
    if value["isError"] == true || value["error"].is_string() {
        Err(McpError::Tool)
    } else {
        Ok(())
    }
}

fn json_prefix(text: &str) -> Result<&str, McpError> {
    let Some((prefix, footer)) = text.split_once("\n\n---\n**Next:** ") else {
        return Ok(text);
    };
    const INVENTORY: &str = "READ gitnexus://repo/{name}/context for any repo above to get its overview and check staleness. If pagination.hasMore is true, call list_repos again with offset set to pagination.nextOffset to fetch the rest.";
    static GUIDANCE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(concat!(
            r#"\A(?:Review d=1 items first \(WILL BREAK\)\. To check affected execution flows, READ gitnexus://repo/[^\r\n]{1,1024}/processes\."#,
            r#"|Review affected processes\. Use context\(\) on high-risk changed symbols\. READ gitnexus://repo/[^\r\n]{1,1024}/process/\{name\} for full execution traces\."#,
            r#"|If planning changes, use impact\(\{target: "[^"\r\n]{1,200}", direction: "upstream"(?:, repo: "[^"\r\n]{1,1024}")?\}\) to check blast radius\. To see execution flows, READ gitnexus://repo/[^\r\n]{1,1024}/processes\.)\z"#,
        )).expect("valid GitNexus guidance pattern")
    });
    if footer == INVENTORY || GUIDANCE.is_match(footer) {
        Ok(prefix)
    } else {
        Err(McpError::Malformed)
    }
}
