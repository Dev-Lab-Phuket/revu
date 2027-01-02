use super::{
    Gh, GhError, PrInfo, PrRef, ProviderError, VcsProvider, json, pr_repo, repo_name, sha,
    transport::Request,
};
use crate::diff::parse::safe_tree_path;
use crate::input::git::{Git, GitOptions, check_cancelled, is_git_object_id};
use crate::input::pr::base_recovery::has_commit;
use crate::input::pr_provider::FetchResult;
use revu_core::path::parse_github_origin;
use serde::Deserialize;
use serde_json::{Value, json};
use std::{collections::HashSet, future::Future, path::Path, time::Duration};

pub(crate) const PR_FIELDS: &str = "number,baseRefName,baseRefOid,headRefName,headRefOid,author,headRepository,headRepositoryOwner,isCrossRepository,isDraft,state";
const OPEN_PULLS_QUERY: &str = r#"query RevuOpenPulls($owner: String!, $name: String!, $after: String) {
  repository(owner: $owner, name: $name) {
    pullRequests(first: 100, after: $after, states: [OPEN], orderBy: {field: CREATED_AT, direction: DESC}) {
      pageInfo { hasNextPage endCursor }
      nodes { number baseRefName baseRefOid headRefName headRefOid author { login }
        headRepository { name nameWithOwner } headRepositoryOwner { login } isCrossRepository isDraft state }
    }
  }
}"#;
const GIT_TIMEOUT: Duration = Duration::from_secs(30);
const EXCERPT_LIMIT: usize = 12_000;
const CONTENT_LIMIT: usize = 1_048_576;

#[derive(Debug, PartialEq, Eq)]
pub struct PullRequest {
    pub info: PrInfo,
    pub head_repo: Option<String>,
    pub head_ref: String,
    pub author: String,
    pub is_cross_repository: Option<bool>,
    pub is_draft: Option<bool>,
    pub state: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PullWire {
    number: u64,
    base_ref_name: String,
    base_ref_oid: String,
    head_ref_name: String,
    head_ref_oid: String,
    author: Author,
    head_repository: Option<Value>,
    head_repository_owner: Option<Value>,
    is_cross_repository: Option<bool>,
    is_draft: Option<bool>,
    state: Option<String>,
}
#[derive(Deserialize)]
struct Author {
    login: String,
}

impl Gh {
    pub async fn pull_request(&self, reference: &PrRef) -> Result<PullRequest, GhError> {
        let repo = pr_repo(reference)?;
        let raw = self
            .exec(Request::new(
                &[
                    "pr",
                    "view",
                    &reference.number.to_string(),
                    "--repo",
                    &repo,
                    "--json",
                    PR_FIELDS,
                ],
                Some(&repo),
            ))
            .await?;
        let pull = parse_pull(&repo, json(&raw, "PR metadata")?)?;
        if pull.info.number != reference.number {
            return Err(GhError::Malformed("PR number mismatch"));
        }
        Ok(pull)
    }

    pub async fn open_pull_requests(
        &self,
        repo: &str,
        author: Option<&str>,
    ) -> Result<Vec<PullRequest>, GhError> {
        let repo = repo_name(repo)?;
        let (owner, name) = repo.split_once('/').expect("validated repository");
        let viewer = if author == Some("@me") {
            Some(self.current_user().await?)
        } else {
            None
        };
        let author = viewer.as_deref().or(author).filter(|name| !name.is_empty());
        let mut pulls = Vec::new();
        let mut cursors = HashSet::new();
        let mut after = None;
        loop {
            let value = self
                .graphql(
                    &repo,
                    OPEN_PULLS_QUERY,
                    json!({"owner": owner, "name": name, "after": after}),
                    None,
                    None,
                )
                .await?;
            let connection = &value["data"]["repository"]["pullRequests"];
            let nodes = connection["nodes"]
                .as_array()
                .ok_or(GhError::Malformed("PR list"))?;
            for node in nodes {
                if author.is_none_or(|name| {
                    node["author"]["login"]
                        .as_str()
                        .is_some_and(|login| login.eq_ignore_ascii_case(name))
                }) {
                    pulls.push(parse_pull(&repo, node.clone())?);
                }
            }
            match connection["pageInfo"]["hasNextPage"].as_bool() {
                Some(false) => return Ok(pulls),
                Some(true) => {
                    let cursor = connection["pageInfo"]["endCursor"]
                        .as_str()
                        .filter(|cursor| !cursor.is_empty() && cursors.insert(cursor.to_string()))
                        .ok_or(GhError::Malformed("PR list cursor"))?;
                    after = Some(cursor.to_owned());
                }
                None => return Err(GhError::Malformed("PR list pagination")),
            }
        }
    }

