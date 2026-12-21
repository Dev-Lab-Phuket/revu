use super::{
    Availability, ContextProvider, GitContextProvider, LEAN_CTX_HINTS, bound_provider_text,
    mcp::{McpError, unwrap_result},
    process::check,
    snapshot::{BoundSession, SnapshotBinding, outside_graph},
    unavailable,
};
use crate::{
    diff::parse::safe_source_path,
    input::{
        chunk::{CallerSite, CallerStatus, js_cmp},
        git::callers::{CallerEvidence, CallerSymbol, EvidenceRequest},
        pack::{PackCallerSite, PackCallerSymbol},
        pr_provider::ProviderError,
    },
};
use revu_core::{
    control::locale_cmp,
    output::js_number::MAX_SAFE_INTEGER,
    types::{HasTest, ReviewInput, RiskEntry, RiskPriority, RiskReport, Status},
};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, BTreeSet},
    path::Path,
    sync::{
        Arc, Mutex, TryLockError,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};
use tokio_util::sync::CancellationToken;

const TOOL_TIMEOUT: Duration = Duration::from_secs(45);
pub(super) const TOOL_OUTPUT: usize = 128 * 1024;
const TOOL_RESULT: usize = 16 * 1024;
const RISK_TIMEOUT: Duration = Duration::from_secs(60);
const RISK_OUTPUT: usize = 1024 * 1024;

#[derive(Clone)]
pub struct SnapshotToolBridge {
    binding: Option<Arc<SnapshotBinding>>,
    cancelled: Arc<AtomicBool>,
}

impl SnapshotToolBridge {
    pub fn run(&self, tool: &str, arguments: Value) -> Result<Value, ProviderError> {
        let Some(binding) = self.binding.as_ref().filter(|b| b.is_usable()) else {
            return Ok(tool_unavailable());
        };
        let Some((name, args)) = tool_args(tool, &arguments) else {
            return Ok(json!({"ok": false,"error":"invalid input"}));
        };
        let cancel = || self.cancelled.load(Ordering::Acquire);
        let value = binding.with_session(TOOL_TIMEOUT, TOOL_OUTPUT, Some(&cancel), |session| {
            Ok(unwrap_result(session.call(name, args)?, Some(TOOL_RESULT))?)
        });
        check(Some(&cancel))?;
        match value {
            Ok(mut value) => {
                sort_tool_result(&mut value);
                Ok(json!({ "ok": true, "result": value.to_string() }))
            }
            Err(_) => Ok(tool_unavailable()),
        }
    }
    pub async fn call(&self, tool: &str, arguments: Value) -> Result<Value, ProviderError> {
        let bridge = self.clone();
        let tool = tool.to_owned();
        tokio::task::spawn_blocking(move || bridge.run(&tool, arguments)).await?
    }
}

fn sort_tool_result(value: &mut Value) {
    match value {
        Value::Object(values) => {
            let mut entries: Vec<_> = std::mem::take(values).into_iter().collect();
            entries.sort_unstable_by(|(a, _), (b, _)| js_cmp(a, b));
            for (key, mut value) in entries {
                sort_tool_result(&mut value);
                values.insert(key, value);
            }
        }
        Value::Array(values) => values.iter_mut().for_each(sort_tool_result),
        _ => (),
    }
}

fn tool_unavailable() -> Value {
    json!({"ok":false,"error":"gitnexus snapshot unavailable"})
}

