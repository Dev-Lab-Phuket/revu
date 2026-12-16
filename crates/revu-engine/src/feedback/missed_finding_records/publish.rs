use std::fs::{File, OpenOptions};
use std::io::Write;

use chrono::{SecondsFormat, Utc};
use revu_core::types::{Learning, LearningKind, LearningOrigin, LearningScope, LearningSource};
use serde_json::Value;

use crate::memory::learnings::{EnsureResult, LearningLock, LearningStore, with_filesystem_lock};
use crate::stages::decision_state::canonical_json;

use super::*;

impl MissArchive {
    /// Revalidation runs after both locks, and is not required for committed replay.
    pub fn apply(
        &self,
        store: &LearningStore,
        proposal: &MissProposal,
        confirmation: &str,
        revalidate: impl FnOnce(&Path, &MissProposal) -> Result<(), LearningError>,
    ) -> Result<MissCommit, LearningError> {
        self.apply_inner(store, proposal, confirmation, revalidate, |_| Ok(()))
    }

    fn apply_inner(
        &self,
        store: &LearningStore,
        proposal: &MissProposal,
        confirmation: &str,
        revalidate: impl FnOnce(&Path, &MissProposal) -> Result<(), LearningError>,
        before_publish: impl FnOnce(&Path) -> io::Result<()>,
    ) -> Result<MissCommit, LearningError> {
        proposal.confirm(confirmation).map_err(invalid)?;
        let saved = proposal.as_json();
        if saved["repo"] != self.repo || saved["repoKey"] != self.repo_key {
            return Err(invalid("proposal repository mismatch"));
        }
        let at = chrono::DateTime::<Utc>::from(std::time::SystemTime::now())
            .to_rfc3339_opts(SecondsFormat::Millis, true);
        let candidate = saved.get("candidate");
        proposal
            .record(candidate.map(|_| "L-9999"), &at)
            .map_err(invalid)?;
        let dir = self.directory(true)?.expect("new archive exists");
        let lock_key = dir.with_file_name(format!("{}.records", self.encoded_key));
        // Store configuration may differ across callers; everyone takes this lock first.
        with_filesystem_lock(&lock_key, || {
            let path = dir.join(format!("{}.json", proposal.digest()));
            let result = |learning_id, replay| MissCommit {
                version: 1,
                status: "committed",
                replay,
                learning_id,
                record: path.clone(),
                digest: proposal.digest().into(),
                exit_code: 0,
            };
            let prior = self.read(&path)?;
            if let Some(prior) = &prior {
                if canonical_json(entry_proposal(prior).as_json()) != canonical_json(saved) {
                    return Err(invalid("miss record conflict"));
                }
                if let MissArchiveEntry::Record { learning_id, .. } = prior {
                    sync_directory(&dir)?;
                    return Ok(result(learning_id.clone(), true));
                }
            }
            let (records, enumerated) = self.scan(&dir)?;
            if prior.is_none() && records.len() >= MAX_RECORDS {
                return Err(invalid(
                    "miss record capacity exceeds 1000 records; unreserved half-applies require capacity",
                ));
            }
            if enumerated > MAX_ENTRIES - if prior.is_some() { 1 } else { 2 } {
                return Err(invalid("miss record capacity exceeds 2000 total entries"));
            }
            store.with_lock(|lock| {
                revalidate(&self.state_path, proposal)?;
                if prior.is_none() {
                    write_entry(&path, &proposal.reservation(&at).map_err(invalid)?, |_| {
                        Ok(())
                    })?;
                } else {
                    sync_directory(&dir)?;
                }
                let learning_id = candidate
                    .map(|candidate| publish_learning(store, lock, proposal, candidate, &at))
                    .transpose()?;
                let record = proposal
                    .record(learning_id.as_deref(), &at)
                    .map_err(invalid)?;
                write_entry(&path, &record, before_publish)?;
                Ok(result(learning_id, false))
            })
        })
    }
}

