use super::{
    mcp::{McpSession, unwrap_result},
    process::{Cancel, capture_streams, check},
};
use crate::{
    diff::parse::safe_source_path,
    input::{
        chunk::sha256,
        git::{
            Git, GitOptions, SAFE_OBJECT_ARGS, is_git_object_id, local::LocalComparison,
            matches_git_blob_id, probe_no_lazy_fetch,
        },
        pr_provider::ProviderError,
    },
    output::suggestion_source::read_suggestion_source,
};
use revu_core::{
    child_env::ChildEnv,
    types::{ReviewInput, ReviewMode},
};
use serde::Serialize;
use serde_json::{Value, json};

use std::{
    collections::BTreeSet,
    ffi::OsStr,
    fs, io,
    os::unix::fs::MetadataExt,
    path::{Path, PathBuf},
    process::Command,
    sync::{
        Mutex, MutexGuard, TryLockError,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};

mod comparison;
#[cfg(test)]
mod local_tests;
use comparison::{Comparison, PrivateEndpoints};

pub const SNAPSHOT_MAX_LEAVES: usize = 10_000;
pub const SNAPSHOT_MAX_BLOB_BYTES: usize = 128 * 1024 * 1024;
pub const SNAPSHOT_MAX_FILE_BYTES: usize = 512 * 1024;
pub const SNAPSHOT_MAX_OUTPUT_BYTES: usize = 1024 * 1024;
pub const SNAPSHOT_PREPARE_TIMEOUT: Duration = Duration::from_secs(240);
pub const SNAPSHOT_ANALYZER_VERSION: &str = "1.6.12";
const VALIDATION_TIMEOUT: Duration = Duration::from_secs(10);
/// Lets the source check measure file lists that are too large for a review.
const SOURCE_CHECK_OUTPUT: usize = 16 * SNAPSHOT_MAX_OUTPUT_BYTES;
const RAW_ATTRIBUTES: &str = "* -text -ident -filter -working-tree-encoding\n";

#[derive(Clone, Debug)]
pub struct SnapshotAnalyzer {
    pub node: PathBuf,
    pub cli: PathBuf,
    pub compatibility: String,
}

/// Resolve the inspected host installation without executing a repository shim.
/// Unknown analyzer layouts are not eligible for snapshot evidence.
pub fn resolve_snapshot_analyzer(
    input: &ReviewInput,
    env: &ChildEnv,
) -> Result<SnapshotAnalyzer, &'static str> {
    resolve_analyzer(Path::new(&input.repo), Path::new(&input.cwd), env)
}

pub fn resolve_local_snapshot_analyzer(
    comparison: &LocalComparison,
    env: &ChildEnv,
) -> Result<SnapshotAnalyzer, &'static str> {
    resolve_analyzer(
        comparison.repository(),
        Path::new(&comparison.input().cwd),
        env,
    )
}

/// Report whether the host installation can build graphs, without running it.
/// As in a review, the checkout under review cannot supply the analyzer.
pub fn check_snapshot_analyzer(
    checkout: Option<&Path>,
    env: &ChildEnv,
) -> Result<(), &'static str> {
    // A missing checkout has its own source check and cannot hold an analyzer.
    let excluded = checkout.and_then(|path| absolute_canonical(path).ok());
    let excluded: Vec<_> = excluded.iter().map(PathBuf::as_path).collect();
    let analyzer = locate_analyzer(&excluded, env)?;
    let runtime = fs::metadata(&analyzer.node).map_err(|_| "snapshot runtime unavailable")?;
    if runtime.mode() & 0o111 == 0 {
        return Err("snapshot runtime is not executable");
    }
    Ok(())
}

/// Explain why reviews of the checkout's `HEAD` could not build a graph,
/// without building one. An error means the check itself was inconclusive.
/// `None` is not a promise: preparation can still fail, for example on its
/// deadline or on output from later steps.
pub fn check_snapshot_source(
    checkout: &Path,
    env: &ChildEnv,
) -> Result<Option<String>, &'static str> {
    let source = absolute_canonical(checkout).map_err(|_| "checkout path unavailable")?;
    // As in a review, never run a Git executable supplied by the checkout.
    let path = trusted_path(
        env.get(OsStr::new("PATH"))
            .ok_or("trusted PATH unavailable")?,
        &[&source],
    )?;
    let mut env = env.clone();
    env.insert("PATH".into(), path);
    let git = Git::new(&env).with_snapshot_transport(false);
    let mut budget = Budget::new(None);
    budget.deadline = Instant::now() + VALIDATION_TIMEOUT;
    budget.no_lazy_fetch = budget.probe_no_lazy_fetch(&git, &source)?;
    budget.reject_legacy_promisor(&git, &source)?;
    // The private clone copies alternates, which preparation then rejects.
    let alternates = budget.git(
        &git,
        &source,
        &["rev-parse", "--git-path", "objects/info/alternates"],
        None,
    )?;
    if !missing(&source.join(alternates.trim_end_matches('\n'))) {
        return Ok(Some("Git object alternates are not supported".into()));
    }
    let list = budget.git_bytes(
        &git,
        &source,
        &["ls-tree", "-rlz", "--full-tree", "HEAD"],
        None,
        SOURCE_CHECK_OUTPUT,
    )?;
    let files = list.iter().filter(|byte| **byte == 0).count();
    let mut exceeded = Vec::new();
    if files > SNAPSHOT_MAX_LEAVES {
        exceeded.push(format!(
            "{files} tracked files (limit {SNAPSHOT_MAX_LEAVES})"
        ));
    }
    if list.len() > SNAPSHOT_MAX_OUTPUT_BYTES {
        exceeded.push(format!(
            "{} KiB file list (limit {} KiB)",
            list.len().div_ceil(1024),
            SNAPSHOT_MAX_OUTPUT_BYTES / 1024
        ));
    }
    if !exceeded.is_empty() {
        return Ok(Some(exceeded.join(", ")));
    }
    let list = String::from_utf8(list).map_err(|_| "snapshot Git response malformed")?;
    Ok(parse_leaves(&list).err().map(Into::into))
}

