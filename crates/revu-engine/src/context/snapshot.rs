use super::{
    mcp::{McpSession, unwrap_result},
    process::{Cancel, capture_streams, check},
};
use crate::{
    diff::parse::safe_source_path,
    input::{
        chunk::sha256,
        git::{Git, GitOptions, is_git_object_id, matches_git_blob_id},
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
        Arc, Mutex, MutexGuard, TryLockError,
        atomic::{AtomicBool, Ordering},
        mpsc,
    },
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};

pub const SNAPSHOT_MAX_LEAVES: usize = 10_000;
pub const SNAPSHOT_MAX_BLOB_BYTES: usize = 128 * 1024 * 1024;
pub const SNAPSHOT_MAX_FILE_BYTES: usize = 512 * 1024;
pub const SNAPSHOT_MAX_OUTPUT_BYTES: usize = 1024 * 1024;
pub const SNAPSHOT_PREPARE_TIMEOUT: Duration = Duration::from_secs(240);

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
    let repo = absolute_canonical(Path::new(&input.repo))?;
    let source = absolute_canonical(Path::new(&input.cwd))?;
    let path = trusted_path(
        env.get(OsStr::new("PATH"))
            .ok_or("trusted PATH unavailable")?,
        [&repo, &source],
    )?;
    let locate = |name: &str| {
        std::env::split_paths(&path)
            .filter_map(|dir| dir.join(name).canonicalize().ok())
            .find(|p| p.is_file() && !p.starts_with(&repo) && !p.starts_with(&source))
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
    if !cli.ends_with("dist/cli/index.js") || cli.starts_with(&repo) || cli.starts_with(&source) {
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
    if manifest["name"] != "gitnexus" || manifest["version"] != "1.6.12" {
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
        "1.6.12",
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
    base: String,
    source: PathBuf,
    graph: PathBuf,
    root: PathBuf,
    stamp: (u64, u64),
    analyzer: SnapshotAnalyzer,
    env: ChildEnv,
    leaves: Vec<Leaf>,
    metadata: Value,
    ingestion: Option<BTreeSet<String>>,
    oversized: BTreeSet<String>,
    live: AtomicBool,
    owned: Mutex<Option<OwnedSnapshot>>,
}

struct OwnedSnapshot {
    dir: tempfile::TempDir,
    reviewer: Option<ReviewerSession>,
}

#[derive(PartialEq, Eq)]
struct FileStamp {
    dev: u64,
    ino: u64,
    size: u64,
    mode: u32,
    modified: (i64, i64),
    changed: (i64, i64),
}

impl From<fs::Metadata> for FileStamp {
    fn from(meta: fs::Metadata) -> Self {
        Self {
            dev: meta.dev(),
            ino: meta.ino(),
            size: meta.len(),
            mode: meta.mode(),
            modified: (meta.mtime(), meta.mtime_nsec()),
            changed: (meta.ctime(), meta.ctime_nsec()),
        }
    }
}

const CONFIG: &str = "[core]\nrepositoryformatversion = 0\nfilemode = true\nbare = false\nlogallrefupdates = false\n";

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
    if input.changed_files.iter().all(|path| outside_graph(path)) {
        return Ok(SnapshotPreparation::NotApplicable(
            "no graph-applicable files",
        ));
    }
    let prepared = prepare(input, &options);
    check(options.cancelled)?;
    Ok(match prepared {
        Ok(binding) => SnapshotPreparation::Ready(std::sync::Arc::new(binding)),
        Err(error) => SnapshotPreparation::Unavailable(error),
    })
}

fn prepare(
    input: &ReviewInput,
    options: &SnapshotOptions<'_>,
) -> Result<SnapshotBinding, &'static str> {
    if !is_git_object_id(&input.base_sha) || !is_git_object_id(&input.head_sha) {
        return Err("invalid pinned object identity");
    }
    let source = absolute_canonical(Path::new(&input.cwd))?;
    let repo = absolute_canonical(Path::new(&input.repo))?;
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
        [&source, &repo],
    )?;
    let owned = tempfile::Builder::new()
        .prefix("revu-gitnexus-snapshot-")
        .tempdir_in(options.tmp)
        .map_err(|_| "snapshot directory unavailable")?;
    let root = owned
        .path()
        .canonicalize()
        .map_err(|_| "snapshot directory unavailable")?;
    let stamp = dir_stamp(&root).ok_or("snapshot directory unavailable")?;
    let env = environment(&root, path)?;
    let git = Git::new(&env);
    // Git::new removes inherited GIT_* values. Pass security-critical options
    // explicitly below and use the clean isolated HOME in all commands.
    let mut budget = Budget::new(options.cancelled);
    let run =
        |budget: &mut Budget<'_>, cwd: &Path, args: &[&str]| budget.git(&git, cwd, args, None);
    let source_type = run(&mut budget, &source, &["rev-parse", "--show-toplevel"])?;
    if Path::new(source_type.trim()) != source {
        return Err("snapshot source worktree mismatch");
    }
    let git_common = run(
        &mut budget,
        &source,
        &["rev-parse", "--path-format=absolute", "--git-common-dir"],
    )?;
    let repo_common = run(
        &mut budget,
        &repo,
        &["rev-parse", "--path-format=absolute", "--git-common-dir"],
    )?;
    if fs::canonicalize(git_common.trim()).ok() != fs::canonicalize(repo_common.trim()).ok()
        || git_common.trim().is_empty()
    {
        return Err("snapshot source repository mismatch");
    }
    if !missing(&Path::new(repo_common.trim()).join("objects/info/alternates")) {
        return Err("snapshot object alternates rejected");
    }
    if run(&mut budget, &source, &["rev-parse", "HEAD"])?.trim() != input.head_sha {
        return Err("snapshot source worktree/head/tree mismatch");
    }
    let tree = run(&mut budget, &source, &["rev-parse", "HEAD^{tree}"])?
        .trim()
        .to_owned();
    if !is_git_object_id(&tree) {
        return Err("snapshot tree unavailable");
    }
    let leaves = parse_leaves(&run(
        &mut budget,
        &source,
        &["ls-tree", "-rlz", "--full-tree", &input.head_sha],
    )?)?;
    let graph = root.join("graph");
    let template = format!("--template={}", path_text(&root.join("template"))?);
    run(
        &mut budget,
        &root,
        &[
            "-c",
            "protocol.file.allow=always",
            "clone",
            "--local",
            "--no-hardlinks",
            "--no-checkout",
            &template,
            "--",
            path_text(&repo)?,
            path_text(&graph)?,
        ],
    )?;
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
    fs::write(graph.join(".git/config"), CONFIG).map_err(|_| "snapshot config unavailable")?;
    for (label, revision) in [
        ("snapshot missing base commit", &input.base_sha),
        ("snapshot missing head commit", &input.head_sha),
    ] {
        if run(
            &mut budget,
            &graph,
            &["rev-parse", "--verify", &format!("{revision}^{{commit}}")],
        )
        .map_err(|_| label)?
        .trim()
            != revision
        {
            return Err(label);
        }
    }
    run(
        &mut budget,
        &graph,
        &["update-ref", "--no-deref", "HEAD", &input.head_sha],
    )?;
    run(&mut budget, &graph, &["read-tree", &input.head_sha])?;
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
    let mut binding = SnapshotBinding {
        identity: SnapshotIdentity {
            version: 1,
            source_repo: repo,
            head_sha: input.head_sha.clone(),
            tree_oid: tree,
            analyzer_identity: String::new(),
        },
        source,
        base: input.base_sha.clone(),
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
        ingestion: None,
        live: AtomicBool::new(true),
        owned: Mutex::new(Some(OwnedSnapshot {
            dir: owned,
            reviewer: None,
        })),
    };
    binding.verify_source(&git, &mut budget)?;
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
    budget.deadline = Instant::now() + SNAPSHOT_PREPARE_TIMEOUT;
    budget.output -= output.len() + stderr_bytes;
    binding.verify_source(&git, &mut budget)?;
    let metadata = binding.read_metadata()?;
    binding.identity.analyzer_identity =
        compatibility(&binding.analyzer, &metadata, &input.head_sha)?;
    binding.ingestion = ingestion(&metadata["fileHashes"]);
    binding.metadata = metadata;
    Ok(binding)
}

