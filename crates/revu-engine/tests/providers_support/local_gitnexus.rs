use super::{Sandbox, callers, commit, env, fs, git, init, private_snapshot_fixture};
use revu_core::{
    child_env::ChildEnv,
    config::parse_config,
    types::{RiskPriority, Status},
};
use revu_engine::{
    context::{
        ContextProvider, GitContextProvider,
        gitnexus::GitNexusContextProvider,
        snapshot::{
            SnapshotAnalyzer, SnapshotBinding, SnapshotOptions, SnapshotPreparation,
            prepare_local_snapshot, resolve_local_snapshot_analyzer,
        },
    },
    input::git::{
        Git, GitOptions,
        callers::{CallerSymbol, EvidenceRequest},
        local::{
            LocalComparison, PrepareContext, PreparedInput, prepare_all_changes_input,
            prepare_branch_input, prepare_commit_input, prepare_staged_input,
        },
    },
    providers::{ContextProviders, build_context_provider},
};
use serde_json::{Value, json};
use std::{
    io,
    path::Path,
    sync::{Arc, atomic::AtomicBool},
};

fn api(path: &Path, symbol: &str, base: &str) {
    fs::write(
        path.join("api.ts"),
        format!("export function {symbol}() {{ return 42; }}\n// local-symbol {symbol}\n// local-base {base}\n"),
    )
    .unwrap();
    fs::write(
        path.join("caller.ts"),
        format!("import {{ {symbol} }} from './api';\nexport function callIt() {{ return {symbol}(); }}\n"),
    )
    .unwrap();
}

fn prepare_context<'a>(git: &'a Git, tmp: &'a Path) -> PrepareContext<'a> {
    PrepareContext {
        git,
        tmp,
        options: GitOptions::default(),
        diagnostic: &|_| {},
    }
}

fn snapshot(
    local: &LocalComparison,
    analyzer: &SnapshotAnalyzer,
    env: &ChildEnv,
    tmp: &Path,
) -> Arc<SnapshotBinding> {
    match prepare_local_snapshot(
        local,
        SnapshotOptions {
            analyzer,
            host_env: env,
            tmp,
            cancelled: None,
        },
    )
    .unwrap()
    {
        SnapshotPreparation::Ready(binding) => binding,
        SnapshotPreparation::Unavailable(reason) | SnapshotPreparation::NotApplicable(reason) => {
            panic!("snapshot not ready: {reason}")
        }
    }
}

fn graph_provider(
    env: &ChildEnv,
    binding: Option<Arc<SnapshotBinding>>,
) -> GitNexusContextProvider {
    GitNexusContextProvider::new(
        GitContextProvider::new(env),
        binding,
        None,
        1,
        Arc::new(AtomicBool::new(false)),
    )
}

fn select(prepared: &mut PreparedInput, repo: &Path) -> LocalComparison {
    prepared.input.repo = "fixture/local-project".into();
    let mut selected = prepared.input.clone();
    selected.changed_files.retain(|p| p == "api.ts");
    selected.hunks.retain(|h| h.file == "api.ts");
    assert_eq!(selected.changed_files, ["api.ts"]);
    assert!(!selected.hunks.is_empty());
    prepared.local_comparison(&selected, repo).unwrap()
}

fn composed(
    repo: &Path,
    env: &ChildEnv,
    binding: Arc<SnapshotBinding>,
    tools: bool,
) -> ContextProviders {
    let config = parse_config(
        "[context]\nprovider = 'gitnexus'\n[review]\nescalate_fan_in = 1\n",
        None,
        repo,
    )
    .unwrap();
    build_context_provider(
        &config,
        env,
        Some(SnapshotPreparation::Ready(binding)),
        Arc::new(AtomicBool::new(false)),
        tools,
        None,
    )
}

fn tool_result(provider: &ContextProviders, name: &str, args: Value) -> Value {
    let reply = provider
        .gitnexus_tools
        .as_ref()
        .unwrap()
        .run(name, args)
        .unwrap();
    assert_eq!(reply["ok"], true, "{reply}");
    serde_json::from_str(reply["result"].as_str().unwrap()).unwrap()
}

