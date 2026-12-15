use std::{process::Stdio, sync::LazyLock, time::Duration};

use regex::Regex;
use serde_json::{Value, json};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    process::Child,
};
use tokio_util::sync::CancellationToken;

use super::{
    policy::{GitNexusBinding, ToolContext},
    process::{ProcessError, command, supervise},
};
use crate::runner::contracts::BoxFuture;

const TIMEOUT: Duration = Duration::from_secs(45);
const SESSION_BYTES: usize = 128 * 1024;
const RESULT_BYTES: usize = 16 * 1024;

pub trait GitNexusProvider: Send + Sync {
    fn call<'a>(
        &'a self,
        binding: &'a GitNexusBinding,
        method: &'a str,
        arguments: Value,
        cancel: &'a CancellationToken,
        timeout: Duration,
    ) -> BoxFuture<'a, Result<Value, ProcessError>>;
}

pub struct McpProvider;
impl GitNexusProvider for McpProvider {
    fn call<'a>(
        &'a self,
        binding: &'a GitNexusBinding,
        method: &'a str,
        mut arguments: Value,
        cancel: &'a CancellationToken,
        timeout: Duration,
    ) -> BoxFuture<'a, Result<Value, ProcessError>> {
        Box::pin(async move {
            let repo = binding
                .repository()
                .to_str()
                .filter(|p| p.encode_utf16().count() <= 256)
                .ok_or(ProcessError::Io)?;
            arguments["repo"] = json!(repo);
            let mut command = command("node", binding.repository(), true);
            command
                .arg(binding.launcher())
                .arg("mcp")
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped());
            let call = json!({"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":method,"arguments":arguments}});
            supervise(command, cancel, timeout, move |child| {
                Box::pin(session(child, call))
            })
            .await
        })
    }
}

pub async fn run(
    input: &Value,
    ctx: &ToolContext<'_>,
    provider: &dyn GitNexusProvider,
    cancel: &CancellationToken,
    impact: bool,
    timeout: Option<Duration>,
) -> Value {
    let method = if impact { "impact" } else { "context" };
    let result = async {
        if cancel.is_cancelled() { return Err(ProcessError::Aborted); }
        let binding = ctx.gitnexus().ok_or(ProcessError::Io)?;
        let current = GitNexusBinding::from_trusted_repo(binding.repository()).ok_or(ProcessError::Io)?;
        if current.launcher() != binding.launcher() || current.repository() != binding.repository()
            || binding.launcher().starts_with(ctx.worktree().root()) || binding.repository().starts_with(ctx.worktree().root()) {
            return Err(ProcessError::Io);
        }
        let mut arguments = if impact {
            json!({"target":input["symbol"],"direction":input["direction"].as_str().unwrap_or("upstream"),
                "maxDepth":input["depth"].as_f64().unwrap_or(2.0) as u64,"limit":20,"summaryOnly":true})
        } else { json!({"name":input["name"],"include_content":false}) };
        if let Some(file) = input["file"].as_str() {
            arguments["file_path"] = json!(ctx.resolve(file).map_err(|_| ProcessError::Io)?.path);
        }
        let timeout = timeout.unwrap_or(TIMEOUT).min(TIMEOUT);
        let value = tokio::select! {
            biased;
            () = cancel.cancelled() => return Err(ProcessError::Aborted),
            result = tokio::time::timeout(timeout, provider.call(binding, method, arguments, cancel, timeout)) => result.map_err(|_| ProcessError::Timeout)??,
        };
        Ok(json!({"ok":true,"result":normalize(&value)?}))
    }.await;
    result.unwrap_or_else(|error| json!({"ok":false,"error":if cancel.is_cancelled() || error == ProcessError::Aborted {"aborted".to_owned()} else {format!("gitnexus {method} failed")}}))
}

