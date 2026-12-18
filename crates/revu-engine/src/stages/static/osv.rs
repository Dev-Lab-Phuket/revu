//! Allowlisted, reviewed-lockfile OSV queries with bounded response streaming.

use std::{
    collections::{BTreeMap, BTreeSet},
    future::Future,
    path::Path,
    pin::Pin,
    sync::LazyLock,
    time::Duration,
};

use regex::Regex;
use revu_core::{
    control::locale_cmp,
    types::{Finding, FindingKind, ReviewInput, Severity, StaticResult, StaticStatus},
};
use serde_json::{Value, json, value::RawValue};
use sha2::{Digest, Sha256};
use tokio_util::sync::CancellationToken;

use super::{
    builtin::{FILE_LIMIT, TOTAL_LIMIT, deleted, finding, peer_exists, relative_path, safe_read},
    builtin_result,
};

const ORIGIN: &str = "https://api.osv.dev";
const ENTRY_LIMIT: usize = 20_000;
const FILES_LIMIT: usize = 20;
const BATCH_LIMIT: usize = 100;
const TUPLE_LIMIT: usize = 200;
const DETAIL_LIMIT: usize = 100;
const BATCH_BYTES: usize = 1024 * 1024;
const DETAIL_BYTES: usize = 256 * 1024;
const REQUEST_TIMEOUT: Duration = Duration::from_secs(5);

static PACKAGE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\A(?:@[a-z0-9][a-z0-9._-]*/)?[a-z0-9][a-z0-9._-]*\z").expect("package regex")
});
static SEMVER: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\A(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)(?:-(?:0|[1-9A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9A-Za-z-][0-9A-Za-z-]*))*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?\z").expect("version regex")
});
static ADVISORY: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\A[A-Za-z0-9][A-Za-z0-9._-]{0,127}\z").expect("advisory id regex")
});

pub type OsvFuture<'a, T> = Pin<Box<dyn Future<Output = Result<T, OsvTransportError>> + 'a>>;

#[derive(Debug, thiserror::Error)]
#[error("OSV transport unavailable")]
pub struct OsvTransportError;

#[derive(Debug)]
pub struct OsvRequest<'a> {
    pub url: &'a str,
    pub json_body: Option<Value>,
}

pub struct OsvResponse {
    pub status: u16,
    pub redirected: bool,
    pub body: Box<dyn OsvBody>,
}

/// Dropping the body releases it, including on non-success, timeout and cap.
pub trait OsvBody {
    fn next_chunk(&mut self) -> OsvFuture<'_, Option<Vec<u8>>>;
}
pub trait OsvTransport {
    fn request<'a>(&'a self, request: OsvRequest<'a>) -> OsvFuture<'a, OsvResponse>;
}

struct HttpOsv(reqwest::Client);
impl HttpOsv {
    fn new() -> Result<Self, OsvTransportError> {
        reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .retry(reqwest::retry::never())
            .no_proxy()
            .build()
            .map(Self)
            .map_err(|_| OsvTransportError)
    }
}
impl OsvTransport for HttpOsv {
    fn request<'a>(&'a self, req: OsvRequest<'a>) -> OsvFuture<'a, OsvResponse> {
        Box::pin(async move {
            let request = match req.json_body {
                Some(body) => self.0.post(req.url).json(&body),
                None => self.0.get(req.url),
            };
            let response = request.send().await.map_err(|_| OsvTransportError)?;
            Ok(OsvResponse {
                status: response.status().as_u16(),
                redirected: response.url().as_str() != req.url,
                body: Box::new(response),
            })
        })
    }
}
impl OsvBody for reqwest::Response {
    fn next_chunk(&mut self) -> OsvFuture<'_, Option<Vec<u8>>> {
        Box::pin(async {
            self.chunk()
                .await
                .map(|chunk| chunk.map(|b| b.to_vec()))
                .map_err(|_| OsvTransportError)
        })
    }
}

#[derive(Debug)]
struct Package<'a> {
    name: String,
    version: String,
    file: &'a str,
    line: u64,
    added: bool,
}

