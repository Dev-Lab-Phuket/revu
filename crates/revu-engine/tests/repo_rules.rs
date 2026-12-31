use revu_core::child_env::ChildEnv;
use revu_core::input::repo_contracts::ChangeStatus;
use revu_core::input::{DiffHunk, ReviewInput, ReviewMode};
use revu_core::test_support::TestContext;
use revu_core::test_support::shell_fixture;
use revu_engine::diff::map::{
    DiffSide, LineMapStatus, MapStatus, MappedLine, map_blob_to_blob, map_old_to_new,
};
use revu_engine::input::git::{Git, GitOptions};
use revu_engine::input::pack::{InputPackContext, assemble_input_pack};
use revu_engine::input::reviewed_source::REVIEWED_SOURCE_BYTES;
use revu_engine::input::selection::{
    FileClassification, SelectionOptions, TrivialReason, detect_trivial_change, select_review_input,
};
use revu_engine::rules::coderabbit::{
    MatchRulesOptions, RuleSource, coderabbit_nitpicks, effective_nitpicks,
    match_rules_with_diagnostics,
};
use revu_engine::rules::config::{REPO_CONFIG_FILES, resolve_repo_config};
use revu_engine::rules::custom_agents::{
    CustomAgent, CustomAgentDiagnosticCode, matching_paths, resolve_custom_agents,
};
use std::fs;
use std::os::unix::fs::symlink;
use std::path::Path;
use std::time::Duration;

fn setup() -> (TestContext, Git) {
    let context = TestContext::new().unwrap();
    let mut env = ChildEnv::from([
        ("PATH".into(), "/usr/bin:/bin".into()),
        ("LC_ALL".into(), "C".into()),
    ]);
    for (name, path) in [
        ("HOME", &context.home),
        ("XDG_CONFIG_HOME", &context.xdg_config),
        ("XDG_DATA_HOME", &context.xdg_data),
        ("REVU_STATE_PATH", &context.state),
        ("TMPDIR", &context.repo),
    ] {
        env.insert(name.into(), path.into());
    }
    let git = Git::new(&env);
    run(&git, &context.repo, &["init", "-b", "fixture"]);
    run(&git, &context.repo, &["config", "user.name", "Fixture"]);
    run(
        &git,
        &context.repo,
        &["config", "user.email", "fixture@example.invalid"],
    );
    (context, git)
}

fn run(git: &Git, repo: &Path, args: &[&str]) -> String {
    git.text(
        repo,
        args,
        GitOptions {
            timeout: Some(Duration::from_secs(10)),
            stdout_limit: Some(1024 * 1024),
            ..GitOptions::default()
        },
    )
    .unwrap()
    .unwrap()
    .trim_end()
    .into()
}

fn commit(git: &Git, repo: &Path) -> String {
    run(git, repo, &["add", "--all"]);
    run(git, repo, &["commit", "--allow-empty", "-m", "fixture"]);
    run(git, repo, &["rev-parse", "HEAD"])
}

fn put(root: &Path, file: &str, content: impl AsRef<[u8]>) {
    let path = root.join(file);
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, content).unwrap();
}

fn strings(items: &[&str]) -> Vec<String> {
    items.iter().map(|s| (*s).into()).collect()
}

fn input(root: &Path, base: &str, head: &str, paths: &[&str]) -> ReviewInput {
    ReviewInput {
        repo: "test/fixture".into(),
        cwd: root.to_string_lossy().into_owned(),
        mode: ReviewMode::Branch,
        pr: None,
        base_sha: base.into(),
        head_sha: head.into(),
        changed_files: strings(paths),
        hunks: paths
            .iter()
            .map(|file| DiffHunk {
                file: (*file).into(),
                text: "@@ -1 +1 @@\n-old\n+new".into(),
                new_start: 1,
                new_lines: 1,
                added_lines: vec![1],
            })
            .collect(),
        author_instructions: None,
        source_snapshot: None,
    }
}