fn publish_learning(
    store: &LearningStore,
    lock: &LearningLock<'_>,
    proposal: &MissProposal,
    candidate: &Value,
    at: &str,
) -> Result<String, LearningError> {
    let (_, rows) = store.read_strict_snapshot_locked(lock)?;
    let thread = format!("miss:{}", proposal.digest());
    let pr = proposal.as_json()["run"]["pr"].as_u64().unwrap_or(0);
    let pattern = candidate["pattern"].as_str().expect("validated pattern");
    let statement = candidate["statement"]
        .as_str()
        .expect("validated statement");
    let mut matches = rows.iter().filter(|row| row.source.thread == thread);
    if let Some(prior) = matches.next() {
        if matches.next().is_some() {
            return Err(invalid("duplicate miss learning"));
        }
        if prior.kind != LearningKind::Rule
            || prior.scope != LearningScope::File
            || prior.pattern != pattern
            || prior.rule_id.is_some()
            || prior
                .aliases
                .as_ref()
                .is_some_and(|aliases| !aliases.is_empty())
            || prior.statement != statement
            || prior.source.pr != pr
            || prior.source.author != "local"
            || prior.source.origin != Some(LearningOrigin::Cli)
        {
            return Err(invalid("half-applied learning conflict"));
        }
        sync_directory(
            store
                .path()
                .parent()
                .ok_or_else(|| invalid("invalid learning path"))?,
        )?;
        return Ok(prior.id.clone());
    }
    let next = rows
        .iter()
        .filter_map(|row| row.id.strip_prefix("L-")?.parse::<u32>().ok())
        .max()
        .unwrap_or(0)
        + 1;
    if next > 9999 {
        return Err(invalid("learning id space exhausted"));
    }
    let id = format!("L-{next:04}");
    let intent = store.plan_locked(
        lock,
        Learning {
            id: id.clone(),
            kind: LearningKind::Rule,
            scope: LearningScope::File,
            pattern: pattern.into(),
            rule_id: None,
            aliases: None,
            statement: statement.into(),
            source: LearningSource {
                pr,
                thread,
                author: "local".into(),
                origin: Some(LearningOrigin::Cli),
            },
            hits: 0,
            last_hit: None,
            created: at.into(),
        },
    )?;
    if store.ensure_locked(lock, &intent)? == EnsureResult::Conflict {
        return Err(invalid("learning mutation conflict"));
    }
    Ok(id)
}

fn sync_directory(path: &Path) -> Result<(), LearningError> {
    File::open(path)
        .and_then(|dir| dir.sync_all())
        .map_err(LearningError::Uncertain)
}

fn write_entry(
    path: &Path,
    text: &str,
    before_rename: impl FnOnce(&Path) -> io::Result<()>,
) -> Result<(), LearningError> {
    let parent = path.parent().expect("archive directory");
    let name = path.file_name().expect("archive entry").to_string_lossy();
    let tmp = parent.join(format!(
        ".{name}.{}.{}.{}.tmp",
        std::process::id(),
        chrono::DateTime::<Utc>::from(std::time::SystemTime::now()).timestamp_millis(),
        uuid::Uuid::new_v4()
    ));
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(&tmp)?;
    let publish = || {
        file.write_all(text.as_bytes())?;
        file.sync_all()?;
        before_rename(path)?;
        match fs::symlink_metadata(path) {
            Ok(info) if !info.is_file() => {
                return Err(invalid("unexpected or unsafe miss record entry"));
            }
            Ok(_) => (),
            Err(e) if e.kind() == io::ErrorKind::NotFound => (),
            Err(e) => return Err(e.into()),
        }
        fs::rename(&tmp, path)?;
        Ok(())
    };
    if let Err(error) = publish() {
        let _ = fs::remove_file(tmp);
        return Err(error);
    }
    sync_directory(parent)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::memory::learning_proposal::build_miss_proposal;

    #[test]
    fn ops_learnings_archive_retry_adopts_half_applied_learning_and_never_resurrects_it() {
        let dir = tempfile::tempdir().unwrap();
        let archive =
            MissArchive::new(&dir.path().join("state.db"), "/fixture/work", "owner/repo").unwrap();
        let store = LearningStore::new(&dir.path().join("learnings.yaml")).unwrap();
        let record: Value = serde_json::from_str(include_str!(
            "../../../../../parity/ops/ops_learnings/record-only.json"
        ))
        .unwrap();
        let mut proposal = record["proposal"].clone();
        proposal.as_object_mut().unwrap().shift_remove("digest");
        proposal["candidate"] = serde_json::json!({"kind":"rule", "scope":"file", "pattern":"src/a.ts", "statement":"Keep the guard"});
        let proposal = build_miss_proposal(proposal).unwrap();
        let result = archive.apply_inner(
            &store,
            &proposal,
            proposal.digest(),
            |_, _| Ok(()),
            |_| Err(io::Error::other("injected archive rename failure")),
        );
        assert!(
            result
                .unwrap_err()
                .to_string()
                .contains("injected archive rename failure")
        );
        let first = fs::read(store.path()).unwrap();
        let listed = archive.list().unwrap();
        assert!(listed.records.is_empty());
        assert_eq!(listed.pending.len(), 1);
        let applied = archive
            .apply(&store, &proposal, proposal.digest(), |_, _| Ok(()))
            .unwrap();
        assert_eq!(applied.learning_id.as_deref(), Some("L-0001"));
        assert_eq!(fs::read(store.path()).unwrap(), first);
        let listed = archive.list().unwrap();
        assert_eq!(listed.records.len(), 1);
        assert!(listed.pending.is_empty());
        store.remove("L-0001").unwrap();
        let replay = archive
            .apply(&store, &proposal, proposal.digest(), |_, _| {
                panic!("must replay offline")
            })
            .unwrap();
        assert!(replay.replay);
        assert!(store.load().learnings.is_empty());
    }
}
