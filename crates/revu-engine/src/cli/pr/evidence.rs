//! Decide whether this run may include private, out-of-repository evidence.

use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;

use crate::vcs::{Gh, PrRef, PullRequest, adapter::repo_name};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum EvidencePolicy {
    Preview,
    PrivateEvidenceAllowed,
    Restricted,
}

impl EvidencePolicy {
    pub(super) fn restricted(self) -> bool {
        self == Self::Restricted
    }
}

pub(super) const RESTRICTED_NOTE: &str = "Private supplemental evidence was left out because this review may be published and a private, same-repository pull request could not be confirmed.";

const VISIBILITY_QUERY: &str = "query RevuRepositoryVisibility($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { nameWithOwner visibility isPrivate } }";

fn decide(
    may_post: bool,
    repo: &str,
    pull: Option<&PullRequest>,
    visibility: Option<&Value>,
) -> EvidencePolicy {
    if !may_post {
        return EvidencePolicy::Preview;
    }
    let same_repository = pull.is_some_and(|pull| {
        pull.info.repo.eq_ignore_ascii_case(repo)
            && pull.is_cross_repository == Some(false)
            && pull
                .head_repo
                .as_deref()
                .is_some_and(|head| head.eq_ignore_ascii_case(repo))
    });
    let private = visibility.is_some_and(|value| {
        value["nameWithOwner"]
            .as_str()
            .is_some_and(|name| name.eq_ignore_ascii_case(repo))
            && value["visibility"].as_str() == Some("PRIVATE")
            && value["isPrivate"].as_bool() == Some(true)
    });
    if same_repository && private {
        EvidencePolicy::PrivateEvidenceAllowed
    } else {
        EvidencePolicy::Restricted
    }
}

/// Resolve the decision against the same PR revision that was prepared. A
/// preview does not need another GitHub request; every lookup failure restricts.
pub(super) async fn lookup(
    may_post: bool,
    gh: &Gh,
    reference: &PrRef,
    head_sha: &str,
    base_sha: &str,
    cancel: &CancellationToken,
) -> EvidencePolicy {
    if !may_post {
        return EvidencePolicy::Preview;
    }
    let Ok(repo) = repo_name(&reference.repo) else {
        return EvidencePolicy::Restricted;
    };
    let pull = tokio::select! {
        biased;
        _ = cancel.cancelled() => return EvidencePolicy::Restricted,
        result = gh.pull_request(reference) => result,
    };
    let Ok(pull) = pull else {
        return EvidencePolicy::Restricted;
    };
    if pull.info.number != reference.number
        || !pull.info.head_sha.eq_ignore_ascii_case(head_sha)
        || !pull.info.base_sha.eq_ignore_ascii_case(base_sha)
    {
        return EvidencePolicy::Restricted;
    }
    let Some((owner, name)) = repo.split_once('/') else {
        return EvidencePolicy::Restricted;
    };
    let visibility = gh
        .graphql(
            &repo,
            VISIBILITY_QUERY,
            json!({"owner":owner,"name":name}),
            None,
            Some(cancel),
        )
        .await
        .ok();
    decide(
        true,
        &repo,
        Some(&pull),
        visibility.as_ref().map(|v| &v["data"]["repository"]),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::vcs::PrInfo;

    fn pull(head: Option<&str>, cross: Option<bool>) -> PullRequest {
        PullRequest {
            info: PrInfo {
                repo: "owner/repo".into(),
                number: 1,
                head_sha: "a".repeat(40),
                base_sha: "b".repeat(40),
                base_ref: "main".into(),
            },
            head_repo: head.map(str::to_owned),
            head_ref: "topic".into(),
            author: "owner".into(),
            is_cross_repository: cross,
            is_draft: None,
            state: None,
        }
    }

    #[test]
    fn posting_requires_private_visibility_and_same_repository_ownership() {
        let private = json!({"nameWithOwner":"Owner/Repo","visibility":"PRIVATE","isPrivate":true});
        let same = pull(Some("owner/repo"), Some(false));
        assert_eq!(
            decide(false, "owner/repo", None, None),
            EvidencePolicy::Preview
        );
        assert_eq!(
            decide(true, "owner/repo", Some(&same), Some(&private)),
            EvidencePolicy::PrivateEvidenceAllowed
        );
        for visibility in [
            json!({"nameWithOwner":"Owner/Repo","visibility":"PUBLIC","isPrivate":false}),
            json!({"nameWithOwner":"Owner/Repo","visibility":"INTERNAL","isPrivate":true}),
            json!({"nameWithOwner":"Owner/Repo","visibility":"PRIVATE","isPrivate":false}),
            json!({"nameWithOwner":"Owner/Repo","visibility":"PRIVATE"}),
            json!({"nameWithOwner":"Owner/Repo","isPrivate":true}),
            json!({"nameWithOwner":"other/repo","visibility":"PRIVATE","isPrivate":true}),
            json!({"nameWithOwner":"Owner/Repo","visibility":"private","isPrivate":true}),
            Value::Null,
        ] {
            assert_eq!(
                decide(true, "owner/repo", Some(&same), Some(&visibility)),
                EvidencePolicy::Restricted,
                "{visibility}"
            );
        }
        assert_eq!(
            decide(true, "owner/repo", Some(&same), None),
            EvidencePolicy::Restricted
        );
        assert_eq!(
            decide(true, "owner/repo", None, Some(&private)),
            EvidencePolicy::Restricted
        );
        let mut wrong_base = pull(Some("owner/repo"), Some(false));
        wrong_base.info.repo = "other/repo".into();
        assert_eq!(
            decide(true, "owner/repo", Some(&wrong_base), Some(&private)),
            EvidencePolicy::Restricted
        );
        for (head, cross) in [
            (Some("fork/repo"), Some(true)),
            (Some("fork/repo"), Some(false)),
            (Some("owner/repo"), Some(true)),
            (Some("owner/repo"), None),
            (None, Some(false)),
            (None, None),
        ] {
            assert_eq!(
                decide(true, "owner/repo", Some(&pull(head, cross)), Some(&private)),
                EvidencePolicy::Restricted
            );
        }
    }
}