impl SnapshotBinding {
    pub fn identity(&self) -> &SnapshotIdentity {
        &self.identity
    }
    pub fn cache_identity(&self) -> Option<String> {
        let deadline = Instant::now() + Duration::from_secs(10);
        let cancelled = || !self.is_usable();
        let cancel = Some(&cancelled as &dyn Fn() -> bool);
        let mut owned = self.session_lock(deadline, cancel).ok()?;
        let mut budget = Budget {
            deadline,
            output: SNAPSHOT_MAX_OUTPUT_BYTES,
            cancelled: cancel,
        };
        if self.validate(&Git::new(&self.env), &mut budget).is_err() {
            owned.as_mut()?.reviewer = None;
            return None;
        }
        self.is_usable().then(|| self.identity.digest())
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
            && input.head_sha == self.identity.head_sha
            && input.base_sha == self.base
            && fs::canonicalize(&input.repo).ok().as_ref() == Some(&self.identity.source_repo)
            && fs::canonicalize(&input.cwd).ok().as_ref() == Some(&self.source)
    }
    pub fn dispose(&self) -> io::Result<()> {
        self.live.store(false, Ordering::Release);
        let mut owned = self
            .owned
            .lock()
            .map_err(|_| io::Error::other("snapshot ownership unavailable"))?;
        let Some(OwnedSnapshot { dir, reviewer }) = owned.take() else {
            return Ok(());
        };
        drop(reviewer);
        if dir_stamp(&self.root) == Some(self.stamp) {
            dir.close()
        } else {
            let _ = dir.keep();
            Err(io::Error::other("snapshot ownership uncertain"))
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
        let deadline = Instant::now() + timeout;
        let cancelled = || !self.is_usable() || cancelled();
        let cancel = Some(&cancelled as &dyn Fn() -> bool);
        let args = self.route_arguments(method, arguments)?;
        let mut owned = self.session_lock(deadline, cancel)?;
        let slot = &mut owned.as_mut().expect("owned snapshot").reviewer;
        if slot.as_ref().is_some_and(ReviewerSession::closed) {
            *slot = None;
        }
        let mut budget = Budget {
            deadline,
            output: SNAPSHOT_MAX_OUTPUT_BYTES,
            cancelled: cancel,
        };
        let git = Git::new(&self.env);
        if slot.is_none() {
            // Establish content identity once. Later calls detect mutations by
            // checking inode/ctime as well as size, mtime and path containment.
            let stamps = self.validate_stamped(&git, &mut budget)?;
            *slot = Some(ReviewerSession::new(self, stamps)?);
        }
        let session = slot.as_mut().expect("reviewer session");
        let result = (|| {
            self.validate_reviewer(&git, &mut budget, &session.stamps)?;
            let value = session.call(method, args, deadline, &cancelled);
            if value
                .as_ref()
                .is_err_and(|err| err.is::<ReviewerInventoryMismatch>())
            {
                self.live.store(false, Ordering::Release);
            }
            let valid = self.validate_reviewer(&git, &mut budget, &session.stamps);
            let value = value?;
            valid?;
            Ok(value)
        })();
        if result.is_err() {
            *slot = None;
        }
        result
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
        let mut owned = self.session_lock(deadline, cancel)?;
        // Risk analysis owns a separate session and may issue private DB writes.
        // Stop any idle reviewer connection before opening another process.
        owned.as_mut().expect("owned snapshot").reviewer = None;
        let git = Git::new(&self.env);
        let mut budget = Budget {
            deadline,
            output: SNAPSHOT_MAX_OUTPUT_BYTES,
            cancelled: cancel,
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
            if !inventory_matches(inventory, &self.graph, &self.identity.head_sha) {
                self.live.store(false, Ordering::Release);
                return Err("snapshot MCP inventory path/SHA mismatch".into());
            }
            work(&mut BoundSession { mcp, binding: self })
        })();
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
    ) -> io::Result<MutexGuard<'_, Option<OwnedSnapshot>>> {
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
        self.validate_stamped(git, budget).map(drop)
    }

    fn validate_stamped(
        &self,
        git: &Git,
        budget: &mut Budget<'_>,
    ) -> Result<ReviewerStamps, ProviderError> {
        self.validate_provenance(budget, |budget| self.verify_source(git, budget))
    }

    fn validate_reviewer(
        &self,
        git: &Git,
        budget: &mut Budget<'_>,
        expected: &ReviewerStamps,
    ) -> Result<(), ProviderError> {
        self.validate_provenance(budget, |budget| {
            let dirs = self.verify_graph_paths()?;
            if budget
                .git(git, &self.source, &["rev-parse", "HEAD"], None)?
                .trim()
                != self.identity.head_sha
                || dirs != expected.dirs
                || self.graph_stamps()? != expected.git
            {
                return Err("snapshot source or index changed");
            }
            for (leaf, stamp) in self.leaves.iter().zip(&expected.leaves) {
                budget.check()?;
                if safe_leaf(&self.graph, &leaf.path)?.map(FileStamp::from) != *stamp {
                    return Err("snapshot tracked source changed");
                }
            }
            Ok(())
        })
    }

    fn validate_provenance<T>(
        &self,
        budget: &mut Budget<'_>,
        verify: impl FnOnce(&mut Budget<'_>) -> Result<T, &'static str>,
    ) -> Result<T, ProviderError> {
        check(budget.cancelled)?;
        let result = verify(budget).and_then(|stamps| {
            (self.read_metadata()? == self.metadata)
                .then_some(stamps)
                .ok_or("snapshot metadata changed")
        });
        check(budget.cancelled)?;
        if Instant::now() >= budget.deadline {
            return Err(io::Error::new(
                io::ErrorKind::TimedOut,
                "snapshot validation deadline exceeded",
            )
            .into());
        }
        result.map_err(|_| {
            self.live.store(false, Ordering::Release);
            "snapshot graph provenance invalid".into()
        })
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
            map.insert("base_ref".into(), json!(self.base));
        }
        Ok(args)
    }

    fn verify_graph_paths(&self) -> Result<[(u64, u64); 4], &'static str> {
        if dir_stamp(&self.root) != Some(self.stamp) {
            return Err("snapshot ownership uncertain");
        }
        let dirs = self.graph_dirs()?;
        if !missing(&self.graph.join(".git/objects/info/alternates"))
            || read_suggestion_source(&self.graph, ".git/config", None).as_deref() != Some(CONFIG)
        {
            return Err("snapshot Git configuration changed");
        }
        Ok(dirs)
    }

    fn graph_dirs(&self) -> Result<[(u64, u64); 4], &'static str> {
        let mut stamps = [(0, 0); 4];
        for (stamp, path) in
            stamps
                .iter_mut()
                .zip(["", ".git", ".git/objects", ".git/objects/info"])
        {
            *stamp = dir_stamp(&self.graph.join(path)).ok_or("snapshot ownership uncertain")?;
        }
        Ok(stamps)
    }

    fn graph_stamps(&self) -> Result<[FileStamp; 2], &'static str> {
        let stamp = |path| {
            safe_leaf(&self.graph, path)?
                .map(FileStamp::from)
                .ok_or("snapshot Git file missing")
        };
        Ok([stamp(".git/HEAD")?, stamp(".git/index")?])
    }

    fn verify_source(
        &self,
        git: &Git,
        budget: &mut Budget<'_>,
    ) -> Result<ReviewerStamps, &'static str> {
        let dirs = self.verify_graph_paths()?;
        for (cwd, args, expected) in [
            (
                &self.source,
                vec!["rev-parse", "HEAD"],
                self.identity.head_sha.as_str(),
            ),
            (
                &self.source,
                vec!["rev-parse", "HEAD^{tree}"],
                self.identity.tree_oid.as_str(),
            ),
            (
                &self.graph,
                vec!["rev-parse", "HEAD"],
                self.identity.head_sha.as_str(),
            ),
            (
                &self.graph,
                vec!["write-tree"],
                self.identity.tree_oid.as_str(),
            ),
            (
                &self.graph,
                vec!["diff-files", "--raw", "--no-ext-diff", "--no-textconv"],
                "",
            ),
            (&self.graph, vec!["ls-files", "-d", "-z"], ""),
        ] {
            if budget.git(git, cwd, &args, None)?.trim() != expected {
                return Err("snapshot source or index changed");
            }
        }
        let git = self.graph_stamps()?;
        let mut leaves = Vec::with_capacity(self.leaves.len());
        for leaf in &self.leaves {
            budget.check()?;
            let meta = safe_leaf(&self.graph, &leaf.path)?;
            if leaf.materialized {
                // Bind the reusable stamp to the exact bytes this descriptor read.
                let stamp = FileStamp::from(meta.ok_or("snapshot tracked path changed")?);
                let file = fs::File::open(self.graph.join(&leaf.path))
                    .map_err(|_| "snapshot tracked path changed")?;
                let opened_stamp = || {
                    file.metadata()
                        .map(FileStamp::from)
                        .map_err(|_| "snapshot tracked path changed")
                };
                if stamp != opened_stamp()? {
                    return Err("snapshot tracked content changed");
                }
                let mut bytes = Vec::with_capacity(leaf.size);
                use std::io::Read;
                (&file)
                    .take((leaf.size + 1) as u64)
                    .read_to_end(&mut bytes)
                    .map_err(|_| "snapshot tracked path changed")?;
                if bytes.len() != leaf.size
                    || !matches_git_blob_id(&bytes, &leaf.oid)
                    || stamp != opened_stamp()?
                {
                    return Err("snapshot tracked content changed");
                }
                leaves.push(Some(stamp));
            } else if meta.is_some() {
                return Err("snapshot linked path materialized");
            } else {
                leaves.push(None);
            }
        }
        Ok(ReviewerStamps { dirs, git, leaves })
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
    pub fn call(&mut self, name: &str, args: Value) -> Result<Value, ProviderError> {
        Ok(self
            .mcp
            .call(name, self.binding.route_arguments(name, args)?)?)
    }
}

