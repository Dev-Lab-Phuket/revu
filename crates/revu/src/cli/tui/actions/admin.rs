use revu_core::types::{Learning, LearningScope, Outcome};
use revu_engine::{
    feedback::{
        classify::LearningCandidate,
        triage::{Triage, TriageReceipt, TriageRequest, TriageStatus},
    },
    input::git::Git,
    memory::{
        learning_conflicts::{
            ConflictClassifier, Conflicts, assess_learning_conflicts, effective_rules,
        },
        learning_context::LearningContext,
        learning_promotion::{LearningPromotion, preview_learning_promotion},
        learnings::{LearningEdit, LearningError, LearningLoad, learning_record_hash},
    },
    state::{StateDb, db::triage::SavedFinding},
};
use revu_tui::actions::{FindingRef, Receipt, Refresh};
use std::{collections::BTreeSet, path::Path};

#[cfg(test)]
mod tests;

pub(crate) struct Learnings<'a>(pub &'a LearningContext);

impl Learnings<'_> {
    pub fn list(&self) -> LearningLoad {
        self.0.store.load()
    }
    fn mutated(&self) -> Receipt<()> {
        Receipt::Committed {
            value: (),
            refresh: Some(Refresh::Learnings(self.0.repo_key.clone())),
        }
    }
    pub fn edit(&self, row: &Learning, mut edit: LearningEdit) -> Receipt<()> {
        if edit.scope.unwrap_or(row.scope) == LearningScope::Repo {
            edit.pattern = Some("**".into());
        }
        match self
            .0
            .store
            .update_if_unchanged(&row.id, &learning_record_hash(row), edit)
        {
            Ok(true) => self.mutated(),
            Ok(false) => Receipt::Conflict("learning changed; edit not applied".into()),
            Err(error) => Receipt::Failed(error.to_string()),
        }
    }
    pub fn remove(&self, row: &Learning, confirmed: bool) -> Receipt<()> {
        if !confirmed {
            return Receipt::Aborted("learning removal cancelled".into());
        }
        match self.0.store.remove_if_unchanged(
            &row.id,
            &row.source.thread,
            &learning_record_hash(row),
        ) {
            Ok(true) => self.mutated(),
            Ok(false) => Receipt::Conflict("learning changed; removal not applied".into()),
            Err(error) => Receipt::Failed(error.to_string()),
        }
    }
    pub async fn assess(&self, git: &Git, classifier: Option<ConflictClassifier<'_>>) -> Conflicts {
        assess_learning_conflicts(
            &self.0.store,
            effective_rules(git, &self.0.promotion_root),
            classifier,
        )
        .await
    }
    pub fn preview(&self, row: &Learning) -> Result<LearningPromotion, LearningError> {
        preview_learning_promotion(&self.0.promotion_root, row)
    }
    pub fn promote(&self, preview: LearningPromotion) -> Receipt<()> {
        match preview.publish(&self.0.store, true) {
            Ok(()) => self.mutated(),
            Err(error) if is_learning_conflict(&error) => Receipt::Conflict(error.to_string()),
            Err(error) => Receipt::Failed(error.to_string()),
        }
    }
}
fn is_learning_conflict(error: &LearningError) -> bool {
    matches!(error,LearningError::Io(error) if error.kind() == std::io::ErrorKind::AlreadyExists || error.kind() == std::io::ErrorKind::WouldBlock)
        || error.to_string().contains("changed")
}

#[derive(Default)]
pub(crate) struct TriageCallbacks(BTreeSet<String>);

impl TriageCallbacks {
    async fn recover(
        &mut self,
        service: &mut Triage<'_>,
        run_id: &str,
    ) -> Result<(), Box<Receipt<TriageReceipt>>> {
        if !self.0.contains(run_id) {
            let result = service.recover(None).await;
            if !matches!(&result, Ok(receipt) if receipt.status == TriageStatus::Committed) {
                return Err(Box::new(convert(result)));
            }
            self.0.insert(run_id.into());
        }
        Ok(())
    }

    pub async fn load(
        &mut self,
        service: &mut Triage<'_>,
        target: &FindingRef,
    ) -> Result<SavedFinding, String> {
        self.recover(service, &target.run_id)
            .await
            .map_err(|receipt| match *receipt {
                Receipt::Failed(error) | Receipt::Conflict(error) => error,
                _ => "triage recovery incomplete".into(),
            })?;
        service
            .db
            .read_tui_finding(service.repo, &target.run_id, &target.finding_id)
            .map_err(|error| error.to_string())
    }

    pub async fn apply(
        &mut self,
        service: &mut Triage<'_>,
        request: &TriageRequest,
    ) -> Receipt<TriageReceipt> {
        if request.outcome == Outcome::Rejected {
            if request.reason.as_deref().is_none_or(|reason| {
                reason
                    .trim_matches(revu_core::control::js_whitespace)
                    .is_empty()
            }) {
                return Receipt::Failed("rejection reason is required".into());
            }
            if request.learning.is_none() {
                return Receipt::Failed("rejection proposal unavailable".into());
            }
        }
        if let Err(receipt) = self.recover(service, &request.run_id).await {
            return *receipt;
        }
        convert(service.apply(request).await)
    }

