//! Bounded caller discovery from the pinned reviewed tree and optional context evidence.

use super::local::PreparedInput;
use super::{Git, GitError, GitOptions, bounded, check_cancelled, tree_fields};
use crate::diff::parse::safe_source_path;
use crate::input::chunk::{
    CallerContext, CallerSite, CallerStatus, ChunkWork, DiffRowKind, ReviewChunk, hunk_rows,
    js_cmp, locale_cmp,
};
use crate::input::producer_consumer::Lexer;
use crate::input::reviewed_source::{
    BaseTreeReader, REVIEWED_SOURCE_BYTES, ReviewedSource, TREE_LIST_BYTES, read_reviewed_source,
};
use revu_core::input::{
    ReviewInput,
    declarations::{DeclarationKind, DeclarationParse, parse_declarations},
};
use std::{
    collections::{BTreeMap, BTreeSet},
    sync::LazyLock,
    time::Duration,
};

pub(crate) static EXPORT: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(
        r"^\+\s*export\s+(?:async\s+)?(function|class|const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)",
    )
    .unwrap()
});

const SEARCH_TIMEOUT: Duration = Duration::from_secs(10);
const TOTAL_LIMIT: usize = 40;
const PER_EXPORT_PER_FILE: usize = 10;

#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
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
    /// Set only for complete, identity-verified GitNexus graph evidence.
    pub graph_verified: bool,
    /// Present only for a host-derived chunk inventory, not provider discovery.
    pub inventory: Option<DeclarationInventory>,
    pub suppressed: bool,
}

impl CallerEvidence {
    pub fn into_pack(self) -> crate::input::pack::PackCallerEvidence {
        crate::input::pack::PackCallerEvidence {
            status: match self.status {
                CallerStatus::Ok => revu_core::types::Status::Ok,
                CallerStatus::Partial => revu_core::types::Status::Partial,
                CallerStatus::Unavailable => revu_core::types::Status::Unavailable,
            },
            sites: if self.symbols.is_empty() {
                self.sites
            } else {
                Vec::new()
            },
            symbols: self.symbols,
            omitted_symbols: self.omitted_symbols,
            graph_verified: self.graph_verified,
            inventory: self.inventory,
            suppressed: self.suppressed,
        }
    }

    /// Bound the actual pretty-printed prompt block, not just the raw excerpts.
    /// Reserve metadata first, then keep sites in order when their rendered bytes fit.
    pub(crate) fn bound(mut self, limits: EvidenceLimits) -> Self {
        use crate::input::pack::caller_prompt_bytes;
        use revu_core::types::Status;
        let sites_only = self.symbols.is_empty() && !self.sites.is_empty();
        let mut pack = Self {
            symbols: std::mem::take(&mut self.symbols),
            sites: std::mem::take(&mut self.sites),
            inventory: None,
            ..self
        }
        .into_pack();
        if sites_only {
            pack.status = Status::Partial;
            pack.graph_verified = false;
            let mut counts = BTreeMap::new();
            for site in std::mem::take(&mut pack.sites) {
                if site.text.len() > limits.max_bytes {
                    continue;
                }
                let count = counts.entry(site.export_name.clone()).or_insert(0);
                if *count >= limits.max_sites_per_symbol || pack.sites.len() >= TOTAL_LIMIT {
                    continue;
                }
                pack.sites.push(site);
                if caller_prompt_bytes(&pack) > limits.max_bytes {
                    pack.sites.pop();
                } else {
                    *count += 1;
                }
            }
        }
        if pack
            .symbols
            .iter()
            .any(|row| row.sites.len() > limits.max_sites_per_symbol)
            || caller_prompt_bytes(&pack) > limits.max_bytes
        {
            if !pack.symbols.is_empty() {
                pack.status = Status::Partial;
            }
            let pending: Vec<_> = pack
                .symbols
                .iter_mut()
                .map(|row| {
                    let original = (row.missing, row.truncated, std::mem::take(&mut row.sites));
                    if !original.2.is_empty() {
                        row.missing = true;
                        row.truncated = true;
                    }
                    original
                })
                .collect();
            while caller_prompt_bytes(&pack) > limits.max_bytes {
                if pack.symbols.pop().is_none() {
                    pack.suppressed = true;
                    pack.status = Status::Partial;
                    break;
                }
                pack.omitted_symbols += 1;
            }
            for (index, (missing, truncated, sites)) in
                pending.into_iter().take(pack.symbols.len()).enumerate()
            {
                let total = sites.len();
                for site in sites {
                    let row = &mut pack.symbols[index];
                    if row.sites.len() == limits.max_sites_per_symbol {
                        break;
                    }
                    row.sites.push(site);
                    row.missing = missing;
                    row.truncated = truncated || row.sites.len() != total;
                    if caller_prompt_bytes(&pack) > limits.max_bytes {
                        let row = &mut pack.symbols[index];
                        row.sites.pop();
                        row.missing = missing || row.sites.is_empty();
                        row.truncated = true;
                    }
                }
            }
        }
        self.symbols = pack.symbols;
        self.graph_verified = pack.graph_verified && pack.status == Status::Ok;
        self.suppressed = pack.suppressed;
        self.omitted_symbols = pack.omitted_symbols;
        self.status = if pack.status == Status::Partial || self.omitted_symbols > 0 {
            CallerStatus::Partial
        } else {
            self.status
        };
        self.sites = if sites_only {
            pack.sites
        } else {
            self.symbols
                .iter()
                .flat_map(|symbol| {
                    symbol.sites.iter().map(|site| CallerSite {
                        export_name: symbol.symbol.clone(),
                        file: site.file.clone(),
                        line: site.line,
                        text: site.excerpt.clone(),
                    })
                })
                .collect()
        };
        self
    }
}