struct ReviewerStamps {
    dirs: [(u64, u64); 4],
    git: [FileStamp; 2],
    leaves: Vec<Option<FileStamp>>,
}

// One lazy, bounded MCP process per private snapshot, never a shared service.
// The worker owns the borrowed MCP cancellation callback and reaps on exit.
const REVIEWER_SESSION_TTL: Duration = Duration::from_secs(300);
const REVIEWER_SESSION_OUTPUT: usize = 128 * 1024;

#[derive(Debug, thiserror::Error)]
#[error("snapshot MCP inventory path/SHA mismatch")]
struct ReviewerInventoryMismatch;

struct ReviewerSession {
    requests: Option<mpsc::Sender<ReviewerRequest>>,
    shutdown: Arc<AtomicBool>,
    worker: Option<JoinHandle<()>>,
    stamps: ReviewerStamps,
    expires: Instant,
}

struct ReviewerRequest {
    method: String,
    arguments: Value,
    deadline: Instant,
    reply: mpsc::Sender<Result<Value, ProviderError>>,
}

impl ReviewerSession {
    fn new(binding: &SnapshotBinding, stamps: ReviewerStamps) -> io::Result<Self> {
        // The binding lock permits one in-flight request; no callers queue here.
        let (requests, incoming) = mpsc::channel();
        let shutdown = Arc::new(AtomicBool::new(false));
        let stopping = Arc::clone(&shutdown);
        let expires = Instant::now() + REVIEWER_SESSION_TTL;
        let worker = thread::Builder::new().spawn({
            let command = binding.command("mcp");
            let graph = binding.graph.clone();
            let head = binding.identity.head_sha.clone();
            move || Self::serve(command, graph, head, incoming, &stopping, expires)
        })?;
        Ok(Self {
            requests: Some(requests),
            shutdown,
            worker: Some(worker),
            stamps,
            expires,
        })
    }

