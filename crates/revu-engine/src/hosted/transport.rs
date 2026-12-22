//! Fixed-origin GitHub App transport; typed requests cannot choose a destination.

use super::{
    admission::{AuthorizedRepo, OperatorConfig, read_private_file, valid_slug},
    contracts::{BoxFuture, HostedError, HostedResult, MAX_FILES, PrIdentity, valid_sha},
};
use reqwest::{Client, Method, StatusCode, header};
use serde_json::{Value, json};
use std::{path::PathBuf, time::Duration};

const ORIGIN: &str = "https://api.github.com";
const TIMEOUT: Duration = Duration::from_secs(30);
const MAX_BODY: usize = 8 * 1024 * 1024;
const MAX_BLOB_BODY: usize = 48 * 1024 * 1024;
pub const MAX_COMMENT_BYTES: usize = 32 * 1024;

#[derive(Clone)]
pub enum GitHubRequest {
    Pull {
        number: u64,
    },
    Compare {
        base: String,
        head: String,
    },
    Commit {
        sha: String,
    },
    Tree {
        sha: String,
    },
    Blob {
        sha: String,
    },
    CreateReview {
        number: u64,
        head: String,
        body: String,
    },
}

pub trait GitHubApi: Send + Sync {
    fn request(&self, request: GitHubRequest) -> BoxFuture<'_, HostedResult<Value>>;
}

pub struct GitHubClient<'a> {
    http: Client,
    repo: AuthorizedRepo,
    config: &'a OperatorConfig,
    token: header::HeaderValue,
}

/// Controller HTTPS only: never inherit proxies, follow redirects or retry.
pub fn strict_https_client(timeout: Duration) -> HostedResult<Client> {
    Client::builder()
        .https_only(true)
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .retry(reqwest::retry::never())
        .timeout(timeout)
        .connect_timeout(timeout.min(Duration::from_secs(10)))
        .user_agent("revu-hosted")
        .build()
        .map_err(|_| HostedError("could not initialize hosted HTTPS transport"))
}

impl<'a> GitHubClient<'a> {
    pub async fn new(config: &'a OperatorConfig, repo: &AuthorizedRepo) -> HostedResult<Self> {
        let repo = config.authorize_repo(repo)?;
        let http = strict_https_client(TIMEOUT)?;
        let app_id = config.github().app_id;
        let app_token = signed_app_token(app_id, config.github().private_key_file.clone()).await?;
        check_installation(&http, &repo, app_id, &app_token).await?;
        let pulls = if repo.post { "write" } else { "read" };
        let response = exchange(&http, &app_token, Route::post(
            format!("/app/installations/{}/access_tokens", repo.installation_id),
            json!({"repository_ids": [repo.repository_id], "permissions": {"contents": "read", "pull_requests": pulls}}),
            StatusCode::CREATED,
        )).await?;
        let token = installation_token(&response, &repo)?;
        Ok(Self {
            http,
            repo,
            config,
            token,
        })
    }

    pub fn post_authorized(&self) -> bool {
        self.repo.post
    }

    pub(super) fn reauthorize_publication(&self) -> HostedResult<()> {
        self.config.reauthorize_publication(&self.repo)
    }

    pub async fn recheck_installation(&self) -> HostedResult<()> {
        let github = self.config.github();
        let token = signed_app_token(github.app_id, github.private_key_file.clone()).await?;
        check_installation(&self.http, &self.repo, github.app_id, &token).await
    }

    pub async fn snapshot(&self, pr: u64) -> HostedResult<PrIdentity> {
        let value = self.request(GitHubRequest::Pull { number: pr }).await?;
        parse_snapshot(&value, &self.repo)
    }
}

impl GitHubApi for GitHubClient<'_> {
    fn request(&self, request: GitHubRequest) -> BoxFuture<'_, HostedResult<Value>> {
        Box::pin(async move {
            let route = repo_route(&self.repo, request)?;
            exchange(&self.http, &self.token, route).await
        })
    }
}

struct Route {
    path: String,
    body: Option<Value>,
    cap: usize,
    status: StatusCode,
}

impl Route {
    fn get(path: String) -> Self {
        Self {
            path,
            body: None,
            cap: MAX_BODY,
            status: StatusCode::OK,
        }
    }
    fn post(path: String, body: Value, status: StatusCode) -> Self {
        Self {
            path,
            body: Some(body),
            cap: MAX_BODY,
            status,
        }
    }
}

