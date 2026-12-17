//! Receipt-driven state for the terminal. Engine work stays behind callbacks.
mod presentation;
pub use presentation::ask_lines;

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
