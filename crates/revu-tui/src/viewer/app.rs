use std::collections::BTreeMap;

use crate::theme::Theme;
use ratatui::{
    Frame,
    layout::Rect,
    style::{Modifier, Style},
    text::Span,
    widgets::{Block, Paragraph},
};
use revu_core::types::{
    Finding, FindingKind, FindingSource, Outcome as FindingOutcome, Severity, TaskCounts, Verdict,
};

use super::{
    KeyCode, KeyEvent, Progress, ProgressState, StyledLine, clip, progress_rows, styled_rows,
    terminal::{is_interrupt, plain},
    text::pad,
};

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Dashboard {
    pub rows: Vec<RunRow>,
    pub learning_counts: BTreeMap<String, usize>,
    pub doctor: String,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct RunRow {
    pub id: String,
    pub repo: String,
    pub pr: Option<u64>,
    pub mode: String,
    pub profile: String,
    pub status: String,
    pub findings: u64,
    pub tokens: u64,
    pub cost: Option<f64>,
    pub cost_complete: bool,
    pub progress: Option<Progress>,
    pub counts: Option<TaskCounts>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DetailRequest {
    pub run_id: String,
    pub finding_id: String,
    generation: u64,
}

#[derive(Clone, Debug, Default)]
pub struct Excerpt {
    pub start_line: u64,
    pub text: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Command {
    None,
    Quit,
    Detach,
    Open(String),
    Shortcut(KeyEvent),
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Page {
    #[default]
    Dashboard,
    Progress,
    Findings,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
enum Focus {
    #[default]
    List,
    Detail,
    Excerpt,
}

#[derive(Default)]
pub struct Viewer {
    pub dashboard: Dashboard,
    pub progress: ProgressState,
    pub diagnostic: Option<String>,
    theme: Option<Theme>,
    page: Page,
    help: bool,
    parent: bool,
    closed: bool,
    run: Option<String>,
    row: usize,
    row_scroll: usize,
    run_filter: String,
    run_filter_editing: bool,
    finding: usize,
    finding_scroll: usize,
    detail_scroll: usize,
    excerpt_scroll: usize,
    focus: Focus,
    compact: bool,
    filter_input: Option<String>,
    filter: Filter,
    detail_generation: u64,
    detail: Option<(DetailRequest, Result<Option<Excerpt>, String>)>,
    outcomes: BTreeMap<(String, String), Option<FindingOutcome>>,
    syntax: crate::syntax::Session,
}

impl Viewer {
    /// Construct a viewer with an explicitly owned syntax session.
    pub fn with_syntax(syntax: crate::syntax::Session) -> Self {
        Self {
            syntax,
            ..Self::default()
        }
    }

    pub fn set_theme(&mut self, theme: Theme) {
        self.theme = Some(theme);
    }
    pub fn page(&self) -> Page {
        self.page
    }
    pub fn run_id(&self) -> Option<&str> {
        self.run.as_deref()
    }
    pub fn has_dashboard(&self) -> bool {
        self.parent
    }
    pub fn selected_run(&self) -> Option<&RunRow> {
        self.visible_runs().take(self.row.saturating_add(1)).last()
    }

    pub fn replace_runs(&mut self, rows: Vec<RunRow>) {
        let selected = self.selected_run().map(|row| row.id.clone());
        self.dashboard.rows = rows;
        self.restore_run_selection(selected.as_deref());
    }

    fn visible_runs(&self) -> impl Iterator<Item = &RunRow> {
        let query = normalize_run_filter(&self.run_filter);
        self.dashboard
            .rows
            .iter()
            .filter(move |row| query.is_empty() || row.matches(&query))
    }

    fn clamp_run_selection(&mut self) -> usize {
        let count = self.visible_runs().count();
        self.row = self.row.min(count.saturating_sub(1));
        count
    }

    fn restore_run_selection(&mut self, id: Option<&str>) {
        self.row = id
            .and_then(|id| self.visible_runs().position(|row| row.id == id))
            .unwrap_or(0);
    }

    fn edit_run_filter(&mut self, edit: impl FnOnce(&mut String)) {
        let selected = self.selected_run().map(|row| row.id.clone());
        edit(&mut self.run_filter);
        self.restore_run_selection(selected.as_deref());
    }

    fn run_filter_key(&mut self, key: KeyCode) {
        match key {
            KeyCode::Esc => {
                self.run_filter_editing = false;
                self.edit_run_filter(String::clear);
            }
            KeyCode::Enter => self.run_filter_editing = false,
            KeyCode::Backspace if !self.run_filter.is_empty() => {
                self.edit_run_filter(|query| {
                    query.pop();
                });
            }
            KeyCode::Char(ch) if !ch.is_control() => {
                self.edit_run_filter(|query| query.push(ch));
            }
            _ => (),
        }
    }

    pub fn set_finding_outcome(
        &mut self,
        run: &str,
        finding: &str,
        outcome: Option<FindingOutcome>,
    ) {
        self.outcomes
            .insert((run.to_owned(), finding.to_owned()), outcome);
    }
    pub fn poll_syntax(&mut self) -> bool {
        self.syntax.poll()
    }
    pub fn is_closed(&self) -> bool {
        self.closed
    }
    /// Action adapters can suspend subscription reads during external editor ownership.
    pub fn selected_finding(&self) -> Option<&Finding> {
        let index = *self
            .progress
            .visible_findings(&self.filter)
            .get(self.finding)?;
        self.progress.findings().get(index)
    }

    pub fn open(&mut self, id: String, progress: ProgressState, parent: bool) {
        if self.closed {
            return;
        }
        self.run = Some(id);
        self.progress = progress;
        self.parent = parent;
        self.page = Page::Progress;
        self.filter = Filter::default();
        self.finding = 0;
        self.finding_scroll = 0;
        self.focus = Focus::List;
        self.compact = false;
        self.diagnostic = None;
        self.invalidate_excerpt();
    }

    pub fn destroy(&mut self) -> bool {
        if self.closed {
            return false;
        }
        self.closed = true;
        self.invalidate_excerpt();
        true
    }

    pub fn invalidate_excerpt(&mut self) {
        self.detail_generation = self.detail_generation.wrapping_add(1);
        self.detail = None;
        self.detail_scroll = 0;
        self.excerpt_scroll = 0;
    }

    pub fn detail_request(&self) -> Option<DetailRequest> {
        if self.closed || self.page != Page::Findings {
            return None;
        }
        Some(DetailRequest {
            run_id: self.run.clone()?,
            finding_id: self.selected_finding()?.id.clone(),
            generation: self.detail_generation,
        })
    }

    pub fn apply_excerpt(
        &mut self,
        request: DetailRequest,
        result: Result<Option<Excerpt>, String>,
    ) -> bool {
        if self.detail_request().as_ref() != Some(&request) {
            return false;
        }
        self.detail = Some((request, result));
        true
    }

    pub fn key(&mut self, key: KeyEvent) -> Command {
        if self.closed {
            return Command::None;
        }
        if is_interrupt(key) {
            self.destroy();
            return Command::Quit;
        }
        if !plain(key) {
            return Command::None;
        }
        if self.page == Page::Dashboard && self.run_filter_editing {
            self.run_filter_key(key.code);
            return Command::None;
        }
        if let Some(input) = &mut self.filter_input {
            match key.code {
                KeyCode::Esc => self.filter_input = None,
                KeyCode::Enter => {
                    self.filter = Filter::parse(input);
                    self.filter_input = None;
                    self.finding = 0;
                    self.finding_scroll = 0;
                    self.invalidate_excerpt();
                }
                KeyCode::Backspace => {
                    input.pop();
                }
                KeyCode::Char(ch) => input.push(ch),
                _ => (),
            }
            return Command::None;
        }
        match key.code {
            KeyCode::Char('?') => {
                self.help = !self.help;
                return Command::None;
            }
            KeyCode::Esc | KeyCode::Char('q') if self.help => {
                self.help = false;
                return Command::None;
            }
            KeyCode::Esc if self.page == Page::Dashboard && !self.run_filter.is_empty() => {
                self.edit_run_filter(String::clear);
                return Command::None;
            }
            KeyCode::Char('q') | KeyCode::Esc => {
                match self.page {
                    Page::Findings => {
                        self.page = Page::Progress;
                        self.invalidate_excerpt();
                    }
                    Page::Progress if self.parent => {
                        self.page = Page::Dashboard;
                        self.run = None;
                        self.diagnostic = None;
                        return Command::Detach;
                    }
                    _ => {
                        self.destroy();
                        return Command::Quit;
                    }
                }
                return Command::None;
            }
            KeyCode::Char('t') if self.help => {
                self.help = false;
                return Command::Shortcut(key);
            }
            _ if self.help => return Command::None,
            _ => (),
        }
        let movement = match key.code {
            KeyCode::Down | KeyCode::Char('j') => Some(1),
            KeyCode::Up | KeyCode::Char('k') => Some(-1),
            _ => None,
        };
        let run_count = if self.page == Page::Dashboard {
            self.clamp_run_selection()
        } else {
            0
        };
        match (self.page, key.code, movement) {
            (Page::Dashboard, KeyCode::Char('/'), _) => {
                self.run_filter_editing = true;
            }
            (Page::Dashboard, KeyCode::Enter, _) => {
                return self
                    .selected_run()
                    .map_or(Command::None, |row| Command::Open(row.id.clone()));
            }
            (Page::Dashboard, _, Some(delta)) => {
                self.row = move_by(self.row, delta, run_count);
            }
            (Page::Progress, KeyCode::Enter, _) if !self.progress.findings().is_empty() => {
                self.page = Page::Findings
            }
            (Page::Progress, KeyCode::Enter, _) => (),
            (Page::Findings, KeyCode::Tab, _) => {
                self.focus = match self.focus {
                    Focus::List => Focus::Detail,
                    Focus::Detail => Focus::Excerpt,
                    Focus::Excerpt => Focus::List,
                }
            }
            (Page::Findings, KeyCode::Char('/'), _) => self.filter_input = Some(String::new()),
            (Page::Findings, KeyCode::Char('e'), _) => {
                self.compact = !self.compact;
                self.detail_scroll = 0;
            }
            (Page::Findings, _, Some(delta)) => match self.focus {
                Focus::List => {
                    let count = self.progress.visible_findings(&self.filter).len();
                    let next = move_by(self.finding, delta, count);
                    if self.finding != next {
                        self.finding = next;
                        self.invalidate_excerpt();
                    }
                }
                Focus::Detail => {
                    self.detail_scroll = self.detail_scroll.saturating_add_signed(delta)
                }
                Focus::Excerpt => {
                    self.excerpt_scroll = self.excerpt_scroll.saturating_add_signed(delta)
                }
            },
            _ => return Command::Shortcut(key),
        }
        Command::None
    }

    pub fn render(&mut self, frame: &mut Frame<'_>) {
        let full = frame.area();
        if self.closed || full.is_empty() {
            return;
        }
        if let Some(theme) = &self.theme {
            let style = Style::default()
                .fg(theme.terminal("text"))
                .bg(theme.terminal("bg"));
            frame.render_widget(Block::default().style(style), full);
        }
        let span = full.width.min(160);
        let area = Rect {
            x: full.x + (full.width - span) / 2,
            width: span,
            ..full
        };
        let width = usize::from(area.width);
        let body = Rect {
            height: area.height.saturating_sub(1),
            ..area
        };
        let run_count = if self.page == Page::Dashboard {
            self.clamp_run_selection()
        } else {
            0
        };
        let editing_runs = self.page == Page::Dashboard && self.run_filter_editing;
        if editing_runs && body.is_empty() {
            // The sole terminal row belongs to the input, not the footer.
            self.paint_run_filter(frame, area, run_count);
            return;
        }
        let hint = self.hint(width, usize::from(body.height));
        let hint = clip(&hint, width, false);
        let hint = format!(
            "{}{}",
            " ".repeat(width.saturating_sub(super::text::width(&hint)) / 2),
            hint
        );
        paint(
            frame,
            Rect {
                y: area.bottom() - 1,
                height: 1,
                ..area
            },
            &[StyledLine::from(hint).fg("muted")],
            self.theme.as_ref(),
        );
        if width < 60 {
            let notice = if editing_runs {
                self.paint_run_filter(frame, body, run_count);
                below(body, 1)
            } else {
                body
            };
            paint(
                frame,
                notice,
                &[
                    StyledLine::from("Terminal too narrow (min 60 cols). Resize to continue.")
                        .fg("warning"),
                ],
                self.theme.as_ref(),
            );
            return;
        }
        if self.help {
            paint(
                frame,
                body,
                &styled_rows(
                    &[
                        StyledLine::from("revu — help").fg("heading").bold(true),
                        StyledLine::from("Navigation").bold(true),
                        "j/k or arrows: move".into(),
                        "enter: open".into(),
                        "tab: focus list/detail/excerpt".into(),
                        "/: filter runs or findings".into(),
                        "e: compact/full".into(),
                        StyledLine::from("?: help   q: back/quit").fg("muted"),
                    ],
                    width,
                ),
                self.theme.as_ref(),
            );
            return;
        }
        match self.page {
            Page::Dashboard => self.render_dashboard(frame, body, run_count),
            Page::Progress => {
                let rows = usize::from(body.height);
                let mut lines = self.diagnostic.as_ref().map_or_else(Vec::new, |error| {
                    StyledLine::from(format!("Run error: {error}"))
                        .fg("error")
                        .bold(true)
                        .wrap(width)
                });
                lines.truncate(rows.min(rows.saturating_sub(3).max(1)));
                lines.extend(progress_rows(
                    &self.progress,
                    width,
                    rows.saturating_sub(lines.len()),
                ));
                paint(frame, body, &lines, self.theme.as_ref());
            }
            Page::Findings => self.render_findings(frame, body),
        }
    }

    fn hint(&self, width: usize, rows: usize) -> String {
        if width < 60 {
            return if self.page == Page::Dashboard && self.run_filter_editing {
                let full = "ctrl-c quit  enter keep  esc clear";
                let short = "esc clear  enter keep";
                if width >= full.len() {
                    full
                } else if width >= short.len() {
                    short
                } else {
                    "esc clear"
                }
                .into()
            } else {
                "q quit".into()
            };
        }
        if self.help {
            return "esc / q / ?  close help".into();
        }
        match self.page {
            Page::Dashboard if self.run_filter_editing => "enter keep filter  esc clear".into(),
            Page::Dashboard => {
                let filter = if self.run_filter.is_empty() {
                    "/ filter  "
                } else {
                    "/ edit  esc clear  "
                };
                if self.selected_run().is_some() {
                    format!("{filter}j/k move  enter open  ? help  t theme  q quit  l learnings")
                } else {
                    format!("{filter}l learnings  ? help  t theme  q quit")
                }
            }
            Page::Progress => format!(
                "q {}  enter findings  ?  help",
                if self.parent { "back" } else { "quit" }
            ),
            Page::Findings
                if rows.saturating_sub(self.findings_header(width).len())
                    < if width >= 140 { 2 } else { 4 } =>
            {
                "q back  ? help".into()
            }
            Page::Findings if self.filter_input.is_some() => "enter apply  esc cancel".into(),
            Page::Findings => {
                let next = match self.focus {
                    Focus::List => "detail",
                    Focus::Detail => "excerpt",
                    Focus::Excerpt => "list",
                };
                if width < 110 {
                    format!("q back  tab→{next}  j/k move/scroll  / filter  ? help")
                } else {
                    format!(
                        "q back  tab→{next}  j/k scroll  a/d/r/u triage  A ask  f/F/o/R actions  e detail  l learnings  ? help"
                    )
                }
            }
        }
    }

    fn findings_header(&self, width: usize) -> Vec<StyledLine> {
        let filter = self
            .filter_input
            .as_ref()
            .map_or_else(|| self.filter.label(), |s| format!("/{s}"));
        styled_rows(
            &[
                StyledLine::from("revu — findings").fg("heading").bold(true),
                StyledLine::from(filter).fg(if self.filter_input.is_some() {
                    "accent"
                } else {
                    "muted"
                }),
            ],
            width,
        )
    }

    fn paint_run_filter(&self, frame: &mut Frame<'_>, area: Rect, count: usize) {
        let width = usize::from(area.width);
        let prefix = if width > "filter: /".len() + 1 {
            "filter: /"
        } else {
            "/"
        };
        let counts = format!(" ({count} of {})", self.dashboard.rows.len());
        let available = width.saturating_sub(prefix.len() + 1);
        let counts = if counts.len() + super::text::width(&self.run_filter) <= available {
            &counts
        } else {
            ""
        };
        let query = clip_query_tail(&self.run_filter, available - counts.len());
        let cursor = (prefix.len() + super::text::width(&query)).min(width - 1);
        frame.set_cursor_position((area.x + cursor as u16, area.y));
        paint(
            frame,
            Rect { height: 1, ..area },
            &[StyledLine::from(format!("{prefix}{query}{counts}"))
                .fg("accent")
                .bold(true)],
            self.theme.as_ref(),
        );
    }

    fn render_dashboard(&mut self, frame: &mut Frame<'_>, area: Rect, count: usize) {
        let width = usize::from(area.width);
        let doctor = if self.dashboard.doctor.is_empty() {
            "doctor: no data"
        } else {
            &self.dashboard.doctor
        };
        let filtering = self.run_filter_editing || !self.run_filter.is_empty();
        let no_runs = !filtering && self.dashboard.rows.is_empty();
        let heading = if no_runs {
            "No runs yet. Run `revu branch` or `revu staged` to start one."
        } else {
            "Runs (recent + in-flight)"
        };
        let height = usize::from(area.height);
        let mut lines = self.diagnostic.as_ref().map_or_else(Vec::new, |error| {
            StyledLine::from(format!("Dashboard error: {error}"))
                .fg("error")
                .bold(true)
                .wrap(width)
        });
        // Editing captures keys, so reserve its input row before the error and
        // result (or empty state). Otherwise the error and result take priority.
        let show_input = self.run_filter_editing && height > 0;
        let remaining = height - usize::from(show_input);
        let error_rows = usize::from(!lines.is_empty());
        let show_result = !no_runs && remaining > error_rows;
        let show_filter = !show_input && filtering && remaining >= error_rows + 2;
        let header_budget = remaining - usize::from(show_result) - usize::from(show_filter);
        lines.extend(styled_rows(
            &[
                StyledLine::from("revu — dashboard")
                    .fg("heading")
                    .bold(true),
                StyledLine::from(doctor).fg("muted"),
                "".into(),
                StyledLine::from(heading).bold(!no_runs),
            ],
            width,
        ));
        lines.truncate(header_budget);
        if show_filter {
            let counts = format!(" ({count} of {})", self.dashboard.rows.len());
            let prefix = "filter: ";
            let query_width = width.saturating_sub(prefix.len() + counts.len());
            let query = clip(&self.run_filter, query_width, true);
            lines.push(
                StyledLine::from(format!("{prefix}{query}{counts}"))
                    .fg("muted")
                    .bold(true),
            );
        }
        if filtering && count == 0 && lines.len() < remaining {
            lines.push(StyledLine::from("No runs match").fg("muted"));
        }
        let mut footer = vec!["".into(), StyledLine::from("Learnings by repo").bold(true)];
        if self.dashboard.learning_counts.is_empty() {
            footer.push("  none recorded".into());
        }
        for (repo, n) in &self.dashboard.learning_counts {
            footer.push(format!("  {repo}: {n}").into());
        }
        let remaining = remaining.saturating_sub(lines.len());
        let reserved = if filtering {
            count
        } else {
            usize::from(!no_runs)
        };
        footer.truncate(remaining.saturating_sub(reserved));
        let max_rows = remaining.saturating_sub(footer.len());
        self.row_scroll = keep(self.row_scroll, self.row, count, max_rows);
        for (i, row) in self
            .visible_runs()
            .enumerate()
            .skip(self.row_scroll)
            .take(max_rows)
        {
            lines.push(run_row(row, i == self.row, width));
        }
        lines.extend(footer);
        let results = if show_input {
            self.paint_run_filter(frame, area, count);
            below(area, 1)
        } else {
            area
        };
        paint(frame, results, &lines, self.theme.as_ref());
    }

    fn render_findings(&mut self, frame: &mut Frame<'_>, area: Rect) {
        let area = Rect {
            width: area.width.min(160),
            ..area
        };
        let w = usize::from(area.width);
        let header = self.findings_header(w);
        let body = below(area, header.len());
        let wide = w >= 140;
        let available = usize::from(body.height);
        if available < if wide { 2 } else { 4 } {
            let mut lines =
                vec![StyledLine::from("Terminal too short. Resize to continue.").fg("warning")];
            lines.extend(header);
            paint(frame, area, &lines, self.theme.as_ref());
            return;
        }
        paint(frame, area, &header, self.theme.as_ref());
        let area = body;
        let short = available < if wide { 17 } else { 18 };
        let visible = self.progress.visible_findings(&self.filter);
        let findings = self.progress.findings();
        let count = visible.len();
        let list_rows = if wide {
            available - 1
        } else if short {
            1
        } else {
            6.min((available / 4).max(1)).min(count.max(1))
        };
        self.finding = self.finding.min(count.saturating_sub(1));
        self.finding_scroll = keep(self.finding_scroll, self.finding, count, list_rows);
        let mut list = vec![
            StyledLine::from(format!(
                "{} · {}/{}",
                focus_label("Findings", self.focus == Focus::List),
                if count == 0 { 0 } else { self.finding + 1 },
                count
            ))
            .bold(self.focus == Focus::List),
        ];
        let list_w = if wide { 44 } else { w };
        if count == 0 {
            list.push("No findings match.".into());
        }
        for (offset, &index) in visible[self.finding_scroll..]
            .iter()
            .take(list_rows)
            .enumerate()
        {
            let i = self.finding_scroll + offset;
            let finding = &findings[index];
            let severity = severity(finding.severity);
            let marker = if self.finding == i { "▸ " } else { "  " };
            let chip = severity[..1].to_ascii_uppercase();
            let line = StyledLine::from(clip(
                &format!("{marker}[{chip}] {}{}", pad(severity, 9), finding.title),
                list_w,
                true,
            ))
            .bold(matches!(
                finding.severity,
                Severity::Critical | Severity::High
            ));
            list.push(if self.finding == i {
                line.selected()
            } else {
                line.fg(severity)
            });
        }
        paint(
            frame,
            Rect {
                width: list_w as u16,
                height: (list_rows + 1) as u16,
                ..area
            },
            &list,
            self.theme.as_ref(),
        );
        let Some(&index) = visible.get(self.finding) else {
            return;
        };
        drop(visible);
        let f = &findings[index];
        let reader = if wide {
            Rect {
                x: area.x + 46,
                width: area.width - 46,
                ..area
            }
        } else {
            below(area, list_rows + 1)
        };
        let text_width = usize::from(reader.width);
        let rule = self.progress.rules.get(&f.id);
        let mut detail = vec![
            StyledLine::from(f.title.clone()).bold(true),
            StyledLine::from(format!(
                "{} · {} · {} · verdict:{}",
                severity(f.severity),
                source(f.source),
                kind(f.kind),
                verdict(f.verdict)
            ))
            .fg(severity(f.severity)),
            format!(
                "{}:{}{}",
                f.file,
                f.line,
                f.end_line.map_or_else(String::new, |end| format!("-{end}"))
            )
            .into(),
        ];
        if let Some(outcome) = self
            .run
            .as_ref()
            .and_then(|run| self.outcomes.get(&(run.clone(), f.id.clone())))
        {
            detail.push(
                StyledLine::from(outcome.map_or("Triage: open".into(), |outcome| {
                    format!("Triage: {outcome:?}")
                }))
                .fg(match outcome {
                    Some(FindingOutcome::Accepted) => "success",
                    Some(FindingOutcome::Rejected) => "error",
                    Some(FindingOutcome::Question) => "warning",
                    _ => "muted",
                }),
            );
        }
        if let Some(rule_id) = &f.rule_id {
            detail.push(format!("rule: {rule_id}").into());
        }
        if let Some(rule) = rule {
            detail.push(StyledLine::from(format!("  {rule}")).fg("muted"));
        }
        detail.extend(["".into(), f.body.clone().into()]);
        if !self.compact {
            if let Some(s) = &f.suggestion {
                detail.extend(["".into(), StyledLine::from("Suggestion").bold(true)]);
                detail.extend(s.split('\n').map(|line| {
                    StyledLine::from(format!("+ {line}"))
                        .preserve_whitespace()
                        .fg("diff_add")
                }));
            }
            if let Some(reason) = &f.verifier_reason {
                detail.extend([
                    "".into(),
                    StyledLine::from(format!("Verifier: {reason}")).fg("info"),
                ]);
            }
            if let Some(seen) = &f.seen_in {
                detail.extend([
                    "".into(),
                    StyledLine::from(format!(
                        "Seen in {}/{} review passes",
                        seen.count, seen.total
                    ))
                    .fg("muted"),
                ]);
            }
        }
        let excerpt = match self
            .detail
            .as_ref()
            .filter(|(key, _)| self.detail_request().as_ref() == Some(key))
            .map(|(_, result)| result)
        {
            None => vec![
                StyledLine::from("Loading excerpt…")
                    .fg("muted")
                    .render(self.theme.as_ref(), text_width),
            ],
            Some(Err(message)) => vec![
                StyledLine::from(format!("Excerpt error: {message}"))
                    .fg("error")
                    .bold(true)
                    .render(self.theme.as_ref(), text_width),
            ],
            Some(Ok(None)) => vec![
                StyledLine::from("No excerpt available.")
                    .fg("muted")
                    .render(self.theme.as_ref(), text_width),
            ],
            Some(Ok(Some(data))) => {
                excerpt_lines(data, f, text_width, &mut self.syntax, self.theme.as_ref())
            }
        };
        let reading = usize::from(reader.height);
        let ex_rows = if short {
            reading.saturating_sub(1)
        } else {
            (if wide { 8 } else { 6 }).max(reading.saturating_sub(2) / 2)
        };
        let detail_rows = if short {
            reading.saturating_sub(1)
        } else {
            reading.saturating_sub(ex_rows + 2).max(1)
        };
        if !short || self.focus != Focus::Excerpt {
            pane(
                frame,
                reader,
                StyledLine::from(focus_label("Detail", self.focus == Focus::Detail))
                    .bold(self.focus == Focus::Detail),
                styled_rows(&detail, text_width),
                &mut self.detail_scroll,
                detail_rows,
                self.theme.as_ref(),
            );
        }
        if !short || self.focus == Focus::Excerpt {
            let rect = if short {
                reader
            } else {
                below(reader, detail_rows + 1)
            };
            let heading = focus_label("Excerpt", self.focus == Focus::Excerpt);
            paint(
                frame,
                rect,
                &[StyledLine::from(heading).bold(self.focus == Focus::Excerpt)],
                self.theme.as_ref(),
            );
            self.excerpt_scroll = self
                .excerpt_scroll
                .min(excerpt.len().saturating_sub(ex_rows));
            let rect = below(rect, 1);
            let lines = excerpt
                .into_iter()
                .skip(self.excerpt_scroll)
                .take(ex_rows)
                .collect::<Vec<_>>();
            frame.render_widget(Paragraph::new(lines.clone()), rect);
            // Ratatui resets the hidden cell of a wide grapheme. Reapply only
            // the surface to the complete physical row, not its token style.
            if let Some(theme) = &self.theme {
                for (row, line) in lines.iter().take(rect.height.into()).enumerate() {
                    let bg = line.style.bg.unwrap_or_else(|| theme.terminal("bg"));
                    frame.buffer_mut().set_style(
                        Rect {
                            y: rect.y + row as u16,
                            height: 1,
                            ..rect
                        },
                        Style::default().bg(bg),
                    );
                }
            }
        }
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(super) struct Filter {
    severity: Option<String>,
    source: Option<String>,
    verdict: Option<String>,
    file: String,
}
impl Filter {
    fn parse(input: &str) -> Self {
        let mut out = Self::default();
        let mut file = Vec::new();
        for token in input.split_whitespace() {
            match token.split_once(':').filter(|(_, value)| !value.is_empty()) {
                Some(("severity", value)) => out.severity = Some(value.into()),
                Some(("source", value)) => out.source = Some(value.into()),
                Some(("verdict", value)) => out.verdict = Some(value.into()),
                Some(("file", value)) => file.push(value),
                _ => file.push(token),
            }
        }
        out.file = file.join(" ");
        out
    }
    pub(super) fn matches(&self, f: &Finding) -> bool {
        self.severity
            .as_deref()
            .is_none_or(|s| s == severity(f.severity))
            && self.source.as_deref().is_none_or(|s| s == source(f.source))
            && self
                .verdict
                .as_deref()
                .is_none_or(|s| s == verdict(f.verdict))
            && f.file.to_lowercase().contains(&self.file.to_lowercase())
    }
    fn label(&self) -> String {
        let fields = [
            ("severity", self.severity.as_deref()),
            ("source", self.source.as_deref()),
            ("verdict", self.verdict.as_deref()),
            ("file", Some(self.file.as_str())),
        ];
        let parts: Vec<_> = fields
            .into_iter()
            .filter_map(|(k, v)| v.filter(|v| !v.is_empty()).map(|v| format!("{k}:{v}")))
            .collect();
        if parts.is_empty() {
            "filter: (none) — press / to filter".into()
        } else {
            format!("filter: {}", parts.join(" "))
        }
    }
}

fn excerpt_lines(
    data: &Excerpt,
    finding: &Finding,
    limit: usize,
    syntax: &mut crate::syntax::Session,
    theme: Option<&Theme>,
) -> Vec<ratatui::text::Line<'static>> {
    use crate::syntax::styled_line;
    use ratatui::text::{Line, Span};

    let source = data.text.replace("\r\n", "\n").replace('\r', "\n");
    let source: String = source
        .chars()
        .filter(|ch| *ch == '\n' || !ch.is_control())
        .collect();
    let syntax = theme.and_then(|_| syntax.spans(&finding.file, &source));
    let mut out = Vec::new();
    let mut offset = 0;
    for (i, raw) in source.split('\n').enumerate() {
        let n = data.start_line + i as u64;
        let marked = (finding.line..=finding.end_line.unwrap_or(finding.line)).contains(&n);
        let cue = marked && theme.is_none_or(Theme::range_cue);
        let text = raw;
        let gutter_style = theme.map_or(Style::default(), |theme| {
            Style::default().fg(theme.terminal("muted"))
        });
        let mut cue_style = theme.map_or(Style::default(), |theme| {
            Style::default().fg(theme.terminal("fg"))
        });
        if cue {
            cue_style = cue_style.add_modifier(Modifier::BOLD);
        }
        let gutter = Span::styled(format!("{n:<5}"), gutter_style);
        let sign = Span::styled(if cue { "▸" } else { " " }, cue_style);
        let gutter_width = gutter.width() + 1;
        let background = theme
            .filter(|_| marked)
            .map(|theme| theme.terminal("finding_bg"));
        let mut first = true;
        let mut start = 0;
        while start < text.len() || first {
            let space = limit.saturating_sub(gutter_width);
            if space == 0 {
                break;
            }
            let fragment = clip(&text[start..], space, false);
            let end = start + fragment.len();
            if end == start && end != text.len() {
                // Only possible when a grapheme is wider than the available cells.
                break;
            }
            let mut line = theme
                .zip(syntax.as_deref())
                .and_then(|(theme, spans)| {
                    styled_line(&source, offset + start..offset + end, spans, theme)
                })
                .unwrap_or_else(|| Line::raw(&text[start..end]));
            line.spans.insert(0, sign.clone());
            line.spans.insert(
                0,
                if first {
                    gutter.clone()
                } else {
                    Span::raw(" ".repeat(gutter_width - 1))
                },
            );
            let mut owned = Line::from(
                line.spans
                    .into_iter()
                    .map(|span| Span::styled(span.content.into_owned(), span.style))
                    .collect::<Vec<_>>(),
            );
            if let Some(bg) = background {
                owned.style = Style::default().bg(bg);
            }
            out.push(owned);
            first = false;
            start = end;
        }
        offset += raw.len() + 1;
    }
    out
}

fn normalize_run_filter(text: &str) -> String {
    // Treat both lowercase sigma forms alike so matching is independent of word position.
    text.chars()
        .flat_map(char::to_lowercase)
        .map(|ch| if ch == 'ς' { 'σ' } else { ch })
        .collect()
}

fn clip_query_tail(query: &str, limit: usize) -> String {
    if limit == 0 {
        return String::new();
    }
    let span = Span::raw(query);
    if span.width() <= limit {
        return query.into();
    }
    let mut remaining = span.width();
    let mut start = 0;
    for cell in span.styled_graphemes(Style::default()) {
        remaining = remaining.saturating_sub(super::text::width(cell.symbol));
        start += cell.symbol.len();
        if remaining < limit {
            break;
        }
    }
    format!("…{}", &query[start..])
}

impl RunRow {
    fn matches(&self, query: &str) -> bool {
        [
            self.id.as_str(),
            &self.repo,
            &self.mode,
            &self.profile,
            &self.status,
        ]
        .into_iter()
        .any(|field| normalize_run_filter(field).contains(query))
            || self.pr.is_some_and(|pr| {
                let reference = format!("{}#{pr}", self.repo);
                normalize_run_filter(&reference).contains(query)
            })
    }
}

fn run_row(row: &RunRow, selected: bool, w: usize) -> StyledLine {
    let marker = if selected { "▸ " } else { "  " };
    let counts = row.counts.as_ref().map_or_else(String::new, |c| {
        format!(" done {}/{} failed {}", c.completed, c.planned, c.failed)
    });
    let progress = row
        .progress
        .map_or_else(String::new, |p| format!(" {}/{}", p.completed, p.planned));
    let id: String = row.id.chars().take(8).collect();
    let status = pad(&row.status, 9);
    let tokens = match row.tokens {
        n if n >= 1_000_000 => format!("{:.1}m", n as f64 / 1_000_000.),
        n if n >= 1000 => format!("{:.1}k", n as f64 / 1000.),
        n => n.to_string(),
    };
    let line = if w >= 78 {
        let cost = row.cost.map_or_else(
            || "tokens only".into(),
            |n| {
                format!(
                    "${n:.p$}{}",
                    if row.cost_complete { "" } else { "*" },
                    p = if n < 1. { 4 } else { 2 }
                )
            },
        );
        let reference = row.pr.map_or_else(String::new, |pr| format!("#{pr}"));
        format!(
            "{marker}{status} {id}{counts}  {} {} findings:{} tokens:{} cost:{}{progress}  {}{reference}",
            pad(&row.mode, 7),
            pad(&row.profile, 9),
            pad(&row.findings.to_string(), 3),
            pad(&tokens, 6),
            pad(&cost, 11),
            row.repo
        )
    } else {
        format!(
            "{marker}{status} {id}{counts}{progress}  f:{} {tokens}",
            row.findings
        )
    };
    let line = StyledLine::from(clip(&line, w, false));
    if selected {
        line.selected()
    } else {
        line.fg(match row.status.as_str() {
            "completed" => "success",
            "failed" => "error",
            "running" | "partial" | "aborted" | "refused" => "warning",
            _ => "fg",
        })
    }
}

fn paint(frame: &mut Frame<'_>, rect: Rect, lines: &[StyledLine], theme: Option<&Theme>) {
    if rect.is_empty() {
        return;
    }
    let text = lines
        .iter()
        .take(rect.height.into())
        .map(|line| line.render(theme, rect.width.into()))
        .collect::<Vec<_>>();
    frame.render_widget(Paragraph::new(text), rect);
    if let Some(theme) = theme {
        for (row, line) in lines.iter().take(rect.height.into()).enumerate() {
            frame.buffer_mut().set_style(
                Rect {
                    y: rect.y + row as u16,
                    height: 1,
                    ..rect
                },
                Style::default().bg(theme.terminal(line.bg.unwrap_or("bg"))),
            );
        }
    }
}

fn below(area: Rect, rows: usize) -> Rect {
    let delta = rows.min(area.height.into()) as u16;
    Rect {
        y: area.y + delta,
        height: area.height - delta,
        ..area
    }
}
fn pane(
    frame: &mut Frame<'_>,
    area: Rect,
    heading: StyledLine,
    content: Vec<StyledLine>,
    scroll: &mut usize,
    rows: usize,
    theme: Option<&Theme>,
) {
    *scroll = (*scroll).min(content.len().saturating_sub(rows));
    paint(
        frame,
        Rect {
            height: area.height.min((rows + 1) as u16),
            ..area
        },
        &std::iter::once(heading)
            .chain(content.into_iter().skip(*scroll).take(rows))
            .collect::<Vec<_>>(),
        theme,
    );
}
fn focus_label(label: &str, focused: bool) -> String {
    if focused {
        format!("▸ {label} (focused)")
    } else {
        label.into()
    }
}
fn keep(offset: usize, selected: usize, count: usize, rows: usize) -> usize {
    if count == 0 || rows == 0 {
        return 0;
    }
    offset
        .min(selected)
        .max((selected + 1).saturating_sub(rows))
        .min(count.saturating_sub(rows))
}
fn move_by(index: usize, delta: isize, count: usize) -> usize {
    index
        .saturating_add_signed(delta)
        .min(count.saturating_sub(1))
}
fn severity(s: Severity) -> &'static str {
    match s {
        Severity::Critical => "critical",
        Severity::High => "high",
        Severity::Medium => "medium",
        Severity::Low => "low",
    }
}
fn source(s: FindingSource) -> &'static str {
    match s {
        FindingSource::Static => "static",
        FindingSource::Risk => "risk",
        FindingSource::Correctness => "correctness",
        FindingSource::Guidelines => "guidelines",
        FindingSource::Security => "security",
        FindingSource::Maintainability => "maintainability",
    }
}
fn verdict(v: Verdict) -> &'static str {
    match v {
        Verdict::Real => "real",
        Verdict::False => "false",
        Verdict::Unsure => "unsure",
        Verdict::NA => "n/a",
    }
}
fn kind(k: FindingKind) -> &'static str {
    match k {
        FindingKind::Bug => "bug",
        FindingKind::RuleViolation => "rule-violation",
        FindingKind::TestGap => "test-gap",
        FindingKind::Security => "security",
        FindingKind::Lint => "lint",
    }
}
