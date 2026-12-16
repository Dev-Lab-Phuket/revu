use std::{
    collections::{BTreeMap, BTreeSet},
    fs, io,
    path::{Path, PathBuf},
};

use revu_core::{
    path::is_repo_relative_path,
    rules::config::{REPO_CONFIG_FILES, resolve_repo_config},
};
use serde::Serialize;

use super::{ConfigChange, Manifest, ReadEntry, Result, SCHEMA, error, git, hash, json, relative};
use crate::{
    input::git::git_options,
    rules::{
        config::{PathGlob, parse_yaml},
        repo_write::ConfigRevision,
    },
};

pub(super) struct Inventory {
    pub(super) root: PathBuf,
    pub(super) nodes: BTreeMap<String, Node>,
    pub(super) witnesses: BTreeSet<String>,
    pub(super) tracked: BTreeSet<String>,
    hashes: BTreeMap<String, Option<String>>,
    boundaries: Vec<String>,
}

#[derive(Default)]
pub(super) struct Node {
    pub(super) text: Option<String>,
    pub(super) present: bool,
    pub(super) error: Option<&'static str>,
    pub(super) rules: Vec<Rule>,
}

pub(super) struct Rule {
    pub(super) path: String,
    pub(super) instructions: String,
    pub(super) matcher: PathGlob,
}

impl Inventory {
    pub(super) fn collect(root: &Path) -> Result<Self> {
        let mut directories = vec![root.to_owned()];
        let mut boundaries = Vec::new();
        let mut nested_roots = BTreeSet::new();
        let mut nodes = BTreeMap::new();
        let mut index = 0;
        while let Some(dir) = directories.get(index).cloned() {
            index += 1;
            if index > 100_000 {
                return Err(error("repository inventory exceeds migration limit"));
            }
            for entry in fs::read_dir(&dir)? {
                let entry = entry?;
                if matches!(entry.file_name().to_str(), Some(".git" | ".revu"))
                    || !entry.file_type()?.is_dir()
                {
                    continue;
                }
                let path = entry.path();
                let marker = path.join(".git");
                let boundary = metadata(&marker)?;
                let kind = match boundary.as_ref() {
                    Some(node) if node.is_dir() => "directory",
                    Some(node) if node.is_symlink() => "symlink",
                    Some(node) if node.is_file() => "file",
                    _ => "absent",
                };
                boundaries.push(format!("{}:{kind}", rel(root, &marker)?));
                if boundary.is_none() {
                    directories.push(path);
                } else {
                    nested_roots.insert(path);
                }
            }
            for name in REPO_CONFIG_FILES {
                let path = dir.join(name);
                let node = read_node(&path, name.starts_with(".coderabbit."))?;
                nodes.insert(rel(root, &path)?.to_owned(), node);
            }
        }
        boundaries.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
        let mut hashes: BTreeMap<_, _> = nodes
            .iter()
            .map(|(path, node)| (path.clone(), node.text.as_deref().map(hash)))
            .collect();
        let tracked_output = git()
            .text(root, &["ls-files", "-z"], git_options(16 * 1024 * 1024))
            .map_err(|_| error("unable to inventory tracked files"))?
            .ok_or_else(|| error("unable to inventory tracked files"))?;
        let mut witnesses = BTreeSet::new();
        let mut tracked = BTreeSet::new();
        for path in tracked_output
            .split('\0')
            .filter(|path| is_repo_relative_path(path) && !artifact(path))
        {
            let absolute = root.join(path);
            let safe = !absolute.ancestors().any(|path| nested_roots.contains(path))
                && super::receipt::safe_ancestors(&absolute).is_ok()
                && metadata(&absolute)?.is_some_and(|m| m.is_file());
            let content_hash = if safe { read_hash(&absolute) } else { None };
            if content_hash.is_some() {
                witnesses.insert(path.to_owned());
            }
            hashes.insert(path.to_owned(), content_hash);
            tracked.insert(path.to_owned());
        }
        Ok(Self {
            root: root.to_owned(),
            nodes,
            witnesses,
            tracked,
            hashes,
            boundaries,
        })
    }

