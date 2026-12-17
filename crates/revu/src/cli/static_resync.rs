use std::path::Path;

use revu_engine::{
    cli::static_resync::{StaticResync, resync_static_summary},
    stages::r#static::StaticToolConfig,
    state::{StateDb, db::transactions::PrState},
    vcs::{Gh, PrInfo, ProviderError},
};
use serde_json::Value;
use tokio_util::sync::CancellationToken;

#[allow(clippy::too_many_arguments)]
pub(super) async fn pending(
    repo: &Value,
    checkout: &Path,
    pr: &PrInfo,
    provider: &Gh,
    state: &StateDb,
    state_path: &Path,
    prior: Option<&PrState>,
    cancel: &CancellationToken,
) -> Result<bool, ProviderError> {
    let Some(prior) = prior.filter(|prior| prior.static_pending) else {
        return Ok(false);
    };
    let (Some(summary), Some(summary_id)) = (&prior.summary_markdown, &prior.summary_comment_id)
    else {
        return Ok(false);
    };
    let tools: Vec<StaticToolConfig> = serde_json::from_value(repo["static"].clone())?;
    resync_static_summary(StaticResync {
        checkout,
        pr,
        provider,
        state,
        state_path,
        tools: &tools,
        summary,
        summary_id,
        tmp: &std::env::temp_dir(),
        cancel,
    })
    .await
}