pub async fn run_osv_lockfile_check(
    input: &ReviewInput,
    allowlist: &[String],
    transport: Option<&dyn OsvTransport>,
    cancel: &CancellationToken,
) -> StaticResult {
    let skipped = |detail| builtin_result("osv", StaticStatus::Skipped, Some(detail), vec![]);
    let failed = |detail| builtin_result("osv", StaticStatus::Failed, Some(detail), vec![]);
    if allowlist.is_empty() {
        return skipped("disabled");
    }
    if allowlist.len() > 100
        || allowlist
            .iter()
            .any(|name| name.len() > 214 || !PACKAGE.is_match(name))
    {
        return failed("invalid allowlist");
    }
    let allowed: BTreeSet<_> = allowlist.iter().map(String::as_str).collect();
    let mut selected: Vec<_> = input
        .changed_files
        .iter()
        .map(String::as_str)
        .filter(|path| matches!(base_name(path), "package-lock.json" | "npm-shrinkwrap.json"))
        .collect();
    selected.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    selected.dedup();
    if selected.is_empty() {
        return skipped("no supported changed lockfiles");
    }
    let Ok(root) = Path::new(&input.cwd).canonicalize() else {
        return failed("snapshot unavailable");
    };
    let mut complete = selected.len() <= FILES_LIMIT;
    let (mut total, mut excluded) = (0, 0);
    let mut packages = BTreeMap::<(String, String), Package>::new();
    for file in selected.into_iter().take(FILES_LIMIT) {
        if total >= TOTAL_LIMIT || cancel.is_cancelled() {
            complete = false;
            break;
        }
        if !relative_path(file) {
            complete = false;
            continue;
        }
        if deleted(input, file) {
            continue;
        }
        if base_name(file) == "package-lock.json" {
            let peer = file.rsplit_once('/').map_or_else(
                || "npm-shrinkwrap.json".into(),
                |(dir, _)| format!("{dir}/npm-shrinkwrap.json"),
            );
            match peer_exists(&root, &peer) {
                Err(()) => {
                    complete = false;
                    continue;
                }
                Ok(true) => {
                    excluded += 1;
                    continue;
                }
                Ok(false) => {}
            }
        }
        let (text, bytes) = match safe_read(&root, file, FILE_LIMIT.min(TOTAL_LIMIT - total)) {
            Ok(Some(value)) => value,
            Ok(None) => continue,
            Err(_) => {
                complete = false;
                continue;
            }
        };
        total += bytes;
        let added = input
            .hunks
            .iter()
            .filter(|h| h.file == file)
            .flat_map(|h| h.added_lines.iter().copied())
            .collect();
        let Ok((tuples, count)) = parse_lock(&text, file, &added, &allowed) else {
            complete = false;
            continue;
        };
        excluded += count;
        for tuple in tuples {
            let key = (tuple.name.clone(), tuple.version.clone());
            if packages.get(&key).is_none_or(|prior| {
                (tuple.added && !prior.added)
                    || (tuple.added == prior.added
                        && (tuple
                            .file
                            .encode_utf16()
                            .cmp(prior.file.encode_utf16())
                            .then(tuple.line.cmp(&prior.line)))
                        .is_lt())
            }) {
                packages.insert(key, tuple);
            }
        }
    }
    let exclusion =
        (excluded != 0).then(|| format!("{} coverage exclusions", excluded.min(ENTRY_LIMIT)));
    if packages.is_empty() {
        return if complete {
            skipped(
                exclusion
                    .as_deref()
                    .unwrap_or("no applicable allowlisted packages"),
            )
        } else {
            failed("incomplete lockfile coverage")
        };
    }
    complete &= packages.len() <= TUPLE_LIMIT;
    let mut packages: Vec<_> = packages.into_values().collect();
    packages.sort_by(tuple_cmp);
    packages.truncate(TUPLE_LIMIT);
    let client;
    let transport = match transport {
        Some(transport) => transport,
        None => {
            let Ok(http) = HttpOsv::new() else {
                return failed("incomplete OSV response");
            };
            client = http;
            &client
        }
    };
    let (findings, issue) = query(&packages, transport, cancel).await;
    if complete && issue.is_none() {
        builtin_result("osv", StaticStatus::Ok, exclusion.as_deref(), findings)
    } else {
        builtin_result(
            "osv",
            StaticStatus::Failed,
            Some(issue.unwrap_or("incomplete OSV coverage")),
            findings,
        )
    }
}

fn base_name(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or(path)
}

