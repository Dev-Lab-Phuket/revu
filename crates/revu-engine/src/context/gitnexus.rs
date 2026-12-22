#[path = "diagnostics.rs"]
pub(crate) mod diagnostics;

use diagnostics::{AnalysisFailure, GraphMeasurements};

use super::{
    Availability, ContextProvider, GitContextProvider, LEAN_CTX_HINTS, bound_provider_text,
    git::source_excerpt,
    mcp::{McpError, unwrap_result},
    process::check,
    snapshot::{BoundSession, SnapshotBinding, outside_graph},
    unavailable,
};
use crate::{
    diff::parse::safe_source_path,
    input::{
        chunk::{CallerSite, CallerStatus, js_cmp},
        git::callers::{CallerEvidence, EvidenceRequest},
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
const MAX_LOCATED_CALLERS: usize = 20;
const MAX_SITE_BYTES: usize = 4 * 1024;

pub(crate) fn dispatch_reviewer(
    binding: &SnapshotBinding,
    method: &str,
    arguments: Value,
    timeout: Duration,
    cancel: &CancellationToken,
    measurements: &GraphMeasurements,
) -> Result<Value, ProviderError> {
    let cancelled = || cancel.is_cancelled();
    let result = binding.with_session(timeout, TOOL_OUTPUT, Some(&cancelled), |session| {
        check(Some(&cancelled))?;
        let before = session.sent();
        let result = session.call(method, arguments);
        // A request can fail before it reaches the analyzer.
        if session.sent() > before {
            measurements.tool_dispatched(method);
        }
        result
    });
    if !cancelled() {
        measurements.check_binding(binding);
    }
    result
}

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
        let value = binding
            .call_reviewer(name, args, TOOL_TIMEOUT, &cancel)
            .and_then(|raw| Ok(unwrap_result(raw, Some(TOOL_RESULT))?));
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
    measurements: Arc<GraphMeasurements>,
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
            measurements: Arc::default(),
            analysis: Mutex::new(None),
        }
    }

    pub(crate) fn with_cancellation(mut self, cancel: CancellationToken) -> Self {
        self.run_cancel = Some(cancel);
        self
    }

    pub(crate) fn with_measurements(mut self, measurements: Arc<GraphMeasurements>) -> Self {
        self.measurements = measurements;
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
                discovery_exact: true,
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
                    let validation = binding.validate_cached(Some(&cancel));
                    self.measurements.check_binding(binding);
                    validation?;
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
        let session_result =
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
                    self.measurements
                        .discovery(discovery.discovered, discovery.exact);
                    discovery
                };
                let enriched = enrich(
                    session,
                    &discovery,
                    self.escalate_fan_in,
                    cached_impacts,
                    retry_first,
                    &self.measurements,
                )?;
                Ok((discovery, enriched))
            });
        self.measurements.check_binding(binding);
        if let Err(error) = &session_result
            && binding.is_usable()
            && !cancel()
        {
            let io = match error.downcast_ref::<McpError>() {
                Some(McpError::Transport(err)) => Some(err),
                _ => error.downcast_ref::<std::io::Error>(),
            };
            let reason = match error.downcast_ref::<McpError>() {
                Some(McpError::Overflow) => AnalysisFailure::OutputLimit,
                Some(McpError::Malformed) => AnalysisFailure::InvalidResponse,
                _ if io.is_some_and(|err| err.kind() == std::io::ErrorKind::TimedOut) => {
                    AnalysisFailure::Timeout
                }
                _ => AnalysisFailure::QueryFailed,
            };
            self.measurements.analysis_failed(reason);
        }
        let (discovery, (analysis, impacts, retry_first)) = session_result?;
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
        let fallback = || {
            check(request.cancelled)?;
            let evidence = self.local.caller_evidence(EvidenceRequest {
                risk_report: None,
                ..request
            })?;
            if evidence.status != CallerStatus::Unavailable {
                self.measurements.callers(None);
            }
            Ok(evidence)
        };
        if !request.symbols_complete || (request.chunk.is_some() && request.symbols.is_empty()) {
            return fallback();
        }
        let Ok(analysis) = self.analyze(request.input, request.cancelled) else {
            return fallback();
        };

        // Select the source before applying display limits. Only a unique,
        // located graph row with a verified UID can cover a declaration.
        let required: BTreeSet<_> = request
            .symbols
            .iter()
            .map(|row| (row.file.as_str(), row.symbol.as_str(), row.line))
            .collect();
        let mut covered = BTreeSet::new();
        let mut graph = Vec::new();
        let mut complete_coverage = analysis.discovery_exact;
        for (candidate, rows, complete) in &analysis.sites {
            check(request.cancelled)?;
            if !request.files.contains(&candidate.file) {
                continue;
            }
            let Some(line) = candidate.line else {
                // A file-only request includes every discovered declaration in
                // that file, even if there is no line to anchor its evidence.
                if required.is_empty() {
                    complete_coverage = false;
                }
                continue;
            };
            let key = (candidate.file.as_str(), candidate.name.as_str(), line);
            if !required.is_empty() && !required.contains(&key) {
                continue;
            }
            if !complete || candidate.uid.is_none() || !covered.insert(key) {
                complete_coverage = false;
            } else {
                graph.push((key, rows));
            }
        }
        let covers_request = if required.is_empty() {
            request
                .files
                .iter()
                .all(|file| covered.iter().any(|(path, _, _)| path == file))
        } else {
            covered == required
        };
        if !complete_coverage || graph.is_empty() || !covers_request {
            return fallback();
        }

        let omitted_symbols = graph.len().saturating_sub(request.limits.max_symbols);
        let mut symbols = Vec::new();
        for ((file, name, line), rows) in graph.into_iter().take(request.limits.max_symbols) {
            check(request.cancelled)?;
            let mut symbol = PackCallerSymbol {
                file: file.into(),
                symbol: name.into(),
                declaration_line: line,
                sites: vec![],
                truncated: false,
                missing: true,
                note: None,
            };
            for row in rows {
                if row.text.len() > request.limits.max_bytes {
                    symbol.truncated = true;
                    continue;
                }
                symbol.sites.push(PackCallerSite {
                    file: row.file.clone(),
                    line: row.line,
                    excerpt: row.text.clone(),
                });
            }
            symbol.missing = symbol.sites.is_empty();
            symbols.push(symbol);
        }
        let status =
            if omitted_symbols > 0 || symbols.iter().any(|row| row.missing || row.truncated) {
                CallerStatus::Partial
            } else {
                CallerStatus::Ok
            };
        let evidence = CallerEvidence {
            status,
            sites: vec![],
            symbols,
            omitted_symbols,
            graph_verified: status == CallerStatus::Ok,
            inventory: None,
            suppressed: false,
        }
        .bound(request.limits);
        check(request.cancelled)?;
        self.measurements.callers(Some(evidence.graph_verified));
        Ok(evidence)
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
    discovery_exact: bool,
    completed: bool,
}
#[derive(Clone)]
struct Discovery {
    candidates: Vec<Candidate>,
    discovered: usize,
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
    // Only an absent or false flag means a whole result.
    for flag in ["partial", "truncated"] {
        if result.get(flag).is_some_and(|value| value != false) {
            notes.push(format!("GitNexus result {flag}"));
        }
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
        discovered: discovered - deduplicated,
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
    /// Declaration line of the changed symbol, once known.
    line: Option<u64>,
    callers: Vec<CallerSite>,
    /// Direct callers the reply names by UID and file but does not locate.
    unlocated: Vec<CallerNode>,
    /// Every direct caller has a source site.
    located: bool,
    /// The search for source sites finished, whether or not it found them all.
    placed: bool,
    /// An exact reply that resolved no callers. Fan-in stays unknown, but
    /// asking the same immutable graph again cannot change the answer.
    no_callers: bool,
}

#[derive(Clone)]
struct CallerNode {
    uid: String,
    file: String,
    whole_file: bool,
}

impl SymbolImpact {
    fn is_complete(&self) -> bool {
        self.entry.fan_in >= 0
    }