pub type CallerLookup<'a> = dyn Fn(EvidenceRequest<'_>) -> Result<CallerEvidence, GitError> + 'a;
pub struct EvidenceRequest<'a> {
    pub input: &'a ReviewInput,
    pub files: &'a [String],
    pub symbols: &'a [CallerSymbol],
    pub symbols_complete: bool,
    /// Files whose reviewed-source inventory supersedes raw diff and risk hints.
    pub reviewed_symbol_files: &'a [String],
    /// The actual scoped work, when collecting evidence for a review chunk.
    pub chunk: Option<&'a ReviewChunk>,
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

pub fn enrich_caller_context_for_input(
    git: &Git,
    input: &ReviewInput,
    reviewed_tree: &str,
    chunks: &mut [ReviewChunk],
    options: GitOptions<'_>,
    provider: Option<&CallerLookup<'_>>,
) -> Result<Vec<Option<CallerEvidence>>, GitError> {
    let cwd = std::path::Path::new(&input.cwd);
    if let Some(provider) = provider {
        let reader = BaseTreeReader {
            git,
            cwd,
            tree: reviewed_tree,
        };
        return provider_evidence(input, chunks, &reader, options, provider);
    }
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
    reader: &BaseTreeReader<'_>,
    options: GitOptions<'_>,
    provider: &CallerLookup<'_>,
) -> Result<Vec<Option<CallerEvidence>>, GitError> {
    let mut evidence = Vec::with_capacity(chunks.len());
    let mut declarations = BTreeMap::new();
    for index in 0..chunks.len() {
        check_cancelled(options.cancelled)?;
        let mut inventory = declaration_symbols(chunks, &chunks[index]);
        let chunk = &mut chunks[index];
        let reviewed_symbol_files = if matches!(chunk.work, ChunkWork::Ordinary { .. }) {
            validate_ordinary_inventory(
                reader,
                input,
                chunk,
                options,
                &mut declarations,
                &mut inventory,
            )?
        } else {
            Vec::new()
        };
        let limits = EvidenceLimits {
            max_symbols: 12,
            max_sites_per_symbol: 3,
            max_bytes: 24 * 1024,
        };
        let result = provider(EvidenceRequest {
            input,
            risk_report: None,
            files: &chunk.chunk.wire.files,
            symbols: &inventory.symbols,
            symbols_complete: inventory.complete,
            reviewed_symbol_files: &reviewed_symbol_files,
            chunk: Some(chunk),
            limits,
            cancelled: options.cancelled,
        });
        check_cancelled(options.cancelled)?;
        let mut result = match result {
            Ok(mut result) => {
                if let ChunkWork::FileLevel { exports, .. } = &chunk.work
                    && result.symbols.is_empty()
                {
                    result
                        .sites
                        .retain(|site| exports.iter().any(|item| item.name == site.export_name));
                }
                result.bound(limits)
            }
            Err(GitError::Cancelled) => return Err(GitError::Cancelled),
            Err(_) => CallerEvidence {
                status: CallerStatus::Unavailable,
                sites: vec![],
                symbols: vec![],
                omitted_symbols: 0,
                graph_verified: false,
                inventory: None,
                suppressed: false,
            }
            .bound(limits),
        };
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
        check_cancelled(options.cancelled)?;
        result.inventory = Some(inventory);
        evidence.push(Some(result));
    }
    Ok(evidence)
}

