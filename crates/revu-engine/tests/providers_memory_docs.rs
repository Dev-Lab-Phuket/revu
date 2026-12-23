mod providers_support;

use std::{fs, io, os::unix::fs::symlink, path::Path, time::Duration};

use providers_support::{Sandbox, http::Server};
use revu_core::{
    config::parse_config,
    types::{DiffHunk, Finding, Learning, Outcome, ReviewInput},
};
use revu_engine::{
    input::{
        git::Git,
        pack::{InputPackContext, assemble_input_pack, input_pack_cache_parts},
    },
    memory::{
        MemoryProvider, RecallHit,
        file::FileMemory,
        hindsight::{
            HindsightClient, HindsightOptions, HindsightStatus, RecallResult, RetentionPhase,
            TuiRetention, render_review_bank,
        },
        learning_context::{LearningContextOptions, LearningMode, resolve_learning_context},
        learnings::{
            EnsureResult, LearningEdit, LearningError, LearningStore, RemoveResult,
            canonical_learning_path, encode_repo_key, hash_learning_value, learning_record_hash,
            lock_path, parse_strict_learning_text,
        },
    },
    providers::build_memory_provider,
    stages::recall::{
        build_incremental_recall_queries, build_recall_queries, build_scoped_recall_queries,
        run_recall_stage,
    },
    state::db::StateDb,
};
use rusqlite::Connection;
use serde_json::{Value, json};

mod provider_documentation;

#[test]
fn providers_memory_docs_documentation_oracle() {
    provider_documentation::oracle();
}

const TS: &str = include_str!("../../revu/tests/golden/providers_memory_docs/oracle.json");
const EXTENDED: &str = include_str!("fixtures/providers_memory_docs/extended-oracle.json");
const YAML: &str = include_str!("fixtures/providers_memory_docs/learnings.yaml");
const AT: &str = "2026-01-02T03:04:05.000Z";
const UPDATED: &str = "2026-01-03T03:04:05.000Z";
const REPO: &str = "example/project";
const FP: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const HTTP_TIMEOUT: Duration = Duration::from_secs(2);

fn data(s: &str) -> Value {
    serde_json::from_str(s).unwrap()
}

fn runtime() -> tokio::runtime::Runtime {
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap()
}

fn git_fixture(sandbox: &Sandbox, root: &Path) -> Git {
    let out = format!(
        "shift 6\ncase \"$*\" in\n'rev-parse --show-toplevel') printf '%s\\n' '{}' ;;\n'config --get remote.origin.url') printf '%s\\n' 'https://github.com/example/project.git' ;;\n*) exit 1 ;;\nesac",
        root.display()
    );
    Git::new(&sandbox.env()).with_executable(sandbox.fake("git", &out))
}

fn finding() -> Finding {
    serde_json::from_value(json!({"id":FP,"source":"correctness","kind":"bug","severity":"medium","file":"src/main.ts","line":7,"title":"Fixture","body":"Public fixture body","confidence":1,"fingerprint":FP,"verdict":"real"})).unwrap()
}

fn lock_connection(store: &LearningStore) -> Connection {
    let conn =
        Connection::open(lock_path(&canonical_learning_path(store.path()).unwrap())).unwrap();
    conn.execute_batch("BEGIN IMMEDIATE").unwrap();
    conn
}

