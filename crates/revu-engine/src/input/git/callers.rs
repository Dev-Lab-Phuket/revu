//! Bounded caller discovery from the pinned reviewed tree and optional context evidence.

use super::local::PreparedInput;
use super::{Git, GitError, GitOptions, bounded, check_cancelled, tree_fields};
use crate::diff::parse::safe_source_path;
use crate::input::chunk::{
    CallerContext, CallerSite, CallerStatus, ChunkWork, ReviewChunk, js_cmp, locale_cmp,
};
use crate::input::reviewed_source::{REVIEWED_SOURCE_BYTES, TREE_LIST_BYTES};
use revu_core::input::ReviewInput;
use std::collections::{BTreeMap, BTreeSet};
use std::time::Duration;

const SEARCH_TIMEOUT: Duration = Duration::from_secs(10);
const TOTAL_LIMIT: usize = 40;
const PER_EXPORT_PER_FILE: usize = 10;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CallerSymbol {
    pub file: String,
    pub symbol: String,
    pub line: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct EvidenceLimits {
    pub max_symbols: usize,
    pub max_sites_per_symbol: usize,
    pub max_bytes: usize,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CallerEvidence {
    pub status: CallerStatus,
    pub sites: Vec<CallerSite>,
    /// Per-symbol coverage is required for prompt evidence and budget reduction.
    pub symbols: Vec<crate::input::pack::PackCallerSymbol>,
    pub omitted_symbols: usize,
}

impl CallerEvidence {
    /// Bound the actual pretty-printed prompt block, not just the raw excerpts.
    /// Remove tail sites before whole records, preserving deterministic ordering.
    pub(crate) fn bound(mut self, limits: EvidenceLimits) -> Self {
        use crate::input::pack::{PackCallerEvidence, render_callers};
        use revu_core::types::Status;
        let mut pack = PackCallerEvidence {
            status: match self.status {
                CallerStatus::Ok => Status::Ok,
                CallerStatus::Partial => Status::Partial,
                CallerStatus::Unavailable => Status::Unavailable,
            },
            symbols: std::mem::take(&mut self.symbols),
            omitted_symbols: self.omitted_symbols,
        };
        while render_callers(Some(&pack)).len() > limits.max_bytes {
            let Some(last) = pack.symbols.last_mut() else {
                break;
            };
            pack.status = Status::Partial;
            if last.sites.pop().is_some() {
                last.truncated = true;
                last.missing |= last.sites.is_empty();
            } else {
                pack.symbols.pop();
                pack.omitted_symbols += 1;
            }
        }
        self.symbols = pack.symbols;
        self.omitted_symbols = pack.omitted_symbols;
        self.status = if pack.status == Status::Partial || self.omitted_symbols > 0 {
            CallerStatus::Partial
        } else {
            self.status
        };
        self.sites = self
            .symbols
            .iter()
            .flat_map(|symbol| {
                symbol.sites.iter().map(|site| CallerSite {
                    export_name: symbol.symbol.clone(),
                    file: site.file.clone(),
                    line: site.line,
                    text: site.excerpt.clone(),
                })
            })
            .collect();
        self
    }
}

pub type CallerLookup<'a> = dyn Fn(EvidenceRequest<'_>) -> Result<CallerEvidence, GitError> + 'a;
pub struct EvidenceRequest<'a> {
    pub input: &'a ReviewInput,
    pub files: &'a [String],
    pub symbols: &'a [CallerSymbol],
    pub symbols_complete: bool,
    pub limits: EvidenceLimits,
    pub cancelled: Option<&'a dyn Fn() -> bool>,
    /// Risk evidence for exactly `input`, if already collected by this provider.
    pub risk_report: Option<&'a revu_core::types::RiskReport>,
}

/// Inline evidence stays in file-level work; optional provider evidence is returned
/// alongside the chunks because non-file-level chunks can have provider evidence too.
pub fn enrich_caller_context(
    git: &Git,
    prepared: &PreparedInput,
    chunks: &mut [ReviewChunk],
    options: GitOptions<'_>,
    provider: Option<&CallerLookup<'_>>,
) -> Result<Vec<Option<CallerEvidence>>, GitError> {
    enrich_caller_context_for_input(
        git,
        &prepared.input,
        &prepared.reviewed_tree,
        chunks,
        options,
        provider,
    )
}

