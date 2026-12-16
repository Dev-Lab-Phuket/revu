use std::{
    collections::{HashMap, HashSet},
    sync::{Arc, LazyLock, Mutex},
    time::{Duration, SystemTime},
};

use chrono::{DateTime, SecondsFormat, Utc};
use regex::Regex;
use reqwest::{Client, Url, header::HeaderValue};
use serde_json::Value;
use sha2::{Digest, Sha256};
use tokio::sync::{Semaphore, watch};

use super::{
    LookupEvidence, LookupRequests, LookupResult, LookupStatus, PublicPackage, parse_library,
    valid_api,
};
use crate::output::documentation::DocumentationEvidence;

pub const CONTEXT7_ORIGIN: &str = "https://context7.com";
pub const DOCUMENTATION_TIMEOUT: Duration = Duration::from_secs(5);
pub const DOCUMENTATION_BODY_MAX_BYTES: usize = 256 * 1024;
pub const DOCUMENTATION_EVIDENCE_MAX_BYTES: usize = 12 * 1024;
pub const DOCUMENTATION_OUTBOUND_MAX_CHARS: usize = 500;
pub const DOCUMENTATION_REQUEST_BUDGET: usize = 120;

pub struct Context7Options {
    pub enabled: bool,
    pub api_key: Option<String>,
    pub clock: fn() -> SystemTime,
}

impl Default for Context7Options {
    fn default() -> Self {
        Self {
            enabled: false,
            api_key: None,
            clock: SystemTime::now,
        }
    }
}

#[derive(Clone)]
pub struct DocumentationProvider(Arc<Inner>);

type Pending = watch::Receiver<Option<LookupResult>>;
#[derive(Default)]
struct Registry {
    reserved: usize,
    pending: HashMap<String, Pending>,
}

/// Offline request injection without exposing the trusted caller or credentials.
pub type DocumentationRequest =
    dyn Fn(&str, &[(&str, &str)]) -> Result<Value, LookupStatus> + Send + Sync;

struct Inner {
    options: Context7Options,
    request_fixture: Option<Box<DocumentationRequest>>,
    client: Client,
    origin: Url,
    authorization: Option<HeaderValue>,
    timeout: Duration,
    cancelled: watch::Sender<bool>,
    slots: Semaphore,
    registry: Mutex<Registry>,
}

impl DocumentationProvider {
    pub fn new(options: Context7Options) -> Result<Self, LookupStatus> {
        Self::build(
            options,
            Url::parse(CONTEXT7_ORIGIN).expect("fixed Context7 URL"),
            DOCUMENTATION_TIMEOUT,
        )
    }

    /// In-process provider fixture; requests still pass the production projection and budgets.
    pub fn with_fixture(
        options: Context7Options,
        request: impl Fn(&str, &[(&str, &str)]) -> Result<Value, LookupStatus> + Send + Sync + 'static,
    ) -> Result<Self, LookupStatus> {
        let mut provider = Self::new(options)?;
        Arc::get_mut(&mut provider.0)
            .expect("unshared provider")
            .request_fixture = Some(Box::new(request));
        Ok(provider)
    }

    /// Hermetic HTTP fixture seam. Production always uses `new` and its fixed origin.
    pub fn with_loopback(
        options: Context7Options,
        origin: &str,
        timeout: Duration,
    ) -> Result<Self, LookupStatus> {
        let url = Url::parse(origin).map_err(|_| LookupStatus::Unavailable)?;
        match url.host() {
            Some(url::Host::Ipv4(address)) if address.is_loopback() => (),
            Some(url::Host::Ipv6(address)) if address.is_loopback() => (),
            _ => return Err(LookupStatus::Unavailable),
        }
        if url.scheme() != "http" || !url.username().is_empty() || url.password().is_some() {
            return Err(LookupStatus::Unavailable);
        }
        Self::build(options, url, timeout)
    }

