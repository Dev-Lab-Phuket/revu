use std::{
    io::{self, Write},
    path::PathBuf,
    process::ExitCode,
};

use clap::Parser;
use revu_engine::hosted::{admission::OperatorConfig, contracts::ReviewRequest, review};
use tokio::signal::unix::{SignalKind, signal};
use tokio_util::sync::CancellationToken;

#[derive(Parser)]
#[command(about = "Operator-enabled hosted PR review; previews by default")]
struct Cli {
    #[arg(long, value_name = "ABSOLUTE_PRIVATE_PATH")]
    config: PathBuf,
    #[arg(long)]
    installation_id: u64,
    #[arg(long)]
    repo_id: u64,
    #[arg(long, value_name = "OWNER/NAME")]
    repo: String,
    #[arg(long)]
    pr: u64,
    #[arg(
        long,
        help = "Publish one commit-bound COMMENT if authorized by the operator"
    )]
    post: bool,
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> ExitCode {
    match execute(Cli::parse()).await {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("revu-hosted: {error}");
            ExitCode::FAILURE
        }
    }
}

async fn execute(args: Cli) -> anyhow::Result<()> {
    let mut terminate = signal(SignalKind::terminate())?;
    let mut interrupt = signal(SignalKind::interrupt())?;
    let cancel = CancellationToken::new();
    let config = OperatorConfig::load(&args.config)?;
    let request = ReviewRequest {
        installation_id: args.installation_id,
        repository_id: args.repo_id,
        slug: args.repo,
        pr: args.pr,
        post: args.post,
    };
    let job = review::run(&config, request, cancel.clone());
    tokio::pin!(job);
    let outcome = tokio::select! {
        biased;
        _ = terminate.recv() => { cancel.cancel(); job.await }
        _ = interrupt.recv() => { cancel.cancel(); job.await }
        outcome = &mut job => outcome,
    }?;
    let mut stdout = io::stdout().lock();
    stdout.write_all(outcome.preview.body.as_bytes())?;
    if let Some(receipt) = outcome.publication {
        writeln!(
            stdout,
            "Published COMMENT review {} on {}.",
            receipt.review_id, receipt.head
        )?;
    } else {
        writeln!(stdout, "Preview only. No review was posted.")?;
    }
    stdout.flush()?;
    Ok(())
}
