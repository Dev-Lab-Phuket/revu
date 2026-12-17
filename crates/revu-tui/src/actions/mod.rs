//! Receipt-driven state for the terminal. Engine work stays behind callbacks.
mod presentation;
pub use presentation::{Proposal, ask_lines};

use std::collections::BTreeMap;

#[cfg(test)]
mod tests;

pub const MAX_QUESTION: usize = 2_000;
#[derive(Default)]
pub struct Question {
    text: String,
    len: usize,
}
impl Question {
    pub fn push(&mut self, ch: char) -> bool {
        if self.len >= MAX_QUESTION {
            return false;
        }
        self.text.push(ch);
        self.len += 1;
        true
    }
    pub fn backspace(&mut self) {
        if self.text.pop().is_some() {
            self.len -= 1;
        }
    }
    pub fn text(&self) -> &str {
        &self.text
    }
    pub fn submit(&self) -> Result<&str, &'static str> {
        let question = self.text.trim_matches(revu_core::control::js_whitespace);
        if question.is_empty() {
            Err("question required")
        } else {
            Ok(question)
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct FindingRef {
    pub run_id: String,
    pub finding_id: String,
}
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Refresh {
    Finding(FindingRef),
    Learnings(String),
}
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Receipt<T> {
    Pending,
    Conflict(String),
    Failed(String),
    Refused(String),
    Aborted(String),
    Committed { value: T, refresh: Option<Refresh> },
}
impl<T> Receipt<T> {
    pub fn refresh(&self) -> Option<&Refresh> {
        match self {
            Self::Committed { refresh, .. } => refresh.as_ref(),
            _ => None,
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Kind {
    Ask,
    Rerun,
    Write,
    Editor,
    Clipboard,
}
#[derive(Clone, Copy, Debug, Eq, Ord, PartialEq, PartialOrd)]
pub struct Ticket(u64);

struct Job<C> {
    kind: Kind,
    cancel: C,
    dismissed: bool,
}
/// The owner must call `finish` even when a result cannot be rendered, and
/// keep consuming completions while quitting. Only one quit starts draining.
pub struct Actions<C> {
    jobs: BTreeMap<Ticket, Job<C>>,
    current: Option<Ticket>,
    next: u64,
    quitting: bool,
}
impl<C> Default for Actions<C> {
    fn default() -> Self {
        Self {
            jobs: BTreeMap::new(),
            current: None,
            next: 0,
            quitting: false,
        }
    }
}
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Settlement {
    pub display: bool,
    pub refresh: bool,
}
impl<C: Fn()> Actions<C> {
    pub fn start(&mut self, kind: Kind, cancel: C) -> Option<Ticket> {
        if self.quitting
            || (matches!(kind, Kind::Ask | Kind::Rerun)
                && self
                    .jobs
                    .values()
                    .any(|job| job.kind == kind && (kind == Kind::Rerun || !job.dismissed)))
        {
            return None;
        }
        let ticket = Ticket(self.next);
        self.next = self.next.checked_add(1)?;
        self.jobs.insert(
            ticket,
            Job {
                kind,
                cancel,
                dismissed: false,
            },
        );
        self.current = Some(ticket);
        Some(ticket)
    }
    pub fn dismiss(&mut self, ticket: Ticket) {
        if let Some(job) = self.jobs.get_mut(&ticket)
            && !job.dismissed
        {
            job.dismissed = true;
            if job.kind == Kind::Ask {
                (job.cancel)();
            }
        }
        if self.current == Some(ticket) {
            self.current = None;
        }
    }
    pub fn finish<T>(&mut self, ticket: Ticket, receipt: &Receipt<T>) -> Settlement {
        let Some(job) = self.jobs.get(&ticket) else {
            return Settlement {
                display: false,
                refresh: false,
            };
        };
        let display = !self.quitting && !job.dismissed && self.current == Some(ticket);
        if matches!(receipt, Receipt::Pending) {
            return Settlement {
                display,
                refresh: false,
            };
        }
        self.jobs.remove(&ticket);
        if display {
            self.current = None;
        }
        Settlement {
            display,
            refresh: !self.quitting && receipt.refresh().is_some(),
        }
    }
    pub fn quit(&mut self) -> bool {
        if self.quitting {
            return false;
        }
        self.quitting = true;
        self.current = None;
        for job in self.jobs.values() {
            if job.kind == Kind::Rerun || (job.kind == Kind::Ask && !job.dismissed) {
                (job.cancel)();
            }
        }
        true
    }
    pub fn close_ready(&self) -> bool {
        self.quitting && self.jobs.is_empty()
    }
}