#[test]
fn repo_rules_filename_precedence_empty_winner_and_nitpick_fallback() {
    for index in 0..REPO_CONFIG_FILES.len() {
        let resolved = resolve_repo_config("nested/src/a.rs", |path| {
            Ok(REPO_CONFIG_FILES[index..]
                .iter()
                .any(|name| path == format!("nested/{name}"))
                .then(String::new))
        })
        .unwrap()
        .unwrap();
        assert_eq!(
            resolved.path,
            format!("nested/{}", REPO_CONFIG_FILES[index])
        );
        assert!(resolved.text.is_empty());
        assert_eq!(
            resolved.ignored,
            REPO_CONFIG_FILES[index + 1..]
                .iter()
                .map(|name| format!("nested/{name}"))
                .collect::<Vec<_>>()
        );
    }
    let (context, git) = setup();
    let root = &context.repo;
    put(root, ".coderabbit.yaml", "reviews: {profile: assertive}");
    assert_eq!(coderabbit_nitpicks(root), Some(true));
    put(root, ".revu.yml", "reviews: {profile: chill}");
    assert_eq!(coderabbit_nitpicks(root), Some(false));
    assert!(effective_nitpicks(Some(true), root, false));
    put(root, ".revu.yaml", "");
    assert_eq!(coderabbit_nitpicks(root), None);
    assert!(effective_nitpicks(None, root, true));
    assert!(!effective_nitpicks(None, root, false));
    fs::create_dir(root.join(".revu.yaml.dir")).unwrap();
    fs::remove_file(root.join(".revu.yaml")).unwrap();
    fs::rename(root.join(".revu.yaml.dir"), root.join(".revu.yaml")).unwrap();
    let error = match_rules_with_diagnostics(
        &git,
        root,
        &strings(&["a.ts"]),
        40,
        MatchRulesOptions::default(),
    )
    .unwrap_err();
    assert!(error.to_string().contains(".revu.yaml:"), "{error}");
}

#[test]
fn repo_rules_three_views_and_shadowing() {
    let (context, git) = setup();
    let root = &context.repo;
    let config = |filter: &str, instruction: &str| {
        format!(
            "reviews:\n  path_filters: ['{filter}']\n  path_instructions:\n    - path: '**/*.ts'\n      instructions: '{instruction}'\n"
        )
    };
    put(root, ".revu.yaml", config("root.ts", "Root policy"));
    put(root, "app/.revu.yaml", config("src/keep.ts", "Base policy"));
    put(
        root,
        "app/.revu.yml",
        config("src/skip.ts", "Shadow alternate"),
    );
    put(
        root,
        "app/.coderabbit.yaml",
        config("src/skip.ts", "Shadow CodeRabbit"),
    );
    put(
        root,
        "AGENTS.md",
        "Base AGENTS\n<!-- helper:start -->\nhidden tool block\n<!-- helper:end -->\n",
    );
    put(root, "CLAUDE.md", "Base CLAUDE\n");
    put(root, "app/AGENTS.md", "Nested base AGENTS");
    let base = commit(&git, root);
    put(
        root,
        "app/.revu.yaml",
        config("src/head.ts", "Reviewed policy"),
    );
    put(root, "AGENTS.md", "Head AGENTS");
    put(root, "CLAUDE.md", "Head CLAUDE");
    put(root, "app/CLAUDE.md", "Only added in head");
    let head = commit(&git, root);
    let reviewed = context.root().join("reviewed");
    run(
        &git,
        root,
        &[
            "worktree",
            "add",
            "--detach",
            reviewed.to_str().unwrap(),
            &head,
        ],
    );
    put(root, "app/.revu.yaml", config("src/live.ts", "Live policy"));
    put(root, "AGENTS.md", "Live AGENTS");
    put(root, "CLAUDE.md", "Live CLAUDE");
    let paths = [
        "app/src/skip.ts",
        "app/src/head.ts",
        "app/src/live.ts",
        "app/src/keep.ts",
        "root.ts",
        "root-skip.ts",
    ];
    let expected_diagnostics = [
        "app/.revu.yaml: ignored app/.revu.yml",
        "app/.revu.yaml: ignored app/.coderabbit.yaml",
    ];
    let input = input(root, &base, &head, &paths);
    let selected = select_review_input(&git, &input, SelectionOptions::default());
    assert_eq!(selected.input.changed_files, ["app/src/keep.ts", "root.ts"]);
    assert_eq!(
        selected
            .input
            .hunks
            .iter()
            .map(|h| h.file.as_str())
            .collect::<Vec<_>>(),
        ["app/src/keep.ts", "root.ts"]
    );
    assert_eq!(
        selected
            .excluded
            .iter()
            .map(|e| (e.file.as_str(), e.source.as_str()))
            .collect::<Vec<_>>(),
        [
            ("app/src/head.ts", "app/.revu.yaml reviews.path_filters"),
            ("app/src/live.ts", "app/.revu.yaml reviews.path_filters"),
            ("app/src/skip.ts", "app/.revu.yaml reviews.path_filters"),
            ("root-skip.ts", ".revu.yaml reviews.path_filters"),
        ]
    );
    assert_eq!(selected.diagnostics, expected_diagnostics);
    let matched = match_rules_with_diagnostics(
        &git,
        &reviewed,
        &selected.input.changed_files,
        4_000,
        MatchRulesOptions {
            source: RuleSource::Checkout,
            base_sha: Some(&base),
            agents_md_rules: None,
        },
    )
    .unwrap();
    assert_eq!(matched.diagnostics, expected_diagnostics);
    let rules = &matched.rules["app/src/keep.ts"];
    assert_eq!(
        rules
            .iter()
            .map(|r| (r.rule_id.as_str(), r.instructions.as_str()))
            .collect::<Vec<_>>(),
        [
            ("yaml:**/*.ts#reviewed-policy", "Reviewed policy"),
            ("agents:AGENTS.md", "Base AGENTS"),
            ("agents:CLAUDE.md", "Base CLAUDE"),
            ("agents:app/AGENTS.md", "Nested base AGENTS"),
        ]
    );
    assert_eq!(
        rules[1].source,
        format!("{}/AGENTS.md@{base}", reviewed.display())
    );
    assert_eq!(matched.rules["root.ts"][0].instructions, "Root policy");
    let pack = assemble_input_pack(
        &selected.input,
        &matched.rules,
        &InputPackContext::default(),
    );
    for marker in [
        "Reviewed policy",
        "yaml:**/*.ts#reviewed-policy",
        "Base AGENTS",
    ] {
        assert!(pack.contains(marker), "{marker} missing from pack");
    }
    for marker in [
        "Base policy",
        "Head AGENTS",
        "Shadow alternate",
        "Live policy",
    ] {
        assert!(!pack.contains(marker), "{marker} leaked into pack");
    }
    let opted_out = match_rules_with_diagnostics(
        &git,
        &reviewed,
        &selected.input.changed_files,
        4_000,
        MatchRulesOptions {
            source: RuleSource::Checkout,
            base_sha: Some(&base),
            agents_md_rules: Some(false),
        },
    )
    .unwrap();
    assert_eq!(opted_out.rules["app/src/keep.ts"].len(), 1);
}

