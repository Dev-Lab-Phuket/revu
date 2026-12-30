use std::{
    cell::{Ref, RefCell},
    collections::{BTreeMap, HashSet},
};

use revu_core::types::{CacheStatus, Finding, TaskCounts};

use super::{
    app::Filter,
    text::{StyledLine, pad, styled_rows},
};

#[derive(Clone, Debug, PartialEq)]
pub struct RunStart {
    pub id: String,
    pub repo: String,
    pub mode: String,
    pub profile: String,
    pub reason: String,
    pub chunks: u64,
    pub reviewers: Vec<String>,
    pub planned: u64,
    pub head: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Stage {
    pub done: bool,
    pub duration_ms: Option<u64>,
    pub counts: BTreeMap<String, u64>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Progress {
    pub completed: u64,
    pub planned: u64,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Task {
    pub id: Option<String>,
    pub reviewer: String,
    pub kind: Option<String>,
    pub chunk_id: Option<String>,
    pub chunk: u64,
    pub sample: u64,
    pub gate: bool,
    pub reused: bool,
    pub tokens: u64,
    pub cost: Option<f64>,
    pub cost_incomplete: bool,
    pub duration_ms: u64,
    pub eta_ms: u64,
    pub progress: Progress,
}

#[derive(Clone, Debug, PartialEq)]
pub enum Outcome {
    Completed { partial: bool, code: i32 },
    Failed { aborted: bool, error: String },
}

#[derive(Clone, Debug, PartialEq)]
pub struct Refusal {
    pub reason: Option<String>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct TerminalEvent {
    pub outcome: Outcome,
    pub refusal: Option<Refusal>,
    pub counts: Option<TaskCounts>,
    pub cache: Option<String>,
    pub cache_status: Option<CacheStatus>,
    pub tokens: Option<u64>,
    pub cost: Option<f64>,
}

impl TerminalEvent {
    pub fn exit_code(&self) -> i32 {
        match self.outcome {
            Outcome::Completed {
                partial: true,
                code,
            } => code.max(2),
            Outcome::Completed {
                partial: false,
                code,
            } => code,
            Outcome::Failed { aborted: true, .. } => 130,
            Outcome::Failed { aborted: false, .. } => 1,
        }
    }
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct ProgressState {
    pub run: Option<RunStart>,
    pub stages: Vec<(String, Stage)>,
    pub review: Progress,
    pub verifier: Progress,
    pub tasks: Vec<Task>,
    task_keys: HashSet<String>,
    identified_review_tasks: u64,
    findings: Findings,
    pub rules: BTreeMap<String, String>,
    pub retries: u64,
    retry_keys: HashSet<String>,
    pub live_turns: BTreeMap<String, (String, u64, u64)>,
    pub skipped: Option<String>,
    pub qmd: Option<String>,
    pub terminal: Option<TerminalEvent>,
}

#[derive(Clone, Debug, Default)]
struct Findings {
    items: Vec<Finding>,
    ids: HashSet<String>,
    visible: RefCell<Option<(Filter, Vec<usize>)>>,
}

impl PartialEq for Findings {
    fn eq(&self, other: &Self) -> bool {
        self.items == other.items
    }
}

impl ProgressState {
    pub fn findings(&self) -> &[Finding] {
        &self.findings.items
    }

    pub(super) fn visible_findings(&self, filter: &Filter) -> Ref<'_, [usize]> {
        let cache = &self.findings.visible;
        if !cache
            .borrow()
            .as_ref()
            .is_some_and(|(cached, _)| cached == filter)
        {
            let items = self.findings();
            let mut indices: Vec<_> = items
                .iter()
                .enumerate()
                .filter_map(|(i, finding)| filter.matches(finding).then_some(i))
                .collect();
            indices.sort_by(|&a, &b| {
                let (a, b) = (&items[a], &items[b]);
                a.severity
                    .cmp(&b.severity)
                    .then_with(|| a.file.encode_utf16().cmp(b.file.encode_utf16()))
                    .then(a.line.cmp(&b.line))
            });
            *cache.borrow_mut() = Some((filter.clone(), indices));
        }
        Ref::map(cache.borrow(), |cached| {
            let (_, indices) = cached.as_ref().expect("visible findings initialized");
            indices.as_slice()
        })
    }

    pub fn start(&mut self, run: RunStart) {
        self.review = Progress {
            completed: 0,
            planned: run.planned,
        };
        self.run = Some(run);
    }

    pub fn stage(&mut self, name: String, state: Stage) {
        if let Some((_, old)) = self.stages.iter_mut().find(|(key, _)| key == &name) {
            // A redelivered start must not undo a completed stage.
            if !old.done || state.done {
                *old = state;
            }
        } else {
            self.stages.push((name, state));
        }
    }

    pub fn task(&mut self, task: Task) {
        let key = task.id.clone().unwrap_or_else(|| {
            format!(
                "{}\0{}\0{}\0{}\0{}",
                task.reviewer,
                task.kind.as_deref().unwrap_or("ordinary"),
                task.chunk_id.as_deref().unwrap_or_default(),
                task.chunk,
                task.sample
            )
        });
        if !self.task_keys.insert(key) {
            return;
        }
        let verifier = task.reviewer == "verifier";
        if !verifier && !task.gate && task.id.is_some() {
            self.identified_review_tasks += 1;
        }
        if !task.gate {
            let progress = if verifier {
                &mut self.verifier
            } else {
                &mut self.review
            };
            progress.planned = progress.planned.max(task.progress.planned);
            progress.completed = if task.id.is_some() && !verifier {
                self.identified_review_tasks
            } else {
                progress.completed.max(task.progress.completed)
            };
            self.live_turns
                .remove(task.id.as_deref().unwrap_or(&task.reviewer));
        }
        self.tasks.push(task);
    }

    pub fn finding(&mut self, finding: Finding, rule: Option<String>) {
        if !self.findings.ids.insert(finding.id.clone()) {
            return;
        }
        if let Some(rule) = rule.filter(|rule| !rule.is_empty()) {
            self.rules.insert(finding.id.clone(), rule);
        }
        self.findings.items.push(finding);
        *self.findings.visible.get_mut() = None;
    }

    pub fn retry(&mut self, reviewer: &str, id: Option<&str>, identity: String) {
        if self.retry_keys.insert(identity) {
            self.retries += 1;
            self.live_turns.remove(id.unwrap_or(reviewer));
        }
    }

    pub fn heartbeat(&mut self, id: Option<String>, reviewer: String, turns: u64, max: u64) {
        if self.terminal.is_none() {
            self.live_turns.insert(
                id.unwrap_or_else(|| reviewer.clone()),
                (reviewer, turns, max),
            );
        }
    }

    pub fn totals(&self) -> Totals {
        let mut totals = Totals::default();
        let mut duration = 0.;
        totals.cost_complete = !self.tasks.is_empty();
        for task in &self.tasks {
            if !task.reused {
                totals.tokens += task.tokens;
            }
            let cost = if task.reused { Some(0.) } else { task.cost };
            if let Some(cost) = cost {
                *totals.cost.get_or_insert(0.) += cost;
            }
            totals.cost_complete &= task.reused || (cost.is_some() && !task.cost_incomplete);
            duration += task.duration_ms as f64;
        }
        if !self.tasks.is_empty() {
            totals.mean_ms = Some(duration / self.tasks.len() as f64);
        }
        if self.terminal.is_none() {
            totals.eta_ms = self.tasks.last().map(|t| t.eta_ms);
        }
        totals
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Totals {
    pub tokens: u64,
    pub cost: Option<f64>,
    pub cost_complete: bool,
    pub mean_ms: Option<f64>,
    pub eta_ms: Option<u64>,
}

fn duration(ms: f64) -> String {
    if ms < 1_000. {
        format!("{}ms", ms.round())
    } else {
        format!("{:.1}s", ms / 1_000.)
    }
}

pub fn progress_rows(state: &ProgressState, width: usize, height: usize) -> Vec<StyledLine> {
    let mut body = vec![StyledLine::from("revu — progress").fg("heading").bold(true)];
    let Some(run) = &state.run else {
        body.push(StyledLine::from("Waiting for run to start…").fg("muted"));
        return styled_rows(&body, width).into_iter().take(height).collect();
    };
    body.extend([
        format!(
            "{}  {}  profile:{} ({})",
            run.repo, run.mode, run.profile, run.reason
        )
        .into(),
        format!(
            "plan: {} chunks · {} · {} review runs",
            run.chunks,
            run.reviewers.join(","),
            run.planned
        )
        .into(),
        "".into(),
        StyledLine::from("Stages").bold(true),
    ]);
    if state.stages.is_empty() {
        body.push("  (none started)".into());
    }
    for (name, stage) in &state.stages {
        let time = stage
            .duration_ms
            .map_or_else(String::new, |ms| format!("  {}", duration(ms as f64)));
        let label = if stage.done {
            "✓ done"
        } else {
            "▶ running"
        };
        body.push(
            StyledLine::from(format!("  {}{label}{time}", pad(name, 12))).fg(if stage.done {
                "success"
            } else {
                "warning"
            }),
        );
    }
    let mut counters = format!(
        "review {}/{}   verifier {}/{}",
        state.review.completed,
        state.review.planned,
        state.verifier.completed,
        state.verifier.planned
    );
    if state.terminal.is_none() && !state.live_turns.is_empty() {
        let mut turns: Vec<_> = state.live_turns.values().collect();
        turns.sort();
        let multiple = turns.len() > 1;
        let labels: Vec<_> = turns
            .into_iter()
            .map(|(reviewer, n, max)| {
                if multiple {
                    format!("{reviewer} {n}/{max} turns")
                } else {
                    format!("{n}/{max} turns")
                }
            })
            .collect();
        counters.push_str(&format!("   {}", labels.join(", ")));
    }
    body.extend(["".into(), counters.into()]);
    if state.retries > 0 {
        body.push(StyledLine::from(format!("retries: {}", state.retries)).fg("warning"));
    }
    let totals = state.totals();
    let mean = totals.mean_ms.map_or_else(|| "n/a".into(), duration);
    let eta = totals.eta_ms.map_or_else(
        || {
            if state.terminal.is_some() {
                "-".into()
            } else {
                "n/a".into()
            }
        },
        |ms| duration(ms as f64),
    );
    let cost = totals.cost.map_or_else(String::new, |cost| {
        let suffix = if totals.cost_complete {
            ""
        } else {
            " (partial, some task costs unavailable)"
        };
        format!("   cost: ${cost:.4}{suffix}")
    });
    body.extend([
        "".into(),
        format!("mean task time: {mean}   ETA: {eta}").into(),
        format!("tokens: {}{cost}", totals.tokens).into(),
    ]);
    let mut summary = Vec::new();
    if let Some(terminal) = &state.terminal {
        if let Some(cache) = &terminal.cache {
            body.push(StyledLine::from(cache.clone()).fg(
                if matches!(
                    terminal.cache_status,
                    Some(CacheStatus::Active | CacheStatus::Written)
                ) {
                    "success"
                } else {
                    "warning"
                },
            ));
        }
        let label = match &terminal.outcome {
            Outcome::Completed { .. } if terminal.refusal.is_some() => terminal
                .refusal
                .as_ref()
                .and_then(|refusal| refusal.reason.as_deref())
                .map_or_else(|| "refused".into(), |reason| format!("refused ({reason})")),
            Outcome::Completed { partial, .. } => state.skipped.as_ref().map_or_else(
                || {
                    if *partial {
                        "partial".into()
                    } else {
                        "completed".into()
                    }
                },
                |reason| format!("skipped: {reason}"),
            ),
            Outcome::Failed { aborted, error } => {
                format!("{}: {error}", if *aborted { "aborted" } else { "failed" })
            }
        };
        let partial = matches!(terminal.outcome, Outcome::Completed { partial: true, .. });
        let token = match terminal.outcome {
            Outcome::Failed { .. } => "error",
            Outcome::Completed { .. }
                if terminal.refusal.is_some() || partial || state.skipped.is_some() =>
            {
                "warning"
            }
            _ => "success",
        };
        summary.push(
            StyledLine::from(format!("status: {label}"))
                .fg(token)
                .bold(true),
        );
        if let Some(c) = &terminal.counts {
            let tasks_token = match terminal.outcome {
                Outcome::Failed { aborted: false, .. } => "error",
                _ if c.failed > 0 => "error",
                Outcome::Completed { .. } if terminal.refusal.is_some() => "warning",
                Outcome::Failed { aborted: true, .. } => "warning",
                _ if partial
                    || state.skipped.is_some()
                    || c.successful != c.completed
                    || c.completed != c.planned =>
                {
                    "warning"
                }
                _ => "success",
            };
            summary.push(
                StyledLine::from(format!(
                    "tasks: planned {}  completed {}  successful {}  failed {}",
                    c.planned, c.completed, c.successful, c.failed
                ))
                .fg(tasks_token),
            );
        }
    } else {
        summary.push(
            StyledLine::from("status: incomplete (live) — no terminal event yet")
                .fg("warning")
                .bold(true),
        );
    }
    if let Some(qmd) = &state.qmd {
        summary.push(qmd.clone().into());
    }
    body.push("".into());
    let mut body = styled_rows(&body, width);
    let mut summary = styled_rows(&summary, width);
    if body.len() + summary.len() > height {
        summary.truncate(height.saturating_sub(1));
        let body_rows = height - summary.len();
        if body_rows >= 3 {
            body.truncate(body_rows - 1);
            body.extend(
                StyledLine::from("… progress details omitted")
                    .fg("muted")
                    .wrap(width)
                    .into_iter()
                    .take(1),
            );
        } else {
            body.truncate(body_rows);
        }
    }
    body.extend(summary);
    body
}

#[cfg(test)]
mod tests {
    use super::*;
    use revu_core::types::{FindingKind, FindingSource, Severity, Verdict};

    fn finding(severity: Severity) -> Finding {
        Finding {
            id: format!("{severity:?}"),
            source: FindingSource::Correctness,
            kind: FindingKind::Bug,
            severity,
            file: "a.rs".into(),
            line: 1,
            end_line: None,
            rule_id: None,
            title: String::new(),
            body: String::new(),
            suggestion: None,
            suggestion_base: None,
            confidence: 1.0,
            verdict: Verdict::Real,
            fingerprint: None,
            custom_agent_name: None,
            seen_in: None,
            verifier_reason: None,
        }
    }

    #[test]
    fn tui_render_reuses_finding_indices_until_append() {
        let mut state = ProgressState::default();
        for severity in [Severity::Low, Severity::High] {
            state.finding(finding(severity), None);
        }
        let filter = Filter::default();
        {
            let first = state.visible_findings(&filter);
            let repeated = state.visible_findings(&filter);
            assert_eq!(&*first, &[1, 0]);
            assert_eq!(first.as_ptr(), repeated.as_ptr());
        }
        state.finding(finding(Severity::Critical), None);
        assert_eq!(&*state.visible_findings(&filter), &[2, 1, 0]);
    }
}
