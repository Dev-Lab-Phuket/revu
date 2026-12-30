//! Collect only the linked checkouts authorized by the host repository configuration.

mod worktree;

use std::{ffi::OsStr, io, path::Path};

use serde_json::Value;

use revu_core::{child_env::ChildEnv, types::ReviewInput};
use tokio_util::sync::CancellationToken;

use crate::{
    context::linked::{
        LINKED_TIMEOUT, LinkedCollection, LinkedOptions, LinkedSkipReason, collect_targets,
        render_linked_status,
    },
    input::git::Git,
    stages::linked::run_linked_stage_with_outcomes,
};

use super::cancellation::{check, context_worker};

pub(crate) enum ResolvedLinks {
    Paths(Vec<String>),
    VerificationUnavailable,
    VerificationRejected,
}

impl ResolvedLinks {
    pub(crate) fn paths(&self) -> &[String] {
        match self {
            Self::Paths(paths) => paths,
            Self::VerificationUnavailable | Self::VerificationRejected => &[],
        }
    }

    /// Why configured links were withheld from an unverified worktree.
    fn withheld(&self) -> Option<&'static str> {
        match self {
            Self::Paths(_) => None,
            Self::VerificationUnavailable => {
                Some("Linked repositories: unavailable (worktree verification unavailable)")
            }
            Self::VerificationRejected => {
                Some("Linked repositories: unavailable (worktree registration not verified)")
            }
        }
    }

    pub(crate) fn render_status(
        &self,
        collection: Option<&LinkedCollection>,
        skip: Option<LinkedSkipReason>,
    ) -> String {
        if let (Some(text), None) = (self.withheld(), skip) {
            return text.into();
        }
        render_linked_status(self.paths(), collection, skip)
    }

    pub(crate) async fn render_review_status(
        &self,
        input: &ReviewInput,
        collection: Option<&LinkedCollection>,
        trivial: bool,
        cancel: &CancellationToken,
    ) -> io::Result<String> {
        let mut skip = skip_reason(input, trivial);
        if skip.is_none() && self.withheld().is_some() {
            // No paths were authorized, so the collection stage did not discover targets.
            let input = input.clone();
            let targetless = context_worker(cancel, move |token| {
                let cancelled = || token.is_cancelled();
                Ok(collect_targets(&input, Some(&cancelled))?
                    .symbols
                    .is_empty())
            })
            .await?;
            if targetless {
                skip = Some(LinkedSkipReason::NoTargets);
            }
        }
        Ok(self.render_status(collection, skip))
    }
}

/// Resolve only linked paths. The caller's repository, runtime and rules are unchanged.
pub(crate) fn resolve_paths(
    repos: &Value,
    root: &Path,
    git: &Git,
    cancel: &CancellationToken,
) -> ResolvedLinks {
    let empty = || ResolvedLinks::Paths(Vec::new());
    let Some(repos) = repos.as_array() else {
        return empty();
    };
    let Ok(root) = root.canonicalize() else {
        return empty();
    };
    fn entries<'a>(repos: &'a [Value], root: &'a Path) -> impl Iterator<Item = &'a Value> {
        repos.iter().filter(move |entry| {
            entry["path"].as_str().is_some_and(|path| {
                Path::new(path)
                    .canonicalize()
                    .is_ok_and(|path| path == root)
            })
        })
    }
    let paths = |entry: &Value| {
        entry["linked"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .map(str::to_owned)
            .collect::<Vec<_>>()
    };
    let mut exact = entries(repos, &root);
    if let Some(entry) = exact.next() {
        return if exact.next().is_none() {
            ResolvedLinks::Paths(paths(entry))
        } else {
            empty()
        };
    }
    if repos.is_empty() || cancel.is_cancelled() {
        return empty();
    }
    let Some(admin) = worktree::candidate(&root) else {
        return empty();
    };
    let Some(common) = admin.parent().and_then(Path::parent) else {
        return empty();
    };
    let mut configured = repos.iter().filter_map(|entry| {
        let primary = Path::new(entry["path"].as_str()?).canonicalize().ok()?;
        worktree::primary_uses(&primary, common).then_some((primary, entry))
    });
    let Some((primary, entry)) = configured.next() else {
        return empty();
    };
    let links = paths(entry);
    let mut others = configured.peekable();
    if others.peek().is_some() {
        // More than one configured primary claims this Git directory.
        return if links.is_empty() && others.all(|(_, other)| paths(other).is_empty()) {
            empty()
        } else {
            ResolvedLinks::VerificationRejected
        };
    }
    if links.is_empty() {
        return empty();
    }
    match worktree::registered(git, &root, &primary, &admin, &|| cancel.is_cancelled()) {
        worktree::Registration::Verified => ResolvedLinks::Paths(links),
        worktree::Registration::Rejected => ResolvedLinks::VerificationRejected,
        worktree::Registration::Unavailable => ResolvedLinks::VerificationUnavailable,
    }
}

pub(crate) fn skip_reason(input: &ReviewInput, trivial: bool) -> Option<LinkedSkipReason> {
    if input.hunks.is_empty() {
        Some(LinkedSkipReason::EmptyDiff)
    } else if trivial {
        Some(LinkedSkipReason::TrivialReview)
    } else {
        None
    }
}

pub(crate) async fn collect(
    input: &ReviewInput,
    links: &[String],
    trivial: bool,
    env: &ChildEnv,
    cancel: &CancellationToken,
) -> io::Result<Option<LinkedCollection>> {
    check(cancel)?;
    if skip_reason(input, trivial).is_some() || links.is_empty() {
        return Ok(None);
    }
    let input = input.clone();
    let links = links.to_vec();
    let env = env.clone();
    context_worker(cancel, move |token| {
        let cancelled = || token.is_cancelled();
        run_linked_stage_with_outcomes(
            &input,
            &links,
            LinkedOptions {
                git: &Git::new(&env),
                rg: OsStr::new("rg"),
                env: &env,
                search_timeout: LINKED_TIMEOUT,
                cancelled: Some(&cancelled),
            },
        )
        .map(Some)
    })
    .await
}