fn parse_lock<'a>(
    text: &str,
    file: &'a str,
    added: &BTreeSet<u64>,
    allowlist: &BTreeSet<&str>,
) -> Result<(Vec<Package<'a>>, usize), ()> {
    // JSON is the lockfile grammar; the YAML parse mirrors reference duplicate-key
    // rejection. Borrow raw JSON tokens to preserve the version source location.
    let root: BTreeMap<String, &RawValue> = serde_json::from_str(text).map_err(|_| ())?;
    let _: serde_yaml_ng::Value = serde_yaml_ng::from_str(text).map_err(|_| ())?;
    let version: f64 =
        serde_json::from_str(root.get("lockfileVersion").ok_or(())?.get()).map_err(|_| ())?;
    if version == 1.0 {
        return Ok((vec![], 1));
    }
    if !matches!(version, 2.0 | 3.0) {
        return Err(());
    }
    let entries: serde_json::Map<String, Value> =
        serde_json::from_str(root.get("packages").ok_or(())?.get()).map_err(|_| ())?;
    if entries.len() > ENTRY_LIMIT {
        return Err(());
    }
    let raw: BTreeMap<String, &RawValue> =
        serde_json::from_str(root["packages"].get()).map_err(|_| ())?;
    let starts: Vec<_> = std::iter::once(0)
        .chain(
            text.bytes()
                .enumerate()
                .filter(|(_, b)| *b == b'\n')
                .map(|(i, _)| i + 1),
        )
        .collect();
    let mut tuples = Vec::new();
    let mut excluded = 0;
    for (path, entry) in entries {
        if path.is_empty() {
            continue;
        }
        let name = identity(&path);
        let Some(data) = entry.as_object() else {
            if name.is_some_and(|name| allowlist.contains(name)) {
                return Err(());
            }
            continue;
        };
        if let (Some(derived), Some(declared)) = (
            name,
            data.get("name").filter(|v| v.is_string() || v.is_number()),
        ) && declared.as_str() != Some(derived)
        {
            return Err(());
        }
        let Some(name) = name.filter(|name| allowlist.contains(name)) else {
            excluded += 1;
            continue;
        };
        let Some(version) = data.get("version").and_then(Value::as_str) else {
            excluded += 1;
            continue;
        };
        let leaf = base_name(name);
        if data.contains_key("link")
            || version.len() > 100
            || !SEMVER.is_match(version)
            || data.get("resolved").and_then(Value::as_str)
                != Some(&format!(
                    "https://registry.npmjs.org/{name}/-/{leaf}-{version}.tgz"
                ))
        {
            excluded += 1;
            continue;
        }
        let fields: BTreeMap<String, &RawValue> =
            serde_json::from_str(raw[&path].get()).map_err(|_| ())?;
        let offset = (fields.get("version").ok_or(())?.get().as_ptr() as usize)
            .checked_sub(text.as_ptr() as usize)
            .filter(|offset| *offset < text.len())
            .ok_or(())?;
        let line = starts.partition_point(|start| *start <= offset) as u64;
        tuples.push(Package {
            name: name.into(),
            version: version.into(),
            file,
            line,
            added: added.contains(&line),
        });
    }
    Ok((tuples, excluded))
}

fn identity(path: &str) -> Option<&str> {
    let (prefix, name) = path.rsplit_once("node_modules/")?;
    ((prefix.is_empty() || prefix.ends_with('/')) && PACKAGE.is_match(name)).then_some(name)
}

fn tuple_cmp(a: &Package<'_>, b: &Package<'_>) -> std::cmp::Ordering {
    locale_cmp(&a.name, &b.name)
        .then_with(|| locale_cmp(&a.version, &b.version))
        .then_with(|| locale_cmp(a.file, b.file))
        .then(a.line.cmp(&b.line))
}