fn resolve_analyzer(
    repository: &Path,
    checkout: &Path,
    env: &ChildEnv,
) -> Result<SnapshotAnalyzer, &'static str> {
    let repo = absolute_canonical(repository)?;
    let source = absolute_canonical(checkout)?;
    locate_analyzer(&[&repo, &source], env)
}

fn locate_analyzer(excluded: &[&Path], env: &ChildEnv) -> Result<SnapshotAnalyzer, &'static str> {
    let trusted = |path: &Path| !excluded.iter().any(|root| path.starts_with(root));
    let path = trusted_path(
        env.get(OsStr::new("PATH"))
            .ok_or("trusted PATH unavailable")?,
        excluded,
    )?;
    let locate = |name: &str| {
        std::env::split_paths(&path)
            .filter_map(|dir| dir.join(name).canonicalize().ok())
            .find(|p| p.is_file() && trusted(p))
            .ok_or("snapshot installed Node/GitNexus unavailable")
    };
    let node = locate("node")?;
    let mut cli = locate("gitnexus")?;
    if !cli.ends_with("dist/cli/index.js") {
        let shim_dir = cli
            .parent()
            .ok_or("snapshot unsupported installed CLI shim")?;
        let shim = read_suggestion_source(
            shim_dir,
            cli.file_name()
                .and_then(OsStr::to_str)
                .ok_or("snapshot unsupported installed CLI shim")?,
            None,
        )
        .ok_or("snapshot unsupported installed CLI shim")?;
        let target = shim
            .lines()
            .find_map(|row| {
                let (version, target) = row
                    .strip_prefix("# aube-bin-shim v")?
                    .split_once(" target=")?;
                (!version.is_empty() && version.bytes().all(|b| b.is_ascii_digit()))
                    .then_some(target)
            })
            .ok_or("snapshot unsupported installed CLI shim")?;
        cli = shim_dir
            .join(target)
            .canonicalize()
            .map_err(|_| "snapshot analyzer entrypoint unavailable")?;
    }
    if !cli.ends_with("dist/cli/index.js") || !trusted(&cli) {
        return Err("snapshot unsupported installed CLI entrypoint");
    }
    let package = cli
        .ancestors()
        .nth(3)
        .ok_or("snapshot analyzer package unavailable")?;
    let read = |file| {
        read_suggestion_source(package, file, None).ok_or("snapshot analyzer package unavailable")
    };
    let manifest: Value = serde_json::from_str(&read("package.json")?)
        .map_err(|_| "snapshot analyzer package malformed")?;
    if manifest["name"] != "gitnexus" || manifest["version"] != SNAPSHOT_ANALYZER_VERSION {
        return Err("snapshot unsupported analyzer output contract");
    }
    let runtime = fs::metadata(&node).map_err(|_| "snapshot runtime unavailable")?;
    let mtime_ms = runtime.mtime() as f64 * 1000.0 + runtime.mtime_nsec() as f64 / 1_000_000.0;
    // JSON.stringify does not preserve the fractional `.0` of whole numbers.
    let mtime_ms = if mtime_ms.fract() == 0.0 {
        json!(mtime_ms as i64)
    } else {
        json!(mtime_ms)
    };
    let (platform, arch) = analyzer_platform();
    let identity = json!([
        "gitnexus-snapshot-v1",
        SNAPSHOT_ANALYZER_VERSION,
        sha256(read("dist/core/lbug/schema.js")?),
        sha256(read("dist/cli/index.js")?),
        runtime.len(),
        mtime_ms,
        platform,
        arch
    ]);
    Ok(SnapshotAnalyzer {
        node,
        cli,
        compatibility: sha256(identity.to_string()),
    })
}

pub struct SnapshotOptions<'a> {
    pub analyzer: &'a SnapshotAnalyzer,
    pub host_env: &'a ChildEnv,
    pub tmp: &'a Path,
    pub cancelled: Cancel<'a>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotIdentity {
    pub version: u8,
    pub source_repo: PathBuf,
    pub head_sha: String,
    pub tree_oid: String,
    pub analyzer_identity: String,
}

impl SnapshotIdentity {
    pub fn digest(&self) -> String {
        sha256(serde_json::to_vec(self).expect("UTF-8 snapshot identity"))
    }
}