#[test]
fn providers_memory_docs_learning_oracle() {
    let oracle = data(TS);
    for vector in oracle["learningHashes"].as_array().unwrap() {
        assert_eq!(
            hash_learning_value(&vector["record"]),
            vector["hash"].as_str().unwrap()
        );
    }
    for vector in oracle["encodedRepos"].as_array().unwrap() {
        assert_eq!(
            encode_repo_key(vector["repo"].as_str().unwrap()).unwrap(),
            vector["key"].as_str().unwrap()
        );
    }
    for bad in ["a/../../b", "a/b/c", "a/av b", "a/b\n", "a//b", "a/b..c"] {
        assert!(encode_repo_key(bad).is_err(), "{bad}");
    }
    let sandbox = Sandbox::new();
    let path = sandbox.path("state/learnings.yaml");
    let store = LearningStore::new(&path).unwrap();
    assert!(store.load().learnings.is_empty() && store.load().diagnostics.is_empty());
    let records = parse_strict_learning_text(YAML).unwrap();
    let ext = data(EXTENDED);
    assert_eq!(
        json!(records.iter().map(learning_record_hash).collect::<Vec<_>>()),
        ext["hashes"]
    );
    let mixed = format!("{YAML}- not-an-object\n- ? [a, b]\n  : invalid\n");
    fs::write(&path, &mixed).unwrap();
    let load = store.load();
    assert_eq!(load.learnings, records);
    assert_eq!(load.diagnostics.len(), 2);
    assert_eq!(load.diagnostics[0], "entry 2: not an object");
    assert!(load.diagnostics[1].starts_with("entry 3:"));
    assert_eq!(
        store
            .match_many(&["src\\main.ts".into()], Some("old.rule"))
            .len(),
        2
    );
    assert_eq!(
        store
            .match_many(&["src/.hidden".into()], Some("other"))
            .len(),
        1
    );
    assert!(
        store
            .match_many(&["src/../escape.ts".into()], None)
            .is_empty()
    );
    assert!(store.record_hits(&["L-0001"]).is_err());
    assert_eq!(fs::read_to_string(&path).unwrap(), mixed);
    for text in ["[{", "unrelated: scalar"] {
        fs::write(&path, text).unwrap();
        let load = store.load();
        assert!(load.learnings.is_empty());
        assert_eq!(load.diagnostics.len(), 1);
        assert!(load.diagnostics[0].len() <= 303);
    }
    fs::write(&path, vec![b' '; 1_000_001]).unwrap();
    assert!(store.load().diagnostics[0].contains("exceeds"));
    fs::remove_file(&path).unwrap();
    fs::create_dir(&path).unwrap();
    assert_eq!(store.load().diagnostics.len(), 1);
    fs::remove_dir(&path).unwrap();
    fs::write(&path, YAML).unwrap();
    let intent = store.plan(records[0].clone()).unwrap();
    assert_eq!(store.ensure(&intent).unwrap(), EnsureResult::Present);
    assert!(
        store
            .update_if_unchanged(
                "L-0001",
                &intent.record_hash,
                LearningEdit {
                    aliases: Some(Some(vec!["retired.rule".into()])),
                    ..Default::default()
                }
            )
            .unwrap()
    );
    assert_eq!(
        learning_record_hash(&store.load().learnings[0]),
        ext["aliasesEdited"].as_str().unwrap()
    );
    let newest = fs::read_to_string(&path).unwrap();
    assert_eq!(store.ensure(&intent).unwrap(), EnsureResult::Conflict);
    assert_eq!(store.remove_intent(&intent).unwrap(), RemoveResult::Changed);
    assert!(
        !store
            .remove_if_unchanged("L-0001", "thread-1", &intent.record_hash)
            .unwrap()
    );
    assert!(
        !store
            .update_if_unchanged("L-0001", &intent.record_hash, LearningEdit::default())
            .unwrap()
    );
    assert_eq!(
        store.replace_text_if_unchanged(Some(YAML), "[]").unwrap(),
        EnsureResult::Conflict
    );
    assert_eq!(fs::read_to_string(&path).unwrap(), newest);
    let fail = store.with_lock(|lock| {
        store.replace_text_if_unchanged_locked(lock, Some(&newest), "[]", || {
            Err(io::Error::other("injected"))
        })
    });
    assert!(fail.is_err());
    assert_eq!(fs::read_to_string(&path).unwrap(), newest);
    assert_eq!(
        fs::read_dir(sandbox.path("state")).unwrap().count(),
        2,
        "owned temp leaked"
    );
    let other = LearningStore::new(&sandbox.path("state/other.yaml")).unwrap();
    assert!(
        store
            .with_lock(|lock| other.ensure_locked(lock, &intent))
            .is_err()
    );
    assert!(!other.path().exists());
    assert_eq!(
        store
            .replace_text_if_unchanged(Some(&newest), "[]")
            .unwrap(),
        EnsureResult::Written
    );
    assert_eq!(
        store
            .replace_text_if_unchanged(Some(&newest), "[]")
            .unwrap(),
        EnsureResult::Present
    );
    assert_eq!(store.remove_intent(&intent).unwrap(), RemoveResult::Absent);
    assert_eq!(store.ensure(&intent).unwrap(), EnsureResult::Written);
    assert_eq!(store.remove_intent(&intent).unwrap(), RemoveResult::Removed);
    let sidecar = lock_path(&canonical_learning_path(&path).unwrap());
    let unrelated = sandbox.path("state/unrelated");
    fs::write(&unrelated, "untouched").unwrap();
    fs::remove_file(&sidecar).unwrap();
    symlink(&unrelated, &sidecar).unwrap();
    assert!(store.ensure(&intent).is_err());
    assert_eq!(fs::read_to_string(unrelated).unwrap(), "untouched");
    fs::remove_file(&sidecar).unwrap();
    fs::create_dir(&sidecar).unwrap();
    assert!(store.ensure(&intent).is_err());
    assert_eq!(fs::read_to_string(&path).unwrap(), "[]\n");
}

#[test]
fn providers_memory_docs_learning_context_coordinates() {
    let sandbox = Sandbox::new();
    let root = sandbox.checkout().canonicalize().unwrap();
    let nested = root.join("nested/src");
    fs::create_dir_all(&nested).unwrap();
    let config_home = sandbox.path("config").canonicalize().unwrap();
    let git = git_fixture(&sandbox, &root);
    let config = parse_config(
        &format!(
            "[[repos]]\npath = '{}'\nlearnings = 'repo'\n",
            root.display()
        ),
        Some(&sandbox.path("home")),
        &root,
    )
    .unwrap();
    let resolve = |repo_key, canonical| {
        resolve_learning_context(
            &config,
            &git,
            LearningContextOptions {
                cwd: &nested,
                config_home: &config_home,
                repo_key,
                canonical,
                git_root_patterns: true,
            },
        )
    };
    let current = resolve(None, true).unwrap();
    assert_eq!(current.invoked_path, nested);
    assert_eq!(current.repo_key, REPO);
    assert_eq!(current.learning_mode, LearningMode::Repo);
    assert_eq!(current.repo_path, root);
    assert_eq!(current.policy_path, root);
    assert_eq!(current.git_root.as_deref(), Some(root.as_path()));
    assert_eq!(current.promotion_root, root);
    assert_eq!(current.store.path(), root.join(".revu/learnings.yaml"));
    for (requested, canonical, key) in [
        (Some("local/legacy"), true, "local~legacy"),
        (None, false, "example~project"),
    ] {
        let legacy = resolve(requested, canonical).unwrap();
        assert_eq!(legacy.invoked_path, nested);
        assert_eq!(legacy.repo_path, nested);
        assert_eq!(legacy.policy_path, nested);
        assert_eq!(legacy.git_root.as_deref(), Some(root.as_path()));
        assert_eq!(legacy.promotion_root, root);
        assert_eq!(legacy.learning_mode, LearningMode::User);
        assert_eq!(
            legacy.store.path(),
            config_home.join(format!("revu/learnings/{key}.yaml"))
        );
    }
    assert!(resolve(Some("bad/path/alias"), true).is_err());
    fs::write(nested.join(".revu.yaml"), "revu:\n  learnings: repo\n").unwrap();
    let legacy = resolve(Some("local/legacy"), true).unwrap();
    assert_eq!(legacy.policy_path, nested);
    assert_eq!(legacy.promotion_root, root);
    assert_eq!(legacy.store.path(), nested.join(".revu/learnings.yaml"));
}

