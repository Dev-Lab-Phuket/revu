//! Strict, repository-scoped archive for confirmed missed findings.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;

use regex::Regex;
use serde::Serialize;

use crate::memory::{
    learning_proposal::{
        MissArchiveEntry, MissProposal, ProposalError, parse_miss_archive_entry, read_proposal_json,
    },
    learnings::{LearningError, encode_repo_key},
};

mod publish;

const MAX_RECORDS: usize = 1000;
const MAX_ENTRIES: usize = 2000;

#[derive(Debug, Serialize)]
pub struct MissRecord {
    pub version: u8,
    pub proposal: MissProposal,
    pub learning_id: Option<String>,
    pub applied_at: String,
}

#[derive(Debug, Serialize)]
pub struct MissReservation {
    pub version: u8,
    pub status: &'static str,
    pub proposal: MissProposal,
    pub reserved_at: String,
}

#[derive(Debug, Serialize)]
pub struct MissListing {
    pub version: u8,
    pub status: &'static str,
    pub records: Vec<MissRecord>,
    pub pending: Vec<MissReservation>,
    #[serde(rename = "exitCode")]
    pub exit_code: u8,
}

#[derive(Debug, Serialize)]
pub struct MissCommit {
    pub version: u8,
    pub status: &'static str,
    pub replay: bool,
    pub learning_id: Option<String>,
    pub record: PathBuf,
    pub digest: String,
    #[serde(rename = "exitCode")]
    pub exit_code: u8,
}

#[derive(Debug)]
pub struct MissArchive {
    state_path: PathBuf,
    repo: String,
    repo_key: String,
    encoded_key: String,
}

impl MissArchive {
    pub fn new(state_path: &Path, repo: &str, repo_key: &str) -> Result<Self, LearningError> {
        Ok(Self {
            state_path: state_path.into(),
            repo: repo.into(),
            repo_key: repo_key.into(),
            encoded_key: encode_repo_key(repo_key)?,
        })
    }

    pub fn list(&self) -> Result<MissListing, LearningError> {
        let mut listing = MissListing {
            version: 1,
            status: "listed",
            records: Vec::new(),
            pending: Vec::new(),
            exit_code: 0,
        };
        let Some(dir) = self.directory(false)? else {
            return Ok(listing);
        };
        for entry in self.scan(&dir)?.0 {
            match entry {
                MissArchiveEntry::Record {
                    proposal,
                    learning_id,
                    applied_at,
                } => {
                    listing.records.push(MissRecord {
                        version: 1,
                        proposal,
                        learning_id,
                        applied_at,
                    });
                }
                MissArchiveEntry::Pending {
                    proposal,
                    reserved_at,
                } => {
                    listing.pending.push(MissReservation {
                        version: 1,
                        status: "pending",
                        proposal,
                        reserved_at,
                    });
                }
            }
        }
        listing
            .records
            .sort_unstable_by(|a, b| a.proposal.digest().cmp(b.proposal.digest()));
        listing
            .pending
            .sort_unstable_by(|a, b| a.proposal.digest().cmp(b.proposal.digest()));
        Ok(listing)
    }

    fn directory(&self, create: bool) -> Result<Option<PathBuf>, LearningError> {
        let parent = self
            .state_path
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .unwrap_or(Path::new("."));
        let parent = match parent.canonicalize() {
            Ok(parent) => parent,
            Err(e) if !create && e.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(e.into()),
        };
        let root = parent.join("missed-findings");
        let dir = root.join(&self.encoded_key);
        for path in [&root, &dir] {
            if !safe_directory(path, create)? {
                return Ok(None);
            }
        }
        Ok(Some(dir))
    }

    fn read(&self, path: &Path) -> Result<Option<MissArchiveEntry>, LearningError> {
        let value = match read_proposal_json(path) {
            Ok(value) => value,
            Err(ProposalError::Io(e)) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(invalid(e)),
        };
        let entry = parse_miss_archive_entry(value).map_err(invalid)?;
        let proposal = entry_proposal(&entry);
        if proposal.as_json()["repoKey"] != self.repo_key
            || path.file_stem().and_then(|stem| stem.to_str()) != Some(proposal.digest())
        {
            return Err(invalid("miss record binding mismatch"));
        }
        Ok(Some(entry))
    }

    fn scan(&self, dir: &Path) -> Result<(Vec<MissArchiveEntry>, usize), LearningError> {
        static TEMP: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new(
            r"\A\.[a-f0-9]{64}\.json\.[0-9]+\.[0-9]+\.[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\.tmp\z"
        ).expect("valid archive temp name")
        });
        static RECORD: LazyLock<Regex> =
            LazyLock::new(|| Regex::new(r"\A[a-f0-9]{64}\.json\z").expect("valid archive name"));
        let mut records = Vec::new();
        let mut enumerated = 0;
        for entry in fs::read_dir(dir)? {
            let entry = entry?;
            enumerated += 1;
            if enumerated > MAX_ENTRIES {
                return Err(invalid("miss record listing exceeds 2000 total entries"));
            }
            let name = entry.file_name();
            let name = name
                .to_str()
                .ok_or_else(|| invalid("unexpected or unsafe miss record entry"))?;
            let regular = entry.file_type()?.is_file();
            if regular && TEMP.is_match(name) {
                continue;
            }
            if records.len() >= MAX_RECORDS {
                return Err(invalid("miss record listing exceeds 1000 records"));
            }
            if !regular || !RECORD.is_match(name) {
                return Err(invalid("unexpected or unsafe miss record entry"));
            }
            records.push(
                self.read(&entry.path())?
                    .ok_or_else(|| invalid("miss record binding mismatch"))?,
            );
        }
        Ok((records, enumerated))
    }
}

fn safe_directory(path: &Path, create: bool) -> Result<bool, LearningError> {
    let info = match fs::symlink_metadata(path) {
        Ok(info) => info,
        Err(e) if e.kind() == io::ErrorKind::NotFound => {
            if !create {
                return Ok(false);
            }
            let mut builder = fs::DirBuilder::new();
            #[cfg(unix)]
            {
                use std::os::unix::fs::DirBuilderExt;
                builder.mode(0o700);
            }
            match builder.create(path) {
                Ok(()) => {
                    let parent = path.parent().expect("archive directory has a parent");
                    fs::File::open(parent)
                        .and_then(|parent| parent.sync_all())
                        .map_err(LearningError::Uncertain)?;
                }
                Err(e) if e.kind() == io::ErrorKind::AlreadyExists => (),
                Err(e) => return Err(e.into()),
            }
            fs::symlink_metadata(path)?
        }
        Err(e) => return Err(e.into()),
    };
    if !info.is_dir() {
        return Err(invalid("miss record directory must not contain symlinks"));
    }
    Ok(true)
}

fn entry_proposal(entry: &MissArchiveEntry) -> &MissProposal {
    match entry {
        MissArchiveEntry::Record { proposal, .. } | MissArchiveEntry::Pending { proposal, .. } => {
            proposal
        }
    }
}

fn invalid(error: impl ToString) -> LearningError {
    LearningError::Invalid(error.to_string())
}
