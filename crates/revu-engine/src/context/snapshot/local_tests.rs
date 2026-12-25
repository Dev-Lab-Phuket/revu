use super::*;
use crate::{
    context::mcp::unwrap_result,
    input::git::local::{
        PrepareContext, prepare_all_changes_input, prepare_branch_input, prepare_commit_input,
        prepare_staged_input,
    },
};

struct Fixture {
    _tmp: tempfile::TempDir,
    repo: PathBuf,
    tmp: PathBuf,
    env: ChildEnv,
    git: Git,
    no_lazy_fetch: bool,
}

impl Fixture {
    fn new() -> Self {
        Self::with_object_format("sha1")
    }

    fn with_object_format(format: &str) -> Self {
        let owned = tempfile::tempdir().unwrap();
        let root = owned.path().canonicalize().unwrap();
        let repo = root.join("source");
        let tmp = root.join("scratch");
        fs::create_dir(&repo).unwrap();
        fs::create_dir(&tmp).unwrap();
        let env = environment(&root, std::env::var_os("PATH").unwrap()).unwrap();
        let git = Git::new(&env);
        let no_lazy_fetch = Budget::new(None).probe_no_lazy_fetch(&git, &root).unwrap();
        let fixture = Self {
            _tmp: owned,
            repo,
            tmp,
            env,
            git,
            no_lazy_fetch,
        };
        fixture.run(
            &fixture.repo,
            &["init", "-q", "-b", "main", "--object-format", format],
        );
        fixture
    }

    fn budget(&self) -> Budget<'static> {
        Budget {
            no_lazy_fetch: self.no_lazy_fetch,
            ..Budget::new(None)
        }
    }

    fn run(&self, cwd: &Path, args: &[&str]) -> String {
        self.budget()
            .git(&self.git, cwd, args, None)
            .unwrap()
            .trim()
            .to_owned()
    }

    fn analyzer(&self) -> SnapshotAnalyzer {
        let runtime = Command::new("python3")
            .env_clear()
            .envs(&self.env)
            .args(["-I", "-S", "-c", "import sys; print(sys.executable)"])
            .output()
            .unwrap();
        assert!(runtime.status.success());
        let node = Path::new(String::from_utf8(runtime.stdout).unwrap().trim())
            .canonicalize()
            .unwrap();
        let cli = self.tmp.join("gitnexus-fake.py");
        fs::write(
            &cli,
            include_str!("../../../tests/fixtures/providers_context/gitnexus-fake.py")
                .replace("api.ts", "api.js"),
        )
        .unwrap();
        SnapshotAnalyzer {
            node,
            cli,
            compatibility: "fixture".into(),
        }
    }

    fn context(&self) -> PrepareContext<'_> {
        PrepareContext {
            git: &self.git,
            tmp: &self.tmp,
            options: GitOptions::default(),
            diagnostic: &|_| {},
        }
    }

    fn commit(&self, text: &str) -> String {
        fs::write(self.repo.join("api.js"), text).unwrap();
        self.run(&self.repo, &["add", "--", "api.js"]);
        self.run(
            &self.repo,
            &[
                "-c",
                "user.name=Fixture",
                "-c",
                "user.email=fixture@example.invalid",
                "commit",
                "-qm",
                "fixture",
            ],
        );
        self.run(&self.repo, &["rev-parse", "HEAD"])
    }

    fn local(
        &self,
        prepared: &crate::input::git::local::PreparedInput,
        repo: &Path,
    ) -> LocalComparison {
        let mut prepared_input = prepared.input.clone();
        prepared_input.repo = "fixture/project".into();
        // The CLI assigns the logical key to both pinned and selected input.
        assert!(prepared.local_comparison(&prepared_input, repo).is_none());
        prepared.local_comparison(&prepared.input, repo).unwrap()
    }

    fn clone(&self, name: &str) -> PathBuf {
        let target = self.tmp.join(name);
        self.run(
            &self.tmp,
            &[
                "-c",
                "protocol.file.allow=always",
                "clone",
                "--local",
                "--no-hardlinks",
                "--no-checkout",
                "--template=",
                self.repo.to_str().unwrap(),
                target.to_str().unwrap(),
            ],
        );
        target
    }
}