#[test]
fn providers_context_gitnexus_local_exact_modes_and_cache() {
    let (s, _, analyzer, registry) = private_snapshot_fixture();
    let repo = s.path("local");
    init(&s, &repo);
    let repo = repo.canonicalize().unwrap();
    let env = env(&s);
    let git_runner = Git::new(&env);
    let tmp = s.path("tmp").canonicalize().unwrap();
    let ctx = || prepare_context(&git_runner, &tmp);
    api(&repo, "rootSymbol", "empty");
    fs::create_dir(repo.join(".gitnexus")).unwrap();
    // The fixture's node is Python, so this marker would record a launch.
    let launched = s.path("source-launcher-ran");
    fs::write(
        repo.join(".gitnexus/run.cjs"),
        format!("open({:?}, 'w').write('unexpected')", launched),
    )
    .unwrap();
    let root = commit(&s, &repo, "root");
    git(&s, &repo, &["branch", "feature"]);
    git(&s, &repo, &["switch", "-qc", "history-side"]);
    api(&repo, "historicalSymbol", "rootSymbol");
    let second_parent = commit(&s, &repo, "second parent");
    git(&s, &repo, &["switch", "-q", "main"]);
    git(
        &s,
        &repo,
        &[
            "merge",
            "--no-ff",
            "-qm",
            "historical merge",
            "history-side",
        ],
    );
    let historical = git(&s, &repo, &["rev-parse", "HEAD"]);
    assert_eq!(git(&s, &repo, &["rev-parse", "HEAD^2"]), second_parent);
    api(&repo, "primarySentinel", "historicalSymbol");
    commit(&s, &repo, "primary sentinel");

    let linked = s.path("linked");
    git(
        &s,
        &repo,
        &["worktree", "add", "-q", linked.to_str().unwrap(), "feature"],
    );
    let linked = linked.canonicalize().unwrap();
    api(&linked, "branchSymbol", "rootSymbol");
    let head = commit(&s, &linked, "feature head");
    api(&linked, "stagedSymbol", "branchSymbol");
    fs::write(
        linked.join("addition.ts"),
        "export function stagedAddition() {}\n",
    )
    .unwrap();
    git(&s, &linked, &["add", "api.ts", "caller.ts", "addition.ts"]);
    api(&linked, "finalSymbol", "branchSymbol");
    fs::write(
        linked.join("untracked.ts"),
        "export function untrackedSentinel() {}\n",
    )
    .unwrap();
    let index = git(&s, &linked, &["ls-files", "--stage"]);
    let refs = git(&s, &repo, &["show-ref"]);

    let staged = prepare_staged_input(ctx(), &linked).unwrap();
    let all = prepare_all_changes_input(ctx(), &linked).unwrap();
    for patch in [&staged, &all] {
        assert!(patch.input.changed_files.contains(&"addition.ts".into()));
        assert!(!patch.cwd().join("untracked.ts").exists());
        assert!(patch.cwd().join("addition.ts").is_file());
    }
    assert_ne!(staged.reviewed_tree, all.reviewed_tree);
    let branch = prepare_branch_input(ctx(), &linked, Some("main")).unwrap();
    let commit = prepare_commit_input(ctx(), &linked, &historical).unwrap();
    let initial = prepare_commit_input(ctx(), &linked, &root).unwrap();
    assert!(prepare_commit_input(ctx(), &linked, "missing-local-ref").is_err());
    assert!(prepare_branch_input(ctx(), &linked, Some("missing-local-ref")).is_err());
    assert_eq!(branch.input.base_sha, root);
    assert_eq!(commit.input.base_sha, root);
    let mut keys = Vec::new();
    for (mut prepared, symbol, expected_head) in [
        (branch, "branchSymbol", &head),
        (commit, "historicalSymbol", &historical),
        (initial, "rootSymbol", &root),
        (staged, "stagedSymbol", &head),
        (all, "finalSymbol", &head),
    ] {
        let local = select(&mut prepared, &linked);
        assert_eq!(&local.input().head_sha, expected_head);
        let binding = snapshot(&local, &analyzer, &env, &tmp);
        assert_eq!(binding.identity().tree_oid, prepared.reviewed_tree);
        let disabled = composed(&repo, &env, binding.clone(), false);
        assert!(disabled.gitnexus_tools.is_none());
        let provider = composed(&repo, &env, binding.clone(), true);
        let report = provider.context.risk_report(local.input()).unwrap();
        assert_eq!(report.status, Status::Ok, "{symbol}: {:?}", report.notes);
        assert_eq!(report.entries.len(), 1);
        assert_eq!(report.entries[0].symbol, symbol);
        assert_eq!(report.entries[0].fan_in, 1);
        let evidence = provider
            .context
            .caller_evidence(callers(local.input()))
            .unwrap();
        assert!(evidence.graph_verified, "{symbol}: {evidence:?}");
        assert_eq!(evidence.symbols[0].sites[0].file, "caller.ts");
        assert!(evidence.symbols[0].sites[0].excerpt.contains(symbol));
        let impact = tool_result(&provider, "gitnexus_impact", json!({"symbol":symbol}));
        let context = tool_result(&provider, "gitnexus_context", json!({"name":symbol}));
        assert_eq!(impact, context);
        assert_eq!(impact["name"], symbol);
        let graph = Path::new(impact["graph"].as_str().unwrap());
        assert!(graph.starts_with(&tmp));
        assert_ne!(graph, prepared.cwd());
        assert!(!graph.join("untracked.ts").exists());
        assert_eq!(
            graph.join("addition.ts").exists(),
            matches!(symbol, "stagedSymbol" | "finalSymbol")
        );
        assert!(graph.join(".gitnexus/run.cjs").is_file(), "{symbol}");
        assert!(!launched.exists(), "reviewed launcher ran for {symbol}");
        assert_eq!(
            provider
                .gitnexus_tools
                .as_ref()
                .unwrap()
                .run("gitnexus_context", json!({"name":symbol,"repo":repo}))
                .unwrap()["ok"],
            false
        );
        let key = binding.cache_identity().expect("validated exact graph");
        if symbol == "finalSymbol" {
            fs::write(graph.join("api.ts"), "export function invalidGraph() {}\n").unwrap();
            let report = provider.context.risk_report(local.input()).unwrap();
            assert_eq!(report.status, Status::Unavailable);
            assert!(report.entries.is_empty());
            assert!(binding.cache_identity().is_none());
            let rejected = provider
                .gitnexus_tools
                .as_ref()
                .unwrap()
                .run("gitnexus_context", json!({"name":symbol}))
                .unwrap();
            assert_eq!(rejected["ok"], false);
        }
        if symbol == "stagedSymbol" {
            let again = snapshot(&local, &analyzer, &env, &tmp);
            let second_provider = composed(&repo, &env, again.clone(), true);
            let again_context =
                tool_result(&second_provider, "gitnexus_context", json!({"name":symbol}));
            assert_ne!(again_context["graph"], context["graph"]);
            assert_eq!(again.cache_identity().as_ref(), Some(&key));
            again.dispose().unwrap();
        }
        keys.push(key);
        let source = prepared.cwd().to_path_buf();
        binding.dispose().unwrap();
        assert!(!graph.exists());
        assert!(binding.cache_identity().is_none());
        prepared.cleanup(&git_runner).unwrap();
        assert!(!source.exists());
    }
    keys.sort();
    keys.dedup();
    assert_eq!(keys.len(), 5);
    assert_eq!(git(&s, &linked, &["ls-files", "--stage"]), index);
    assert_eq!(git(&s, &repo, &["show-ref"]), refs);
    assert!(
        fs::read_to_string(linked.join("api.ts"))
            .unwrap()
            .contains("finalSymbol")
    );
    assert!(linked.join("untracked.ts").is_file());
    assert!(!launched.exists());
    assert_eq!(fs::read_to_string(registry).unwrap(), "unchanged");
    assert_eq!(fs::read_dir(&tmp).unwrap().count(), 0);
}

