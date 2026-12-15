use super::{
    Gh, GhError, WriteOptions, json as parse, pull::safe_path, repo_name, sha, transport::Request,
};
use chrono::DateTime;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha1::{Digest, Sha1};
use std::collections::HashSet;

const DATA_LIMIT: usize = 1_048_576;
const SAFE_METHOD: &str = "GET";

#[derive(Debug, Deserialize, Serialize, PartialEq, Eq)]
pub struct CommitAuthor {
    pub name: String,
    pub email: String,
    pub date: String,
}
pub struct CommitFile<'a> {
    pub path: &'a str,
    pub mode: &'a str,
    pub text: &'a str,
}
#[derive(Debug, PartialEq, Eq)]
pub struct CreatedCommit {
    pub commit_sha: String,
    pub tree_sha: String,
    pub base_tree_sha: String,
    pub blob_count: usize,
}
#[derive(Debug, PartialEq, Eq)]
pub enum RefStatus {
    Created,
    Exists,
}
#[derive(Debug, PartialEq, Eq)]
pub struct CreatedRef {
    pub status: RefStatus,
    pub sha: String,
}
#[derive(Debug, PartialEq, Eq)]
pub struct CommitComparison {
    pub parent: String,
    pub head: String,
    pub ahead_by: u64,
    pub total_commits: u64,
    pub files: Vec<ComparedFile>,
}
#[derive(Debug, PartialEq, Eq)]
pub struct ComparedFile {
    pub path: String,
    pub previous_path: Option<String>,
    pub status: String,
}

impl Gh {
    pub async fn create_ref(
        &self,
        repo: &str,
        branch: &str,
        revision: &str,
        options: WriteOptions<'_>,
    ) -> Result<CreatedRef, GhError> {
        let repo = repo_name(repo)?;
        let revision = lowercase_sha(revision)?;
        branch_name(branch)?;
        let reference = format!("refs/heads/{branch}");
        let endpoint = format!("repos/{repo}/git/refs");
        let (value, status) = match self
            .git_data(
                &repo,
                &endpoint,
                "POST",
                Some(json!({"ref":reference,"sha":revision})),
                options,
            )
            .await
        {
            Ok(value) => (value, RefStatus::Created),
            Err(GhError::Exit { detail, .. })
                if (detail.contains("HTTP 409") || detail.contains("HTTP 422"))
                    && detail.to_ascii_lowercase().contains("already exists") =>
            {
                let value = self
                    .git_data(
                        &repo,
                        &format!("repos/{repo}/git/ref/heads/{branch}"),
                        SAFE_METHOD,
                        None,
                        options,
                    )
                    .await?;
                (value, RefStatus::Exists)
            }
            Err(error) => return Err(error),
        };
        if value["ref"].as_str() != Some(&reference) {
            return Err(GhError::Malformed("Git ref"));
        }
        if oid(&value["object"])? != revision {
            return Err(GhError::Failed("branch ref conflict"));
        }
        Ok(CreatedRef {
            status,
            sha: revision.into(),
        })
    }