#[test]
fn repo_rules_ignores_invalid_filters_and_empty_selection() {
    let (context, git) = setup();
    let root = &context.repo;
    let base = commit(&git, root);
    let paths = [
        "a.ts",
        "vendor/generated/x.ts",
        "migrations/.snapshot-axis.json",
        "dist/app.map",
    ];
    let mut input = input(root, &base, &base, &paths);
    let defaults = select_review_input(&git, &input, SelectionOptions::default());
    assert_eq!(defaults.input.changed_files, ["a.ts"]);
    assert_eq!(defaults.excluded.len(), 3);
    assert!(
        defaults
            .excluded
            .iter()
            .all(|e| e.source == "review.ignore")
    );
    let retained = select_review_input(
        &git,
        &input,
        SelectionOptions {
            review_ignore: Some(&[]),
            repo_ignore: &strings(&["dist/**"]),
            ..SelectionOptions::default()
        },
    );
    assert_eq!(
        retained.classifications[paths[1]],
        FileClassification::Config
    );
    assert_eq!(
        retained.classifications[paths[2]],
        FileClassification::Config
    );
    assert!(retained.input.changed_files.contains(&paths[1].into()));
    assert_eq!(retained.excluded[0].source, "repo.ignore");
    assert_eq!(retained.input.hunks.len(), 3);
    let oversized = "x".repeat(65_537);
    put(
        root,
        ".revu.yaml",
        format!(
            "reviews:\n  path_filters: ['!**', '../unsafe', '../unsafe', '{oversized}', '{oversized}']"
        ),
    );
    input.base_sha = commit(&git, root);
    let empty = select_review_input(&git, &input, SelectionOptions::default());
    assert_eq!(empty.original_file_count, 4);
    assert!(empty.input.changed_files.is_empty() && empty.input.hunks.is_empty());
    assert!(
        empty
            .excluded
            .iter()
            .all(|e| e.source == ".revu.yaml reviews.path_filters")
    );
    assert_eq!(empty.diagnostics.len(), 2);
    assert_eq!(
        empty.diagnostics[0],
        ".revu.yaml reviews.path_filters: ignored unsafe pattern ../unsafe"
    );
    assert!(
        empty.diagnostics[1]
            .starts_with(".revu.yaml reviews.path_filters: ignored malformed pattern ")
    );
    assert_eq!(empty.diagnostics[1].len(), 500);
    put(root, ".revu.yaml", "reviews: [");
    put(root, ".coderabbit.yml", "reviews: {path_filters: ['!**']}");
    input.base_sha = commit(&git, root);
    let failed_open = select_review_input(
        &git,
        &input,
        SelectionOptions {
            review_ignore: Some(&[]),
            ..SelectionOptions::default()
        },
    );
    assert_eq!(failed_open.input.changed_files.len(), paths.len());
    assert_eq!(
        failed_open.diagnostics[0],
        ".revu.yaml: ignored .coderabbit.yml"
    );
    assert!(
        failed_open.diagnostics[1].starts_with(".revu.yaml: invalid YAML; path_filters ignored:")
    );
    input.base_sha = "missing-revision".into();
    let failed_git = select_review_input(&git, &input, SelectionOptions::default());
    assert_eq!(failed_git.input.changed_files, ["a.ts"]);
    assert_eq!(failed_git.diagnostics.len(), 10);
    assert!(
        failed_git
            .diagnostics
            .iter()
            .all(|d| d.starts_with("git show ") && d.contains("failed open:") && d.len() <= 500)
    );
}