fn tool_args(tool: &str, value: &Value) -> Option<(&'static str, Value)> {
    let impact = match tool {
        "impact" | "gitnexus_impact" => true,
        "context" | "gitnexus_context" => false,
        _ => return None,
    };
    let (symbol, allowed) = if impact {
        ("symbol", &["symbol", "file", "direction", "depth"][..])
    } else {
        ("name", &["name", "file"][..])
    };
    if value
        .as_object()?
        .keys()
        .any(|key| !allowed.contains(&key.as_str()))
    {
        return None;
    }
    let label = value[symbol].as_str().filter(|s| {
        !s.is_empty() && s.encode_utf16().count() <= 200 && !s.chars().any(char::is_control)
    })?;
    let (name, mut args) = if impact {
        let direction = match value.get("direction") {
            None => "upstream",
            Some(value) => value.as_str()?,
        };
        if !matches!(direction, "upstream" | "downstream") {
            return None;
        }
        let depth = match value.get("depth") {
            None => 2,
            Some(value) => value.as_u64()?,
        };
        if !(1..=3).contains(&depth) {
            return None;
        }
        (
            "impact",
            json!({"target":label,"direction":direction,"maxDepth":depth,"limit":20,"summaryOnly":true}),
        )
    } else {
        ("context", json!({"name":label,"include_content":false}))
    };
    if let Some(file) = value.get("file") {
        let file = file.as_str().filter(|s| {
            safe_source_path(s)
                && s.encode_utf16().count() <= 512
                && !s.split('/').any(|part| part == ".git")
        })?;
        args["file_path"] = json!(file);
    }
    Some((name, args))
}

pub struct GitNexusContextProvider {
    local: GitContextProvider,
    binding: Option<Arc<SnapshotBinding>>,
    unavailable: Option<&'static str>,
    escalate_fan_in: i64,
    cancelled: Arc<AtomicBool>,
    run_cancel: Option<CancellationToken>,
    // One reviewed input per run-scoped provider. Cache graph work before
    // applying chunk limits, so a small chunk cannot narrow later requests.
    analysis: Mutex<Option<AnalysisCache>>,
}

impl GitNexusContextProvider {
    pub fn new(
        local: GitContextProvider,
        binding: Option<Arc<SnapshotBinding>>,
        unavailable: Option<&'static str>,
        escalate_fan_in: i64,
        cancelled: Arc<AtomicBool>,
    ) -> Self {
        Self {
            local,
            binding,
            unavailable,
            escalate_fan_in,
            cancelled,
            run_cancel: None,
            analysis: Mutex::new(None),
        }
    }

    pub(crate) fn with_cancellation(mut self, cancel: CancellationToken) -> Self {
        self.run_cancel = Some(cancel);
        self
    }

    fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::Acquire)
            || self
                .run_cancel
                .as_ref()
                .is_some_and(CancellationToken::is_cancelled)
    }
    pub(crate) fn bridge(&self) -> SnapshotToolBridge {
        SnapshotToolBridge {
            binding: self.binding.clone(),
            cancelled: self.cancelled.clone(),
        }
    }

    fn analyze(
        &self,
        input: &ReviewInput,
        extra_cancel: super::process::Cancel<'_>,
    ) -> Result<Analysis, ProviderError> {
        let cancel = || self.is_cancelled() || extra_cancel.is_some_and(|f| f());
        check(Some(&cancel))?;
        if input.changed_files.iter().all(|path| outside_graph(path)) {
            return Ok(Analysis {
                report: RiskReport {
                    entries: vec![],
                    summary: "no graph-applicable files".into(),
                    status: Status::Ok,
                    notes: Some(vec![
                        "GitNexus coverage: all changed paths outside graph contract".into(),
                    ]),
                },
                sites: vec![],
                completed: true,
            });
        }
        let binding = self
            .binding
            .as_ref()
            .filter(|binding| binding.matches(input))
            .ok_or(
                self.unavailable
                    .unwrap_or("GitNexus snapshot missing, invalid, disposed, or mismatched"),
            )?;
        // Serialize concurrent requests without making cancellation wait for
        // another caller's session.
        let mut cache = loop {
            check(Some(&cancel))?;
            match self.analysis.try_lock() {
                Ok(guard) => break guard,
                Err(TryLockError::WouldBlock) => std::thread::sleep(Duration::from_millis(5)),
                Err(TryLockError::Poisoned(_)) => {
                    return Err("graph analysis cache unavailable".into());
                }
            }
        };
        if cache.as_ref().is_some_and(|cached| &cached.input != input) {
            *cache = None;
        }
        let (cached_discovery, cached_impacts, retry_first) =
            match cache.as_ref().map(|cached| &cached.work) {
                Some(CachedGraph::Complete(analysis)) => {
                    // Recheck provenance without opening a new MCP session.
                    binding.validate_cached(Some(&cancel))?;
                    let analysis = analysis.clone();
                    check(Some(&cancel))?;
                    if !binding.is_usable() {
                        return Err("snapshot graph unavailable".into());
                    }
                    return Ok(analysis);
                }
                Some(CachedGraph::Pending {
                    discovery,
                    impacts,
                    retry_first,
                }) => (discovery.as_ref(), Some(impacts), *retry_first),
                None => (None, None, None),
            };
        let selected = input
            .changed_files
            .iter()
            .filter(|file| !outside_graph(file))
            .map(String::as_str)
            .collect::<BTreeSet<_>>();
        let missing = selected
            .iter()
            .copied()
            .filter(|file| !binding.ingested(file))
            .collect::<Vec<_>>();
        let (discovery, enriched) =
            binding.with_session(RISK_TIMEOUT, RISK_OUTPUT, Some(&cancel), |session| {
                let discovery = if let Some(discovery) = cached_discovery {
                    discovery.clone()
                } else {
                    let result = unwrap_result(session.call("detect_changes", json!({}))?, None)?;
                    let mut discovery = discover(&result, &selected)?;
                    if !missing.is_empty() {
                        discovery.exact = false;
                        discovery.notes.push(format!(
                            "GitNexus ingestion incomplete/unknown: {}",
                            listed(missing.into_iter())
                        ));
                    }
                    discovery
                };
                let enriched = enrich(
                    session,
                    &discovery,
                    self.escalate_fan_in,
                    cached_impacts,
                    retry_first,
                )?;
                Ok((discovery, enriched))
            })?;
        let (analysis, impacts, retry_first) = enriched;
        check(Some(&cancel))?;
        if !binding.is_usable() {
            return Err("snapshot graph unavailable".into());
        }
        // Publish only after the session passes post-validation and cancellation
        // checks. Never let partial discovery or a failed lookup mask a retry.
        *cache = Some(AnalysisCache {
            input: input.clone(),
            work: if analysis.completed {
                CachedGraph::Complete(analysis.clone())
            } else {
                CachedGraph::Pending {
                    discovery: discovery.exact.then_some(discovery),
                    impacts,
                    retry_first,
                }
            },
        });
        Ok(analysis)
    }
}