pub enum SnapshotPreparation {
    Ready(std::sync::Arc<SnapshotBinding>),
    NotApplicable(&'static str),
    Unavailable(&'static str),
}

struct Leaf {
    path: String,
    oid: String,
    size: usize,
    materialized: bool,
}

/// Keep the owned graph private, serialize sessions, and invalidate on
/// affirmative provenance failures. A disposed binding can never launch again.
pub struct SnapshotBinding {
    identity: SnapshotIdentity,
    comparison: Comparison,
    endpoints: PrivateEndpoints,
    git_config: &'static str,
    no_lazy_fetch: bool,
    source: PathBuf,
    graph: PathBuf,
    root: PathBuf,
    stamp: (u64, u64),
    analyzer: SnapshotAnalyzer,
    env: ChildEnv,
    leaves: Vec<Leaf>,
    metadata: Value,
    preparation_diagnostics: Value,
    ingestion: Option<BTreeSet<String>>,
    oversized: BTreeSet<String>,
    live: AtomicBool,
    owned: Mutex<Option<tempfile::TempDir>>,
}

const CONFIG: &str = "[core]\nrepositoryformatversion = 0\nfilemode = true\nbare = false\nlogallrefupdates = false\n";

const CONFIG_SHA256: &str = "[core]\nrepositoryformatversion = 1\nfilemode = true\nbare = false\nlogallrefupdates = false\n[extensions]\nobjectFormat = sha256\n";

pub fn prepare_snapshot(
    input: &ReviewInput,
    options: SnapshotOptions<'_>,
) -> io::Result<SnapshotPreparation> {
    check(options.cancelled)?;
    if input.mode != ReviewMode::Pr {
        return Ok(SnapshotPreparation::NotApplicable(
            "isolated graph applies to PR mode only",
        ));
    }
    prepare_comparison(input, Path::new(&input.repo), None, options)
}

/// Prepare a private graph from the captured local comparison. Configuration,
/// admission and reviewer tool authorization remain the caller's responsibility.
pub fn prepare_local_snapshot(
    comparison: &LocalComparison,
    options: SnapshotOptions<'_>,
) -> io::Result<SnapshotPreparation> {
    prepare_comparison(
        comparison.input(),
        comparison.repository(),
        Some(&comparison.reviewed_tree),
        options,
    )
}

fn prepare_comparison(
    input: &ReviewInput,
    repository: &Path,
    reviewed_tree: Option<&str>,
    options: SnapshotOptions<'_>,
) -> io::Result<SnapshotPreparation> {
    check(options.cancelled)?;
    if input.changed_files.iter().all(|path| outside_graph(path)) {
        return Ok(SnapshotPreparation::NotApplicable(
            "no graph-applicable files",
        ));
    }
    let prepared = prepare(input, repository, reviewed_tree, &options);
    check(options.cancelled)?;
    Ok(match prepared {
        Ok(binding) => SnapshotPreparation::Ready(std::sync::Arc::new(binding)),
        Err(error) => SnapshotPreparation::Unavailable(error),
    })
}

fn prepare(
    input: &ReviewInput,
    repository: &Path,
    reviewed_tree: Option<&str>,
    options: &SnapshotOptions<'_>,
) -> Result<SnapshotBinding, &'static str> {
    let start = Instant::now();
    let mut last = start;
    let mut phases = Vec::with_capacity(9);
    let mut phase = |name| {
        let now = Instant::now();
        phases.push(json!({"phase": name, "elapsedMs": now.duration_since(last).as_millis()}));
        last = now;
    };
    if !is_git_object_id(&input.base_sha) || !is_git_object_id(&input.head_sha) {
        return Err("invalid pinned object identity");
    }
    let source = absolute_canonical(Path::new(&input.cwd))?;
    let repo = absolute_canonical(repository)?;
    let node = absolute_canonical(&options.analyzer.node)?;
    let cli = absolute_canonical(&options.analyzer.cli)?;
    if [&node, &cli]
        .into_iter()
        .any(|p| p.starts_with(&source) || p.starts_with(&repo) || !p.is_file())
        || options.analyzer.compatibility.is_empty()
    {
        return Err("snapshot analyzer must be host installed");
    }
    let path = trusted_path(
        options
            .host_env
            .get(OsStr::new("PATH"))
            .ok_or("trusted PATH unavailable")?,
        &[&source, &repo],
    )?;
    phase("resolve");
    // The host's temporary directory may be relative.
    let tmp = options
        .tmp
        .canonicalize()
        .map_err(|_| "snapshot directory unavailable")?;
    if tmp.starts_with(&repo) || tmp.starts_with(&source) {
        return Err("snapshot directory must be outside the source checkout");
    }
    let owned = tempfile::Builder::new()
        .prefix("revu-gitnexus-snapshot-")
        .tempdir_in(tmp)
        .map_err(|_| "snapshot directory unavailable")?;
    let root = owned
        .path()
        .canonicalize()
        .map_err(|_| "snapshot directory unavailable")?;
    let stamp = dir_stamp(&root).ok_or("snapshot directory unavailable")?;
    let env = environment(&root, path)?;
    let git = Git::new(&env).with_snapshot_transport(false);
    let mut budget = Budget::new(options.cancelled);
    budget.no_lazy_fetch = budget.probe_no_lazy_fetch(&git, &root)?;
    budget.reject_legacy_promisor(&git, &source)?;
    if repo != source {
        budget.reject_legacy_promisor(&git, &repo)?;
    }
    let run =
        |budget: &mut Budget<'_>, cwd: &Path, args: &[&str]| budget.git(&git, cwd, args, None);
    phase("setup");
    let source_type = run(&mut budget, &source, &["rev-parse", "--show-toplevel"])?;
    if Path::new(source_type.trim()) != source {
        return Err("snapshot source worktree mismatch");
    }
    let object_format = run(&mut budget, &source, &["rev-parse", "--show-object-format"])?;
    let git_config = match object_format.trim() {
        "sha1" => CONFIG,
        "sha256" => CONFIG_SHA256,
        _ => return Err("snapshot Git object format unsupported"),
    };
    let comparison = Comparison::resolve(&git, &mut budget, input, &repo, &source, reviewed_tree)?;
    let leaves = parse_leaves(&run(
        &mut budget,
        &source,
        &["ls-tree", "-rlz", "--full-tree", &comparison.tree],
    )?)?;
    let graph = root.join("graph");
    let template = format!("--template={}", path_text(&root.join("template"))?);
    budget.git(
        &git.with_snapshot_transport(true),
        &root,
        &[
            "clone",
            "--local",
            "--no-hardlinks",
            "--no-checkout",
            &template,
            "--",
            path_text(&repo)?,
            path_text(&graph)?,
        ],
        None,
    )?;
    phase("clone");
    for dir in [
        graph.clone(),
        graph.join(".git"),
        graph.join(".git/objects"),
        graph.join(".git/objects/info"),
    ] {
        if dir_stamp(&dir).is_none() {
            return Err("snapshot graph path mismatch");
        }
    }
    if !missing(&graph.join(".git/objects/info/alternates")) {
        return Err("snapshot object alternates rejected");
    }
    // Replace rather than follow a potentially unexpected config link.
    fs::remove_file(graph.join(".git/config")).map_err(|_| "snapshot config unavailable")?;
    fs::write(graph.join(".git/config"), git_config).map_err(|_| "snapshot config unavailable")?;
    // Check out raw blobs, whatever the reviewed tree's own attributes ask for.
    // Converted line endings would no longer match the captured objects.
    let info = graph.join(".git/info");
    fs::create_dir_all(&info)
        .and_then(|()| fs::write(info.join("attributes"), RAW_ATTRIBUTES))
        .map_err(|_| "snapshot config unavailable")?;
    let endpoints = comparison.private_endpoints(&git, &mut budget, &source, &graph)?;
    phase("preflight");
    run(
        &mut budget,
        &graph,
        &["update-ref", "--no-deref", "HEAD", &endpoints.head],
    )?;
    run(&mut budget, &graph, &["read-tree", &endpoints.head])?;
    let skipped: String = leaves
        .iter()
        .filter(|l| !l.materialized)
        .flat_map(|l| l.path.chars().chain(std::iter::once('\0')))
        .collect();
    if !skipped.is_empty() {
        budget.git(
            &git,
            &graph,
            &["update-index", "-z", "--skip-worktree", "--stdin"],
            Some(skipped.as_bytes()),
        )?;
    }
    run(&mut budget, &graph, &["checkout-index", "-a", "-f", "-u"])?;
    phase("checkout");
    let mut binding = SnapshotBinding {
        identity: SnapshotIdentity {
            version: 1,
            source_repo: repo,
            head_sha: input.head_sha.clone(),
            tree_oid: comparison.tree.clone(),
            analyzer_identity: String::new(),
        },
        comparison,
        endpoints,
        git_config,
        no_lazy_fetch: budget.no_lazy_fetch,
        source,
        graph,
        root,
        stamp,
        analyzer: SnapshotAnalyzer {
            node,
            cli,
            compatibility: options.analyzer.compatibility.clone(),
        },
        env,
        oversized: leaves
            .iter()
            .filter(|leaf| leaf.size > SNAPSHOT_MAX_FILE_BYTES)
            .map(|leaf| leaf.path.clone())
            .collect(),
        leaves,
        metadata: Value::Null,
        preparation_diagnostics: Value::Null,
        ingestion: None,
        live: AtomicBool::new(true),
        owned: Mutex::new(Some(owned)),
    };
    binding.verify_source(&git, &mut budget)?;
    phase("pre_validation");
    let mut command = binding.command("analyze");
    let (status, output, stderr_bytes, truncated) = capture_streams(
        command.arg(&binding.graph).args([
            "--index-only",
            "--skip-fts",
            "--workers",
            "1",
            "--max-file-size",
            "512",
        ]),
        SNAPSHOT_PREPARE_TIMEOUT,
        budget.output,
        options.cancelled,
        true,
    )
    .map_err(|error| match error.kind() {
        io::ErrorKind::TimedOut => "snapshot analyzer timed out",
        _ => "snapshot analyzer unavailable",
    })?;
    if truncated {
        return Err("snapshot output exceeded limit");
    }
    if !status.success() {
        return Err("snapshot analyzer command failed");
    }
    phase("analysis");
    budget.deadline = Instant::now() + SNAPSHOT_PREPARE_TIMEOUT;
    budget.output -= output.len() + stderr_bytes;
    binding.verify_source(&git, &mut budget)?;
    phase("post_validation");
    let metadata = binding.read_metadata()?;
    binding.identity.analyzer_identity =
        compatibility(&binding.analyzer, &metadata, &binding.endpoints.head)?;
    binding.ingestion = ingestion(&metadata["fileHashes"]);
    binding.metadata = metadata;
    phase("metadata");
    binding.preparation_diagnostics = json!({
        "leafCount": binding.leaves.len(),
        "blobBytes": binding.leaves.iter().map(|leaf| leaf.size).sum::<usize>(),
        "analyzerOutputBytes": output.len() + stderr_bytes,
        "processCleanup": "settled",
        "artifacts": "owned",
        "phases": phases,
        "totalMs": start.elapsed().as_millis(),
    });
    Ok(binding)
}

impl SnapshotBinding {
    pub(crate) fn preparation_diagnostics(&self) -> &Value {
        &self.preparation_diagnostics
    }

