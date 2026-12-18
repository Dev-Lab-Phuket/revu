//! Launch and picker share one theme resolver; diagnostics go to the caller's stderr sink.
mod persist;

#[cfg(test)]
mod tests;

use revu_core::config::Config;
use revu_tui::theme::{Capability, DiagnosticKind, Resolver, Theme, Variant};
use revu_tui::viewer::StyledLine;
use std::path::{Path, PathBuf};

pub(crate) struct Appearance {
    pub theme: Theme,
    pub names: Vec<String>,
    pub picker: Picker,
    resolver: Resolver,
    path: PathBuf,
}

impl Appearance {
    pub fn launch(
        config: &Config,
        path: &Path,
        repo: &Path,
        cli_name: Option<&str>,
        strict: bool,
        env: impl Fn(&str) -> Option<String>,
        stderr: &mut dyn FnMut(&str),
    ) -> Result<Self, String> {
        let no_color = env("NO_COLOR").is_some();
        let settings = &config["tui"];
        let env_name = env("REVU_THEME");
        let name = cli_name
            .or_else(|| {
                env_name
                    .as_deref()
                    .map(str::trim)
                    .filter(|name| !name.is_empty())
            })
            .or_else(|| settings["theme"].as_str())
            .unwrap_or("default");
        let resolver = Resolver {
            user_dir: path.parent().map(|directory| directory.join("themes")),
            repo_dir: Some(repo.to_owned()),
            variant: Variant::resolve(settings["variant"].as_str().unwrap_or("auto")),
            capability: Capability::detect(
                no_color,
                env("COLORTERM").as_deref(),
                env("TERM").as_deref(),
            ),
            strict,
            no_color,
        };
        let theme = resolver.load(name)?;
        let names = resolver.names()?;
        emit_diagnostics(&theme, stderr);
        Ok(Self {
            theme,
            names,
            picker: Picker::default(),
            resolver,
            path: path.to_owned(),
        })
    }
    pub fn picker_lines(&self) -> Vec<StyledLine> {
        let selected = self.picker.selection.as_deref().unwrap_or(&self.theme.name);
        let mut lines = vec![StyledLine::from("Theme").fg("heading").bold(true)];
        lines.extend(self.names.iter().map(|name| {
            let row = StyledLine::from(format!(
                "{}{}{}",
                if name == selected { "▸ " } else { "  " },
                name,
                if *name == self.theme.name {
                    " (active)"
                } else {
                    ""
                }
            ))
            .preserve_whitespace();
            if name == selected {
                row.selected()
            } else {
                row
            }
        }));
        lines
    }