pub(crate) fn enrich_caller_context_for_input(
    git: &Git,
    input: &ReviewInput,
    reviewed_tree: &str,
    chunks: &mut [ReviewChunk],
    options: GitOptions<'_>,
    provider: Option<&CallerLookup<'_>>,
) -> Result<Vec<Option<CallerEvidence>>, GitError> {
    if let Some(provider) = provider {
        return provider_evidence(input, chunks, options, provider);
    }
    let cwd = std::path::Path::new(&input.cwd);
    if !chunks
        .iter()
        .any(|chunk| matches!(chunk.work, ChunkWork::FileLevel { .. }))
    {
        return Ok(vec![None; chunks.len()]);
    }
    check_cancelled(options.cancelled)?;
    let list = match git.text(
        cwd,
        &["ls-tree", "-r", "-z", reviewed_tree],
        GitOptions {
            timeout: Some(
                options
                    .timeout
                    .unwrap_or(SEARCH_TIMEOUT)
                    .min(SEARCH_TIMEOUT),
            ),
            stdout_limit: Some(
                options
                    .stdout_limit
                    .unwrap_or(TREE_LIST_BYTES)
                    .min(TREE_LIST_BYTES),
            ),
            ..options
        },
    ) {
        Ok(Some(list)) => list,
        Err(error) if error.is_cancelled() => return Err(error),
        _ => {
            for chunk in chunks.iter_mut() {
                if let ChunkWork::FileLevel { callers, .. } = &mut chunk.work {
                    *callers = CallerContext {
                        status: CallerStatus::Unavailable,
                        callers: vec![],
                    };
                }
            }
            return Ok(vec![None; chunks.len()]);
        }
    };
    let mut paths: Vec<_> = list
        .split('\0')
        .filter_map(|row| {
            let (mode, kind, oid, path) = tree_fields(row)?;
            let oid = (matches!(mode, "100644" | "100755") && kind == "blob").then_some(oid);
            safe_source_path(path).then_some((path, oid))
        })
        .collect();
    paths.sort_by(|a, b| js_cmp(a.0, b.0));
    let mut cached = BTreeMap::<&str, Option<String>>::new();
    for chunk in chunks.iter_mut() {
        let ChunkWork::FileLevel {
            file,
            exports,
            callers,
            ..
        } = &mut chunk.work
        else {
            continue;
        };
        let mut partial = false;
        let mut all = Vec::new();
        'files: for &(path, oid) in &paths {
            if path == file {
                continue;
            }
            check_cancelled(options.cancelled)?;
            if !cached.contains_key(path) {
                let source = match oid {
                    Some(oid) => read_source(git, cwd, oid, options)?,
                    None => None,
                };
                cached.insert(path, source);
            }
            let Some(source) = &cached[path] else {
                partial = true;
                continue;
            };
            for item in exports.iter() {
                let mut found = 0;
                for (offset, raw) in source.split_inclusive('\n').enumerate() {
                    let line = raw
                        .strip_suffix('\n')
                        .map(|line| line.strip_suffix('\r').unwrap_or(line))
                        .unwrap_or(raw);
                    if !contains_identifier(line, &item.name) {
                        continue;
                    }
                    if found == PER_EXPORT_PER_FILE {
                        partial = true;
                        break;
                    }
                    found += 1;
                    all.push(CallerSite {
                        export_name: item.name.clone(),
                        file: path.into(),
                        line: offset as u64 + 1,
                        text: bounded(&format!("candidate: {line}")),
                    });
                }
                if all.len() > TOTAL_LIMIT {
                    partial = true;
                    break 'files;
                }
            }
        }
        let mut seen = BTreeSet::new();
        all.retain(|site| {
            seen.insert((
                site.export_name.clone(),
                site.file.clone(),
                site.line,
                site.text.clone(),
            ))
        });
        all.sort_by(|a, b| {
            locale_cmp(&a.export_name, &b.export_name)
                .then_with(|| locale_cmp(&a.file, &b.file))
                .then(a.line.cmp(&b.line))
                .then_with(|| locale_cmp(&a.text, &b.text))
        });
        all.truncate(TOTAL_LIMIT);
        *callers = CallerContext {
            status: if partial {
                CallerStatus::Partial
            } else {
                CallerStatus::Ok
            },
            callers: all,
        };
    }
    check_cancelled(options.cancelled)?;
    Ok(vec![None; chunks.len()])
}