    pub async fn create_commit_from_files(
        &self,
        repo: &str,
        parent: &str,
        message: &str,
        author: &CommitAuthor,
        files: &[CommitFile<'_>],
        options: WriteOptions<'_>,
    ) -> Result<CreatedCommit, GhError> {
        let repo = repo_name(repo)?;
        let parent = lowercase_sha(parent)?;
        let author_date = DateTime::parse_from_rfc3339(&author.date)
            .map_err(|_| GhError::Invalid("commit author"))?;
        if author.name.is_empty()
            || !author
                .email
                .split_once('@')
                .is_some_and(|(name, host)| !name.is_empty() && !host.is_empty())
            || author.email.contains(char::is_whitespace)
            || !author.date.ends_with('Z')
        {
            return Err(GhError::Invalid("commit author"));
        }
        if files.is_empty() || message.trim().is_empty() {
            return Err(GhError::Invalid("commit input"));
        }
        let mut paths = HashSet::new();
        for file in files {
            safe_path(file.path)?;
            if !paths.insert(file.path)
                || !matches!(file.mode, "100644" | "100755")
                || file.text.contains('\0')
            {
                return Err(GhError::Invalid("commit file"));
            }
        }
        let root = format!("repos/{repo}/git");
        let base = self
            .git_data(
                &repo,
                &format!("{root}/commits/{parent}"),
                SAFE_METHOD,
                None,
                options,
            )
            .await?;
        if oid(&base)? != parent {
            return Err(GhError::Malformed("parent commit"));
        }
        let base_tree = oid(&base["tree"])?;
        let mut tree = Vec::new();
        for file in files {
            let value = self
                .git_data(
                    &repo,
                    &format!("{root}/blobs"),
                    "POST",
                    Some(json!({"content":file.text,"encoding":"utf-8"})),
                    options,
                )
                .await
                .map_err(|error| {
                    if tree.is_empty() {
                        error
                    } else {
                        partial(error)
                    }
                })?;
            let blob = oid(&value).map_err(partial)?;
            let mut hash = Sha1::new();
            hash.update(format!("blob {}\0", file.text.len()));
            hash.update(file.text.as_bytes());
            if format!("{:x}", hash.finalize()) != blob {
                return Err(partial(GhError::Malformed("Git blob SHA mismatch")));
            }
            tree.push(json!({"path":file.path,"mode":file.mode,"type":"blob","sha":blob}));
        }
        let tree_value = self
            .git_data(
                &repo,
                &format!("{root}/trees"),
                "POST",
                Some(json!({"base_tree":base_tree,"tree":tree})),
                options,
            )
            .await
            .map_err(partial)?;
        let tree_sha = oid(&tree_value).map_err(partial)?;
        let commit = self.git_data(&repo, &format!("{root}/commits"), "POST", Some(json!({"message":message,"tree":tree_sha,"parents":[parent],"author":author,"committer":author})), options).await.map_err(partial)?;
        let malformed = || partial(GhError::Malformed("Git commit"));
        if oid(&commit["tree"]).ok() != Some(tree_sha)
            || !one_parent(&commit, parent)
            || !matches!(
                commit["verification"]["reason"].as_str(),
                Some("unsigned" | "valid")
            )
        {
            return Err(malformed());
        }
        for field in ["author", "committer"] {
            let received = &commit[field];
            let date = received["date"]
                .as_str()
                .and_then(|text| DateTime::parse_from_rfc3339(text).ok());
            if received["name"].as_str() != Some(&author.name)
                || received["email"].as_str() != Some(&author.email)
                || date != Some(author_date)
            {
                return Err(malformed());
            }
        }
        Ok(CreatedCommit {
            commit_sha: oid(&commit).map_err(partial)?.into(),
            tree_sha: tree_sha.into(),
            base_tree_sha: base_tree.into(),
            blob_count: files.len(),
        })
    }

    pub async fn compare_commits(
        &self,
        repo: &str,
        parent: &str,
        head: &str,
    ) -> Result<CommitComparison, GhError> {
        let repo = repo_name(repo)?;
        let parent = lowercase_sha(parent)?;
        let head = lowercase_sha(head)?;
        let value = self
            .git_data(
                &repo,
                &format!("repos/{repo}/compare/{parent}...{head}"),
                SAFE_METHOD,
                None,
                WriteOptions::default(),
            )
            .await?;
        let commits = value["commits"]
            .as_array()
            .ok_or(GhError::Malformed("compare commits"))?;
        if value["ahead_by"].as_u64() != Some(1)
            || value["total_commits"].as_u64() != Some(1)
            || commits.len() != 1
        {
            return Err(GhError::Failed(
                "gh compareCommits is not exactly one commit ahead",
            ));
        }
        if oid(&commits[0])? != head || !one_parent(&commits[0], parent) {
            return Err(GhError::Malformed("compare ancestry"));
        }
        let files = value["files"]
            .as_array()
            .filter(|files| files.len() <= 100)
            .ok_or(GhError::Malformed("compare files"))?;
        let mut paths = HashSet::new();
        let files = files
            .iter()
            .map(|file| {
                let path = file["filename"]
                    .as_str()
                    .ok_or(GhError::Malformed("compare filename"))?;
                safe_path(path)?;
                if !paths.insert(path) {
                    return Err(GhError::Malformed("duplicate compare path"));
                }
                let status = match file["status"].as_str() {
                    Some("removed" | "deleted") => "deleted",
                    Some(status @ ("added" | "modified" | "renamed" | "copied")) => status,
                    _ => return Err(GhError::Malformed("compare file status")),
                };
                let previous_path = file
                    .get("previous_filename")
                    .map(|value| {
                        let path = value
                            .as_str()
                            .ok_or(GhError::Malformed("compare previous filename"))?;
                        safe_path(path)?;
                        Ok(path.to_owned())
                    })
                    .transpose()?;
                Ok(ComparedFile {
                    path: path.into(),
                    previous_path,
                    status: status.into(),
                })
            })
            .collect::<Result<_, GhError>>()?;
        Ok(CommitComparison {
            parent: parent.into(),
            head: head.into(),
            ahead_by: 1,
            total_commits: 1,
            files,
        })
    }

    async fn git_data(
        &self,
        repo: &str,
        endpoint: &str,
        method: &str,
        body: Option<Value>,
        options: WriteOptions<'_>,
    ) -> Result<Value, GhError> {
        let mut args = vec!["api", endpoint, "--method", method];
        if body.is_some() {
            args.extend(["--input", "-"]);
        }
        let mut request = Request::new(&args, Some(repo));
        request.output_limit = Some(DATA_LIMIT);
        request.cancel = options.cancellation;
        if method != SAFE_METHOD {
            request.write = Some(options);
        }
        request.input = body.map(|value| value.to_string().into_bytes());
        parse(&self.exec(request).await?, "Git Data")
    }
}

fn branch_name(value: &str) -> Result<(), GhError> {
    if value.is_empty()
        || value.starts_with("refs/")
        || value.contains("..")
        || value.contains("@{")
        || value == "@"
        || value
            .split('/')
            .any(|part| part.is_empty() || part.starts_with('.') || part.ends_with(".lock"))
        || value.ends_with('.')
        || !value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._/-".contains(&b))
    {
        return Err(GhError::Invalid("branch"));
    }
    Ok(())
}
fn lowercase_sha(value: &str) -> Result<&str, GhError> {
    if sha(value)? != value {
        return Err(GhError::Invalid("SHA"));
    }
    Ok(value)
}
fn oid(value: &Value) -> Result<&str, GhError> {
    value["sha"]
        .as_str()
        .and_then(|oid| lowercase_sha(oid).ok())
        .ok_or(GhError::Malformed("Git object SHA"))
}
fn one_parent(value: &Value, parent: &str) -> bool {
    value["parents"]
        .as_array()
        .is_some_and(|parents| parents.len() == 1 && oid(&parents[0]).ok() == Some(parent))
}
fn partial(source: GhError) -> GhError {
    GhError::Partial {
        effect: "Git objects",
        source: Box::new(source),
    }
}