    pub fn picker_status_lines(&self, detailed: bool) -> Vec<StyledLine> {
        let mut lines = vec![
            StyledLine::from(if detailed {
                "Preview diagnostics · Esc: return to theme picker"
            } else {
                "d details  j/k move  enter apply  esc cancel"
            })
            .fg("muted"),
        ];
        let limit = if detailed {
            self.theme.diagnostics.len()
        } else {
            3
        };
        for diagnostic in self.theme.diagnostics.iter().take(limit) {
            let kind = match diagnostic.kind {
                DiagnosticKind::Adjusted => "adjusted",
                DiagnosticKind::Warning => "warning",
                DiagnosticKind::Unverifiable => "unverifiable",
            };
            lines.push(StyledLine::from(format!("{kind}: {}", diagnostic.message)).fg("muted"));
        }
        if self.theme.diagnostics.len() > limit {
            lines.push(
                StyledLine::from(format!(
                    "…and {} more",
                    self.theme.diagnostics.len() - limit
                ))
                .fg("muted"),
            );
        }
        if detailed {
            let selected = self.picker.selection.as_deref().unwrap_or(&self.theme.name);
            lines.push(
                StyledLine::from(format!("Selected theme: {selected}"))
                    .preserve_whitespace()
                    .fg("heading"),
            );
        }
        lines
    }
    pub fn begin_picker(&mut self) {
        if !self.picker.is_open() {
            self.picker.open(&self.theme);
        }
    }
    pub fn move_picker(&mut self, delta: isize) -> Option<(u64, String)> {
        if !self.picker.is_open() || self.names.is_empty() {
            return None;
        }
        let initial = self.picker.selection.as_deref().unwrap_or(&self.theme.name);
        let current = self
            .names
            .iter()
            .position(|name| name == initial)
            .unwrap_or(0);
        let next = current
            .saturating_add_signed(delta)
            .min(self.names.len() - 1);
        let name = self.names[next].clone();
        Some((self.picker.select(&name), name))
    }
    pub fn resolve_preview(&self, selection: &str) -> Result<Theme, String> {
        self.resolver.load(selection)
    }
    pub fn save_preview(&mut self, generation: u64) -> Result<bool, String> {
        let Some(name) = self.picker.ready_to_save(generation) else {
            return Ok(false);
        };
        match persist::write_theme(&self.path, name, || {}) {
            Ok(()) => {
                self.picker.original = None;
                self.picker.invalidate();
                Ok(true)
            }
            Err(error) => {
                if let Some(original) = &self.picker.original {
                    self.theme = original.clone();
                }
                self.picker.invalidate();
                Err(error)
            }
        }
    }
    pub fn cancel_picker(&mut self) {
        if let Some(original) = self.picker.original.take() {
            self.theme = original;
        }
        self.picker.invalidate();
    }
    pub fn settle_preview(
        &mut self,
        generation: u64,
        result: Result<Theme, String>,
    ) -> Result<bool, String> {
        if generation != self.picker.generation
            || self.picker.original.is_none()
            || self.picker.selection.is_none()
        {
            return Ok(false);
        }
        self.picker.ready = false;
        let theme = match result {
            Ok(theme) => theme,
            Err(error) => {
                self.picker.confirm = None;
                return Err(error);
            }
        };
        self.theme = theme;
        self.picker.ready = true;
        if self.picker.confirm == Some(generation) {
            self.save_preview(generation)
        } else {
            Ok(false)
        }
    }
}

#[derive(Default)]
pub(crate) struct Picker {
    original: Option<Theme>,
    generation: u64,
    selection: Option<String>,
    ready: bool,
    confirm: Option<u64>,
}
impl Picker {
    pub fn is_open(&self) -> bool {
        self.original.is_some()
    }
    fn open(&mut self, theme: &Theme) {
        self.original = Some(theme.clone());
        self.invalidate();
    }
    fn invalidate(&mut self) {
        self.generation = self.generation.wrapping_add(1);
        self.selection = None;
        self.ready = false;
        self.confirm = None;
    }
    pub fn select(&mut self, name: &str) -> u64 {
        self.invalidate();
        self.selection = Some(name.to_owned());
        self.generation
    }
    /// Returns the generation to save now, or queues confirmation for this preview only.
    pub fn confirm(&mut self) -> Option<u64> {
        self.original.as_ref()?;
        self.selection.as_ref()?;
        self.confirm = Some(self.generation);
        self.ready.then_some(self.generation)
    }
    fn ready_to_save(&self, generation: u64) -> Option<&str> {
        (self.ready && self.confirm == Some(generation) && generation == self.generation)
            .then_some(self.selection.as_deref())
            .flatten()
    }
}

fn emit_diagnostics(theme: &Theme, stderr: &mut dyn FnMut(&str)) {
    let mut emitted = std::collections::BTreeSet::new();
    let mut unverifiable = false;
    for entry in &theme.diagnostics {
        if entry.kind == DiagnosticKind::Unverifiable {
            unverifiable = true;
            continue;
        }
        if emitted.insert(&entry.message) && emitted.len() <= 8 {
            stderr(&format!("warning: {}", entry.message));
        }
    }
    if unverifiable {
        stderr("warning: 1 theme contrast check unverifiable");
    }
    let omitted = (emitted.len() + usize::from(unverifiable)).saturating_sub(8);
    if omitted != 0 {
        stderr(&format!(
            "warning: {omitted} additional theme diagnostics omitted"
        ));
    }
}
