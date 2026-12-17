use crate::feedback::commands::RevuCommand;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum WebhookMode {
    #[default]
    ReceiveOnly,
    AckOnly,
    Execute,
}

impl WebhookMode {
    pub(crate) fn admission_status(self) -> &'static str {
        match self {
            Self::ReceiveOnly => "observed",
            Self::AckOnly | Self::Execute => "pending_ack",
        }
    }
}

#[derive(Clone, Debug)]
pub struct RepositoryIdentity {
    pub repo: String,
    pub installation_id: String,
    pub expected_bot_login: String,
}

#[derive(Clone, Copy, Default)]
pub struct WebhookRequest<'a> {
    pub method: &'a str,
    pub path: &'a str,
    pub content_type: Option<&'a str>,
    /// Transport metadata only; the handler caps the decoded body stream.
    pub content_length: Option<u64>,
    pub signature: Option<&'a str>,
    pub event: Option<&'a str>,
    pub delivery_id: Option<&'a str>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct WebhookResponse {
    pub status: u16,
    pub outcome: &'static str,
}

impl WebhookResponse {
    pub(crate) const fn new(status: u16, outcome: &'static str) -> Self {
        Self { status, outcome }
    }

    pub fn json(self) -> String {
        serde_json::json!({ "outcome": self.outcome }).to_string()
    }
}

pub(crate) struct Coordinates<'a> {
    pub repo: &'a str,
    pub pr: i64,
    pub comment_id: String,
}

pub(crate) struct Observation<'a> {
    pub key: Coordinates<'a>,
    pub actor: &'a str,
    pub digest: String,
    pub command: RevuCommand,
    pub created_at: String,
}

pub(crate) const NONTERMINAL: &str = "('pending_ack','queued','running','deferred')";
pub(crate) const JS_MAX_INTEGER: u64 = 9_007_199_254_740_991;

pub(crate) fn now() -> String {
    chrono::DateTime::<chrono::Utc>::from(std::time::SystemTime::now())
        .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}