#[test]
fn repo_rules_extglobs_apply_in_all_three_rule_views() {
    let (context, git) = setup();
    let root = &context.repo;
    put(
        root,
        ".revu.yaml",
        r#"
reviews:
  path_filters: ['@(src|lib)/**', '!**/*.@(test|spec).ts']
  path_instructions:
    - path: 'src/!(index).@(ts|tsx)'
      instructions: Review this source.
"#,
    );
    let revision = commit(&git, root);
    let paths = [
        "src/a.ts",
        "src/a.test.ts",
        "src/index.ts",
        "lib/.hidden.tsx",
        "bin/a.ts",
    ];
    let review = input(root, &revision, &revision, &paths);
    let selected = select_review_input(&git, &review, SelectionOptions::default());
    assert!(
        selected.diagnostics.is_empty(),
        "{:?}",
        selected.diagnostics
    );
    assert_eq!(
        selected.input.changed_files,
        ["lib/.hidden.tsx", "src/a.ts", "src/index.ts"]
    );

    let rules = match_rules_with_diagnostics(
        &git,
        root,
        &selected.input.changed_files,
        100,
        Default::default(),
    )
    .unwrap();
    assert_eq!(
        rules.rules["src/a.ts"][0].instructions,
        "Review this source."
    );
    assert!(rules.rules["src/index.ts"].is_empty());
    assert!(rules.rules["lib/.hidden.tsx"].is_empty());

    let mut agent = scope();
    agent.include = strings(&["@(src|lib)/**/*.@(ts|tsx)"]);
    agent.exclude = strings(&["**/*.@(test|spec).ts"]);
    let agents = resolve_custom_agents(&[agent], root).unwrap();
    assert!(agents.diagnostics.is_empty());
    assert_eq!(
        matching_paths(&agents.agents[0], &strings(&paths)),
        ["src/a.ts", "src/index.ts", "lib/.hidden.tsx"]
    );
}

#[test]
fn repo_rules_refuses_checkout_config_symlink_outside_reviewed_root() {
    let (context, git) = setup();
    let outside = context.root().join("outside.yaml");
    fs::write(
        &outside,
        "reviews: {path_instructions: [{path: '**', instructions: OUTSIDE_SENTINEL}]}",
    )
    .unwrap();
    symlink(&outside, context.repo.join(".revu.yaml")).unwrap();
    put(
        &context.repo,
        ".coderabbit.yaml",
        "reviews: {path_instructions: [{path: '**', instructions: FALLBACK_SENTINEL}]}",
    );
    let error = match_rules_with_diagnostics(
        &git,
        &context.repo,
        &strings(&["file.ts"]),
        100,
        Default::default(),
    )
    .unwrap_err()
    .to_string();
    assert!(
        error.contains(".revu.yaml") && error.contains("configuration escapes reviewed root"),
        "{error}"
    );
    assert!(!error.contains("OUTSIDE_SENTINEL"));
}

