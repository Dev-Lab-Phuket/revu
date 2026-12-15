use super::{
    Cancellation, Gh, GhError, PrRef, WriteOptions, json as parse, pr_repo,
    publication::validate_body, repo_name, rest_id, slurp, transport::Request,
};
use chrono::DateTime;
use revu_core::scan::issues::{has_scan_issue_identity, scan_issue_marker};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::BTreeMap;

const ISSUE_PAGE: usize = 100;
const ISSUE_PAGES: usize = 20;
const UNRELATED_LIMIT: usize = 1_000;

#[derive(Debug, PartialEq, Eq, Deserialize)]
pub struct Issue {
    pub number: u64,
    pub title: String,
    #[serde(deserialize_with = "nullable_body")]
    pub body: String,
    pub state: String,
    pub state_reason: Option<String>,
    pub html_url: String,
    pub updated_at: String,
}
#[derive(Debug, PartialEq, Eq)]
pub struct IssueInventory {
    pub issues: Vec<Issue>,
    pub complete: bool,
}
#[derive(Default)]
pub struct IssuePatch<'a> {
    pub title: Option<&'a str>,
    pub body: Option<&'a str>,
    pub state: Option<&'a str>,
    pub state_reason: Option<&'a str>,
}
#[derive(Debug, PartialEq, Eq, Deserialize, Serialize)]
pub struct CommentAuthor {
    pub login: String,
    #[serde(rename = "type")]
    pub kind: String,
}
#[derive(Debug, PartialEq, Eq, Deserialize, Serialize)]
pub struct CommentApp {
    pub id: u64,
}
#[derive(Debug, PartialEq, Eq)]
pub struct IssueComment {
    pub id: String,
    pub body: String,
    pub author: CommentAuthor,
    pub author_association: String,
    pub performed_via_github_app: Option<CommentApp>,
    pub created_at: String,
    pub updated_at: String,
}
#[derive(Debug, PartialEq, Eq)]
pub struct Reaction {
    pub id: String,
    pub login: String,
}
#[derive(Debug, PartialEq, Eq)]
pub enum ReactionDeletion {
    Deleted,
    Missing,
}

