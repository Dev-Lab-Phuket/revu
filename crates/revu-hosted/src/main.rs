use std::{
    io::{self, Write},
    path::PathBuf,
    process::ExitCode,
};

use anyhow::Context;
use clap::Parser;
use revu_engine::hosted::{
    admission::OperatorConfig,
    contracts::{ReviewOutcome, ReviewRequest},
    review,
};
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
    report(&outcome, io::stdout().lock())
}

fn report(outcome: &ReviewOutcome, mut out: impl Write) -> anyhow::Result<()> {
    let status = match &outcome.publication {
        Some(receipt) => format!(
            "Published COMMENT review {} on {}.",
            receipt.review_id, receipt.head
        ),
        None => "Preview only. No review was posted.".into(),
    };
    // The operator must learn about a confirmed write even if stdout is gone.
    writeln!(out, "{}{status}", outcome.preview.body)
        .and_then(|()| out.flush())
        .with_context(|| format!("could not write the preview to stdout. {status}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use revu_engine::hosted::contracts::{PublicationReceipt, ReviewPreview};

    #[test]
    fn a_confirmed_publication_survives_a_closed_stdout() {
        let outcome = ReviewOutcome {
            preview: ReviewPreview {
                findings: vec![],
                body: "Preview body\n".into(),
            },
            publication: Some(PublicationReceipt {
                review_id: 42,
                head: "b".repeat(40),
            }),
        };
        let status = format!("Published COMMENT review 42 on {}.", "b".repeat(40));
        let mut out = Vec::new();
        report(&outcome, &mut out).unwrap();
        assert_eq!(
            String::from_utf8(out).unwrap(),
            format!("Preview body\n{status}\n")
        );
        let error = report(&outcome, &mut [0u8; 0][..]).unwrap_err();
        assert!(error.to_string().contains(&status));
    }
}