#[test]
fn repo_rules_docs_bounds_and_rule_errors() {
    let (context, git) = setup();
    let root = &context.repo;
    put(
        root,
        "app/.revu.yml",
        "reviews:\n  path_instructions:\n    - path: '*.ts'\n      instructions: 'Read a.md (b.md) and a.md ../outside.md /etc/abs.md huge.md link.md docs/nested.md head-only.md'\n",
    );
    put(root, "app/a.md", "1234567890abcdefghi");
    put(root, "app/b.md", "second");
    put(root, "outside.md", "outside sentinel");
    put(root, "app/huge.md", "x".repeat(1024 * 1024 + 1));
    symlink(root.join("outside.md"), root.join("app/link.md")).unwrap();
    let files = strings(&["app/a.ts", "app/inner/b.ts"]);
    let result =
        match_rules_with_diagnostics(&git, root, &files, 3, MatchRulesOptions::default()).unwrap();
    let docs = &result.rules["app/a.ts"][0].docs;
    assert_eq!(
        docs.iter()
            .map(|doc| (doc.path.as_str(), doc.text.as_str()))
            .collect::<Vec<_>>(),
        [("app/a.md", "1234567890ab"), ("app/b.md", "second")]
    );
    assert!(result.rules["app/inner/b.ts"].is_empty());

    put(root, "app/docs/nested.md", "base 🦊 text beyond budget");
    let base = commit(&git, root);
    put(root, "app/docs/nested.md", "changed doc at head");
    fs::remove_file(root.join("app/b.md")).unwrap();
    put(root, "app/head-only.md", "head-only sentinel");
    let head = commit(&git, root);
    let pinned = match_rules_with_diagnostics(
        &git,
        root,
        &files,
        3,
        MatchRulesOptions {
            source: RuleSource::BaseCommit(&base),
            ..Default::default()
        },
    )
    .unwrap();
    let review = input(root, &base, &head, &["app/a.ts"]);
    let pack = assemble_input_pack(&review, &pinned.rules, &InputPackContext::default());
    assert!(
        pack.contains("### app/docs/nested.md\n```text\nbase 🦊 text\n```"),
        "{pack}"
    );
    assert!(pack.contains("### app/b.md\n```text\nsecond\n```"));
    for marker in [
        "beyond budget",
        "changed doc",
        "head-only se",
        "outside sent",
        "### app/head-only.md",
        "### outside.md",
        "### app/link.md",
        "### app/huge.md",
    ] {
        assert!(!pack.contains(marker), "{marker} leaked into pack");
    }
    let checkout =
        match_rules_with_diagnostics(&git, root, &files, 3, MatchRulesOptions::default()).unwrap();
    let pack = assemble_input_pack(&review, &checkout.rules, &InputPackContext::default());
    assert!(
        pack.contains("### app/docs/nested.md\n```text\nchanged doc \n```"),
        "{pack}"
    );
    assert!(!pack.contains("### app/b.md"));

    for (yaml, expected) in [
        ("reviews: [", "invalid YAML:"),
        (
            "reviews: {path_instructions: null}",
            "reviews.path_instructions must be an array",
        ),
        (
            "reviews: {path_instructions: [{path: '*.ts', instructions: good}, {path: 7}]}",
            "reviews.path_instructions[1] needs path and instructions strings",
        ),
    ] {
        put(root, "app/.revu.yml", yaml);
        let error =
            match_rules_with_diagnostics(&git, root, &files, 3, MatchRulesOptions::default())
                .unwrap_err()
                .to_string();
        assert!(
            error.starts_with(&format!("{}/app/.revu.yml: {expected}", root.display())),
            "{error}"
        );
    }
}

#[test]
fn repo_rules_trivial_change_and_failed_probe() {
    let (context, git) = setup();
    let root = &context.repo;
    put(root, "a.ts", "one two\n");
    put(
        root,
        "package.json",
        "{\n  \"dependencies\": {\n    \"pkg\": \"^1.0.0\"\n  }\n}\n",
    );
    put(root, "bun.lock", "old\n");
    let base = commit(&git, root);
    put(root, "a.ts", "one  two\n");
    let whitespace = commit(&git, root);
    let mut whitespace_input = input(root, &base, &whitespace, &["a.ts"]);
    assert_eq!(
        detect_trivial_change(&git, &whitespace_input, None).reason,
        Some(TrivialReason::WhitespaceOnly)
    );
    whitespace_input.mode = ReviewMode::Scan;
    assert_eq!(
        detect_trivial_change(&git, &whitespace_input, None).reason,
        None
    );
    put(
        root,
        "package.json",
        "{\n  \"dependencies\": {\n    \"pkg\": \"^2.0.0\"\n  }\n}\n",
    );
    put(root, "bun.lock", "new\n");
    let head = commit(&git, root);
    let mut version_input = input(root, &whitespace, &head, &["package.json", "bun.lock"]);
    version_input.hunks = revu_engine::diff::parse::parse_unified_diff(&run(
        &git,
        root,
        &["diff", &whitespace, &head],
    ))
    .unwrap();
    assert_eq!(
        detect_trivial_change(&git, &version_input, None).reason,
        Some(TrivialReason::DependencyVersionOnly)
    );
    version_input.changed_files.push("a.ts".into());
    assert_eq!(
        detect_trivial_change(&git, &version_input, None).reason,
        None
    );
    version_input.changed_files.pop();
    version_input.hunks.clear();
    assert_eq!(
        detect_trivial_change(&git, &version_input, None).reason,
        None
    );
    version_input.head_sha = "missing-revision".into();
    let failed = detect_trivial_change(&git, &version_input, None);
    assert_eq!(failed.reason, None);
    assert_eq!(
        failed.diagnostics,
        ["Selection diagnostic: git diff -w failed"]
    );
}

const SCOPE_ID: &str =
    "custom-agent:59bbc60b3a0f5ee4bc8e187d22432888ad5beb217d9b47fe60919c5737e90f0c";
const SCOPE_HASH: &str = "272f8694d00dcb85819bff021e8b94db109f5d09cb929f02d8a31e32f8b1842f";