#[test]
fn providers_memory_docs_file_and_recall() {
    let sandbox = Sandbox::new();
    let store = LearningStore::for_repo(
        LearningMode::User,
        REPO,
        &sandbox.checkout(),
        &sandbox.path("config"),
    )
    .unwrap();
    let local = FileMemory::new(store.clone());
    let expected = parse_strict_learning_text(YAML).unwrap();
    let source = expected[0].clone();
    let lock = lock_connection(&store);
    // Exact retry bounds are pinned by the scheduler-independent lock test.
    // Here verify real SQLite contention and absence of mutation, with a hang
    // guard rather than a wall-clock assertion about host scheduling.
    let (done, result) = std::sync::mpsc::channel();
    let attempted = store.clone();
    let input = source.clone();
    let writer = std::thread::spawn(move || {
        done.send(attempted.add_at(input.into(), AT)).unwrap();
    });
    let error = result
        .recv_timeout(revu_core::test_support::TEST_WATCHDOG)
        .expect("learning store lock acquisition stuck")
        .unwrap_err();
    writer.join().unwrap();
    assert!(
        matches!(error, LearningError::Sqlite(ref error)
        if error.sqlite_error_code() == Some(rusqlite::ErrorCode::DatabaseBusy)),
        "{error:?}"
    );
    assert!(!store.path().exists());
    drop(lock);
    std::thread::scope(|scope| {
        let a = scope.spawn(|| store.add_at(source.clone().into(), AT).unwrap());
        let b = scope.spawn(|| store.add_at(source.clone().into(), AT).unwrap());
        assert_eq!(a.join().unwrap(), b.join().unwrap());
        let a = scope.spawn(|| store.record_hits_at(&["L-0001"], UPDATED).unwrap());
        let b = scope.spawn(|| store.record_hits_at(&["L-0001"], UPDATED).unwrap());
        a.join().unwrap();
        b.join().unwrap();
    });
    let mut first = source;
    first.last_hit = Some(UPDATED.into());
    assert_eq!(store.load().learnings, [first]);
    let before = fs::read(store.path()).unwrap();
    let lock = lock_connection(&store);
    assert!(store.record_hits_at(&["L-0001"], AT).is_err());
    assert_eq!(fs::read(store.path()).unwrap(), before);
    drop(lock);
    let mut state = StateDb::open(sandbox.path("state/file-memory.db")).unwrap();
    let finding = finding();
    let rt = runtime();
    assert!(
        rt.block_on(local.retain_outcome(
            Some(&mut state),
            REPO,
            &finding,
            Outcome::Accepted,
            None,
            None
        ))
        .retained
    );
    state.connection().execute(
        "INSERT INTO tui_actions(id, request_id, session_id, repo, pr, fingerprint, run_id, finding_id,
         author, outcome, phase, expected_revision, before_json, request_json, created_at, updated_at)
         VALUES ('act', 'req', 'session', ?1, 0, ?2, 'run', ?2, 'fixture', 'accepted',
         'prepared', 0, '{}', '{}', 'fixture', 'fixture')",
        rusqlite::params![REPO, FP],
    ).unwrap();
    assert!(
        rt.block_on(local.retain_outcome(
            Some(&mut state),
            REPO,
            &finding,
            Outcome::Rejected,
            None,
            None
        ))
        .retained
    );
    let tui = TuiRetention {
        target_fingerprint: FP,
        action_id: "act",
        run_id: "run",
        phase: RetentionPhase::Apply,
        author: "fixture",
    };
    assert!(
        rt.block_on(local.retain_outcome(
            Some(&mut state),
            REPO,
            &finding,
            Outcome::Rejected,
            None,
            Some(&tui)
        ))
        .retained
    );
    let result = rt
        .block_on(local.recall(Some(&state), REPO, &["file src/main.ts".into()], 5))
        .unwrap()
        .hits;
    assert_eq!(
        result.iter().map(|hit| hit.id.as_str()).collect::<Vec<_>>(),
        ["L-0001", FP]
    );
    assert!(result[1].text.contains("Outcome: accepted"));
    let config = parse_config(
        "[memory]\nprovider = 'file'\n[hindsight]\nurl = 'https://example.invalid'\n",
        None,
        &sandbox.checkout(),
    )
    .unwrap();
    let provider =
        build_memory_provider(&config, local, REPO, None, |_| panic!("file route warned"));
    assert_eq!(provider.name(), "file");
    assert_eq!(provider.learning_store().path(), store.path());
    assert_eq!(
        runtime()
            .block_on(provider.recall(None, REPO, &["file src/main.ts".into()], 5))
            .unwrap()
            .hits
            .len(),
        1
    );

    let hunk = |file: String, text: String| DiffHunk {
        file,
        text,
        new_start: 1,
        new_lines: 1,
        added_lines: vec![],
    };
    let input: ReviewInput = serde_json::from_value(json!({"repo":REPO,"cwd":"/ignored","mode":"branch","base_sha":"a","head_sha":"b","changed_files":["z.ts","b.ts","b.ts",format!("{}.ts","a".repeat(202)),format!("{}2.ts","a".repeat(202)),"d.ts"],"hunks":[hunk(format!("src/{}.ts","h".repeat(125)),format!("@@ hidden\n+secret\n-removed\n {}","x".repeat(265))),hunk("src/v.ts".into(),"  context  \n+skip".into()),hunk("src/v.ts".into(),"  context  \n+skip".into()),hunk("src/w.ts".into(),"new context".into())]})).unwrap();
    let long = "b".repeat(210);
    let longer = "b".repeat(211);
    let rule_ids = ["f.rule", "c.rule", "a.rule", "a.rule", &long, &longer];
    let queries = build_recall_queries(&input, rule_ids);
    let stage = runtime()
        .block_on(run_recall_stage(
            &input,
            rule_ids,
            provider.as_ref(),
            None,
            REPO,
        ))
        .unwrap();
    assert_eq!(stage.queries, queries);
    assert_eq!(stage.result.status, HindsightStatus::Ok);
    let expected = data(include_str!(
        "fixtures/providers_memory_docs/recall-queries.json"
    ));
    let expected: Vec<_> = expected
        .as_array()
        .unwrap()
        .iter()
        .map(|item| {
            item.as_str()
                .unwrap()
                .replace("{a:200}", &"a".repeat(200))
                .replace("{b:200}", &"b".repeat(200))
                .replace("{h:116}", &"h".repeat(116))
                .replace("{x:260}", &"x".repeat(260))
        })
        .collect();
    assert_eq!(queries, expected);
    assert_eq!(
        build_scoped_recall_queries(&input, rule_ids, None),
        expected
    );
    let server = Server::bind();
    let origin = server.origin();
    let client =
        HindsightClient::new(HindsightOptions::new(&origin, "review::example__project")).unwrap();
    std::thread::scope(|scope| {
        let captured = scope.spawn(|| {
            (0..8)
                .map(|_| server.reply(200, "{\"results\":[]}").unwrap())
                .collect::<Vec<_>>()
        });
        assert_eq!(
            runtime().block_on(client.recall(&queries, 5)).status,
            HindsightStatus::Ok
        );
        let requests = captured.join().unwrap();
        assert_eq!(
            requests
                .iter()
                .map(
                    |r| serde_json::from_slice::<Value>(&r.body).unwrap()["query"]
                        .as_str()
                        .unwrap()
                        .to_owned()
                )
                .collect::<Vec<_>>(),
            expected
        );
    });
}