struct ReviewedDeclarations {
    // Keep only names and line ranges in the cross-chunk memo, not signatures.
    symbols: Vec<(String, u64, u64)>,
    strict: bool,
}

fn validate_ordinary_inventory(
    reader: &BaseTreeReader<'_>,
    input: &ReviewInput,
    chunk: &ReviewChunk,
    options: GitOptions<'_>,
    cache: &mut BTreeMap<String, Option<ReviewedDeclarations>>,
    inventory: &mut DeclarationInventory,
) -> Result<Vec<String>, GitError> {
    let mut reviewed = Vec::new();
    let mut selected = BTreeSet::new();
    let mut by_file = BTreeMap::<_, BTreeSet<_>>::new();
    for candidate in &inventory.symbols {
        by_file
            .entry(&candidate.file)
            .or_default()
            .insert(candidate);
    }
    for (file, candidates) in by_file {
        check_cancelled(options.cancelled)?;
        if !cache.contains_key(file) {
            cache.insert(
                file.clone(),
                reviewed_declarations(reader, input, file, options)?,
            );
        }
        let Some(source) = &cache[file] else {
            inventory.complete = false;
            selected.extend(candidates.into_iter().cloned());
            continue;
        };
        let added: BTreeSet<_> = chunk
            .input
            .hunks
            .iter()
            .filter(|h| &h.file == file)
            .flat_map(|h| h.added_lines.iter().copied())
            .collect();
        let mut confirmed = 0;
        for (name, start, end) in &source.symbols {
            check_cancelled(options.cancelled)?;
            if added.range(start..=end).next().is_none() {
                continue;
            }
            let symbol = CallerSymbol {
                file: file.clone(),
                symbol: name.clone(),
                line: *start,
            };
            if source.strict && start == end && candidates.contains(&symbol) {
                confirmed += 1;
            } else {
                inventory.complete = false;
            }
            selected.insert(symbol);
        }
        inventory.complete &= confirmed == candidates.len();
        reviewed.push(file.clone());
    }
    inventory.symbols = selected.into_iter().collect();
    Ok(reviewed)
}

/// Read the pinned post-image so declaration-like text on an added line cannot
/// masquerade as a declaration inside a comment or literal.
fn reviewed_declarations(
    reader: &BaseTreeReader<'_>,
    input: &ReviewInput,
    file: &str,
    options: GitOptions<'_>,
) -> Result<Option<ReviewedDeclarations>, GitError> {
    let ReviewedSource::Ok { text } = read_reviewed_source(
        reader,
        file,
        &input.hunks,
        options
            .timeout
            .unwrap_or(SEARCH_TIMEOUT)
            .min(SEARCH_TIMEOUT),
        options.cancelled,
    )?
    else {
        return Ok(None);
    };
    let strict = parse_declarations(file, &text);
    let (parsed, strict) = if matches!(strict, DeclarationParse::Unsupported) && text.contains('`')
    {
        // The strict parser rejects templates. Mask literal contents to recover
        // enclosing declarations for advisory Git search only.
        let mut lexer = Lexer::new(false);
        let mut masked = String::with_capacity(text.len());
        for line in text.split_terminator('\n') {
            check_cancelled(options.cancelled)?;
            masked.push_str(&lexer.mask(line).0.replace('§', "x"));
            masked.push('\n');
        }
        (parse_declarations(file, &masked), false)
    } else {
        (strict, true)
    };
    let declarations = match parsed {
        DeclarationParse::Ok { declarations } => declarations,
        DeclarationParse::NoDeclarations => vec![],
        DeclarationParse::Unsupported => return Ok(None),
    };
    Ok(Some(ReviewedDeclarations {
        symbols: declarations
            .into_iter()
            .filter(|d| d.exported || !strict && d.kind != DeclarationKind::Import)
            .map(|d| (d.name, d.start as u64, d.end as u64))
            .collect(),
        strict,
    }))
}