fn scope() -> CustomAgent {
    CustomAgent {
        name: " Scope ".into(),
        instructions: Some("Review carefully.\n".into()),
        include: strings(&[" ./src/** ", "src/**"]),
        exclude: strings(&["src/tests/**"]),
        ..CustomAgent::default()
    }
}

#[test]
fn repo_rules_inline_agent_reference_identity_and_definition_hash() {
    let context = TestContext::new().unwrap();
    let agent = scope();
    let mut edited = agent.clone();
    edited.instructions = Some("Review only this change.".into());
    let mut scoped = agent.clone();
    scoped.include = strings(&["lib/**"]);
    let result =
        resolve_custom_agents(&[agent.clone(), agent, edited, scoped], &context.repo).unwrap();
    assert!(result.diagnostics.is_empty());
    assert_eq!(result.agents[0], result.agents[1]);
    let a = &result.agents[0];
    assert_eq!(
        (
            &*a.name,
            &*a.instructions,
            &*a.identity,
            &*a.custom_agents_hash
        ),
        ("Scope", "Review carefully.\n", SCOPE_ID, SCOPE_HASH)
    );
    assert_eq!(
        matching_paths(
            a,
            &strings(&[
                "./src/a.ts",
                "src/tests/a.ts",
                "outside.ts",
                "../src/a.ts",
                "src/.dot.ts"
            ])
        ),
        ["src/a.ts", "src/.dot.ts"]
    );
    for variant in &result.agents[2..] {
        assert_eq!(variant.identity, a.identity);
        assert_ne!(variant.custom_agents_hash, a.custom_agents_hash);
    }
}

#[test]
fn repo_rules_file_agent_bad_neighbors_and_code_point_limit() {
    use CustomAgentDiagnosticCode::*;
    let context = TestContext::new().unwrap();
    let root = &context.repo;
    put(context.root(), "outside.md", "outside sentinel");
    symlink(context.root().join("outside.md"), root.join("escape.md")).unwrap();
    symlink("loop.md", root.join("loop.md")).unwrap();
    fs::create_dir(root.join("folder")).unwrap();
    put(root, "bad.md", [0xff]);
    put(root, "nul.md", b"before\0after");
    put(root, "empty.md", "");
    put(root, "valid.md", "Review carefully.\n");
    put(root, "at.md", "😀".repeat(10_000));
    put(root, "over.md", "😀".repeat(10_002));
    let absolute = context.root().join("outside.md");
    let cases = [
        ("../outside.md", FileUnsafe),
        (absolute.to_str().unwrap(), FileUnsafe),
        ("escape.md", FileUnsafe),
        ("missing.md", FileMissing),
        ("folder", FileNonregular),
        ("loop.md", FileNonregular),
        ("valid.md/child.md", FileUnreadable),
        ("bad.md", FileInvalidUtf8),
        ("nul.md", FileBinary),
        ("empty.md", InstructionsEmpty),
    ];
    let mut configured: Vec<_> = cases
        .iter()
        .map(|(file, _)| CustomAgent {
            name: (*file).into(),
            file: Some((*file).into()),
            ..CustomAgent::default()
        })
        .collect();
    configured.extend([
        CustomAgent {
            file: Some("valid.md".into()),
            instructions: None,
            ..scope()
        },
        CustomAgent {
            name: "Emoji".into(),
            file: Some("at.md".into()),
            ..CustomAgent::default()
        },
        CustomAgent {
            name: "Emoji".into(),
            file: Some("over.md".into()),
            ..CustomAgent::default()
        },
    ]);
    let resolved = resolve_custom_agents(&configured, root).unwrap();
    assert_eq!(resolved.diagnostics.len(), cases.len() + 1);
    for (diagnostic, (name, code)) in resolved.diagnostics.iter().zip(cases) {
        assert_eq!((diagnostic.name.as_str(), diagnostic.code), (name, code));
    }
    assert_eq!(
        resolved.diagnostics.last().unwrap().code,
        InstructionsTruncated
    );
    assert_eq!(resolved.agents.len(), 3);
    assert_eq!(resolved.agents[0].identity, SCOPE_ID);
    assert_eq!(resolved.agents[0].custom_agents_hash, SCOPE_HASH);
    assert_eq!(resolved.agents[1], resolved.agents[2]);
    assert_eq!(resolved.agents[2].instructions, "😀".repeat(10_000));
    assert_eq!(
        resolved.agents[2].identity,
        "custom-agent:1d0d3f6d78a6c64b7eb2208939eb4a4fa997a6eb7000393849c1072172ff78ea"
    );
    assert_eq!(
        resolved.agents[2].custom_agents_hash,
        "faad1c36ae66aaaa81a612c081069f7c009925368e802e429e79b943ebfe4379"
    );
}