impl Gh {
    pub async fn list_issues(&self, repo: &str) -> Result<IssueInventory, GhError> {
        let repo = repo_name(repo)?;
        let mut issues = BTreeMap::new();
        let mut unrelated = 0;
        let mut complete = false;
        'pages: for page in 1..=ISSUE_PAGES + 1 {
            let endpoint =
                format!("repos/{repo}/issues?state=all&per_page={ISSUE_PAGE}&page={page}");
            let args = ["api", "--method", "GET", &endpoint];
            let mut request = Request::new(&args, Some(&repo));
            request.output_limit = Some(1_000_000);
            let Ok(raw) = self.exec(request).await else {
                break;
            };
            let Ok(Value::Array(items)) = parse(&raw, "issue page") else {
                break;
            };
            if items.len() > ISSUE_PAGE {
                break;
            }
            if page > ISSUE_PAGES {
                complete = items.is_empty();
                break;
            }
            let short = items.len() < ISSUE_PAGE;
            for item in items {
                if let Some(pr) = item.get("pull_request").filter(|value| !value.is_null()) {
                    if !pr.is_object() {
                        break 'pages;
                    }
                    continue;
                }
                let Ok(issue) = to_issue(item) else {
                    break 'pages;
                };
                let retained = issue.body.contains("<!-- revu:managed:start -->")
                    || has_scan_issue_identity(&issue.body);
                let existing = issues.contains_key(&issue.number);
                if retained || (!existing && unrelated < UNRELATED_LIMIT) {
                    if !existing && !retained {
                        unrelated += 1;
                    }
                    issues.insert(issue.number, issue);
                }
            }
            if short {
                complete = true;
                break;
            }
        }
        Ok(IssueInventory {
            issues: issues.into_values().collect(),
            complete,
        })
    }

    pub async fn upsert_scan_issue(
        &self,
        repo: &str,
        fingerprint: &str,
        title: &str,
        body: &str,
        options: WriteOptions<'_>,
    ) -> Result<Issue, GhError> {
        let repo = repo_name(repo)?;
        let marker = scan_issue_marker(&repo, fingerprint)
            .map_err(|_| GhError::Invalid("scan issue identity"))?;
        let body = if body.contains(&marker) {
            body.to_owned()
        } else {
            format!("{body}\n\n{marker}")
        };
        let inventory = self.list_issues(&repo).await?;
        let mut matches = inventory
            .issues
            .iter()
            .filter(|issue| issue.body.to_ascii_lowercase().contains(&marker));
        if let Some(existing) = matches.next() {
            if matches.next().is_some() {
                return Err(GhError::Failed("multiple matching scan issues"));
            }
            return self
                .update_issue(
                    &repo,
                    existing.number,
                    IssuePatch {
                        title: Some(title),
                        body: Some(&body),
                        ..IssuePatch::default()
                    },
                    options,
                )
                .await;
        }
        if !inventory.complete {
            return Err(GhError::Failed("GitHub issue inventory incomplete"));
        }
        self.create_issue(&repo, title, Some(&body), options).await
    }

    pub async fn create_issue(
        &self,
        repo: &str,
        title: &str,
        body: Option<&str>,
        options: WriteOptions<'_>,
    ) -> Result<Issue, GhError> {
        let repo = repo_name(repo)?;
        issue_title(title)?;
        let ep = format!("repos/{repo}/issues");
        let title = format!("title={title}");
        let mut args = vec!["api", &ep, "--method", "POST", "-f", &title];
        let field;
        if let Some(body) = body {
            validate_body(body)?;
            field = format!("body={body}");
            args.extend(["-f", &field]);
        }
        self.issue_write(&repo, &args, options).await
    }

    pub async fn update_issue(
        &self,
        repo: &str,
        number: u64,
        patch: IssuePatch<'_>,
        options: WriteOptions<'_>,
    ) -> Result<Issue, GhError> {
        let repo = repo_name(repo)?;
        if !(1..=9_007_199_254_740_991).contains(&number) {
            return Err(GhError::Invalid("issue number"));
        }
        if let Some(title) = patch.title {
            issue_title(title)?;
        }
        if let Some(body) = patch.body {
            validate_body(body)?;
        }
        if !matches!(
            (patch.state, patch.state_reason),
            (None, None) | (Some("closed"), Some("completed"))
        ) {
            return Err(GhError::Invalid("issue state transition"));
        }
        let fields: Vec<_> = [
            ("title", patch.title),
            ("body", patch.body),
            ("state", patch.state),
            ("state_reason", patch.state_reason),
        ]
        .into_iter()
        .filter_map(|(key, val)| val.map(|val| format!("{key}={val}")))
        .collect();
        if fields.is_empty() {
            return Err(GhError::Invalid("empty issue patch"));
        }
        let ep = format!("repos/{repo}/issues/{number}");
        let mut args = vec!["api", &ep, "--method", "PATCH"];
        for field in &fields {
            args.extend(["-f", field]);
        }
        self.issue_write(&repo, &args, options).await
    }

    async fn issue_write(
        &self,
        repo: &str,
        args: &[&str],
        options: WriteOptions<'_>,
    ) -> Result<Issue, GhError> {
        let mut request = Request::new(args, Some(repo));
        request.write = Some(options);
        to_issue(parse(&self.exec(request).await?, "issue response")?)
    }

    pub async fn list_issue_comments(
        &self,
        reference: &PrRef,
        since: Option<&str>,
        cancel: Option<&Cancellation>,
    ) -> Result<Vec<IssueComment>, GhError> {
        let repo = pr_repo(reference)?;
        let endpoint = format!("repos/{repo}/issues/{}/comments", reference.number);
        let mut args = vec![
            "api",
            "--method",
            "GET",
            &endpoint,
            "--paginate",
            "--slurp",
            "-f",
            "per_page=100",
        ];
        let field;
        if let Some(since) = since {
            date(since)?;
            field = format!("since={since}");
            args.extend(["-f", &field]);
        }
        let mut request = Request::new(&args, Some(&repo));
        request.cancel = cancel;
        slurp(&self.exec(request).await?)?
            .into_iter()
            .map(to_comment)
            .collect()
    }

    pub async fn get_issue_comment(
        &self,
        reference: &PrRef,
        comment: &str,
    ) -> Result<Option<IssueComment>, GhError> {
        let repo = pr_repo(reference)?;
        let comment = rest_id(&Value::from(comment))?;
        let endpoint = format!("repos/{repo}/issues/comments/{comment}");
        match self
            .exec(Request::new(
                &["api", "--method", "GET", &endpoint],
                Some(&repo),
            ))
            .await
        {
            Ok(raw) => Ok(Some(to_comment(parse(&raw, "issue comment")?)?)),
            Err(error) if missing(&error) => Ok(None),
            Err(error) => Err(error),
        }
    }

    pub async fn post_issue_comment(
        &self,
        reference: &PrRef,
        body: &str,
        options: WriteOptions<'_>,
    ) -> Result<IssueComment, GhError> {
        let repo = pr_repo(reference)?;
        validate_body(body)?;
        let endpoint = format!("repos/{repo}/issues/{}/comments", reference.number);
        to_comment(parse(
            &self
                .mutation(
                    &repo,
                    &endpoint,
                    "POST",
                    Some(json!({"body":body})),
                    options,
                )
                .await?,
            "issue comment",
        )?)
    }

    pub async fn list_issue_comment_reactions(
        &self,
        reference: &PrRef,
        comment: &str,
        content: &str,
    ) -> Result<Vec<Reaction>, GhError> {
        let repo = pr_repo(reference)?;
        let comment = rest_id(&Value::from(comment))?;
        reaction(content)?;
        let endpoint = format!("repos/{repo}/issues/comments/{comment}/reactions");
        let content_field = format!("content={content}");
        let mut output = Vec::new();
        for page in 1..=10 {
            let raw = self
                .exec(Request::new(
                    &[
                        "api",
                        "--method",
                        "GET",
                        &endpoint,
                        "-f",
                        "per_page=10",
                        "-f",
                        &format!("page={page}"),
                        "-f",
                        &content_field,
                    ],
                    Some(&repo),
                ))
                .await?;
            let Value::Array(items) = parse(&raw, "reaction page")? else {
                return Err(GhError::Malformed("reaction page"));
            };
            if items.len() > 10 {
                return Err(GhError::Malformed("reaction page"));
            }
            let last = items.len() < 10;
            for item in items {
                let login = item["user"]["login"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .ok_or(GhError::Malformed("reaction login"))?;
                if item["content"].as_str() != Some(content) {
                    return Err(GhError::Malformed("reaction content"));
                }
                output.push(Reaction {
                    id: rest_id(&item["id"])?,
                    login: login.to_owned(),
                });
            }
            if last {
                break;
            }
        }
        Ok(output)
    }

    pub async fn add_issue_comment_reaction(
        &self,
        reference: &PrRef,
        comment: &str,
        content: &str,
        options: WriteOptions<'_>,
    ) -> Result<Option<String>, GhError> {
        let repo = pr_repo(reference)?;
        let comment = rest_id(&Value::from(comment))?;
        reaction(content)?;
        let raw = self
            .mutation(
                &repo,
                &format!("repos/{repo}/issues/comments/{comment}/reactions"),
                "POST",
                Some(json!({"content":content})),
                options,
            )
            .await?;
        let value = parse(&raw, "reaction")?;
        if !value.is_object() {
            return Err(GhError::Malformed("reaction"));
        }
        value.get("id").map(rest_id).transpose()
    }

    pub async fn delete_issue_comment_reaction(
        &self,
        reference: &PrRef,
        comment: &str,
        reaction: &str,
        options: WriteOptions<'_>,
    ) -> Result<ReactionDeletion, GhError> {
        let repo = pr_repo(reference)?;
        let comment = rest_id(&Value::from(comment))?;
        let reaction = rest_id(&Value::from(reaction))?;
        match self
            .mutation(
                &repo,
                &format!("repos/{repo}/issues/comments/{comment}/reactions/{reaction}"),
                "DELETE",
                None,
                options,
            )
            .await
        {
            Ok(_) => Ok(ReactionDeletion::Deleted),
            Err(error) if missing(&error) => Ok(ReactionDeletion::Missing),
            Err(error) => Err(error),
        }
    }
}