    fn build(
        options: Context7Options,
        origin: Url,
        timeout: Duration,
    ) -> Result<Self, LookupStatus> {
        let client = Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .no_proxy()
            .build()
            .map_err(|_| LookupStatus::Unavailable)?;
        let authorization = options
            .api_key
            .as_deref()
            .filter(|key| !key.is_empty())
            .and_then(|key| {
                let mut value = HeaderValue::from_str(&format!("Bearer {key}")).ok()?;
                value.set_sensitive(true);
                Some(value)
            });
        let (cancelled, _) = watch::channel(false);
        Ok(Self(Arc::new(Inner {
            options,
            request_fixture: None,
            client,
            origin,
            authorization,
            timeout,
            cancelled,
            slots: Semaphore::new(2),
            registry: Mutex::default(),
        })))
    }

    pub fn cancel(&self) {
        self.0.cancelled.send_replace(true);
    }
    pub fn is_cancelled(&self) -> bool {
        *self.0.cancelled.borrow()
    }

    /// Targeted lookup for caller-supplied, trusted public API names only.
    pub async fn lookup(
        &self,
        claim_id: &str,
        package: Option<&PublicPackage>,
        api: &str,
    ) -> LookupResult {
        let Some(package) = package.filter(|_| valid_api(api)) else {
            return LookupResult::failure(LookupStatus::Unavailable, 0);
        };
        self.lookup_query(claim_id, package, format!("API reference for {api}"))
            .await
    }

    /// Inventory claims cannot prove that a model-supplied symbol is public.
    pub(super) async fn lookup_package(
        &self,
        claim_id: &str,
        package: &PublicPackage,
    ) -> LookupResult {
        self.lookup_query(claim_id, package, "Public API reference".into())
            .await
    }

    async fn lookup_query(
        &self,
        claim_id: &str,
        package: &PublicPackage,
        query: String,
    ) -> LookupResult {
        if claim_id.encode_utf16().count() > DOCUMENTATION_OUTBOUND_MAX_CHARS {
            return LookupResult::failure(LookupStatus::Unavailable, 0);
        }
        if !self.0.options.enabled {
            return LookupResult::failure(LookupStatus::Disabled, 0);
        }
        if self.0.authorization.is_none() {
            return LookupResult::failure(LookupStatus::Unauthenticated, 0);
        }
        if self.is_cancelled() {
            return LookupResult::failure(LookupStatus::Timeout, 0);
        }
        if query.len() > DOCUMENTATION_OUTBOUND_MAX_CHARS {
            return LookupResult::failure(LookupStatus::Unavailable, 0);
        }
        let key = framed(
            "context7-request",
            &[
                &package.name,
                &package.version,
                "context7-request-v2",
                &query,
            ],
        );
        let Some((mut pending, deduped)) = self.reserve(key, package, query) else {
            return LookupResult::failure(LookupStatus::Unavailable, 0);
        };
        loop {
            if let Some(result) = pending.borrow_and_update().clone() {
                return result.for_claim(claim_id, deduped);
            }
            if pending.changed().await.is_err() {
                return LookupResult::failure(LookupStatus::Unavailable, 0)
                    .for_claim(claim_id, deduped);
            }
        }
    }

    fn reserve(
        &self,
        key: String,
        package: &PublicPackage,
        query: String,
    ) -> Option<(Pending, bool)> {
        let mut registry = self.0.registry.lock().ok()?;
        if let Some(pending) = registry.pending.get(&key) {
            return Some((pending.clone(), true));
        }
        if registry.reserved + 2 > DOCUMENTATION_REQUEST_BUDGET {
            return None;
        }
        registry.reserved += 2;
        let (sender, pending) = watch::channel(None);
        registry.pending.insert(key.clone(), pending.clone());
        let inner = Arc::clone(&self.0);
        let package = package.clone();
        tokio::spawn(async move {
            let mut attempted = 0;
            let result = match inner.run(&package, &query, &mut attempted).await {
                Ok(evidence) => LookupResult {
                    status: LookupStatus::Ok,
                    requests: LookupRequests {
                        attempted,
                        deduped: 0,
                    },
                    evidence: Some(evidence),
                },
                Err(status) => LookupResult::failure(status, attempted),
            };
            if result.status != LookupStatus::Ok
                && let Ok(mut registry) = inner.registry.lock()
            {
                registry.pending.remove(&key);
            }
            sender.send_replace(Some(result));
        });
        Some((pending, false))
    }
}

