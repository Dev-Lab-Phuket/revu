use std::path::Path;

use clap::ArgMatches;
use revu_engine::{
    feedback::{
        missed_finding::{MissLocation, ProposeMiss, propose_miss, revalidate_miss},
        missed_finding_records::MissArchive,
    },
    memory::learning_proposal::read_miss_proposal,
    state::StateDb,
};
use serde_json::{Value, to_value};

use super::{js_number, learnings::LocalContext, value};

pub(super) fn run(command: &str, args: &ArgMatches) -> Result<Value, String> {
    let required = |key| value(args, key).ok_or_else(|| format!("missing {key}"));
    let saved = if command == "apply-miss" {
        let proposal =
            read_miss_proposal(Path::new(required("proposal_file")?)).map_err(message)?;
        proposal.confirm(required("confirm")?).map_err(message)?;
        Some(proposal)
    } else {
        None
    };
    let context = LocalContext::resolve(args, false, true)?;
    let state_path = context.state_path()?;
    let repo = context
        .learning
        .repo_path
        .to_str()
        .ok_or("invalid repository path")?;
    let key = &context.learning.repo_key;
    match command {
        "propose-miss" => {
            let distinct = args
                .get_many::<String>("distinct")
                .into_iter()
                .flatten()
                .cloned()
                .collect::<Vec<_>>();
            let snapshot = StateDb::open_read_only(&state_path).map_err(message)?;
            let proposal = propose_miss(
                snapshot.state(),
                ProposeMiss {
                    repo,
                    repo_key: key,
                    run_id: required("run_id")?,
                    commit: required("commit")?,
                    location: MissLocation {
                        file: required("file")?,
                        line: js_number(required("line")?) as u64,
                        end_line: value(args, "end_line").map(|line| js_number(line) as u64),
                    },
                    source: required("source")?,
                    external_ref: required("external_ref")?,
                    title: required("title")?,
                    reason: required("reason")?,
                    evidence: required("evidence")?,
                    statement: value(args, "statement"),
                    stage: value(args, "stage"),
                    distinct: &distinct,
                },
            )
            .map_err(message)?;
            Ok(proposal.as_json().clone())
        }
        "apply-miss" => {
            let archive = MissArchive::new(&state_path, repo, key).map_err(message)?;
            let proposal = saved.as_ref().expect("confirmed apply proposal");
            to_value(
                archive
                    .apply(
                        &context.learning.store,
                        proposal,
                        required("confirm")?,
                        revalidate_miss,
                    )
                    .map_err(message)?,
            )
            .map_err(message)
        }
        "list-misses" => {
            let archive = MissArchive::new(&state_path, repo, key).map_err(message)?;
            to_value(archive.list().map_err(message)?).map_err(message)
        }
        _ => unreachable!("checked missed-finding command"),
    }
}

fn message(error: impl ToString) -> String {
    error.to_string()
}