impl ContextProvider for GitNexusContextProvider {
    fn name(&self) -> &'static str {
        "gitnexus"
    }
    fn tool_hints(&self) -> &'static str {
        LEAN_CTX_HINTS
    }
    fn risk_report(&self, input: &ReviewInput) -> Result<RiskReport, ProviderError> {
        self.risk_report_cancelled(input, None)
    }
    fn risk_report_cancelled(
        &self,
        input: &ReviewInput,
        cancelled: Option<&dyn Fn() -> bool>,
    ) -> Result<RiskReport, ProviderError> {
        match self.analyze(input, cancelled) {
            Ok(analysis) => Ok(analysis.report),
            Err(error) if self.is_cancelled() || cancelled.is_some_and(|f| f()) => Err(error),
            Err(error) => Ok(unavailable(
                "GitNexus unavailable",
                bound_provider_text(error.to_string(), 200),
            )),
        }
    }
    fn caller_evidence(
        &self,
        request: EvidenceRequest<'_>,
    ) -> Result<CallerEvidence, ProviderError> {
        let extra_cancel = request.cancelled;
        let cancelled = || self.is_cancelled() || extra_cancel.is_some_and(|f| f());
        let request = EvidenceRequest {
            cancelled: Some(&cancelled),
            ..request
        };
        let Ok(mut analysis) = self.analyze(request.input, request.cancelled) else {
            check(request.cancelled)?;
            return self.local.caller_evidence(EvidenceRequest {
                risk_report: None,
                ..request
            });
        };
        // Scope graph candidates to this chunk. A same-name unlocated
        // candidate is ambiguous, so retain it and let the coverage gate reject it.
        analysis.sites.retain(|(candidate, _, _)| {
            request.files.contains(&candidate.file)
                && (request.chunk.is_none()
                    || !request.symbols_complete
                    || request.symbols.iter().any(|symbol| {
                        symbol.file == candidate.file
                            && symbol.symbol == candidate.name
                            && candidate.line.is_none_or(|line| symbol.line == line)
                    }))
        });
        if analysis.sites.is_empty() {
            return self.local.caller_evidence(EvidenceRequest {
                risk_report: None,
                ..request
            });
        }
        let uncovered_files: Vec<_> = request
            .files
            .iter()
            .filter(|file| {
                !analysis
                    .sites
                    .iter()
                    .any(|(candidate, _, complete)| *complete && &candidate.file == *file)
            })
            .cloned()
            .collect();
        // Only a unique, complete, located graph row covers an explicit
        // declaration. An unrelated complete row in the same file cannot.
        let mut locations = BTreeMap::new();
        for (candidate, _, complete) in &analysis.sites {
            let key = (
                candidate.file.clone(),
                candidate.name.clone(),
                candidate.line.unwrap_or(0),
            );
            locations
                .entry(key)
                .and_modify(|covered| *covered = false)
                .or_insert(*complete);
        }
        let requested_fallbacks: Vec<_> = request
            .symbols
            .iter()
            .filter(|symbol| {
                request.files.contains(&symbol.file)
                    && (symbol.line == 0
                        || locations.get(&(
                            symbol.file.clone(),
                            symbol.symbol.clone(),
                            symbol.line,
                        )) != Some(&true))
            })
            .cloned()
            .collect();
        let mut graph_verified = true;
        let coverage_complete = analysis.report.status == Status::Ok
            && request.symbols_complete
            && (request.chunk.is_none() || !request.symbols.is_empty())
            && uncovered_files.is_empty()
            && requested_fallbacks.is_empty();
        let mut symbols = Vec::new();
        let mut omitted_symbols = 0;
        let mut fallback_symbols = Vec::new();
        let mut fallback_rows = BTreeMap::new();
        for (candidate, rows, _) in analysis.sites {
            check(request.cancelled)?;
            graph_verified &= candidate.uid.is_some();
            let key = (
                candidate.file.clone(),
                candidate.name.clone(),
                candidate.line.unwrap_or(0),
            );
            let covered = candidate.line.is_some() && locations.get(&key) == Some(&true);
            if symbols.len() >= request.limits.max_symbols {
                omitted_symbols += 1;
                continue;
            }
            let mut symbol = PackCallerSymbol {
                file: candidate.file,
                symbol: candidate.name,
                declaration_line: candidate.line.unwrap_or(0),
                sites: vec![],
                truncated: !coverage_complete || !covered,
                missing: true,
                note: None,
            };
            for row in rows {
                if row.text.len() > request.limits.max_bytes {
                    symbol.truncated = true;
                    continue;
                }
                symbol.sites.push(PackCallerSite {
                    file: row.file,
                    line: row.line,
                    excerpt: row.text,
                });
            }
            symbol.missing = symbol.sites.is_empty();
            if !covered {
                fallback_symbols.push(CallerSymbol {
                    file: symbol.file.clone(),
                    symbol: symbol.symbol.clone(),
                    line: symbol.declaration_line,
                });
                fallback_rows.insert(key, symbols.len());
            }
            symbols.push(symbol);
        }
        // Incomplete symbols need Git even when another declaration in the
        // same file has complete graph evidence. Merge into the existing slot
        // so an unknown graph row cannot crowd out its own fallback.
        fallback_symbols.extend(requested_fallbacks);
        if !uncovered_files.is_empty() || !fallback_symbols.is_empty() {
            let fallback = self.local.caller_evidence_with_discovery(
                &uncovered_files,
                EvidenceRequest {
                    symbols: &fallback_symbols,
                    risk_report: None,
                    ..request
                },
            )?;
            omitted_symbols += fallback.omitted_symbols;
            for mut row in fallback.symbols {
                check(request.cancelled)?;
                row.truncated = true;
                let key = (row.file.clone(), row.symbol.clone(), row.declaration_line);
                let index = fallback_rows
                    .remove(&key)
                    .or_else(|| fallback_rows.remove(&(row.file.clone(), row.symbol.clone(), 0)));
                if let Some(index) = index {
                    let graph = &mut symbols[index];
                    let mut locations: BTreeSet<_> = row
                        .sites
                        .iter()
                        .map(|site| (site.file.clone(), site.line))
                        .collect();
                    row.sites.extend(
                        std::mem::take(&mut graph.sites)
                            .into_iter()
                            .filter(|site| locations.insert((site.file.clone(), site.line))),
                    );
                    row.missing = row.declaration_line == 0 || row.sites.is_empty();
                    *graph = row;
                } else if symbols.len() < request.limits.max_symbols {
                    symbols.push(row);
                } else {
                    omitted_symbols += 1;
                }
            }
        }
        check(request.cancelled)?;
        let status =
            if omitted_symbols > 0 || symbols.iter().any(|row| row.missing || row.truncated) {
                CallerStatus::Partial
            } else if symbols.is_empty() {
                CallerStatus::Unavailable
            } else {
                CallerStatus::Ok
            };
        Ok(CallerEvidence {
            status,
            sites: vec![],
            symbols,
            omitted_symbols,
            graph_verified: graph_verified && coverage_complete && status == CallerStatus::Ok,
            inventory: None,
            suppressed: false,
        }
        .bound(request.limits))
    }
    fn excerpt(
        &self,
        cwd: &Path,
        file: &str,
        line: u64,
        radius: u64,
    ) -> Result<String, ProviderError> {
        self.local.excerpt(cwd, file, line, radius)
    }
    fn check(&self, cwd: &Path) -> Availability {
        let ok = self.binding.as_ref().is_some_and(|b| b.is_usable()) && self.local.check(cwd).ok;
        Availability {
            ok,
            detail: if ok {
                "GitNexus snapshot available"
            } else {
                "GitNexus snapshot unavailable"
            },
        }
    }
}