#[test]
fn gitnexus_snapshot_ignores_reviewed_checkout_conversions() {
    let f = Fixture::new();
    fs::write(
        f.repo.join(".gitattributes"),
        "*.js text eol=crlf ident filter=lfs working-tree-encoding=UTF-16\n",
    )
    .unwrap();
    f.run(&f.repo, &["add", "--", ".gitattributes"]);
    let source = "export function baseSymbol() {} // $Id$\n";
    fs::create_dir_all(f.repo.join(".git/info")).unwrap();
    fs::write(f.repo.join(".git/info/attributes"), RAW_ATTRIBUTES).unwrap();
    let head = f.commit(source);
    let prepared = prepare_commit_input(f.context(), &f.repo, &head).unwrap();
    let binding = ready(
        prepare_local_snapshot(
            &f.local(&prepared, &f.repo),
            SnapshotOptions {
                analyzer: &f.analyzer(),
                host_env: &f.env,
                tmp: &f.tmp,
                cancelled: None,
            },
        )
        .unwrap(),
    );
    assert_eq!(
        fs::read_to_string(binding.graph.join("api.js")).unwrap(),
        source
    );
    binding.dispose().unwrap();
    prepared.cleanup(&f.git).unwrap();
}

#[test]
fn gitnexus_snapshot_accepts_long_listings_metadata_and_analyzer_progress() {
    let f = Fixture::new();
    let name = |index: usize| format!("{}{index}.js", "n".repeat(200));
    for index in 0..5_000 {
        fs::write(f.repo.join(name(index)), "").unwrap();
    }
    f.run(&f.repo, &["add", "--all"]);
    f.commit("export function baseSymbol() {}\n");
    let head = f.commit("export function baseSymbol() { return 1; }\n");
    let prepared = prepare_commit_input(f.context(), &f.repo, &head).unwrap();
    let analyzer = f.analyzer();
    // Record every file, as GitNexus does, after printing more than either
    // pipe can hold.
    let script = fs::read_to_string(&analyzer.cli)
        .unwrap()
        .replace(
            "    storage.mkdir()\n",
            "    for stream in (sys.stdout, sys.stderr):\n        stream.write('progress\\r' * (1 << 18))\n    storage.mkdir()\n",
        )
        .replace(
            "fileHashes=hashes",
            "fileHashes={p: 'a' * 64 for p in subprocess.check_output(['git', 'ls-files', '-z'], text=True).split('\\0') if p}",
        );
    fs::write(&analyzer.cli, script).unwrap();
    let binding = ready(
        prepare_local_snapshot(
            &f.local(&prepared, &f.repo),
            SnapshotOptions {
                analyzer: &analyzer,
                host_env: &f.env,
                tmp: &f.tmp,
                cancelled: None,
            },
        )
        .unwrap(),
    );
    let limit = SNAPSHOT_MAX_OUTPUT_BYTES as u64;
    let listing = f.budget().list_tree(&f.git, &f.repo, "HEAD").unwrap().len();
    let metadata = fs::metadata(binding.root.join("storage/gitnexus.json")).unwrap();
    assert!(listing as u64 > limit && metadata.len() > limit);
    assert_eq!(
        binding.preparation_diagnostics()["analyzerOutputBytes"],
        2 * 9 * (1 << 18)
    );
    assert!(binding.ingested(&name(4_999)));
    assert!(binding.cache_identity().is_some());
    // A larger graph still gets full content validation.
    fs::write(binding.graph.join(name(4_999)), "changed").unwrap();
    assert!(binding.cache_identity().is_none());
    binding.dispose().unwrap();
    prepared.cleanup(&f.git).unwrap();
}

#[test]
fn gitnexus_session_keeps_results_when_the_operation_uses_its_deadline() {
    let f = Fixture::new();
    let head = f.commit("export function baseSymbol() {}\n");
    let prepared = prepare_commit_input(f.context(), &f.repo, &head).unwrap();
    let binding = ready(
        prepare_local_snapshot(
            &f.local(&prepared, &f.repo),
            SnapshotOptions {
                analyzer: &f.analyzer(),
                host_env: &f.env,
                tmp: &f.tmp,
                cancelled: None,
            },
        )
        .unwrap(),
    );
    let run = |tamper: bool| {
        binding.with_session(Duration::from_secs(5), 64 * 1024, None, |session| {
            std::thread::sleep(session.remaining());
            assert!(session.call("detect_changes", json!({})).is_err());
            if tamper {
                fs::write(binding.graph.join("api.js"), "changed").unwrap();
            }
            Ok("completed before the deadline")
        })
    };
    assert_eq!(run(false).unwrap(), "completed before the deadline");
    // The extra validation time never admits results from a changed graph.
    assert!(run(true).is_err());
    assert!(!binding.is_usable());
    binding.dispose().unwrap();
    prepared.cleanup(&f.git).unwrap();
}

