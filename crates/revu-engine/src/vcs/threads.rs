use super::{Cancellation, Gh, GhError, PrRef, pr_repo, sha};
use crate::output::github::strip_agent_prompt;
use revu_core::control::utf16_prefix;
use serde_json::{Value, json};
use std::collections::HashSet;

const THREAD_LIMIT: usize = 400;
const COMMENTS_LIMIT: usize = 1_000;
const PAGE_LIMIT: usize = 100;
const MARKED_QUERY: &str = r#"query RevuReviewThreads($owner: String!, $name: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $name) { pullRequest(number: $number) {
    reviewThreads(first: 100, after: $after) { pageInfo { hasNextPage endCursor }
      nodes { id isResolved viewerCanResolve path line startLine comments(first: 100) {
        pageInfo { hasNextPage endCursor }
        nodes { id body createdAt path originalLine originalStartLine originalCommit { oid } author { __typename login } }
      } }
    }
  } }
}"#;
const ALL_QUERY: &str = r#"query RevuAllReviewThreads($owner: String!, $name: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $name) { pullRequest(number: $number) {
    headRefOid baseRefOid
    reviewThreads(first: 100, after: $after) { pageInfo { hasNextPage endCursor }
      nodes { id isResolved isOutdated path line startLine diffSide originalLine originalStartLine
        comments(first: 100) { pageInfo { hasNextPage endCursor }
          nodes { id body isMinimized author { __typename login } originalCommit { oid } }
        }
      }
    }
  } }
}"#;
const COMMENTS_QUERY: &str = r#"query RevuReviewThreadComments($id: ID!, $after: String) {
  node(id: $id) { ... on PullRequestReviewThread { comments(first: 100, after: $after) {
    pageInfo { hasNextPage endCursor }
    nodes { id body isMinimized author { __typename login } originalCommit { oid } }
  } } }
}"#;

#[derive(Debug, PartialEq, Eq)]
pub struct ThreadComment {
    pub id: String,
    pub body: String,
    pub author: String,
    pub author_type: String,
    pub created_at: Option<String>,
    pub path: Option<String>,
    pub original_line: Option<u64>,
    pub original_start_line: Option<u64>,
    pub original_commit_id: Option<String>,
}
#[derive(Debug, PartialEq, Eq)]
pub struct ReviewThread {
    pub id: String,
    pub fingerprint: Option<String>,
    pub file: Option<String>,
    pub line: Option<u64>,
    pub start_line: Option<u64>,
    pub original_line: Option<u64>,
    pub original_start_line: Option<u64>,
    pub original_commit: Option<String>,
    pub side: Option<String>,
    pub resolved: bool,
    pub outdated: bool,
    pub minimized: bool,
    pub viewer_can_resolve: Option<bool>,
    pub comments: Vec<ThreadComment>,
}
#[derive(Debug, PartialEq, Eq)]
pub struct MarkedThreads {
    pub status: &'static str,
    pub threads: Vec<ReviewThread>,
    pub notes: Vec<&'static str>,
}
#[derive(Debug, PartialEq, Eq)]
pub struct AllThreads {
    pub complete: bool,
    pub reasons: Vec<&'static str>,
    pub repo: String,
    pub pr: u64,
    pub head_sha: Option<String>,
    pub base_sha: Option<String>,
    pub threads: Vec<ReviewThread>,
}

