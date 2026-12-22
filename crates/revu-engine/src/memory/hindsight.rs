//! Scoped Hindsight transport. The only mutable bank is fixed at construction.

use std::{collections::BTreeMap, sync::LazyLock, time::Duration};

use regex::Regex;
use reqwest::{Client, Method, Url};
use revu_core::types::{Finding, Outcome};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use thiserror::Error;
use tokio::time::Instant;

use crate::state::memory_diagnostics::{Count, RecallCounts, RecallSourceCounts};

use super::{RECALL_HIT_CAP, RECALL_QUERY_CAP, RecallHit, RecallSource, learnings::clip_utf16};

const MAX_BYTES: usize = 512_000;
const MAX_TEXT: usize = 2000;
const BANKS: &str = "/v1/default/banks";

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum HindsightStatus {
    Ok,
    Partial,
    Unavailable,
}

#[derive(Debug, Serialize)]
pub struct RecallResult {
    pub status: HindsightStatus,
    pub hits: Vec<RecallHit>,
    pub notes: Vec<String>,
}

#[derive(Debug, Serialize)]
pub struct RetainResult {
    pub status: HindsightStatus,
    pub retained: bool,
    pub notes: Vec<String>,
}

#[derive(Debug, Serialize)]
pub struct ProfileResult {
    pub status: HindsightStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub profile: Option<Value>,
    pub notes: Vec<String>,
}

#[derive(Clone, Copy)]
pub enum RetentionPhase {
    Apply,
    Undo,
}
impl RetentionPhase {
    fn as_str(self) -> &'static str {
        match self {
            Self::Apply => "apply",
            Self::Undo => "undo",
        }
    }
}

pub struct TuiRetention<'a> {
    pub action_id: &'a str,
    pub run_id: &'a str,
    pub target_fingerprint: &'a str,
    pub author: &'a str,
    pub phase: RetentionPhase,
}

#[derive(Debug, Error)]
pub enum HindsightError {
    #[error("invalid Hindsight URL")]
    Url,
    #[error("invalid review bank id")]
    Bank,
    #[error("invalid GitHub repo key")]
    Repo,
    #[error("invalid review bank template")]
    Template,
    #[error("HTTP {0}")]
    Http(u16),
    #[error("timeout")]
    Timeout,
    #[error("response too large")]
    Oversized,
    #[error("invalid JSON response")]
    Json,
    #[error("malformed recall response")]
    Recall,
    #[error("Hindsight request failed")]
    Network,
}

pub struct HindsightOptions<'a> {
    pub base_url: &'a str,
    pub review_bank_id: &'a str,
    pub dev_bank_id: Option<&'a str>,
    pub bearer_token: Option<&'a str>,
    pub timeout: Duration,
    pub recall_timeout: Duration,
    pub recall_budget: Duration,
    pub mutation_timeout: Duration,
}

impl<'a> HindsightOptions<'a> {
    pub fn new(base_url: &'a str, review_bank_id: &'a str) -> Self {
        Self {
            base_url,
            review_bank_id,
            dev_bank_id: None,
            bearer_token: None,
            timeout: Duration::from_secs(3),
            recall_timeout: Duration::from_secs(15),
            recall_budget: Duration::from_secs(60),
            mutation_timeout: Duration::from_secs(15),
        }
    }
}

pub struct HindsightClient {
    client: Client,
    base: Url,
    review_bank: String,
    dev_bank: Option<String>,
    token: Option<reqwest::header::HeaderValue>,
    timeout: Duration,
    recall_timeout: Duration,
    recall_budget: Duration,
    mutation_timeout: Duration,
}

impl HindsightClient {
    pub fn new(options: HindsightOptions<'_>) -> Result<Self, HindsightError> {
        let base = Url::parse(options.base_url).map_err(|_| HindsightError::Url)?;
        if !matches!(base.scheme(), "http" | "https")
            || base.host_str().is_none()
            || !base.username().is_empty()
            || base.password().is_some()
        {
            return Err(HindsightError::Url);
        }
        let review_bank = validate_bank(options.review_bank_id)?.to_owned();
        let client = Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .no_proxy()
            .build()
            .map_err(|_| HindsightError::Network)?;
        let token = options
            .bearer_token
            .filter(|token| !token.is_empty())
            .map(|token| {
                let mut header = reqwest::header::HeaderValue::from_str(&format!("Bearer {token}"))
                    .map_err(|_| HindsightError::Network)?;
                header.set_sensitive(true);
                Ok(header)
            })
            .transpose()?;
        Ok(Self {
            client,
            base,
            review_bank,
            dev_bank: options
                .dev_bank_id
                .filter(|id| !id.is_empty() && *id != options.review_bank_id)
                .map(str::to_owned),
            token,
            timeout: options.timeout,
            recall_timeout: options.recall_timeout,
            recall_budget: options.recall_budget,
            mutation_timeout: options.mutation_timeout,
        })
    }