    pub fn identity(&self) -> &SnapshotIdentity {
        &self.identity
    }
    pub fn cache_identity(&self) -> Option<String> {
        self.cache_identity_cancelled(None)
    }
    pub(crate) fn cache_identity_cancelled(&self, cancel: Cancel<'_>) -> Option<String> {
        let cancelled = || !self.is_usable() || cancel.is_some_and(|f| f());
        self.validate_cached(Some(&cancelled)).ok()?;
        self.is_usable().then(|| {
            if self.comparison.mode == ReviewMode::Pr {
                self.identity.digest()
            } else {
                sha256(
                    json!([
                        "local-gitnexus-snapshot-v1",
                        self.comparison.repo_key,
                        self.comparison.mode,
                        self.endpoints.base,
                        self.endpoints.head,
                        self.identity.tree_oid,
                        self.identity.analyzer_identity,
                    ])
                    .to_string(),
                )
            }
        })
    }

    pub(super) fn validate_cached(&self, cancel: Cancel<'_>) -> Result<(), ProviderError> {
        let deadline = Instant::now() + VALIDATION_TIMEOUT;
        let _guard = self.session_lock(deadline, cancel)?;
        if !self.is_usable() {
            return Err("snapshot graph unavailable".into());
        }
        let mut budget = Budget {
            deadline,
            output: SNAPSHOT_MAX_OUTPUT_BYTES,
            cancelled: cancel,
            no_lazy_fetch: self.no_lazy_fetch,
        };
        self.validate(
            &Git::new(&self.env).with_snapshot_transport(false),
            &mut budget,
        )
    }
    pub fn is_usable(&self) -> bool {
        self.live.load(Ordering::Acquire)
    }
    pub fn ingested(&self, path: &str) -> bool {
        !path.split('/').any(|part| part.starts_with('.'))
            && !self.oversized.contains(path)
            && self
                .ingestion
                .as_ref()
                .is_some_and(|files| files.contains(path))
    }
    pub(crate) fn matches(&self, input: &ReviewInput) -> bool {
        self.is_usable()
            && self.comparison.matches(input, &self.identity.source_repo)
            && fs::canonicalize(&input.cwd).ok().as_ref() == Some(&self.source)
    }
    pub fn dispose(&self) -> io::Result<()> {
        self.live.store(false, Ordering::Release);
        let mut owned = self
            .owned
            .lock()
            .map_err(|_| io::Error::other("snapshot ownership unavailable"))?;
        match owned.take() {
            Some(dir) if dir_stamp(&self.root) == Some(self.stamp) => dir.close(),
            Some(dir) => {
                let _ = dir.keep();
                Err(io::Error::other("snapshot ownership uncertain"))
            }
            None => Ok(()),
        }
    }

