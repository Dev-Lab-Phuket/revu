use chrono::{DateTime, SecondsFormat};
use tokio_util::sync::CancellationToken;

use crate::vcs::{
    CommitAuthor, CommitComparison, CommitFile, CreatedCommit, CreatedRef, Gh, GhError, Operation,
    PrRef, PullRequest, RefStatus, WriteOptions,
};

use super::{
    diff::FixDiff,
    identity::safe_git_branch,
    plan::{Limits, lowercase_sha, safe_path},
};

#[derive(Debug)]
pub struct Publication {
    pub branch: String,
    pub commit_sha: String,
    pub tree_sha: String,
    pub ref_status: RefStatus,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FixReceipt {
    pub branch: String,
    pub commit_sha: String,
}

#[derive(Debug, thiserror::Error)]
pub enum PublicationError {
    #[error("publication aborted")]
    Aborted,
    #[error("{0}")]
    Refused(&'static str),
    #[error(transparent)]
    Provider(#[from] GhError),
}

pub trait PublicationHost {
    fn owns(&self) -> bool;
    fn snapshot<'a>(&'a self, reference: &'a PrRef) -> Operation<'a, PullRequest>;
    fn create_commit<'a>(
        &'a self,
        repo: &'a str,
        parent: &'a str,
        message: &'a str,
        author: &'a CommitAuthor,
        files: &'a [CommitFile<'a>],
        cancel: &'a CancellationToken,
    ) -> Operation<'a, CreatedCommit>;
    fn compare<'a>(
        &'a self,
        repo: &'a str,
        parent: &'a str,
        head: &'a str,
    ) -> Operation<'a, CommitComparison>;
    fn record(&self, receipt: &FixReceipt) -> bool;
    fn create_ref<'a>(
        &'a self,
        repo: &'a str,
        receipt: &'a FixReceipt,
        cancel: &'a CancellationToken,
    ) -> Operation<'a, CreatedRef>;
}

/// `owns` and `record` are provided by the command host's durable lease/receipt
/// layer. The same ownership predicate guards every Git data API mutation.
pub struct GithubPublication<'a> {
    pub gh: &'a Gh,
    pub owns: &'a (dyn Fn() -> bool + Sync),
    pub record: &'a (dyn Fn(&FixReceipt) -> bool + Sync),
}

impl PublicationHost for GithubPublication<'_> {
    fn owns(&self) -> bool {
        (self.owns)()
    }

    fn snapshot<'a>(&'a self, reference: &'a PrRef) -> Operation<'a, PullRequest> {
        Box::pin(self.gh.pull_request(reference))
    }

    fn create_commit<'a>(
        &'a self,
        repo: &'a str,
        parent: &'a str,
        message: &'a str,
        author: &'a CommitAuthor,
        files: &'a [CommitFile<'a>],
        cancel: &'a CancellationToken,
    ) -> Operation<'a, CreatedCommit> {
        Box::pin(async move {
            let fence = crate::vcs::service::command_write_fence(self.owns);
            self.gh
                .create_commit_from_files(
                    repo,
                    parent,
                    message,
                    author,
                    files,
                    WriteOptions {
                        cancellation: Some(cancel),
                        before_write: Some(&fence),
                    },
                )
                .await
        })
    }

    fn compare<'a>(
        &'a self,
        repo: &'a str,
        parent: &'a str,
        head: &'a str,
    ) -> Operation<'a, CommitComparison> {
        Box::pin(self.gh.compare_commits(repo, parent, head))
    }

    fn record(&self, receipt: &FixReceipt) -> bool {
        (self.record)(receipt)
    }

    fn create_ref<'a>(
        &'a self,
        repo: &'a str,
        receipt: &'a FixReceipt,
        cancel: &'a CancellationToken,
    ) -> Operation<'a, CreatedRef> {
        Box::pin(async move {
            let fence = crate::vcs::service::command_write_fence(self.owns);
            self.gh
                .create_ref(
                    repo,
                    &receipt.branch,
                    &receipt.commit_sha,
                    WriteOptions {
                        cancellation: Some(cancel),
                        before_write: Some(&fence),
                    },
                )
                .await
        })
    }
}