struct AnalysisCache {
    input: ReviewInput,
    work: CachedGraph,
}

enum CachedGraph {
    Pending {
        discovery: Option<Discovery>,
        impacts: BTreeMap<Candidate, SymbolImpact>,
        retry_first: Option<usize>,
    },
    Complete(Analysis),
}

#[derive(Clone)]
struct Analysis {
    report: RiskReport,
    sites: Vec<(Candidate, Vec<CallerSite>, bool)>,
    completed: bool,
}
#[derive(Clone)]
struct Discovery {
    candidates: Vec<Candidate>,
    exact: bool,
    notes: Vec<String>,
}
#[derive(Clone, PartialEq, Eq, PartialOrd, Ord)]
struct Candidate {
    file: String,
    name: String,
    kind: String,
    uid: Option<String>,
    line: Option<u64>,
}

fn discover(result: &Value, selected: &BTreeSet<&str>) -> Result<Discovery, ProviderError> {
    let rows = ["changed_symbols", "changedSymbols", "symbols"]
        .iter()
        .find_map(|name| result[*name].as_array())
        .ok_or("GitNexus detect_changes missing changed_symbols")?;
    let (mut invalid, mut ignored) = (0, 0);
    let mut covered = BTreeSet::new();
    let mut candidates = Vec::new();
    for row in rows {
        let Some(candidate) = normalize(row) else {
            invalid += 1;
            continue;
        };
        if !selected.contains(candidate.file.as_str()) {
            ignored += 1;
            continue;
        }
        covered.insert(candidate.file.clone());
        candidates.push(candidate);
    }
    candidates.sort_by(|a, b| {
        locale_cmp(&a.file, &b.file)
            .then(a.line.cmp(&b.line))
            .then_with(|| {
                locale_cmp(
                    a.uid.as_deref().unwrap_or(&a.name),
                    b.uid.as_deref().unwrap_or(&b.name),
                )
            })
    });
    let mut seen = BTreeSet::new();
    let discovered = candidates.len();
    candidates.retain(|candidate| {
        let id = candidate.uid.clone().unwrap_or_else(|| {
            format!(
                "{}\0{}\0{}\0{:?}",
                candidate.file, candidate.kind, candidate.name, candidate.line
            )
        });
        seen.insert(id)
    });
    let deduplicated = discovered - candidates.len();
    let omitted = candidates.len().saturating_sub(32);
    candidates.truncate(32);
    let uncovered = selected
        .iter()
        .copied()
        .filter(|p| !covered.contains(*p))
        .collect::<Vec<_>>();
    let mut notes = Vec::new();
    if result["partial"] == true {
        notes.push("GitNexus result partial".into());
    }
    if result["truncated"] == true {
        notes.push("GitNexus result truncated".into());
    }
    let exact = notes.is_empty()
        && invalid == 0
        && ignored == 0
        && omitted == 0
        && deduplicated == 0
        && uncovered.is_empty();
    notes.push(format!("GitNexus discovery: discovered={} attempted={} omitted={omitted} ignored-out-of-scope={ignored} malformed={invalid}", rows.len(), candidates.len()));
    if deduplicated != 0 {
        notes.push(format!("GitNexus discovery: deduplicated={deduplicated}"));
    }
    notes.push(format!(
        "GitNexus coverage: covered={} uncovered={}",
        listed(covered.iter().map(String::as_str)),
        listed(uncovered.into_iter())
    ));
    Ok(Discovery {
        candidates,
        exact,
        notes,
    })
}