fn read_source(
    git: &Git,
    cwd: &std::path::Path,
    oid: &str,
    options: GitOptions<'_>,
) -> Result<Option<String>, GitError> {
    match git.bytes(
        cwd,
        &["cat-file", "blob", oid],
        GitOptions {
            stdout_limit: Some(
                options
                    .stdout_limit
                    .unwrap_or(REVIEWED_SOURCE_BYTES)
                    .min(REVIEWED_SOURCE_BYTES),
            ),
            ..options
        },
    ) {
        Ok(Some(bytes)) if !bytes.contains(&0) => {
            Ok(Some(String::from_utf8_lossy(&bytes).into_owned()))
        }
        Err(error) if error.is_cancelled() => Err(error),
        _ => Ok(None),
    }
}

fn contains_identifier(line: &str, symbol: &str) -> bool {
    fn identifier(byte: u8) -> bool {
        byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'$')
    }
    !symbol.is_empty()
        && line.match_indices(symbol).any(|(index, _)| {
            let bytes = line.as_bytes();
            !index
                .checked_sub(1)
                .and_then(|i| bytes.get(i))
                .copied()
                .is_some_and(identifier)
                && !bytes
                    .get(index + symbol.len())
                    .copied()
                    .is_some_and(identifier)
        })
}

fn provider_evidence(
    input: &ReviewInput,
    chunks: &mut [ReviewChunk],
    options: GitOptions<'_>,
    provider: &CallerLookup<'_>,
) -> Result<Vec<Option<CallerEvidence>>, GitError> {
    let mut evidence = Vec::with_capacity(chunks.len());
    for index in 0..chunks.len() {
        check_cancelled(options.cancelled)?;
        let (symbols, symbols_complete) = declaration_symbols(chunks, &chunks[index]);
        let chunk = &mut chunks[index];
        let result = provider(EvidenceRequest {
            input,
            risk_report: None,
            files: &chunk.chunk.wire.files,
            symbols: &symbols,
            symbols_complete,
            limits: EvidenceLimits {
                max_symbols: 12,
                max_sites_per_symbol: 3,
                max_bytes: 24 * 1024,
            },
            cancelled: options.cancelled,
        });
        check_cancelled(options.cancelled)?;
        let result = match result {
            Ok(result) => {
                if let ChunkWork::FileLevel {
                    exports, callers, ..
                } = &mut chunk.work
                {
                    *callers = CallerContext {
                        status: result.status,
                        callers: result
                            .sites
                            .iter()
                            .filter(|site| exports.iter().any(|item| item.name == site.export_name))
                            .take(TOTAL_LIMIT)
                            .cloned()
                            .map(|mut site| {
                                site.text = bounded(&site.text);
                                site
                            })
                            .collect(),
                    };
                }
                result
            }
            Err(GitError::Cancelled) => return Err(GitError::Cancelled),
            Err(_) => CallerEvidence {
                status: CallerStatus::Unavailable,
                sites: vec![],
                symbols: vec![],
                omitted_symbols: 0,
            },
        };
        evidence.push(Some(result));
    }
    Ok(evidence)
}

fn declaration_symbols(chunks: &[ReviewChunk], target: &ReviewChunk) -> (Vec<CallerSymbol>, bool) {
    let ChunkWork::FileLevel { file, .. } = &target.work else {
        return (vec![], true);
    };
    let mut symbols = BTreeMap::new();
    for chunk in chunks {
        let ChunkWork::Body {
            file: body_file,
            declarations,
            owned_added,
            ..
        } = &chunk.work
        else {
            continue;
        };
        if body_file != file {
            continue;
        }
        for item in declarations {
            let decl = &item.declaration;
            let (start, end) = (decl.start as u64, decl.end as u64);
            if decl.exported
                && owned_added
                    .iter()
                    .any(|range| range.start <= end && start <= range.end)
            {
                symbols.insert(
                    decl.name.clone(),
                    (start, owned_added.iter().any(|range| range.contains(start))),
                );
            }
        }
    }
    let complete = symbols.values().all(|(_, is_added)| *is_added);
    let mut symbols: Vec<_> = symbols
        .into_iter()
        .map(|(symbol, (line, _))| CallerSymbol {
            file: file.clone(),
            symbol,
            line,
        })
        .collect();
    symbols.sort_by(|a, b| locale_cmp(&a.symbol, &b.symbol));
    (symbols, complete)
}
