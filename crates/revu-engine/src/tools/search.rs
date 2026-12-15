use std::{fs, path::Path, time::Duration};

use globset::{GlobBuilder, GlobMatcher};
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;

use super::{
    policy::ToolContext,
    process::{ProcessError, ProcessOptions, ProcessRunner},
};

const MAX_BYTES: usize = 256 * 1024;
const MAX_MATCHES: usize = 100;
const MAX_PATHS: usize = 200;
const MAX_VISITED: usize = 50_000;

pub async fn grep(
    input: &Value,
    ctx: &ToolContext<'_>,
    runner: &dyn ProcessRunner,
    cancel: &CancellationToken,
) -> Value {
    let result = grep_inner(input, ctx, runner, cancel).await;
    result.unwrap_or_else(|error| json!({"ok":false,"error":if cancel.is_cancelled() || error == ProcessError::Aborted {"aborted"} else {"grep failed"}}))
}

async fn grep_inner(
    input: &Value,
    ctx: &ToolContext<'_>,
    runner: &dyn ProcessRunner,
    cancel: &CancellationToken,
) -> Result<Value, ProcessError> {
    if cancel.is_cancelled() {
        return Err(ProcessError::Aborted);
    }
    let root = ctx.worktree().root();
    let target = input["path"]
        .as_str()
        .map(|path| ctx.resolve(path))
        .transpose()
        .map_err(|_| ProcessError::Io)?;
    let path = target.as_ref().map_or(root, |p| p.real_path.as_path());
    let mut args = vec![
        "rg",
        "--json",
        "--no-config",
        "--hidden",
        "--context",
        "2",
        "--color",
        "never",
    ];
    if let Some(glob) = input["glob"].as_str() {
        args.extend(["--glob", glob]);
    }
    args.extend(["--glob", "!.git", "--glob", "!.git/**"]);
    let excludes: Vec<_> = ctx
        .policy()
        .ignores()
        .iter()
        .map(|pattern| format!("!{pattern}"))
        .collect();
    for exclude in &excludes {
        args.extend(["--glob", exclude]);
    }
    args.extend([
        "--",
        input["pattern"].as_str().ok_or(ProcessError::Io)?,
        path.to_str().ok_or(ProcessError::Io)?,
    ]);
    let process = runner
        .run(
            &args,
            ProcessOptions {
                cwd: root,
                git: false,
                timeout: Duration::from_secs(10),
                max_output_bytes: MAX_BYTES * 2,
                cancel,
            },
        )
        .await?;
    if process.exit_code != 0
        && (process.exit_code != 1 || process.truncated)
        && !process.killed_for_output
    {
        return Err(ProcessError::Io);
    }
    let mut results = Vec::new();
    let mut count = 0;
    let mut bytes = 0;
    let mut truncated = process.truncated || process.killed_for_output;
    for line in process.stdout.lines() {
        if cancel.is_cancelled() {
            return Err(ProcessError::Aborted);
        }
        let Ok(event) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        let separator = match event["type"].as_str() {
            Some("match") => {
                count += 1;
                if count > MAX_MATCHES {
                    truncated = true;
                    break;
                }
                ':'
            }
            Some("context") => '-',
            _ => continue,
        };
        let data = &event["data"];
        let Some(raw) = data["path"]["text"].as_str() else {
            continue;
        };
        let raw = Path::new(raw);
        let raw = if raw.is_absolute() {
            let Ok(path) = raw.strip_prefix(root) else {
                continue;
            };
            path
        } else {
            raw
        };
        let Some(raw) = raw.to_str() else { continue };
        let Ok(path) = ctx.resolve(raw.strip_prefix("./").unwrap_or(raw)) else {
            continue;
        };
        let number = data["line_number"].as_u64().unwrap_or(0);
        let text = data["lines"]["text"].as_str().unwrap_or("");
        let text = text.strip_suffix('\n').unwrap_or(text);
        let entry = format!("{}{separator}{number}{separator}{text}", path.path);
        if bytes + entry.len() + 1 > MAX_BYTES {
            truncated = true;
            break;
        }
        bytes += entry.len() + usize::from(!results.is_empty());
        results.push(entry);
    }
    let mut value = json!({"ok":true,"matches":results,"truncated":truncated});
    if truncated {
        value["notice"] = json!("Output truncated after 100 matches or 262144 bytes.");
    }
    Ok(value)
}