    fn command(&self, operation: &str) -> Command {
        let mut command = Command::new(&self.analyzer.node);
        command
            .arg(&self.analyzer.cli)
            .arg(operation)
            .env_clear()
            .envs(&self.env)
            .current_dir(&self.graph);
        command
    }

    pub(crate) fn call_reviewer(
        &self,
        method: &str,
        arguments: Value,
        timeout: Duration,
        cancelled: &dyn Fn() -> bool,
    ) -> Result<Value, ProviderError> {
        self.with_session(
            timeout,
            super::gitnexus::TOOL_OUTPUT,
            Some(cancelled),
            |session| session.call(method, arguments),
        )
    }

    pub(super) fn with_session<T>(
        &self,
        timeout: Duration,
        max: usize,
        cancel: Cancel<'_>,
        work: impl FnOnce(&mut BoundSession<'_>) -> Result<T, ProviderError>,
    ) -> Result<T, ProviderError> {
        let cancelled = || !self.is_usable() || cancel.is_some_and(|f| f());
        let cancel = Some(&cancelled as &dyn Fn() -> bool);
        let deadline = Instant::now() + timeout;
        let _guard = self.session_lock(deadline, cancel)?;
        let git = Git::new(&self.env).with_snapshot_transport(false);
        let mut budget = Budget {
            deadline,
            output: SNAPSHOT_MAX_OUTPUT_BYTES,
            cancelled: cancel,
            no_lazy_fetch: self.no_lazy_fetch,
        };
        self.validate(&git, &mut budget)?;
        let operation = (|| {
            let mut mcp = McpSession::start(
                &mut self.command("mcp"),
                deadline.saturating_duration_since(Instant::now()),
                max,
                cancel,
            )?;
            let inventory = mcp.call("list_repos", json!({}))?;
            if !inventory_matches(inventory, &self.graph, &self.endpoints.head) {
                self.live.store(false, Ordering::Release);
                return Err("snapshot MCP inventory path/SHA mismatch".into());
            }
            work(&mut BoundSession { mcp, binding: self })
        })();
        // Post-validation has its own bound, so an operation that used the whole
        // session can still return the results it completed.
        budget.deadline = budget.deadline.max(Instant::now() + VALIDATION_TIMEOUT);
        // Post-validation cannot replace a primary operation failure.
        let validation = if self.is_usable() {
            self.validate(&git, &mut budget)
        } else {
            Err("snapshot graph unavailable".into())
        };
        let value = operation?;
        validation?;
        check(cancel)?;
        Ok(value)
    }

    fn session_lock(
        &self,
        deadline: Instant,
        cancelled: Cancel<'_>,
    ) -> io::Result<MutexGuard<'_, Option<tempfile::TempDir>>> {
        loop {
            check(cancelled)?;
            if Instant::now() >= deadline {
                return Err(io::Error::new(
                    io::ErrorKind::TimedOut,
                    "snapshot session deadline exceeded",
                ));
            }
            match self.owned.try_lock() {
                Ok(guard) if guard.is_some() => return Ok(guard),
                Err(TryLockError::WouldBlock) => std::thread::sleep(Duration::from_millis(5)),
                _ => return Err(io::Error::other("snapshot ownership unavailable")),
            }
        }
    }

    fn validate(&self, git: &Git, budget: &mut Budget<'_>) -> Result<(), ProviderError> {
        check(budget.cancelled)?;
        let valid = self
            .verify_source(git, budget)
            .and_then(|()| self.read_metadata())
            .is_ok_and(|metadata| metadata == self.metadata);
        check(budget.cancelled)?;
        if Instant::now() >= budget.deadline {
            return Err(io::Error::new(
                io::ErrorKind::TimedOut,
                "snapshot validation deadline exceeded",
            )
            .into());
        }
        if !valid {
            self.live.store(false, Ordering::Release);
            return Err("snapshot graph provenance invalid".into());
        }
        Ok(())
    }

    fn route_arguments(&self, name: &str, mut args: Value) -> Result<Value, ProviderError> {
        const FORBIDDEN: &[&str] = &[
            "repo", "worktree", "cwd", "revision", "base", "base_ref", "head", "head_ref",
            "compare", "scope", "path", "branch",
        ];
        if !self.is_usable() || !matches!(name, "detect_changes" | "impact" | "context") {
            return Err("snapshot graph tool unavailable".into());
        }
        let map = args.as_object_mut().ok_or("invalid graph arguments")?;
        if map.keys().any(|key| FORBIDDEN.contains(&key.as_str())) {
            return Err("snapshot routing override rejected".into());
        }
        map.insert("repo".into(), json!(self.graph));
        if name == "detect_changes" {
            map.insert("scope".into(), json!("compare"));
            map.insert("base_ref".into(), json!(self.endpoints.base));
        }
        Ok(args)
    }

