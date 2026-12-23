use super::{capture, host_command, host_index_exists};
use crate::{
    cli::local_repo::qmd_repo_identity,
    input::git::{Git, git_options},
};
use revu_core::{child_env::ChildEnv, config::valid_qmd_collection};
use std::{
    collections::{BTreeMap, BTreeSet},
    ffi::OsStr,
    io,
    path::Path,
    time::Duration,
};

pub struct QmdCollections {
    pub names: BTreeSet<String>,
    pub by_repo: BTreeMap<String, Vec<String>>,
}

/// Read the host inventory without running a search, adding collections, or indexing.
pub fn discover_collections(
    executable: &OsStr,
    env: &ChildEnv,
    mut warn: impl FnMut(String),
) -> Result<QmdCollections, String> {
    if !host_index_exists(env) {
        return Err("QMD host index is missing".into());
    }
    let list = collection_command(executable, env, &["list"])?;
    let names = collection_names(&list)?;
    let mut by_repo = BTreeMap::<_, Vec<_>>::new();
    let git = Git::new(env);
    for name in &names {
        let reason = if !valid_qmd_collection(name) {
            "invalid Revu collection name"
        } else {
            let show = collection_command(executable, env, &["show", name])?;
            let folder = collection_folder(&show, name)
                .ok_or_else(|| format!("unrecognized QMD collection show output for {name}"))?;
            if !folder.is_dir() {
                "collection folder is missing or not a directory"
            } else if let Some(repo) = qmd_repo_identity(&git, folder, git_options(16_384)) {
                by_repo.entry(repo).or_default().push(name.clone());
                continue;
            } else {
                "folder is not in a Git repository with exactly one GitHub origin"
            }
        };
        warn(format!("Skipped QMD collection {name:?}: {reason}"));
    }
    Ok(QmdCollections { names, by_repo })
}

fn collection_command(executable: &OsStr, env: &ChildEnv, args: &[&str]) -> Result<String, String> {
    let label = format!("QMD collection {}", args.join(" "));
    let (status, bytes, truncated) = capture(
        host_command(executable, env).arg("collection").args(args),
        Duration::from_secs(10),
        1024 * 1024,
        None,
    )
    .map_err(|error| match error.kind() {
        io::ErrorKind::NotFound => "QMD executable not found on PATH".to_owned(),
        io::ErrorKind::TimedOut => format!("{label} timed out"),
        _ => format!("could not run {label}: {error}"),
    })?;
    if truncated {
        return Err(format!("{label} output was truncated"));
    }
    if !status.success() {
        return Err(format!("{label} failed ({status})"));
    }
    String::from_utf8(bytes).map_err(|_| format!("{label} output is not UTF-8"))
}

fn collection_names(text: &str) -> Result<BTreeSet<String>, String> {
    let malformed = || "unrecognized or incomplete QMD collection list output".to_owned();
    let mut lines = text.lines().filter(|line| !line.trim().is_empty());
    let header = lines.next().ok_or_else(malformed)?;
    if header == "No collections found. Run 'qmd collection add .' to create one."
        && lines.next().is_none()
    {
        return Err("QMD has no collections".into());
    }
    // The count detects a partial listing even if it ends at a whole row.
    let count: usize = header
        .strip_prefix("Collections (")
        .and_then(|line| line.strip_suffix("):"))
        .and_then(|count| count.parse().ok())
        .ok_or_else(malformed)?;
    let mut names = BTreeSet::new();
    for line in lines {
        if !names.is_empty()
            && ["  Pattern:", "  Ignore:", "  Files:", "  Updated:"]
                .iter()
                .any(|prefix| line.starts_with(prefix))
        {
            continue;
        }
        let row = line.strip_suffix(" [excluded]").unwrap_or(line);
        let (name, uri) = row.rsplit_once(" (qmd://").ok_or_else(malformed)?;
        if name.is_empty() || uri.strip_suffix("/)") != Some(name) || !names.insert(name.to_owned())
        {
            return Err(malformed());
        }
    }
    if count != names.len() {
        return Err(malformed());
    }
    if names.is_empty() {
        return Err("QMD has no collections".into());
    }
    Ok(names)
}

fn collection_folder<'a>(text: &'a str, name: &str) -> Option<&'a Path> {
    let mut folder = None;
    for line in text.lines().filter(|line| !line.trim().is_empty()) {
        if let Some(path) = line.strip_prefix("  Path:") {
            let path = path.trim_start_matches(' ');
            if folder.is_some()
                || path.chars().any(char::is_control)
                || !Path::new(path).is_absolute()
            {
                return None;
            }
            folder = Some(Path::new(path));
        } else if line.strip_prefix("Collection: ") != Some(name)
            && !["  Pattern:", "  Include:", "  Update:", "  Contexts:"]
                .iter()
                .any(|prefix| line.starts_with(prefix))
        {
            return None;
        }
    }
    folder
}