    fn serve(
        mut command: Command,
        graph: PathBuf,
        head: String,
        incoming: mpsc::Receiver<ReviewerRequest>,
        stopping: &AtomicBool,
        expires: Instant,
    ) {
        let deadline = std::cell::Cell::new(expires);
        let cancelled = || stopping.load(Ordering::Acquire) || Instant::now() >= deadline.get();
        let mut mcp = None;
        while let Ok(request) =
            incoming.recv_timeout(expires.saturating_duration_since(Instant::now()))
        {
            deadline.set(request.deadline.min(expires));
            let result = (|| -> Result<Value, ProviderError> {
                if mcp.is_none() {
                    let mut session = McpSession::start(
                        &mut command,
                        expires.saturating_duration_since(Instant::now()),
                        REVIEWER_SESSION_OUTPUT,
                        Some(&cancelled),
                    )?;
                    let inventory = session.call("list_repos", json!({}))?;
                    if !inventory_matches(inventory, &graph, &head) {
                        return Err(ReviewerInventoryMismatch.into());
                    }
                    mcp = Some(session);
                }
                Ok(mcp
                    .as_mut()
                    .expect("initialized session")
                    .call(&request.method, request.arguments)?)
            })();
            let failed = result.is_err();
            if request.reply.send(result).is_err() || failed || cancelled() {
                break;
            }
        }
    }

