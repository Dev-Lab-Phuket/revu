//! Report rule matches against the checkout and exclusions against its pinned HEAD.
use std::{collections::HashSet, fmt::Write, path::Path, time::Duration};

use clap::ArgMatches;
use revu_core::{
    input::{ReviewInput, ReviewMode},
    path::canonical_path,
    rules::config::resolve_repo_config,
};
use revu_engine::{
    input::{
        git::{Git, GitOptions},
        selection::{SelectionOptions, select_review_input},
    },
    rules::{
        coderabbit::{
            DEFAULT_DOC_TOKEN_BUDGET, MatchRulesOptions, RuleSource, match_rules_with_diagnostics,
        },
        repo_write::ConfigRevision,
    },
};
use serde_json::Value;

use super::{Outcome, doctor, flag, init, value};

pub(super) fn dispatch(names: &[&str], args: &ArgMatches) -> Option<Outcome> {
    (names == ["rules"]).then(|| run(args).unwrap_or_else(Outcome::error))
}

fn run(args: &ArgMatches) -> Result<Outcome, Box<dyn std::error::Error>> {
    let host = doctor::configured(args)?;
    let root = match value(args, "repo").filter(|path| !path.is_empty()) {
        Some(path) => canonical_path(path, host.home.as_deref(), &host.cwd),
        None => host.cwd.canonicalize()?,
    };
    if resolve_repo_config(".revu.yaml", |path| {
        ConfigRevision::read(root.join(path)).map(|revision| {
            revision
                .bytes()
                .map(|bytes| String::from_utf8_lossy(bytes).into_owned())
        })
    })?
    .is_none()
    {
        init::run_repo(&root, flag(args, "yes"))?;
    }
    let git = Git::default();
    let base = git.resolve_commit(
        &root,
        "HEAD",
        GitOptions {
            timeout: Some(Duration::from_secs(10)),
            stdout_limit: Some(1024),
            ..Default::default()
        },
    )?;
    let (effective, diagnostics) = revu_core::config::resolve_repo_runtime_config(
        &host.config,
        configured_repo(&host, &root),
        &root,
    )?;
    let review_ignore = string_array(&host.config["review"]["ignore"]);
    let repo_ignore = effective
        .as_ref()
        .and_then(|repo| string_array(&repo["ignore"]));
    let files: Vec<_> = args
        .get_many::<String>("files")
        .into_iter()
        .flatten()
        .collect();
    let input = ReviewInput {
        repo: root.to_string_lossy().into_owned(),
        cwd: root.to_string_lossy().into_owned(),
        mode: ReviewMode::Branch,
        base_sha: base.clone(),
        head_sha: base.clone(),
        changed_files: files.iter().map(|file| normalize(file)).collect(),
        hunks: Vec::new(),
        pr: None,
        author_instructions: None,
        source_snapshot: None,
    };
    let selection = select_review_input(
        &git,
        &input,
        SelectionOptions {
            review_ignore: review_ignore.as_deref(),
            repo_ignore: repo_ignore.as_deref().unwrap_or_default(),
            ..Default::default()
        },
    );
    let matched = match_rules_with_diagnostics(
        &git,
        &root,
        &selection.input.changed_files,
        DEFAULT_DOC_TOKEN_BUDGET,
        MatchRulesOptions {
            source: RuleSource::Checkout,
            base_sha: Some(&base),
            agents_md_rules: host.config["review"]["agents_md_rules"].as_bool(),
        },
    )?;
    let mut outcome = Outcome::default();
    for (file, normalized) in files.into_iter().zip(input.changed_files) {
        if let Some(excluded) = selection
            .excluded
            .iter()
            .find(|entry| entry.file == normalized)
        {
            writeln!(outcome.stdout, "{file}: excluded by {}", excluded.source)?;
            continue;
        }
        let rules = matched
            .rules
            .get(&normalized)
            .map(Vec::as_slice)
            .unwrap_or_default();
        let plural = if rules.len() == 1 { "" } else { "s" };
        writeln!(outcome.stdout, "{file}: {} rule{plural}", rules.len())?;
        for rule in rules {
            writeln!(outcome.stdout, "  - {} ({})", rule.rule_id, rule.source)?;
        }
    }
    let mut seen = HashSet::new();
    for message in selection
        .diagnostics
        .into_iter()
        .chain(diagnostics)
        .chain(matched.diagnostics)
    {
        if seen.insert(message.clone()) {
            writeln!(outcome.stderr, "{message}")?;
        }
    }
    Ok(outcome)
}

pub(super) fn configured_repo<'a>(host: &'a doctor::Configured, root: &Path) -> Option<&'a Value> {
    host.config["repos"].as_array()?.iter().find(|entry| {
        entry["path"]
            .as_str()
            .is_some_and(|path| canonical_path(path, host.home.as_deref(), &host.cwd) == root)
    })
}

fn string_array(value: &Value) -> Option<Vec<String>> {
    Some(
        value
            .as_array()?
            .iter()
            .filter_map(Value::as_str)
            .map(str::to_owned)
            .collect(),
    )
}

fn normalize(file: &str) -> String {
    let file = file.replace('\\', "/");
    file.strip_prefix("./").unwrap_or(&file).to_owned()
}