    fn verify_source(&self, git: &Git, budget: &mut Budget<'_>) -> Result<(), &'static str> {
        if dir_stamp(&self.root) != Some(self.stamp)
            || ["", ".git", ".git/objects", ".git/objects/info"]
                .into_iter()
                .any(|path| dir_stamp(&self.graph.join(path)).is_none())
        {
            return Err("snapshot ownership uncertain");
        }
        if !missing(&self.graph.join(".git/objects/info/alternates"))
            || read_suggestion_source(&self.graph, ".git/config", None).as_deref()
                != Some(self.git_config)
        {
            return Err("snapshot Git configuration changed");
        }
        budget.reject_legacy_promisor(git, &self.source)?;
        self.comparison.verify_source(git, budget, &self.source)?;
        self.comparison
            .verify_endpoints(git, budget, &self.graph, &self.endpoints)?;
        for (args, expected) in [
            (vec!["rev-parse", "HEAD"], self.endpoints.head.as_str()),
            (vec!["write-tree"], self.identity.tree_oid.as_str()),
            (
                vec!["diff-files", "--raw", "--no-ext-diff", "--no-textconv"],
                "",
            ),
            (vec!["ls-files", "-d", "-z"], ""),
        ] {
            if budget.git(git, &self.graph, &args, None)?.trim() != expected {
                return Err("snapshot source or index changed");
            }
        }
        for leaf in &self.leaves {
            budget.check()?;
            let path = safe_leaf(&self.graph, &leaf.path)?;
            if leaf.materialized {
                // Source may be binary; check bytes and reject every linked ancestor.
                let path = path.ok_or("snapshot tracked path changed")?;
                let file = fs::File::open(path).map_err(|_| "snapshot tracked path changed")?;
                let mut bytes = Vec::with_capacity(leaf.size);
                use std::io::Read;
                file.take((leaf.size + 1) as u64)
                    .read_to_end(&mut bytes)
                    .map_err(|_| "snapshot tracked path changed")?;
                if bytes.len() != leaf.size || !matches_git_blob_id(&bytes, &leaf.oid) {
                    return Err("snapshot tracked content changed");
                }
            } else if path.is_some() {
                return Err("snapshot linked path materialized");
            }
        }
        Ok(())
    }

    fn read_metadata(&self) -> Result<Value, &'static str> {
        let read = |path: &str| {
            read_suggestion_source(&self.root, path, None)
                .and_then(|s| serde_json::from_str::<Value>(&s).ok())
                .ok_or("snapshot metadata unavailable")
        };
        let registry = read("registry/registry.json")?;
        let registry = registry
            .as_array()
            .filter(|rows| rows.len() == 1)
            .ok_or("snapshot private registry path mismatch")?;
        if registry[0]["path"].as_str() != self.graph.to_str() {
            return Err("snapshot private registry path mismatch");
        }
        read("storage/gitnexus.json")
    }
}

impl Drop for SnapshotBinding {
    fn drop(&mut self) {
        let _ = self.dispose();
    }
}

pub(super) struct BoundSession<'a> {
    mcp: McpSession<'a>,
    binding: &'a SnapshotBinding,
}
impl BoundSession<'_> {
    pub fn remaining(&self) -> Duration {
        self.mcp.remaining()
    }
    pub fn sent(&self) -> u64 {
        self.mcp.sent()
    }
    /// Read reviewed bytes from the graph checkout this session validates.
    pub fn source(&self, path: &str) -> Option<String> {
        read_suggestion_source(&self.binding.graph, path, None)
    }
    pub fn call(&mut self, name: &str, args: Value) -> Result<Value, ProviderError> {
        Ok(self
            .mcp
            .call(name, self.binding.route_arguments(name, args)?)?)
    }
}

fn inventory_matches(raw: Value, graph: &Path, head: &str) -> bool {
    let Ok(value) = unwrap_result(raw, None) else {
        return false;
    };
    if value.get("pagination").is_some() && value["pagination"]["hasMore"] != false {
        return false;
    }
    let rows = value
        .as_array()
        .or_else(|| value["repositories"].as_array())
        .or_else(|| value["repos"].as_array());
    matches!(rows.map(Vec::as_slice), Some([row]) if row["path"].as_str() == graph.to_str() && row["lastCommit"] == head)
}

fn analyzer_platform() -> (&'static str, &'static str) {
    let platform = if cfg!(target_os = "macos") {
        "darwin"
    } else {
        std::env::consts::OS
    };
    let arch = match std::env::consts::ARCH {
        "aarch64" => "arm64",
        "x86_64" => "x64",
        other => other,
    };
    (platform, arch)
}

fn compatibility(
    analyzer: &SnapshotAnalyzer,
    value: &Value,
    head: &str,
) -> Result<String, &'static str> {
    if value["lastCommit"] != head {
        return Err("snapshot graph SHA missing or mismatched");
    }
    let schema = value["schemaFingerprint"]
        .as_str()
        .ok_or("snapshot runtime/schema incompatible")?;
    let receipt = &value["runnerIdentity"];
    let runtime = &receipt["runtime"];
    let (platform, arch) = analyzer_platform();
    if receipt["schemaVersion"] != 4
        || receipt["cliVersion"] != SNAPSHOT_ANALYZER_VERSION
        || runtime["executablePath"].as_str() != analyzer.node.to_str()
        || runtime["platform"] != platform
        || runtime["architecture"] != arch
        || !runtime["version"].is_string()
        || !receipt["build"]["digest"].is_string()
        || !receipt["dependencyRuntime"]["digest"].is_string()
    {
        return Err("snapshot runtime/schema incompatible");
    }
    Ok(sha256(
        json!([
            analyzer.compatibility,
            schema,
            4,
            SNAPSHOT_ANALYZER_VERSION,
            runtime["version"],
            platform,
            arch,
            runtime["modulesAbi"],
            receipt["build"]["digest"],
            receipt["dependencyRuntime"]["digest"]
        ])
        .to_string(),
    ))
}