    pub(super) fn diagnostics(&self) -> impl Iterator<Item = String> + '_ {
        self.nodes
            .iter()
            .filter_map(|(path, node)| node.error.map(|error| format!("{path}: {error}")))
    }

    pub(super) fn selected(&self, file: &str) -> io::Result<Option<String>> {
        Ok(resolve_repo_config(file, |path| {
            Ok(self
                .nodes
                .get(path)
                .filter(|n| n.present)
                .map(|n| n.text.clone().unwrap_or_default()))
        })?
        .map(|cfg| cfg.path))
    }

    pub(super) fn changes(&self, scope: &Path) -> Result<Vec<ConfigChange>> {
        let mut changes = Vec::new();
        for (path, node) in &self.nodes {
            if !coderabbit(path) || node.error.is_some() {
                continue;
            }
            let Some(text) = node.text.as_deref().filter(|text| !text.is_empty()) else {
                continue;
            };
            let source = self.root.join(path);
            let dir = source.parent().expect("configuration parent");
            if !dir.starts_with(scope)
                || self
                    .selected(rel(&self.root, &dir.join(".revu-migrate"))?)?
                    .as_deref()
                    != Some(path)
            {
                continue;
            }
            let Some(after) = render(text)? else { continue };
            changes.push(ConfigChange {
                source: source.clone(),
                source_hash: hash(text),
                destination: dir.join(".revu.yaml"),
                before_hash: (),
                after_hash: hash(&after),
                after_text: after,
                completed: false,
            });
        }
        let collator = icu_collator::Collator::try_new(Default::default(), Default::default())
            .expect("compiled root collation");
        changes.sort_by(|a, b| {
            collator.compare(
                &a.destination.to_string_lossy(),
                &b.destination.to_string_lossy(),
            )
        });
        Ok(changes)
    }

    pub(super) fn normalize(&mut self, plan: &Manifest) -> Result<()> {
        for config in &plan.configs {
            let path = rel(&self.root, &config.destination)?;
            if let Some(node) = self.nodes.get_mut(path) {
                *node = Node::default()
            }
            if let Some(hash) = self.hashes.get_mut(path) {
                *hash = None
            }
        }
        if let Some(path) = relative(&self.root, &plan.learning_store.path)
            && let Some(hash) = self.hashes.get_mut(path)
        {
            *hash = plan.learning_store.before_hash.clone();
        }
        Ok(())
    }

    pub(super) fn identity(&self) -> Result<(Vec<ReadEntry>, String)> {
        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct Topology<'a> {
            path: &'a str,
            present: bool,
            readable: bool,
            error: Option<&'static str>,
            revu_present: bool,
        }
        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct Identity<'a, 'b> {
            read_set: &'a [ReadEntry],
            topology: Vec<Topology<'b>>,
            boundaries: &'a [String],
        }

        let compare = icu_collator::Collator::try_new(Default::default(), Default::default())
            .expect("compiled root collation");
        let mut read_set: Vec<_> = self
            .hashes
            .iter()
            .map(|(path, hash)| ReadEntry {
                path: path.clone(),
                hash: hash.clone(),
            })
            .collect();
        read_set.sort_by(|a, b| compare.compare(&a.path, &b.path));
        let mut topology = self
            .nodes
            .iter()
            .map(|(path, node)| {
                let parent = Path::new(path).parent().expect("configuration parent");
                let revu_present = if coderabbit(path) {
                    [".revu.yaml", ".revu.yml"].iter().any(|alias| {
                        parent
                            .join(alias)
                            .to_str()
                            .and_then(|name| self.nodes.get(name))
                            .is_some_and(|node| node.present)
                    })
                } else {
                    node.present
                };
                Topology {
                    path,
                    present: node.present,
                    readable: node.text.is_some(),
                    error: node.error,
                    revu_present,
                }
            })
            .collect::<Vec<_>>();
        topology.sort_by(|a, b| compare.compare(a.path, b.path));
        let digest = hash(&json(&Identity {
            read_set: &read_set,
            topology,
            boundaries: &self.boundaries,
        })?);
        Ok((read_set, digest))
    }
}