    pub async fn undo(
        &mut self,
        service: &mut Triage<'_>,
        run_id: &str,
        session: &str,
    ) -> Receipt<TriageReceipt> {
        if let Err(receipt) = self.recover(service, run_id).await {
            return *receipt;
        }
        convert(service.undo_last(session).await)
    }
}

fn convert(result: Result<TriageReceipt, LearningError>) -> Receipt<TriageReceipt> {
    let receipt = match result {
        Ok(receipt) => receipt,
        Err(error) => return Receipt::Failed(error.to_string()),
    };
    match receipt.status {
        TriageStatus::Committed => {
            let target = receipt.projection.as_ref().and_then(|value| {
                Some(FindingRef {
                    run_id: value["runId"].as_str()?.into(),
                    finding_id: value["findingId"].as_str()?.into(),
                })
            });
            match target {
                Some(target) => Receipt::Committed {
                    value: receipt,
                    refresh: Some(Refresh::Finding(target)),
                },
                None => Receipt::Failed("triage receipt has no affected finding".into()),
            }
        }
        TriageStatus::Pending => Receipt::Pending,
        TriageStatus::Conflict => {
            Receipt::Conflict(receipt.error.unwrap_or_else(|| "triage conflict".into()))
        }
        TriageStatus::Failed => {
            Receipt::Failed(receipt.error.unwrap_or_else(|| "triage failed".into()))
        }
    }
}

pub(crate) async fn propose_rejection(
    state: &StateDb,
    target: &FindingRef,
    repo: &Path,
    tmp: &Path,
    git: &Git,
    reason: &str,
    classifier: Option<revu_engine::feedback::classify::Classifier<'_>>,
) -> Result<LearningCandidate, String> {
    use revu_engine::{
        feedback::classify::{ThreadInput, extract_learning_candidate},
        input::{
            git::GitOptions,
            rerun::materialize_recorded_input,
            reviewed_source::{CheckoutSource, read_checkout_source},
        },
        vcs::threads::ThreadComment,
    };
    let reason = reason.trim_matches(revu_core::control::js_whitespace);
    if reason.is_empty() {
        return Err("rejection reason is required".into());
    }
    let classifier =
        classifier.ok_or("rejection proposal unavailable: classifier runner is not configured")?;
    let (finding, event) = super::selection(state, target).map_err(|error| error.to_string())?;
    let chunk =
        super::paid::recorded_chunk(state, target, repo).map_err(|error| error.to_string())?;
    let cancelled = || classifier.cancel.is_cancelled();
    let prepared = materialize_recorded_input(
        git,
        repo,
        tmp,
        &chunk.input,
        GitOptions {
            cancelled: Some(&cancelled),
            ..Default::default()
        },
        &|_: &str| {},
    )
    .map_err(|error| error.to_string())?;
    let (status, excerpt) =
        match read_checkout_source(prepared.worktree.cwd(), &finding.file, 256 * 1024) {
            CheckoutSource::Text(source) => (
                "ok",
                source
                    .lines()
                    .skip(finding.line.saturating_sub(4) as usize)
                    .take(7)
                    .collect::<Vec<_>>()
                    .join("\n"),
            ),
            CheckoutSource::Missing => ("missing", String::new()),
            CheckoutSource::Unavailable => ("error", String::new()),
        };
    let id = format!(
        "tui:{}",
        finding.fingerprint.as_deref().unwrap_or(&finding.id)
    );
    let mut body = format!(
        "Rejection reason: {reason}\nFinding context:\nTitle: {}\nBody: {}\nCategory: {:?}/{:?}\nLocation: {}:{}",
        finding.title, finding.body, finding.source, finding.kind, finding.file, finding.line
    );
    if let Some(rule) = &finding.rule_id {
        body.push_str(&format!("\nRule id: {rule}"));
    }
    if let Some(rule) = event["rule_text"].as_str() {
        body.push_str(&format!("\nMatched rule: {rule}"));
    }
    let comment = ThreadComment {
        id: id.clone(),
        database_id: None,
        body,
        author: "local".into(),
        author_type: "User".into(),
        created_at: None,
        path: Some(finding.file.clone()),
        original_line: Some(finding.line),
        original_start_line: None,
        original_commit_id: Some(prepared.input.head_sha.clone()),
    };
    let thread = ThreadInput {
        id: &id,
        file: &finding.file,
        line: finding.line,
        comments: &[comment],
    };
    let candidate = extract_learning_candidate(
        &thread,
        Some(classifier),
        (status, &excerpt),
        Some(LearningCandidate::preference(reason.into())),
        &[&finding.title, &finding.body],
    )
    .await;
    let result = prepared.worktree.cleanup(git);
    if let Err(error) = result {
        return Err(format!(
            "cleanup failed: {}",
            error.to_string().chars().take(200).collect::<String>()
        ));
    }
    Ok(candidate.unwrap_or_else(|| LearningCandidate::preference(reason.into())))
}