    fn closed(&self) -> bool {
        Instant::now() >= self.expires
            || self
                .worker
                .as_ref()
                .is_some_and(|worker| worker.is_finished())
    }

    fn call(
        &self,
        method: &str,
        arguments: Value,
        deadline: Instant,
        cancelled: &dyn Fn() -> bool,
    ) -> Result<Value, ProviderError> {
        let (reply, incoming) = mpsc::channel();
        self.requests
            .as_ref()
            .expect("open session")
            .send(ReviewerRequest {
                method: method.to_owned(),
                arguments,
                deadline,
                reply,
            })?;
        loop {
            check(Some(cancelled))?;
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return Err(io::Error::new(
                    io::ErrorKind::TimedOut,
                    "snapshot reviewer request timed out",
                )
                .into());
            }
            match incoming.recv_timeout(remaining.min(Duration::from_millis(10))) {
                Ok(result) => return result,
                Err(mpsc::RecvTimeoutError::Timeout) => (),
                Err(error) => return Err(error.into()),
            }
        }
    }
}

impl Drop for ReviewerSession {
    fn drop(&mut self) {
        self.shutdown.store(true, Ordering::Release);
        // Disconnect the idle worker before waiting for its MCP process to reap.
        drop(self.requests.take());
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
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
        || receipt["cliVersion"] != "1.6.12"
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
            "1.6.12",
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
}
impl<'a> Budget<'a> {
    fn new(cancelled: Cancel<'a>) -> Self {
        Self {
            deadline: Instant::now() + SNAPSHOT_PREPARE_TIMEOUT,
            output: SNAPSHOT_MAX_OUTPUT_BYTES,
            cancelled,
        }
    }
    fn check(&self) -> Result<(), &'static str> {
        check(self.cancelled).map_err(|_| "snapshot preparation cancelled")?;
        if Instant::now() >= self.deadline {
            return Err("snapshot deadline exceeded");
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
        self.check()?;
        let mut secure = vec![
            "--no-optional-locks",
            "--no-replace-objects",
            "-c",
            "core.hooksPath=/dev/null",
            "-c",
            "core.fsmonitor=false",
            "-c",
            "protocol.allow=never",
            "-c",
            "core.attributesFile=/dev/null",
            "-c",
            "credential.helper=",
        ];
        secure.extend_from_slice(args);
        let bytes = git
            .bytes(
                cwd,
                &secure,
                GitOptions {
                    stdin,
                    stdout_limit: Some(self.output),
                    stderr_limit: Some(self.output),
                    timeout: Some(self.deadline.saturating_duration_since(Instant::now())),
                    cancelled: self.cancelled,
                },
            )
            .map_err(|_| "snapshot Git command failed")?
            .ok_or("snapshot output exceeded limit")?;
        self.output -= bytes.len();
        String::from_utf8(bytes).map_err(|_| "snapshot Git response malformed")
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
fn trusted_path(path: &OsStr, excluded: [&Path; 2]) -> Result<std::ffi::OsString, &'static str> {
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
fn safe_leaf(root: &Path, relative: &str) -> Result<Option<fs::Metadata>, &'static str> {
    let mut path = root.to_path_buf();
    let mut parts = relative.split('/').peekable();
    while let Some(part) = parts.next() {
        path.push(part);
        match fs::symlink_metadata(&path) {
            Ok(meta) if parts.peek().is_some() && meta.is_dir() => {}
            Ok(meta) if parts.peek().is_none() && meta.is_file() => return Ok(Some(meta)),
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