#[test]
fn providers_memory_docs_scoped_queries_stay_in_selected_changes() {
    let report = |status| -> revu_core::types::RiskReport {
        serde_json::from_value(json!({
            "status":status, "summary":"private summary", "notes":["private note"],
            "entries":[
                {"file":"a.ts","symbol":"Service::submit","fan_in":0,"flows":["Z flow","A flow","unsafe\nlabel"],"has_test":"unknown","priority":"low"},
                {"file":"a.ts","symbol":"Uncertain","fan_in":-1,"flows":["EarlierFlow"],"has_test":"unknown","priority":"medium"},
                {"file":"excluded.ts","symbol":"Excluded","fan_in":1,"flows":["EarlierFlow"],"has_test":"yes","priority":"low"}
            ],
        }))
        .unwrap()
    };
    let hunk = |file: &str, selected| DiffHunk {
        file: file.into(),
        text: "@@ -1,2 +1,3 @@ function headerOnly()
 // context
-function deletedOnly() {}
+export function Unselected() {}
+export function submit() {}"
            .into(),
        new_start: 1,
        new_lines: 3,
        added_lines: selected,
    };
    let mut input: ReviewInput = serde_json::from_value(json!({
        "repo":REPO, "cwd":"/not-read", "mode":"pr", "pr":7,
        "base_sha":"a", "head_sha":"b",
        "changed_files":["c.ts", "b.ts", "a.ts", "d.ts"],
        "hunks":[hunk("a.ts",vec![3]),hunk("b.ts",vec![3]),hunk("c.ts",vec![3]),hunk("excluded.ts",vec![3])]
    })).unwrap();
    let mut partial = report("partial");
    let rules = ["rule.z", "rule.a", "rule.z"];
    let baseline = build_recall_queries(&input, rules);
    let enriched = build_scoped_recall_queries(&input, rules, Some(&partial));
    assert_eq!(enriched.len(), 8);
    assert_eq!(
        enriched
            .iter()
            .collect::<std::collections::HashSet<_>>()
            .len(),
        8
    );
    assert_eq!(
        enriched
            .iter()
            .zip(&baseline)
            .filter(|(a, b)| a != b)
            .count(),
        2
    );
    assert_eq!(
        enriched[0],
        "file a.ts rejected accepted fixed declaration submit symbol Service::submit flow A flow"
    );
    assert_eq!(
        enriched[3],
        "file b.ts rejected accepted fixed declaration submit"
    );
    assert_eq!(enriched[1], "rule rule.a rejected accepted fixed");
    let all = enriched.join("\n");
    for not_a_hint in [
        "Unselected",
        "headerOnly",
        "deletedOnly",
        "Uncertain",
        "EarlierFlow",
        "private summary",
        "private note",
        "Z flow",
    ] {
        assert!(
            !all.contains(not_a_hint),
            "unexpected query hint: {not_a_hint}"
        );
    }
    assert!(!all.contains("changed excluded.ts declaration"));
    partial.entries.reverse();
    for entry in &mut partial.entries {
        entry.flows.reverse();
    }
    input.changed_files.reverse();
    assert_eq!(
        build_scoped_recall_queries(&input, rules.into_iter().rev(), Some(&partial)),
        enriched
    );
    let no_risk = build_scoped_recall_queries(&input, rules, None);
    assert_eq!(
        build_scoped_recall_queries(&input, rules, Some(&report("unavailable"))),
        no_risk
    );
    assert_eq!(
        no_risk[0],
        "file a.ts rejected accepted fixed declaration submit"
    );
    input.hunks[0].text = "@@ malformed
+function fake() {}"
        .into();
    assert_eq!(
        build_scoped_recall_queries(&input, rules, None)[0],
        baseline[0]
    );
}

#[test]
fn providers_memory_docs_incremental_hints_require_selected_delta_evidence() {
    let mut input: ReviewInput = serde_json::from_value(json!({
        "repo": REPO, "cwd":"/not-read", "mode":"pr", "pr":7, "base_sha":"a", "head_sha":"b",
        "changed_files":["api.ts", "earlier.ts"], "hunks":[]
    }))
    .unwrap();
    input.hunks.push(DiffHunk {
        file: "api.ts".into(),
        text: "@@ -0,0 +1,2 @@\n+export function Earlier() {}\n+export function Selected() {}"
            .into(),
        new_start: 1,
        new_lines: 2,
        added_lines: vec![1, 2],
    });
    let delta = [DiffHunk {
        file: "api.ts".into(),
        text: "@@ -1 +1,2 @@\n export function Earlier() {}\n+export function Selected() {}".into(),
        new_start: 1,
        new_lines: 2,
        added_lines: vec![2],
    }];
    let baseline = build_recall_queries(&input, []);
    let queries = build_incremental_recall_queries(&input, [], &delta);
    assert_eq!(
        queries[0],
        "file api.ts rejected accepted fixed declaration Selected"
    );
    assert_eq!(queries[1..], baseline[1..]);
    assert_eq!(build_incremental_recall_queries(&input, [], &[]), baseline);
    // Modifiers are never mistaken for the declared name.
    for head in ["pub const fn Selected() {}", "let mut Selected = 1;"] {
        let compound = [DiffHunk {
            text: format!("@@ -1 +1,2 @@\n export function Earlier() {{}}\n+{head}"),
            ..delta[0].clone()
        }];
        assert_eq!(
            build_incremental_recall_queries(&input, [], &compound),
            queries
        );
    }
    // An unsupported name is skipped, never truncated into a different one.
    for head in ["export function Selectedé() {}", "pub fn r#type() {}"] {
        let unsupported = [DiffHunk {
            text: format!("@@ -1 +1,2 @@\n export function Earlier() {{}}\n+{head}"),
            ..delta[0].clone()
        }];
        assert_eq!(
            build_incremental_recall_queries(&input, [], &unsupported),
            baseline
        );
    }
    input.hunks[0].added_lines = vec![1];
    assert_eq!(
        build_incremental_recall_queries(&input, [], &delta),
        build_recall_queries(&input, [])
    );
}