#[test]
fn gitnexus_local_comparison_uses_merge_base_historical_parent_and_empty_tree() {
    let f = Fixture::new();
    let root = f.commit("export function root() {}\n");
    f.run(&f.repo, &["branch", "other"]);
    let historic = f.commit("export function historic() {}\n");
    f.run(&f.repo, &["switch", "-q", "other"]);
    f.commit("export function other() {}\n");
    let head = f.commit("export function head() {}\n");
    let branch = prepare_branch_input(f.context(), &f.repo, Some("main")).unwrap();
    assert_eq!(
        (&branch.input.base_sha, &branch.input.head_sha),
        (&root, &head)
    );
    let commit = prepare_commit_input(f.context(), &f.repo, &historic).unwrap();
    assert_eq!(
        (&commit.input.base_sha, &commit.input.head_sha),
        (&root, &historic)
    );
    let initial = prepare_commit_input(f.context(), &f.repo, &root).unwrap();
    assert!(prepare_commit_input(f.context(), &f.repo, "missing-revision").is_err());
    let graph = f.clone("graph");
    for prepared in [branch, commit, initial] {
        let local = f.local(&prepared, &f.repo);
        let mut budget = f.budget();
        let source = prepared.cwd();
        let comparison = Comparison::resolve(
            &f.git,
            &mut budget,
            local.input(),
            &f.repo,
            source,
            Some(&local.reviewed_tree),
        )
        .unwrap();
        let endpoints = comparison
            .private_endpoints(&f.git, &mut budget, source, &graph)
            .unwrap();
        assert_eq!(endpoints.base, prepared.input.base_sha);
        assert_eq!(endpoints.head, prepared.input.head_sha);
        if endpoints.head == root {
            assert_eq!(f.run(&graph, &["cat-file", "-t", &endpoints.base]), "tree");
            let diff = f.run(
                &graph,
                &["diff", "--name-only", &endpoints.base, &endpoints.head],
            );
            assert_eq!(diff, "api.js");
        }
        prepared.cleanup(&f.git).unwrap();
    }
}

#[test]
fn gitnexus_local_comparison_transfers_linked_index_tree_without_source_writes() {
    let f = Fixture::new();
    let head = f.commit("export function base() {}\n");
    let graph = f.clone("force-missing-objects");
    let linked = f.tmp.join("linked");
    f.run(
        &f.repo,
        &[
            "worktree",
            "add",
            "--detach",
            "-q",
            linked.to_str().unwrap(),
            &head,
        ],
    );
    fs::write(linked.join("api.js"), "export function staged() {}\n").unwrap();
    fs::write(linked.join("new.js"), "export function added() {}\n").unwrap();
    f.run(&linked, &["add", "api.js", "new.js"]);
    fs::write(linked.join("api.js"), "export function finalImage() {}\n").unwrap();
    fs::write(linked.join("decoy.js"), "export function decoy() {}\n").unwrap();
    let staged = prepare_staged_input(f.context(), &linked).unwrap();
    let all = prepare_all_changes_input(f.context(), &linked).unwrap();
    assert_ne!(staged.reviewed_tree, all.reviewed_tree);
    for (mut prepared, marker) in [(staged, "staged"), (all, "finalImage")] {
        prepared.input.repo = "fixture/project".into();
        let local = prepared.local_comparison(&prepared.input, &linked).unwrap();
        let source = prepared.cwd();
        let index_path = |cwd| {
            f.run(
                cwd,
                &["rev-parse", "--path-format=absolute", "--git-path", "index"],
            )
        };
        let source_index = fs::read(index_path(source)).unwrap();
        let linked_index = fs::read(index_path(&linked)).unwrap();
        let common = f.run(
            source,
            &["rev-parse", "--path-format=absolute", "--git-common-dir"],
        );
        let before_refs = f.run(source, &["show-ref"]);
        let before_objects = f.run(source, &["count-objects", "-v"]);
        let mut budget = f.budget();
        let comparison = Comparison::resolve(
            &f.git,
            &mut budget,
            local.input(),
            &linked,
            source,
            Some(&local.reviewed_tree),
        )
        .unwrap();
        assert!(comparison.matches(local.input(), &linked));
        assert!(
            budget
                .git(&f.git, &graph, &["cat-file", "-e", &comparison.tree], None)
                .is_err()
        );
        let endpoints = comparison
            .private_endpoints(&f.git, &mut budget, source, &graph)
            .unwrap();
        let again = comparison
            .private_endpoints(&f.git, &mut budget, source, &graph)
            .unwrap();
        assert_eq!(endpoints.head, again.head);
        assert_ne!(endpoints.head, head);
        assert_eq!(endpoints.base, head);
        assert_eq!(
            f.run(&graph, &["ls-tree", "--name-only", &endpoints.head]),
            "api.js\nnew.js"
        );
        assert!(
            f.run(&graph, &["show", &format!("{}:api.js", endpoints.head)])
                .contains(marker)
        );
        assert_eq!(
            f.run(&graph, &["show", &format!("{}:new.js", endpoints.head)]),
            "export function added() {}"
        );
        assert_eq!(source_index, fs::read(index_path(source)).unwrap());
        assert_eq!(linked_index, fs::read(index_path(&linked)).unwrap());
        assert_eq!(f.run(source, &["show-ref"]), before_refs);
        assert_eq!(f.run(source, &["count-objects", "-v"]), before_objects);
        assert!(
            !Path::new(&common)
                .join("objects")
                .join(&endpoints.head[..2])
                .join(&endpoints.head[2..])
                .exists()
        );
        f.run(source, &["read-tree", "HEAD"]);
        assert!(
            comparison
                .verify_source(&f.git, &mut budget, source)
                .is_err()
        );
        prepared.cleanup(&f.git).unwrap();
    }
}

