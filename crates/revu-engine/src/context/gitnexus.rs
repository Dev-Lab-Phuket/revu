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
        git::callers::{CallerEvidence, EvidenceLimits, EvidenceRequest},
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
    // One comparison-wide result per run-scoped provider. Chunk limits are
    // applied to a copy, so a small chunk cannot narrow later requests.
    analysis: Mutex<Option<(ReviewInput, Analysis)>>,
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
        // another caller's session. Never retain an unsuccessful analysis.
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
        if let Some((cached_input, analysis)) = cache.as_ref()
            && cached_input == input
        {
            // Recheck snapshot provenance without opening a new MCP session.
            binding.validate_cached(Some(&cancel))?;
            check(Some(&cancel))?;
            return Ok(analysis.clone());
        }
        *cache = None;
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
        let analysis =
            binding.with_session(RISK_TIMEOUT, RISK_OUTPUT, Some(&cancel), |session| {
                let result = unwrap_result(session.call("detect_changes", json!({}))?, None)?;
                let mut discovery = discover(&result, &selected)?;
                if !missing.is_empty() {
                    discovery.exact = false;
                    discovery.notes.push(format!(
                        "GitNexus ingestion incomplete/unknown: {}",
                        listed(missing.into_iter())
                    ));
                }
                enrich(session, discovery, self.escalate_fan_in)
            })?;
        check(Some(&cancel))?;
        if analysis.completed {
            *cache = Some((input.clone(), analysis.clone()));
        }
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
        // Candidates elsewhere in the comparison cannot cover this chunk.
        analysis
            .sites
            .retain(|(candidate, _, _)| request.files.contains(&candidate.file));
        if analysis.sites.is_empty() {
            return self.local.caller_evidence(EvidenceRequest {
                risk_report: None,
                ..request
            });
        }
        // Scope located graph candidates to the requested declarations. A
        // same-name unlocated candidate is ambiguous, so retain it and let the
        // coverage gate reject it. Do not fall back to lexical evidence simply
        // because the graph found a different declaration in this file.
        let graph_files: BTreeSet<_> = analysis
            .sites
            .iter()
            .map(|(candidate, _, _)| candidate.file.clone())
            .collect();
        if request.chunk.is_some() && request.symbols_complete {
            analysis.sites.retain(|(candidate, _, _)| {
                request.symbols.iter().any(|symbol| {
                    symbol.file == candidate.file
                        && symbol.symbol == candidate.name
                        && candidate.line.is_none_or(|line| symbol.line == line)
                })
            });
        }
        let uncovered_files: Vec<_> = request
            .files
            .iter()
            .filter(|file| !graph_files.contains(*file))
            .cloned()
            .collect();
        let mut sites = Vec::new();
        let mut bytes = 0;
        let coverage_complete = analysis.report.status == Status::Ok
            && request.symbols_complete
            && (request.chunk.is_none() || !request.symbols.is_empty())
            && uncovered_files.is_empty();
        let mut symbols = Vec::new();
        let mut omitted_symbols = 0;
        // The graph may have multiple declarations with the same name, or
        // different UIDs at the same location. Only a unique located match
        // can account for an explicit declaration request.
        let mut locations = BTreeMap::new();
        for (candidate, _, _) in &analysis.sites {
            if let Some(line) = candidate.line {
                *locations
                    .entry((candidate.file.clone(), candidate.name.clone(), line))
                    .or_insert(0usize) += 1;
            }
        }
        for (candidate, rows, callers_complete) in analysis.sites {
            check(request.cancelled)?;
            let located = candidate.line.is_some_and(|line| {
                locations.get(&(candidate.file.clone(), candidate.name.clone(), line)) == Some(&1)
            });
            if symbols.len() >= request.limits.max_symbols {
                omitted_symbols += 1;
                continue;
            }
            let mut symbol = PackCallerSymbol {
                file: candidate.file,
                symbol: candidate.name,
                declaration_line: candidate.line.unwrap_or(0),
                sites: vec![],
                truncated: !coverage_complete
                    || !located
                    || !callers_complete
                    || rows.len() > request.limits.max_sites_per_symbol,
                missing: true,
                note: None,
            };
            for row in rows.into_iter().take(request.limits.max_sites_per_symbol) {
                if row.text.len() > request.limits.max_bytes.saturating_sub(bytes) {
                    symbol.truncated = true;
                    break;
                }
                bytes += row.text.len();
                symbol.sites.push(PackCallerSite {
                    file: row.file.clone(),
                    line: row.line,
                    excerpt: row.text.clone(),
                });
                sites.push(row);
            }
            symbol.missing = symbol.sites.is_empty();
            symbols.push(symbol);
        }
        // In mixed chunks use Git for files with no graph candidates, sharing
        // the remaining limits and keeping the combined coverage partial.
        if !uncovered_files.is_empty() {
            let fallback = self.local.caller_evidence(EvidenceRequest {
                files: &uncovered_files,
                risk_report: None,
                limits: EvidenceLimits {
                    max_symbols: request.limits.max_symbols.saturating_sub(symbols.len()),
                    max_bytes: request.limits.max_bytes.saturating_sub(bytes),
                    ..request.limits
                },
                ..request
            })?;
            omitted_symbols += fallback.omitted_symbols;
            symbols.extend(fallback.symbols.into_iter().map(|mut row| {
                row.truncated = true;
                row
            }));
            sites.extend(fallback.sites);
        }
        let mut seen = BTreeSet::new();
        for requested in request.symbols.iter().filter(|symbol| {
            request.files.contains(&symbol.file) && !uncovered_files.contains(&symbol.file)
        }) {
            check(request.cancelled)?;
            let key = (
                requested.file.clone(),
                requested.symbol.clone(),
                requested.line,
            );
            if !locations.contains_key(&key) && seen.insert(key) {
                if symbols.len() >= request.limits.max_symbols {
                    omitted_symbols += 1;
                    continue;
                }
                symbols.push(PackCallerSymbol {
                    file: requested.file.clone(),
                    symbol: requested.symbol.clone(),
                    declaration_line: requested.line,
                    sites: vec![],
                    truncated: true,
                    missing: true,
                    note: Some("GitNexus locations unavailable".into()),
                });
            }
        }
        check(request.cancelled)?;
        Ok(CallerEvidence {
            status: if omitted_symbols > 0 || symbols.iter().any(|row| row.missing || row.truncated)
            {
                CallerStatus::Partial
            } else if symbols.is_empty() {
                CallerStatus::Unavailable
            } else {
                CallerStatus::Ok
            },
            sites,
            symbols,
            omitted_symbols,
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

#[derive(Clone)]
struct Analysis {
    report: RiskReport,
    sites: Vec<(Candidate, Vec<CallerSite>, bool)>,
    completed: bool,
}
struct Discovery {
    candidates: Vec<Candidate>,
    exact: bool,
    notes: Vec<String>,
}
#[derive(Clone)]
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

fn enrich(
    session: &mut BoundSession<'_>,
    discovery: Discovery,
    fan_in: i64,
) -> Result<Analysis, ProviderError> {
    let Discovery {
        candidates,
        exact,
        mut notes,
    } = discovery;
    let (mut attempted, mut completed, mut skipped) = (0, 0, 0);
    let mut failed = false;
    let mut entries = Vec::new();
    let mut sites = Vec::new();
    for candidate in candidates {
        let mut entry = RiskEntry {
            file: candidate.file.clone(),
            symbol: candidate.name.clone(),
            fan_in: -1,
            flows: vec![],
            has_test: HasTest::Unknown,
            priority: RiskPriority::Medium,
        };
        let mut callers = Vec::new();
        let mut callers_complete = false;
        if session.remaining() >= Duration::from_millis(250) {
            attempted += 1;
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
                Ok(raw) => Some(raw),
                Err(error) if matches!(error.downcast_ref::<McpError>(), Some(McpError::Tool)) => {
                    None
                }
                Err(error) => return Err(error),
            };
            if let Some(raw) = raw
                && let Ok(data) = unwrap_result(raw, None)
            {
                let data = data.get("impact").unwrap_or(&data);
                let impact = map_impact(data, &candidate, &mut entry, fan_in);
                failed |= impact.is_none();
                if let Some((direct, true)) = impact {
                    completed += 1;
                    let rows = data["byDepth"]["1"].as_array();
                    callers = rows
                        .into_iter()
                        .flatten()
                        .filter_map(|row| {
                            let file = row["filePath"]
                                .as_str()
                                .filter(|path| safe_source_path(path))?;
                            let line = row["line"]
                                .as_u64()
                                .filter(|&line| (1..=MAX_SAFE_INTEGER).contains(&line))?;
                            let text = row["excerpt"].as_str()?;
                            Some(CallerSite {
                                export_name: candidate.name.clone(),
                                file: file.into(),
                                line,
                                text: text.into(),
                            })
                        })
                        .collect();
                    callers_complete = rows.is_some_and(|rows| rows.len() == callers.len())
                        && direct == callers.len() as u64;
                }
            } else {
                failed = true;
            }
        } else {
            skipped += 1;
        }
        entries.push(entry);
        sites.push((candidate, callers, callers_complete));
    }
    let degraded = entries.len() - completed;
    notes.push(format!(
        "GitNexus impact: attempted={attempted} completed={completed} degraded={degraded}"
    ));
    if skipped > 0 {
        notes.push(format!(
            "GitNexus impact: skipped={skipped} (session deadline)"
        ));
    }
    let status = if exact && degraded == 0 {
        Status::Ok
    } else {
        Status::Partial
    };
    Ok(Analysis {
        report: RiskReport {
            status,
            summary: format!("{} changed symbols", entries.len()),
            entries,
            notes: Some(notes),
        },
        sites,
        completed: !failed && skipped == 0,
    })
}

fn map_impact(
    data: &Value,
    candidate: &Candidate,
    entry: &mut RiskEntry,
    threshold: i64,
) -> Option<(u64, bool)> {
    let target = &data["target"];
    let matching = if let Some(uid) = &candidate.uid {
        target["id"] == uid.as_str()
    } else {
        target["name"] == candidate.name
            && target["filePath"] == candidate.file
            && target["type"] == candidate.kind
    };
    if !matching {
        return None;
    }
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
                entry.flows.push(label.into());
            }
            true
        })
    });
    let complete = data["epistemic"] == "exact"
        && data["partial"] != true
        && data["truncated"] != true
        && risk != "UNKNOWN"
        && direct.is_some()
        && direct == generation
        && flows_exact;
    if complete {
        entry.fan_in = direct.unwrap_or_default() as i64;
        entry.priority = if matches!(risk, "HIGH" | "CRITICAL")
            || entry.fan_in >= threshold
            || entry.flows.len() >= 3
        {
            RiskPriority::High
        } else if risk == "LOW" {
            RiskPriority::Low
        } else {
            RiskPriority::Medium
        };
    }
    Some((direct.unwrap_or_default(), complete))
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