    pub async fn check(&self) -> (bool, String) {
        match self
            .request(Method::GET, "/health", None, self.timeout)
            .await
        {
            Ok(_) => (true, "ok".into()),
            Err(error) => (false, error.to_string()),
        }
    }

    pub async fn profile(&self) -> ProfileResult {
        let path = format!("{}/profile", bank_path(&self.review_bank));
        match self.request(Method::GET, &path, None, self.timeout).await {
            Ok(profile) => ProfileResult {
                status: HindsightStatus::Ok,
                profile: Some(profile),
                notes: vec![],
            },
            Err(error) => ProfileResult {
                status: HindsightStatus::Unavailable,
                profile: None,
                notes: vec![error.to_string()],
            },
        }
    }

    pub async fn recall(&self, queries: &[String], limit: usize) -> RecallResult {
        self.recall_observed(queries, limit, |hits| hits, &mut RecallCounts::default())
            .await
    }

    /// Write observations in place so a cancelled caller keeps what was measured.
    /// `usable` runs once after all requests, before deduplication and capping,
    /// so a hit invalidated during recall cannot displace a current one.
    pub(crate) async fn recall_observed(
        &self,
        queries: &[String],
        limit: usize,
        usable: impl FnOnce(Vec<RecallHit>) -> Vec<RecallHit>,
        counts: &mut RecallCounts,
    ) -> RecallResult {
        let queries: Vec<_> = queries
            .iter()
            .map(|q| clip(q, 500))
            .filter(|q| !q.is_empty())
            .take(RECALL_QUERY_CAP)
            .collect();
        counts.selected_queries = Count::default();
        counts.selected_queries.add(queries.len());
        let mut parsed_hits = Vec::new();
        let mut notes = Vec::new();
        let deadline = Instant::now() + self.recall_budget;
        let source_counts = || RecallSourceCounts {
            returned_hits: queries.is_empty().then(Count::default),
            ..Default::default()
        };
        counts.review = Some(source_counts());
        counts.developer = self.dev_bank.as_ref().map(|_| source_counts());
        let banks = std::iter::once((&self.review_bank, RecallSource::Review))
            .chain(self.dev_bank.iter().map(|id| (id, RecallSource::Dev)));
        'banks: for (bank, source) in banks {
            let path = format!("{}/memories/recall", bank_path(bank));
            let observed = counts
                .source_mut(&source)
                .as_mut()
                .expect("configured recall source");
            for query in &queries {
                let left = deadline.saturating_duration_since(Instant::now());
                if left.is_zero() {
                    add_note(&mut notes, "recall budget exhausted".into());
                    break 'banks;
                }
                let body = json!({"query": query, "limit": limit.min(RECALL_HIT_CAP)});
                let result = self
                    .request_observed(
                        Method::POST,
                        &path,
                        Some(body),
                        left.min(self.recall_timeout),
                        Some(&mut observed.attempted_requests),
                    )
                    .await;
                if let Ok(json) = &result
                    && let Some(rows) = json.get("results").and_then(Value::as_array)
                {
                    observed
                        .returned_hits
                        .get_or_insert_default()
                        .add(rows.len());
                }
                match result.and_then(|json| parse_hits(&json, &source, &mut notes)) {
                    Ok(parsed) => parsed_hits.extend(parsed),
                    Err(HindsightError::Http(404)) if source == RecallSource::Review => {
                        add_note(&mut notes, "review bank not created".into())
                    }
                    Err(error) => add_note(
                        &mut notes,
                        format!(
                            "{} recall unavailable: {error}",
                            if source == RecallSource::Review {
                                "review"
                            } else {
                                "dev"
                            }
                        ),
                    ),
                }
                if Instant::now() >= deadline {
                    add_note(&mut notes, "recall budget exhausted".into());
                    break 'banks;
                }
            }
        }
        let mut hits: BTreeMap<String, RecallHit> = BTreeMap::new();
        for hit in usable(parsed_hits) {
            if hits.get(&hit.id).is_none_or(|old| hit.score > old.score) {
                hits.insert(hit.id.clone(), hit);
            }
        }
        let mut hits: Vec<_> = hits.into_values().collect();
        hits.sort_by(|a, b| {
            b.score
                .partial_cmp(&a.score)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then_with(|| revu_core::control::locale_cmp(&a.text, &b.text))
                .then_with(|| revu_core::control::locale_cmp(&a.id, &b.id))
        });
        hits.truncate(RECALL_HIT_CAP);
        let status = if notes.is_empty() {
            HindsightStatus::Ok
        } else if hits.is_empty() {
            HindsightStatus::Unavailable
        } else {
            HindsightStatus::Partial
        };
        RecallResult {
            status,
            hits,
            notes,
        }
    }

    pub async fn retain_outcome(
        &self,
        finding: &Finding,
        outcome: Outcome,
        note: Option<&str>,
        context: Option<&TuiRetention<'_>>,
    ) -> RetainResult {
        let retained = match self.ensure_review_bank().await {
            Ok(()) => self.send_outcome(finding, outcome, note, context).await,
            Err(error) => Err(error),
        };
        match retained {
            Ok(()) => RetainResult {
                status: HindsightStatus::Ok,
                retained: true,
                notes: vec![],
            },
            Err(error) => RetainResult {
                status: HindsightStatus::Unavailable,
                retained: false,
                notes: vec![error.to_string()],
            },
        }
    }

    pub(crate) async fn ensure_review_bank(&self) -> Result<(), HindsightError> {
        self.request(Method::PUT, &bank_path(&self.review_bank), Some(json!({"name": self.review_bank,
            "mission": "Store revu review outcomes for this repository.", "disposition": {"skepticism": 1, "literalism": 1, "empathy": 1}})), self.mutation_timeout).await?;
        Ok(())
    }

    /// Submit one outcome to a review bank that `ensure_review_bank` has set up.
    pub(crate) async fn send_outcome(
        &self,
        finding: &Finding,
        outcome: Outcome,
        note: Option<&str>,
        context: Option<&TuiRetention<'_>>,
    ) -> Result<(), HindsightError> {
        let path = bank_path(&self.review_bank);
        let fingerprint = finding.fingerprint.as_deref().unwrap_or(&finding.id);
        let kind = serde_json::to_value(finding.kind).expect("wire kind");
        let rule = finding
            .rule_id
            .as_deref()
            .unwrap_or_else(|| kind.as_str().expect("wire kind string"));
        let outcome = serde_json::to_value(outcome).expect("wire outcome");
        let outcome = outcome.as_str().expect("wire outcome string");
        let mut tags = vec![
            "outcome".into(),
            format!("outcome:{outcome}"),
            format!("file:{}", clip(&finding.file, 100)),
            format!("rule:{}", clip(rule, 100)),
        ];
        let (details, identity) = if let Some(TuiRetention {
            action_id,
            run_id,
            target_fingerprint,
            author,
            phase,
        }) = context
        {
            let phase = phase.as_str();
            tags.extend([
                "source:tui".into(),
                format!("target:{target_fingerprint}"),
                format!("action:{action_id}"),
                format!("run:{run_id}"),
                format!("phase:{phase}"),
                format!("author:{author}"),
                "retention:2".into(),
            ]);
            (
                format!(
                    "Source: tui; action: {action_id}; run: {run_id}; target: {target_fingerprint}; author: {author}; phase: {phase}; outcome: {outcome}; retention: 2"
                ),
                format!(
                    "retention:2:source:tui:action:{action_id}:run:{run_id}:target:{target_fingerprint}:phase:{phase}:outcome:{outcome}"
                ),
            )
        } else {
            (
                String::new(),
                format!(
                    "retention:2:bank:{}:source:feedback:target:{fingerprint}:outcome:{outcome}",
                    self.review_bank
                ),
            )
        };
        let note = note
            .filter(|note| !note.is_empty())
            .map_or_else(String::new, |note| format!("Note: {note}"));
        let content = clip(
            &format!(
                "Outcome: {outcome}\nFile: {}:{}\nRule: {rule}\nTitle: {}\n{}\n{note}\n{details}",
                finding.file, finding.line, finding.title, finding.body
            ),
            MAX_TEXT,
        );
        self.request(
            Method::POST,
            &format!("{path}/memories"),
            Some(json!({"items": [{"content": content, "tags": tags}],
            "sync": true, "operation_id": deterministic_uuid(&identity)})),
            self.mutation_timeout,
        )
        .await?;
        Ok(())
    }

    async fn request(
        &self,
        method: Method,
        path: &str,
        body: Option<Value>,
        timeout: Duration,
    ) -> Result<Value, HindsightError> {
        self.request_observed(method, path, body, timeout, None)
            .await
    }

    async fn request_observed(
        &self,
        method: Method,
        path: &str,
        body: Option<Value>,
        timeout: Duration,
        attempted: Option<&mut Count>,
    ) -> Result<Value, HindsightError> {
        let url = self.base.join(path).map_err(|_| HindsightError::Url)?;
        let mut request = self
            .client
            .request(method, url)
            .header("accept", "application/json");
        if let Some(token) = &self.token {
            request = request.header("authorization", token);
        }
        if let Some(body) = body {
            request = request.json(&body);
        }
        tokio::time::timeout(timeout, async {
            if let Some(attempted) = attempted {
                attempted.add(1);
            }
            let mut response = request.send().await.map_err(network)?;
            let code = response.status();
            // The status is definitive even if an error body stalls or is oversized.
            if !code.is_success() {
                return Err(HindsightError::Http(code.as_u16()));
            }
            let mut bytes = Vec::new();
            while let Some(chunk) = response.chunk().await.map_err(network)? {
                if bytes.len() + chunk.len() > MAX_BYTES {
                    return Err(HindsightError::Oversized);
                }
                bytes.extend_from_slice(&chunk);
            }
            if bytes.is_empty() {
                Ok(Value::Null)
            } else {
                serde_json::from_str(&String::from_utf8_lossy(&bytes))
                    .map_err(|_| HindsightError::Json)
            }
        })
        .await
        .map_err(|_| HindsightError::Timeout)?
    }
}