/// Independent inventory: graph discovery and lexical caller search are not proof
/// that every changed declaration was identified. Only scoped diff ownership is.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DeclarationInventory {
    pub(crate) chunk_id: String,
    pub(crate) scope_digest: String,
    pub(crate) symbols: Vec<CallerSymbol>,
    pub(crate) complete: bool,
}

/// Identify candidate single-line export declarations in ordinary chunks.
/// Their enclosing syntax must also be validated against the reviewed source
/// before this inventory can establish complete coverage.
fn hunk_symbols(input: &ReviewInput, files: &[String]) -> (Vec<CallerSymbol>, bool) {
    let mut symbols = BTreeSet::new();
    let mut complete = !files.is_empty();
    for file in files {
        let mut found = false;
        let mut added = BTreeSet::new();
        for hunk in input.hunks.iter().filter(|h| &h.file == file) {
            let Some(rows) = hunk_rows(hunk) else {
                complete = false;
                continue;
            };
            let mut hunk_added = BTreeSet::new();
            for row in rows {
                if row.kind == DiffRowKind::Context {
                    continue;
                }
                found = true;
                if row.kind != DiffRowKind::Added {
                    complete = false;
                    continue;
                }
                let line = row.new_line;
                if !hunk_added.insert(line) || !added.insert(line) {
                    complete = false;
                }
                let text = format!("+{}", row.text);
                if let Some(m) = EXPORT.captures(&text) {
                    let symbol = &m[2];
                    complete &= matches!(parse_declarations(file, row.text),
                        DeclarationParse::Ok { declarations }
                            if declarations.len() == 1 && declarations[0].exported
                                && declarations[0].name == symbol);
                    complete &= symbols.insert(CallerSymbol {
                        file: file.clone(),
                        symbol: symbol.into(),
                        line,
                    });
                } else {
                    complete = false;
                    if row.text.trim_start().starts_with("export ") {
                        symbols.insert(CallerSymbol {
                            file: file.clone(),
                            symbol: "<unsupported export>".into(),
                            line,
                        });
                    }
                }
            }
            let declared: BTreeSet<_> = hunk.added_lines.iter().copied().collect();
            complete &= declared.len() == hunk.added_lines.len() && declared == hunk_added;
        }
        complete &= found;
    }
    let symbols: Vec<_> = symbols.into_iter().collect();
    (symbols, complete)
}

pub(crate) fn declaration_scope_digest(chunk: &ReviewChunk) -> String {
    // File-level caller context is populated after the inventory is built.
    // Exclude that mutable evidence, but bind to the exact hunks, work and gate.
    let mut work = chunk.work.clone();
    if let ChunkWork::FileLevel { callers, .. } = &mut work {
        *callers = CallerContext {
            status: CallerStatus::Unavailable,
            callers: vec![],
        };
    }
    super::super::chunk::sha256(
        serde_json::to_vec(&(
            &chunk.input.repo,
            &chunk.input.base_sha,
            &chunk.input.head_sha,
            &chunk.input.source_snapshot,
            &chunk.input.hunks,
            &chunk.chunk.wire.files,
            chunk.chunk.gate_treatment,
            work,
        ))
        .expect("serializable declaration scope"),
    )
}

fn declaration_symbols(chunks: &[ReviewChunk], target: &ReviewChunk) -> DeclarationInventory {
    let (symbols, complete) = match &target.work {
        ChunkWork::Ordinary { fallback, .. } => {
            let (symbols, complete) = hunk_symbols(&target.input, &target.chunk.wire.files);
            (symbols, complete && fallback.is_none())
        }
        ChunkWork::Body { .. } => owned_symbols(target, std::slice::from_ref(target)),
        ChunkWork::FileLevel { .. } => owned_symbols(target, chunks),
    };
    DeclarationInventory {
        chunk_id: target.chunk.wire.id.clone(),
        scope_digest: declaration_scope_digest(target),
        complete: complete && !symbols.is_empty(),
        symbols,
    }
}

