use std::{
    collections::{BTreeMap, BTreeSet},
    path::Path,
};

use revu_core::{
    rules::{coderabbit::rule_id, config::RepoConfigSource},
    types::Learning,
};

use super::{
    ConfigChange, Result,
    inventory::{Inventory, Node, Rule, coderabbit, rel},
};
use crate::{memory::learnings::parse_strict_learning_text, rules::config::PathGlob};

pub(super) fn rewrite(
    text: &str,
    inventory: &Inventory,
    configs: &[ConfigChange],
    scope: &Path,
    diagnostics: &mut BTreeSet<String>,
) -> Result<String> {
    let accepted = configs
        .iter()
        .map(|config| rel(&inventory.root, &config.source))
        .collect::<Result<BTreeSet<_>>>()?;
    // Read in YAML order, not the shared store's sorted presentation order.
    let rows = parse_strict_learning_text(text)?;
    let mut rewrites = BTreeMap::new();
    for (index, row) in rows.iter().enumerate() {
        let Some(old) = row
            .rule_id
            .as_deref()
            .filter(|id| id.starts_with("coderabbit:"))
        else {
            continue;
        };
        match prove(row, old, inventory, &accepted, scope)? {
            Ok(rule) => {
                let id = rule_id(RepoConfigSource::Yaml, &rule.path, &rule.instructions);
                let mut aliases = Vec::new();
                for alias in row
                    .aliases
                    .iter()
                    .flatten()
                    .map(String::as_str)
                    .chain([old])
                {
                    if alias != id && !aliases.contains(&alias) {
                        aliases.push(alias);
                    }
                }
                rewrites.insert(index, (id, aliases));
            }
            Err(reason) => {
                diagnostics.insert(format!("{}: {reason} for {old}", row.id));
            }
        }
    }
    if rewrites.is_empty() {
        return Ok(text.to_owned());
    }
    let mut output = String::new();
    let mut index = 0;
    let mut current = Vec::new();
    let mut started = false;
    for line in text.split_terminator('\n') {
        if line.starts_with("- ") {
            if started {
                write_row(&mut output, &current, rewrites.get(&index))?;
                current.clear();
                index += 1;
            }
            started = true;
        }
        if started {
            current.push(line.trim_end_matches('\r'));
        } else {
            output.push_str(line);
            output.push('\n');
        }
    }
    if started {
        write_row(&mut output, &current, rewrites.get(&index))?;
    }
    let unsupported = || super::error("unsupported learning snapshot layout; migration refused");
    if !started || index + 1 != rows.len() {
        return Err(unsupported());
    }
    let actual = parse_strict_learning_text(&output)?;
    let mut expected = rows.to_owned();
    for (index, (id, aliases)) in rewrites {
        expected[index].rule_id = Some(id);
        expected[index].aliases = Some(aliases.into_iter().map(str::to_owned).collect());
    }
    if actual != expected {
        return Err(unsupported());
    }
    Ok(output)
}