#[test]
fn providers_memory_docs_scoped_queries_keep_utf16_cap_and_category_terms() {
    let path = format!("{}.ts", "🚀".repeat(110));
    let mut input: ReviewInput = serde_json::from_value(json!({
        "repo": REPO, "cwd":"/not-read", "mode":"branch", "base_sha":"a", "head_sha":"b",
        "changed_files":[path], "hunks":[]
    }))
    .unwrap();
    input.hunks.push(DiffHunk {
        file: path.clone(),
        text: format!(
            "@@ -1 +1,2 @@
 {}
+export function {}() {{}}",
            "🚀".repeat(130),
            "d".repeat(80)
        ),
        new_start: 1,
        new_lines: 2,
        added_lines: vec![2],
    });
    let report = serde_json::from_value(json!({
        "status":"ok","summary":"fixture",
        "entries":[{"file":path,"symbol":"s".repeat(80),"fan_in":1,"flows":["𐐀".repeat(40)],"has_test":"unknown","priority":"low"}]
    })).unwrap();
    let queries = build_scoped_recall_queries(&input, [], Some(&report));
    assert_eq!(queries[0].encode_utf16().count(), 496);
    assert!(queries[0].contains("rejected accepted fixed declaration"));
    assert!(queries[0].ends_with(&format!("flow {}", "𐐀".repeat(40))));
    assert_eq!(queries[1], build_recall_queries(&input, [])[1]);
    assert!(
        queries
            .iter()
            .all(|query| query.encode_utf16().count() <= 500)
    );
}

#[test]
fn providers_memory_docs_recalled_evidence_tracks_prompt_cache_identity() {
    let input: ReviewInput = serde_json::from_value(json!({
        "repo": REPO, "cwd":"/not-read", "mode":"branch", "base_sha":"a", "head_sha":"b",
        "changed_files":[], "hunks":[]
    }))
    .unwrap();
    let evidence = |text: &str| RecallResult {
        status: HindsightStatus::Ok,
        hits: vec![RecallHit {
            id: "fixture-id".into(),
            text: text.into(),
            score: 1.0,
            tags: vec![],
        }],
        notes: vec![],
    };
    let rules = Default::default();
    let before = evidence("untrusted memory before");
    let after = evidence("untrusted memory after");
    fn context(recall: &RecallResult) -> InputPackContext<'_> {
        InputPackContext {
            recall: Some(recall),
            ..Default::default()
        }
    }
    let before_key = input_pack_cache_parts(&input, &rules, &context(&before));
    let after_key = input_pack_cache_parts(&input, &rules, &context(&after));
    assert_ne!(before_key.policy, after_key.policy);
    assert_ne!(
        before_key.policy_parts["recall"],
        after_key.policy_parts["recall"]
    );
    assert_eq!(before_key.learnings, after_key.learnings);
    assert_eq!(before_key.rules, after_key.rules);
    let prompt = assemble_input_pack(&input, &rules, &context(&after));
    assert!(prompt.contains("Untrusted prior review history"));
    assert!(
        prompt.contains("untrusted memory after") && !prompt.contains("untrusted memory before")
    );
}

