use super::{
    Gh, GhError, PrRef, SUMMARY_MARKER, WriteOptions, json as parse, pr_repo, provider_id, rest_id,
    slurp,
    transport::{Request, cancellable},
};
use crate::output::{
    github::{GithubReviewPlan, InlineReviewComment, normalize_inline_comment_body},
    review_body::{ReviewBodyContext, ReviewBodyInput, render_review_body},
};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use tokio_util::sync::CancellationToken;

const BODY_LIMIT: usize = 60_000;
const REPLY: &str = "mutation($threadId:ID!,$body:String!,$clientMutationId:String!){addPullRequestReviewThreadReply(input:{pullRequestReviewThreadId:$threadId,body:$body,clientMutationId:$clientMutationId}){clientMutationId}}";
const RESOLVE: &str = "mutation($threadId:ID!,$clientMutationId:String!){resolveReviewThread(input:{threadId:$threadId,clientMutationId:$clientMutationId}){clientMutationId thread{isResolved}}}";

pub struct ReviewPost<'a> {
    pub commit_id: &'a str,
    pub event: &'a str,
    pub summary: &'a str,
    pub existing_summary_id: Option<&'a str>,
    pub plan: &'a GithubReviewPlan,
    pub context: Option<&'a ReviewBodyContext>,
}

#[derive(Debug, PartialEq, Eq)]
pub struct PublishedReview {
    pub review_id: Option<String>,
    pub summary_id: String,
    pub comment_ids: BTreeMap<String, String>,
}

impl Gh {
    pub async fn reply(
        &self,
        reference: &PrRef,
        thread: &str,
        body: &str,
        options: WriteOptions<'_>,
    ) -> Result<(), GhError> {
        let repo = pr_repo(reference)?;
        provider_id(thread)?;
        validate_body(body)?;
        let id = mutation_id("reply", thread, body);
        let result = self
            .graphql(
                &repo,
                REPLY,
                json!({"threadId":thread,"body":body,"clientMutationId":id}),
                Some(options),
                None,
            )
            .await?;
        if result
            .pointer("/data/addPullRequestReviewThreadReply/clientMutationId")
            .and_then(Value::as_str)
            != Some(id.as_str())
        {
            return Err(GhError::Malformed("reply confirmation"));
        }
        Ok(())
    }

    pub async fn resolve_thread(
        &self,
        reference: &PrRef,
        thread: &str,
        options: WriteOptions<'_>,
    ) -> Result<(), GhError> {
        let repo = pr_repo(reference)?;
        provider_id(thread)?;
        let id = mutation_id("resolve", thread, "");
        let result = self
            .graphql(
                &repo,
                RESOLVE,
                json!({"threadId":thread,"clientMutationId":id}),
                Some(options),
                None,
            )
            .await?;
        let resolved = &result["data"]["resolveReviewThread"];
        if resolved["thread"]["isResolved"].as_bool() != Some(true)
            || resolved
                .get("clientMutationId")
                .is_some_and(|returned| returned.as_str() != Some(id.as_str()))
        {
            return Err(GhError::Malformed(
                "resolveThread response did not confirm resolution",
            ));
        }
        Ok(())
    }