fn normalize(row: &Value) -> Option<Candidate> {
    let field = |a: &str, b: &str| {
        row[a]
            .as_str()
            .or_else(|| row[b].as_str())
            .filter(|s| !s.is_empty())
    };
    let file = field("file", "filePath")?.replace('\\', "/");
    let file = file.strip_prefix("./").unwrap_or(&file).to_owned();
    let name = field("name", "symbol")?.to_owned();
    let kind = field("kind", "type")?.to_owned();
    let uid = field("uid", "id").map(str::to_owned);
    let line = row["line"]
        .as_u64()
        .or_else(|| row["location"]["line"].as_u64())
        .filter(|&line| (1..=MAX_SAFE_INTEGER).contains(&line));
    (safe_source_path(&file) && (uid.is_some() || line.is_some())).then_some(Candidate {
        file,
        name,
        kind,
        uid,
        line,
    })
}

#[derive(Clone)]
struct SymbolImpact {
    entry: RiskEntry,
    callers: Vec<CallerSite>,
}

impl SymbolImpact {
    fn is_complete(&self) -> bool {
        self.entry.fan_in >= 0
    }

    fn unknown(candidate: &Candidate) -> Self {
        Self {
            entry: RiskEntry {
                file: candidate.file.clone(),
                symbol: candidate.name.clone(),
                fan_in: -1,
                flows: vec![],
                has_test: HasTest::Unknown,
                priority: RiskPriority::Medium,
            },
            callers: vec![],
        }
    }
}

type ImpactBatch = (Analysis, BTreeMap<Candidate, SymbolImpact>, Option<usize>);