    fn is_settled(&self) -> bool {
        self.no_callers || (self.is_complete() && self.placed)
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
            line: candidate.line,
            callers: vec![],
            unlocated: vec![],
            located: false,
            placed: false,
            no_callers: false,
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
    measurements: &GraphMeasurements,
) -> Result<ImpactBatch, ProviderError> {
    let mut notes = discovery.notes.clone();
    let mut skipped = 0;
    let mut impacts = BTreeMap::new();
    let len = discovery.candidates.len();
    // Resume where the last session stopped; a reply larger than an entire
    // session must not starve the symbols after it.
    let start = retry_first.filter(|&index| index < len).unwrap_or(0);
    let mut results = Vec::with_capacity(len);
    let mut stopped = None;
    let mut retry_first = None;
    for index in (start..len).chain(0..start) {
        let candidate = &discovery.candidates[index];
        let impact = if let Some(impact) = previous.and_then(|cache| cache.get(candidate)) {
            impact.clone()
        } else if stopped.is_none() && session.remaining() >= Duration::from_millis(250) {
            measurements.impact(false);
            match lookup_impact(session, candidate, fan_in, measurements) {
                Ok(impact) => {
                    if impact.is_complete() {
                        measurements.impact(true);
                    }
                    impact
                }
                Err(error) => {
                    let Some((reason, label)) = (match error.downcast_ref::<McpError>() {
                        Some(McpError::Overflow) => {
                            Some((AnalysisFailure::OutputLimit, "session output limit"))
                        }
                        Some(McpError::Malformed) => {
                            Some((AnalysisFailure::InvalidResponse, "invalid response"))
                        }
                        Some(McpError::Transport(err))
                            if err.kind() == std::io::ErrorKind::TimedOut =>
                        {
                            Some((AnalysisFailure::Timeout, "session deadline"))
                        }
                        _ => None,
                    }) else {
                        return Err(error);
                    };
                    // Stop consuming this session; keep the results that can
                    // still pass post-validation and resume later symbols next time.
                    stopped = Some((index, label));
                    measurements.analysis_failed(reason);
                    SymbolImpact::unknown(candidate)
                }
            }
        } else {
            skipped += 1;
            retry_first.get_or_insert(index);
            SymbolImpact::unknown(candidate)
        };
        results.push(impact);
    }
    results.rotate_right(start);
    // Fan-in for every symbol comes first; caller sites use what is left of
    // the session. A failure here never discards an established count.
    for (candidate, impact) in discovery.candidates.iter().zip(&mut results) {
        if stopped.is_none()
            && impact.is_complete()
            && !impact.placed
            && let Err(error) = locate_callers(session, candidate, impact)
        {
            // A fresh session has a new deadline and output budget.
            measurements.analysis_failed(match error.downcast_ref::<McpError>() {
                Some(McpError::Overflow) => AnalysisFailure::OutputLimit,
                Some(McpError::Transport(err)) if err.kind() == std::io::ErrorKind::TimedOut => {
                    AnalysisFailure::Timeout
                }
                Some(McpError::Transport(_)) => AnalysisFailure::QueryFailed,
                Some(McpError::Malformed) => {
                    impact.placed = true;
                    AnalysisFailure::InvalidResponse
                }
                _ => return Err(error),
            });
            break;
        }
    }
    for (candidate, impact) in discovery.candidates.iter().zip(&results) {
        if impact.is_complete() || impact.no_callers {
            impacts.insert(candidate.clone(), impact.clone());
        }
    }
    let completed = results.iter().filter(|impact| impact.is_complete()).count();
    let settled = results.iter().all(SymbolImpact::is_settled);
    let (mut entries, sites): (Vec<_>, Vec<_>) = discovery
        .candidates
        .iter()
        .zip(results)
        .map(|(candidate, impact)| {
            let complete = impact.is_complete() && impact.located;
            let candidate = Candidate {
                line: impact.line,
                ..candidate.clone()
            };
            (impact.entry, (candidate, impact.callers, complete))
        })
        .unzip();
    let attempted = entries.len() - skipped;
    let degraded = entries.len() - completed;
    notes.push(format!(
        "GitNexus impact: attempted={attempted} completed={completed} degraded={degraded}"
    ));
    if let Some((_, reason)) = stopped {
        notes.push(if reason == "session output limit" {
            "GitNexus impact: session output limit exceeded".into()
        } else {
            format!("GitNexus impact: session stopped ({reason})")
        });
    }
    if skipped > 0 {
        let reason = stopped.map_or_else(
            || {
                measurements.analysis_failed(AnalysisFailure::Timeout);
                "session deadline"
            },
            |(_, reason)| reason,
        );
        notes.push(format!("GitNexus impact: skipped={skipped} ({reason})"));
    }
    let status = if discovery.exact && degraded == 0 {
        Status::Ok
    } else {
        Status::Partial
    };
    if status == Status::Partial {
        for entry in &mut entries {
            if entry.fan_in == 0 {
                entry.fan_in = -1;
            }
            if entry.priority == RiskPriority::Low {
                entry.priority = RiskPriority::Medium;
            }
        }
    }
    Ok((
        Analysis {
            discovery_exact: discovery.exact,
            completed: discovery.exact && settled,
            report: RiskReport {
                status,
                summary: format!("{} changed symbols", entries.len()),
                entries,
                notes: Some(notes),
            },
            sites,
        },
        impacts,
        retry_first.or(stopped.map(|(index, _)| index)),
    ))
}

fn lookup_impact(
    session: &mut BoundSession<'_>,
    candidate: &Candidate,
    fan_in: i64,
    measurements: &GraphMeasurements,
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
    let data = match unwrap_result(raw, None) {
        Ok(data) => data,
        Err(error) => {
            if matches!(error, McpError::Malformed) {
                measurements.analysis_failed(AnalysisFailure::InvalidResponse);
            }
            return Ok(SymbolImpact::unknown(candidate));
        }
    };
    Ok(map_impact(
        data.get("impact").unwrap_or(&data),
        candidate,
        fan_in,
    ))
}

/// Resolve a symbol's one-based declaration range by its exact UID.
fn symbol_range(
    session: &mut BoundSession<'_>,
    uid: &str,
    file: &str,
) -> Result<Option<(u64, u64)>, ProviderError> {
    let raw = match session.call("context", json!({"uid": uid, "include_content": false})) {
        Ok(raw) => raw,
        Err(error) if matches!(error.downcast_ref::<McpError>(), Some(McpError::Tool)) => {
            return Ok(None);
        }
        Err(error) => return Err(error),
    };
    Ok(unwrap_result(raw, None).ok().and_then(|data| {
        let symbol = &data["symbol"];
        (symbol["uid"] == uid && symbol["filePath"] == file)
            .then(|| symbol["startLine"].as_u64().zip(symbol["endLine"].as_u64()))?
            .filter(|&(start, end)| start >= 1 && start <= end && end <= MAX_SAFE_INTEGER)
    }))
}

/// The analyzer's change and impact rows carry identity but no source position.
/// Resolve the declaration and each caller, then quote the call from the
/// graph's own checkout, which the session validates before and after this work.
fn locate_callers(
    session: &mut BoundSession<'_>,
    candidate: &Candidate,
    impact: &mut SymbolImpact,
) -> Result<(), ProviderError> {
    // Leave `placed` unset at the deadline, so a later session can resume here.
    let expired = |session: &BoundSession<'_>| session.remaining() < Duration::from_millis(250);
    if impact.line.is_none()
        && let Some(uid) = &candidate.uid
    {
        if expired(session) {
            return Ok(());
        }
        impact.line = symbol_range(session, uid, &candidate.file)?.map(|(start, _)| start);
    }
    // One missing site sends the whole request to Git, so stop at the first.
    if impact.line.is_some() && impact.unlocated.len() <= MAX_LOCATED_CALLERS {
        while let Some(node) = impact.unlocated.first().cloned() {
            if expired(session) {
                return Ok(());
            }
            let range = if node.whole_file {
                Some((1, u64::MAX))
            } else {
                symbol_range(session, &node.uid, &node.file)?
            };
            impact.unlocated.remove(0);
            let Some(site) = range.and_then(|range| {
                let source = session.source(&node.file)?;
                let line = call_line(
                    &source,
                    &candidate.name,
                    range,
                    node.whole_file,
                    candidate.kind == "Method",
                )?;
                // A long neighbouring line must not crowd out the call.
                let text = [8, 2, 0]
                    .into_iter()
                    .map(|radius| source_excerpt(&source, line, radius))
                    .find(|text| text.len() <= MAX_SITE_BYTES)?;
                Some(CallerSite {
                    export_name: candidate.name.clone(),
                    file: node.file,
                    line,
                    text,
                })
            }) else {
                break;
            };
            impact.callers.push(site);
        }
    }
    impact.located = i64::try_from(impact.callers.len()) == Ok(impact.entry.fan_in);
    impact.placed = true;
    Ok(())
}

/// Find where a caller uses `name`, preferring a call to another mention. An
/// aliased call has no such line, so the caller's evidence comes from Git.
fn call_line(
    source: &str,
    name: &str,
    (start, end): (u64, u64),
    calls_only: bool,
    method: bool,
) -> Option<u64> {
    let word = |c: char| c.is_alphanumeric() || matches!(c, '_' | '$');
    let start_offset = source
        .split_inclusive('\n')
        .take((start - 1) as usize)
        .map(str::len)
        .sum::<usize>();
    let comment_open = |text: &str, previous| {
        let open = text.rfind("/*");
        let close = text.rfind("*/");
        if open.is_none() && close.is_none() {
            previous
        } else {
            open > close
        }
    };
    let trailing_dot = |text: &str, previous| {
        let text = text.trim_end();
        if text.is_empty() {
            previous
        } else {
            text.ends_with('.')
        }
    };
    let mut open_comment = false;
    let mut after_dot = false;
    let mut mention = None;
    for (number, line) in (start..=end).zip(source[start_offset..].lines()) {
        for (at, _) in line.match_indices(name) {
            let (before, rest) = (&line[..at], &line[at + name.len()..]);
            if before.ends_with(word)
                || rest.starts_with(word)
                || !in_code(before)
                || (!method && trailing_dot(before, after_dot))
                || comment_open(before, open_comment)
            {
                continue;
            }
            if rest.trim_start().starts_with('(') {
                return Some(number);
            }
            mention.get_or_insert(number);
        }
        open_comment = comment_open(line, open_comment);
        after_dot = trailing_dot(line, after_dot);
    }
    mention.filter(|_| !calls_only)
}

/// Reject text inside a comment or string on the same line. This is not a
/// parser: a use it wrongly rejects only means that Git supplies the evidence.
fn in_code(before: &str) -> bool {
    !before.trim_start().starts_with(['#', '*'])
        && !["//", "/*", "# "].iter().any(|mark| before.contains(mark))
        && ['"', '\'', '`']
            .iter()
            .all(|&quote| before.matches(quote).count() % 2 == 0)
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
    let mut locations = BTreeSet::new();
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
        } else {
            locations.extend(location);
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
        } else if let Some((uid, file)) = id
            .zip(
                row["filePath"]
                    .as_str()
                    .filter(|path| safe_source_path(path)),
            )
            .filter(|_| row.get("excerpt").is_none())
        {
            impact.unlocated.push(CallerNode {
                uid: uid.into(),
                file: file.into(),
                whole_file: row["type"] == "File",
            });
        }
    }
    // Different sites can share one UID, and UID-less sites can overlap the
    // UID set. Count only UID-less locations and never add the two sets.
    let identified = ids.len().max(locations.len());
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
    let whole = data["epistemic"] == "exact"
        && ["partial", "truncated"]
            .into_iter()
            .all(|flag| data.get(flag).is_none_or(|v| v == false))
        && flows_exact;
    let exact = whole
        && matches!(risk, "LOW" | "MEDIUM" | "HIGH" | "CRITICAL")
        && direct == generation
        && direct == Some(identified as u64)
        && rows.is_some_and(|rows| rows.len() == identified);
    // The analyzer reports an unreferenced symbol as UNKNOWN, not as zero.
    impact.no_callers = whole
        && data["risk"] == "UNKNOWN"
        && direct == Some(0)
        && [("byDepthCounts", json!(0)), ("byDepth", json!([]))]
            .into_iter()
            .all(|(key, none)| match data.get(key) {
                None => true,
                Some(Value::Object(depths)) => depths.get("1").is_none_or(|value| *value == none),
                Some(_) => false,
            });
    if exact {
        impact.entry.fan_in = identified as i64;
        impact.located = impact.callers.len() == identified;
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

#[cfg(test)]
mod tests {
    use super::*;

    fn candidate() -> Candidate {
        Candidate {
            file: "api.ts".into(),
            name: "target".into(),
            kind: "Function".into(),
            uid: Some("Function:api.ts:target".into()),
            line: Some(1),
        }
    }

    // Replies as GitNexus 1.6.12 sends them: no caller line or excerpt.
    fn reply(callers: &[&str], risk: &str) -> Value {
        let rows: Vec<_> = callers
            .iter()
            .map(|name| {
                json!({"depth":1,"id":format!("Function:caller.ts:{name}"),"name":name,"type":"Function",
                    "filePath":"caller.ts","relationType":"CALLS","confidence":0.9,"processes":[]})
            })
            .collect();
        let (counts, depths) = if rows.is_empty() {
            (json!({}), json!({}))
        } else {
            (json!({"1":rows.len()}), json!({"1":rows}))
        };
        json!({"target":{"id":"Function:api.ts:target","name":"target","type":"Function","filePath":"api.ts"},
            "risk":risk,"epistemic":"exact","summary":{"direct":callers.len()},
            "byDepthCounts":counts,"affected_processes":[],"byDepth":depths})
    }

    #[test]
    fn gitnexus_impact_counts_callers_without_source_positions() {
        let impact = map_impact(&reply(&["one", "two"], "LOW"), &candidate(), 5);
        assert_eq!(impact.entry.fan_in, 2);
        assert!(impact.is_complete() && !impact.located);
        assert_eq!(impact.unlocated.len(), 2);
        assert!(impact.callers.is_empty());
    }

    #[test]
    fn gitnexus_impact_without_callers_is_settled_but_unknown() {
        let unknown = map_impact(&reply(&[], "UNKNOWN"), &candidate(), 5);
        assert_eq!(unknown.entry.fan_in, -1);
        assert_ne!(unknown.entry.priority, RiskPriority::Low);
        assert!(unknown.is_settled() && !unknown.is_complete());
        // Degraded or malformed replies must be asked again.
        for (key, value) in [
            ("partial", json!(true)),
            ("epistemic", json!("lower-bound")),
            ("risk", json!(null)),
            ("byDepth", json!({"1":"none"})),
            ("byDepth", json!([])),
            ("byDepthCounts", json!(null)),
            ("byDepthCounts", json!({"1":"0"})),
        ] {
            let mut degraded = reply(&[], "UNKNOWN");
            degraded[key] = value;
            assert!(
                !map_impact(&degraded, &candidate(), 5).is_settled(),
                "{key}"
            );
        }
    }

    #[test]
    fn gitnexus_call_line_prefers_calls_inside_the_caller() {
        let source = "import { target } from './api';\ntargeted();\nfunction a() {\n  return target;\n}\nfunction b() {\n  target ();\n}\n";
        let find =
            |source, range, calls_only| call_line(source, "target", range, calls_only, false);
        assert_eq!(find(source, (1, u64::MAX), true), Some(7));
        assert_eq!(find(source, (3, 5), false), Some(4));
        assert_eq!(find(source, (3, 5), true), None);
        assert_eq!(find(source, (2, 2), false), None);
        assert_eq!(find(source, (90, 95), false), None);
        // A comment or string is not a call, even when it looks like one.
        let quoted = "// target()\n * target()\n# target()\nx = 1 # target()\nlog(\"target()\");\nlog(\"a\", target());\n";
        assert_eq!(find(quoted, (1, 5), false), None);
        assert_eq!(find(quoted, (1, 6), false), Some(6));

        let aliased = "import { target as invoke } from './api';\nfunction caller() { logger.target(); return invoke(); }\n";
        assert_eq!(find(aliased, (2, 2), false), None);
        assert_eq!(find(aliased, (2, 2), true), None);
        assert_eq!(call_line(aliased, "target", (2, 2), true, true), Some(2));
        assert_eq!(find("let fn = logger. target;", (1, 1), false), None);
        assert_eq!(find("logger.\n  target();", (1, 2), true), None);
        assert_eq!(find("api::target();", (1, 1), true), Some(1));

        let commented = "function caller() {\n /*\n target();\n */\n return target();\n}\n";
        assert_eq!(find(commented, (1, 4), false), None);
        assert_eq!(find(commented, (1, 6), true), Some(5));
        assert_eq!(find("/*\n target\n */", (1, 3), false), None);
        assert_eq!(find("target();\ntarget();", (1, 2), true), Some(1));
    }

    #[test]
    fn gitnexus_discovery_with_a_malformed_flag_is_not_exact() {
        let selected = BTreeSet::from(["api.ts"]);
        let mut result = json!({"changed_symbols":[{"id":"Function:api.ts:target","name":"target",
            "type":"Function","filePath":"api.ts","change_type":"touched"}]});
        assert!(discover(&result, &selected).unwrap().exact);
        for flag in ["partial", "truncated"] {
            result[flag] = json!("true");
            assert!(!discover(&result, &selected).unwrap().exact, "{flag}");
            result[flag] = json!(false);
            assert!(discover(&result, &selected).unwrap().exact, "{flag}");
        }
    }
}
