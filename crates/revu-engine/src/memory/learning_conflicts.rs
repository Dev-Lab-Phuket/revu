//! Bounded, read-only assessment of repository-wide local guidance against YAML rules.

use std::collections::HashSet;
use std::path::Path;
use std::time::Duration;

use revu_core::{
    rules::config::REPO_CONFIG_FILES,
    types::{Learning, LearningScope, MatchedRule},
};
use serde::{Deserialize, Serialize};
use tokio_util::sync::CancellationToken;

use super::learnings::{LearningError, LearningStore};
use crate::{
    feedback::classify::{Classifier, parse_fenced},
    input::git::{Git, GitOptions},
    rules::coderabbit::{DEFAULT_DOC_TOKEN_BUDGET, MatchRulesOptions, RuleSource, match_rules},
    runner::contracts::Runner,
};

const CAP: usize = 20;
const PROMPT: &str = include_str!("../../../../prompts/learnings-conflicts.md");

#[derive(Debug, Serialize)]
pub struct Conflict {
    pub id: String,
    pub rule_id: String,
    pub reason: String,
}

#[derive(Debug, Serialize)]
pub struct Conflicts {
    pub status: &'static str,
    pub conflicts: Vec<Conflict>,
    pub total: usize,
    pub examined: usize,
    pub truncated: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

impl Conflicts {
    fn stop(mut self, status: &'static str, reason: impl ToString) -> Self {
        self.status = if self.status == "partial" {
            "partial"
        } else {
            status
        };
        self.truncated = self.status == "partial";
        let reason = reason.to_string();
        self.reason = Some(match self.reason.take() {
            Some(previous) => format!("{previous}; {reason}"),
            None => reason,
        });
        self
    }

    pub fn unknown(reason: impl ToString) -> Self {
        Self::empty(0).stop("unknown", reason)
    }

    fn empty(total: usize) -> Self {
        Self {
            status: "ok",
            conflicts: Vec::new(),
            total,
            examined: 0,
            truncated: false,
            reason: None,
        }
    }
}

// Keep load diagnostics alongside the usable subset: an unreadable store is
// not an empty one, and successful comparisons cannot repair a partial load.
fn load_assessment(store: &LearningStore) -> (Vec<Learning>, Conflicts) {
    let loaded = store.load();
    let learnings: Vec<_> = loaded
        .learnings
        .into_iter()
        .filter(|row| row.scope == LearningScope::Repo)
        .collect();
    let mut result = Conflicts::empty(learnings.len());
    if !loaded.diagnostics.is_empty() {
        let status = if learnings.is_empty() {
            "unknown"
        } else {
            "partial"
        };
        result = result.stop(
            status,
            format!(
                "incomplete learning load: {}",
                loaded.diagnostics.join("; ")
            ),
        );
    }
    (learnings, result)
}

pub fn unclassified(
    store: &LearningStore,
    rules: Result<(Vec<MatchedRule>, bool), LearningError>,
) -> Conflicts {
    let (_, result) = load_assessment(store);
    let total = result.total;
    if total > CAP {
        return result.stop("partial", "learning assessment cap reached");
    }
    if total == 0 {
        return result;
    }
    match rules {
        Err(error) => result.stop("unknown", error),
        Ok((rules, truncated)) if truncated || rules.len() > CAP => {
            result.stop("partial", "rule assessment cap reached")
        }
        Ok((rules, _)) if rules.is_empty() => {
            result.stop("unknown", "no effective YAML rules found")
        }
        _ => result.stop("unknown", "classifier unavailable"),
    }
}

pub struct ConflictClassifier<'a> {
    pub runner: &'a mut dyn Runner,
    pub model: &'a str,
    pub changed_files: &'a [String],
    pub timeout: Duration,
    pub cancel: &'a CancellationToken,
}

