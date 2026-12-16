use std::{
    collections::{BTreeSet, HashMap},
    fs::{self, File},
    io::{self, Read, Write},
    os::unix::fs::DirBuilderExt,
    path::Path,
};

use crate::{
    memory::learnings::{
        EnsureResult, LearningLock, LearningStore, parse_strict_learning_text, with_filesystem_lock,
    },
    rules::repo_write::{ConfigRevision, RepoWritePreview},
    tools::path::open_absolute_nofollow,
};
use revu_core::path::is_repo_relative_path;

use super::{
    ConfigChange, Inventory, MANIFEST, Manifest, Preview, Result, Status, error, hash,
    inventory::{metadata, rel},
    json, learning, scope,
};

const MAX_JOURNAL: u64 = 32 * 1024 * 1024;

pub(super) fn read(root: &Path, store: &LearningStore) -> Result<Option<(Manifest, String)>> {
    let journal = root.join(MANIFEST);
    safe_ancestors(&journal)?;
    let Some(meta) = metadata(&journal)? else {
        return Ok(None);
    };
    if meta.is_symlink() {
        return Err(symlink_error().into());
    }
    if !meta.is_file() || meta.len() > MAX_JOURNAL {
        return Err(error("invalid migration manifest"));
    }
    let mut text = String::new();
    open_absolute_nofollow(&journal)?
        .take(MAX_JOURNAL + 1)
        .read_to_string(&mut text)
        .map_err(|_| error("invalid migration manifest"))?;
    if text.len() as u64 > MAX_JOURNAL {
        return Err(error("invalid migration manifest"));
    }
    let manifest: Manifest =
        serde_json::from_str(&text).map_err(|_| error("invalid migration manifest"))?;
    // Required nullable fields must be present too. Struct deserialization checks
    // unknown and duplicate keys, and this comparison catches omitted fields.
    let raw: serde_json::Value =
        serde_json::from_str(&text).map_err(|_| error("invalid migration manifest"))?;
    if serde_json::to_value(&manifest).map_err(io::Error::other)? != raw {
        return Err(error("invalid migration manifest"));
    }
    validate(root, store, &manifest)?;
    Ok(Some((manifest, text)))
}

pub(super) fn publish(preview: Preview, store: &LearningStore) -> Result<usize> {
    let mut plan = preview.manifest;
    let root = plan.repo_root.clone();
    validate(&root, store, &plan)?;
    let journal = root.join(MANIFEST);
    safe_ancestors(&journal)?;
    fs::DirBuilder::new()
        .mode(0o700)
        .recursive(true)
        .create(journal.parent().expect("journal parent"))?;
    with_filesystem_lock(&journal, || {
        let prior = read(&root, store)?;
        if prior.as_ref().map(|(_, text)| text) != preview.prior_receipt.as_ref() {
            return Err(error("migration changed; re-preview"));
        }
        if let Some((prior, _)) = &prior {
            check_complete(prior)?;
        }
        store.with_lock(|lock| {
            let (text, _) = store.read_strict_snapshot_locked(lock)?;
            let inventory = Inventory::collect(&root)?;
            let (read_set, digest) = inventory.identity()?;
            if text != preview.before_learning
                || plan.read_set != read_set
                || plan.inventory_hash != digest
                || inventory.tracked != preview.tracked
            {
                return Err(error("migration changed; re-preview"));
            }
            for config in &plan.configs {
                if destination(config)? != Destination::Absent {
                    return Err(error("migration changed; re-preview"));
                }
            }
            let pending = write(&journal, &plan, preview.prior_receipt.as_deref())?;
            execute(&mut plan, store, lock, &journal, pending)
        })
    })
}