fn owned_symbols(target: &ReviewChunk, chunks: &[ReviewChunk]) -> (Vec<CallerSymbol>, bool) {
    let (file, scope, file_end) = match &target.work {
        ChunkWork::Body {
            file,
            ranges,
            file_end,
            ..
        } => (file, Some(ranges), *file_end),
        ChunkWork::FileLevel { file, file_end, .. } => (file, None, *file_end),
        _ => unreachable!(),
    };
    let bodies: Vec<_> = chunks
        .iter()
        .filter_map(|chunk| {
            let ChunkWork::Body {
                file: body_file,
                declarations,
                owned_added,
                ..
            } = &chunk.work
            else {
                return None;
            };
            (body_file == file
                && chunk.chunk.gate_treatment == target.chunk.gate_treatment
                && chunk
                    .input
                    .hunks
                    .iter()
                    .all(|hunk| target.input.hunks.contains(hunk)))
            .then_some((declarations, owned_added))
        })
        .collect();
    let mut exported = BTreeSet::new();
    let mut private = BTreeSet::new();
    let mut added = BTreeSet::new();
    let mut complete = !bodies.is_empty();
    for hunk in &target.input.hunks {
        let Some(rows) = hunk_rows(hunk) else {
            complete = false;
            continue;
        };
        if &hunk.file != file {
            complete = false;
            continue;
        }
        let mut hunk_added = BTreeSet::new();
        for row in rows {
            if row.kind == DiffRowKind::Context {
                continue;
            }
            let line = row.new_line;
            let deletion = row.kind == DiffRowKind::Deletion;
            if scope.is_some_and(|ranges| {
                !ranges.iter().any(|range| {
                    range.contains(line)
                        || deletion
                            && file_end.checked_add(1) == Some(line)
                            && range.end == file_end
                })
            }) {
                continue;
            }
            // Only owned deletions lack a provable old-side declaration identity.
            if deletion {
                complete = false;
                continue;
            }
            if !hunk_added.insert(line) || !added.insert(line) {
                complete = false;
            }
            let mut owners = bodies
                .iter()
                .filter(|(_, ranges)| ranges.iter().any(|r| r.contains(line)));
            let Some((declarations, owned)) = owners.next() else {
                complete = false;
                continue;
            };
            complete &= owners.next().is_none();
            let mut declarations = declarations.iter().filter(|item| {
                item.file == *file
                    && (item.declaration.start as u64..=item.declaration.end as u64).contains(&line)
            });
            let Some(item) = declarations.next() else {
                complete = false;
                continue;
            };
            let decl = &item.declaration;
            complete &= declarations.next().is_none()
                && decl.exported
                && owned.iter().any(|r| r.contains(decl.start as u64));
            let symbols = if decl.exported {
                &mut exported
            } else {
                &mut private
            };
            symbols.insert(CallerSymbol {
                file: file.clone(),
                symbol: decl.name.clone(),
                line: decl.start as u64,
            });
        }
        let declared: Vec<_> = hunk
            .added_lines
            .iter()
            .copied()
            .filter(|line| scope.is_none_or(|ranges| ranges.iter().any(|r| r.contains(*line))))
            .collect();
        complete &= declared.len() == hunk_added.len()
            && declared.into_iter().collect::<BTreeSet<_>>() == hunk_added;
    }
    // Reject incomplete or duplicated sibling ownership, including ranges that
    // claim changes not represented by the target's actual hunks.
    let mut owned = BTreeSet::new();
    for (_, ranges) in bodies {
        for range in ranges {
            if range.start == 0
                || range.start > range.end
                || range.end - range.start >= added.len() as u64
            {
                complete = false;
                continue;
            }
            for line in range.start..=range.end {
                complete &= owned.insert(line);
            }
        }
    }
    complete &= owned == added;
    (exported.into_iter().chain(private).collect(), complete)
}