fn repo_route(repo: &AuthorizedRepo, request: GitHubRequest) -> HostedResult<Route> {
    let prefix = format!("/repos/{}", repo.slug);
    let route = match request {
        GitHubRequest::Pull { number } if number == repo.pr => {
            Route::get(format!("{prefix}/pulls/{number}"))
        }
        GitHubRequest::Compare { base, head }
            if valid_sha(&base) && valid_sha(&head) && base != head =>
        {
            Route::get(format!("{prefix}/compare/{base}...{head}"))
        }
        GitHubRequest::Commit { sha } if valid_sha(&sha) => {
            Route::get(format!("{prefix}/git/commits/{sha}"))
        }
        GitHubRequest::Tree { sha } if valid_sha(&sha) => {
            Route::get(format!("{prefix}/git/trees/{sha}"))
        }
        GitHubRequest::Blob { sha } if valid_sha(&sha) => Route {
            cap: MAX_BLOB_BODY,
            ..Route::get(format!("{prefix}/git/blobs/{sha}"))
        },
        GitHubRequest::CreateReview { number, head, body }
            if repo.post
                && number == repo.pr
                && valid_sha(&head)
                && !body.is_empty()
                && body.len() <= MAX_COMMENT_BYTES =>
        {
            Route::post(
                format!("{prefix}/pulls/{number}/reviews"),
                json!({"commit_id": head, "body": body, "event": "COMMENT"}),
                StatusCode::OK,
            )
        }
        _ => {
            return Err(HostedError(
                "hosted GitHub request outside authorized route",
            ));
        }
    };
    Ok(route)
}

async fn signed_app_token(app_id: u64, key_path: PathBuf) -> HostedResult<header::HeaderValue> {
    tokio::task::spawn_blocking(move || {
        let key = read_private_file(&key_path, 64 * 1024)?;
        let token =
            crate::github_app::sign_app_jwt(app_id, &key, chrono::Utc::now().timestamp_millis())
                .map_err(|_| HostedError("could not sign hosted GitHub App authentication"))?;
        bearer(&token)
    })
    .await
    .map_err(|_| HostedError("hosted GitHub App authentication interrupted"))?
}

async fn check_installation(
    http: &Client,
    repo: &AuthorizedRepo,
    app_id: u64,
    token: &header::HeaderValue,
) -> HostedResult<()> {
    let response = exchange(
        http,
        token,
        Route::get(format!("/repos/{}/installation", repo.slug)),
    )
    .await?;
    if response["id"].as_u64() != Some(repo.installation_id)
        || response["app_id"].as_u64() != Some(app_id)
        || !response.get("suspended_at").is_some_and(Value::is_null)
    {
        return Err(HostedError(
            "hosted GitHub App installation identity mismatch or suspended",
        ));
    }
    Ok(())
}

fn installation_token(value: &Value, repo: &AuthorizedRepo) -> HostedResult<header::HeaderValue> {
    let denied = HostedError("invalid or overbroad hosted GitHub installation token response");
    let repositories = value["repositories"]
        .as_array()
        .ok_or(HostedError(denied.0))?;
    if repositories.len() != 1
        || !matches_repo(&repositories[0], repo)
        || repositories[0]["fork"].as_bool() != Some(false)
    {
        return Err(denied);
    }
    let permissions = value["permissions"]
        .as_object()
        .ok_or(HostedError(denied.0))?;
    let pulls = if repo.post { "write" } else { "read" };
    if value["permissions"]["contents"].as_str() != Some("read")
        || value["permissions"]["pull_requests"].as_str() != Some(pulls)
        || permissions.iter().any(|(name, level)| {
            !matches!(name.as_str(), "contents" | "pull_requests")
                && !(name == "metadata" && level.as_str() == Some("read"))
        })
    {
        return Err(denied);
    }
    let expiry = value["expires_at"]
        .as_str()
        .and_then(|value| chrono::DateTime::parse_from_rfc3339(value).ok());
    if !expiry.is_some_and(|expiry| {
        expiry
            .timestamp()
            .saturating_sub(chrono::Utc::now().timestamp())
            > super::contracts::MAX_JOB_SECONDS as i64
    }) {
        return Err(denied);
    }
    bearer(value["token"].as_str().ok_or(denied)?)
}

fn parse_snapshot(value: &Value, repo: &AuthorizedRepo) -> HostedResult<PrIdentity> {
    if value["number"].as_u64() != Some(repo.pr)
        || value["state"].as_str() != Some("open")
        || !["base", "head"].iter().all(|side| {
            matches_repo(&value[side]["repo"], repo)
                && value[side]["repo"]["fork"].as_bool() == Some(false)
        })
    {
        return Err(HostedError(
            "hosted pull request is not open and same-repository",
        ));
    }
    let base = value["base"]["sha"]
        .as_str()
        .filter(|sha| valid_sha(sha))
        .ok_or(HostedError("invalid hosted pull request base"))?;
    let head = value["head"]["sha"]
        .as_str()
        .filter(|sha| valid_sha(sha) && *sha != base)
        .ok_or(HostedError("invalid hosted pull request head"))?;
    let changed_files = value["changed_files"]
        .as_u64()
        .filter(|v| (1..=MAX_FILES as u64).contains(v))
        .ok_or(HostedError(
            "hosted pull request file count missing or unsupported",
        ))? as usize;
    Ok(PrIdentity {
        installation_id: repo.installation_id,
        repository_id: repo.repository_id,
        pr: repo.pr,
        base: base.to_owned(),
        head: head.to_owned(),
        changed_files,
    })
}

fn matches_repo(value: &Value, repo: &AuthorizedRepo) -> bool {
    value["id"].as_u64() == Some(repo.repository_id)
        && value["full_name"]
            .as_str()
            .is_some_and(|slug| valid_slug(slug) && slug.eq_ignore_ascii_case(&repo.slug))
}