fn normalize(value: &Value) -> Result<String, ProcessError> {
    let content = value["content"]
        .as_array()
        .filter(|items| items.len() == 1)
        .ok_or(ProcessError::Io)?;
    if value["isError"] == true || content[0]["type"] != "text" {
        return Err(ProcessError::Io);
    }
    let text = content[0]["text"]
        .as_str()
        .filter(|s| s.len() <= RESULT_BYTES)
        .ok_or(ProcessError::Io)?;
    let payload = if let Some((prefix, _)) = text.split_once("\n\n---") {
        static FOOTER: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new(concat!(
            r#"\A\n\n---\n\*\*Next:\*\* (?:"#,
            r#"Review d=1 items first \(WILL BREAK\)\. To check affected execution flows, READ gitnexus://repo/[^\r\n]{1,1024}/processes\."#,
            r#"|Review affected processes\. Use context\(\) on high-risk changed symbols\. READ gitnexus://repo/[^\r\n]{1,1024}/process/\{name\} for full execution traces\."#,
            r#"|If planning changes, use impact\(\{target: "[^"\r\n]{1,200}", direction: "upstream"(?:, repo: "[^"\r\n]{1,1024}")?\}\) to check blast radius\. To see execution flows, READ gitnexus://repo/[^\r\n]{1,1024}/processes\."#,
            r#"|READ gitnexus://repo/\{name\}/context for any repo above to get its overview and check staleness\. If pagination\.hasMore is true, call list_repos again with offset set to pagination\.nextOffset to fetch the rest\.)\z"#
        )).unwrap()
        });
        if !FOOTER.is_match(&text[prefix.len()..]) {
            return Err(ProcessError::Io);
        }
        prefix
    } else {
        text
    };
    let mut value: Value = serde_json::from_str(payload).map_err(|_| ProcessError::Io)?;
    value.sort_all_objects();
    Ok(value.to_string())
}

async fn session(child: &mut Child, call: Value) -> Result<Value, ProcessError> {
    let mut stdin = child.stdin.take().ok_or(ProcessError::Io)?;
    let mut stdout = child.stdout.take().ok_or(ProcessError::Io)?;
    let mut stderr = child.stderr.take().ok_or(ProcessError::Io)?;
    let initialize = json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"revu","version":"0"}}});
    let mut frame = frame_for(&initialize);
    let mut written = 0;
    let mut received = Vec::new();
    let mut bytes = 0;
    let mut id = 1;
    let mut out = [0; 8192];
    let mut err = [0; 8192];
    let mut stderr_open = true;
    loop {
        tokio::select! {
            result = stdin.write(&frame.as_bytes()[written..]), if written < frame.len() => {
                let count = result.map_err(|_| ProcessError::Io)?;
                if count == 0 { return Err(ProcessError::Io); }
                written += count;
            }
            result = stderr.read(&mut err), if stderr_open => {
                let count = result.map_err(|_| ProcessError::Io)?;
                stderr_open = count != 0;
                bytes += count;
                if bytes > SESSION_BYTES { return Err(ProcessError::Io); }
            }
            result = stdout.read(&mut out) => {
                let count = result.map_err(|_| ProcessError::Io)?;
                bytes += count;
                if count == 0 || bytes > SESSION_BYTES { return Err(ProcessError::Io); }
                received.extend_from_slice(&out[..count]);
                while let Some(message) = next_message(&mut received)? {
                    if message["id"] != id { continue; }
                    if message["jsonrpc"] != "2.0" || message.get("error").is_some() || !message["result"].is_object() { return Err(ProcessError::Io); }
                    if id == 2 { return Ok(message["result"].clone()); }
                    id = 2;
                    frame = frame_for(&json!({"jsonrpc":"2.0","method":"notifications/initialized"})) + &frame_for(&call);
                    written = 0;
                    break;
                }
            }
        }
    }
}

fn frame_for(message: &Value) -> String {
    let body = message.to_string();
    format!("Content-Length: {}\r\n\r\n{body}", body.len())
}

fn next_message(buffer: &mut Vec<u8>) -> Result<Option<Value>, ProcessError> {
    let end = if buffer.starts_with(b"Content-Length: ") {
        let Some(header) = buffer.windows(4).position(|window| window == b"\r\n\r\n") else {
            return Ok(None);
        };
        let start = header + 4;
        let length = std::str::from_utf8(&buffer[16..header])
            .ok()
            .and_then(|value| value.parse::<usize>().ok())
            .filter(|&length| length <= SESSION_BYTES)
            .ok_or(ProcessError::Io)?;
        if buffer.len() < start + length {
            return Ok(None);
        }
        (start, start + length, start + length)
    } else {
        let Some(end) = buffer.iter().position(|&byte| byte == b'\n') else {
            return Ok(None);
        };
        (0, end, end + 1)
    };
    let value = serde_json::from_slice(&buffer[end.0..end.1]).map_err(|_| ProcessError::Io)?;
    buffer.drain(..end.2);
    Ok(Some(value))
}