async fn query(
    packages: &[Package<'_>],
    transport: &dyn OsvTransport,
    cancel: &CancellationToken,
) -> (Vec<Finding>, Option<&'static str>) {
    let mut complete = true;
    let mut advice: BTreeMap<String, BTreeSet<usize>> = BTreeMap::new();
    for (index, batch) in packages.chunks(BATCH_LIMIT).enumerate() {
        if cancel.is_cancelled() {
            complete = false;
            break;
        }
        let queries: Vec<_> = batch
            .iter()
            .map(|p| json!({"package":{"ecosystem":"npm","name":p.name},"version":p.version}))
            .collect();
        let url = format!("{ORIGIN}/v1/querybatch");
        let response = request(
            transport,
            &url,
            Some(json!({"queries":queries})),
            BATCH_BYTES,
            cancel,
        )
        .await;
        let Some(rows) = response
            .as_ref()
            .and_then(|v| v["results"].as_array())
            .filter(|rows| rows.len() == batch.len())
        else {
            complete = false;
            continue;
        };
        for (i, row) in rows.iter().enumerate() {
            let Some(row) = row.as_object() else {
                complete = false;
                continue;
            };
            if let Some(token) = row.get("next_page_token") {
                let Some(token) = token.as_str() else {
                    complete = false;
                    continue;
                };
                complete &= token.is_empty();
            }
            let Some(vulns) = row.get("vulns") else {
                continue;
            };
            let Some(vulns) = vulns.as_array() else {
                complete = false;
                continue;
            };
            for vuln in vulns {
                let Some(id) = vuln["id"].as_str().filter(|id| ADVISORY.is_match(id)) else {
                    complete = false;
                    continue;
                };
                advice
                    .entry(id.into())
                    .or_default()
                    .insert(index * BATCH_LIMIT + i);
                if advice.len() > DETAIL_LIMIT {
                    return (vec![], Some("detail request cap exceeded"));
                }
            }
        }
    }
    let mut advice: Vec<_> = advice.into_iter().collect();
    advice.sort_by(|(a, _), (b, _)| locale_cmp(a, b));
    let mut findings = Vec::new();
    for (id, selected) in advice {
        if cancel.is_cancelled() {
            complete = false;
            break;
        }
        let url = format!("{ORIGIN}/v1/vulns/{id}");
        let response = request(transport, &url, None, DETAIL_BYTES, cancel).await;
        let Some(detail) = response
            .as_ref()
            .and_then(Value::as_object)
            .filter(|row| row.get("id").and_then(Value::as_str) == Some(id.as_str()))
        else {
            complete = false;
            continue;
        };
        if let Some(withdrawn) = detail.get("withdrawn") {
            complete &= withdrawn.as_str().is_some_and(valid_date);
            continue;
        }
        findings.extend(
            selected
                .into_iter()
                .map(|i| advisory_finding(&packages[i], &id)),
        );
    }
    (findings, (!complete).then_some("incomplete OSV response"))
}

fn valid_date(value: &str) -> bool {
    chrono::DateTime::parse_from_rfc3339(value).is_ok()
        || chrono::DateTime::parse_from_rfc2822(value).is_ok()
        || chrono::NaiveDate::parse_from_str(value, "%Y-%m-%d").is_ok()
        || chrono::NaiveDateTime::parse_from_str(value, "%Y-%m-%dT%H:%M:%S%.f").is_ok()
}

async fn request(
    transport: &dyn OsvTransport,
    url: &str,
    json_body: Option<Value>,
    cap: usize,
    cancel: &CancellationToken,
) -> Option<Value> {
    let work = async {
        let mut response = transport
            .request(OsvRequest { url, json_body })
            .await
            .ok()?;
        if response.redirected || !(200..300).contains(&response.status) {
            return None;
        }
        let mut data = Vec::new();
        while let Some(chunk) = response.body.next_chunk().await.ok()? {
            if chunk.len() > cap - data.len() {
                return None;
            }
            data.extend_from_slice(&chunk);
        }
        let text = std::str::from_utf8(&data).ok()?;
        serde_json::from_str(text.strip_prefix('\u{feff}').unwrap_or(text)).ok()
    };
    tokio::select! {
        biased;
        () = cancel.cancelled() => None,
        result = tokio::time::timeout(REQUEST_TIMEOUT, work) => result.ok().flatten(),
    }
}

fn advisory_finding(package: &Package<'_>, advisory: &str) -> Finding {
    let hash = Sha256::digest(json!(["npm", package.name, package.version, advisory]).to_string());
    finding(
        package.file,
        package.line,
        format!("static:osv:{}", revu_core::digest::lower_hex(&hash)),
        (
            "Known vulnerability in locked dependency",
            &format!(
                "OSV reports a vulnerability for npm package {} at version {}.",
                package.name, package.version
            ),
        ),
        FindingKind::Security,
        Severity::Medium,
        1.0,
    )
}
