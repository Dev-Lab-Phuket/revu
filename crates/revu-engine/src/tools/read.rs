use std::{
    fs::{File, OpenOptions},
    io::{BufRead, BufReader, Read},
    path::Path,
};

use revu_core::input::declarations::{DeclarationParse, parse_declarations};
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;

use super::policy::ToolContext;

pub const MAX_LINES: u64 = 400;
const MAX_BYTES: usize = 256 * 1024;
const MAX_LINE_UNITS: usize = 2_000;
const NOTICE: &str = "Output truncated at 400 lines, 256 KiB, or 2,000 characters per line.";

pub(crate) fn open_regular(path: &Path) -> std::io::Result<File> {
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    if !path.symlink_metadata()?.is_file() {
        return Err(std::io::ErrorKind::InvalidInput.into());
    }
    let file = options.open(path)?;
    if !file.metadata()?.is_file() {
        return Err(std::io::ErrorKind::InvalidInput.into());
    }
    Ok(file)
}

pub fn run(
    input: &Value,
    context: &ToolContext<'_>,
    cancel: &CancellationToken,
    signatures: bool,
) -> Value {
    run_with_open(input, context, cancel, signatures, open_regular)
}

pub fn run_with_open(
    input: &Value,
    context: &ToolContext<'_>,
    cancel: &CancellationToken,
    signatures: bool,
    open: impl FnOnce(&Path) -> std::io::Result<File>,
) -> Value {
    let result = (|| {
        if cancel.is_cancelled() {
            return Err("aborted");
        }
        let path = context
            .resolve(input["path"].as_str().ok_or("invalid input")?)
            .map_err(|_| "read failed")?;
        let file = open(&path.real_path).map_err(|_| "read failed")?;
        if signatures {
            return read_signatures(file, &path.path, cancel);
        }
        read_lines(
            BufReader::new(file),
            &path.path,
            super::dispatch::positive_line(&input["start_line"]),
            super::dispatch::positive_line(&input["end_line"]),
            cancel,
        )
    })();
    result.unwrap_or_else(
        |error| json!({"ok":false,"error":if cancel.is_cancelled() {"aborted"} else {error}}),
    )
}

fn read_signatures(
    file: File,
    path: &str,
    cancel: &CancellationToken,
) -> Result<Value, &'static str> {
    let mut bytes = Vec::new();
    file.take(MAX_BYTES as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "read failed")?;
    if cancel.is_cancelled() {
        return Err("aborted");
    }
    if bytes.len() > MAX_BYTES {
        return Err("file exceeds signature read limit");
    }
    let (status, mut declarations) =
        match parse_declarations(path, &String::from_utf8_lossy(&bytes)) {
            DeclarationParse::Ok { declarations } => ("ok", declarations),
            DeclarationParse::NoDeclarations => ("no-declarations", vec![]),
            DeclarationParse::Unsupported => ("unsupported", vec![]),
        };
    let truncated = declarations.len() > MAX_LINES as usize;
    declarations.truncate(MAX_LINES as usize);
    let mut output = json!({"ok":true,"path":path,"status":status,"declarations":declarations,"truncated":truncated});
    if truncated {
        output["notice"] = json!("Output truncated after 400 declarations.");
    }
    Ok(output)
}

fn read_lines(
    mut reader: impl BufRead,
    path: &str,
    start: Option<u64>,
    end: Option<u64>,
    cancel: &CancellationToken,
) -> Result<Value, &'static str> {
    let first = start.unwrap_or(1);
    let cap = first + MAX_LINES - 1;
    let stop = end.unwrap_or(cap).min(cap);
    let bounded = end.is_some_and(|end| end <= cap);
    let mut line = 1;
    let mut truncated = false;
    let mut output = String::new();
    let mut collected = 0;
    let mut output_bytes = 0;
    let mut current = Vec::new();
    // Four UTF-8 bytes per character suffices to retain every eligible prefix.
    const PREFIX: usize = 4 * (MAX_LINE_UNITS + 1);
    loop {
        if cancel.is_cancelled() {
            return Err("aborted");
        }
        let chunk = reader.fill_buf().map_err(|_| "read failed")?;
        if line > stop {
            truncated |= !bounded && !chunk.is_empty();
            break;
        }
        let newline = chunk.iter().position(|&byte| byte == b'\n');
        let count = newline.unwrap_or(chunk.len());
        if line >= first {
            let keep = count.min(PREFIX - current.len());
            current.extend_from_slice(&chunk[..keep]);
        }
        let eof = chunk.is_empty();
        reader.consume(count + usize::from(newline.is_some()));
        if (eof || newline.is_some()) && line >= first && (!current.is_empty() || !eof) {
            let separator = usize::from(collected > 0);
            let text = String::from_utf8_lossy(&current);
            let (mut units, mut bytes, mut end) = (0, 0, 0);
            let mut byte_cap = false;
            for c in text.chars() {
                let length = c.len_utf16();
                if units + length > MAX_LINE_UNITS {
                    truncated = true;
                    break;
                }
                // JS counts supplementary code points as two separately encoded UTF-16 units.
                let weight = if length == 2 { 6 } else { c.len_utf8() };
                if bytes + weight + separator + output_bytes > MAX_BYTES {
                    byte_cap = true;
                    truncated = true;
                    break;
                }
                units += length;
                bytes += weight;
                end += c.len_utf8();
            }
            if separator > 0 {
                output.push('\n');
            }
            let prefix = &text[..end];
            output_bytes += separator + bytes - usize::from(prefix.ends_with('\r'));
            output.push_str(prefix.strip_suffix('\r').unwrap_or(prefix));
            current.clear();
            collected += 1;
            if byte_cap {
                break;
            }
        }
        if eof {
            break;
        }
        if newline.is_some() {
            line += 1;
            if bounded && line > stop {
                break;
            }
        }
    }
    if collected == 0 && start.is_some() {
        return Err("range starts beyond end of file");
    }
    let end = if collected == 0 {
        0
    } else {
        first + collected - 1
    };
    let mut result = json!({"ok":true,"path":path,"start_line":first,"end_line":end,"content":output,"truncated":truncated});
    if truncated {
        result["notice"] = json!(NOTICE);
    }
    Ok(result)
}