fn prove<'a>(
    row: &Learning,
    old: &str,
    inventory: &'a Inventory,
    accepted: &BTreeSet<&str>,
    scope: &Path,
) -> Result<std::result::Result<&'a Rule, &'static str>> {
    let first_glob = row.pattern.find(['*', '!', '?', '[', '{']);
    let occurrence =
        |rule: &&Rule| rule_id(RepoConfigSource::Coderabbit, &rule.path, &rule.instructions) == old;
    let source_dir = |source: &str| {
        inventory
            .root
            .join(Path::new(source).parent().unwrap_or(Path::new("")))
    };
    let hits = |source: &str, rule: &Rule, file: &str| {
        let source = Path::new(source).parent().unwrap_or(Path::new(""));
        Path::new(file)
            .strip_prefix(source)
            .ok()
            .and_then(Path::to_str)
            .is_some_and(|path| rule.matcher.matches(path))
    };
    if first_glob.is_none() {
        if !inventory.witnesses.contains(&row.pattern) {
            return Ok(Err("no witness"));
        }
        let Some(source) = inventory
            .selected(&row.pattern)?
            .filter(|path| coderabbit(path))
        else {
            return Ok(Err("resolver mismatch"));
        };
        if !source_dir(&source).starts_with(scope) {
            return Ok(Err("out-of-scope"));
        }
        if !accepted.contains(source.as_str()) {
            return Ok(Err("declined source"));
        }
        let node = &inventory.nodes[&source];
        if node.error.is_some() {
            return Ok(Err("malformed/unreadable"));
        }
        let mut entries = node.rules.iter().filter(occurrence);
        let Some(rule) = entries.next().filter(|_| entries.next().is_none()) else {
            return Ok(Err("shadowed/duplicate"));
        };
        return Ok(if hits(&source, rule, &row.pattern) {
            Ok(rule)
        } else {
            Err("resolver mismatch")
        });
    }
    let candidates = inventory
        .nodes
        .iter()
        .filter(|(name, node)| coderabbit(name) && node.present)
        .collect::<Vec<(&String, &Node)>>();
    let occurrences = candidates
        .iter()
        .flat_map(|(source, node)| {
            node.rules
                .iter()
                .filter(occurrence)
                .map(move |rule| (source.as_str(), rule))
        })
        .collect::<Vec<_>>();
    if occurrences
        .iter()
        .any(|(source, _)| !source_dir(source).starts_with(scope))
    {
        return Ok(Err("out-of-scope"));
    }
    let Some(&(source, rule)) = occurrences
        .iter()
        .find(|(source, _)| accepted.contains(source))
    else {
        return Ok(Err(if occurrences.is_empty() {
            "no witness"
        } else {
            "declined source"
        }));
    };
    if candidates.iter().any(|(_, node)| node.error.is_some()) {
        return Ok(Err("malformed/unreadable"));
    }
    if occurrences.len() != 1 {
        return Ok(Err("shadowed/duplicate"));
    }
    let Ok(pattern) = PathGlob::new(&row.pattern) else {
        return Ok(Err("unsafe pattern"));
    };
    let mut matching = false;
    let mut selected = false;
    for file in inventory
        .witnesses
        .iter()
        .filter(|file| pattern.matches(file) && hits(source, rule, file))
    {
        matching = true;
        if inventory.selected(file)?.as_deref() == Some(source) {
            selected = true;
        }
    }
    if matching && !selected {
        return Ok(Err("resolver mismatch"));
    }
    let first = first_glob.expect("glob position");
    let prefix = row.pattern[..first]
        .rfind('/')
        .map_or("", |end| &row.pattern[..=end]);
    let source_parent = Path::new(source).parent().unwrap_or(Path::new(""));
    if first == 0
        || !revu_core::path::is_repo_relative_path(&row.pattern)
        || !Path::new(prefix).starts_with(source_parent)
    {
        return Ok(Err("unsafe pattern"));
    }
    Ok(if selected {
        Ok(rule)
    } else {
        Err("no witness")
    })
}

fn write_row(out: &mut String, lines: &[&str], change: Option<&(String, Vec<&str>)>) -> Result<()> {
    let Some((id, aliases)) = change else {
        for line in lines {
            out.push_str(line);
            out.push('\n');
        }
        return Ok(());
    };
    let mut found = false;
    let mut wrote_aliases = false;
    let mut skip_aliases = false;
    for line in lines {
        if skip_aliases && (line.starts_with("    ") || line.trim().is_empty()) {
            continue;
        }
        skip_aliases = false;
        if line.starts_with("  aliases:") {
            write_aliases(out, aliases);
            wrote_aliases = true;
            skip_aliases = true;
        } else if let Some(value) = line.strip_prefix("  rule_id:") {
            if value.trim().is_empty() || value.trim().starts_with(['|', '>']) {
                return Err(super::error("unsupported learning rule identifier layout"));
            }
            out.push_str("  rule_id: ");
            out.push_str(&scalar(id));
            out.push('\n');
            found = true;
        } else {
            out.push_str(line);
            out.push('\n');
        }
    }
    if !found {
        return Err(super::error("unsupported learning rule identifier layout"));
    }
    if !wrote_aliases {
        write_aliases(out, aliases)
    }
    Ok(())
}

fn write_aliases(out: &mut String, aliases: &[&str]) {
    out.push_str("  aliases:\n");
    for alias in aliases {
        out.push_str("    - ");
        out.push_str(&scalar(alias));
        out.push('\n');
    }
}

fn scalar(value: &str) -> String {
    if value.chars().any(char::is_control)
        || value.trim() != value
        || value.contains(": ")
        || value.contains(" #")
        || value.ends_with(':')
        || !value.starts_with(|ch: char| ch.is_alphanumeric())
    {
        return serde_json::to_string(value).expect("serializable scalar");
    }
    value.to_owned()
}