pub async fn probe_context7(provider: &DocumentationProvider) -> LookupResult {
    provider
        .lookup(
            "doctor-documentation-probe",
            Some(&PublicPackage {
                name: "react".into(),
                version: "19.0.0".into(),
            }),
            "probe",
        )
        .await
}

impl Inner {
    async fn run(
        &self,
        package: &PublicPackage,
        query: &str,
        attempted: &mut u64,
    ) -> Result<LookupEvidence, LookupStatus> {
        let first = self
            .request(
                "/api/v2/libs/search",
                &[("libraryName", &package.name)],
                attempted,
            )
            .await?;
        let id = parse_library(&first, package)?;
        let pinned = format!("{id}/{}", package.version);
        let context = self
            .request(
                "/api/v2/context",
                &[("libraryId", &pinned), ("query", query), ("type", "json")],
                attempted,
            )
            .await?;
        snippets(
            &context,
            id,
            &package.version,
            self.options.api_key.as_deref(),
            self.options.clock,
        )
    }

    async fn request(
        &self,
        path: &str,
        query: &[(&str, &str)],
        attempted: &mut u64,
    ) -> Result<Value, LookupStatus> {
        if query
            .iter()
            .any(|(_, value)| value.encode_utf16().count() > DOCUMENTATION_OUTBOUND_MAX_CHARS)
        {
            return Err(LookupStatus::Unavailable);
        }
        let mut cancelled = self.cancelled.subscribe();
        let _permit = tokio::select! {
            biased;
            _ = cancelled.wait_for(|value| *value) => return Err(LookupStatus::Timeout),
            permit = self.slots.acquire() => permit.map_err(|_| LookupStatus::Timeout)?,
        };
        if let Some(fixture) = &self.request_fixture {
            if *cancelled.borrow() {
                return Err(LookupStatus::Timeout);
            }
            *attempted += 1;
            return fixture(path, query);
        }
        let mut url = self
            .origin
            .join(path)
            .map_err(|_| LookupStatus::Unavailable)?;
        url.query_pairs_mut().extend_pairs(query.iter().copied());
        let request = self
            .client
            .get(url)
            .header("accept", "application/json")
            .header(
                "authorization",
                self.authorization
                    .as_ref()
                    .ok_or(LookupStatus::Unauthenticated)?,
            );
        tokio::select! {
            biased;
            _ = cancelled.wait_for(|value| *value) => Err(LookupStatus::Timeout),
            result = tokio::time::timeout(self.timeout, async {
                *attempted += 1;
                let mut response = request.send().await.map_err(|_| LookupStatus::Unavailable)?;
                match response.status().as_u16() {
                    401 | 403 => return Err(LookupStatus::Unauthenticated),
                    429 => return Err(LookupStatus::RateLimited),
                    200..=299 => (),
                    _ => return Err(LookupStatus::Unavailable),
                }
                if matches!(response.status().as_u16(), 204 | 205) { return Err(LookupStatus::Oversized); }
                let mut bytes = Vec::new();
                while let Some(chunk) = response.chunk().await.map_err(|_| LookupStatus::Malformed)? {
                    if chunk.len() + bytes.len() > DOCUMENTATION_BODY_MAX_BYTES { return Err(LookupStatus::Oversized); }
                    bytes.extend_from_slice(&chunk);
                }
                serde_json::from_str(&String::from_utf8_lossy(&bytes)).map_err(|_| LookupStatus::Malformed)
            }) => result.unwrap_or(Err(LookupStatus::Timeout)),
        }
    }
}