impl Gh {
    pub async fn list_threads(&self, reference: &PrRef) -> Result<MarkedThreads, GhError> {
        let repo = pr_repo(reference)?;
        let mut notes = Vec::new();
        let mut threads = Vec::new();
        let mut after = None;
        let mut comment_total = 0;
        'pages: for page in 0..5 {
            let value = self
                .thread_page(
                    &repo,
                    reference.number,
                    MARKED_QUERY,
                    after.as_deref(),
                    None,
                )
                .await?;
            let conn = &pr(&value)["reviewThreads"];
            let nodes = conn["nodes"]
                .as_array()
                .ok_or(GhError::Malformed("listThreads"))?;
            for node in nodes {
                if node.is_null() || threads.len() >= THREAD_LIMIT {
                    note(&mut notes, "thread cap reached");
                    break 'pages;
                }
                let mut comments = Vec::new();
                let mut seen = HashSet::new();
                for item in node["comments"]["nodes"].as_array().into_iter().flatten() {
                    match parse_comment(item, true) {
                        Some(comment) if seen.insert(comment.id.clone()) => comments.push(comment),
                        Some(_) => (),
                        None => note(&mut notes, "malformed comment skipped"),
                    }
                }
                if node["comments"]["pageInfo"]["hasNextPage"].as_bool() == Some(true) {
                    note(&mut notes, "comment page cap reached");
                }
                comment_total += comments.len();
                if comment_total > COMMENTS_LIMIT {
                    note(&mut notes, "comment cap reached");
                    break 'pages;
                }
                let Some(fp) = comments
                    .iter()
                    .find_map(|comment| fingerprint(&comment.body))
                else {
                    continue;
                };
                let mut thread = parse_thread(node, comments);
                thread.fingerprint = Some(fp);
                thread.file = thread
                    .file
                    .filter(|path| !path.is_empty())
                    .or_else(|| thread.comments.first().and_then(|c| c.path.clone()))
                    .or_else(|| Some(String::new()));
                thread.line = thread
                    .start_line
                    .or(thread.line)
                    .or_else(|| {
                        thread
                            .comments
                            .first()
                            .and_then(|c| c.original_start_line.or(c.original_line))
                    })
                    .or(Some(0));
                threads.push(thread);
            }
            if conn["pageInfo"]["hasNextPage"].as_bool() != Some(true) {
                break;
            }
            after = string(&conn["pageInfo"]["endCursor"]);
            if page == 4 {
                note(&mut notes, "thread page cap reached");
            }
        }
        Ok(MarkedThreads {
            status: if notes.is_empty() { "ok" } else { "partial" },
            threads,
            notes,
        })
    }

    pub async fn list_all_threads(
        &self,
        reference: &PrRef,
        cancel: Option<&Cancellation>,
    ) -> Result<AllThreads, GhError> {
        let repo = pr_repo(reference)?;
        let mut result = AllThreads {
            complete: false,
            reasons: Vec::new(),
            repo: repo.clone(),
            pr: reference.number,
            head_sha: None,
            base_sha: None,
            threads: Vec::new(),
        };
        let mut cursors = HashSet::new();
        let mut after = None;
        let mut comment_total = 0;
        'pages: for page in 0..PAGE_LIMIT {
            let value = match self
                .thread_page(&repo, reference.number, ALL_QUERY, after.as_deref(), cancel)
                .await
            {
                Ok(value) => value,
                Err(error) => {
                    result.reasons.push(reason(error));
                    break;
                }
            };
            let pr = pr(&value);
            let conn = &pr["reviewThreads"];
            let Some(nodes) = conn["nodes"].as_array() else {
                result.reasons.push("malformed response");
                break;
            };
            if let Some(reason) =
                revision_check(pr, result.head_sha.as_deref(), result.base_sha.as_deref())
            {
                result.reasons.push(reason);
                break;
            }
            if result.head_sha.is_none() {
                result.head_sha = revision(pr, "headRefOid");
                result.base_sha = revision(pr, "baseRefOid");
            }
            for node in nodes {
                if cancel.is_some_and(Cancellation::is_cancelled) {
                    result.reasons.push("aborted");
                    break 'pages;
                }
                if node["id"].as_str().is_none()
                    || root(node)
                        .get("originalCommit")
                        .and_then(|v| v.get("oid"))
                        .is_some_and(|oid| oid.as_str().and_then(|oid| sha(oid).ok()).is_none())
                {
                    result.reasons.push("malformed node");
                    continue;
                }
                let mut comments = Vec::new();
                let stop = self
                    .all_comments(
                        &repo,
                        node,
                        cancel,
                        &mut comments,
                        &mut comment_total,
                        &mut result.reasons,
                    )
                    .await;
                result.threads.push(parse_thread(node, comments));
                if stop {
                    break 'pages;
                }
                if result.threads.len() >= THREAD_LIMIT {
                    result.reasons.push("thread cap reached");
                    break 'pages;
                }
            }
            match next_cursor(conn, &mut cursors) {
                Ok(Some(cursor)) => after = Some(cursor),
                Ok(None) => break,
                Err(reason) => {
                    result.reasons.push(reason);
                    break;
                }
            }
            if page + 1 == PAGE_LIMIT {
                result.reasons.push("page cap reached");
            }
        }
        if result.reasons.is_empty() {
            match self
                .thread_page(&repo, reference.number, ALL_QUERY, None, cancel)
                .await
            {
                Ok(value) => {
                    if let Some(reason) = revision_check(
                        pr(&value),
                        result.head_sha.as_deref(),
                        result.base_sha.as_deref(),
                    ) {
                        result.reasons.push(reason);
                    }
                }
                Err(error) => result.reasons.push(reason(error)),
            }
        }
        if cancel.is_some_and(Cancellation::is_cancelled) && !result.reasons.contains(&"aborted") {
            result.reasons.push("aborted");
        }
        result.complete = result.reasons.is_empty();
        Ok(result)
    }

    async fn all_comments(
        &self,
        repo: &str,
        node: &Value,
        cancel: Option<&Cancellation>,
        comments: &mut Vec<ThreadComment>,
        total: &mut usize,
        reasons: &mut Vec<&'static str>,
    ) -> bool {
        let mut seen = HashSet::new();
        let mut cursors = HashSet::new();
        let mut conn = node["comments"].clone();
        for page in 0..PAGE_LIMIT {
            let Some(items) = conn["nodes"].as_array() else {
                reasons.push("malformed node");
                return false;
            };
            for item in items {
                let Some(comment) = parse_comment(item, false) else {
                    reasons.push("malformed node");
                    continue;
                };
                if seen.insert(comment.id.clone()) {
                    if *total >= COMMENTS_LIMIT {
                        reasons.push("comment cap reached");
                        return true;
                    }
                    *total += 1;
                    comments.push(comment);
                }
            }
            // Older captures return the root-only connection without pageInfo.
            if page == 0 && conn.get("pageInfo").is_none() {
                return false;
            }
            let cursor = match next_cursor(&conn, &mut cursors) {
                Ok(Some(cursor)) => cursor,
                Ok(None) => return false,
                Err(reason) => {
                    reasons.push(reason);
                    return false;
                }
            };
            if page + 1 == PAGE_LIMIT {
                reasons.push("comment page cap reached");
                return false;
            }
            if *total >= COMMENTS_LIMIT {
                reasons.push("comment cap reached");
                return true;
            }
            match self
                .graphql(
                    repo,
                    COMMENTS_QUERY,
                    json!({"id":node["id"],"after":cursor}),
                    None,
                    cancel,
                )
                .await
            {
                Ok(value) => conn = value["data"]["node"]["comments"].clone(),
                Err(error) => {
                    let why = reason(error);
                    reasons.push(why);
                    return why == "aborted";
                }
            }
        }
        false
    }

    async fn thread_page(
        &self,
        repo: &str,
        number: u64,
        query: &str,
        after: Option<&str>,
        cancel: Option<&Cancellation>,
    ) -> Result<Value, GhError> {
        let (owner, name) = repo.split_once('/').expect("validated repository");
        self.graphql(
            repo,
            query,
            json!({"owner":owner,"name":name,"number":number,"after":after}),
            None,
            cancel,
        )
        .await
    }
}
fn note(notes: &mut Vec<&'static str>, value: &'static str) {
    if notes.len() < 10 && !notes.contains(&value) {
        notes.push(value);
    }
}
fn pr(value: &Value) -> &Value {
    &value["data"]["repository"]["pullRequest"]
}
fn root(node: &Value) -> &Value {
    &node["comments"]["nodes"][0]
}
fn string(value: &Value) -> Option<String> {
    value.as_str().map(str::to_owned)
}
fn line(value: &Value) -> Option<u64> {
    value
        .as_u64()
        .filter(|value| (1..=9_007_199_254_740_991).contains(value))
}
fn reason(error: GhError) -> &'static str {
    if matches!(error, GhError::Cancelled) {
        "aborted"
    } else {
        "api error"
    }
}
fn revision(value: &Value, field: &str) -> Option<String> {
    value[field].as_str().and_then(|value| sha(value).ok())
}
fn revision_check(value: &Value, head: Option<&str>, base: Option<&str>) -> Option<&'static str> {
    let (Some(current_head), Some(current_base)) =
        (revision(value, "headRefOid"), revision(value, "baseRefOid"))
    else {
        return Some("malformed response");
    };
    if head.is_some_and(|head| head != current_head) {
        return Some("head changed");
    }
    if base.is_some_and(|base| base != current_base) {
        return Some("base changed");
    }
    None
}
fn next_cursor(conn: &Value, seen: &mut HashSet<String>) -> Result<Option<String>, &'static str> {
    match conn["pageInfo"]["hasNextPage"].as_bool() {
        Some(false) => Ok(None),
        Some(true) => {
            let cursor = conn["pageInfo"]["endCursor"]
                .as_str()
                .filter(|cursor| !cursor.is_empty())
                .ok_or("missing cursor")?;
            if !seen.insert(cursor.to_owned()) {
                return Err("repeated cursor");
            }
            Ok(Some(cursor.to_owned()))
        }
        None => Err("missing cursor"),
    }
}
fn fingerprint(body: &str) -> Option<String> {
    body.match_indices("<!-- revu:").find_map(|(index, start)| {
        let suffix = &body[index + start.len()..];
        let fingerprint = suffix.get(..40)?;
        (fingerprint
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
            && suffix.get(40..44) == Some(" -->"))
        .then(|| fingerprint.to_owned())
    })
}
fn parse_comment(item: &Value, marked: bool) -> Option<ThreadComment> {
    let id = string(&item["id"])
        .or_else(|| {
            marked
                .then(|| item["id"].as_u64().map(|id| id.to_string()))
                .flatten()
        })
        .filter(|s| !s.is_empty())?;
    let raw = item["body"].as_str()?;
    let path = string(&item["path"]);
    let created_at = string(&item["createdAt"]);
    if marked
        && (path.as_deref().is_none_or(str::is_empty)
            || created_at.as_deref().is_none_or(str::is_empty))
    {
        return None;
    }
    let body = if marked {
        utf16_prefix(raw, 60_000)
    } else {
        utf16_prefix(&strip_agent_prompt(raw), 16_384)
    };
    Some(ThreadComment {
        id,
        body,
        author: string(&item["author"]["login"]).unwrap_or_default(),
        author_type: string(&item["author"]["__typename"]).unwrap_or_default(),
        path,
        created_at,
        original_line: line(&item["originalLine"]),
        original_start_line: line(&item["originalStartLine"]),
        original_commit_id: string(&item["originalCommit"]["oid"])
            .map(|sha| sha.to_ascii_lowercase()),
    })
}
fn parse_thread(node: &Value, comments: Vec<ThreadComment>) -> ReviewThread {
    let root = root(node);
    ReviewThread {
        id: string(&node["id"]).unwrap_or_else(|| "undefined".into()),
        fingerprint: root["body"].as_str().and_then(fingerprint),
        file: string(&node["path"]),
        line: line(&node["line"]),
        start_line: line(&node["startLine"]),
        original_line: line(&node["originalLine"]),
        original_start_line: line(&node["originalStartLine"]),
        original_commit: revision(&root["originalCommit"], "oid"),
        side: string(&node["diffSide"]).filter(|side| matches!(side.as_str(), "LEFT" | "RIGHT")),
        resolved: node["isResolved"].as_bool() == Some(true),
        outdated: node["isOutdated"].as_bool() == Some(true),
        minimized: root["isMinimized"].as_bool() == Some(true),
        viewer_can_resolve: node["viewerCanResolve"].as_bool(),
        comments,
    }
}