pub(super) fn recover(root: &Path, store: &LearningStore) -> Result<Option<usize>> {
    let Some((plan, _)) = read(root, store)? else {
        return Ok(None);
    };
    if plan.status == Status::Complete {
        check_complete(&plan)?;
        return Ok(None);
    }
    let journal = root.join(MANIFEST);
    with_filesystem_lock(&journal, || {
        let Some((mut current, text)) = read(root, store)? else {
            return Err(error("migration receipt disappeared"));
        };
        if current.status == Status::Complete {
            check_complete(&current)?;
            return Ok(Some(current.configs.len()));
        }
        store
            .with_lock(|lock| execute(&mut current, store, lock, &journal, text))
            .map(Some)
    })
}

fn execute(
    plan: &mut Manifest,
    store: &LearningStore,
    lock: &LearningLock<'_>,
    journal: &Path,
    mut prior: String,
) -> Result<usize> {
    check_journal(journal, &prior)?;
    let inventory = authority(plan)?;
    let (current, _) = store.read_strict_snapshot_locked(lock)?;
    let digest = current.as_deref().map(hash);
    let before = &plan.learning_store.before_hash;
    let after = &plan.learning_store.after_hash;
    if &digest != before && &digest != after {
        return Err(error("migration conflict: learning store"));
    }
    let learning_pending = &digest == before && before != after;
    let states = plan
        .configs
        .iter()
        .map(destination)
        .collect::<Result<Vec<_>>>()?;
    for (config, state) in plan.configs.iter().zip(&states) {
        if config.completed && *state != Destination::Output {
            return Err(error("migration conflict: completed destination"));
        }
        if *state == Destination::Conflict {
            return Err(error("migration conflict: destination"));
        }
        if learning_pending && *state == Destination::Output {
            return Err(error("migration conflict: partial publication"));
        }
    }
    if learning_pending {
        let Some(current) = current.as_deref() else {
            return Err(error("invalid migration manifest"));
        };
        let approved = plan
            .learning_store
            .after_text
            .as_deref()
            .ok_or_else(|| error("invalid migration manifest"))?;
        let scope = scope(&plan.repo_root, Some(&plan.scope))?;
        let computed = learning::rewrite(
            current,
            &inventory,
            &plan.configs,
            &scope,
            &mut BTreeSet::new(),
        )?;
        if computed != approved {
            return Err(error("migration conflict: learning authority"));
        }
        let updated =
            store.replace_text_if_unchanged_locked(lock, Some(current), approved, || {
                check_journal(journal, &prior).map_err(io::Error::other)?;
                authority(plan).map(|_| ()).map_err(io::Error::other)
            })?;
        if updated == EnsureResult::Conflict {
            return Err(error("migration conflict: learning store"));
        }
    }
    for index in 0..plan.configs.len() {
        let config = &plan.configs[index];
        if config.completed {
            continue;
        }
        check_journal(journal, &prior)?;
        if store.read_strict_snapshot_locked(lock)?.0 != plan.learning_store.after_text {
            return Err(error("migration conflict: learning store"));
        }
        authority(plan)?;
        publish_config(plan, config)?;
        sync_output(config)?;
        plan.configs[index].completed = true;
        prior = write(journal, plan, Some(&prior))?;
    }
    if store.read_strict_snapshot_locked(lock)?.0 != plan.learning_store.after_text {
        return Err(error("migration conflict: learning store"));
    }
    check_complete(plan)?;
    plan.status = Status::Complete;
    write(journal, plan, Some(&prior))?;
    Ok(plan.configs.len())
}

pub(super) fn check_complete(plan: &Manifest) -> Result<()> {
    for config in &plan.configs {
        if destination(config)? != Destination::Output {
            return Err(error("migration conflict: completed destination"));
        }
    }
    Ok(())
}

fn authority(plan: &Manifest) -> Result<Inventory> {
    let mut inventory = Inventory::collect(&plan.repo_root)?;
    inventory.normalize(plan)?;
    let (set, hash) = inventory.identity()?;
    if set != plan.read_set || hash != plan.inventory_hash {
        return Err(error("migration conflict: inputs changed"));
    }
    let expected = inventory.changes(&scope(&plan.repo_root, Some(&plan.scope))?)?;
    for config in &plan.configs {
        let mut planned = config.clone();
        planned.completed = false;
        if !expected.contains(&planned) {
            return Err(error("migration conflict: config authority"));
        }
    }
    Ok(inventory)
}