fn ready(preparation: SnapshotPreparation) -> std::sync::Arc<SnapshotBinding> {
    match preparation {
        SnapshotPreparation::Ready(binding) => binding,
        SnapshotPreparation::Unavailable(reason) | SnapshotPreparation::NotApplicable(reason) => {
            panic!("{reason}")
        }
    }
}

#[test]
fn gitnexus_snapshot_preserves_sha256_for_historical_and_staged_comparisons() {
    let f = Fixture::with_object_format("sha256");
    let base = f.commit("export const value = 1;\n");
    let head = f.commit("export const value = 2;\n");
    let historical = prepare_commit_input(f.context(), &f.repo, &head).unwrap();
    fs::write(f.repo.join("api.js"), "export const value = 3;\n").unwrap();
    f.run(&f.repo, &["add", "api.js"]);
    let staged = prepare_staged_input(f.context(), &f.repo).unwrap();
    f.run(&f.repo, &["config", "user.name", "not-private-config"]);
    let analyzer = f.analyzer();
    for (prepared, private_base, value) in [(historical, &base, 2), (staged, &head, 3)] {
        let local = f.local(&prepared, &f.repo);
        let binding = ready(
            prepare_local_snapshot(
                &local,
                SnapshotOptions {
                    analyzer: &analyzer,
                    host_env: &f.env,
                    tmp: &f.tmp,
                    cancelled: None,
                },
            )
            .unwrap(),
        );
        assert_eq!(binding.identity().head_sha, head);
        assert_eq!(binding.identity().tree_oid.len(), 64);
        assert_eq!(&binding.endpoints.base, private_base);
        assert_eq!(binding.endpoints.head.len(), 64);
        assert_eq!(binding.identity().tree_oid, local.reviewed_tree);
        assert_eq!(
            f.run(&binding.graph, &["rev-parse", "--show-object-format"]),
            "sha256"
        );
        assert_eq!(
            fs::read_to_string(binding.graph.join("api.js")).unwrap(),
            format!("export const value = {value};\n")
        );
        let config = binding.graph.join(".git/config");
        assert!(
            !fs::read_to_string(&config)
                .unwrap()
                .contains("not-private-config")
        );
        binding.validate_cached(None).unwrap();
        fs::write(config, CONFIG).unwrap();
        assert!(binding.validate_cached(None).is_err());
        assert!(!binding.is_usable());
        prepared.cleanup(&f.git).unwrap();
    }
}