pub struct PublishInput<'a> {
    pub snapshot: &'a PullRequest,
    pub branch: &'a str,
    pub message: &'a str,
    pub created_at: &'a str,
    pub diff: &'a FixDiff,
    pub limits: Limits,
    pub cancel: &'a CancellationToken,
}

fn validate(input: &PublishInput<'_>) -> bool {
    let safe_chars = |value: &str, slash: bool| {
        !value.is_empty()
            && value
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b) || (slash && b == b'/'))
    };
    let safe_ref = |r: &str| {
        safe_chars(r, true) && !r.starts_with('-') && !r.contains("..") && !r.contains("//")
    };
    let snapshot = input.snapshot;
    let info = &snapshot.info;
    info.repo
        .split_once('/')
        .is_some_and(|(owner, name)| safe_chars(owner, false) && safe_chars(name, false))
        && (1..=super::plan::MAX_SAFE_INTEGER).contains(&info.number)
        && lowercase_sha(&info.head_sha)
        && lowercase_sha(&info.base_sha)
        && safe_ref(&info.base_ref)
        && safe_ref(&snapshot.head_ref)
        && snapshot.head_repo.as_deref() == Some(info.repo.as_str())
        && snapshot.is_cross_repository == Some(false)
        && lowercase_sha(&input.diff.parent_tree_sha)
        && DateTime::parse_from_rfc3339(input.created_at).is_ok_and(|date| {
            let iso = date.to_rfc3339_opts(SecondsFormat::Millis, true);
            input.created_at == iso
                || iso
                    .strip_suffix(".000Z")
                    .is_some_and(|prefix| input.created_at.strip_suffix('Z') == Some(prefix))
        })
        && safe_git_branch(input.branch, 120)
        && !input.message.is_empty()
        && input.message.len() <= 4096
        && !input.message.bytes().any(|b| b.is_ascii_control())
        && input.limits.valid()
        && (1..=input.limits.max_diff_bytes).contains(&input.diff.diff_bytes)
        && (1..=input.limits.max_files).contains(&input.diff.files.len())
        && input
            .diff
            .files
            .windows(2)
            .all(|pair| pair[0].path < pair[1].path)
        && input.diff.files.iter().all(|file| {
            safe_path(&file.path)
                && matches!(file.mode, "100644" | "100755")
                && !file.text.contains('\0')
        })
}

fn fence(host: &dyn PublicationHost, cancel: &CancellationToken) -> Result<(), PublicationError> {
    if cancel.is_cancelled() {
        return Err(PublicationError::Aborted);
    }
    if !host.owns() {
        return Err(PublicationError::Refused("command write ownership lost"));
    }
    Ok(())
}

async fn checkpoint(
    host: &dyn PublicationHost,
    snapshot: &PullRequest,
) -> Result<(), PublicationError> {
    let expected = &snapshot.info;
    let actual = host
        .snapshot(&PrRef {
            repo: expected.repo.clone(),
            number: expected.number,
        })
        .await?;
    if actual.info != *expected
        || actual.head_ref != snapshot.head_ref
        || actual.head_repo != snapshot.head_repo
        || actual.is_cross_repository != snapshot.is_cross_repository
    {
        return Err(PublicationError::Refused(
            "prepared fix PR snapshot changed",
        ));
    }
    Ok(())
}