pub fn render_review_bank(template: &str, repo: &str) -> Result<String, HindsightError> {
    if !repo
        .split_once('/')
        .is_some_and(|(a, b)| super::learnings::key_part(a) && super::learnings::key_part(b))
    {
        return Err(HindsightError::Repo);
    }
    let bank = template.replace("{repo}", &repo.replace('/', "__"));
    if bank.contains("..")
        || !bank.strip_prefix("review::").is_some_and(|tail| {
            !tail.is_empty()
                && tail
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"._:-".contains(&b))
        })
    {
        return Err(HindsightError::Template);
    }
    Ok(bank)
}

fn validate_bank(id: &str) -> Result<&str, HindsightError> {
    static BANK: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"\Areview::[A-Za-z0-9._-]+__[A-Za-z0-9._-]+\z").expect("valid regex")
    });
    if !BANK.is_match(id) || id.contains("..") {
        return Err(HindsightError::Bank);
    }
    Ok(id)
}

fn bank_path(id: &str) -> String {
    let mut path = format!("{BANKS}/");
    for b in id.bytes() {
        if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b) {
            path.push(char::from(b));
        } else {
            use std::fmt::Write;
            write!(path, "%{b:02X}").expect("write to string");
        }
    }
    path
}

fn network(error: reqwest::Error) -> HindsightError {
    if error.is_timeout() {
        HindsightError::Timeout
    } else {
        HindsightError::Network
    }
}