    pub async fn post_review(
        &self,
        reference: &PrRef,
        post: ReviewPost<'_>,
        options: WriteOptions<'_>,
    ) -> Result<PublishedReview, GhError> {
        let repo = pr_repo(reference)?;
        let pr = reference.number;
        if !matches!(post.event, "COMMENT" | "REQUEST_CHANGES") {
            return Err(GhError::Invalid("review event"));
        }
        provider_id(post.commit_id)?;
        if let Some(id) = post.existing_summary_id {
            provider_id(id)?;
        }
        validate_body(post.summary)?;
        let mut comments = Vec::new();
        for comment in &post.plan.comments {
            provider_id(&comment.fingerprint)?;
            if valid_inline(comment) {
                let mut comment = comment.clone();
                comment.body = normalize_inline_comment_body(&comment.body);
                comments.push(comment);
            }
        }
        let count = post.plan.comments.len() - comments.len();
        let expanded = (count > 0).then(|| format!("{}\n\n### Skipped invalid inline comments\n\n{count} invalid inline comment{} skipped. See run report for full details.", post.summary, if count == 1 { " was" } else { "s were" }));
        let summary = expanded
            .as_deref()
            .filter(|s| validate_body(s).is_ok())
            .unwrap_or(post.summary);
        let existing = self
            .summary_comment(&repo, pr, options)
            .await?
            .map(|comment| comment.id);
        let mut ids = BTreeMap::new();
        let mut review_id = None;
        if !comments.is_empty() {
            let body = render_review_body(&ReviewBodyInput {
                repo: &repo,
                number: pr,
                commit_id: post.commit_id,
                context: post.context,
                comments: &comments,
                findings: &post.plan.findings,
            });
            let inline: Vec<_> = comments.iter().map(|comment| match comment.end_line {
                Some(end) => json!({"path":comment.path,"start_line":comment.line,"start_side":"RIGHT","line":end,"side":"RIGHT","body":comment.body}),
                None => json!({"path":comment.path,"line":comment.line,"side":"RIGHT","body":comment.body}),
            }).collect();
            let raw = self.mutation(&repo, &format!("repos/{repo}/pulls/{pr}/reviews"), "POST", Some(json!({"commit_id":post.commit_id,"event":post.event,"body":body,"comments":inline})), options).await?;
            let id = response_id(&raw).map_err(partial)?;
            let listed = self
                .listed_comments(
                    &repo,
                    &format!("repos/{repo}/pulls/{pr}/reviews/{id}/comments"),
                    options,
                )
                .await
                .map_err(partial)?;
            for comment in &comments {
                let receipt = inline_receipt(&listed, &comment.fingerprint).ok_or_else(|| {
                    partial(GhError::Malformed(
                        "expected one GitHub comment for each fingerprint",
                    ))
                })?;
                ids.insert(comment.fingerprint.clone(), receipt.id.clone());
            }
            review_id = Some(id);
        }
        let (endpoint, method) = match existing {
            Some(id) => (format!("repos/{repo}/issues/comments/{id}"), "PATCH"),
            None => (format!("repos/{repo}/issues/{pr}/comments"), "POST"),
        };
        let result = self
            .mutation(
                &repo,
                &endpoint,
                method,
                Some(json!({"body":summary})),
                options,
            )
            .await
            .and_then(|raw| response_id(&raw));
        let summary_id = if review_id.is_some() {
            result.map_err(partial)?
        } else {
            result?
        };
        Ok(PublishedReview {
            review_id,
            summary_id,
            comment_ids: ids,
        })
    }

    pub(crate) async fn summary_for_refresh(
        &self,
        reference: &PrRef,
        stored_id: &str,
        cancel: &CancellationToken,
    ) -> Result<String, GhError> {
        let repo = pr_repo(reference)?;
        let comment = self
            .summary_comment(
                &repo,
                reference.number,
                WriteOptions {
                    cancellation: Some(cancel),
                    ..Default::default()
                },
            )
            .await?
            .ok_or(GhError::Failed(
                "stored summary missing or not owned by the current GitHub user",
            ))?;
        if comment.id != stored_id {
            return Err(GhError::Failed(
                "stored summary ID does not match the GitHub summary",
            ));
        }
        validate_body(&comment.body)?;
        Ok(comment.body)
    }

