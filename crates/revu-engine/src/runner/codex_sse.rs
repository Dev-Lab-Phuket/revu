//! Bounded raw SSE framing. A terminal JSON frame alone never releases a response.

use serde_json::Value;

use super::http::MAX_RESPONSE_BYTES;

const MAX_FRAMES: usize = 16_384;

#[derive(Clone, Copy, Debug, PartialEq, Eq, thiserror::Error)]
pub enum StreamError {
    #[error("Codex request size")]
    Size,
    #[error("Codex request protocol (sse-framing)")]
    Framing,
    #[error("Codex request protocol ({0})")]
    Protocol(&'static str),
    #[error("Codex request protocol (sse-event-type: {0})")]
    Event(&'static str),
    #[error("Codex request policy")]
    Policy,
    #[error("Codex request abort")]
    Aborted,
}

impl StreamError {
    pub fn protocol_event(self) -> Option<&'static str> {
        match self {
            Self::Event(label) => Some(label),
            _ => None,
        }
    }
}

pub(crate) fn rejected_event_label(value: Option<&str>) -> &'static str {
    match value {
        None | Some("") => "missing",
        Some("response.custom_tool_call_input.delta") => "response.custom_tool_call_input.delta",
        Some("response.custom_tool_call_input.done") => "response.custom_tool_call_input.done",
        Some("responsesapi.websocket_timing") => "responsesapi.websocket_timing",
        Some(s)
            if s.strip_prefix("response.")
                .and_then(|s| s.strip_suffix(".delta"))
                .is_some_and(|s| {
                    !s.is_empty() && !s.contains(['\n', '\r', '\u{2028}', '\u{2029}'])
                }) =>
        {
            "response.*.delta"
        }
        Some(s) if s.starts_with("response.") => "response.*",
        Some(s) if s.starts_with("codex.") => "codex.*",
        _ => "other",
    }
}

#[derive(Default)]
pub(crate) struct Framing {
    line: Vec<u8>,
    data: Option<String>,
    event: Option<String>,
    bytes: usize,
    frames: usize,
    open_frame: bool,
}

pub(crate) enum Frame {
    Sentinel,
    Event(Value),
}

impl Framing {
    pub(crate) fn push(
        &mut self,
        chunk: &[u8],
        mut consume: impl FnMut(Frame) -> Result<(), StreamError>,
    ) -> Result<(), StreamError> {
        if chunk.len() > MAX_RESPONSE_BYTES - self.bytes - self.line.len() {
            return Err(StreamError::Size);
        }
        for segment in chunk.split_inclusive(|b| *b == b'\n') {
            self.line.extend_from_slice(segment);
            if self.line.last() == Some(&b'\n') {
                let line = std::mem::take(&mut self.line);
                let bare = &line[..line.len() - 1];
                let bare = bare.strip_suffix(b"\r").unwrap_or(bare);
                let bare = if self.bytes == 0 {
                    bare.strip_prefix(b"\xef\xbb\xbf").unwrap_or(bare)
                } else {
                    bare
                };
                self.bytes += line.len();
                if let Some(frame) = self.line(bare)? {
                    consume(frame)?;
                }
            }
        }
        // `bytes` counts completed lines; the pending line also consumes the wire budget.
        if self.line.len() > MAX_RESPONSE_BYTES - self.bytes {
            return Err(StreamError::Size);
        }
        Ok(())
    }

    fn line(&mut self, line: &[u8]) -> Result<Option<Frame>, StreamError> {
        let line = std::str::from_utf8(line).map_err(|_| StreamError::Framing)?;
        if !line.is_empty() {
            self.open_frame = true;
            if let Some(s) = line.strip_prefix("data:") {
                let s = s.strip_prefix(' ').unwrap_or(s);
                if let Some(data) = &mut self.data {
                    data.push('\n');
                    data.push_str(s);
                } else {
                    self.data = Some(s.to_owned());
                }
            } else if let Some(s) = line.strip_prefix("event:") {
                if self.event.replace(s.trim().into()).is_some() {
                    return Err(StreamError::Framing);
                }
            } else if !line.starts_with(':') {
                return Err(StreamError::Framing);
            }
            return Ok(None);
        }
        self.open_frame = false;
        let name = self.event.take().filter(|s| !s.is_empty());
        let Some(data) = self.data.take() else {
            return if name.is_some() {
                Err(StreamError::Framing)
            } else {
                Ok(None)
            };
        };
        self.frames += 1;
        if self.frames > MAX_FRAMES {
            return Err(StreamError::Size);
        }
        if data == "[DONE]" && name.is_none() {
            return Ok(Some(Frame::Sentinel));
        }
        let event: Value = serde_json::from_str(&data).map_err(|_| StreamError::Framing)?;
        if name
            .as_deref()
            .is_some_and(|name| event["type"].as_str() != Some(name))
        {
            return Err(StreamError::Framing);
        }
        Ok(Some(Frame::Event(event)))
    }

    pub(crate) fn eof(&self) -> Result<(), StreamError> {
        if self.line.is_empty() && !self.open_frame {
            Ok(())
        } else {
            Err(StreamError::Framing)
        }
    }
}