fn parse_hits(
    json: &Value,
    source: &RecallSource,
    notes: &mut Vec<String>,
) -> Result<Vec<RecallHit>, HindsightError> {
    let raw = json["results"].as_array().ok_or(HindsightError::Recall)?;
    let mut hits = Vec::new();
    for row in raw {
        let id = clip(row["id"].as_str().unwrap_or_default(), 200);
        let text = clip(
            row["text"]
                .as_str()
                .or_else(|| row["content"].as_str())
                .unwrap_or_default(),
            MAX_TEXT,
        );
        if id.is_empty() || text.is_empty() {
            add_note(notes, "skipped malformed recall item".into());
            continue;
        }
        let score = row["scores"]["final"]
            .as_f64()
            .or_else(|| row["score"].as_f64())
            .or_else(|| row["relevance"].as_f64())
            .unwrap_or(0.);
        let tags = row["tags"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .take(20)
            .map(|tag| clip(tag, 100))
            .collect();
        hits.push(RecallHit {
            id,
            text,
            score,
            tags,
            source: source.clone(),
        });
    }
    Ok(hits)
}

fn add_note(notes: &mut Vec<String>, value: String) {
    if !notes.contains(&value) {
        notes.push(value);
    }
}

fn clip(s: &str, limit: usize) -> String {
    let cleaned: String = s
        .chars()
        .map(|c| if c.is_ascii_control() { ' ' } else { c })
        .collect();
    clip_utf16(&cleaned, limit).into()
}

fn deterministic_uuid(value: &str) -> String {
    let mut bytes = Sha256::digest(value.as_bytes());
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let out = revu_core::digest::lower_hex(&bytes);
    format!(
        "{}-{}-{}-{}-{}",
        &out[..8],
        &out[8..12],
        &out[12..16],
        &out[16..20],
        &out[20..32]
    )
}