pub async fn publish_prepared_fix(
    host: &dyn PublicationHost,
    input: PublishInput<'_>,
) -> Result<Publication, PublicationError> {
    use PublicationError::Refused;
    if !validate(&input) {
        return Err(Refused("invalid prepared fix publication"));
    }
    fence(host, input.cancel)?;
    checkpoint(host, input.snapshot).await?;
    fence(host, input.cancel)?;
    let info = &input.snapshot.info;
    let author = CommitAuthor {
        name: "Revu".into(),
        email: "revu[bot]@users.noreply.github.com".into(),
        date: input.created_at.into(),
    };
    let files: Vec<_> = input
        .diff
        .files
        .iter()
        .map(|file| CommitFile {
            path: &file.path,
            text: &file.text,
            mode: file.mode,
        })
        .collect();
    let commit = host
        .create_commit(
            &info.repo,
            &info.head_sha,
            input.message,
            &author,
            &files,
            input.cancel,
        )
        .await?;
    if !lowercase_sha(&commit.commit_sha)
        || !lowercase_sha(&commit.tree_sha)
        || commit.base_tree_sha != input.diff.parent_tree_sha
        || commit.blob_count != files.len()
    {
        return Err(Refused("prepared fix commit proof mismatch"));
    }
    let comparison = host
        .compare(&info.repo, &info.head_sha, &commit.commit_sha)
        .await?;
    let mut paths = comparison_paths(&comparison, &info.head_sha, &commit.commit_sha)?;
    paths.sort_unstable();
    if !paths.into_iter().eq(files.iter().map(|file| file.path)) {
        return Err(Refused("prepared fix comparison mismatch"));
    }
    checkpoint(host, input.snapshot).await?;
    let receipt = FixReceipt {
        branch: input.branch.into(),
        commit_sha: commit.commit_sha,
    };
    let mut recorded = false;
    for _ in 0..2 {
        fence(host, input.cancel)?;
        if host.record(&receipt) {
            recorded = true;
            break;
        }
    }
    if !recorded {
        return Err(Refused("prepared fix publication receipt failed"));
    }
    let ref_status = guarded_ref(host, &info.repo, &receipt, input.cancel).await?;
    Ok(Publication {
        branch: receipt.branch,
        commit_sha: receipt.commit_sha,
        tree_sha: commit.tree_sha,
        ref_status,
    })
}

fn comparison_paths<'a>(
    compare: &'a CommitComparison,
    parent: &str,
    commit: &str,
) -> Result<Vec<&'a str>, PublicationError> {
    if compare.parent != parent
        || compare.head != commit
        || compare.ahead_by != 1
        || compare.total_commits != 1
        || compare.files.is_empty()
        || compare.files.iter().any(|file| {
            file.status != "modified" || file.previous_path.is_some() || !safe_path(&file.path)
        })
    {
        return Err(PublicationError::Refused(
            "prepared fix comparison mismatch",
        ));
    }
    Ok(compare
        .files
        .iter()
        .map(|file| file.path.as_str())
        .collect())
}

async fn guarded_ref(
    host: &dyn PublicationHost,
    repo: &str,
    receipt: &FixReceipt,
    cancel: &CancellationToken,
) -> Result<RefStatus, PublicationError> {
    fence(host, cancel)?;
    let result = host.create_ref(repo, receipt, cancel).await?;
    if result.sha != receipt.commit_sha {
        return Err(PublicationError::Refused("Fix publication ref conflict."));
    }
    Ok(result.status)
}

/// Resume only from a trusted receipt tied to the original dispatch. A
/// successor never runs the fixer again or replaces an existing branch.
pub async fn recover_fix_ref(
    host: &dyn PublicationHost,
    snapshot: &PullRequest,
    expected_branch: &str,
    receipt: &FixReceipt,
    cancel: &CancellationToken,
) -> Result<RefStatus, PublicationError> {
    if expected_branch != receipt.branch
        || !safe_git_branch(expected_branch, 120)
        || !lowercase_sha(&receipt.commit_sha)
        || snapshot.head_repo.as_deref() != Some(snapshot.info.repo.as_str())
        || snapshot.is_cross_repository != Some(false)
    {
        return Err(PublicationError::Refused("invalid fix publication receipt"));
    }
    fence(host, cancel)?;
    let info = &snapshot.info;
    checkpoint(host, snapshot).await?;
    let comparison = host
        .compare(&info.repo, &info.head_sha, &receipt.commit_sha)
        .await?;
    let mut paths = comparison_paths(&comparison, &info.head_sha, &receipt.commit_sha)?;
    paths.sort_unstable();
    if paths.windows(2).any(|pair| pair[0] == pair[1]) {
        return Err(PublicationError::Refused(
            "prepared fix comparison mismatch",
        ));
    }
    checkpoint(host, snapshot).await?;
    guarded_ref(host, &info.repo, receipt, cancel).await
}