    pub async fn current_pr_number(
        &self,
        checkout: &Path,
        repo: Option<&str>,
    ) -> Result<u64, GhError> {
        let repo = repo
            .map(repo_name)
            .transpose()?
            .or_else(|| self.default_repo.clone());
        let mut request = Request::new(
            &["pr", "view", "--json", "number", "--jq", ".number"],
            repo.as_deref(),
        );
        request.cwd = Some(checkout);
        self.exec(request)
            .await?
            .trim()
            .parse::<u64>()
            .ok()
            .filter(|number| (1..=9_007_199_254_740_991).contains(number))
            .ok_or(GhError::Failed(
                "current branch is not associated with a PR",
            ))
    }

    pub async fn select_pull(
        &self,
        explicit: Option<&PrRef>,
        checkout: &Path,
        git: &Git,
    ) -> Result<PullRequest, ProviderError> {
        if let Some(reference) = explicit {
            return Ok(self.pull_request(reference).await?);
        }
        let origin = git
            .text(
                checkout,
                &["config", "--get", "remote.origin.url"],
                git_bounds(4096),
            )?
            .ok_or(GhError::Failed("Git origin unavailable"))?;
        let repo = parse_github_origin(&origin)?;
        let number = self.current_pr_number(checkout, Some(&repo)).await?;
        Ok(self.pull_request(&PrRef { repo, number }).await?)
    }

    pub async fn pr_diff(&self, reference: &PrRef) -> Result<String, GhError> {
        let repo = pr_repo(reference)?;
        self.exec(Request::new(
            &[
                "pr",
                "diff",
                &reference.number.to_string(),
                "--patch",
                "--repo",
                &repo,
            ],
            Some(&repo),
        ))
        .await
    }

    pub async fn collaborator_permission(
        &self,
        reference: &PrRef,
        login: &str,
    ) -> Result<CollaboratorPermission, GhError> {
        let repo = pr_repo(reference)?;
        let bytes = login.as_bytes();
        if !(1..=39).contains(&bytes.len())
            || !bytes[0].is_ascii_alphanumeric()
            || !bytes[bytes.len() - 1].is_ascii_alphanumeric()
            || !bytes
                .iter()
                .all(|b| b.is_ascii_alphanumeric() || *b == b'-')
        {
            return Err(GhError::Invalid("login"));
        }
        let raw = self
            .exec(Request::new(
                &[
                    "api",
                    &format!("repos/{repo}/collaborators/{login}/permission"),
                ],
                Some(&repo),
            ))
            .await?;
        match json(&raw, "collaborator permission")?["permission"].as_str() {
            Some("none") => Ok(CollaboratorPermission::None),
            Some("read") => Ok(CollaboratorPermission::Read),
            Some("triage") => Ok(CollaboratorPermission::Triage),
            Some("write") => Ok(CollaboratorPermission::Write),
            Some("maintain") => Ok(CollaboratorPermission::Maintain),
            Some("admin") => Ok(CollaboratorPermission::Admin),
            _ => Err(GhError::Malformed("collaborator permission")),
        }
    }

