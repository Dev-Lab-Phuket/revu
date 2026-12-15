//! Validate and charge native tool calls before invoking a sandbox handler.
use serde_json::{Map, Value, json};
use tokio_util::sync::CancellationToken;

use super::{
    edit, git,
    gitnexus::{self, GitNexusProvider, McpProvider},
    policy::{ToolContext, ToolHandler},
    process::{ProcessRunner, SystemProcess},
    read, search,
};
use crate::runner::contracts::BoxFuture;

pub const MAX_TOOL_CALLS: usize = 32;
pub const MAX_TOOL_OUTPUT_BYTES: usize = 1_048_576;

pub struct DispatchBudget {
    limit: usize,
    used: usize,
    denied: bool,
}

impl DispatchBudget {
    pub fn new(limit: usize) -> Self {
        Self {
            limit,
            used: 0,
            denied: false,
        }
    }
    pub fn used(&self) -> usize {
        self.used
    }
    pub fn exhausted(&self) -> bool {
        self.denied || self.used == self.limit
    }

    /// `index` is the original call's zero-based index in this turn, not in the run.
    pub fn admit(
        &mut self,
        index: usize,
        offered: &[&str],
        name: &str,
        input: &Value,
    ) -> Result<(), Value> {
        if index >= MAX_TOOL_CALLS {
            return Err(error("tool call limit exceeded"));
        }
        let offered = offered.contains(&name);
        let valid = offered && valid_input(name, input);
        let weight = if valid
            && name == "read_file"
            && !matches!(
                (positive_line(&input["start_line"]), positive_line(&input["end_line"])),
                (Some(start), Some(end)) if end - start + 1 < read::MAX_LINES
            ) {
            3
        } else {
            1
        };
        if self.exhausted() || weight > self.limit - self.used {
            self.denied = true;
            return Err(if offered && !valid {
                json!({"ok":false,"reason":"budget exhausted","error":"budget exhausted"})
            } else {
                json!({"ok":false,"reason":"budget exhausted"})
            });
        }
        self.used += weight;
        if !offered {
            Err(error("unknown tool"))
        } else if !valid {
            Err(error("invalid input"))
        } else {
            Ok(())
        }
    }
}

fn error(message: &str) -> Value {
    json!({"ok":false,"error":message})
}

pub fn serialize_tool_output(value: &Value, credential: Option<&str>) -> String {
    let text = crate::runner::http::redact_credential(&value.to_string(), credential);
    if text.len() <= MAX_TOOL_OUTPUT_BYTES {
        text
    } else {
        format!(
            "{}…",
            String::from_utf8_lossy(&text.as_bytes()[..MAX_TOOL_OUTPUT_BYTES])
        )
    }
}

pub(super) fn positive_line(value: &Value) -> Option<u64> {
    let number = value.as_f64()?;
    (number.fract() == 0.0 && (1.0..=9_007_199_254_740_991.0).contains(&number))
        .then_some(number as u64)
}

fn string(map: &Map<String, Value>, key: &str, min: usize, max: usize) -> bool {
    map.get(key)
        .and_then(Value::as_str)
        .is_some_and(|s| (min..=max).contains(&s.encode_utf16().count()))
}
fn optional_string(map: &Map<String, Value>, key: &str, min: usize, max: usize) -> bool {
    !map.contains_key(key) || string(map, key, min, max)
}
fn strict(map: &Map<String, Value>, keys: &[&str]) -> bool {
    map.keys().all(|key| keys.contains(&key.as_str()))
}

pub fn valid_input(name: &str, input: &Value) -> bool {
    let Some(map) = input.as_object() else {
        return false;
    };
    let nonempty = |key| string(map, key, 1, usize::MAX);
    match name {
        "read_file" => {
            nonempty("path")
                && match (map.get("start_line"), map.get("end_line")) {
                    (None, None) => true,
                    (Some(a), Some(b)) => {
                        matches!((positive_line(a), positive_line(b)), (Some(a), Some(b)) if a <= b)
                    }
                    _ => false,
                }
        }
        "read_signatures" => nonempty("path"),
        "grep" => {
            nonempty("pattern")
                && ["path", "glob"]
                    .iter()
                    .all(|key| optional_string(map, key, 1, usize::MAX))
        }
        "glob" => nonempty("pattern"),
        "list" => optional_string(map, "path", 0, usize::MAX),
        "git" => {
            nonempty("subcommand")
                && input["args"]
                    .as_array()
                    .is_some_and(|args| args.iter().all(Value::is_string))
        }
        "edit_file" => {
            strict(map, &["path", "old_text", "new_text"])
                && ["path", "old_text", "new_text"]
                    .into_iter()
                    .all(|key| input[key].is_string())
        }
        "gitnexus_impact" => {
            strict(map, &["symbol", "file", "direction", "depth"])
                && string(map, "symbol", 1, 200)
                && optional_string(map, "file", 1, 512)
                && map
                    .get("direction")
                    .is_none_or(|s| matches!(s.as_str(), Some("upstream" | "downstream")))
                && map
                    .get("depth")
                    .is_none_or(|s| matches!(positive_line(s), Some(1..=3)))
        }
        "gitnexus_context" => {
            strict(map, &["name", "file"])
                && string(map, "name", 1, 200)
                && optional_string(map, "file", 1, 512)
        }
        _ => false,
    }
}

pub struct SandboxTools {
    process: Box<dyn ProcessRunner>,
    gitnexus: Box<dyn GitNexusProvider>,
}

impl Default for SandboxTools {
    fn default() -> Self {
        Self::new(Box::new(SystemProcess), Box::new(McpProvider))
    }
}

impl SandboxTools {
    pub fn new(process: Box<dyn ProcessRunner>, gitnexus: Box<dyn GitNexusProvider>) -> Self {
        Self { process, gitnexus }
    }

    async fn execute(
        &self,
        name: &str,
        input: &Value,
        ctx: &ToolContext<'_>,
        cancel: &CancellationToken,
    ) -> Value {
        if !ctx.allows_tool(name) {
            return error("unknown tool");
        }
        if !valid_input(name, input) {
            return error("invalid input");
        }
        match name {
            "read_file" | "read_signatures" => {
                read::run(input, ctx, cancel, name == "read_signatures")
            }
            "grep" => search::grep(input, ctx, &*self.process, cancel).await,
            "glob" | "list" => search::paths(input, ctx, cancel, name == "list").await,
            "git" => git::run(input, ctx, &*self.process, cancel).await,
            "edit_file" => edit::run(input, ctx, cancel),
            "gitnexus_impact" | "gitnexus_context" => {
                gitnexus::run(
                    input,
                    ctx,
                    &*self.gitnexus,
                    cancel,
                    name == "gitnexus_impact",
                    None,
                )
                .await
            }
            _ => error("unknown tool"),
        }
    }
}

impl ToolHandler for SandboxTools {
    fn call<'a>(
        &'a self,
        name: &'a str,
        input: &'a Value,
        context: &'a ToolContext<'a>,
    ) -> BoxFuture<'a, Value> {
        Box::pin(async move {
            self.execute(name, input, context, context.cancellation())
                .await
        })
    }
}