fn missing(error: &GhError) -> bool {
    matches!(error, GhError::Exit { detail, .. } if detail.contains("HTTP 404"))
}
fn reaction(value: &str) -> Result<(), GhError> {
    if matches!(value, "eyes" | "+1" | "confused") {
        Ok(())
    } else {
        Err(GhError::Invalid("reaction"))
    }
}
fn issue_title(title: &str) -> Result<(), GhError> {
    if title.trim().is_empty() || title.len() > 256 || revu_core::control::has_ascii_control(title)
    {
        return Err(GhError::Invalid("issue title"));
    }
    Ok(())
}
fn date(value: &str) -> Result<(), GhError> {
    DateTime::parse_from_rfc3339(value)
        .map(|_| ())
        .map_err(|_| GhError::Invalid("timestamp"))
}
fn nullable_body<'de, D: serde::Deserializer<'de>>(de: D) -> Result<String, D::Error> {
    Ok(Option::<String>::deserialize(de)?.unwrap_or_default())
}
fn to_issue(value: Value) -> Result<Issue, GhError> {
    let issue: Issue = serde_json::from_value(value).map_err(|_| GhError::Malformed("issue"))?;
    if issue.number == 0
        || !matches!(issue.state.as_str(), "open" | "closed")
        || issue
            .state_reason
            .as_deref()
            .is_some_and(|state| !matches!(state, "completed" | "not_planned" | "reopened"))
        || issue.html_url.len() > 2048
        || url::Url::parse(&issue.html_url).is_err()
    {
        return Err(GhError::Malformed("issue"));
    }
    issue_title(&issue.title)?;
    if !issue.body.is_empty() {
        validate_body(&issue.body)?;
    }
    date(&issue.updated_at)?;
    Ok(issue)
}
fn to_comment(value: Value) -> Result<IssueComment, GhError> {
    #[derive(Deserialize)]
    struct Wire {
        id: Value,
        body: String,
        user: CommentAuthor,
        author_association: String,
        performed_via_github_app: Option<CommentApp>,
        created_at: String,
        updated_at: String,
    }
    let w: Wire = serde_json::from_value(value).map_err(|_| GhError::Malformed("issue comment"))?;
    if w.user.login.is_empty()
        || w.user.kind.is_empty()
        || w.performed_via_github_app
            .as_ref()
            .is_some_and(|app| app.id == 0)
    {
        return Err(GhError::Malformed("issue comment"));
    }
    date(&w.created_at)?;
    date(&w.updated_at)?;
    Ok(IssueComment {
        id: rest_id(&w.id)?,
        body: w.body,
        author: w.user,
        author_association: w.author_association,
        performed_via_github_app: w.performed_via_github_app,
        created_at: w.created_at,
        updated_at: w.updated_at,
    })
}
