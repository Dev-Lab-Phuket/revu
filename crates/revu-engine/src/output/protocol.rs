//! Machine output adapters. Serialization and validation finish before any I/O.

mod ordered;
mod qmd;
mod validation;

pub use qmd::qmd_stage_text;

use std::{fmt::Display, io::Write};

use revu_core::{
    output::wire::OutputFormat,
    types::{Finding, Reviewer, ReviewerSamples, ReviewerSkippedStats},
};
use serde::{Deserialize, Deserializer, Serialize, Serializer, de::Error as _};
use serde_json::Value;
use thiserror::Error;

pub use super::stored_event::serialize_event_replay;
pub use revu_core::output::wire::{AskCitation, AskResult as AskCompleted, AskStatus};

use ordered::Json;
use validation::{event, final_result, identifier};

pub const MAX_OUTPUT_EVENT_BYTES: usize = 262_144;

#[derive(Debug, Error)]
pub enum ProtocolError {
    #[error("invalid wire payload: {0}")]
    Invalid(&'static str),
    #[error("output event too large")]
    Oversized,
    #[error(transparent)]
    Json(#[from] serde_json::Error),
    #[error(transparent)]
    Io(#[from] std::io::Error),
}

type Result<T> = std::result::Result<T, ProtocolError>;

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct OutputPlan {
    pub chunks: u64,
    pub reviewers: Vec<Reviewer>,
    pub samples: ReviewerSamples,
    pub review_runs: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct OutputRun {
    pub id: String,
    pub mode: OutputRunMode,
    pub repo: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pr: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub base_sha: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub head_sha: Option<String>,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OutputRunMode {
    Pr,
    Branch,
    Staged,
    Commit,
    Changes,
    Scan,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct OutputProfile {
    pub name: String,
    pub reason: String,
}

/// The stats and documentation parameters preserve producer-defined optional fields and nulls.
#[derive(Debug, Serialize)]
pub struct FinalJsonOutput<S, D = Value> {
    pub run: OutputRun,
    pub profile: OutputProfile,
    pub plan: OutputPlan,
    pub findings: Vec<Finding>,
    pub skipped: ReviewerSkippedStats,
    pub stats: S,
    pub exit_code: i32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reviewed_files: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub nothing_reviewed: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<CompletionStatus>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub documentation: Option<D>,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CompletionStatus {
    Completed,
    Partial,
}

pub fn serialize_final_json(input: &(impl Serialize + ?Sized)) -> Result<String> {
    let ordered = Json::from_serializable(input)?;
    final_result(&ordered.to_value())?;
    Ok(ordered.stringify())
}

pub fn write_final_json(mut stdout: impl Write, input: &(impl Serialize + ?Sized)) -> Result<()> {
    let mut document = serialize_final_json(input)?;
    document.push('\n');
    stdout.write_all(document.as_bytes())?;
    Ok(())
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Deserialize, Serialize)]
pub enum EventKind {
    #[serde(rename = "run.started")]
    RunStarted,
    #[serde(rename = "stage.started")]
    StageStarted,
    #[serde(rename = "stage.completed")]
    StageCompleted,
    #[serde(rename = "task.started")]
    TaskStarted,
    #[serde(rename = "task.completed")]
    TaskCompleted,
    #[serde(rename = "task.failed")]
    TaskFailed,
    #[serde(rename = "task.skipped")]
    TaskSkipped,
    #[serde(rename = "task.reused")]
    TaskReused,
    #[serde(rename = "finding.added")]
    FindingAdded,
    #[serde(rename = "retry")]
    Retry,
    #[serde(rename = "heartbeat")]
    Heartbeat,
    #[serde(rename = "run.skipped")]
    RunSkipped,
    #[serde(rename = "run.completed")]
    RunCompleted,
    #[serde(rename = "run.failed")]
    RunFailed,
    #[serde(rename = "documentation.updated")]
    DocumentationUpdated,
    #[serde(rename = "ask.completed")]
    AskCompleted,
}

/// Shared wire envelope for live output and SQLite. Retain property order and
/// omission separately from null, including on replay of TypeScript rows.
#[derive(Clone, Debug, PartialEq)]
pub struct OutputEvent {
    kind: EventKind,
    run_id: String,
    fields: Json,
}

impl OutputEvent {
    pub fn new(ts: &str, run_id: &str, payload: &(impl Serialize + ?Sized)) -> Result<Self> {
        Self::envelope(Json::from_serializable(payload)?, || ts.to_owned(), run_id)
    }

    fn envelope(mut fields: Json, now: impl FnOnce() -> String, run_id: &str) -> Result<Self> {
        fields.default_string("ts", now)?;
        fields.default_string("run_id", || run_id.to_owned())?;
        Self::from_fields(fields)
    }

    fn from_fields(fields: Json) -> Result<Self> {
        let kind = fields
            .get_str("type")
            .ok_or(ProtocolError::Invalid("type"))?;
        let kind = EventKind::deserialize(
            serde::de::value::StrDeserializer::<serde_json::Error>::new(kind),
        )?;
        let run_id = fields
            .get_str("run_id")
            .ok_or(ProtocolError::Invalid("run_id"))?;
        Ok(Self {
            kind,
            run_id: run_id.into(),
            fields,
        })
    }

    pub fn from_json(json: &str) -> Result<Self> {
        let event = Self::decode_json(json)?;
        event.validate()?;
        Ok(event)
    }

    // Like TypeScript replay, decode stored rows without revalidating them.
    pub(crate) fn decode_json(json: &str) -> Result<Self> {
        Self::from_fields(Json::parse(json)?)
    }

    pub fn kind(&self) -> EventKind {
        self.kind
    }

    pub fn run_id(&self) -> &str {
        &self.run_id
    }

    pub fn to_json(&self) -> String {
        self.fields.stringify()
    }

    pub(crate) fn validated_json(&self) -> Result<String> {
        self.validate()?;
        Ok(self.to_json())
    }

    pub fn validate(&self) -> Result<()> {
        event(self.kind, &self.fields.to_value())
    }
}

impl Serialize for OutputEvent {
    fn serialize<S: Serializer>(&self, serializer: S) -> std::result::Result<S::Ok, S::Error> {
        self.fields.serialize(serializer)
    }
}

impl<'de> Deserialize<'de> for OutputEvent {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> std::result::Result<Self, D::Error> {
        // For JSON text, from_json and decode_json also preserve exact numeric values.
        Self::from_fields(Json::deserialize(deserializer)?).map_err(D::Error::custom)
    }
}

enum Lifecycle {
    Waiting,
    Started(String),
    Terminal,
}

type Persist<'a> = Box<dyn FnMut(&OutputEvent) -> std::result::Result<(), String> + 'a>;

enum Persistence<'a> {
    Pending(Vec<OutputEvent>),
    Attached(Persist<'a>),
    Disabled,
}

pub struct JsonEventSink<'a, W, N, D> {
    run_id: String,
    now: N,
    stdout: W,
    format: OutputFormat,
    warn: D,
    lifecycle: Lifecycle,
    persistence: Persistence<'a>,
    warned_oversize: bool,
    qmd: qmd::Diagnostics,
}

impl<'a, W: Write, N: FnMut() -> String, D: FnMut(&str)> JsonEventSink<'a, W, N, D> {
    pub fn new(run_id: impl Into<String>, now: N, stdout: W, warn: D) -> Self {
        Self::for_format(OutputFormat::StreamJson, run_id, now, stdout, warn)
    }

    /// Record events in every presentation mode; only stream-json writes NDJSON.
    pub fn for_format(
        format: OutputFormat,
        run_id: impl Into<String>,
        now: N,
        stdout: W,
        warn: D,
    ) -> Self {
        Self {
            run_id: run_id.into(),
            now,
            stdout,
            format,
            warn,
            lifecycle: Lifecycle::Waiting,
            persistence: Persistence::Pending(Vec::new()),
            warned_oversize: false,
            qmd: qmd::Diagnostics::Disabled,
        }
    }

    pub(crate) fn enable_qmd_diagnostics(&mut self) {
        self.qmd = qmd::Diagnostics::Skipped;
    }

    pub(crate) fn qmd_retrieved(&mut self, report: revu_core::types::QmdReport) {
        self.qmd = qmd::Diagnostics::Retrieved(report);
    }

    pub(crate) fn qmd_included(&mut self, (passages, bytes): (usize, usize)) {
        if let qmd::Diagnostics::Retrieved(report) = &mut self.qmd {
            report.included_passages = passages;
            report.included_bytes = bytes;
        }
    }

    pub fn set_persistence<E: Display + 'a>(
        &mut self,
        mut persist: impl FnMut(&OutputEvent) -> std::result::Result<(), E> + 'a,
    ) {
        if matches!(self.persistence, Persistence::Disabled) {
            return;
        }
        let previous = std::mem::replace(
            &mut self.persistence,
            Persistence::Attached(Box::new(move |event| {
                persist(event).map_err(|e| e.to_string())
            })),
        );
        if let Persistence::Pending(events) = previous {
            for event in events {
                self.persist_attached(event);
                if matches!(self.persistence, Persistence::Disabled) {
                    break;
                }
            }
        }
    }

    /// Attach the run history, flushing any events emitted before state was available.
    pub fn attach_state(&mut self, db: &'a crate::state::StateDb) {
        self.set_persistence(|event| db.append_output_event(event).map(|_| ()));
    }

    /// Emit an input with optional envelope overrides, like the TypeScript sink.
    pub fn emit(&mut self, input: &(impl Serialize + ?Sized)) -> Result<()> {
        let event =
            OutputEvent::envelope(Json::from_serializable(input)?, &mut self.now, &self.run_id)?;
        self.emit_event(event)
    }

    pub fn emit_ask(&mut self, ask: &AskCompleted) -> Result<()> {
        // The Ask adapter spreads the completed Ask result first, then adds its type and clock.
        let mut fields = Json::from_serializable(ask)?;
        fields.insert_string_after("status", "run_id", self.run_id.clone());
        fields.default_string("type", || "ask.completed".into())?;
        fields.default_string("ts", &mut self.now)?;
        self.emit_event(OutputEvent::from_fields(fields)?)
    }

    pub fn emit_event(&mut self, event: OutputEvent) -> Result<()> {
        use EventKind::*;
        use Lifecycle::*;
        let json = event.validated_json()?;
        let next = match (&self.lifecycle, event.kind()) {
            (Terminal, _) => return Err(ProtocolError::Invalid("event after terminal")),
            (Waiting, AskCompleted) => Some(Terminal),
            (Waiting, RunStarted) => Some(Started(event.run_id().into())),
            (Waiting, _) => return Err(ProtocolError::Invalid("event before run.started")),
            (Started(id), _) if id != event.run_id() => {
                return Err(ProtocolError::Invalid(
                    "event run_id differs from run.started",
                ));
            }
            (Started(_), RunStarted) => {
                return Err(ProtocolError::Invalid("duplicate run.started"));
            }
            (Started(_), AskCompleted) => return Err(ProtocolError::Invalid("Ask is standalone")),
            (Started(_), RunCompleted | RunFailed) => Some(Terminal),
            (Started(_), _) => None,
        };
        // Emit once, after reviewer inclusion is known and before the terminal frame.
        if matches!(event.kind(), RunCompleted | RunFailed)
            && let Some(mut qmd) = std::mem::take(&mut self.qmd).event()
        {
            // Share the terminal timestamp so sorting by time keeps the emission order.
            qmd["ts"] = event.fields.get_str("ts").into();
            if self.format == OutputFormat::Text
                && let Some(line) = qmd_stage_text(&qmd)
            {
                (self.warn)(&line);
            }
            self.emit(&qmd)?;
        }
        let size = json.len();
        if event.kind() == AskCompleted && size > MAX_OUTPUT_EVENT_BYTES {
            return Err(ProtocolError::Oversized);
        }
        if self.format == OutputFormat::StreamJson {
            let mut line = json;
            line.push('\n');
            self.stdout.write_all(line.as_bytes())?;
        }
        if let Some(next) = next {
            self.lifecycle = next;
        }
        self.persist(event, size);
        Ok(())
    }

    fn persist(&mut self, event: OutputEvent, size: usize) {
        if matches!(self.persistence, Persistence::Disabled) {
            return;
        }
        if size > MAX_OUTPUT_EVENT_BYTES {
            if !self.warned_oversize {
                self.warned_oversize = true;
                (self.warn)("warning: event persistence skipped: output event too large");
            }
            return;
        }
        if let Persistence::Pending(events) = &mut self.persistence {
            events.push(event);
        } else {
            self.persist_attached(event);
        }
    }

    fn persist_attached(&mut self, event: OutputEvent) {
        if let Persistence::Attached(persist) = &mut self.persistence
            && let Err(error) = persist(&event)
        {
            let bounded: String = error
                .chars()
                .take(200)
                .map(|c| if c.is_control() { ' ' } else { c })
                .collect();
            self.disable_persistence(&bounded);
        }
    }

    fn disable_persistence(&mut self, reason: &str) {
        self.persistence = Persistence::Disabled;
        (self.warn)(&format!("warning: event persistence unavailable: {reason}"));
    }

    pub fn into_writer(self) -> W {
        self.stdout
    }
}

pub(crate) fn valid_run_id(id: &str) -> bool {
    identifier(id)
}