fn publish_config(plan: &Manifest, config: &ConfigChange) -> Result<()> {
    match destination(config)? {
        Destination::Output => return Ok(()),
        Destination::Conflict => return Err(error("migration conflict: destination")),
        Destination::Absent => (),
    }
    let root = &plan.repo_root;
    let target = ConfigRevision::read(config.destination.clone())?;
    if target.bytes().is_some() {
        return if destination(config)? == Destination::Output {
            Ok(())
        } else {
            Err(error("migration conflict: destination"))
        };
    }
    let parent = config.destination.parent().expect("configuration parent");
    let source = ConfigRevision::read(config.source.clone())?;
    if source
        .bytes()
        .map(|bytes| hash(&String::from_utf8_lossy(bytes)))
        .as_deref()
        != Some(&config.source_hash)
    {
        return Err(error("migration conflict: inputs changed"));
    }
    let mut inputs = vec![source];
    for name in [".revu.yml", ".coderabbit.yaml", ".coderabbit.yml"] {
        let path = parent.join(name);
        if path == config.source {
            continue;
        }
        let revision = ConfigRevision::read(path)?;
        let relative = rel(root, revision.path())?;
        let current_hash = revision
            .bytes()
            .map(|bytes| hash(&String::from_utf8_lossy(bytes)));
        if plan
            .read_set
            .iter()
            .find(|entry| entry.path == relative)
            .is_none_or(|entry| entry.hash != current_hash)
        {
            return Err(error("migration conflict: inputs changed"));
        }
        inputs.push(revision);
    }
    let preview = RepoWritePreview::new(
        root,
        rel(root, &config.destination)?,
        target,
        inputs,
        config.after_text.clone(),
    )?;
    authority(plan)?;
    match preview.publish(true) {
        Ok(_) => Ok(()),
        Err(failure) => match destination(config)? {
            Destination::Output => Ok(()),
            Destination::Conflict => Err(error("migration conflict: destination")),
            Destination::Absent => Err(failure),
        },
    }
}

#[derive(PartialEq, Eq)]
enum Destination {
    Absent,
    Output,
    Conflict,
}

fn destination(config: &ConfigChange) -> Result<Destination> {
    safe_ancestors(&config.destination)?;
    let Some(meta) = metadata(&config.destination)? else {
        return Ok(Destination::Absent);
    };
    if !meta.is_file() {
        return Ok(Destination::Conflict);
    }
    let snapshot = match ConfigRevision::read(config.destination.clone()) {
        Ok(snapshot) => snapshot,
        Err(_) => return Ok(Destination::Conflict),
    };
    Ok(if snapshot.bytes() == Some(config.after_text.as_bytes()) {
        Destination::Output
    } else {
        Destination::Conflict
    })
}

fn sync_output(config: &ConfigChange) -> Result<()> {
    open_absolute_nofollow(&config.destination)?.sync_all()?;
    File::open(config.destination.parent().expect("configuration parent"))?.sync_all()?;
    Ok(())
}

fn serialized(plan: &Manifest) -> Result<String> {
    let mut output = json(plan)?;
    output.push('\n');
    if output.len() as u64 > MAX_JOURNAL {
        return Err(error("invalid migration manifest"));
    }
    Ok(output)
}

fn write(path: &Path, plan: &Manifest, prior: Option<&str>) -> Result<String> {
    safe_ancestors(path)?;
    let parent = path.parent().expect("journal parent");
    let output = serialized(plan)?;
    let mut temp = tempfile::NamedTempFile::new_in(parent)?;
    temp.write_all(output.as_bytes())?;
    temp.as_file().sync_all()?;
    safe_ancestors(path)?;
    if let Some(prior) = prior {
        check_journal(path, prior)?;
        temp.persist(path).map_err(|e| e.error)?;
    } else {
        temp.persist_noclobber(path).map_err(|e| e.error)?;
    }
    File::open(parent)?.sync_all()?;
    Ok(output)
}