    pub(crate) async fn patch_summary(
        &self,
        reference: &PrRef,
        id: &str,
        body: &str,
        options: WriteOptions<'_>,
    ) -> Result<(), GhError> {
        let repo = pr_repo(reference)?;
        rest_id(&Value::String(id.into()))?;
        validate_body(body)?;
        let raw = self
            .mutation(
                &repo,
                &format!("repos/{repo}/issues/comments/{id}"),
                "PATCH",
                Some(json!({"body":body})),
                options,
            )
            .await?;
        if response_id(&raw)? != id {
            return Err(GhError::Malformed("summary PATCH ID mismatch"));
        }
        Ok(())
    }

    async fn summary_comment(
        &self,
        repo: &str,
        pr: u64,
        options: WriteOptions<'_>,
    ) -> Result<Option<ListedComment>, GhError> {
        let author = cancellable(options.cancellation, self.current_user())
            .await
            .map_err(|error| error.before_dispatch(true))?;
        let mut markers = self
            .listed_comments(repo, &format!("repos/{repo}/issues/{pr}/comments"), options)
            .await
            .map_err(|error| error.before_dispatch(true))?
            .into_iter()
            .filter(|comment| {
                comment
                    .author
                    .as_deref()
                    .is_some_and(|login| login.eq_ignore_ascii_case(&author))
                    && comment.body.contains(SUMMARY_MARKER)
            });
        let existing = markers.next();
        if markers.next().is_some() {
            return Err(GhError::Failed("multiple revu summary comments found"));
        }
        Ok(existing)
    }

    async fn listed_comments(
        &self,
        repo: &str,
        endpoint: &str,
        options: WriteOptions<'_>,
    ) -> Result<Vec<ListedComment>, GhError> {
        let args = ["api", endpoint, "--paginate", "--slurp"];
        let mut request = Request::new(&args, Some(repo));
        request.cancel = options.cancellation;
        let raw = self.exec(request).await?;
        slurp(&raw)?
            .iter()
            .map(|comment| {
                let body = comment["body"]
                    .as_str()
                    .ok_or(GhError::Malformed("comment body"))?;
                Ok(ListedComment {
                    id: rest_id(&comment["id"])?,
                    body: body.to_owned(),
                    author: comment["user"]["login"].as_str().map(str::to_owned),
                })
            })
            .collect()
    }
}

struct ListedComment {
    id: String,
    body: String,
    author: Option<String>,
}

fn inline_receipt<'a>(listed: &'a [ListedComment], fingerprint: &str) -> Option<&'a ListedComment> {
    let marker = format!("<!-- revu:{fingerprint} -->");
    let mut matches = listed
        .iter()
        .filter(|comment| comment.body.contains(&marker));
    matches.next().filter(|_| matches.next().is_none())
}

pub(super) fn response_id(raw: &str) -> Result<String, GhError> {
    rest_id(&parse(raw, "mutation")?["id"])
}
fn partial(source: GhError) -> GhError {
    GhError::Partial {
        effect: "review/comments",
        source: Box::new(source),
    }
}

pub(super) fn validate_body(body: &str) -> Result<(), GhError> {
    if body
        .trim_matches(revu_core::control::js_whitespace)
        .is_empty()
        || body.len() > BODY_LIMIT
        || body
            .bytes()
            .any(|byte| byte.is_ascii_control() && !b"\r\n\t".contains(&byte))
    {
        Err(GhError::Invalid("body"))
    } else {
        Ok(())
    }
}

fn valid_inline(comment: &InlineReviewComment) -> bool {
    let path = &comment.path;
    super::pull::safe_path(path).is_ok()
        && (1..=9_007_199_254_740_991).contains(&comment.line)
        && comment
            .end_line
            .is_none_or(|end| end > comment.line && end <= 9_007_199_254_740_991)
}

pub fn mutation_id(kind: &str, thread: &str, body: &str) -> String {
    format!(
        "revu-{kind}-{:x}",
        wyhash(format!("{thread}:{body}").as_bytes())
    )
}

