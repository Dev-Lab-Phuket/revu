//! Collect only the linked checkouts authorized by the host repository configuration.

use std::{ffi::OsStr, io};

use revu_core::{child_env::ChildEnv, types::ReviewInput};
use tokio_util::sync::CancellationToken;

use crate::{
    context::linked::{LinkedEvidence, LinkedOptions},
    input::git::Git,
    stages::linked::run_linked_stage,
};

use super::cancellation::{check, context_worker};

pub(crate) async fn collect(
    input: &ReviewInput,
    links: &[String],
    trivial: bool,
    env: &ChildEnv,
    cancel: &CancellationToken,
) -> io::Result<Option<LinkedEvidence>> {
    check(cancel)?;
    if trivial || input.hunks.is_empty() || links.is_empty() {
        return Ok(None);
    }
    let input = input.clone();
    let links = links.to_vec();
    let env = env.clone();
    context_worker(cancel, move |token| {
        let cancelled = || token.is_cancelled();
        run_linked_stage(
            &input,
            &links,
            LinkedOptions {
                git: &Git::new(&env),
                rg: OsStr::new("rg"),
                env: &env,
                cancelled: Some(&cancelled),
            },
        )
        .map(Some)
    })
    .await
}