#[test]
fn repo_rules_diff_rename_delete_binary_and_blobs() {
    let (context, git) = setup();
    let root = &context.repo;
    let lines = "one\ntwo\nthree\nfour\nfive\nsix\nseven\neight\nnine\nten\n";
    put(root, "old.txt", lines);
    put(root, "bin.dat", b"old\x00binary");
    let old = commit(&git, root);
    fs::rename(root.join("old.txt"), root.join("new.txt")).unwrap();
    let pure = commit(&git, root);
    let pure_map = map_old_to_new(&git, root, &old, &pure, "old.txt");
    assert_eq!(pure_map.status, LineMapStatus::Renamed);
    assert_eq!(pure_map.new_path.as_deref(), Some("new.txt"));
    assert!(pure_map.diff_position(DiffSide::Right, 1).is_none());
    put(
        root,
        "new.txt",
        lines
            .replace("two\n", "two\ninserted\n")
            .replace("eight\n", ""),
    );
    put(root, "bin.dat", b"new\x00binary");
    put(root, "large.txt", "x".repeat(REVIEWED_SOURCE_BYTES + 1));
    put(root, "invalid.txt", [0xff]);
    let changed = commit(&git, root);
    let renamed = map_old_to_new(&git, root, &old, &changed, "old.txt");
    assert_eq!(renamed.status, LineMapStatus::Renamed);
    assert_eq!(
        renamed.map_line(2),
        MappedLine {
            line: 2,
            status: MapStatus::Unchanged
        }
    );
    assert_eq!(
        renamed.map_line(4),
        MappedLine {
            line: 5,
            status: MapStatus::Moved
        }
    );
    assert_eq!(
        renamed.map_line(8),
        MappedLine {
            line: 8,
            status: MapStatus::InChangedHunk
        }
    );
    let added = renamed.diff_position(DiffSide::Right, 3).unwrap();
    assert_eq!(
        (added.path, added.side, added.position),
        (Some("new.txt"), DiffSide::Right, 1)
    );
    let removed = renamed.diff_position(DiffSide::Left, 8).unwrap();
    assert_eq!(
        (removed.path, removed.side, removed.position),
        (Some("old.txt"), DiffSide::Left, 3)
    );
    let binary = map_old_to_new(&git, root, &old, &changed, "bin.dat");
    assert_eq!(binary.status, LineMapStatus::Unknown);
    assert_eq!(
        binary.change.as_ref().unwrap().status,
        ChangeStatus::Modified
    );
    assert!(binary.diff_position(DiffSide::Right, 1).is_none());
    fs::remove_file(root.join("new.txt")).unwrap();
    let deleted = commit(&git, root);
    let mapped_delete = map_old_to_new(&git, root, &changed, &deleted, "new.txt");
    assert_eq!(mapped_delete.status, LineMapStatus::Deleted);
    assert_eq!(mapped_delete.new_path, None);
    assert_eq!(
        mapped_delete.diff_position(DiffSide::Left, 1).unwrap().path,
        Some("new.txt")
    );
    let blob = |sha, file| run(&git, root, &["rev-parse", &format!("{sha}:{file}")]);
    let old_blob = blob(&old, "old.txt");
    let new_blob = blob(&changed, "new.txt");
    assert_eq!(
        map_blob_to_blob(&git, root, &old_blob, &new_blob).status,
        LineMapStatus::Changed
    );
    for bad in [
        blob(&changed, "large.txt"),
        blob(&changed, "invalid.txt"),
        blob(&changed, "bin.dat"),
        changed,
        "a".repeat(40),
    ] {
        let mapped = map_blob_to_blob(&git, root, &old_blob, &bad);
        assert_eq!(mapped.status, LineMapStatus::Unknown);
        assert!(mapped.diff_position(DiffSide::Right, 1).is_none());
    }
}