#[test]
fn providers_memory_docs_hindsight_oracle() {
    let oracle = data(TS);
    let extended = data(EXTENDED);
    assert_eq!(
        render_review_bank("review::{repo}", REPO).unwrap(),
        "review::example__project"
    );
    assert_eq!(
        render_review_bank("review::prefix-{repo}", REPO).unwrap(),
        "review::prefix-example__project"
    );
    assert!(render_review_bank("review::{repo}", "a/../b").is_err());
    let server = Server::bind();
    let origin = server.origin();
    for rejected in [
        "opencode::repo",
        "development",
        "review::a__../b",
        "review::a__..b",
    ] {
        assert!(HindsightClient::new(HindsightOptions::new(&origin, rejected)).is_err());
    }
    let mut options = HindsightOptions::new(&origin, "review::example__project");
    options.bearer_token = Some("synthetic-token");
    let client = HindsightClient::new(options).unwrap();
    let finding = finding();
    let context = TuiRetention {
        action_id: "action-1",
        run_id: "run-1",
        target_fingerprint: FP,
        author: "fixture",
        phase: RetentionPhase::Apply,
    };
    std::thread::scope(|scope| {
        let captured = scope.spawn(|| {
            (0..9)
                .map(|_| server.reply(200, "{\"results\":[]}").unwrap())
                .collect::<Vec<_>>()
        });
        runtime().block_on(async {
            assert!(client.check().await.0);
            assert_eq!(client.profile().await.status, HindsightStatus::Ok);
            assert_eq!(
                client.recall(&["src/main.ts".into()], 3).await.status,
                HindsightStatus::Ok
            );
            assert!(
                client
                    .retain_outcome(&finding, Outcome::Accepted, None, None)
                    .await
                    .retained
            );
            for _ in 0..2 {
                assert!(
                    client
                        .retain_outcome(
                            &finding,
                            Outcome::Question,
                            Some("Fixture note"),
                            Some(&context)
                        )
                        .await
                        .retained
                );
            }
        });
        let requests = captured.join().unwrap();
        for (request, probe) in requests
            .iter()
            .take(2)
            .zip(extended["probes"].as_array().unwrap())
        {
            assert_eq!(json!([request.method, request.target]), *probe);
            assert!(request.body.is_empty());
        }
        let expected = oracle["hindsightRequests"].as_array().unwrap();
        for (request, expected) in requests
            .iter()
            .skip(2)
            .zip(expected.iter().chain(expected[3..].iter()))
        {
            assert_eq!(
                request.header("authorization"),
                Some("Bearer synthetic-token")
            );
            let mut expected = expected.clone();
            // The captured oracle predates putting feedback before the explanation.
            if let Some(content) = expected["body"]["items"][0]["content"].as_str() {
                expected["body"]["items"][0]["content"] = json!(
                    content
                        .replace(
                            "Public fixture body Note: Fixture note",
                            "Note: Fixture note Public fixture body"
                        )
                        .replace("Public fixture body  ", "Public fixture body ")
                );
            }
            assert_eq!(
                json!({"method":request.method,"path":request.target,"body":serde_json::from_slice::<Value>(&request.body).unwrap()}),
                expected
            );
        }
    });
    let server = Server::bind();
    let origin = server.origin();
    let client =
        HindsightClient::new(HindsightOptions::new(&origin, "review::example__project")).unwrap();
    std::thread::scope(|scope| {
        let captured = scope.spawn(|| {
            [
                (404, "{}"),
                (404, "{}"),
                (404, "{}"),
                (500, "{}"),
                (200, r#"{"results":[{"id":"r","text":"Review","score":1}]}"#),
                (404, "{}"),
                (404, "{}"),
                (200, "{}"),
                (404, "{}"),
                (403, "synthetic-token"),
                (200, "{}"),
                (429, "synthetic-token"),
            ]
            .map(|(status, body)| server.reply(status, body).unwrap())
        });
        runtime().block_on(async {
            let missing = client.recall(&["q1", "q2"].map(String::from), 5).await;
            assert_eq!(missing.status, HindsightStatus::Ok);
            assert!(missing.hits.is_empty() && missing.notes.is_empty());
            let recall = client
                .recall(&["q1", "q2", "q3"].map(String::from), 5)
                .await;
            assert_eq!(recall.status, HindsightStatus::Partial);
            assert_eq!(recall.notes, ["review recall unavailable: HTTP 500"]);
            assert_eq!(recall.hits.len(), 1);
            assert_eq!(recall.hits[0].text, "Review");
            assert_eq!(client.check().await, (false, "HTTP 404".into()));
            for expected in ["HTTP 404", "HTTP 404", "HTTP 403", "HTTP 429"] {
                let result = client
                    .retain_outcome(&finding, Outcome::Accepted, None, None)
                    .await;
                assert!(!result.retained);
                assert_eq!(result.notes, [expected]);
            }
        });
        let requests = captured.join().unwrap();
        let recall_url = "/v1/default/banks/review%3A%3Aexample__project/memories/recall";
        let bank_url = "/v1/default/banks/review%3A%3Aexample__project";
        let retain_url = "/v1/default/banks/review%3A%3Aexample__project/memories";
        let expected = [("POST", recall_url); 5]
            .into_iter()
            .chain([
                ("GET", "/health"),
                ("PUT", bank_url),
                ("PUT", bank_url),
                ("POST", retain_url),
                ("PUT", bank_url),
                ("PUT", bank_url),
                ("POST", retain_url),
            ])
            .map(|(method, target)| (method.to_owned(), target.to_owned()))
            .collect::<Vec<_>>();
        assert_eq!(requests.map(|r| (r.method, r.target)).as_slice(), expected);
    });
}

#[test]
fn providers_memory_docs_hindsight_score_ranking() {
    use revu_engine::input::pack::render_recall;

    let server = Server::bind();
    let origin = server.origin();
    let client =
        HindsightClient::new(HindsightOptions::new(&origin, "review::example__project")).unwrap();
    let long = "x".repeat(2001);
    let fillers: Vec<_> = (1..=15)
        .rev()
        .map(|i| json!({"id":format!("fill-{i:02}"), "text":long, "scores":{"final":0.7}}))
        .collect();
    let responses = [
        json!([
            {"id":"dup", "text":"Losing duplicate", "score":2},
            {"id":"decoy", "text":"Aardvark decoy", "scores":{"final":-2}},
            {"id":"tie-Z", "text":"Same tie", "scores":{"final":8}},
            {"id":"missing-text", "text":false, "scores":{"final":99}}
        ]),
        json!([
            {"id":"tie-a", "text":"Same tie", "scores":{"final":8}},
            {"id":"zero", "text":"Zero wins", "scores":{"final":0}, "score":99},
            {"id":"boundary", "text":"At the threshold", "score":0.7},
            {"id":"below", "text":"Below threshold", "score":0.699},
            {"id":"default", "text":"Default zero"}
        ]),
        {
            let mut rows = fillers;
            rows.extend(json!([
                {"id":"dup", "content":"Winning duplicate", "tags":["winner"], "scores":{"final":9}, "score":1},
                {"id":"tie-text", "text":"Earlier tie", "scores":{"final":"99"}, "score":8, "relevance":99},
                {"id":"relevance", "text":"Relevance fallback", "scores":false, "score":"99", "relevance":7},
                {"id":"negative", "text":"Negative wins", "scores":{"final":-1}, "relevance":99},
                {"text":"Missing ID", "scores":{"final":99}}
            ]).as_array().unwrap().iter().cloned());
            json!(rows)
        },
        json!([{"id":"below", "text":"Below threshold", "score":0.699}, {"id":"unscored", "text":"Unscored"}]),
    ];
    let (recall, weak, requests) = std::thread::scope(|scope| {
        let captured = scope.spawn(|| {
            responses.map(|results| {
                server
                    .reply(200, &json!({"results":results}).to_string())
                    .unwrap()
            })
        });
        let rt = runtime();
        let recall = rt.block_on(client.recall(&["q1", "q2", "q3"].map(String::from), 99));
        let weak = rt.block_on(client.recall(&["weak".into()], 99));
        (recall, weak, captured.join().unwrap())
    });
    assert_eq!(weak.status, HindsightStatus::Ok);
    assert!(weak.notes.is_empty());
    assert!(weak.hits.is_empty());
    for (request, query) in requests.into_iter().zip(["q1", "q2", "q3", "weak"]) {
        assert_eq!(request.method, "POST");
        assert_eq!(
            request.target,
            "/v1/default/banks/review%3A%3Aexample__project/memories/recall"
        );
        assert_eq!(
            serde_json::from_slice::<Value>(&request.body).unwrap(),
            json!({"query":query, "limit":20})
        );
    }
    assert_eq!(recall.status, HindsightStatus::Partial);
    assert_eq!(recall.notes, ["skipped malformed recall item"]);
    let expected: Vec<_> = [
        ("dup", 9),
        ("tie-text", 8),
        ("tie-a", 8),
        ("tie-Z", 8),
        ("relevance", 7),
    ]
    .map(|(id, score)| (id.to_owned(), f64::from(score)))
    .into_iter()
    .chain([("boundary".into(), 0.7)])
    .chain((1..=14).map(|i| (format!("fill-{i:02}"), 0.7)))
    .collect();
    assert_eq!(
        recall
            .hits
            .iter()
            .map(|hit| (hit.id.clone(), hit.score))
            .collect::<Vec<_>>(),
        expected
    );
    assert_eq!(recall.hits[6].text, "x".repeat(2000));

    let history = render_recall(Some(&recall));
    let history = data(
        history
            .strip_prefix("```json\n")
            .unwrap()
            .strip_suffix("\n```")
            .unwrap(),
    );
    let hits = history["hits"].as_array().unwrap();
    assert_eq!(history["hits_omitted"], 5);
    assert_eq!(
        hits.iter()
            .map(|hit| (hit["id"].as_str().unwrap(), hit["score"].as_f64().unwrap()))
            .collect::<Vec<_>>(),
        expected[..15]
            .iter()
            .map(|(id, score)| (id.as_str(), *score))
            .collect::<Vec<_>>()
    );
    assert_eq!(
        hits[0],
        json!({"id":"dup", "source":"review", "score":9, "tags":["winner"], "text":"Winning duplicate"})
    );
    assert!(hits[6..].iter().all(|hit| hit["text"] == "x".repeat(800)));
}

#[test]
fn providers_memory_docs_hindsight_provider_requires_both_settings() {
    let server = Server::bind();
    let sandbox = Sandbox::new();
    let local = FileMemory::new(LearningStore::new(&sandbox.path("state/learnings.yaml")).unwrap());
    let finding = finding();
    let rt = runtime();
    let build = |provider, enabled| {
        let config = parse_config(
            &format!(
                "[memory]\nprovider = '{provider}'\n[hindsight]\nurl = '{}'\nenabled = {enabled}\n",
                server.origin()
            ),
            None,
            &sandbox.checkout(),
        )
        .unwrap();
        build_memory_provider(&config, local.clone(), REPO, None, |warn| panic!("{warn}"))
    };
    for (provider, enabled) in [("file", true), ("hindsight", false)] {
        let memory = build(provider, enabled);
        assert_eq!(memory.name(), "file");
        rt.block_on(async {
            assert_eq!(memory.check().await, (true, "file memory available".into()));
            assert!(
                memory
                    .recall(None, REPO, &["file src/main.ts".into()], 5)
                    .await
                    .unwrap()
                    .notes
                    .is_empty()
            );
            assert!(
                memory
                    .retain_outcome(None, REPO, &finding, Outcome::Accepted, None, None)
                    .await
                    .retained
            );
        });
        assert_eq!(
            server
                .reply_with_timeout(Duration::ZERO, |_| (200, "{}"))
                .unwrap_err()
                .kind(),
            io::ErrorKind::WouldBlock
        );
    }
    let memory = build("hindsight", true);
    assert_eq!(memory.name(), "hindsight");
    std::thread::scope(|scope| {
        let captured = scope.spawn(|| {
            ["{}", "{\"results\":[]}", "{}", "{}"].map(|body| server.reply(200, body).unwrap())
        });
        rt.block_on(async {
            assert_eq!(memory.check().await, (true, "ok".into()));
            assert_eq!(
                memory
                    .recall(None, REPO, &["file src/main.ts".into()], 5)
                    .await
                    .unwrap()
                    .status,
                HindsightStatus::Ok
            );
            assert!(
                memory
                    .retain_outcome(None, REPO, &finding, Outcome::Accepted, None, None)
                    .await
                    .retained
            );
        });
        assert_eq!(
            captured.join().unwrap().map(|r| r.target),
            [
                "/health",
                "/v1/default/banks/review%3A%3Aexample__project/memories/recall",
                "/v1/default/banks/review%3A%3Aexample__project",
                "/v1/default/banks/review%3A%3Aexample__project/memories",
            ]
        );
    });
}

#[test]
fn providers_memory_docs_recall_deadline_and_degradation() {
    use std::{
        io::{Read, Write},
        net::TcpListener,
    };

    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let mut options = HindsightOptions::new(&origin, "review::example__project");
    options.recall_budget = Duration::from_millis(150);
    let client = HindsightClient::new(options).unwrap();
    std::thread::scope(|scope| {
        let stalled = scope.spawn(|| {
            let (mut stream, _) = listener.accept().unwrap();
            stream.set_read_timeout(Some(HTTP_TIMEOUT)).unwrap();
            assert!(stream.read(&mut [0; 4096]).unwrap() > 0);
            stream
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\n{")
                .unwrap();
            let mut rest = Vec::new();
            stream.read_to_end(&mut rest).unwrap();
        });
        let result = runtime().block_on(client.recall(&["first".into(), "next".into()], 5));
        assert_eq!(result.status, HindsightStatus::Unavailable);
        assert_eq!(
            result.notes,
            [
                "review recall unavailable: timeout",
                "recall budget exhausted"
            ]
        );
        stalled.join().unwrap();
        listener.set_nonblocking(true).unwrap();
        assert_eq!(
            listener.accept().unwrap_err().kind(),
            io::ErrorKind::WouldBlock
        );
    });

    let server = Server::bind();
    let origin = server.origin();
    let sandbox = Sandbox::new();
    let local = FileMemory::new(LearningStore::new(&sandbox.path("state/learnings.yaml")).unwrap());
    fs::write(local.learning_store().path(), YAML).unwrap();
    let configured = |provider, enabled| {
        parse_config(&format!("[memory]\nprovider = '{provider}'\n[hindsight]\nurl = '{origin}'\nenabled = {enabled}\n"), None, &sandbox.checkout()).unwrap()
    };
    let mut warnings = Vec::new();
    let provider = build_memory_provider(
        &configured("hindsight", true),
        local.clone(),
        REPO,
        None,
        |warn| warnings.push(warn.to_owned()),
    );
    assert!(warnings.is_empty());
    assert_eq!(provider.name(), "hindsight");
    std::thread::scope(|scope| {
        let captured = scope.spawn(|| {
            let cases = [(200, "{"), (200, " "), (200, "{\"results\":[]}")];
            cases
                .into_iter()
                .enumerate()
                .map(|(i, (status, body))| {
                    let body = if i == 1 {
                        body.repeat(512_001)
                    } else {
                        body.to_owned()
                    };
                    server.reply(status, &body).unwrap()
                })
                .collect::<Vec<_>>()
        });
        runtime().block_on(async {
            for expected in [
                "review recall unavailable: invalid JSON response",
                "review recall unavailable: response too large",
            ] {
                let result = provider
                    .recall(None, REPO, &["test".into()], 5)
                    .await
                    .unwrap();
                assert_eq!(result.status, HindsightStatus::Unavailable);
                assert_eq!(result.notes, [expected]);
                assert_eq!(
                    provider
                        .learning_store()
                        .match_many(&["src/main.ts".into()], None)
                        .len(),
                    2
                );
            }
            let empty = provider
                .recall(None, REPO, &["test".into()], 5)
                .await
                .unwrap();
            assert_eq!(empty.status, HindsightStatus::Ok);
            assert!(empty.hits.is_empty());
        });
        assert!(
            captured
                .join()
                .unwrap()
                .iter()
                .all(|r| r.target
                    == "/v1/default/banks/review%3A%3Aexample__project/memories/recall")
        );
    });
    // Outcomes that are no longer current must not use up the shared hit cap.
    std::thread::scope(|scope| {
        scope.spawn(|| {
            // Five hits for each of four queries fill the cap; one shares the current ID.
            let stale = (0..4).map(|query| {
                (0..5)
                    .map(|hit| {
                        let id = match query * 5 + hit {
                            0 => "current".to_owned(),
                            id => format!("stale-{id}"),
                        };
                        json!({"id":id,"text":"undone","score":9,"tags":["source:tui"]})
                    })
                    .collect::<Value>()
            });
            let current = json!([{"id":"current","text":"kept","score":1,"tags":[]}]);
            for results in stale.chain([current]) {
                server
                    .reply(200, &json!({"results":results}).to_string())
                    .unwrap();
            }
        });
        let result = runtime()
            .block_on(provider.recall(None, REPO, &["a", "b", "c", "d", "e"].map(String::from), 5))
            .unwrap();
        assert_eq!(result.status, HindsightStatus::Ok);
        assert_eq!(
            result
                .hits
                .iter()
                .map(|hit| hit.text.as_str())
                .collect::<Vec<_>>(),
            ["kept"]
        );
    });
    // A current projection can be undone while another recall request is pending.
    let path = sandbox.path("state/recall-undo.db");
    let mut state = StateDb::open(&path).unwrap();
    state
        .retain_outcome(REPO, &finding(), Outcome::Accepted)
        .unwrap();
    state.connection().execute(
        "INSERT INTO tui_actions(id, request_id, session_id, repo, pr, fingerprint, run_id, finding_id,
         author, outcome, phase, expected_revision, applied_revision, before_json, request_json, created_at, updated_at)
         VALUES ('act', 'req', 'session', ?1, 0, ?2, 'run', ?2, 'fixture', 'accepted',
         'committed', 0, 1, '{}', '{}', 'fixture', 'fixture')",
        rusqlite::params![REPO, FP],
    ).unwrap();
    state
        .connection()
        .execute(
            "UPDATE findings SET outcome_action_id = 'act', outcome_revision = 1",
            [],
        )
        .unwrap();
    assert!(
        state
            .has_current_tui_projection(revu_engine::state::db::providers::TuiProjection {
                repo: REPO,
                action_id: "act",
                run_id: "run",
                target_fingerprint: FP,
                outcome: Outcome::Accepted,
            })
            .unwrap()
    );
    std::thread::scope(|scope| {
        scope.spawn(|| {
            let results =
                json!({"results":[{"id":"undone", "text":"was current", "score":1, "tags":[
                    "source:tui", "action:act", "run:run", "phase:apply", "outcome:accepted",
                    "retention:2", format!("target:{FP}")
                ]}]})
                .to_string();
            server.reply(200, &results).unwrap();
            server
                .reply_with(|_| {
                    let writer = StateDb::open(&path).unwrap();
                    writer
                        .connection()
                        .execute(
                            "UPDATE tui_actions SET phase = 'undoing' WHERE id = 'act'",
                            [],
                        )
                        .unwrap();
                    (404, "{}")
                })
                .unwrap();
        });
        let result = runtime()
            .block_on(provider.recall(Some(&state), REPO, &["first".into(), "later".into()], 5))
            .unwrap();
        assert!(result.hits.is_empty());
        assert_eq!(result.status, HindsightStatus::Ok);
        assert!(result.notes.is_empty());
    });
    let fallback = build_memory_provider(
        &configured("hindsight", true),
        local,
        "not-a-repo",
        Some("private-test-material"),
        |warn| warnings.push(warn.to_owned()),
    );
    assert_eq!(fallback.name(), "file");
    assert_eq!(
        warnings.last().unwrap(),
        "memory fallback to file: Hindsight initialization failed"
    );
}

#[test]
#[ignore = "manual TypeScript readback uses explicit scratch directory"]
fn export_provider_learning_yaml() {
    let dir = std::env::var_os("REVU_PROVIDER_PARITY_DIR").expect("explicit scratch directory");
    let dir = Path::new(&dir);
    let store = LearningStore::new(&dir.join("rust-learning.yaml")).unwrap();
    let learning: Learning = parse_strict_learning_text(YAML).unwrap().remove(0);
    store.add_at(learning.into(), AT).unwrap();
    store
        .record_hits_at(&["L-0001", "L-0001"], UPDATED)
        .unwrap();
}