#[test]
fn gitnexus_snapshot_pr_on_legacy_git_rejects_promisor_config() {
    use std::os::unix::fs::PermissionsExt;

    let f = Fixture::new();
    f.commit("export const value = 1;\n");
    let head = f.commit("export const value = 2;\n");
    let prepared = prepare_commit_input(f.context(), &f.repo, &head).unwrap();
    let mut input = prepared.input.clone();
    input.mode = ReviewMode::Pr;
    input.repo = f.repo.to_str().unwrap().to_owned();
    let analyzer = f.analyzer();
    let bin = f.tmp.join("legacy-bin");
    fs::create_dir(&bin).unwrap();
    let git = bin.join("git");
    // Model the older global option parser, delegating every other command to Git.
    fs::write(
        &git,
        r#"#!/bin/sh
for arg do
    if [ "$arg" = --no-lazy-fetch ]; then
        printf '%s\n' 'unknown option: --no-lazy-fetch' >&2
        exit 129
    fi
done
PATH=${PATH#*:}
export PATH
exec git "$@"
"#,
    )
    .unwrap();
    fs::set_permissions(&git, fs::Permissions::from_mode(0o700)).unwrap();
    let mut env = f.env.clone();
    let path = std::env::join_paths(
        std::iter::once(bin).chain(std::env::split_paths(&f.env[OsStr::new("PATH")])),
    )
    .unwrap();
    env.insert("PATH".into(), path);
    let snapshot = || {
        prepare_snapshot(
            &input,
            SnapshotOptions {
                analyzer: &analyzer,
                host_env: &env,
                tmp: &f.tmp,
                cancelled: None,
            },
        )
        .unwrap()
    };
    let binding = ready(snapshot());
    assert!(!binding.no_lazy_fetch);
    assert_eq!(binding.identity().head_sha, head);
    binding.validate_cached(None).unwrap();

    // No network setup: declare a promisor in an included file in the common dir.
    f.run(&f.repo, &["config", "include.path", "promisor-config"]);
    let config = f.repo.join(".git/promisor-config");
    for contents in [
        "[remote \"origin\"]\n    promisor = true\n",
        "[extensions]\n    partialClone = origin\n",
    ] {
        fs::write(&config, contents).unwrap();
        assert!(matches!(
            snapshot(),
            SnapshotPreparation::Unavailable(
                "snapshot legacy Git cannot disable lazy fetching for promisor sources"
            )
        ));
    }
    assert!(binding.validate_cached(None).is_err());
    assert!(!binding.is_usable());
    prepared.cleanup(&f.git).unwrap();
}

#[test]
fn gitnexus_unavailable_git_callers_are_not_counted() {
    use crate::{
        context::{
            ContextProvider, GitContextProvider,
            gitnexus::{GitNexusContextProvider, diagnostics::GraphMeasurements},
        },
        input::{
            chunk::CallerStatus,
            git::callers::{CallerSymbol, EvidenceLimits, EvidenceRequest},
        },
    };

    let f = Fixture::new();
    let head = f.commit("export function baseSymbol() {}\n");
    let prepared = prepare_commit_input(f.context(), &f.repo, &head).unwrap();
    let measurements = std::sync::Arc::new(GraphMeasurements::default());
    measurements.snapshot(&SnapshotPreparation::Unavailable(
        "snapshot analyzer unavailable",
    ));
    let provider = GitNexusContextProvider::new(
        GitContextProvider::new(&f.env),
        None,
        None,
        5,
        Default::default(),
    )
    .with_measurements(measurements.clone());
    let request = EvidenceRequest {
        input: &prepared.input,
        files: &prepared.input.changed_files,
        symbols: &[],
        symbols_complete: false,
        chunk: None,
        limits: EvidenceLimits {
            max_symbols: 4,
            max_sites_per_symbol: 4,
            max_bytes: 4096,
        },
        cancelled: None,
        risk_report: None,
    };
    let missing = provider
        .caller_evidence(EvidenceRequest {
            files: &[],
            ..request
        })
        .unwrap();
    assert_eq!(missing.status, CallerStatus::Unavailable);
    let stats = || serde_json::to_value(measurements.read().unwrap()).unwrap();
    assert!(stats().get("callers").is_none());

    let symbols = [CallerSymbol {
        file: "api.js".into(),
        symbol: "baseSymbol".into(),
        line: 1,
    }];
    let fallback = provider
        .caller_evidence(EvidenceRequest {
            symbols: &symbols,
            ..request
        })
        .unwrap();
    assert_eq!(fallback.status, CallerStatus::Partial);
    assert_eq!(stats()["callers"]["git_fallback"], 1);
    prepared.cleanup(&f.git).unwrap();
}

#[test]
#[ignore = "requires a host-installed GitNexus 1.6.12; runs entirely in disposable repositories"]
fn gitnexus_local_installed_snapshot_binding() {
    let f = Fixture::new();
    let root = f.commit(
        "export function target() { return 1; }\nexport function caller() { return target(); }\n",
    );
    let mut first = prepare_commit_input(f.context(), &f.repo, &root).unwrap();
    first.input.repo = "fixture/project".into();
    fs::write(
        f.repo.join("api.js"),
        "export function patched() { return 2; }\nexport function caller() { return patched(); }\n",
    )
    .unwrap();
    f.run(&f.repo, &["add", "api.js"]);
    fs::write(f.repo.join("untracked.js"), "export function decoy() {}\n").unwrap();
    let mut patch = prepare_staged_input(f.context(), &f.repo).unwrap();
    patch.input.repo = "fixture/project".into();
    let mut keys = Vec::new();
    for (prepared, symbol, other) in [(first, "target", "patched"), (patch, "patched", "target")] {
        let local = prepared.local_comparison(&prepared.input, &f.repo).unwrap();
        let analyzer = resolve_local_snapshot_analyzer(&local, &f.env).unwrap();
        let snapshot = || {
            prepare_local_snapshot(
                &local,
                SnapshotOptions {
                    analyzer: &analyzer,
                    host_env: &f.env,
                    tmp: &f.tmp,
                    cancelled: None,
                },
            )
            .unwrap()
        };
        let binding = match snapshot() {
            SnapshotPreparation::Ready(binding) => binding,
            SnapshotPreparation::Unavailable(reason)
            | SnapshotPreparation::NotApplicable(reason) => panic!("{reason}"),
        };
        assert!(binding.matches(local.input()));
        assert_eq!(binding.identity().head_sha, root);
        assert!(binding.ingested("api.js"));
        assert!(!binding.graph.join("untracked.js").exists());
        let output = binding.with_session(
            Duration::from_secs(20),
            SNAPSHOT_MAX_OUTPUT_BYTES,
            None,
            |session| {
                let discovery = session.call("detect_changes", json!({}))?;
                let discovery = unwrap_result(discovery, None)?;
                let symbols = discovery["changed_symbols"]
                    .as_array()
                    .expect("changed symbols");
                let changed = symbols
                    .iter()
                    .find(|row| row["name"] == symbol)
                    .expect("exact changed symbol");
                assert!(symbols.iter().all(|row| row["name"] != other));
                let impact = session.call(
                    "impact",
                    json!({"target": symbol, "target_uid": changed["id"], "direction":"upstream"}),
                )?;
                let impact = unwrap_result(impact, None)?;
                assert_eq!(impact["target"]["name"], symbol);
                assert!(
                    impact["byDepth"]["1"].as_array().is_some_and(|rows| rows
                        .iter()
                        .any(|row| row["name"] == "caller" && row["filePath"] == "api.js")),
                    "{impact}"
                );
                Ok(())
            },
        );
        output.unwrap();
        let cancel = || false;
        let context = binding
            .call_reviewer(
                "context",
                json!({"name":symbol}),
                Duration::from_secs(20),
                &cancel,
            )
            .unwrap();
        let context = unwrap_result(context, None).unwrap();
        assert_eq!(context["symbol"]["name"], symbol);
        assert!(
            context["incoming"]["calls"]
                .as_array()
                .is_some_and(|rows| rows
                    .iter()
                    .any(|row| row["name"] == "caller" && row["filePath"] == "api.js")),
            "{context}"
        );
        assert!(
            binding
                .route_arguments("detect_changes", json!({"repo":"primary"}))
                .is_err()
        );
        let key = binding.cache_identity().expect("validated cache identity");
        let SnapshotPreparation::Ready(again) = snapshot() else {
            panic!("second snapshot unavailable")
        };
        assert_ne!(again.graph, binding.graph);
        assert_eq!(again.cache_identity().as_ref(), Some(&key));
        keys.push(key);
        binding.dispose().unwrap();
        assert!(!binding.root.exists());
        assert!(binding.cache_identity().is_none());
        drop(again);
        prepared.cleanup(&f.git).unwrap();
    }
    assert_ne!(keys[0], keys[1]);
}