fn bearer(token: &str) -> HostedResult<header::HeaderValue> {
    if token.is_empty() || token.len() > 4096 || !token.bytes().all(|b| b.is_ascii_graphic()) {
        return Err(HostedError("invalid hosted GitHub credential"));
    }
    let mut header = header::HeaderValue::from_str(&format!("Bearer {token}"))
        .map_err(|_| HostedError("invalid hosted GitHub credential"))?;
    header.set_sensitive(true);
    Ok(header)
}

async fn exchange(http: &Client, token: &header::HeaderValue, route: Route) -> HostedResult<Value> {
    let method = if route.body.is_some() {
        Method::POST
    } else {
        Method::GET
    };
    let transport = || HostedError("hosted GitHub request failed or its result is uncertain");
    let mut request = http
        .request(method, format!("{ORIGIN}{}", route.path))
        .header(header::AUTHORIZATION, token.clone())
        .header(header::ACCEPT, "application/vnd.github+json")
        .header("X-GitHub-Api-Version", "2026-03-10");
    if let Some(body) = route.body {
        request = request.json(&body);
    }
    let mut response = request.send().await.map_err(|_| transport())?;
    if response.status() != route.status
        || response
            .content_length()
            .is_some_and(|n| n > route.cap as u64)
    {
        return Err(transport());
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| transport())? {
        if chunk.len() > route.cap - bytes.len() {
            return Err(transport());
        }
        bytes.extend_from_slice(&chunk);
    }
    let value: Value = serde_json::from_slice(&bytes).map_err(|_| transport())?;
    if !value.is_object() {
        return Err(transport());
    }
    Ok(value)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn repo() -> AuthorizedRepo {
        AuthorizedRepo {
            installation_id: 3,
            repository_id: 5,
            slug: "owner/repo".into(),
            pr: 7,
            post: false,
        }
    }

    fn pr() -> Value {
        let repository = json!({"id": 5, "full_name": "Owner/Repo", "fork": false});
        json!({"number": 7, "state": "open", "changed_files": 2,
            "head": {"sha": "b".repeat(40), "repo": repository},
            "base": {"sha": "a".repeat(40), "repo": repository}})
    }

    #[test]
    fn fixed_routes_reject_injection_and_unapproved_writes() {
        let repo = repo();
        assert!(repo_route(&repo, GitHubRequest::Pull { number: 8 }).is_err());
        assert!(
            repo_route(
                &repo,
                GitHubRequest::Blob {
                    sha: "https://example.invalid/x".into()
                }
            )
            .is_err()
        );
        let write = GitHubRequest::CreateReview {
            number: 7,
            head: "b".repeat(40),
            body: "Review".into(),
        };
        assert!(repo_route(&repo, write.clone()).is_err());
        let allowed = repo_route(&AuthorizedRepo { post: true, ..repo }, write).unwrap();
        assert_eq!(allowed.path, "/repos/owner/repo/pulls/7/reviews");
        assert_eq!(
            allowed.body.unwrap(),
            json!({"event": "COMMENT", "commit_id": "b".repeat(40), "body": "Review"})
        );
    }

    #[test]
    fn open_identity_requires_both_stable_ids_slugs_and_commits() {
        let snapshot = parse_snapshot(&pr(), &repo()).unwrap();
        assert_eq!(snapshot.changed_files, 2);
        let run = snapshot.new_run();
        assert!(run.is_valid());
        let mut stale = pr();
        stale["head"]["sha"] = json!("d".repeat(40));
        assert!(!parse_snapshot(&stale, &repo()).unwrap().matches(&run));
        for (pointer, value) in [
            ("/head/repo/id", json!(6)),
            ("/base/repo/full_name", json!("fork/repo")),
            ("/head/repo/fork", json!(true)),
            ("/state", json!("closed")),
            ("/changed_files", json!(101)),
            ("/number", json!(8)),
        ] {
            let mut wrong = pr();
            *wrong.pointer_mut(pointer).unwrap() = value;
            assert!(
                parse_snapshot(&wrong, &repo()).is_err(),
                "accepted {pointer}"
            );
        }
    }

    #[test]
    fn installation_credentials_are_scoped_and_not_rendered() {
        let mut response = json!({"token": "dummy-token", "expires_at": "2090-01-01T00:00:00Z",
            "permissions": {"contents": "read", "pull_requests": "read", "metadata": "read"},
            "repositories": [{"id": 5, "full_name": "owner/repo", "fork": false}]});
        let token = installation_token(&response, &repo()).unwrap();
        assert!(token.is_sensitive());
        assert!(!format!("{token:?}").contains("dummy-token"));
        response["permissions"]["issues"] = json!("write");
        assert!(installation_token(&response, &repo()).is_err());
        response["permissions"]
            .as_object_mut()
            .unwrap()
            .remove("issues");
        response["repositories"]
            .as_array_mut()
            .unwrap()
            .push(json!({"id": 6}));
        assert!(installation_token(&response, &repo()).is_err());
    }
}