fn check_journal(path: &Path, expected: &str) -> Result<()> {
    let mut bytes = Vec::new();
    open_absolute_nofollow(path)?
        .take(MAX_JOURNAL + 1)
        .read_to_end(&mut bytes)?;
    if bytes != expected.as_bytes() {
        return Err(error("migration conflict: journal changed"));
    }
    Ok(())
}

pub(super) fn validate(root: &Path, store: &LearningStore, plan: &Manifest) -> Result<()> {
    let invalid = || error("invalid migration manifest");
    if plan.version != 1
        || !valid_hash(&plan.inventory_hash)
        || (plan.scope != "." && !normal_relative(&plan.scope))
    {
        return Err(invalid());
    }
    if plan.repo_root != root {
        return Err(error("untrusted migration repository"));
    }
    let learning = &plan.learning_store;
    if learning.path != store.path() {
        return Err(error("unauthorized learning store"));
    }
    check_store(store)?;
    if !valid_optional(&learning.before_hash)
        || learning.after_text.as_deref().map(hash) != learning.after_hash
    {
        return Err(invalid());
    }
    if let Some(text) = &learning.after_text {
        parse_strict_learning_text(text).map_err(|_| invalid())?;
    }
    let mut reads = HashMap::new();
    for entry in &plan.read_set {
        if !normal_relative(&entry.path)
            || !valid_optional(&entry.hash)
            || reads
                .insert(entry.path.as_str(), entry.hash.as_deref())
                .is_some()
        {
            return Err(invalid());
        }
    }
    let scope = scope(root, Some(&plan.scope))?;
    let mut paths = BTreeSet::new();
    for config in &plan.configs {
        let source = rel(root, &config.source)?;
        let dest = rel(root, &config.destination)?;
        if !super::inventory::coderabbit(source)
            || !normal_relative(source)
            || !normal_relative(dest)
            || config
                .source
                .parent()
                .map(|parent| parent.join(".revu.yaml"))
                .as_ref()
                != Some(&config.destination)
            || !config.source.starts_with(&scope)
            || !paths.insert(dest)
            || !valid_hash(&config.source_hash)
            || reads.get(source) != Some(&Some(config.source_hash.as_str()))
            || reads.get(dest) != Some(&None)
            || hash(&config.after_text) != config.after_hash
            || (plan.status == Status::Complete && !config.completed)
        {
            return Err(invalid());
        }
    }
    Ok(())
}

pub(super) fn check_store(store: &LearningStore) -> Result<()> {
    let path = store.path();
    safe_ancestors(path)?;
    if let Some(metadata) = metadata(path)? {
        if metadata.is_symlink() {
            return Err(symlink_error().into());
        }
        if !metadata.is_file() {
            return Err(error("invalid migration manifest"));
        }
    }
    Ok(())
}

fn normal_relative(path: &str) -> bool {
    is_repo_relative_path(path)
        && !path.contains(['\\', '\0'])
        && path.split('/').all(|part| !part.is_empty() && part != ".")
}

fn valid_optional(value: &Option<String>) -> bool {
    value.as_deref().is_none_or(valid_hash)
}
fn valid_hash(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|ch| ch.is_ascii_digit() || (b'a'..=b'f').contains(&ch))
}

pub(super) fn safe_ancestors(path: &Path) -> io::Result<()> {
    let mut ancestors = path.ancestors().skip(1).collect::<Vec<_>>();
    ancestors.reverse();
    for ancestor in ancestors {
        match metadata(ancestor)? {
            Some(meta) if meta.is_symlink() => return Err(symlink_error()),
            Some(meta) if !meta.is_dir() => {
                return Err(io::Error::other(format!(
                    "unsafe migration directory: {}",
                    ancestor.display()
                )));
            }
            _ => (),
        }
    }
    Ok(())
}

fn symlink_error() -> io::Error {
    io::Error::other("learning path must not be a symlink")
}