#[test]
fn providers_context_gitnexus_local_degrades_to_prepared_callers() {
    let (s, _, analyzer, _) = private_snapshot_fixture();
    let repo = s.path("local");
    init(&s, &repo);
    let repo = repo.canonicalize().unwrap();
    let env = env(&s);
    let git_runner = Git::new(&env);
    let tmp = s.path("tmp").canonicalize().unwrap();
    api(&repo, "baseSymbol", "empty");
    commit(&s, &repo, "base");
    for symbol in ["stagedSymbol", "failedSymbol"] {
        api(&repo, symbol, "baseSymbol");
        git(&s, &repo, &["add", "api.ts", "caller.ts"]);
        api(&repo, "wrongTreeSentinel", "baseSymbol");
        let mut prepared = prepare_staged_input(prepare_context(&git_runner, &tmp), &repo).unwrap();
        let local = select(&mut prepared, &repo);
        let opts = || SnapshotOptions {
            analyzer: &analyzer,
            host_env: &env,
            tmp: &tmp,
            cancelled: None,
        };
        let before = fs::read_dir(&tmp).unwrap().count();
        assert_eq!(
            prepare_local_snapshot(
                &local,
                SnapshotOptions {
                    cancelled: Some(&|| true),
                    ..opts()
                }
            )
            .err()
            .unwrap()
            .kind(),
            io::ErrorKind::Interrupted
        );
        assert_eq!(fs::read_dir(&tmp).unwrap().count(), before);
        let (provider, partial_marker) = match prepare_local_snapshot(&local, opts()).unwrap() {
            SnapshotPreparation::Ready(binding) if symbol == "stagedSymbol" => {
                let mut snapshots = fs::read_dir(&tmp)
                    .unwrap()
                    .map(|entry| entry.unwrap())
                    .filter(|entry| {
                        entry
                            .file_name()
                            .to_string_lossy()
                            .starts_with("revu-gitnexus-snapshot-")
                    });
                let marker = snapshots.next().unwrap().path().join("home/partial-impact");
                assert!(snapshots.next().is_none());
                fs::write(&marker, "").unwrap();
                (graph_provider(&env, Some(binding)), Some(marker))
            }
            SnapshotPreparation::Unavailable("snapshot analyzer command failed")
                if symbol == "failedSymbol" =>
            {
                assert_eq!(fs::read_dir(&tmp).unwrap().count(), before);
                (graph_provider(&env, None), None)
            }
            _ => panic!("unexpected snapshot outcome for {symbol}"),
        };
        let report = provider.risk_report(local.input()).unwrap();
        if symbol == "stagedSymbol" {
            assert_eq!(report.status, Status::Partial);
            assert_eq!(report.entries.len(), 1);
            assert_eq!(report.entries[0].symbol, symbol);
            assert_eq!(report.entries[0].fan_in, -1);
            assert_ne!(report.entries[0].priority, RiskPriority::Low);
            // The provider retries only incomplete impact work. Keep that
            // response partial so the caller lookup must use prepared Git.
            fs::write(partial_marker.unwrap(), "").unwrap();
        } else {
            assert_eq!(report.status, Status::Unavailable);
            assert!(report.entries.is_empty());
        }
        let evidence = provider.caller_evidence(callers(local.input())).unwrap();
        assert!(!evidence.graph_verified, "{evidence:?}");
        assert!(
            evidence
                .sites
                .iter()
                .any(|site| site.file == "caller.ts" && site.text.contains(symbol)),
            "{evidence:?}"
        );
        assert!(!format!("{evidence:?}").contains("wrongTreeSentinel"));
        drop(provider);
        prepared.cleanup(&git_runner).unwrap();
        assert_eq!(fs::read_dir(&tmp).unwrap().count(), 0);
    }
}