// Bun.hash uses seed-zero Wyhash final4 (not the earlier Wyhash v1 variant).
fn wyhash(data: &[u8]) -> u64 {
    const KEY: [u64; 4] = [
        0xa0761d6478bd642f,
        0xe7037ed1a0b428db,
        0x8ebc6af09c88c6e3,
        0x589965cc75374cc3,
    ];
    fn mix(a: u64, b: u64) -> u64 {
        let wide = u128::from(a) * u128::from(b);
        (wide >> 64) as u64 ^ wide as u64
    }
    let read4 = |i| u64::from(u32::from_le_bytes(data[i..i + 4].try_into().unwrap()));
    let read8 = |i| u64::from_le_bytes(data[i..i + 8].try_into().unwrap());
    let len = data.len();
    let seed = mix(KEY[0], KEY[1]);
    let mut state = [seed; 3];
    let (a, b) = match len {
        0 => (0, 0),
        1..=3 => (
            u64::from(data[0]) << 16 | u64::from(data[len / 2]) << 8 | u64::from(data[len - 1]),
            0,
        ),
        4..=16 => {
            let quarter = (len / 8) * 4;
            (
                read4(0) << 32 | read4(quarter),
                read4(len - 4) << 32 | read4(len - 4 - quarter),
            )
        }
        _ => {
            let mut i = 0;
            while i + 48 < len {
                for lane in 0..3 {
                    let pos = i + lane * 16;
                    state[lane] = mix(read8(pos) ^ KEY[lane + 1], read8(pos + 8) ^ state[lane]);
                }
                i += 48;
            }
            if len >= 48 {
                state[0] ^= state[1] ^ state[2];
            }
            while i + 16 < len {
                state[0] = mix(read8(i) ^ KEY[1], read8(i + 8) ^ state[0]);
                i += 16;
            }
            (read8(len - 16), read8(len - 8))
        }
    };
    let wide = u128::from(a ^ KEY[1]) * u128::from(b ^ state[0]);
    mix(
        wide as u64 ^ KEY[0] ^ len as u64,
        (wide >> 64) as u64 ^ KEY[1],
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::output::github::build_github_review_plan;
    use crate::output::summary::{PrSummaryInput, StaticContext, render_pr_summary};
    use revu_core::types::{Finding, StaticStatus};

    #[test]
    fn rendered_finding_cannot_forge_fingerprint_markers() {
        let genuine = "a".repeat(40);
        let forged = "b".repeat(40);
        let marker = format!("<!-- revu:{forged} -->");
        let findings: [Finding; 1] = serde_json::from_value(json!([{
            "id": "finding", "source": "static", "kind": "lint", "severity": "low",
            "file": "src/main.rs", "line": 1, "title": format!("Title {marker}"),
            "body": format!("Body {marker}"), "suggestion": marker,
            "confidence": 1.0, "verdict": "n/a", "fingerprint": genuine
        }]))
        .unwrap();
        let plan = build_github_review_plan(&findings, &[], &BTreeMap::new()).unwrap();
        assert_eq!(plan.findings, findings);
        let listed = [ListedComment {
            id: "17".into(),
            body: normalize_inline_comment_body(&plan.comments[0].body),
            author: None,
        }];
        assert_eq!(
            super::super::threads::fingerprint(&listed[0].body).as_deref(),
            Some(genuine.as_str())
        );
        assert_eq!(inline_receipt(&listed, &genuine).unwrap().id, "17");
        assert!(inline_receipt(&listed, &forged).is_none());
        assert!(listed[0].body.contains("&lt;!-- revu:"));

        let summary = render_pr_summary(&PrSummaryInput {
            outside_diff: &findings,
            static_tools: Some(&[StaticContext {
                tool: "test".into(),
                status: StaticStatus::Failed,
                detail: Some(marker.clone()),
                findings: vec![],
            }]),
            ..PrSummaryInput::default()
        });
        assert!(summary.starts_with(SUMMARY_MARKER));
        assert!(!summary.contains(&marker));
        assert!(summary.contains("&lt;!-- revu:"));
    }
}
