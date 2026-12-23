//! Preview and publish repository-scoped mappings from the host QMD index.
use std::{collections::BTreeSet, env, ffi::OsStr, fmt::Write as _, io, path::PathBuf};

use clap::{ArgMatches, Args, Subcommand};
use revu_core::config::{MAX_QMD_COLLECTIONS, parse_config};
use revu_engine::context::qmd::{QmdCollections, discover_collections};
use toml_edit::{Array, DocumentMut, Item, Table, TableLike, value};

use super::{
    Outcome,
    config_file::ConfigFile,
    flag,
    init::{confirm, host_config_path},
};

#[derive(Args)]
#[command(about = "manage repository QMD collection mappings")]
pub(super) struct Qmd {
    #[command(subcommand)]
    command: Option<QmdCommand>,
}

#[derive(Subcommand)]
enum QmdCommand {
    #[command(about = "sync host config mappings from QMD collection folders")]
    Sync {
        #[arg(long, help = "write the previewed changes without asking")]
        yes: bool,
    },
}

pub(super) fn dispatch(names: &[&str], args: &ArgMatches) -> Option<Outcome> {
    (names == ["qmd", "sync"]).then(|| run(args).unwrap_or_else(Outcome::error))
}

fn run(args: &ArgMatches) -> Result<Outcome, String> {
    let cwd = env::current_dir().map_err(|error| error.to_string())?;
    let home = env::var_os("HOME").map(PathBuf::from);
    let (_, path) = host_config_path(args, home.as_deref(), &cwd);
    let missing = || {
        format!(
            "config {} does not exist; run revu init first",
            path.display()
        )
    };
    let config = ConfigFile::open(&path, false).map_err(|error| {
        if error.kind() == io::ErrorKind::NotFound {
            missing()
        } else {
            error.to_string()
        }
    })?;
    let snapshot = config.snapshot().map_err(|error| error.to_string())?;
    if !snapshot.exists() {
        return Err(missing());
    }
    let text = snapshot.text().map_err(|_| "config is not UTF-8")?;
    let validate =
        |text| parse_config(text, home.as_deref(), &cwd).map_err(|error| error.to_string());
    validate(text)?;
    let mut document = text
        .parse::<DocumentMut>()
        .map_err(|error| error.to_string())?;
    let mut notes = Vec::new();
    let inventory = discover_collections(OsStr::new("qmd"), &env::vars_os().collect(), |note| {
        notes.push(note)
    })?;
    let original = render(&document, text);
    let diff = update(&mut document, &inventory, &mut notes);
    for note in notes {
        eprintln!("{note}");
    }
    if diff.is_empty() {
        return Ok(Outcome::stdout("QMD collections are up to date.\n", 0));
    }
    if original != text {
        return Err(
            "cannot preserve this TOML layout; update [context.qmd_collections] manually".into(),
        );
    }
    let next = render(&document, text);
    validate(&next)?;
    if confirm(
        diff.trim_end(),
        "write QMD collection mappings? [y/N] ",
        flag(args, "yes"),
    )
    .map_err(|error| error.to_string())?
    {
        config.lock().map_err(|error| error.to_string())?;
        config
            .replace_locked(
                &snapshot,
                &next,
                || {},
                "config changed; QMD mappings not written",
            )
            .map_err(|error| error.to_string())?;
    }
    Ok(Outcome::default())
}

fn render(document: &DocumentMut, original: &str) -> String {
    let mut next = document.to_string();
    if !original.is_empty() && !original.ends_with('\n') && next.ends_with('\n') {
        next.pop();
    }
    if original.contains("\r\n") && !original.replace("\r\n", "").contains('\n') {
        next = next.replace("\r\n", "\n").replace('\n', "\r\n");
    }
    next
}

fn table<'a>(parent: &'a mut dyn TableLike, key: &str) -> &'a mut dyn TableLike {
    let mut new = Table::new();
    new.set_dotted(parent.is_dotted());
    parent
        .entry(key)
        .or_insert(Item::Table(new))
        .as_table_like_mut()
        .expect("validated table")
}

fn update(
    document: &mut DocumentMut,
    inventory: &QmdCollections,
    notes: &mut Vec<String>,
) -> String {
    let context = table(document.as_table_mut(), "context");
    let mut diff = String::new();
    match context.get("qmd") {
        None => {
            context.insert("qmd", value(true));
            diff.push_str(" [context]\n+qmd = true\n");
        }
        Some(qmd) if qmd.as_bool() == Some(false) => {
            notes.push("QMD is still switched off (qmd = false).".into())
        }
        _ => {}
    }
    if !context.contains_key("qmd_collections") && inventory.by_repo.is_empty() {
        return diff;
    }
    let mappings = table(context, "qmd_collections");
    let repos = mappings
        .iter()
        .map(|(repo, _)| repo)
        .chain(inventory.by_repo.keys().map(String::as_str))
        .map(str::to_owned)
        .collect::<BTreeSet<_>>();
    let mut mapping_diff = String::new();
    for repo in repos {
        let old = mappings
            .get(&repo)
            .map(|item| item.as_array().expect("validated array"));
        let old_names: Vec<_> = old
            .into_iter()
            .flatten()
            .map(|v| v.as_str().expect("validated text"))
            .collect();
        let mut next: Vec<_> = old_names
            .iter()
            .copied()
            .filter(|name| inventory.names.contains(*name))
            .collect();
        let kept = next.len();
        for (detected_repo, names) in &inventory.by_repo {
            if detected_repo != &repo {
                for name in names.iter().filter(|name| next.contains(&name.as_str())) {
                    notes.push(format!("Kept QMD collection {name:?} for {repo}, but its folder belongs to {detected_repo}. Remove it from the config if that is not intended."));
                }
            }
        }
        for name in inventory
            .by_repo
            .get(&repo)
            .into_iter()
            .flatten()
            .map(String::as_str)
        {
            if !next.contains(&name) {
                if next.len() == MAX_QMD_COLLECTIONS {
                    notes.push(format!("Skipped QMD collection {name:?} for {repo}: limit of {MAX_QMD_COLLECTIONS} collections"));
                } else {
                    next.push(name);
                }
            }
        }
        if next == old_names {
            continue;
        }
        if !old_names.is_empty() {
            let _ = writeln!(mapping_diff, "-{repo:?} = {old_names:?}");
        }
        if !next.is_empty() {
            let _ = writeln!(mapping_diff, "+{repo:?} = {next:?}");
        }
        if next.is_empty() {
            mappings.remove(&repo);
        } else {
            let mut array = old.cloned().unwrap_or_else(Array::new);
            for (index, name) in old_names.into_iter().enumerate().rev() {
                if !inventory.names.contains(name) {
                    array.remove(index);
                }
            }
            for name in &next[kept..] {
                array.push(*name);
            }
            if let Some(item) = mappings.get_mut(&repo) {
                *item = value(array);
            } else {
                mappings.insert(&repo, value(array));
            }
        }
    }
    if !mapping_diff.is_empty() {
        diff.push_str(" [context.qmd_collections]\n");
        diff.push_str(&mapping_diff);
    }
    diff
}