fn ingestion(value: &Value) -> Option<BTreeSet<String>> {
    let map = value.as_object()?;
    map.iter()
        .map(|(path, hash)| {
            let hash = hash.as_str()?;
            (safe_source_path(path)
                && (40..=64).contains(&hash.len())
                && hash
                    .bytes()
                    .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f')))
            .then(|| path.clone())
        })
        .collect()
}

pub(crate) fn outside_graph(path: &str) -> bool {
    path.rsplit('/').next() == Some(".gitignore")
        || path.rsplit_once('.').is_some_and(|(_, ext)| {
            matches!(
                ext.to_ascii_lowercase().as_str(),
                "md" | "png" | "jpg" | "jpeg" | "gif" | "webp" | "ico" | "woff" | "woff2" | "pdf"
            )
        })
}

fn parse_leaves(list: &str) -> Result<Vec<Leaf>, &'static str> {
    let mut leaves = Vec::new();
    let mut total = 0;
    let mut seen = BTreeSet::new();
    for record in list.split_terminator('\0') {
        let (header, path) = record.split_once('\t').ok_or("unsupported tree")?;

        let mut parts = header.split_whitespace();
        let (Some(mode), Some(kind), Some(oid), Some(size), None) = (
            parts.next(),
            parts.next(),
            parts.next(),
            parts.next(),
            parts.next(),
        ) else {
            return Err("unsupported tree");
        };
        let materialized = match (mode, kind) {
            ("100644" | "100755", "blob") => true,
            ("120000", "blob") | ("160000", "commit") => false,
            _ => return Err("unsupported tree"),
        };
        if !is_git_object_id(oid)
            || !safe_source_path(path)
            || path
                .split('/')
                .any(|part| part.eq_ignore_ascii_case(".git"))
            || output_collision(path)
            || !seen.insert(path.to_ascii_lowercase())
        {
            return Err("unsupported tree or path collision");
        }
        let size = if mode == "160000" && size == "-" {
            0
        } else {
            size.parse::<usize>().map_err(|_| "unsupported tree")?
        };
        if leaves.len() >= SNAPSHOT_MAX_LEAVES || size > SNAPSHOT_MAX_BLOB_BYTES - total {
            return Err("snapshot source bound exceeded");
        }
        total += size;
        leaves.push(Leaf {
            path: path.into(),
            oid: oid.into(),
            size,
            materialized,
        });
    }
    Ok(leaves)
}

fn output_collision(path: &str) -> bool {
    let path = path.to_ascii_lowercase();
    if path == ".gitnexus" {
        return true;
    }
    let Some(name) = path
        .strip_prefix(".gitnexus/")
        .and_then(|p| p.split('/').next())
    else {
        return false;
    };
    [
        "lbug",
        "kuzu",
        "gitnexus.json",
        "meta.json",
        "analyze.lock",
        "parse-cache",
        "parsedfile-store",
        "parsedfile-cache",
        "branches",
        "graph-csv",
        ".gitignore",
    ]
    .iter()
    .any(|prefix| {
        name.strip_prefix(prefix)
            .is_some_and(|rest| rest.is_empty() || rest.starts_with(['.', '-']))
    })
}

struct Budget<'a> {
    deadline: Instant,
    output: usize,
    cancelled: Cancel<'a>,
    no_lazy_fetch: bool,
}
impl<'a> Budget<'a> {
    fn new(cancelled: Cancel<'a>) -> Self {
        Self {
            deadline: Instant::now() + SNAPSHOT_PREPARE_TIMEOUT,
            output: SNAPSHOT_MAX_OUTPUT_BYTES,
            cancelled,
            no_lazy_fetch: true,
        }
    }
    fn check(&self) -> Result<(), &'static str> {
        check(self.cancelled).map_err(|_| "snapshot preparation cancelled")?;
        if Instant::now() >= self.deadline {
            return Err("snapshot deadline exceeded");
        }
        Ok(())
    }
    fn probe_no_lazy_fetch(&self, git: &Git, cwd: &Path) -> Result<bool, &'static str> {
        self.check()?;
        probe_no_lazy_fetch(git, cwd, self.git_options(None, self.output))
            .map_err(|_| "snapshot Git capability check failed")
    }

    fn reject_legacy_promisor(&mut self, git: &Git, cwd: &Path) -> Result<(), &'static str> {
        if self.no_lazy_fetch {
            return Ok(());
        }
        // Include repository, worktree and included config before reading objects.
        // Object commands also deny transport if the source config changes later.
        let keys = self
            .git(
                git,
                cwd,
                &["config", "--includes", "--null", "--name-only", "--list"],
                None,
            )
            .map_err(|_| "snapshot cannot verify legacy Git source configuration")?;
        if keys.split('\0').any(|key| {
            key == "extensions.partialclone"
                || key.starts_with("remote.") && key.ends_with(".promisor")
        }) {
            return Err("snapshot legacy Git cannot disable lazy fetching for promisor sources");
        }
        Ok(())
    }

    fn git(
        &mut self,
        git: &Git,
        cwd: &Path,
        args: &[&str],
        stdin: Option<&[u8]>,
    ) -> Result<String, &'static str> {
        let bytes = self.git_bytes(git, cwd, args, stdin, self.output)?;
        self.output -= bytes.len();
        String::from_utf8(bytes).map_err(|_| "snapshot Git response malformed")
    }

    fn git_bytes(
        &self,
        git: &Git,
        cwd: &Path,
        args: &[&str],
        stdin: Option<&[u8]>,
        stdout_limit: usize,
    ) -> Result<Vec<u8>, &'static str> {
        self.check()?;
        let mut secure = SAFE_OBJECT_ARGS.to_vec();
        secure.extend(["-c", "protocol.allow=never", "-c", "credential.helper="]);
        if self.no_lazy_fetch {
            secure.push("--no-lazy-fetch");
        }
        secure.extend_from_slice(args);
        git.bytes(cwd, &secure, self.git_options(stdin, stdout_limit))
            .map_err(|_| "snapshot Git command failed")?
            .ok_or("snapshot output exceeded limit")
    }

    fn git_options<'b>(&'b self, stdin: Option<&'b [u8]>, stdout_limit: usize) -> GitOptions<'b> {
        GitOptions {
            stdin,
            stdout_limit: Some(stdout_limit),
            stderr_limit: Some(self.output),
            timeout: Some(self.deadline.saturating_duration_since(Instant::now())),
            cancelled: self.cancelled,
        }
    }
}