    pub async fn original_ref_excerpt(
        &self,
        reference: &PrRef,
        options: OriginalRef<'_>,
    ) -> Result<OriginalExcerpt, GhError> {
        let repo = pr_repo(reference)?;
        let revision = sha(options.sha)?;
        safe_path(options.path)?;
        if options.line == 0 {
            return Err(GhError::Invalid("original_line"));
        }
        let mut excerpt = OriginalExcerpt {
            status: ExcerptStatus::Error,
            path: options.path.to_owned(),
            sha: revision.clone(),
            original_line: options.line,
            start_line: options.line,
            end_line: options.line,
            text: String::new(),
            note: None,
        };
        let local = options.checkout.and_then(|(git, checkout)| {
            git.for_pull_request()
                .bytes(
                    checkout,
                    &["show", &format!("{revision}:{}", options.path)],
                    git_bounds(CONTENT_LIMIT),
                )
                .ok()
                .flatten()
        });
        let raw = match local {
            Some(bytes) => String::from_utf8(bytes).ok(),
            None => {
                let encoded: Vec<_> = options
                    .path
                    .split('/')
                    .map(|part| {
                        url::form_urlencoded::byte_serialize(part.as_bytes())
                            .collect::<String>()
                            .replace('+', "%20")
                    })
                    .collect();
                let endpoint = format!("repos/{repo}/contents/{}", encoded.join("/"));
                let reference = format!("ref={revision}");
                let args = [
                    "api",
                    &endpoint,
                    "-H",
                    "Accept: application/vnd.github.raw",
                    "--method",
                    "GET",
                    "-f",
                    &reference,
                ];
                self.exec(Request::new(&args, Some(&repo))).await.ok()
            }
        };
        let Some(raw) = raw.filter(|raw| !raw.contains('\0')) else {
            excerpt.note = Some("could not read exact revision".into());
            return Ok(excerpt);
        };
        let lines: Vec<_> = raw
            .split('\n')
            .map(|line| line.strip_suffix('\r').unwrap_or(line))
            .collect();
        if options.line > lines.len() {
            excerpt.status = ExcerptStatus::Missing;
            excerpt.note = Some("line missing".into());
            return Ok(excerpt);
        }
        let radius = options.radius.unwrap_or(3).min(20);
        excerpt.start_line = options.line.saturating_sub(radius).max(1);
        excerpt.end_line = options.line.saturating_add(radius).min(lines.len());
        let text = lines[excerpt.start_line - 1..excerpt.end_line]
            .iter()
            .enumerate()
            .map(|(offset, line)| format!("{}: {line}", excerpt.start_line + offset))
            .collect::<Vec<_>>()
            .join("\n");
        if text.encode_utf16().count() > EXCERPT_LIMIT {
            excerpt.status = ExcerptStatus::Truncated;
            excerpt.text = revu_core::control::utf16_prefix(&text, EXCERPT_LIMIT);
            excerpt.note = Some("excerpt truncated".into());
        } else {
            excerpt.status = ExcerptStatus::Ok;
            excerpt.text = text;
        }
        Ok(excerpt)
    }

    fn run_provider<T: Send>(
        future: impl Future<Output = Result<T, GhError>> + Send,
    ) -> Result<T, ProviderError> {
        // This existing preparer seam is synchronous. Do not nest block_on on
        // a caller's runtime; keep the translation isolated in an owned thread.
        std::thread::scope(|scope| {
            scope
                .spawn(|| {
                    let runtime = tokio::runtime::Builder::new_current_thread()
                        .enable_all()
                        .build()?;
                    runtime.block_on(future).map_err(Into::into)
                })
                .join()
                .map_err(|_| GhError::Failed("PR provider interrupted"))?
        })
    }
}

impl VcsProvider for Gh {
    fn pr_info(&self, reference: &PrRef) -> Result<PrInfo, ProviderError> {
        Ok(Self::run_provider(self.pull_request(reference))?.info)
    }

    fn fetch_git(&self, info: &PrInfo, repo: &Path, git: &Git, opt: GitOptions<'_>) -> FetchResult {
        let Some(app) = &self.app else {
            return Ok(git.clone());
        };
        let mut opt = opt;
        opt.timeout.get_or_insert(GIT_TIMEOUT);
        let pr_git = git.for_pull_request();
        let both_present = [&info.head_sha, &info.base_sha].into_iter().all(|oid| {
            let oid = oid.to_ascii_lowercase();
            is_git_object_id(&oid) && matches!(has_commit(&pr_git, repo, &oid, opt), Ok(true))
        });
        check_cancelled(opt.cancelled)?;
        if both_present {
            // An unexpected fetch must fail rather than use a personal login.
            return Ok(git.for_app_fetch(&self.env, &info.repo, ""));
        }
        let token = Self::run_provider(Self::app_token(app.as_ref(), &info.repo))?;
        Ok(git.for_app_fetch(&self.env, &info.repo, &token))
    }
    fn fetch_head(
        &self,
        info: &PrInfo,
        repo: &Path,
        git: &Git,
        options: GitOptions<'_>,
    ) -> Result<(), ProviderError> {
        if options.cancelled.is_some_and(|check| check()) {
            return Err(GhError::Cancelled.into());
        }
        let revision = sha(&info.head_sha)?;
        let git = git.for_pull_request();
        let options = GitOptions {
            timeout: Some(options.timeout.unwrap_or(GIT_TIMEOUT)),
            ..options
        };
        if !matches!(git.resolve_commit(repo, &revision, options), Ok(ref resolved) if *resolved == revision)
        {
            if options.cancelled.is_some_and(|check| check()) {
                return Err(GhError::Cancelled.into());
            }
            // GitHub exposes fork PR heads through the base repository. Do not use
            // the current ref tip until the originally advertised object is present.
            let refspec = format!("refs/pull/{}/head", info.number);
            let fetch = |target| {
                git.bytes(
                    repo,
                    &[
                        "fetch",
                        "--no-tags",
                        "--no-write-fetch-head",
                        "--no-recurse-submodules",
                        git.fetch_address(),
                        target,
                    ],
                    options,
                )
            };
            match fetch(&revision) {
                Ok(Some(_)) => (),
                Err(error) if error.is_cancelled() => return Err(error.into()),
                _ => {
                    fetch(&refspec)?
                        .ok_or(GhError::Failed("PR fetch exceeded its output limit"))?;
                }
            }
            if git.resolve_commit(repo, &revision, options)? != revision {
                return Err(GhError::Failed("pinned PR head is unavailable").into());
            }
        }
        Ok(())
    }