fn snippets(
    json: &Value,
    library_id: String,
    version: &str,
    key: Option<&str>,
    clock: fn() -> SystemTime,
) -> Result<LookupEvidence, LookupStatus> {
    let candidates = json["codeSnippets"]
        .as_array()
        .into_iter()
        .flatten()
        .flat_map(|raw| {
            raw["codeList"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|item| (&item["code"], &raw["codeId"]))
        })
        .chain(
            json["infoSnippets"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|item| (&item["content"], &item["pageId"])),
        );
    let mut output = LookupEvidence {
        library_id,
        version: version.into(),
        evidence: vec![],
        links: vec![],
        omitted: 0,
        unusable: 0,
    };
    let mut seen = HashSet::new();
    let mut retained = HashSet::new();
    let mut bytes = 0;
    for (content, source) in candidates {
        let (Some(source), Some(content)) = (
            source.as_str().filter(|s| valid_source(s)),
            content.as_str().filter(|s| !s.is_empty()),
        ) else {
            output.unusable += 1;
            continue;
        };
        let sanitized = sanitize(content, key, DOCUMENTATION_BODY_MAX_BYTES);
        if sanitized.is_empty() {
            output.unusable += 1;
            continue;
        }
        if !seen.insert(framed("context7-snippet", &[source, &sanitized]))
            || output.evidence.len() == 3
            || bytes == DOCUMENTATION_EVIDENCE_MAX_BYTES
        {
            output.omitted += 1;
            continue;
        }
        let excerpt = sanitize(&sanitized, None, DOCUMENTATION_EVIDENCE_MAX_BYTES - bytes);
        if excerpt.is_empty() {
            output.unusable += 1;
            continue;
        }
        if !retained.insert(framed("context7-snippet", &[source, &excerpt])) {
            output.omitted += 1;
            continue;
        }
        bytes += excerpt.len();
        let source_id = framed("context7-source", &[source, &output.library_id, version]);
        let content_sha256 = framed("context7-content", &[&output.library_id, version, &excerpt]);
        let evidence_id = framed("context7-evidence", &[&source_id, &content_sha256]);
        output.evidence.push(DocumentationEvidence {
            evidence_id,
            source_id,
            content_sha256,
            library_id: output.library_id.clone(),
            version: version.into(),
            excerpt,
            retrieved_at: DateTime::<Utc>::from(clock())
                .to_rfc3339_opts(SecondsFormat::Millis, true),
        });
    }
    if output.evidence.is_empty() {
        Err(LookupStatus::Malformed)
    } else {
        Ok(output)
    }
}

fn valid_source(source: &str) -> bool {
    static SCHEME: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"\A[A-Za-z][A-Za-z0-9+.-]*:").expect("valid regex"));
    if source.is_empty() || source.len() > 500 {
        return false;
    }
    if !SCHEME.is_match(source) {
        return true;
    }
    Url::parse(source).is_ok_and(|url| {
        url.origin().ascii_serialization() == CONTEXT7_ORIGIN
            && url.username().is_empty()
            && url.password().is_none()
            && url.fragment().is_none_or(str::is_empty)
    })
}

fn sanitize(input: &str, key: Option<&str>, max: usize) -> String {
    static URL: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r#"[A-Za-z][A-Za-z0-9+.-]*://[^\s'"<>]+"#).expect("valid regex")
    });
    static QUOTED: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r#"(?i)(["'](?:api[_-]?key|token|authorization|password|secret)["']\s*:\s*)["'][^"']+["']"#).expect("valid regex")
    });
    static SECRET: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r#"(?i)(?:api[_-]?key|token|authorization|password|secret)\s*[:=]\s*(?:["'][^"']+["']|[^\s'"`},]+)"#).expect("valid regex")
    });
    let input = URL.replace_all(input, "[REDACTED:URL]");
    let input = QUOTED.replace_all(&input, r#"${1}"[REDACTED:SECRET]""#);
    let input = SECRET.replace_all(&input, "[REDACTED:SECRET]");
    let mut input = if let Some(key) = key.filter(|key| !key.is_empty()) {
        input.replace(key, "[REDACTED:SECRET]")
    } else {
        input.into_owned()
    };
    input.truncate(input.floor_char_boundary(max));
    input
}

fn framed(domain: &str, components: &[&str]) -> String {
    let mut hash = Sha256::new();
    hash.update(b"revu-digest-v2");
    for component in std::iter::once(domain).chain(components.iter().copied()) {
        hash.update((component.len() as u64).to_be_bytes());
        hash.update(component.as_bytes());
    }
    format!("{:x}", hash.finalize())
}