fn absolute_canonical(path: &Path) -> Result<PathBuf, &'static str> {
    if !path.is_absolute() {
        return Err("snapshot path must be absolute");
    }
    let path = path
        .canonicalize()
        .map_err(|_| "snapshot path unavailable")?;
    path_text(&path)?;
    Ok(path)
}
fn path_text(path: &Path) -> Result<&str, &'static str> {
    path.to_str().ok_or("snapshot path must be UTF-8")
}
fn trusted_path(path: &OsStr, excluded: &[&Path]) -> Result<std::ffi::OsString, &'static str> {
    let dirs: Vec<_> = std::env::split_paths(path)
        .filter(|p| p.is_absolute())
        .filter_map(|p| p.canonicalize().ok())
        .filter(|p| p.is_dir() && !excluded.iter().any(|r| p.starts_with(r)))
        .collect();
    if dirs.is_empty() {
        return Err("trusted PATH unavailable");
    }
    std::env::join_paths(dirs).map_err(|_| "trusted PATH unavailable")
}
fn environment(root: &Path, path: std::ffi::OsString) -> Result<ChildEnv, &'static str> {
    let mut env = ChildEnv::from([("PATH".into(), path)]);
    for dir in [
        "home", "config", "data", "cache", "state", "tmp", "registry", "hooks", "template",
    ] {
        fs::create_dir(root.join(dir)).map_err(|_| "snapshot environment unavailable")?;
    }
    for (key, dir) in [
        ("HOME", "home"),
        ("XDG_CONFIG_HOME", "config"),
        ("XDG_DATA_HOME", "data"),
        ("XDG_CACHE_HOME", "cache"),
        ("XDG_STATE_HOME", "state"),
        ("TMPDIR", "tmp"),
        ("TMP", "tmp"),
        ("TEMP", "tmp"),
        ("GITNEXUS_HOME", "registry"),
        ("GITNEXUS_STORAGE_PATH", "storage"),
        ("GIT_CONFIG_VALUE_0", "hooks"),
    ] {
        env.insert(key.into(), root.join(dir).into_os_string());
    }
    for (key, value) in [
        ("GITNEXUS_LBUG_EXTENSION_INSTALL", "never"),
        ("GIT_CONFIG_NOSYSTEM", "1"),
        ("GIT_CONFIG_SYSTEM", "/dev/null"),
        ("GIT_CONFIG_GLOBAL", "/dev/null"),
        ("GIT_TERMINAL_PROMPT", "0"),
        ("GIT_ASKPASS", "/usr/bin/false"),
        ("SSH_ASKPASS", "/usr/bin/false"),
        ("GIT_LFS_SKIP_SMUDGE", "1"),
        ("GIT_NO_REPLACE_OBJECTS", "1"),
        ("GIT_ATTR_NOSYSTEM", "1"),
        ("GIT_CONFIG_COUNT", "5"),
        ("GIT_CONFIG_KEY_0", "core.hooksPath"),
        ("GIT_CONFIG_KEY_1", "credential.helper"),
        ("GIT_CONFIG_VALUE_1", ""),
        ("GIT_CONFIG_KEY_2", "core.attributesFile"),
        ("GIT_CONFIG_VALUE_2", "/dev/null"),
        ("GIT_CONFIG_KEY_3", "core.excludesFile"),
        ("GIT_CONFIG_VALUE_3", "/dev/null"),
        ("GIT_CONFIG_KEY_4", "protocol.allow"),
        ("GIT_CONFIG_VALUE_4", "never"),
        ("LC_ALL", "C"),
        ("NO_COLOR", "1"),
    ] {
        env.insert(key.into(), value.into());
    }
    Ok(env)
}
fn dir_stamp(path: &Path) -> Option<(u64, u64)> {
    let meta = fs::symlink_metadata(path).ok()?;
    meta.is_dir().then(|| (meta.dev(), meta.ino()))
}
fn missing(path: &Path) -> bool {
    matches!(fs::symlink_metadata(path), Err(e) if e.kind() == io::ErrorKind::NotFound)
}
fn safe_leaf(root: &Path, relative: &str) -> Result<Option<PathBuf>, &'static str> {
    let mut path = root.to_path_buf();
    let mut parts = relative.split('/').peekable();
    while let Some(part) = parts.next() {
        path.push(part);
        match fs::symlink_metadata(&path) {
            Ok(meta) if parts.peek().is_some() && meta.is_dir() => {}
            Ok(meta) if parts.peek().is_none() && meta.is_file() => return Ok(Some(path)),
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
            _ => return Err("snapshot tracked path changed"),
        }
    }
    Err("snapshot tracked path changed")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn providers_context_snapshot_tree_limits() {
        let oid = "a".repeat(40);
        let list: String = (0..SNAPSHOT_MAX_LEAVES)
            .map(|i| format!("100644 blob {oid} 0\tfile{i:05}\0"))
            .collect();
        assert_eq!(parse_leaves(&list).unwrap().len(), SNAPSHOT_MAX_LEAVES);
        let overflow = format!("{list}100644 blob {oid} 0\textra\0");
        assert_eq!(
            parse_leaves(&overflow).err(),
            Some("snapshot source bound exceeded")
        );
        let bytes = format!("100644 blob {oid} {SNAPSHOT_MAX_BLOB_BYTES}\tlarge\0");
        assert_eq!(
            parse_leaves(&bytes).unwrap()[0].size,
            SNAPSHOT_MAX_BLOB_BYTES
        );
        let overflow = format!("{bytes}100644 blob {oid} 1\textra\0");
        assert_eq!(
            parse_leaves(&overflow).err(),
            Some("snapshot source bound exceeded")
        );
    }

    #[test]
    fn providers_context_snapshot_identity_changes_with_each_input() {
        let identity = SnapshotIdentity {
            version: 1,
            source_repo: PathBuf::from("/trusted/checkout"),
            head_sha: "a".repeat(40),
            tree_oid: "b".repeat(40),
            analyzer_identity: "analyzer-v1".into(),
        };
        let digest = identity.digest();
        let expected = format!(
            r#"{{"version":1,"sourceRepo":"/trusted/checkout","headSha":"{}","treeOid":"{}","analyzerIdentity":"analyzer-v1"}}"#,
            identity.head_sha, identity.tree_oid
        );
        assert_eq!(digest, sha256(expected));
        for changed in [
            SnapshotIdentity {
                source_repo: "/other/checkout".into(),
                ..identity.clone()
            },
            SnapshotIdentity {
                head_sha: "b".repeat(40),
                ..identity.clone()
            },
            SnapshotIdentity {
                tree_oid: "c".repeat(40),
                ..identity.clone()
            },
            SnapshotIdentity {
                analyzer_identity: "analyzer-v2".into(),
                ..identity.clone()
            },
        ] {
            assert_ne!(digest, changed.digest());
        }
    }
}