fn enrich(
    session: &mut BoundSession<'_>,
    discovery: &Discovery,
    fan_in: i64,
    previous: Option<&BTreeMap<Candidate, SymbolImpact>>,
    retry_first: Option<usize>,
) -> Result<ImpactBatch, ProviderError> {
    let mut notes = discovery.notes.clone();
    let mut skipped = 0;
    let mut impacts = BTreeMap::new();
    let len = discovery.candidates.len();
    // Resume where the last session stopped; a reply larger than an entire
    // session must not starve the symbols after it.
    let start = retry_first.filter(|&index| index < len).unwrap_or(0);
    let mut results = Vec::with_capacity(len);
    let mut overflow_at = None;
    let mut retry_first = None;
    for index in (start..len).chain(0..start) {
        let candidate = &discovery.candidates[index];
        let impact = if let Some(impact) = previous.and_then(|cache| cache.get(candidate)) {
            impact.clone()
        } else if overflow_at.is_none() && session.remaining() >= Duration::from_millis(250) {
            match lookup_impact(session, candidate, fan_in) {
                Ok(impact) => impact,
                Err(error)
                    if matches!(error.downcast_ref::<McpError>(), Some(McpError::Overflow)) =>
                {
                    // The session cannot consume more replies, but completed
                    // symbols can still pass provenance checks and be reused.
                    overflow_at = Some(index);
                    SymbolImpact::unknown(candidate)
                }
                Err(error) => return Err(error),
            }
        } else {
            skipped += 1;
            if overflow_at.is_some() {
                retry_first.get_or_insert(index);
            }
            SymbolImpact::unknown(candidate)
        };
        if impact.is_complete() {
            impacts.insert(candidate.clone(), impact.clone());
        }
        results.push(impact);
    }
    results.rotate_right(start);
    let (entries, sites): (Vec<_>, Vec<_>) = discovery
        .candidates
        .iter()
        .zip(results)
        .map(|(candidate, impact)| {
            let complete = impact.is_complete();
            (impact.entry, (candidate.clone(), impact.callers, complete))
        })
        .unzip();
    let attempted = entries.len() - skipped;
    let completed = impacts.len();
    let degraded = entries.len() - completed;
    notes.push(format!(
        "GitNexus impact: attempted={attempted} completed={completed} degraded={degraded}"
    ));
    if overflow_at.is_some() {
        notes.push("GitNexus impact: session output limit exceeded".into());
    }
    if skipped > 0 {
        let reason = if overflow_at.is_some() {
            "session output limit"
        } else {
            "session deadline"
        };
        notes.push(format!("GitNexus impact: skipped={skipped} ({reason})"));
    }
    let status = if discovery.exact && degraded == 0 {
        Status::Ok
    } else {
        Status::Partial
    };
    Ok((
        Analysis {
            completed: status == Status::Ok,
            report: RiskReport {
                status,
                summary: format!("{} changed symbols", entries.len()),
                entries,
                notes: Some(notes),
            },
            sites,
        },
        impacts,
        retry_first.or(overflow_at),
    ))
}

fn lookup_impact(
    session: &mut BoundSession<'_>,
    candidate: &Candidate,
    fan_in: i64,
) -> Result<SymbolImpact, ProviderError> {
    let mut args = json!({"direction":"upstream","mode":"callgraph","relationTypes":["CALLS"],"includeTests":false,"maxDepth":3,"limit":100});
    if let Some(uid) = &candidate.uid {
        args["target_uid"] = json!(uid);
    } else {
        args["target"] = json!(candidate.name);
        args["file_path"] = json!(candidate.file);
        args["kind"] = json!(candidate.kind);
        args["line"] = json!(candidate.line);
    }
    let raw = match session.call("impact", args) {
        Ok(raw) => raw,
        Err(error) if matches!(error.downcast_ref::<McpError>(), Some(McpError::Tool)) => {
            return Ok(SymbolImpact::unknown(candidate));
        }
        Err(error) => return Err(error),
    };
    let Ok(data) = unwrap_result(raw, None) else {
        return Ok(SymbolImpact::unknown(candidate));
    };
    Ok(map_impact(
        data.get("impact").unwrap_or(&data),
        candidate,
        fan_in,
    ))
}