#[test]
#[ignore = "requires host-installed GitNexus 1.6.12; no review runner or inference"]
fn providers_context_gitnexus_local_installed() {
    let s = Sandbox::new();
    let repo = s.checkout().canonicalize().unwrap();
    init(&s, &repo);
    let mut env = s.env();
    env.insert("PATH".into(), std::env::var_os("PATH").unwrap());
    let git_runner = Git::new(&env);
    let tmp = s.path("tmp").canonicalize().unwrap();
    let ctx = || prepare_context(&git_runner, &tmp);
    api(&repo, "historicalSymbol", "empty");
    let root = commit(&s, &repo, "historical root");
    api(&repo, "headSentinel", "historicalSymbol");
    commit(&s, &repo, "different current HEAD");
    api(&repo, "stagedSymbol", "headSentinel");
    git(&s, &repo, &["add", "api.ts", "caller.ts"]);
    api(&repo, "workingSentinel", "headSentinel");
    fs::write(
        repo.join("untracked.ts"),
        "export function untrackedSentinel() {}\n",
    )
    .unwrap();
    let historical = prepare_commit_input(ctx(), &repo, &root).unwrap();
    let staged = prepare_staged_input(ctx(), &repo).unwrap();
    let mut unverified = Vec::new();
    for (mut prepared, symbol, wrong) in [
        (historical, "historicalSymbol", "headSentinel"),
        (staged, "stagedSymbol", "workingSentinel"),
    ] {
        // Both files change; dropping caller.ts makes graph discovery partial.
        prepared.input.repo = "fixture/local-project".into();
        let local = prepared.local_comparison(&prepared.input, &repo).unwrap();
        // Resolve the installed package through the production compatibility
        // check. This is not the fake analyzer used by the other tests.
        let analyzer = resolve_local_snapshot_analyzer(&local, &env).unwrap();
        let binding = snapshot(&local, &analyzer, &env, &tmp);
        assert!(binding.ingested("api.ts"));
        assert!(binding.ingested("caller.ts"));
        assert!(!binding.ingested("untracked.ts"));
        let report = graph_provider(&env, Some(binding.clone()))
            .risk_report(local.input())
            .unwrap();
        assert!(
            report.entries.iter().any(|entry| entry.symbol == symbol),
            "{report:?}"
        );
        assert!(
            report.entries.iter().all(|entry| entry.symbol != wrong),
            "{report:?}"
        );
        let provider = composed(&repo, &env, binding.clone(), true);
        let caller = provider
            .context
            .caller_evidence(EvidenceRequest {
                symbols: &[CallerSymbol {
                    file: "api.ts".into(),
                    symbol: symbol.into(),
                    line: 1,
                }],
                ..callers(local.input())
            })
            .unwrap();
        assert!(
            caller
                .symbols
                .iter()
                .filter(|row| row.symbol == symbol)
                .flat_map(|row| &row.sites)
                .any(|site| site.file == "caller.ts" && site.excerpt.contains(symbol)),
            "{caller:?}"
        );
        let impact = tool_result(
            &provider,
            "gitnexus_impact",
            json!({"symbol":symbol,"file":"api.ts"}),
        );
        assert_eq!(impact["target"]["name"], symbol);
        assert_eq!(impact["summary"]["direct"], 1, "{impact}");
        let context = tool_result(
            &provider,
            "gitnexus_context",
            json!({"name":symbol,"file":"api.ts"}),
        );
        assert_eq!(context["symbol"]["name"], symbol);
        assert!(context.to_string().contains("callIt"), "{context}");
        assert!(!context.to_string().contains(wrong));
        if !caller.graph_verified {
            unverified.push((symbol, report, impact));
        }
        binding.dispose().unwrap();
        prepared.cleanup(&git_runner).unwrap();
    }
    assert!(
        unverified.is_empty(),
        "caller graph provenance missing: {unverified:?}"
    );
    assert_eq!(fs::read_dir(&tmp).unwrap().count(), 0);
}