    fn checkout_worktree(
        &self,
        info: &PrInfo,
        cwd: &Path,
        repo: &Path,
        git: &Git,
        options: GitOptions<'_>,
    ) -> Result<(), ProviderError> {
        let revision = sha(&info.head_sha)?;
        let options = GitOptions {
            timeout: Some(options.timeout.unwrap_or(GIT_TIMEOUT)),
            ..options
        };
        crate::input::worktree::populate_pr_worktree(git, repo, cwd, &revision, options)?;
        Ok(())
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum CollaboratorPermission {
    None,
    Read,
    Triage,
    Write,
    Maintain,
    Admin,
}

pub struct OriginalRef<'a> {
    pub sha: &'a str,
    pub path: &'a str,
    pub line: usize,
    pub checkout: Option<(&'a Git, &'a Path)>,
    pub radius: Option<usize>,
}

#[derive(Debug, PartialEq, Eq)]
pub enum ExcerptStatus {
    Ok,
    Missing,
    Error,
    Truncated,
}
#[derive(Debug, PartialEq, Eq)]
pub struct OriginalExcerpt {
    pub status: ExcerptStatus,
    pub path: String,
    pub sha: String,
    pub original_line: usize,
    pub start_line: usize,
    pub end_line: usize,
    pub text: String,
    pub note: Option<String>,
}

pub(super) fn safe_path(path: &str) -> Result<(), GhError> {
    if !safe_tree_path(path) {
        return Err(GhError::Invalid("repository path"));
    }
    Ok(())
}
fn git_bounds(limit: usize) -> GitOptions<'static> {
    GitOptions {
        stdout_limit: Some(limit),
        timeout: Some(GIT_TIMEOUT),
        ..Default::default()
    }
}
fn parse_pull(repo: &str, value: Value) -> Result<PullRequest, GhError> {
    let wire: PullWire =
        serde_json::from_value(value).map_err(|_| GhError::Malformed("PR metadata"))?;
    if !(1..=9_007_199_254_740_991).contains(&wire.number)
        || wire.base_ref_name.is_empty()
        || wire.head_ref_name.is_empty()
        || wire.author.login.is_empty()
        || wire
            .state
            .as_deref()
            .is_some_and(|state| !matches!(state, "OPEN" | "CLOSED" | "MERGED"))
    {
        return Err(GhError::Malformed("PR metadata"));
    }
    let malformed = GhError::Malformed("PR head repository evidence is inconsistent");
    let mut head_repo = None;
    if let (Some(head), Some(owner), Some(cross)) = (
        &wire.head_repository,
        &wire.head_repository_owner,
        wire.is_cross_repository,
    ) && let (Some(name), Some(login)) = (
        head["name"].as_str().filter(|s| !s.is_empty()),
        owner["login"].as_str().filter(|s| !s.is_empty()),
    ) {
        let target = repo_name(&format!("{login}/{name}"))?;
        if head["nameWithOwner"]
            .as_str()
            .is_some_and(|name| !name.eq_ignore_ascii_case(&target))
            || head["owner"]["login"]
                .as_str()
                .is_some_and(|name| !name.eq_ignore_ascii_case(login))
            || cross != (target != repo)
        {
            return Err(malformed);
        }
        if head["owner"].is_null()
            || head["owner"]["login"]
                .as_str()
                .is_some_and(|name| !name.is_empty())
        {
            head_repo = Some(target);
        }
    }
    Ok(PullRequest {
        info: PrInfo {
            repo: repo.into(),
            number: wire.number,
            head_sha: sha(&wire.head_ref_oid)?,
            base_sha: sha(&wire.base_ref_oid)?,
            base_ref: wire.base_ref_name,
        },
        is_cross_repository: head_repo.as_ref().and(wire.is_cross_repository),
        head_repo,
        head_ref: wire.head_ref_name,
        author: wire.author.login,
        is_draft: wire.is_draft,
        state: wire.state,
    })
}