pub async fn assess_learning_conflicts(
    store: &LearningStore,
    rules: Result<(Vec<MatchedRule>, bool), LearningError>,
    classifier: Option<ConflictClassifier<'_>>,
) -> Conflicts {
    let (learnings, mut result) = load_assessment(store);
    if learnings.len() > CAP {
        return result.stop("partial", "learning assessment cap reached");
    }
    if learnings.is_empty() {
        return result;
    }
    let Some(classifier) = classifier else {
        return result.stop("unknown", "classifier unavailable");
    };
    let (rules, truncated) = match rules {
        Ok(rules) => rules,
        Err(e) => return result.stop("unknown", e),
    };
    if truncated || rules.len() > CAP {
        return result.stop("partial", "rule assessment cap reached");
    }
    if rules.is_empty() {
        return result.stop("unknown", "no effective YAML rules found");
    }
    let context = rules
        .iter()
        .map(|rule| format!("{} ({}): {}", rule.rule_id, rule.path, rule.instructions))
        .collect::<Vec<_>>()
        .join("\n");
    let paths = classifier.changed_files.join("\n");
    let mut classifier = Classifier {
        runner: classifier.runner,
        model: classifier.model,
        timeout: classifier.timeout,
        cancel: classifier.cancel,
    };
    for learning in learnings {
        for rule in &rules {
            if result.examined >= CAP {
                return result.stop("partial", "learning/rule assessment cap reached");
            }
            let prompt = format!(
                "{PROMPT}\n\nTRACKED PATHS:\n{paths}\n\nLEARNING:\n{}\n\nEFFECTIVE RULES:\n{context}\n\nCANDIDATE RULE ({}):\n{}",
                learning.statement, rule.rule_id, rule.instructions
            );
            let reply = match classifier.run(&prompt).await {
                Ok(reply) => reply,
                Err(error) => {
                    let status = if result.examined == 0 {
                        "unknown"
                    } else {
                        "partial"
                    };
                    return result.stop(status, error);
                }
            };
            result.examined += 1;
            let Some(answer) = parse(&reply) else {
                return result.stop("partial", "classifier returned invalid conflict result");
            };
            if answer.conflict {
                result.conflicts.push(Conflict {
                    id: learning.id.clone(),
                    rule_id: rule.rule_id.clone(),
                    reason: answer.reason,
                });
            }
        }
    }
    result
}

pub fn effective_rules(git: &Git, repo: &Path) -> Result<(Vec<MatchedRule>, bool), LearningError> {
    let invalid = |error: String| LearningError::Invalid(error);
    let Some(tracked) = git
        .text(
            repo,
            &["ls-files", "-z"],
            GitOptions {
                stdout_limit: Some(8 * 1024 * 1024),
                timeout: Some(Duration::from_secs(5)),
                ..GitOptions::default()
            },
        )
        .map_err(|error| invalid(error.to_string()))?
    else {
        return Ok((Vec::new(), true));
    };
    let mut paths: Vec<_> = tracked
        .split('\0')
        .filter(|path| !path.is_empty())
        .map(str::to_owned)
        .collect();
    if paths.len() > 10_000 {
        return Ok((Vec::new(), true));
    }
    for name in REPO_CONFIG_FILES {
        if repo
            .join(name)
            .symlink_metadata()
            .is_ok_and(|info| info.is_file())
            && !paths.iter().any(|path| path == name)
        {
            paths.push(name.into());
        }
    }
    let mut found = match_rules(
        git,
        repo,
        &paths,
        DEFAULT_DOC_TOKEN_BUDGET,
        MatchRulesOptions {
            source: RuleSource::Checkout,
            base_sha: None,
            agents_md_rules: Some(false),
        },
    )
    .map_err(|error| invalid(error.to_string()))?;
    let mut seen = HashSet::new();
    let mut output = Vec::new();
    for path in paths {
        for rule in found.remove(&path).unwrap_or_default() {
            if seen.insert((
                rule.rule_id.clone(),
                rule.path.clone(),
                rule.instructions.clone(),
                rule.source.clone(),
            )) {
                output.push(rule);
            }
        }
    }
    Ok((output, false))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Answer {
    conflict: bool,
    reason: String,
}

fn parse(text: &str) -> Option<Answer> {
    let answer: Answer = parse_fenced(text)?;
    (answer.reason.encode_utf16().count() <= 300).then_some(answer)
}