fn map_impact(data: &Value, candidate: &Candidate, threshold: i64) -> SymbolImpact {
    let mut impact = SymbolImpact::unknown(candidate);
    let target = &data["target"];
    let matching = if let Some(uid) = &candidate.uid {
        target["id"] == uid.as_str()
    } else {
        target["name"] == candidate.name
            && target["filePath"] == candidate.file
            && target["type"] == candidate.kind
            && candidate.line.is_some_and(|line| {
                target["line"]
                    .as_u64()
                    .or_else(|| target["location"]["line"].as_u64())
                    == Some(line)
            })
    };
    if !matching {
        return impact;
    }
    let rows = data["byDepth"]["1"].as_array();
    let mut ids = BTreeSet::new();
    let mut uid_locations = BTreeSet::new();
    let mut anonymous_locations = BTreeSet::new();
    let mut rendered = BTreeSet::new();
    for row in rows.into_iter().flatten() {
        let id = ["uid", "id"]
            .into_iter()
            .filter_map(|key| row[key].as_str())
            .find(|id| !id.is_empty());
        let location = row["filePath"]
            .as_str()
            .filter(|path| safe_source_path(path))
            .zip(
                row["line"]
                    .as_u64()
                    .filter(|&line| (1..=MAX_SAFE_INTEGER).contains(&line)),
            );
        if let Some(id) = id {
            ids.insert(id);
            uid_locations.extend(location);
        } else {
            anonymous_locations.extend(location);
        }
        if let Some(((file, line), text)) = location.zip(
            row["excerpt"]
                .as_str()
                .filter(|text| !text.trim().is_empty()),
        ) && rendered.insert(id.map_or((None, Some((file, line))), |id| (Some(id), None)))
        {
            impact.callers.push(CallerSite {
                export_name: candidate.name.clone(),
                file: file.into(),
                line,
                text: text.into(),
            });
        }
    }
    // UID rows and location-only rows can describe the same caller. Count each
    // identity once, without requiring a usable excerpt for the lower bound.
    let identified = ids.len() + anonymous_locations.difference(&uid_locations).count();
    let direct = data["summary"]["direct"]
        .as_u64()
        .filter(|&n| n <= MAX_SAFE_INTEGER);
    let generation = data["byDepthCounts"]["1"].as_u64();
    let risk = data["risk"].as_str().unwrap_or("UNKNOWN");
    let mut seen = BTreeSet::new();
    let flows_exact = data["affected_processes"].as_array().is_some_and(|flows| {
        flows.iter().all(|flow| {
            let Some(label) = flow["label"]
                .as_str()
                .or_else(|| flow["name"].as_str())
                .filter(|label| !label.is_empty())
            else {
                return false;
            };
            let key = flow["id"].as_str().map_or((false, label), |id| (true, id));
            if seen.insert(key) {
                impact.entry.flows.push(label.into());
            }
            true
        })
    });
    let exact = data["epistemic"] == "exact"
        && ["partial", "truncated"]
            .into_iter()
            .all(|flag| data.get(flag).is_none_or(|v| v == false))
        && matches!(risk, "LOW" | "MEDIUM" | "HIGH" | "CRITICAL")
        && direct == generation
        && direct == Some(identified as u64)
        && rows.is_some_and(|rows| rows.len() == identified)
        && impact.callers.len() == identified
        && flows_exact;
    if exact {
        impact.entry.fan_in = identified as i64;
    }
    impact.entry.priority = if (identified as i64 >= threshold && (identified > 0 || exact))
        || (exact && (matches!(risk, "HIGH" | "CRITICAL") || impact.entry.flows.len() >= 3))
    {
        RiskPriority::High
    } else if exact && risk == "LOW" {
        RiskPriority::Low
    } else {
        RiskPriority::Medium
    };
    impact
}

fn listed<'a>(items: impl Iterator<Item = &'a str>) -> String {
    let mut items = items.collect::<Vec<_>>();
    if items.is_empty() {
        return "none".into();
    }
    items.sort_unstable();
    items.truncate(32);
    bound_provider_text(items.join(","), 300)
}