fn artifact(path: &str) -> bool {
    path == ".revu"
        || path.starts_with(".revu/")
        || Path::new(path)
            .file_name()
            .and_then(|name| name.to_str())
            .is_some_and(|name| name.starts_with(".revu-migrate-") && name.ends_with(".tmp"))
}

fn read_hash(path: &Path) -> Option<String> {
    // Bound paths from the index too, rather than reading arbitrarily large blobs into memory.
    let file = crate::tools::path::open_absolute_nofollow(path).ok()?;
    if !file.metadata().ok()?.is_file() {
        return None;
    }
    use std::io::Read;
    const MAX: u64 = 32 * 1024 * 1024;
    let mut bytes = Vec::new();
    file.take(MAX + 1).read_to_end(&mut bytes).ok()?;
    (bytes.len() as u64 <= MAX).then(|| hash(&String::from_utf8_lossy(&bytes)))
}

fn read_node(path: &Path, is_coderabbit: bool) -> Result<Node> {
    let Some(meta) = metadata(path)? else {
        return Ok(Node::default());
    };
    let mut node = Node {
        present: true,
        ..Node::default()
    };
    let bytes = if meta.is_file() {
        ConfigRevision::read(path.to_owned()).ok()
    } else {
        None
    };
    node.text = bytes
        .as_ref()
        .and_then(ConfigRevision::bytes)
        .map(|bytes| String::from_utf8_lossy(bytes).into_owned());
    match &node.text {
        None => node.error = Some("unreadable"),
        Some(text) if is_coderabbit => match rules(text) {
            Some(rules) => node.rules = rules,
            None => node.error = Some("malformed"),
        },
        _ => (),
    }
    Ok(node)
}

fn rules(text: &str) -> Option<Vec<Rule>> {
    let parsed = parse_yaml(text).ok()?;
    let Some(rows) = parsed["reviews"].get("path_instructions") else {
        return Some(Vec::new());
    };
    rows.as_array()?
        .iter()
        .map(|row| {
            let path = row["path"].as_str()?.replace('\\', "/");
            let instructions = row["instructions"].as_str()?.to_owned();
            let matcher = PathGlob::new(&path).ok()?;
            Some(Rule {
                path,
                instructions,
                matcher,
            })
        })
        .collect()
}

fn render(text: &str) -> Result<Option<String>> {
    let parsed = parse_yaml(text).map_err(|_| error("malformed CodeRabbit configuration"))?;
    if !parsed.is_object() {
        return Ok(None);
    }
    // Preserve the original block document, including comments and scalar styles.
    // Flow roots are rendered as a mapping so the injected keys are not appended outside it.
    if text.trim_start().starts_with('{')
        || parsed.get("$schema").is_some()
        || parsed.get("revu").is_some()
        || text.lines().any(|line| line == "...")
    {
        return render_mapping(text);
    }
    let mut output = text.trim_end_matches(['\n', '\r']).replace("\r\n", "\n");
    output.push_str(&format!("\n$schema: {SCHEMA}\nrevu: {{}}\n"));
    Ok(Some(output))
}

fn render_mapping(text: &str) -> Result<Option<String>> {
    let mut parsed: serde_yaml_ng::Value =
        serde_yaml_ng::from_str(text).map_err(|_| error("malformed CodeRabbit configuration"))?;
    let Some(map) = parsed.as_mapping_mut() else {
        return Ok(None);
    };
    map.insert("$schema".into(), SCHEMA.into());
    map.insert(
        "revu".into(),
        serde_yaml_ng::Value::Mapping(Default::default()),
    );
    serde_yaml_ng::to_string(&parsed)
        .map(Some)
        .map_err(|e| error(e.to_string()))
}

pub(super) fn coderabbit(path: &str) -> bool {
    matches!(
        Path::new(path).file_name().and_then(|name| name.to_str()),
        Some(".coderabbit.yaml" | ".coderabbit.yml")
    )
}

pub(super) fn metadata(path: &Path) -> io::Result<Option<fs::Metadata>> {
    match fs::symlink_metadata(path) {
        Ok(value) => Ok(Some(value)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

pub(super) fn rel<'a>(root: &Path, path: &'a Path) -> Result<&'a str> {
    relative(root, path).ok_or_else(|| error("invalid repository inventory path"))
}
