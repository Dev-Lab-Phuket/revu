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
use std::{
    collections::{BTreeMap, BTreeSet},
    path::Path,
};

#[cfg(test)]
mod tests;

pub(crate) struct Learnings<'a> {
    pub context: &'a LearningContext,
    pub run_id: Option<&'a str>,
    // The host resolves historical aliases; never infer them from the active cwd.
    pub aliases: &'a [&'a LearningContext],
    preview: Option<Promotion>,
}
struct Promotion {
    repo: String,
    run: Option<String>,
    id: String,
    hash: String,
    store: std::path::PathBuf,
    root: std::path::PathBuf,
    operation: LearningPromotion,
}
impl<'a> Learnings<'a> {
    pub fn new(
        context: &'a LearningContext,
        run_id: Option<&'a str>,
        aliases: &'a [&'a LearningContext],
    ) -> Self {
        Self {
            context,
            run_id,
            aliases,
            preview: None,
        }
    }
    pub fn list(&self) -> LearningLoad {
        let mut seen = BTreeSet::new();
        let mut result = LearningLoad::default();
        for context in std::iter::once(self.context).chain(self.aliases.iter().copied()) {
            let loaded = context.store.load();
            result.diagnostics.extend(loaded.diagnostics);
            result.learnings.extend(
                loaded
                    .learnings
                    .into_iter()
                    .filter(|row| seen.insert((row.id.clone(), row.source.thread.clone()))),
            );
        }
        result
    }
    fn owner(&self, row: &Learning) -> &LearningContext {
        std::iter::once(self.context)
            .chain(self.aliases.iter().copied())
            .find(|context| {
                context.store.load().learnings.iter().any(|candidate| {
                    candidate.id == row.id && candidate.source.thread == row.source.thread
                })
            })
            .unwrap_or(self.context)
    }
    fn mutated(&self) -> Receipt<()> {
        Receipt::Committed {
            value: (),
            refresh: Some(Refresh::Learnings(self.context.repo_key.clone())),
        }
    }
    pub fn edit(&self, row: &Learning, mut edit: LearningEdit) -> Receipt<()> {
        if edit.scope.unwrap_or(row.scope) == LearningScope::Repo {
            edit.pattern = Some("**".into());
        }
        match self
            .owner(row)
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
        match self.owner(row).store.remove_if_unchanged(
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
        let mut report = assess_learning_conflicts(
            &self.context.store,
            effective_rules(git, &self.context.promotion_root),
            classifier,
        )
        .await;
        if !self.aliases.is_empty() {
            // Do not claim the assessment covered alias rows the engine's single-store
            // port did not examine. Include the actual deduplicated total.
            let total = self
                .list()
                .learnings
                .iter()
                .filter(|row| row.scope == LearningScope::Repo)
                .count();
            if total > report.total {
                report.total = total;
                report.status = "partial";
                report.truncated = true;
                report.reason = Some(match report.reason.take() {
                    Some(reason) => format!("{reason}; additional learning owners not assessed"),
                    None => "additional learning owners not assessed".into(),
                });
            }
        }
        report
    }
    pub fn preview(
        &mut self,
        row: &Learning,
    ) -> Result<(String, Option<&'static str>), LearningError> {
        self.preview = None;
        let store = self.owner(row).store.path().to_owned();
        let operation = preview_learning_promotion(&self.context.promotion_root, row)?;
        let preview = (operation.diff(), operation.warning);
        self.preview = Some(Promotion {
            repo: self.context.repo_key.clone(),
            run: self.run_id.map(str::to_owned),
            id: row.id.clone(),
            hash: learning_record_hash(row),
            store,
            root: self.context.promotion_root.clone(),
            operation,
        });
        Ok(preview)
    }
    pub fn cancel_preview(&mut self) {
        self.preview = None;
    }
    pub fn promote(&mut self, row: &Learning) -> Receipt<()> {
        let Some(preview) = self.preview.take() else {
            return Receipt::Failed("preview promotion first".into());
        };
        let store = &self.owner(row).store;
        if preview.repo != self.context.repo_key
            || preview.root != self.context.promotion_root
            || preview.run.as_deref() != self.run_id
            || preview.id != row.id
            || preview.hash != learning_record_hash(row)
            || preview.store != store.path()
        {
            return Receipt::Failed("preview promotion first".into());
        }
        match preview.operation.publish(store, true) {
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
pub(crate) struct TriageCallbacks {
    by_run: BTreeMap<String, std::sync::Arc<tokio::sync::Mutex<RunTriage>>>,
}
impl TriageCallbacks {
    /// Callers for the same run share one recovery/revision sequence, including
    /// while recovery is pending. Different runs do not take each other's lock.
    pub fn for_run(&mut self, run_id: &str) -> std::sync::Arc<tokio::sync::Mutex<RunTriage>> {
        self.by_run.entry(run_id.into()).or_default().clone()
    }
}
#[derive(Default)]
pub(crate) struct RunTriage {
    recovered: bool,
    revisions: BTreeMap<(String, String), i64>,
}
impl RunTriage {
    async fn recover(
        &mut self,
        service: &mut Triage<'_>,
    ) -> Result<(), Box<Receipt<TriageReceipt>>> {
        if self.recovered {
            return Ok(());
        }
        let receipt = service
            .recover(None)
            .await
            .map_err(|e| Box::new(Receipt::Failed(e.to_string())))?;
        if receipt.status != TriageStatus::Committed {
            return Err(Box::new(convert(receipt, None)));
        }
        self.recovered = true;
        Ok(())
    }
    pub async fn load_recovered(
        &mut self,
        service: &mut Triage<'_>,
        target: &FindingRef,
    ) -> Result<SavedFinding, String> {
        self.recover(service)
            .await
            .map_err(|receipt| match *receipt {
                Receipt::Failed(error) | Receipt::Conflict(error) => error,
                _ => "triage recovery incomplete".into(),
            })?;
        self.load(service.db, service.repo, target)
            .map_err(|error| error.to_string())
    }
    pub fn cached_revision(&self, target: &FindingRef) -> Option<i64> {
        self.revisions
            .get(&(target.run_id.clone(), target.finding_id.clone()))
            .copied()
    }
    pub fn load(
        &mut self,
        db: &StateDb,
        repo: &str,
        target: &FindingRef,
    ) -> Result<SavedFinding, super::Error> {
        let row = db.read_tui_finding(repo, &target.run_id, &target.finding_id)?;
        self.revisions.insert(
            (target.run_id.clone(), target.finding_id.clone()),
            row.revision,
        );
        Ok(row)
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
        if let Err(receipt) = self.recover(service).await {
            return *receipt;
        }
        let target = FindingRef {
            run_id: request.run_id.clone(),
            finding_id: request.finding_id.clone(),
        };
        match service.apply(request).await {
            Ok(result) => self.settle(service, result, Some(target)),
            Err(error) => Receipt::Failed(error.to_string()),
        }
    }
    pub async fn undo(
        &mut self,
        service: &mut Triage<'_>,
        session: &str,
    ) -> Receipt<TriageReceipt> {
        if let Err(receipt) = self.recover(service).await {
            return *receipt;
        }
        match service.undo_last(session).await {
            Ok(result) => self.settle(service, result, None),
            Err(error) => Receipt::Failed(error.to_string()),
        }
    }
    fn settle(
        &mut self,
        service: &Triage<'_>,
        receipt: TriageReceipt,
        requested: Option<FindingRef>,
    ) -> Receipt<TriageReceipt> {
        let actual = receipt.projection.as_ref().and_then(|value| {
            Some(FindingRef {
                run_id: value["runId"].as_str()?.into(),
                finding_id: value["findingId"].as_str()?.into(),
            })
        });
        if receipt.status == TriageStatus::Conflict {
            if let Some(target) = actual.or(requested) {
                self.revisions.remove(&(target.run_id, target.finding_id));
            } else {
                self.revisions.clear();
            }
            return convert(receipt, None);
        }
        if receipt.status == TriageStatus::Committed {
            let Some(target) = actual else {
                return Receipt::Failed("triage receipt has no affected finding".into());
            };
            self.revisions
                .remove(&(target.run_id.clone(), target.finding_id.clone()));
            if let Err(error) = self.load(service.db, service.repo, &target) {
                return Receipt::Failed(error.to_string());
            }
            return convert(receipt, Some(Refresh::Finding(target)));
        }
        convert(receipt, None)
    }
}
fn convert(receipt: TriageReceipt, refresh: Option<Refresh>) -> Receipt<TriageReceipt> {
    match receipt.status {
        TriageStatus::Committed => Receipt::Committed {
            value: receipt,
            refresh,
        },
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