pub async fn paths(
    input: &Value,
    ctx: &ToolContext<'_>,
    cancel: &CancellationToken,
    list: bool,
) -> Value {
    let result = async {
        let pattern = if list {
            "**"
        } else {
            input["pattern"].as_str().ok_or(())?
        };
        let glob = GlobBuilder::new(pattern)
            .literal_separator(true)
            .build()
            .map_err(|_| ())?
            .compile_matcher();
        let target = if list {
            input["path"]
                .as_str()
                .filter(|p| !p.is_empty())
                .map(|p| ctx.resolve(p))
                .transpose()
                .map_err(|_| ())?
        } else {
            None
        };
        let (base, prefix) = target.as_ref().map_or((ctx.worktree().root(), ""), |p| {
            (p.real_path.as_path(), p.path.as_str())
        });
        let mut walk = Walk {
            ctx,
            glob,
            list,
            cancel,
            found: Vec::new(),
            remaining: MAX_VISITED,
            truncated: false,
        };
        walk.visit(base, prefix).await?;
        walk.found
            .sort_by(|left, right| left.encode_utf16().cmp(right.encode_utf16()));
        let truncated = walk.found.len() > MAX_PATHS || walk.truncated;
        walk.found.truncate(MAX_PATHS);
        let mut result = json!({"ok":true,"paths":walk.found,"truncated":truncated});
        if truncated {
            result["notice"] = json!("Output truncated after 200 paths or 50000 visited entries.");
        }
        Ok::<_, ()>(result)
    }
    .await;
    result.unwrap_or_else(|()| json!({"ok":false,"error":if cancel.is_cancelled() {"aborted"} else if list {"list failed"} else {"glob failed"}}))
}

struct Walk<'a, 'ctx> {
    ctx: &'a ToolContext<'ctx>,
    glob: GlobMatcher,
    list: bool,
    cancel: &'a CancellationToken,
    found: Vec<String>,
    remaining: usize,
    truncated: bool,
}

// Charge every enumerated entry, including ignored paths and nonmatches. One
// lookahead distinguishes an exact fit from truncation without buffering it.
async fn bounded_entries<T>(
    mut entries: impl Iterator<Item = std::io::Result<T>>,
    remaining: &mut usize,
    cancel: &CancellationToken,
) -> Result<(Vec<T>, bool), ()> {
    let mut batch = Vec::new();
    loop {
        if batch.len() % 256 == 0 {
            tokio::task::yield_now().await;
        }
        if cancel.is_cancelled() {
            return Err(());
        }
        let Some(entry) = entries.next() else {
            return Ok((batch, false));
        };
        if *remaining == 0 {
            return Ok((batch, true));
        }
        *remaining -= 1;
        batch.push(entry.map_err(|_| ())?);
    }
}

impl Walk<'_, '_> {
    async fn visit(&mut self, base: &Path, prefix: &str) -> Result<(), ()> {
        if self.cancel.is_cancelled() {
            return Err(());
        }
        let (mut entries, truncated) = bounded_entries(
            fs::read_dir(base).map_err(|_| ())?,
            &mut self.remaining,
            self.cancel,
        )
        .await?;
        self.truncated |= truncated;
        entries.sort_by_cached_key(|entry| {
            let name = entry.file_name().to_string_lossy().into_owned();
            (name.to_lowercase(), name)
        });
        for (index, entry) in entries.into_iter().enumerate() {
            if index % 256 == 0 {
                tokio::task::yield_now().await;
            }
            if self.cancel.is_cancelled() {
                return Err(());
            }
            let name = entry.file_name();
            let Some(name) = name.to_str() else { continue };
            let relative = if prefix.is_empty() {
                name.to_owned()
            } else {
                format!("{prefix}/{name}")
            };
            let Ok(safe) = self.ctx.resolve(&relative) else {
                continue;
            };
            if self.glob.is_match(&relative) {
                self.found.push(relative.clone());
            }
            if !self.list
                && entry.file_type().map_err(|_| ())?.is_dir()
                && !self.ctx.policy().is_ignored(&format!("{relative}/"))
                && !self.ctx.policy().is_ignored(&format!("{}/", safe.path))
            {
                if self.remaining == 0 && self.truncated {
                    continue;
                }
                Box::pin(self.visit(&safe.real_path, &relative)).await?;
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;

    #[tokio::test]
    async fn direct_sandbox_search_bounds_directory_enumeration() {
        let calls = Cell::new(0);
        let entries = std::iter::repeat_with(|| {
            let count = calls.get() + 1;
            calls.set(count);
            assert!(count <= 4, "read past the budget and one lookahead");
            Ok(count)
        });
        let mut remaining = 3;
        let (batch, truncated) =
            bounded_entries(entries, &mut remaining, &CancellationToken::new())
                .await
                .unwrap();
        assert_eq!(batch, [1, 2, 3]);
        assert!(truncated);
        assert_eq!(remaining, 0);
        assert_eq!(calls.get(), 4);
    }

    #[tokio::test]
    async fn direct_sandbox_search_checks_cancellation_during_enumeration() {
        let cancel = CancellationToken::new();
        let mut remaining = 10;
        let entries = (0..10).map(|i| {
            assert!(i < 2, "read another entry after cancellation");
            if i == 1 {
                cancel.cancel();
            }
            Ok(i)
        });
        assert!(
            bounded_entries(entries, &mut remaining, &cancel)
                .await
                .is_err()
        );
        assert_eq!(remaining, 8);
    }
}