#[test]
fn repo_rules_pr_entry_checks_fail_open_to_the_base_fallback() {
    let (context, git) = setup();
    let root = &context.repo;
    put(
        root,
        ".revu.yaml",
        "reviews:\n  path_filters: ['!app/skip.ts']\n  path_instructions: [{path: '**/*.ts', instructions: Base fallback; read AGENTS.md}]\n",
    );
    put(root, "AGENTS.md", "unreadable convention and rule document");
    put(
        root,
        "app/.revu.yaml",
        "reviews: {path_filters: ['!app/keep.ts']}",
    );
    symlink(
        "reviews: {path_filters: ['!keep.ts']}",
        root.join("app/.revu.yml"),
    )
    .unwrap();
    put(root, "app/.coderabbit.yaml", "x".repeat(1024 * 1024 + 1));
    put(root, "app/AGENTS.md/ordinary", "entry is a directory");
    symlink("symlink convention payload", root.join("app/CLAUDE.md")).unwrap();
    let base = commit(&git, root);
    put(
        root,
        "app/.coderabbit.yml",
        "reviews: {path_instructions: [{path: '**', instructions: Head only}]}",
    );
    let head = commit(&git, root);
    let trace = context.root().join("base-rule-trace");
    let script = context.root().join("controlled-git");
    shell_fixture(
        &script,
        format!(
            r#"#!/bin/sh
shift 6
printf '%s\n' "$*" >> '{}'
case "$1:$2" in
  show:*:app/.revu.yaml|show:*:AGENTS.md) echo 'forced blob error' >&2; exit 2;;
esac
exec /usr/bin/git "$@"
"#,
            trace.display()
        ),
    )
    .unwrap();
    let git = git.with_executable(script);
    let mut input = input(
        root,
        &base,
        &head,
        &["app/keep.ts", "app/also.ts", "app/skip.ts"],
    );
    input.mode = ReviewMode::Pr;
    let selected = select_review_input(&git, &input, SelectionOptions::default());
    assert_eq!(selected.input.changed_files, ["app/also.ts", "app/keep.ts"]);
    assert_eq!(selected.input.hunks.len(), 2);
    let matched = match_rules_with_diagnostics(
        &git,
        root,
        &selected.input.changed_files,
        4_000,
        MatchRulesOptions {
            source: RuleSource::BaseCommit(&base),
            base_sha: Some(&base),
            agents_md_rules: None,
        },
    )
    .unwrap();
    let pack = assemble_input_pack(
        &selected.input,
        &matched.rules,
        &InputPackContext::default(),
    );
    assert!(pack.contains("Base fallback"));
    assert!(!pack.contains("Head only"));
    assert!(!pack.contains("symlink convention payload"));
    assert!(!pack.contains("unreadable convention and rule document"));
    assert_eq!(selected.diagnostics.len(), 2, "{:?}", selected.diagnostics);
    assert_eq!(matched.diagnostics.len(), 4, "{:?}", matched.diagnostics);
    assert_eq!(
        matched
            .diagnostics
            .iter()
            .filter(|note| note.starts_with("base rule AGENTS.md")
                && note.contains("forced blob error"))
            .count(),
        1
    );
    for diagnostics in [&selected.diagnostics, &matched.diagnostics] {
        assert!(
            diagnostics
                .iter()
                .any(|note| note.contains("app/.revu.yaml") && note.contains("forced blob error"))
        );
        assert!(
            diagnostics
                .iter()
                .any(|note| note.contains("app/.coderabbit.yaml") && note.contains("read limit"))
        );
    }
    assert!(
        matched
            .diagnostics
            .iter()
            .any(|note| note.contains("app/AGENTS.md") && note.contains("not a regular file"))
    );
    let trace = fs::read_to_string(trace).unwrap();
    for (path, calls) in [
        ("app/.revu.yaml", 2),
        ("app/.coderabbit.yaml", 2),
        ("AGENTS.md", 1),
    ] {
        let lookup = format!("ls-tree --full-tree -z {base} -- :(literal){path}");
        let read = format!("show {base}:{path}");
        assert_eq!(trace.lines().filter(|line| *line == lookup).count(), calls);
        assert_eq!(trace.lines().filter(|line| *line == read).count(), calls);
        assert!(trace.find(&lookup).unwrap() < trace.find(&read).unwrap());
    }
    for path in [
        "app/.revu.yml",
        "app/.coderabbit.yml",
        "app/CLAUDE.md",
        "app/AGENTS.md",
    ] {
        assert!(trace.contains(&format!(":(literal){path}")));
        assert!(!trace.contains(&format!("show {base}:{path}")));
    }
}

#[test]
fn repo_rules_nonmissing_git_read_does_not_hide_fallback() {
    let (context, git) = setup();
    let script = context.root().join("controlled-git");
    shell_fixture(&script, "#!/bin/sh\nshift 6\ncase \"$2\" in\n  *:app/.revu.yaml) echo 'transient failure' >&2; exit 2;;\n  *:.revu.yaml) printf 'reviews: {path_filters: [\"!app/skip.ts\"]}';;\n  *) echo 'does not exist' >&2; exit 128;;\nesac\n").unwrap();
    let git = git.with_executable(script);
    let input = input(
        &context.repo,
        "base",
        "head",
        &["app/keep.ts", "app/skip.ts"],
    );
    let selected = select_review_input(&git, &input, SelectionOptions::default());
    assert_eq!(selected.input.changed_files, ["app/keep.ts"]);
    assert_eq!(
        selected.excluded[0].source,
        ".revu.yaml reviews.path_filters"
    );
    assert_eq!(
        selected.diagnostics,
        [
            "git show app/.revu.yaml failed open: git show base:app/.revu.yaml failed (exit 2): transient failure "
        ]
    );
}
