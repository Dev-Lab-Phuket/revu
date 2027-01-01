#[path = "providers_support/local_gitnexus.rs"]
mod local_gitnexus;
mod providers_support;
mod support {
    pub mod stages;
}

use providers_support::{Sandbox, assert_pid_reaped, assert_reaped};
use revu_core::{
    config::parse_config,
    input::repo_identity::repo_key,
    types::{DiffHunk, HasTest, QmdStatus, ReviewInput, ReviewMode, RiskPriority, Status},
};
use revu_engine::{
    context::{
        ContextProvider, GitContextProvider, LEAN_CTX_HINTS, bound_provider_text,
        gitnexus::GitNexusContextProvider,
        linked::{LINKED_SEARCH_MAX_BYTES, LINKED_TIMEOUT, LinkedOptions, LinkedStatus},
        mcp::{McpError, McpSession},
        qmd::{QmdOptions, QmdScope, qmd_evidence, qmd_evidence_observing_spawn, qmd_retrieve},
        snapshot::{
            SnapshotAnalyzer, SnapshotOptions, SnapshotPreparation, prepare_snapshot,
            resolve_snapshot_analyzer,
        },
    },
    input::{
        chunk::CallerStatus,
        git::{
            Git,
            callers::{EvidenceLimits, EvidenceRequest},
        },
    },
    providers::build_context_provider,
    stages::{linked::run_linked_stage, risk::run_risk_stage},
};
use serde_json::{Value, json};
use std::{
    fs, io,
    os::unix::fs::symlink,
    path::{Path, PathBuf},
    sync::{Arc, atomic::AtomicBool},
    time::{Duration, Instant},
};

fn assert_env_names(path: &Path, expected: &[&str]) {
    let names = fs::read_to_string(path).unwrap();
    let mut actual: Vec<_> = names
        .lines()
        .filter(|name| !matches!(*name, "PWD" | "SHLVL" | "_"))
        .collect();
    actual.sort_unstable();
    assert_eq!(actual, expected);
}

fn env(sandbox: &Sandbox) -> revu_core::child_env::ChildEnv {
    let mut env = sandbox.env();
    env.insert(
        "PATH".into(),
        std::env::join_paths([
            sandbox.path("bin"),
            PathBuf::from("/usr/bin"),
            PathBuf::from("/bin"),
        ])
        .unwrap(),
    );
    env
}

fn git(sandbox: &Sandbox, cwd: &Path, args: &[&str]) -> String {
    let output = sandbox
        .command("/usr/bin/git")
        .current_dir(cwd)
        .args(args)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "git {args:?}: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8(output.stdout).unwrap().trim().into()
}

fn init(s: &Sandbox, root: &Path) {
    fs::create_dir_all(root).unwrap();
    git(s, root, &["init", "-b", "main", "-q"]);
    git(s, root, &["config", "user.name", "Fixture"]);
    git(
        s,
        root,
        &["config", "user.email", "fixture@example.invalid"],
    );
}

fn commit(s: &Sandbox, root: &Path, title: &str) -> String {
    git(s, root, &["add", "--all"]);
    git(s, root, &["commit", "-qm", title]);
    git(s, root, &["rev-parse", "HEAD"])
}

fn input(cwd: &Path, base: &str, head: &str, files: &[&str]) -> ReviewInput {
    ReviewInput {
        repo: cwd.display().to_string(),
        cwd: cwd.display().to_string(),
        mode: ReviewMode::Pr,
        pr: Some(1),
        base_sha: base.into(),
        head_sha: head.into(),
        hunks: vec![],
        changed_files: files.iter().map(|s| (*s).into()).collect(),
        author_instructions: None,
        source_snapshot: None,
    }
}

fn hunk(file: &str, text: &str, line: u64) -> DiffHunk {
    let mut old_lines = 0;
    let mut new_lines = 0;
    let mut added_lines = Vec::new();
    for row in text.lines() {
        if row.starts_with(['-', ' ']) {
            old_lines += 1;
        }
        if row.starts_with('+') {
            added_lines.push(line + new_lines);
        }
        if row.starts_with(['+', ' ']) {
            new_lines += 1;
        }
    }
    DiffHunk {
        file: file.into(),
        text: format!(
            "@@ -{},{} +{},{} @@\n{}",
            if old_lines == 0 { line - 1 } else { line },
            old_lines,
            line,
            new_lines,
            text.trim_end_matches('\n')
        ),
        new_start: line,
        new_lines,
        added_lines,
    }
}

fn callers<'a>(input: &'a ReviewInput) -> EvidenceRequest<'a> {
    EvidenceRequest {
        input,
        files: &input.changed_files,
        symbols: &[],
        symbols_complete: true,
        chunk: None,
        limits: EvidenceLimits {
            max_symbols: 10,
            max_sites_per_symbol: 5,
            max_bytes: 8000,
        },
        cancelled: None,
        risk_report: None,
    }
}

#[test]
fn providers_context_git() {
    let sandbox = Sandbox::new();
    let cwd = sandbox.checkout();
    init(&sandbox, &cwd);
    fs::write(
        cwd.join("api.ts"),
        "// fixture\nexport function changed() {}\n",
    )
    .unwrap();
    fs::write(cwd.join("caller.ts"), "changed();\n").unwrap();
    let head = commit(&sandbox, &cwd, "reviewed");
    let mut input = input(&cwd, &head, &head, &["api.ts"]);
    input
        .hunks
        .push(hunk("api.ts", "+export function changed() {}", 2));
    sandbox.fake(
        "rg",
        "if [ \"$1\" = --version ]; then /usr/bin/env | /usr/bin/cut -d= -f1 > \"$HOME/rg-env\"; exit 0; fi\nprintf './api.ts\\0001\\n./caller.ts\\0001\\n'",
    );
    let mut env = env(&sandbox);
    for key in ["LANG", "LC_ALL", "MODEL_KEY", "RIPGREP_CONFIG_PATH"] {
        env.insert(key.into(), "C".into());
    }
    let shadow = cwd.join("rg");
    revu_core::test_support::shell_fixture(&shadow, "touch \"$HOME/checkout-rg\"; exit 99")
        .unwrap();
    let path = env.get(std::ffi::OsStr::new("PATH")).unwrap();
    let path =
        std::env::join_paths([cwd.clone()].into_iter().chain(std::env::split_paths(path))).unwrap();
    env.insert("PATH".into(), path);
    let provider = GitContextProvider::new(&env).with_executables("/usr/bin/git", "rg");
    assert_eq!(provider.check(&cwd).detail, "git and rg available");
    assert!(!sandbox.path("home/checkout-rg").exists());
    assert_env_names(
        &sandbox.path("home/rg-env"),
        &["HOME", "LANG", "LC_ALL", "PATH", "TMPDIR"],
    );
    assert_eq!(
        provider.excerpt(&cwd, "api.ts", 2, 0).unwrap(),
        "2: export function changed() {}"
    );
    assert!(provider.excerpt(&cwd, "missing.ts", 1, 0).is_err());
    assert_eq!(provider.excerpt(&cwd, "api.ts", 100, 0).unwrap(), "");
    let outside = sandbox.path("secret");
    fs::write(&outside, "SECRET").unwrap();
    symlink(&outside, cwd.join("unreadable.ts")).unwrap();
    assert!(provider.excerpt(&cwd, "unreadable.ts", 1, 0).is_err());
    assert!(!provider.check(&sandbox.path("missing")).ok);
    let limited = bound_provider_text("é".repeat(600_000), 1024 * 1024);
    assert!(
        limited.len() <= 1024 * 1024
            && limited.ends_with("[truncated: provider output exceeded 1048576 bytes]")
    );
    let report = run_risk_stage(&input, &provider, None);
    assert_eq!(report.report.status, Status::Partial);
    assert_eq!(report.report.entries[0].fan_in, -1);
    assert_eq!(report.report.entries[0].priority, RiskPriority::Medium);
    assert_eq!(report.findings[0].rule_id.as_deref(), Some("risk:test-gap"));
    assert_eq!(report.findings[0].line, 2);
    let sites = provider.caller_evidence(callers(&input)).unwrap();
    assert_eq!(sites.status, CallerStatus::Partial);
    assert_eq!(sites.sites.len(), 1);
    assert_eq!(sites.sites[0].file, "caller.ts");
    assert_eq!(sites.symbols.len(), 1);
    assert_eq!(sites.symbols[0].file, "api.ts");
    assert_eq!(sites.symbols[0].symbol, "changed");
    assert_eq!(sites.symbols[0].sites[0].file, "caller.ts");
    assert!(!sites.symbols[0].missing && !sites.symbols[0].truncated);
    fs::write(cwd.join("api.test.ts"), "test('api')\n").unwrap();
    let report = run_risk_stage(&input, &provider, None);
    assert_eq!(report.report.entries[0].has_test, HasTest::Yes);
    assert!(report.findings.is_empty());
    fs::remove_file(cwd.join("api.test.ts")).unwrap();
    fs::remove_file(cwd.join("api.ts")).unwrap();
    symlink(&outside, cwd.join("api.ts")).unwrap();
    assert!(run_risk_stage(&input, &provider, None).findings.is_empty());
    let failed = GitContextProvider::new(&env)
        .with_executables(sandbox.path("missing-git"), sandbox.path("missing-rg"));
    let report = run_risk_stage(&input, &failed, None);
    assert_eq!(report.report.status, Status::Partial);
    assert_eq!(report.report.entries.len(), 1);
    assert_eq!(report.report.entries[0].fan_in, -1);
    assert!(report.findings.is_empty());
}

#[test]
fn providers_context_git_risk_keeps_test_gap_when_caller_search_times_out() {
    let s = Sandbox::new();
    let cwd = s.checkout();
    init(&s, &cwd);
    fs::write(cwd.join("api.ts"), "function changed() {}\n").unwrap();
    let head = commit(&s, &cwd, "reviewed");
    let mut input = input(&cwd, &head, &head, &["api.ts"]);
    input
        .hunks
        .push(hunk("api.ts", "+function changed() {}", 1));
    let rg = s.fake(
        "rg-timeout",
        "if [ \"$1\" = --version ]; then exit 0; fi\nprintf 'search\\n' >> searches\nexec /bin/sleep 30",
    );
    let provider = GitContextProvider::new(&env(&s)).with_executables("/usr/bin/git", rg);

    let stage = run_risk_stage(&input, &provider, None);
    assert_eq!(stage.report.status, Status::Partial);
    assert_eq!(
        stage.report.summary,
        "1 changed files; fan-in unknown without index"
    );
    assert_eq!(stage.report.entries.len(), 1);
    let entry = &stage.report.entries[0];
    assert_eq!(entry.file, "api.ts");
    assert_eq!(entry.symbol, "changed");
    assert_eq!(entry.fan_in, -1);
    assert!(entry.flows.is_empty());
    assert_eq!(entry.has_test, HasTest::No);
    // Match origin/main's standalone Git risk fallback, not caller ranking.
    assert_eq!(entry.priority, RiskPriority::Medium);
    assert_eq!(
        stage.report.notes.as_ref().unwrap(),
        &[
            "caller search unavailable for changed",
            "priorities are grep heuristics; escalation not eligible",
        ]
    );
    assert_eq!(stage.findings.len(), 1);
    assert_eq!(stage.findings[0].rule_id.as_deref(), Some("risk:test-gap"));
    assert_eq!(stage.findings[0].file, "api.ts");
    assert_eq!(stage.findings[0].line, 1);
    assert_eq!(
        fs::read_to_string(cwd.join("searches")).unwrap(),
        "search\n"
    );
}

#[test]
fn providers_context_git_excludes_declarations_outside_requested_files() {
    let s = Sandbox::new();
    let cwd = s.checkout();
    init(&s, &cwd);
    fs::write(cwd.join("api.ts"), "export function changed() {}\n").unwrap();
    fs::write(
        cwd.join("a-other.ts"),
        "export async function* changed() {}\nexport const other = changed();\n",
    )
    .unwrap();
    // Declaration-only matches must not exhaust the ambiguity threshold either.
    fs::write(
        cwd.join("b-unchanged.ts"),
        "function changed() {}\nfunction*changed() {}\nfunction * changed() {}\nasync function *changed() {}\n".repeat(51),
    )
    .unwrap();
    fs::write(
        cwd.join("caller.ts"),
        "import { changed } from './api';\nchanged();\n",
    )
    .unwrap();
    let head = commit(&s, &cwd, "reviewed");
    let mut input = input(&cwd, &head, &head, &["api.ts", "a-other.ts"]);
    input
        .hunks
        .push(hunk("api.ts", "+export function changed() {}", 1));
    input.hunks.push(hunk(
        "a-other.ts",
        "+export async function* changed() {}\n+export const other = changed();",
        1,
    ));
    let provider = GitContextProvider::new(&env(&s));
    let scoped = input.with_changes(vec![input.hunks[0].clone()], vec!["api.ts".into()]);
    let (chunks, pack) = ordinary_evidence(&s, &input, &scoped, |request| {
        provider
            .caller_evidence(EvidenceRequest {
                limits: EvidenceLimits {
                    max_sites_per_symbol: 1,
                    ..request.limits
                },
                ..request
            })
            .unwrap()
    });
    assert_eq!(pack.status, Status::Partial);
    assert_eq!(pack.symbols.len(), 1);
    assert_eq!(pack.symbols[0].file, "api.ts");
    assert_eq!(pack.symbols[0].symbol, "changed");
    assert_eq!(
        pack.symbols[0]
            .sites
            .iter()
            .map(|site| (site.file.as_str(), site.line))
            .collect::<Vec<_>>(),
        [("a-other.ts", 2)]
    );
    assert_eq!(evidence_budget(&scoped, Some(&chunks[0]), &pack), 40);

    // With only declaration matches, a genuine changed export must not qualify
    // for a discount. Use a separately scoped chunk within the comparison.
    fs::write(
        cwd.join("a-other.ts"),
        "export async function* changed() {}\n",
    )
    .unwrap();
    fs::remove_file(cwd.join("caller.ts")).unwrap();
    fs::write(
        cwd.join("b-unchanged.ts"),
        "export function* changed() {}\n",
    )
    .unwrap();
    input.head_sha = commit(&s, &cwd, "declarations only");
    input.hunks[1] = hunk("a-other.ts", "+export async function* changed() {}", 1);
    let scoped = input.with_changes(vec![input.hunks[0].clone()], vec!["api.ts".into()]);
    let (chunks, pack) = ordinary_evidence(&s, &input, &scoped, |request| {
        provider.caller_evidence(request).unwrap()
    });
    assert_eq!(pack.status, Status::Partial);
    assert!(pack.symbols[0].missing);
    assert!(pack.symbols[0].sites.is_empty());
    assert_eq!(evidence_budget(&scoped, Some(&chunks[0]), &pack), 40);
}

#[test]
fn providers_context_git_fallback_shares_file_hints_between_chunks() {
    use revu_engine::input::{
        chunk::{ChunkLimits, ChunkOptions, Treatment, chunk_review_input},
        git::callers::enrich_caller_context_for_input,
    };
    use std::collections::BTreeMap;

    let s = Sandbox::new();
    let cwd = s.checkout();
    init(&s, &cwd);
    fs::write(
        cwd.join("api.ts"),
        "function first() {}\n\n\n\nfunction second() {}\n",
    )
    .unwrap();
    fs::write(cwd.join("calls.ts"), "first();\nsecond();\n").unwrap();
    let head = commit(&s, &cwd, "two declarations in one file");
    let mut input = input(&cwd, &head, &head, &["api.ts"]);
    input.hunks = vec![
        hunk("api.ts", "+function first() {}", 1),
        hunk("api.ts", "+function second() {}", 5),
    ];
    let mut chunks = chunk_review_input(
        &input,
        &Default::default(),
        ChunkLimits {
            max_files: 10,
            max_diff_lines: 100,
        },
        ChunkOptions {
            hunk_treatments: Some(&BTreeMap::from([(1, Treatment::Light)])),
            ..Default::default()
        },
    );
    assert_eq!(chunks.len(), 2);
    let rg = s.fake(
        "file-hints-rg",
        "if [ \"$1\" = --version ]; then exit 0; fi\nprintf './calls.ts\\0001\\n'",
    );
    let provider = GitNexusContextProvider::new(
        GitContextProvider::new(&env(&s)).with_executables("/usr/bin/git", rg),
        None,
        None,
        5,
        Arc::default(),
    );
    let evidence = enrich_caller_context_for_input(
        &Git::new(&env(&s)),
        &input,
        &head,
        &mut chunks,
        Default::default(),
        Some(&|request| {
            assert!(!request.symbols_complete);
            assert!(request.symbols.is_empty());
            Ok(provider.caller_evidence(request).unwrap())
        }),
    )
    .unwrap();
    for ((evidence, chunk), (line, budget)) in
        evidence.into_iter().zip(&chunks).zip([(1, 40), (5, 8)])
    {
        assert_eq!(chunk.input.hunks.len(), 1);
        assert_eq!(chunk.input.hunks[0].new_start, line);
        let pack = evidence.unwrap().into_pack();
        assert_eq!(pack.status, Status::Partial, "chunk at line {line}");
        assert_eq!(pack.omitted_symbols, 0);
        assert_eq!(pack.symbols.len(), 1);
        let hint = &pack.symbols[0];
        assert_eq!((hint.symbol.as_str(), hint.declaration_line), ("first", 0));
        assert_eq!(hint.sites.len(), 1);
        assert_eq!(
            (hint.sites[0].file.as_str(), hint.sites[0].line),
            ("calls.ts", 1)
        );
        assert_eq!(evidence_budget(&chunk.input, Some(chunk), &pack), budget);
    }
}

#[test]
fn providers_context_git_competing_declarations_are_advisory() {
    let s = Sandbox::new();
    let cwd = s.checkout();
    init(&s, &cwd);
    fs::write(cwd.join("api.ts"), "export function changed() {}\n").unwrap();
    fs::write(
        cwd.join("other.ts"),
        "export function changed() {}\nchanged();\n",
    )
    .unwrap();
    let head = commit(&s, &cwd, "reviewed");
    let mut input = input(&cwd, &head, &head, &["api.ts"]);
    input.hunks = vec![hunk("api.ts", "+export function changed() {}", 1)];
    let provider = GitContextProvider::new(&env(&s));
    // The competing declaration is unchanged, then included in a comparison-wide hunk.
    for known in [false, true] {
        if known {
            input.changed_files.push("other.ts".into());
            input.hunks.push(hunk(
                "other.ts",
                "+export function changed() {}\n+changed();",
                1,
            ));
        }
        let scoped = input.with_changes(vec![input.hunks[0].clone()], vec!["api.ts".into()]);
        let (chunks, pack) = ordinary_evidence(&s, &input, &scoped, |request| {
            provider.caller_evidence(request).unwrap()
        });
        assert_eq!(pack.status, Status::Partial);
        assert_eq!(pack.symbols[0].sites.len(), 1);
        assert_eq!(pack.symbols[0].sites[0].line, 2);
        assert_eq!(evidence_budget(&scoped, Some(&chunks[0]), &pack), 40);
    }
}

#[test]
fn providers_context_git_preserves_real_references_on_declaration_lines() {
    let s = Sandbox::new();
    let cwd = s.checkout();
    init(&s, &cwd);
    fs::write(cwd.join("api.ts"), "export function changed() {}\n").unwrap();
    fs::write(
        cwd.join("other.ts"),
        "import * as api from './api';\nexport function changed() { return api.changed(); }\n",
    )
    .unwrap();
    fs::write(
        cwd.join("a-unrelated.ts"),
        "export function changed() { return changed(); }\n",
    )
    .unwrap();
    fs::write(
        cwd.join("z-shadowed.ts"),
        "import { changed as local } from './api';\nfunction shadow(local: () => void) { local(); }\n",
    )
    .unwrap();
    fs::write(
        cwd.join("comment.ts"),
        "import * as api from './api';\nexport function changed() { /* api.changed() */ return 'api.changed()'; }\n/*\napi.changed();\n*/\n",
    )
    .unwrap();
    fs::write(
        cwd.join("wrong.ts"),
        "import * as api from './other';\nexport function changed() { return api.changed(); }\n",
    )
    .unwrap();
    fs::write(
        cwd.join("generators.ts"),
        "function*changed() {}\nfunction * changed() {}\nasync function *changed() {}\n".repeat(51),
    )
    .unwrap();
    let head = commit(&s, &cwd, "reviewed");
    let mut input = input(&cwd, &head, &head, &["api.ts"]);
    input.hunks = vec![hunk("api.ts", "+export function changed() {}", 1)];
    let provider = GitContextProvider::new(&env(&s));
    let (chunks, pack) = ordinary_evidence(&s, &input, &input, |request| {
        provider
            .caller_evidence(EvidenceRequest {
                limits: EvidenceLimits {
                    max_sites_per_symbol: 1,
                    ..request.limits
                },
                ..request
            })
            .unwrap()
    });
    assert_eq!(pack.status, Status::Partial);
    assert_eq!(pack.symbols[0].sites[0].file, "a-unrelated.ts");
    assert_eq!(pack.symbols[0].sites[0].line, 1);
    assert_eq!(evidence_budget(&input, Some(&chunks[0]), &pack), 40);
    let evidence = provider.caller_evidence(callers(&input)).unwrap();
    let sites = evidence
        .sites
        .iter()
        .map(|site| (site.file.as_str(), site.line))
        .collect::<Vec<_>>();
    assert_eq!(sites[0], ("a-unrelated.ts", 1));
    assert!(sites.contains(&("other.ts", 2)), "{sites:?}");
    assert!(sites.windows(2).all(|pair| pair[0] < pair[1]), "{sites:?}");
}

#[test]
fn providers_context_git_risk_keeps_known_files_when_probe_fails() {
    let sandbox = Sandbox::new();
    let cwd = sandbox.checkout();
    init(&sandbox, &cwd);
    fs::write(cwd.join("api.ts"), "export function changed() {}\n").unwrap();
    fs::write(cwd.join("api.test.ts"), "test('api')\n").unwrap();
    let head = commit(&sandbox, &cwd, "reviewed");
    let mut input = input(&cwd, &head, &head, &["api.ts", "../outside.ts"]);
    input
        .hunks
        .push(hunk("api.ts", "+export function changed() {}", 1));
    let rg = sandbox.fake("rg-none", "exit 1");
    // Let the real Git answer the shared PR policy's capability/config queries;
    // inject failures into the actual repository probe, not into policy preparation.
    let prelude =
        "case \" $* \" in *' --version '*|*' config '*) exec /usr/bin/git \"$@\";; esac\n";
    let failed = sandbox.fake(
        "git-failed",
        &format!("{prelude}printf 'private diagnostic' >&2; exit 2"),
    );
    let unexpected = sandbox.fake(
        "git-unexpected",
        &format!("{prelude}printf 'private output'"),
    );
    let overflow = sandbox.fake("git-overflow", &format!("{prelude}printf '%65s' x"));
    for (git, note) in [
        (failed, "git probe unsuccessful exit"),
        (sandbox.path("missing-git"), "git probe execution failed"),
        (unexpected, "git probe unexpected output"),
        (overflow, "git probe unexpected output"),
    ] {
        let provider = GitContextProvider::new(&env(&sandbox)).with_executables(git, &rg);
        let report = provider.risk_report(&input).unwrap();
        assert_eq!(report.status, Status::Partial, "{note}: {report:?}");
        assert_eq!(report.entries.len(), 1, "{note}: {report:?}");
        let entry = &report.entries[0];
        assert_eq!(entry.file, "api.ts", "{note}: {report:?}");
        assert_eq!(entry.symbol, "changed", "{note}: {report:?}");
        assert_eq!(entry.fan_in, -1, "{note}: {report:?}");
        assert!(entry.flows.is_empty(), "{note}: {report:?}");
        assert_eq!(entry.priority, RiskPriority::Low, "{note}: {report:?}");
        assert_eq!(entry.has_test, HasTest::Yes, "{note}: {report:?}");
        assert_eq!(
            report.notes.as_ref().unwrap(),
            &[
                note,
                "priorities are grep heuristics; escalation not eligible"
            ],
            "{note}: {report:?}"
        );
    }
    input.changed_files.clear();
    let provider =
        GitContextProvider::new(&env(&sandbox)).with_executables(sandbox.path("missing-git"), &rg);
    let report = provider.risk_report(&input).unwrap();
    assert_eq!(report.status, Status::Partial, "{report:?}");
    assert!(report.entries.is_empty(), "{report:?}");
    assert!(
        report
            .notes
            .as_ref()
            .unwrap()
            .iter()
            .any(|note| note == "git diff unavailable"),
        "{report:?}"
    );
}

#[test]
fn providers_context_git_unreadable_caller_is_partial() {
    let sandbox = Sandbox::new();
    let cwd = sandbox.checkout();
    init(&sandbox, &cwd);
    fs::write(cwd.join("api.ts"), "export function changed() {}\n").unwrap();
    fs::write(cwd.join("caller.ts"), "changed();\n").unwrap();
    fs::write(
        cwd.join("large.ts"),
        format!("changed();\n{}\n", "x".repeat(1024 * 1024)),
    )
    .unwrap();
    let head = commit(&sandbox, &cwd, "reviewed");
    let mut input = input(&cwd, &head, &head, &["api.ts"]);
    input
        .hunks
        .push(hunk("api.ts", "+export function changed() {}", 1));
    let provider = GitContextProvider::new(&env(&sandbox));
    let evidence = provider.caller_evidence(callers(&input)).unwrap();
    assert_eq!(evidence.status, CallerStatus::Partial);
    assert_eq!(evidence.sites.len(), 1);
    assert_eq!(evidence.sites[0].file, "caller.ts");
    assert_eq!(evidence.symbols.len(), 1);
    assert!(evidence.symbols[0].truncated);
    assert!(!evidence.symbols[0].missing);
}

#[test]
fn providers_context_git_risk_discovery_cancellation() {
    let sandbox = Sandbox::new();
    let cwd = sandbox.checkout();
    init(&sandbox, &cwd);
    for file in ["a.ts", "b.ts", "c.ts"] {
        fs::write(cwd.join(file), "export function changed() {}\n").unwrap();
    }
    let head = commit(&sandbox, &cwd, "reviewed");
    let mut input = input(&cwd, &head, &head, &["a.ts", "b.ts", "c.ts"]);
    input
        .hunks
        .push(hunk("a.ts", "+export function changed() {}", 1));
    let rg = sandbox.fake("blocked-rg", "if [ \"$1\" = --version ]; then exit 0; fi\nprintf '%s\\n' \"$$\" >> searches\nexec /bin/sleep 60");
    let provider = GitContextProvider::new(&env(&sandbox)).with_executables("/usr/bin/git", rg);
    let cancelled =
        || fs::read_to_string(cwd.join("searches")).is_ok_and(|text| text.ends_with('\n'));
    let started = Instant::now();
    let result = provider.caller_evidence(EvidenceRequest {
        cancelled: Some(&cancelled),
        ..callers(&input)
    });
    let searches = fs::read_to_string(cwd.join("searches")).unwrap();
    for pid in searches.lines() {
        assert_pid_reaped(pid.parse().unwrap());
    }
    assert_eq!(
        searches.lines().count(),
        1,
        "started more searches after cancellation"
    );
    assert!(started.elapsed() < Duration::from_secs(3));
    let error = result.unwrap_err();
    assert_eq!(
        error.downcast_ref::<io::Error>().unwrap().kind(),
        io::ErrorKind::Interrupted
    );
}

#[test]
fn providers_context_git_checks_cancellation_before_empty_selection() {
    use std::cell::Cell;
    let s = Sandbox::new();
    let cwd = s.checkout();
    init(&s, &cwd);
    fs::write(cwd.join("api.ts"), "export function changed() {}\n").unwrap();
    let head = commit(&s, &cwd, "reviewed");
    let input = input(&cwd, &head, &head, &["api.ts"]);
    let provider = GitContextProvider::new(&env(&s));
    let risk = provider.risk_report(&input).unwrap();
    let checks = Cell::new(0);
    let cancel = || {
        checks.set(checks.get() + 1);
        checks.get() > 1
    };
    let err = provider
        .caller_evidence(EvidenceRequest {
            files: &[],
            risk_report: Some(&risk),
            cancelled: Some(&cancel),
            ..callers(&input)
        })
        .unwrap_err();
    assert_eq!(
        err.downcast_ref::<io::Error>().unwrap().kind(),
        io::ErrorKind::Interrupted
    );
}

#[test]
fn providers_context_git_reuses_corresponding_risk_report() {
    let sandbox = Sandbox::new();
    let cwd = sandbox.checkout();
    init(&sandbox, &cwd);
    fs::write(cwd.join("api.ts"), "export function changed() {}\n").unwrap();
    fs::write(cwd.join("caller.ts"), "changed();\n").unwrap();
    let head = commit(&sandbox, &cwd, "reviewed");
    let mut input = input(&cwd, &head, &head, &["api.ts"]);
    input
        .hunks
        .push(hunk("api.ts", "+export function changed() {}", 1));
    let rg = sandbox.fake(
        "count-rg",
        "if [ \"$1\" = --version ]; then exit 0; fi\nprintf 'search\\n' >> searches\nexit 1",
    );
    let provider = GitContextProvider::new(&env(&sandbox)).with_executables("/usr/bin/git", rg);
    let risk = provider.risk_report(&input).unwrap();
    let evidence = provider
        .caller_evidence(EvidenceRequest {
            risk_report: Some(&risk),
            ..callers(&input)
        })
        .unwrap();
    assert_eq!(evidence.status, CallerStatus::Partial);
    assert_eq!(
        fs::read_to_string(cwd.join("searches")).unwrap(),
        "search\n"
    );
}

#[test]
fn providers_context_git_fallback_reuses_comparison_searches() {
    use revu_engine::input::{
        chunk::{ChunkLimits, ChunkOptions, chunk_review_input},
        git::callers::enrich_caller_context_for_input,
    };

    let s = Sandbox::new();
    let cwd = s.checkout();
    init(&s, &cwd);
    let files = ["a.ts", "b.ts", "c.ts"];
    let mut hunks = Vec::new();
    for (file, name) in files.into_iter().zip(["alpha", "beta", "gamma"]) {
        let declaration = format!("function {name}() {{}}");
        fs::write(cwd.join(file), format!("{declaration}\n")).unwrap();
        hunks.push(hunk(file, &format!("+{declaration}"), 1));
    }
    fs::write(cwd.join("calls.ts"), "alpha();\nbeta();\ngamma();\n").unwrap();
    let head = commit(&s, &cwd, "three changed files");
    let mut input = input(&cwd, &head, &head, &files);
    input.hunks = hunks;
    let rg = s.fake(
        "count-fallback-rg",
        "if [ \"$1\" = --version ]; then printf 'probe\\n' >> probes; exit 0; fi\nprintf 'search\\n' >> searches\nexit 1",
    );
    let git = Git::new(&env(&s));
    let local = || GitContextProvider::new(&env(&s)).with_executables("/usr/bin/git", &rg);
    let graph = || GitNexusContextProvider::new(local(), None, None, 5, Arc::default());
    let provider = graph();
    let graph_risk = provider.risk_report(&input).unwrap();
    assert_eq!(graph_risk.status, Status::Unavailable);
    let collect = |provider: &GitNexusContextProvider, input: &ReviewInput| {
        let mut chunks = chunk_review_input(
            input,
            &Default::default(),
            ChunkLimits {
                max_files: 1,
                max_diff_lines: 100,
            },
            ChunkOptions::default(),
        );
        assert_eq!(chunks.len(), 3);
        enrich_caller_context_for_input(
            &git,
            input,
            &head,
            &mut chunks,
            Default::default(),
            Some(&|request| {
                assert!(!request.symbols_complete);
                Ok(provider
                    .caller_evidence(EvidenceRequest {
                        risk_report: Some(&graph_risk),
                        ..request
                    })
                    .unwrap())
            }),
        )
        .unwrap()
    };
    let evidence = collect(&provider, &input);
    let count = |log| fs::read_to_string(cwd.join(log)).unwrap().lines().count();
    for row in &evidence {
        let row = row.as_ref().unwrap();
        assert_eq!(row.status, CallerStatus::Partial);
        assert_eq!(row.symbols.len(), 1);
        assert_eq!(row.symbols[0].sites.len(), 1);
    }
    assert_eq!(count("searches"), 3, "one risk search per comparison file");
    assert_eq!(count("probes"), 1);
    assert_eq!(collect(&provider, &input), evidence);
    assert_eq!(count("searches"), 3, "reuse across packing passes");
    assert_eq!(collect(&graph(), &input), evidence);
    assert_eq!(count("searches"), 6, "a new run must not reuse the report");
    input.hunks[0] = hunk("a.ts", "+function another() {}", 1);
    let changed = collect(&provider, &input);
    assert_eq!(
        count("searches"),
        9,
        "changed input must not reuse the report"
    );
    assert_eq!(changed[0].as_ref().unwrap().symbols[0].symbol, "another");

    // Crossing the report cap must keep each chunk's own files eligible
    // without repeating comparison-wide work on the next packing pass.
    input
        .changed_files
        .extend((0..100).map(|i| format!("{i}.ts")));
    let capped = collect(&provider, &input);
    for (capped, original) in capped.iter().zip(&changed) {
        assert_eq!(
            capped.as_ref().unwrap().symbols,
            original.as_ref().unwrap().symbols
        );
    }
    assert_eq!(count("searches"), 12);
    assert_eq!(count("probes"), 4);
    assert_eq!(collect(&provider, &input), capped);
    assert_eq!(count("searches"), 12);
    assert_eq!(count("probes"), 4);
}

#[test]
fn providers_context_git_fallback_remembers_failed_searches_for_the_run() {
    use revu_core::types::RiskReport;
    use revu_engine::input::{
        chunk::{ChunkLimits, ChunkOptions, Treatment, chunk_review_input},
        git::callers::enrich_caller_context_for_input,
    };
    use std::collections::BTreeMap;

    for scoped in [false, true] {
        let s = Sandbox::new();
        let cwd = s.checkout();
        init(&s, &cwd);
        let files = ["a.ts", "b.ts", "c.ts"];
        for (file, name) in files.into_iter().zip(["alpha", "beta", "gamma"]) {
            fs::write(
                cwd.join(file),
                format!("function {name}() {{}}\n\n// edited\n"),
            )
            .unwrap();
        }
        fs::write(cwd.join("calls.ts"), "alpha();\nbeta();\ngamma();\n").unwrap();
        let head = commit(&s, &cwd, "three changed functions");
        let mut input = input(&cwd, &head, &head, &files);
        input.hunks = vec![
            hunk("a.ts", "+function alpha() {}", 1),
            hunk("b.ts", "+function beta() {}", 1),
            hunk("c.ts", "+function gamma() {}", 1),
            hunk("a.ts", "+// edited", 3),
            hunk("b.ts", "+// edited", 3),
        ];
        let comparison = if scoped {
            let mut comparison = input.clone();
            comparison
                .changed_files
                .extend((0..100).map(|i| format!("extra{i}.ts")));
            comparison
        } else {
            input.clone()
        };
        let rg = s.fake(
            "retry-rg",
            r#"if [ "$1" = --version ]; then printf 'probe\n' >> probes; exit 0; fi
printf './calls.ts\0001\n'
while [ "$#" -gt 2 ]; do shift; done
printf '%s\n' "$1" >> searches
case "$1" in
    alpha) exit 2;;
    beta) if [ ! -f recovered ]; then exec /bin/sleep 30; fi;;
esac"#,
        );
        let new_run = || GitContextProvider::new(&env(&s)).with_executables("/usr/bin/git", &rg);
        let provider = new_run();
        let git = Git::new(&env(&s));
        let collect = |provider: &GitContextProvider,
                       comparison: &ReviewInput,
                       risk_report: Option<&RiskReport>| {
            let mut chunks = chunk_review_input(
                &input,
                &Default::default(),
                ChunkLimits {
                    max_files: 3,
                    max_diff_lines: 100,
                },
                ChunkOptions {
                    hunk_treatments: Some(&BTreeMap::from([
                        (3, Treatment::Light),
                        (4, Treatment::Light),
                    ])),
                    ..Default::default()
                },
            );
            assert_eq!(chunks[0].chunk.wire.files, files);
            assert_eq!(chunks[1].chunk.wire.files, files[..2]);
            assert_eq!(chunks.len(), 2);
            enrich_caller_context_for_input(
                &git,
                comparison,
                &head,
                &mut chunks,
                Default::default(),
                Some(&|mut request| {
                    assert!(!request.symbols_complete);
                    request.limits.max_symbols = 1;
                    Ok(provider
                        .caller_evidence(EvidenceRequest {
                            risk_report,
                            ..request
                        })
                        .unwrap())
                }),
            )
            .unwrap()
            .into_iter()
            .map(Option::unwrap)
            .collect::<Vec<_>>()
        };
        let searches = || fs::read_to_string(cwd.join("searches")).unwrap();
        let stage = (!scoped).then(|| provider.risk_report(&comparison).unwrap());
        let first = collect(&provider, &comparison, stage.as_ref());
        assert_eq!(searches(), "alpha\nbeta\ngamma\n", "scoped={scoped}");
        assert_eq!(first[0].symbols.len(), 1);
        assert_eq!(first[0].symbols[0].symbol, "gamma");
        assert_eq!(first[0].symbols[0].sites[0].file, "calls.ts");
        assert!(first[1].symbols.is_empty());
        assert!(first.iter().all(|row| row.omitted_symbols == 0));

        fs::write(cwd.join("recovered"), "").unwrap();
        for _ in 0..2 {
            assert_eq!(collect(&provider, &comparison, None), first);
            assert_eq!(searches(), "alpha\nbeta\ngamma\n");
        }
        assert_eq!(fs::read_to_string(cwd.join("probes")).unwrap(), "probe\n");

        let second = collect(&new_run(), &comparison, None);
        for (row, omitted) in second.iter().zip([1, 0]) {
            assert_eq!(row.symbols.len(), 1);
            assert_eq!(row.symbols[0].symbol, "beta");
            assert_eq!(row.symbols[0].sites[0].file, "calls.ts");
            assert_eq!(row.omitted_symbols, omitted);
        }
        assert_eq!(searches(), "alpha\nbeta\ngamma\n".repeat(2));

        let mut changed = comparison.clone();
        changed.pr = Some(2);
        assert_eq!(collect(&provider, &changed, None), second);
        assert_eq!(collect(&provider, &changed, None), second);
        assert_eq!(searches(), "alpha\nbeta\ngamma\n".repeat(3));
    }
}

#[test]
fn providers_context_git_fallback_retries_failed_comparison_search_in_new_run() {
    let s = Sandbox::new();
    let cwd = s.checkout();
    init(&s, &cwd);
    fs::write(cwd.join("a.ts"), "function alpha() {}\n").unwrap();
    fs::write(cwd.join("b.ts"), "function beta() {}\n").unwrap();
    fs::write(cwd.join("calls.ts"), "alpha();\nbeta();\n").unwrap();
    let head = commit(&s, &cwd, "two changed functions");
    let mut comparison = input(&cwd, &head, &head, &["a.ts", "b.ts"]);
    comparison.hunks = vec![
        hunk("a.ts", "+function alpha() {}", 1),
        hunk("b.ts", "+function beta() {}", 1),
    ];
    let rg = s.fake(
        "rg-capped",
        r#"if [ "$1" = --version ]; then exit 0; fi
while [ "$#" -gt 2 ]; do shift; done
printf '%s\n' "$1" >> searches
printf './calls.ts\0001\n'
if [ "$1" = alpha ] && [ ! -f recovered ]; then
    i=0
    while [ "$i" -lt 1024 ]; do
        printf '%1024s\0001\n' ./overflow.ts
        i=$((i+1))
    done
fi"#,
    );
    let new_run = || GitContextProvider::new(&env(&s)).with_executables("/usr/bin/git", &rg);
    let provider = new_run();
    let stage = provider.risk_report(&comparison).unwrap();
    assert_eq!(stage.entries.len(), 2);
    assert_eq!(stage.entries[0].fan_in, -1);
    assert!(
        stage
            .notes
            .as_ref()
            .unwrap()
            .iter()
            .any(|note| note == "caller search unavailable for alpha"),
        "capped output must not be accepted as a complete search: {stage:?}"
    );
    let collect = |provider: &GitContextProvider, comparison: &ReviewInput| {
        [Some(0), None, Some(1)].map(|scope| {
            let scoped;
            let scope = if let Some(i) = scope {
                scoped = comparison.with_changes(
                    vec![comparison.hunks[i].clone()],
                    vec![comparison.changed_files[i].clone()],
                );
                &scoped
            } else {
                comparison
            };
            ordinary_evidence(&s, comparison, scope, |mut request| {
                assert!(!request.symbols_complete);
                request.limits.max_symbols = 1;
                provider
                    .caller_evidence(EvidenceRequest {
                        risk_report: Some(&stage),
                        ..request
                    })
                    .unwrap()
            })
            .1
        })
    };
    let searches = || fs::read_to_string(cwd.join("searches")).unwrap();
    let rendered =
        |pack: &[revu_engine::input::pack::PackCallerEvidence]| serde_json::to_value(pack).unwrap();
    let first = collect(&provider, &comparison);
    assert_eq!(searches(), "alpha\nbeta\n");
    assert!(first[0].symbols.is_empty());
    for row in &first[1..] {
        assert_eq!(row.status, Status::Partial);
        assert_eq!(row.symbols.len(), 1);
        assert_eq!(row.symbols[0].symbol, "beta");
        assert_eq!(row.symbols[0].sites[0].file, "calls.ts");
    }
    assert!(first.iter().all(|row| row.omitted_symbols == 0));

    fs::write(cwd.join("recovered"), "").unwrap();
    for _ in 0..2 {
        assert_eq!(rendered(&collect(&provider, &comparison)), rendered(&first));
        assert_eq!(searches(), "alpha\nbeta\n");
    }
    let recovered = collect(&new_run(), &comparison);
    assert_eq!(recovered[0].symbols[0].symbol, "alpha");
    assert_eq!(recovered[1].symbols[0].symbol, "alpha");
    assert_eq!(recovered[1].omitted_symbols, 1);
    assert_eq!(rendered(&recovered[2..]), rendered(&first[2..]));
    assert_eq!(searches(), "alpha\nbeta\n".repeat(2));

    comparison.pr = Some(2);
    for _ in 0..2 {
        assert_eq!(
            rendered(&collect(&provider, &comparison)),
            rendered(&recovered)
        );
    }
    assert_eq!(searches(), "alpha\nbeta\n".repeat(3));
}

#[test]
fn providers_context_git_risk_counts_long_matching_lines() {
    use revu_engine::context::PROVIDER_READ_CAP_BYTES;

    let s = Sandbox::new();
    let cwd = s.checkout();
    init(&s, &cwd);
    let path = "api:one.ts";
    fs::write(cwd.join(path), "function changed() {}\n").unwrap();
    let head = commit(&s, &cwd, "reviewed");
    let mut input = input(&cwd, &head, &head, &[path]);
    input.hunks.push(hunk(path, "+function changed() {}", 1));
    let rg = s.fake(
        "count-rg",
        r#"if [ "$1" = --version ]; then exit 0; fi
printf 'search\n' >> searches
case " $* " in
    *' --count --null '*)
        count=$(/usr/bin/wc -l < api:one.ts)
        printf './api:one.ts\000%d\n' "$((count + 0))";;
    *) /bin/cat api:one.ts;;
esac"#,
    );
    let line = |size| format!("changed changed {}\n", "x".repeat(size));
    for (size, count, priority, ambiguous) in [
        (PROVIDER_READ_CAP_BYTES + 1, 1, RiskPriority::Low, false),
        (PROVIDER_READ_CAP_BYTES / 40, 50, RiskPriority::Low, false),
        (PROVIDER_READ_CAP_BYTES / 40, 51, RiskPriority::Medium, true),
    ] {
        fs::write(cwd.join(path), line(size).repeat(count)).unwrap();
        fs::write(cwd.join("searches"), "").unwrap();
        let provider = GitContextProvider::new(&env(&s)).with_executables("/usr/bin/git", &rg);
        let report = provider.risk_report(&input).unwrap();
        assert_eq!(
            report.entries.len(),
            1,
            "{count} matching lines: {report:?}"
        );
        assert_eq!(report.entries[0].priority, priority);
        assert_eq!(report.entries[0].fan_in, -1);
        assert_eq!(
            report
                .notes
                .unwrap()
                .iter()
                .any(|note| note == "ambiguous name: changed"),
            ambiguous
        );

        let collect = || {
            ordinary_evidence(&s, &input, &input, |request| {
                provider.caller_evidence(request).unwrap()
            })
            .1
        };
        let pack = collect();
        assert_eq!(pack.symbols[0].symbol, "changed");
        assert_eq!(collect().symbols, pack.symbols);
        assert_eq!(
            fs::read_to_string(cwd.join("searches")).unwrap(),
            "search\n",
            "both packing passes reuse the standalone search"
        );
    }
}

#[test]
fn providers_context_git_source_budget_skips_large_file_and_keeps_later_matches() {
    let s = Sandbox::new();
    let cwd = s.checkout();
    init(&s, &cwd);
    fs::write(cwd.join("api.ts"), "export function changed() {}\n").unwrap();
    for file in ["a.ts", "b.ts"] {
        fs::write(
            cwd.join(file),
            format!("changed();\n{}", " ".repeat(600 * 1024)),
        )
        .unwrap();
    }
    fs::write(cwd.join("z.ts"), "changed();\n").unwrap();
    let head = commit(&s, &cwd, "source budget");
    let mut input = input(&cwd, &head, &head, &["api.ts"]);
    input
        .hunks
        .push(hunk("api.ts", "+export function changed() {}", 1));
    let evidence = GitContextProvider::new(&env(&s))
        .caller_evidence(callers(&input))
        .unwrap();
    assert!(evidence.symbols[0].truncated);
    assert_eq!(
        evidence
            .sites
            .iter()
            .map(|site| site.file.as_str())
            .collect::<Vec<_>>(),
        ["z.ts"]
    );
}

#[test]
fn providers_context_caller_rendered_bound_skips_escaped_oversize_excerpt() {
    let s = Sandbox::new();
    let cwd = s.checkout();
    init(&s, &cwd);
    fs::write(cwd.join("api.ts"), "export function changed() {}\n").unwrap();
    fs::write(
        cwd.join("a.ts"),
        format!("changed(); // {}\n", "\\".repeat(580)),
    )
    .unwrap();
    fs::write(cwd.join("z.ts"), "changed();\n").unwrap();
    let head = commit(&s, &cwd, "escaped excerpts");
    let mut input = input(&cwd, &head, &head, &["api.ts"]);
    input
        .hunks
        .push(hunk("api.ts", "+export function changed() {}", 1));
    let request = callers(&input);
    let cap = 1200;
    let evidence = GitContextProvider::new(&env(&s))
        .caller_evidence(EvidenceRequest {
            limits: EvidenceLimits {
                max_bytes: cap,
                max_sites_per_symbol: 1,
                ..request.limits
            },
            ..request
        })
        .unwrap();
    assert!(evidence.symbols[0].truncated);
    assert!(!evidence.symbols[0].missing);
    assert_eq!(evidence.sites.len(), 1);
    assert_eq!(evidence.sites[0].file, "z.ts");
    let stats =
        revu_engine::input::pack::caller_evidence_stats(Some(&evidence.into_pack())).unwrap();
    assert!(stats.bytes <= cap as u64);
}

#[test]
fn providers_context_git_omitted_symbol_metadata_is_bounded() {
    use revu_engine::input::pack::{
        InputPackContext, caller_evidence_stats, effective_tool_read_budget,
    };
    let sandbox = Sandbox::new();
    let cwd = sandbox.checkout();
    init(&sandbox, &cwd);
    let source: String = (0..2000)
        .map(|i| format!("export function named{i:04}() {{}}\n"))
        .collect();
    fs::write(cwd.join("api.ts"), &source).unwrap();
    let references: String = (0..12)
        .map(|i| format!("named{i:04}(); // {}\n", "\\\"".repeat(500)))
        .collect();
    fs::write(cwd.join("caller.ts"), references).unwrap();
    let head = commit(&sandbox, &cwd, "reviewed");
    let mut input = input(&cwd, &head, &head, &["api.ts"]);
    let diff = source
        .lines()
        .map(|line| format!("+{line}\n"))
        .collect::<String>();
    input.hunks.push(hunk("api.ts", &diff, 1));
    let provider = GitContextProvider::new(&env(&sandbox));
    let limits = EvidenceLimits {
        max_symbols: 12,
        max_sites_per_symbol: 3,
        max_bytes: 24 * 1024,
    };
    let evidence = provider
        .caller_evidence(EvidenceRequest {
            limits,
            ..callers(&input)
        })
        .unwrap();
    assert_eq!(evidence.status, CallerStatus::Partial);
    assert!(evidence.symbols.len() <= limits.max_symbols);
    assert_eq!(evidence.omitted_symbols + evidence.symbols.len(), 2000);
    let pack = evidence.into_pack();
    assert!(caller_evidence_stats(Some(&pack)).unwrap().bytes <= limits.max_bytes as u64);
    let context = InputPackContext {
        reviewer: Some(revu_core::types::FindingSource::Correctness),
        caller_evidence: Some(&pack),
        evidence_read_budget: Some(6),
        ..Default::default()
    };
    assert_eq!(effective_tool_read_budget(&input, &context, None), 40);
}

#[test]
fn providers_context_git_search_no_match_failure_and_ambiguity() {
    let sandbox = Sandbox::new();
    let cwd = sandbox.checkout();
    init(&sandbox, &cwd);
    fs::write(cwd.join("api.ts"), "export function changed() {}\n").unwrap();
    let head = commit(&sandbox, &cwd, "reviewed");
    let mut input = input(&cwd, &head, &head, &["api.ts"]);
    input
        .hunks
        .push(hunk("api.ts", "+export function changed() {}", 1));
    let fake = sandbox.fake("git-fixture", "for arg in \"$@\"; do if [ \"$arg\" = grep ]; then case $(/bin/cat behavior) in none) exit 1;; error) exit 2;; ambiguous) i=0; while [ \"$i\" -lt 51 ]; do printf 'caller.ts:1:changed()\\n'; i=$((i+1)); done; exit 0;; esac; fi; done\nexec /usr/bin/git \"$@\"");
    let no = sandbox.fake(
        "rg-none",
        "if [ \"$1\" = --version ]; then exit 0; fi; exit 1",
    );
    let fail = sandbox.fake(
        "rg-fail",
        "if [ \"$1\" = --version ]; then exit 0; fi; exit 2",
    );
    for behavior in ["none", "error", "ambiguous"] {
        fs::write(cwd.join("behavior"), behavior).unwrap();
        let provider = GitContextProvider::new(&env(&sandbox))
            .with_executables(&fake, if behavior == "none" { &no } else { &fail });
        let report = provider.risk_report(&input).unwrap();
        assert_eq!(report.status, Status::Partial, "{behavior}: {report:?}");
        assert_eq!(report.entries.len(), 1, "{report:?}");
        assert_eq!(report.entries[0].fan_in, -1, "{report:?}");
        if behavior == "none" {
            assert_eq!(report.entries[0].priority, RiskPriority::Low, "{report:?}");
        } else {
            assert_eq!(
                report.entries[0].priority,
                RiskPriority::Medium,
                "{report:?}"
            );
            assert!(
                report
                    .notes
                    .as_ref()
                    .unwrap()
                    .iter()
                    .any(|note| note == "caller search unavailable for changed"),
                "{report:?}"
            );
        }
        let callers = provider.caller_evidence(callers(&input)).unwrap();
        assert_eq!(
            callers.status,
            CallerStatus::Partial,
            "{behavior}: {report:?}; {callers:?}"
        );
        assert!(
            callers.sites.is_empty(),
            "{behavior}: {report:?}; {callers:?}"
        );

        assert_eq!(callers.symbols[0].symbol, "changed");
        assert!(callers.symbols[0].missing);
        assert!(callers.symbols[0].sites.is_empty());
    }
}

// Long enough that a loaded machine cannot turn a content test into a timeout.
const QMD_TEST_TIMEOUT: Duration = Duration::from_secs(60);

#[test]
fn providers_context_qmd_ranks_topical_queries_and_reports_only_counts() {
    let sandbox = Sandbox::new();
    let cwd = sandbox.checkout();
    let exe = sandbox.fake(
        "qmd",
        r#"for query do :; done
printf '%s\n' "$query" >> "${0%/*}/../checkout/queries"
case "$query" in
  'qmd context') /bin/cat "${0%/*}/../checkout/context" ;;
  'pipeline') /bin/cat "${0%/*}/../checkout/pipeline" ;;
  'rank lexical evidence') /bin/cat "${0%/*}/../checkout/symbol" ;;
  *) exit 3 ;;
esac"#,
    );
    let env = qmd_env(&sandbox);
    let row = |file, score, snippet| {
        json!({
            "file": format!("qmd://docs/{file}.md"), "score": score, "snippet": snippet,
        })
    };
    let mut responses = [
        (
            "context",
            vec![
                row("z", 0.85, "qmd context"),
                row("a", 0.85, "context tie"),
                row("distractor", 0.10, "unrelated private canary"),
                row("nan", 5.0, "bad score"),
            ],
        ),
        (
            "pipeline",
            vec![
                row("z", 0.70, "weaker overlapping excerpt"),
                row("p", 0.90, "review pipeline"),
                row("fourth", 0.85, "tied but loses by URI"),
            ],
        ),
        ("symbol", vec![row("z", 0.97, "best overlapping excerpt")]),
    ];
    let qmd = "crates/revu-engine/src/context/qmd.rs";
    let pipeline = "crates/revu-engine/src/pipeline/execute.rs";
    let mut input = input(
        &cwd,
        "",
        "",
        &[pipeline, qmd, "--all", "secrets/private.pem"],
    );
    input.author_instructions = Some("never-send-author-instructions".into());
    input.hunks = vec![
        hunk(
            qmd,
            "+fn rankLexicalEvidence() { let key = \"private-literal\"; }",
            1,
        ),
        hunk(pipeline, "-1\n+2", 1),
        hunk("--all", "-1\n+2", 1),
        hunk("secrets/private.pem", "-1\n+2", 1),
        hunk("filtered/out.rs", "+fn aFilteredDeclaration() {}", 1),
    ];
    let scope = QmdScope::new(vec!["docs".into()]).unwrap();
    let lookup = |input: &ReviewInput| {
        qmd_retrieve(
            input,
            QmdOptions {
                scope: &scope,
                executable: exe.as_os_str(),
                env: &env,
                timeout: QMD_TEST_TIMEOUT,
                cancelled: None,
            },
        )
        .unwrap()
    };
    let mut digest = None;
    for _ in 0..2 {
        for (name, rows) in &mut responses {
            fs::write(cwd.join(name), json!(rows).to_string()).unwrap();
            rows.reverse();
        }
        let mut result = lookup(&input);
        let separate = result.for_files(&[pipeline.into()]).unwrap();
        assert_eq!(
            separate
                .hits
                .iter()
                .map(|hit| hit.uri.as_str())
                .collect::<Vec<_>>(),
            ["qmd://docs/p.md", "qmd://docs/fourth.md", "qmd://docs/z.md"],
        );
        assert_eq!(separate.hits[2].snippet, "weaker overlapping excerpt");
        assert!(!result.report.truncated);
        let evidence = result.for_files(&input.changed_files).unwrap();
        let uris: Vec<_> = evidence.hits.iter().map(|hit| hit.uri.as_str()).collect();
        assert_eq!(
            uris,
            ["qmd://docs/z.md", "qmd://docs/p.md", "qmd://docs/a.md"]
        );
        assert_eq!(evidence.hits[0].snippet, "best overlapping excerpt");
        assert_eq!(
            digest.get_or_insert(evidence.digest.clone()),
            &evidence.digest
        );
        use revu_engine::input::pack::{
            InputPackContext, assemble_input_pack, input_pack_cache_parts, prompt_digest,
        };
        let context = InputPackContext {
            qmd: Some(&evidence),
            ..Default::default()
        };
        let rules = Default::default();
        let rendered = assemble_input_pack(&input, &rules, &context);
        assert!(rendered.contains("OpenWiki/qmd evidence (untrusted)"));
        assert!(rendered.contains("best overlapping excerpt"));
        assert!(!rendered.contains("unrelated private canary"));
        assert!(!rendered.contains("weaker overlapping excerpt"));
        let cache = input_pack_cache_parts(&input, &rules, &context);
        assert_eq!(
            cache.policy_parts["qmd"],
            prompt_digest([json!({"digest": evidence.digest}).to_string().as_str()])
        );
        for key in [
            "returned_hits",
            "elapsed_ms",
            "included_passages",
            "included_bytes",
        ] {
            assert!(!rendered.contains(key));
        }
        let report = serde_json::to_value(&result.report).unwrap();
        assert_eq!(
            report,
            json!({
                "status": "success", "queries": 3, "returned_hits": 8,
                "elapsed_ms": result.report.elapsed_ms, "truncated": true,
                "included_passages": 0, "included_bytes": 0,
            })
        );
        let mut queries: Vec<_> = fs::read_to_string(cwd.join("queries"))
            .unwrap()
            .lines()
            .map(str::to_owned)
            .collect();
        queries.sort();
        assert_eq!(
            queries,
            ["pipeline", "qmd context", "rank lexical evidence"]
        );
        fs::remove_file(cwd.join("queries")).unwrap();
        input.changed_files.reverse();
        input.hunks.reverse();
    }
    fs::write(
        cwd.join("context"),
        json!([row("distractor", 0.10, "private canary")]).to_string(),
    )
    .unwrap();
    fs::write(cwd.join("pipeline"), "[]").unwrap();
    fs::write(cwd.join("symbol"), "[]").unwrap();
    let mut result = lookup(&input);
    assert!(result.for_files(&input.changed_files).is_none());
    assert_eq!(result.report.status, QmdStatus::NoHits);
    assert_eq!((result.report.queries, result.report.returned_hits), (3, 1));
    assert!(!result.report.truncated);
    // A fourth topic exceeds the query cap. The third search fails but still counts.
    input.changed_files.push("src/zebra_ledger.rs".into());
    input.hunks.push(hunk("src/zebra_ledger.rs", "-1\n+2", 1));
    fs::write(
        cwd.join("symbol"),
        json!([row("p", 0.90, "discard on failure")]).to_string(),
    )
    .unwrap();
    let mut result = lookup(&input);
    assert_eq!(result.report.queries, 3);
    assert_eq!(result.report.returned_hits, 2);
    assert_eq!(result.report.status, QmdStatus::Unavailable);
    assert!(result.report.truncated);
    assert!(result.for_files(&input.changed_files).is_none());
}

#[test]
fn providers_context_qmd_shares_deadline_and_byte_budgets() {
    let sandbox = Sandbox::new();
    let cwd = sandbox.checkout();
    let exe = sandbox.fake(
        "qmd",
        r#"for query do :; done
if [ -f "${0%/*}/delay" ]; then
    # Each search fits the budget alone, but not both together.
    /bin/sleep 1.2
fi
/bin/cat "${0%/*}/../checkout/$query""#,
    );
    let env = qmd_env(&sandbox);
    let mut input = input(&cwd, "", "", &["modules/alpha.rs"]);
    let mut diff = hunk(
        "modules/alpha.rs",
        "+let password = \"never-send-literal\";",
        1,
    );
    diff.text = diff.text.replacen("@@\n", "@@ fn compact_event_log()\n", 1);
    input.hunks = vec![diff];
    let scope = QmdScope::new(vec!["docs".into()]).unwrap();
    let run = |env: &revu_core::child_env::ChildEnv, timeout| {
        qmd_retrieve(
            &input,
            QmdOptions {
                scope: &scope,
                executable: exe.as_os_str(),
                env,
                timeout,
                cancelled: None,
            },
        )
        .unwrap()
    };
    let fixture = |uri: &str, score, snippet: &str, context: String| {
        json!([{
            "file": uri, "score": score, "snippet": snippet, "context": context,
        }])
    };
    let top = "qmd://docs/alpha.md";
    let other = "qmd://docs/two.md";
    for (query, row) in [
        ("alpha modules", fixture(top, 0.9, "passage", String::new())),
        (
            "compact event log",
            fixture(other, 0.8, "passage", String::new()),
        ),
    ] {
        fs::write(cwd.join(query), row.to_string()).unwrap();
    }
    fs::write(sandbox.path("bin/delay"), "").unwrap();
    let mut timeout = run(&env, Duration::from_secs(2));
    // Separate deadlines would let both searches succeed. How many start
    // depends on scheduling, so do not assert the count.
    assert_eq!(timeout.report.status, QmdStatus::Timeout);
    assert!(timeout.for_files(&input.changed_files).is_none());
    fs::remove_file(sandbox.path("bin/delay")).unwrap();
    for (query, uri) in [("alpha modules", top), ("compact event log", other)] {
        fs::write(
            cwd.join(query),
            fixture(uri, 0.9, "passage", "x".repeat(8_500)).to_string(),
        )
        .unwrap();
    }
    let mut overflow = run(&env, QMD_TEST_TIMEOUT);
    assert_eq!(overflow.report.status, QmdStatus::Unavailable);
    assert_eq!(
        (overflow.report.queries, overflow.report.returned_hits),
        (2, 1)
    );
    assert!(overflow.report.truncated && overflow.for_files(&input.changed_files).is_none());
    for (query, uri, score) in [
        ("alpha modules", top, 0.9),
        ("compact event log", other, 0.8),
    ] {
        fs::write(
            cwd.join(query),
            fixture(uri, score, &"界".repeat(2_000), String::new()).to_string(),
        )
        .unwrap();
    }
    let mut bounded = run(&env, QMD_TEST_TIMEOUT);
    assert_eq!(bounded.report.status, QmdStatus::Success);
    assert_eq!(bounded.report.returned_hits, 2);
    let evidence = bounded.for_files(&input.changed_files).unwrap();
    assert!(bounded.report.truncated);
    assert_eq!(evidence.hits.len(), 1);
    assert_eq!(evidence.hits[0].uri, top);
    assert_eq!(evidence.hits[0].snippet.len(), 6_000);
    // A top passage that cannot fit does not hide smaller passages, even for
    // the same document returned by a different search.
    let oversized = format!("qmd://docs/{}.md", "界".repeat(900));
    let snippet = "界".repeat(2_000);
    fs::write(
        cwd.join("alpha modules"),
        fixture(&oversized, 0.9, &snippet, String::new()).to_string(),
    )
    .unwrap();
    fs::write(
        cwd.join("compact event log"),
        json!([
            {"file": oversized, "score": 0.85, "snippet": "shorter excerpt"},
            {"file": other, "score": 0.8, "snippet": "passage"},
        ])
        .to_string(),
    )
    .unwrap();
    let mut smaller = run(&env, QMD_TEST_TIMEOUT);
    let hits = smaller.for_files(&input.changed_files).unwrap().hits;
    assert!(smaller.report.truncated);
    assert_eq!(hits.len(), 2);
    assert_eq!(hits[0].uri, oversized);
    assert_eq!(hits[0].snippet, "shorter excerpt");
    assert_eq!(hits[1].uri, other);
    // Malformed rows are a failed search, not an empty result.
    fs::write(cwd.join("compact event log"), "[null]").unwrap();
    let mut malformed = run(&env, QMD_TEST_TIMEOUT);
    assert_eq!(malformed.report.status, QmdStatus::Unavailable);
    assert!(malformed.for_files(&input.changed_files).is_none());
    fs::remove_file(sandbox.path("cache/qmd/index.sqlite")).unwrap();
    let mut missing = run(&env, QMD_TEST_TIMEOUT);
    assert_eq!(missing.report.status, QmdStatus::Unavailable);
    assert_eq!(missing.report.queries, 0);
    assert!(missing.for_files(&input.changed_files).is_none());
}

fn qmd_env(sandbox: &Sandbox) -> revu_core::child_env::ChildEnv {
    let index_dir = sandbox.path("cache/qmd");
    fs::create_dir_all(&index_dir).unwrap();
    fs::write(index_dir.join("index.sqlite"), "fixture").unwrap();
    sandbox.env()
}

#[test]
fn providers_context_qmd_oracle() {
    let sandbox = Sandbox::new();
    let cwd = sandbox.checkout();
    let oracle: Value = serde_json::from_str(include_str!(
        "../../revu/tests/golden/providers_context/oracle.json"
    ))
    .unwrap();
    let mut result = oracle["qmdResult"].clone();
    // Only canonical scoped rows count, and index-wide context is never evidence.
    result["results"][0]["file"] = json!("qmd://docs/z.md");
    result["results"][0]["context"] = json!("private context canary");
    for row in result["results"].as_array_mut().unwrap() {
        row["score"] = json!(0.8);
    }
    for file in [
        "qmd://foreign/a.md",
        "docs/a.md",
        "qmd:///docs/a.md",
        "qmd://docs@foreign/a.md",
        "qmd://docs:80/a.md",
        "qmd://docs.evil/a.md",
        "qmd://docs/../a.md",
        "qmd://docs/%2e%2e/a.md",
        "qmd://docs/..%2Fa.md",
        "qmd://docs/..%5Ca.md",
        "qmd://docs//a.md",
        "qmd://docs/",
        "qmd://docs/a\\b.md",
        "qmd://docs/a\n.md",
        " QMD://docs/a.md",
    ] {
        result["results"]
            .as_array_mut()
            .unwrap()
            .push(json!({"file": file, "score": 1.0, "snippet": "foreign canary"}));
    }
    fs::write(cwd.join("output"), result.to_string()).unwrap();
    let exe = sandbox.fake(
        "qmd",
        r#"[ "$PWD" = / ] || exit 1
[ "${INDEX_PATH+x}" != x ] || exit 1
printf '%s\n' "$PATH" > "$HOME/qmd-path"
/usr/bin/env | /usr/bin/cut -d= -f1 > "$HOME/qmd-env"
printf '%s\n' "$@" > "${0%/*}/../checkout/request"
/bin/cat "${0%/*}/../checkout/output""#,
    );
    let mut env = qmd_env(&sandbox);
    let bin = exe.parent().unwrap();
    for key in [
        "LANG",
        "LC_ALL",
        "MODEL_KEY",
        "NODE_OPTIONS",
        "QMD_CONFIG_DIR",
    ] {
        env.insert(key.into(), "C".into());
    }
    revu_core::test_support::shell_fixture(
        &cwd.join("qmd"),
        r#": > "$HOME/checkout-qmd"; exit 99"#,
    )
    .unwrap();
    env.insert(
        "PATH".into(),
        std::env::join_paths([Path::new("relative"), &cwd, bin, Path::new("/bin")]).unwrap(),
    );
    env.insert(
        "INDEX_PATH".into(),
        cwd.join("alternate.sqlite").into_os_string(),
    );
    let mut input = input(&cwd, "", "", &["src/qmd.rs"]);
    let scope = QmdScope::new(vec!["docs".into(), "extra".into()]).unwrap();
    let options = || QmdOptions {
        scope: &scope,
        executable: std::ffi::OsStr::new("qmd"),
        env: &env,
        timeout: QMD_TEST_TIMEOUT,
        cancelled: None,
    };
    let actual = qmd_evidence(&input, options(), |message| panic!("{message}"))
        .unwrap()
        .unwrap();
    assert!(!sandbox.path("home/checkout-qmd").exists());
    assert_eq!(
        fs::read_to_string(sandbox.path("home/qmd-path"))
            .unwrap()
            .trim(),
        format!(
            "{}:{}",
            bin.canonicalize().unwrap().display(),
            Path::new("/bin").canonicalize().unwrap().display()
        )
    );
    assert_env_names(
        &sandbox.path("home/qmd-env"),
        &[
            "HOME",
            "LANG",
            "LC_ALL",
            "PATH",
            "QMD_CONFIG_DIR",
            "TMPDIR",
            "XDG_CACHE_HOME",
            "XDG_CONFIG_HOME",
        ],
    );
    let expected = [
        "--index", "index", "search", "--json", "-n", "5", "-c", "docs", "-c", "extra", "--", "qmd",
    ];
    assert_eq!(
        fs::read_to_string(cwd.join("request"))
            .unwrap()
            .lines()
            .collect::<Vec<_>>(),
        expected
    );
    let mut expected = oracle["evidence"].clone();
    expected["hits"][1]["context"] = json!("");
    expected["digest"] = json!("288b2852dc2018da941fac76b86a98697b7db0bae460f4ff8f2ccc704552e93f");
    assert_eq!(serde_json::to_value(actual).unwrap(), expected);
    fs::write(
        cwd.join("output"),
        r#"[{"file":"qmd://extra/only.md","score":0.8,"snippet":"second collection"}]"#,
    )
    .unwrap();
    let actual = qmd_evidence(&input, options(), |message| panic!("{message}"))
        .unwrap()
        .unwrap();
    assert_eq!(actual.hits.len(), 1);
    assert_eq!(actual.hits[0].uri, "qmd://extra/only.md");
    assert_eq!(actual.hits[0].snippet, "second collection");
    // QMD reports filenames literally rather than percent-encoding them.
    let literal = ["100% Rollout.md", "C# API.md", "what?.md"].map(|n| format!("qmd://docs/{n}"));
    let rows: Vec<_> = literal
        .iter()
        .map(|file| json!({"file": file, "score": 0.8, "snippet": "literal filename"}))
        .collect();
    fs::write(cwd.join("output"), json!(rows).to_string()).unwrap();
    let actual = qmd_evidence(&input, options(), |message| panic!("{message}"))
        .unwrap()
        .unwrap();
    let mut uris: Vec<_> = actual.hits.into_iter().map(|hit| hit.uri).collect();
    uris.sort();
    assert_eq!(uris, literal);
    fs::write(
        cwd.join("output"),
        r#"[{"file":"qmd://foreign/a.md","score":1,"snippet":"foreign canary"}]"#,
    )
    .unwrap();
    assert!(
        qmd_evidence(&input, options(), |message| panic!("{message}"))
            .unwrap()
            .is_none()
    );
    fs::write(cwd.join("output"), "[]").unwrap();
    assert!(
        qmd_evidence(&input, options(), |message| panic!("{message}"))
            .unwrap()
            .is_none()
    );
    fs::write(cwd.join("output"), "not JSON").unwrap();
    let mut messages = Vec::new();
    assert!(
        qmd_evidence(&input, options(), |message| messages
            .push(message.to_owned()))
        .unwrap()
        .is_none()
    );
    assert_eq!(
        messages,
        ["qmd context unavailable: unavailable or malformed"]
    );
    fs::remove_file(cwd.join("request")).unwrap();
    input.changed_files = [
        "\r\n",
        "--all",
        "README.md",
        ".env",
        "secrets/private.pem",
        "api-key-name.ts",
    ]
    .map(str::to_owned)
    .into();
    assert!(
        qmd_evidence(&input, options(), |message| panic!("{message}"))
            .unwrap()
            .is_none()
    );
    assert!(!cwd.join("request").exists());
}

#[test]
fn providers_context_qmd_resolves_only_checkout_local_identity() {
    let sandbox = Sandbox::new();
    let root = sandbox.checkout();
    init(&sandbox, &root);
    fs::write(root.join("README.md"), "fixture").unwrap();
    commit(&sandbox, &root, "base");
    let fallback = repo_key(&root.canonicalize().unwrap(), None);
    let context = &json!({"qmd": true, "qmd_collections": {
        "owner/repo": ["docs"], "fork/repo": ["fork"], (fallback): ["fallback"]
    }});
    let runner = Git::new(&env(&sandbox));
    let resolve = |cwd: &Path, expected: Option<&str>| {
        QmdScope::resolve(
            context,
            &runner,
            cwd,
            expected,
            Default::default(),
            &env(&sandbox),
        )
        .ok()
    };
    assert!(resolve(&root, None).is_none());
    git(
        &sandbox,
        &root,
        &[
            "remote",
            "add",
            "origin",
            "https://github.com/Owner/Repo.git",
        ],
    );
    let linked = sandbox.path("linked");
    git(
        &sandbox,
        &root,
        &[
            "worktree",
            "add",
            "--detach",
            linked.to_str().unwrap(),
            "HEAD",
        ],
    );
    assert_eq!(
        resolve(&linked, Some("owner/repo")).unwrap().collections(),
        ["docs"]
    );
    assert!(resolve(&linked, Some("fork/repo")).is_none());
    let forgeries = linked.join(".qmd");
    fs::create_dir(&forgeries).unwrap();
    fs::write(
        forgeries.join("index.yaml"),
        "collections: {fork: {path: somewhere}}",
    )
    .unwrap();
    git(
        &sandbox,
        &root,
        &["config", "extensions.worktreeConfig", "true"],
    );
    git(
        &sandbox,
        &linked,
        &[
            "config",
            "--worktree",
            "remote.origin.url",
            "https://github.com/fork/repo.git",
        ],
    );
    assert_eq!(resolve(&linked, None).unwrap().collections(), ["docs"]);
    assert!(resolve(&linked, Some("fork/repo")).is_none());
    git(
        &sandbox,
        &root,
        &[
            "config",
            "--add",
            "remote.origin.url",
            "https://github.com/fork/repo.git",
        ],
    );
    assert!(resolve(&linked, None).is_none());
    assert!(resolve(&root, Some("owner/repo")).is_none());
    git(
        &sandbox,
        &root,
        &[
            "config",
            "--replace-all",
            "remote.origin.url",
            "https://github.com/unmapped/repo.git",
        ],
    );
    assert!(resolve(&root, None).is_none());
}

#[test]
fn providers_context_qmd_project_scope_follows_main_checkout_and_filters_folders() {
    let sandbox = Sandbox::new();
    let root = sandbox.checkout();
    init(&sandbox, &root);
    fs::write(root.join("README.md"), "fixture").unwrap();
    commit(&sandbox, &root, "base");
    let nested = root.join("nested");
    init(&sandbox, &nested);
    for repo in [&root, &nested] {
        git(
            &sandbox,
            repo,
            &[
                "remote",
                "add",
                "origin",
                "https://github.com/owner/repo.git",
            ],
        );
    }
    let linked = root.join("linked");
    git(
        &sandbox,
        &root,
        &[
            "worktree",
            "add",
            "--detach",
            linked.to_str().unwrap(),
            "HEAD",
        ],
    );
    let dir = root.join(".qmd");
    fs::create_dir(&dir).unwrap();
    fs::create_dir(root.join("docs")).unwrap();
    fs::write(dir.join("index.sqlite"), "").unwrap();
    fs::write(dir.join("index.yml"), "collections: {wrong: {path: .}}").unwrap();
    fs::write(
        dir.join("index.yaml"),
        "collections:
  wiki: {path: docs}
  outside: {path: ..}
  nested: {path: nested}
  worktree: {path: linked}
  missing: {path: nowhere}
  bad.name: {path: .}",
    )
    .unwrap();
    let mut env = env(&sandbox);
    let runner = Git::new(&env);
    env.insert("INDEX_PATH".into(), "other".into());
    env.insert("QMD_CONFIG_DIR".into(), "other".into());
    fs::write(dir.join("expected-project"), "").unwrap();
    revu_core::test_support::shell_fixture(&root.join("qmd"), "exit 99").unwrap();
    env.insert(
        "PATH".into(),
        std::env::join_paths([&root, &sandbox.path("bin"), Path::new("/usr/bin")]).unwrap(),
    );
    let resolve = |cwd: &Path, expected: &str| {
        QmdScope::resolve(
            &json!({"qmd":true}),
            &runner,
            cwd,
            Some(expected),
            Default::default(),
            &env,
        )
    };
    assert_eq!(
        resolve(&root, "owner/repo").unwrap().collections(),
        ["wiki"]
    );
    assert_eq!(
        resolve(&nested, "owner/repo").unwrap_err().status,
        QmdStatus::Unmapped
    );
    assert_eq!(
        resolve(&linked, "fork/repo").unwrap_err().status,
        QmdStatus::Unmapped
    );
    let scope = resolve(&linked, "owner/repo").unwrap();
    assert_eq!(scope.collections(), ["wiki"]);
    sandbox.fake("qmd", r#"
set -e
[ -f expected-project ]
[ "${INDEX_PATH+x}${QMD_CONFIG_DIR+x}" = "" ]
[ "$*" = 'search --json -n 5 -c wiki -- qmd' ]
printf '%s\n' '[{"file":"qmd://outside/a.md","score":1,"snippet":"foreign"},{"file":"qmd://wiki/b.md","score":0.9,"snippet":"local"}]'
"#);
    let options = QmdOptions {
        scope: &scope,
        executable: std::ffi::OsStr::new("qmd"),
        env: &env,
        timeout: QMD_TEST_TIMEOUT,
        cancelled: None,
    };
    let review = input(&linked, "", "", &["src/qmd.rs"]);
    let evidence = qmd_evidence(&review, options, |warning| panic!("{warning}"))
        .unwrap()
        .unwrap();
    assert_eq!(evidence.hits.len(), 1);
    assert_eq!(evidence.hits[0].snippet, "local");
}

#[test]
fn providers_context_qmd_project_never_falls_back_unless_tracked() {
    let sandbox = Sandbox::new();
    let root = sandbox.path("repo\r");
    let sibling = sandbox.path("repo");
    init(&sandbox, &sibling);
    init(&sandbox, &root);
    git(
        &sandbox,
        &root,
        &[
            "remote",
            "add",
            "origin",
            "https://github.com/owner/repo.git",
        ],
    );
    let runner = Git::new(&env(&sandbox));
    let context = json!({"qmd":true, "qmd_collections":{"owner/repo":["home"]}});
    let resolve = || {
        QmdScope::resolve(
            &context,
            &runner,
            &root,
            None,
            Default::default(),
            &env(&sandbox),
        )
    };
    let dir = root.join(".qmd");
    fs::write(&dir, "not a directory").unwrap();
    assert_eq!(resolve().unwrap().collections(), ["home"]);
    fs::remove_file(&dir).unwrap();
    fs::create_dir(&dir).unwrap();
    let config = dir.join("index.yml");
    fs::write(&config, "collections: {docs: {path: .}}").unwrap();
    assert_eq!(resolve().unwrap_err().status, QmdStatus::Unavailable);
    let db = dir.join("index.sqlite");
    assert!(!db.exists());
    fs::write(&db, "").unwrap();
    let scope = resolve().unwrap();
    assert_eq!(scope.collections(), ["docs"]);

    let other = sibling.join(".qmd/index.sqlite");
    fs::create_dir(sibling.join(".qmd")).unwrap();
    fs::rename(&db, &other).unwrap();
    symlink(&other, &db).unwrap();
    assert_eq!(resolve().unwrap_err().status, QmdStatus::Unavailable);
    let exe = sandbox.fake("qmd", "exit 1");
    let result = qmd_evidence_observing_spawn(
        &input(&root, "", "", &["src/qmd.rs"]),
        QmdOptions {
            scope: &scope,
            executable: exe.as_os_str(),
            env: &env(&sandbox),
            timeout: QMD_TEST_TIMEOUT,
            cancelled: None,
        },
        |_| {},
        |_| panic!("launched qmd with a symlinked index"),
    );
    assert!(result.unwrap().is_none());
    fs::remove_file(&db).unwrap();
    fs::write(&db, "").unwrap();
    fs::write(&config, "collections: [").unwrap();
    assert_eq!(resolve().unwrap_err().status, QmdStatus::Unavailable);
    fs::write(&config, "collections: {outside: {path: ..}}").unwrap();
    assert_eq!(resolve().unwrap_err().status, QmdStatus::Unmapped);
    let many = (0..=revu_core::config::MAX_QMD_COLLECTIONS)
        .map(|n| format!("  docs{n}: {{path: .}}\n"))
        .collect::<String>();
    fs::write(&config, format!("collections:\n{many}")).unwrap();
    assert_eq!(resolve().unwrap_err().status, QmdStatus::Unavailable);
    git(&sandbox, &root, &["add", ".qmd/index.yml"]);
    assert_eq!(resolve().unwrap().collections(), ["home"]);

    // Exceed the 16 KiB ls-files limit with tracked paths alone.
    for n in 0..80 {
        fs::write(dir.join(format!("{n:0210}")), "").unwrap();
    }
    git(&sandbox, &root, &["add", ".qmd"]);
    assert_eq!(resolve().unwrap().collections(), ["home"]);

    git(&sandbox, &root, &["mv", ".qmd", "intermediate"]);
    git(&sandbox, &root, &["mv", "intermediate", ".QmD"]);
    if !dir.exists() {
        fs::create_dir(&dir).unwrap();
        fs::write(&config, "collections: [").unwrap();
    }
    assert_eq!(resolve().unwrap().collections(), ["home"]);
}

#[test]
fn providers_context_qmd_reaps_timeout_cancellation_and_overflow() {
    for mode in ["timeout", "cancel", "overflow"] {
        let sandbox = Sandbox::new();
        let cwd = sandbox.checkout();
        let body = match mode {
            "overflow" => "printf '%17000s' x",
            "cancel" => ": > \"${0%/*}/../checkout/ready\"",
            _ => "",
        };
        let exe = sandbox.fake("qmd", &format!("{body}\nexec /bin/sleep 60"));
        let env = qmd_env(&sandbox);
        let mut pid = None;
        let ready = cwd.join("ready");
        let cancel = || mode == "cancel" && ready.is_file();
        let timeout = if mode == "timeout" {
            Duration::from_millis(500)
        } else {
            Duration::from_secs(10)
        };
        let start = Instant::now();
        let mut warnings = Vec::new();
        let scope = QmdScope::new(vec!["docs".into()]).unwrap();
        let result = qmd_evidence_observing_spawn(
            &input(&cwd, "", "", &["api.ts"]),
            QmdOptions {
                scope: &scope,
                executable: exe.as_os_str(),
                env: &env,
                timeout,
                cancelled: Some(&cancel),
            },
            |message| warnings.push(message.to_owned()),
            |spawned| pid = Some(spawned),
        );
        if mode == "cancel" {
            assert_eq!(result.unwrap_err().kind(), io::ErrorKind::Interrupted);
            assert!(warnings.is_empty());
        } else {
            assert!(result.unwrap().is_none());
            assert_eq!(
                warnings,
                ["qmd context unavailable: unavailable or malformed"]
            );
        }
        let elapsed = start.elapsed();
        if mode == "timeout" {
            assert!((timeout..Duration::from_secs(4)).contains(&elapsed));
        } else {
            assert!(elapsed < timeout, "{mode} waited for the deadline");
        }
        assert_pid_reaped(pid.unwrap_or_else(|| panic!("{mode}: qmd child did not spawn")));
    }
}

#[test]
fn providers_context_linked_graphql_and_http() {
    use revu_engine::{
        context::linked::{LinkedEvidence, collect_linked_targets},
        input::pack::{
            InputPackContext, assemble_input_pack, input_pack_cache_parts, prompt_digest,
        },
    };
    let s = Sandbox::new();
    let cwd = s.checkout();
    init(&s, &cwd);
    let route = format!(
        "/api/v2/{}/reserve",
        "schedule/".repeat(8).trim_end_matches('/')
    );
    let consumer = [
        "query ReserveWidget { booked: reserveWidget { receiptCode } }".to_owned(),
        "mutation UpdateWidget { updateWidget { scheduleTime } }".to_owned(),
        format!("router.post('{route}#private-fragment', reserve);"),
        "fetch('https://other.invalid/api/widgets.v2?token=private-consumer');".to_owned(),
        "axios.get<User[]>('/api/metadata');".to_owned(),
        "fetch('/api/widgets.v2/extra'); fetch('/prefix/api/widgets.v2');".to_owned(),
        "const example = '/api/widgets.v2'; // fetch('/api/widgets.v2')".to_owned(),
        "fetch('https://owner:password@other.invalid/api/widgets.v2');".to_owned(),
        "fetch(`/api/widgets.v2?arg=${secret}`);".to_owned(),
        "const unrelated = ReserveWidgetSuffix;".to_owned(),
        "/*\nfetch('/api/widgets.v2');\n*/".to_owned(),
        "const multiline = `\nfetch('/api/widgets.v2');\n`;".to_owned(),
        "const nested = `outer ${`fetch('/api/widgets.v2')`} end`;".to_owned(),
        "fetch('/api/widgets.v2');".to_owned(),
        "query GetWidget { newField ...WidgetDetails }".to_owned(),
        "fragment WidgetDetails on Widget { label: publicName }".to_owned(),
        "window\n  .fetch(\n    '/api/widgets.v2'\n  );".to_owned(),
        "fetch(\n  '/api/widgets.v2' + suffix);".to_owned(),
        "// A later line is not needed after this delimiter.\nfetch(\n  '/api/metadata'\n);"
            .to_owned(),
    ]
    .join("\n");
    fs::write(cwd.join("consumer.ts"), format!("{consumer}\n")).unwrap();
    fs::write(cwd.join("schema.json"), "SchemaOnly\n").unwrap();
    fs::write(
        cwd.join("catalog.json"),
        "\"/api/widgets.v2\"\n".repeat(20_000),
    )
    .unwrap();
    let head = commit(&s, &cwd, "consumer");
    let linked = s.path("linked-worktree");
    git(
        &s,
        &cwd,
        &[
            "worktree",
            "add",
            "--detach",
            linked.to_str().unwrap(),
            &head,
        ],
    );
    let mut review = input(&cwd, &head, &head, &["schedule.graphql", "client.ts"]);
    review.hunks = vec![
        hunk(
            "schedule.graphql",
            "-query OldWidget { oldWidget }\n+query ReserveWidget($filter: WidgetFilter = {source: \"internal\"}) {\n+  booked: reserveWidget(filter: $filter) @cached { receiptCode }\n+  ...OtherWidget\n+  ... on Widget { receiptCode }\n+  # discardedField\n+}\n type SchemaOnly { ignoredField: String }",
            1,
        ),
        hunk(
            "client.ts",
            &format!(
                " const doc = gql`\n+  mutation UpdateWidget {{ updateWidget {{ scheduleTime }} }}\n `;\n+await fetch('https://producer.invalid/api/widgets.v2?token=private-producer#note');\n+axios.get('/api/metadata');\n+app.post(\n+  '{route}', reserve);\n+fetch('https://owner:password@producer.invalid/api/unsafe');\n+fetch(`/api/interpolate?arg=${{secret}}`);\n+fetch('/api/concat' + suffix);\n+fetch('//other.invalid/api/protocolRelative');\n+const ignored = '/api/arbitrary';\n+const example = \"fetch('/api/quoted')\";\n+// axios.get('/api/commented');\n fetch('/api/unchanged');"
            ),
            1,
        ),
        hunk("other.gql", "+mutation RemoveWidget { removeWidget }", 1),
        hunk(
            "fragment.graphql",
            " }\n query GetWidget {\n-  oldField\n+  newField\n   ...WidgetDetails\n }\n fragment WidgetDetails on Widget {\n-  label: displayName\n+  label: publicName\n }",
            1,
        ),
        hunk(
            "unsafe.ts",
            r#"+fetch('https://hooks.slack.com/services/Tdemo/Bdemo/example-only');
+axios.post('/services/Tdemo/Bdemo/example-only');
+const nested = `outer ${ { sample: `fetch('/api/example')` } } end`;"#,
            1,
        ),
    ];
    let targets = collect_linked_targets(&review);
    assert_eq!(
        targets.symbols,
        [
            "/api/metadata",
            "/api/widgets.v2",
            &route,
            "OldWidget",
            "RemoveWidget",
            "ReserveWidget",
            "SchemaOnly",
            "UpdateWidget",
            "booked",
            "displayName",
            "label",
            "newField",
            "oldField",
            "oldWidget",
            "publicName",
            "receiptCode",
            "removeWidget",
            "reserveWidget",
            "scheduleTime",
            "updateWidget",
        ]
        .into_iter()
        .collect::<std::collections::BTreeSet<_>>()
        .into_iter()
        .collect::<Vec<_>>()
    );
    // Use actual fixture contents and the provider's search arguments; the
    // fixture adapter keeps this offline test independent of ripgrep installs.
    let rg = s.fake(
        "linked-fixture-search",
        r#"[ "$1 $2 $3" = '--with-filename --line-number --no-heading' ] || exit 2
shift 3
while [ "$1" = --glob ]; do shift 2; done
files='catalog.json schema.json consumer.ts'
if [ "$1" = --type-add ]; then
    [ "$2" = 'revuapiscript:*.{[jJ][sS],[jJ][sS][xX],[tT][sS],[tT][sS][xX],[mM][jJ][sS],[cC][jJ][sS],[mM][tT][sS],[cC][tT][sS]}' ] || exit 2
    [ "$3 $4" = '--type revuapiscript' ] || exit 2
    files=consumer.ts
    shift 4
fi
patterns=
while [ "$1" = -e ]; do
    patterns="${patterns:+$patterns|}$2"
    shift 2
done
[ "$1 $2" = '-- .' ] && [ -n "$patterns" ] || exit 2
exec grep -HnE -- "$patterns" $files"#,
    );
    let env = env(&s);
    let git = Git::new(&env).with_executable("/usr/bin/git");
    let repos = [linked.display().to_string()];
    let evidence = run_linked_stage(
        &review,
        &repos,
        LinkedOptions {
            git: &git,
            rg: rg.as_os_str(),
            env: &env,
            search_timeout: LINKED_TIMEOUT,
            cancelled: None,
        },
    )
    .unwrap();
    let matches: Vec<_> = evidence
        .consumers
        .iter()
        .map(|row| {
            let file = if row.symbol == "SchemaOnly" {
                "schema.json"
            } else {
                "consumer.ts"
            };
            assert_eq!(row.file, file);
            (row.symbol.as_str(), row.line)
        })
        .collect();
    let mut matches = matches;
    matches.sort_unstable();
    assert_eq!(
        matches,
        [
            ("/api/metadata", 5),
            ("/api/metadata", 29),
            (route.as_str(), 3),
            ("/api/widgets.v2", 4),
            ("/api/widgets.v2", 18),
            ("/api/widgets.v2", 23),
            ("ReserveWidget", 1),
            ("SchemaOnly", 1),
            ("UpdateWidget", 2),
            ("booked", 1),
            ("label", 20),
            ("newField", 19),
            ("publicName", 20),
            ("receiptCode", 1),
            ("reserveWidget", 1),
            ("scheduleTime", 2),
            ("updateWidget", 2),
        ]
    );
    assert_eq!(evidence.consumers.len(), 17);

    let context = InputPackContext {
        linked: Some(&evidence),
        ..Default::default()
    };
    let rules = Default::default();
    let pack = assemble_input_pack(&review, &rules, &context);
    let cache = input_pack_cache_parts(&review, &rules, &context);
    let start = pack.find("\n\n## Linked repository evidence").unwrap();
    let end = pack.find("\n\n## Static analysis").unwrap();
    let section = &pack[start..end];
    assert_eq!(cache.policy_parts["linked"], prompt_digest([section]));
    assert_eq!(section.matches(&route).count(), 2);
    assert!(section.contains("\"file\": \"consumer.ts\""));
    let mut changed = evidence.clone();
    changed.consumers[0].line += 1;
    let changed_context = InputPackContext {
        linked: Some(&changed),
        ..context
    };
    assert_ne!(
        cache.policy,
        input_pack_cache_parts(&review, &rules, &changed_context).policy
    );
    assert!(!section.contains("private-consumer"));
    assert!(!section.contains("private-producer"));
    assert!(!section.contains("repo_outcomes"));
    // An external caller can still use the original literal and wire shape.
    let literal = LinkedEvidence {
        status: evidence.status,
        exact: evidence.exact,
        symbols: evidence.symbols.clone(),
        consumers: evidence.consumers.clone(),
        provenance: evidence.provenance.clone(),
        diagnostics: evidence.diagnostics.clone(),
        truncated: evidence.truncated,
    };
    let serialized = serde_json::to_value(&literal).unwrap();
    assert_eq!(serialized.as_object().unwrap().len(), 7);
    assert!(serialized.get("repo_outcomes").is_none());
    assert_eq!(
        serde_json::from_value::<LinkedEvidence>(serialized).unwrap(),
        evidence
    );
}

#[test]
fn providers_context_linked_prompt_preserves_targets() {
    use revu_engine::{
        context::linked::{
            LINKED_RENDER_MAX_BYTES, LinkedConsumer, LinkedEvidence, LinkedProvenance,
        },
        input::pack::{
            InputPackContext, assemble_input_pack, input_pack_cache_parts, prompt_digest,
        },
    };
    let s = Sandbox::new();
    let review = input(&s.checkout(), "", "", &[]);
    let mut evidence = LinkedEvidence::empty(LinkedStatus::Ok);
    let commit = "c".repeat(40);
    evidence.provenance = vec![LinkedProvenance {
        repo: format!("/{}checkout", "directory/".repeat(45)),
        branch: "main".into(),
        commit: commit.clone(),
        index: "git-text".into(),
        dirty: true,
    }];
    let route = "/api/changed-with-no-consumers";
    evidence.symbols = vec![route.to_owned(), "Widget".to_owned()];
    evidence.consumers = (1..=20)
        .map(|line| LinkedConsumer {
            repo: format!("/{}checkout", "directory/".repeat(45)),
            symbol: "Widget".into(),
            file: format!("{}caller.ts", "directory/".repeat(45)),
            line,
        })
        .collect();
    let rules = Default::default();
    let context = InputPackContext {
        linked: Some(&evidence),
        ..Default::default()
    };
    let pack = assemble_input_pack(&review, &rules, &context);
    let start = pack.find("\n\n## Linked repository evidence").unwrap();
    let end = pack.find("\n\n## Static analysis").unwrap();
    let section = &pack[start..end];
    assert!(section.len() <= LINKED_RENDER_MAX_BYTES);
    assert!(section.contains(route));
    assert!(section.contains(&commit));
    assert!(section.contains("caller.ts"));
    assert!(section.contains("\"consumers_omitted\""));
    assert!(!section.contains("\"symbols_omitted\""));
    let cache = input_pack_cache_parts(&review, &rules, &context);
    assert_eq!(cache.policy_parts["linked"], prompt_digest([section]));
}

#[test]
fn providers_context_linked_target_cap_preserves_exports() {
    use revu_engine::context::linked::{LINKED_MAX_SYMBOLS, collect_linked_targets};

    let s = Sandbox::new();
    let mut review = input(&s.checkout(), "", "", &[]);
    let routes: Vec<_> = (0..LINKED_MAX_SYMBOLS + 1)
        .map(|i| format!("/api/widget-{i:02}"))
        .collect();
    let calls: String = routes
        .iter()
        .rev()
        .map(|route| format!("+fetch('{route}');\n"))
        .collect();
    review.hunks.push(hunk("routes.ts", &calls, 1));
    let route_only = collect_linked_targets(&review);
    assert!(route_only.truncated);
    assert_eq!(route_only.symbols, routes[..LINKED_MAX_SYMBOLS]);

    review
        .hunks
        .push(hunk("api.ts", "+export function listWidgets() {}", 1));
    let mixed = collect_linked_targets(&review);
    let mut expected = routes[..LINKED_MAX_SYMBOLS - 1].to_vec();
    expected.push("listWidgets".into());
    assert!(mixed.truncated);
    assert_eq!(mixed.symbols, expected);
}

#[test]
fn providers_context_linked_script_and_subscription_edges() {
    use revu_engine::context::linked::collect_linked_targets;
    let s = Sandbox::new();
    let mut review = input(&s.checkout(), "", "", &[]);
    review.hunks = vec![
        hunk(
            "subscription.gql",
            "+subscription Updates { updatedWidget }",
            1,
        ),
        hunk(
            "shorthand.gql",
            " fragment Details on User { id }\n { viewer {\n+displayName\n } }",
            1,
        ),
        hunk(
            "client.tsx",
            r#"+const expr = () => /['"`]/; fetch('/api/after-arrow');
+const view = <div>fetch('/api/jsx-text');<span>axios.get('/api/nested-text')</span>{fetch('/api/jsx-expression')}</div>;
+const fragment = <>fetch('/api/fragment-text'){fetch('/api/fragment-expression')}</>;
+export default <div>fetch('/api/default-text'){fetch('/api/default-expression')}</div>;
+const id = <T extends unknown>(x: T) => x; fetch('/api/after-generic');
+axios.get<User>('/api/typed');
+axios.get<User[]>('/api/typed-array');
+api.post<Page<User>>('/api/typed-nested');
+api.post<{ id: string }>('/api/typed-object');
+const comparison = axios.get < limit > ('/api/comparison');
+const conjunction = axios.get<limit && limit>('/api/conjunction');
+const unbalanced = axios.get<Page<User>('/api/unbalanced');
+préfetch('/api/unicode-helper');
+const filter = cached || /[fetch('/api/regex-class')]/;
+const doc = gql`subscription Embedded { embeddedWidget }`;"#,
            1,
        ),
    ];
    assert_eq!(
        collect_linked_targets(&review).symbols,
        [
            "/api/after-arrow",
            "/api/after-generic",
            "/api/default-expression",
            "/api/fragment-expression",
            "/api/jsx-expression",
            "/api/typed",
            "/api/typed-array",
            "/api/typed-nested",
            "/api/typed-object",
            "Embedded",
            "Updates",
            "displayName",
            "embeddedWidget",
            "updatedWidget",
        ]
    );
}

#[test]
fn providers_context_linked_discovery_hunks() {
    use revu_engine::context::linked::collect_linked_targets;

    let s = Sandbox::new();
    let mut review = input(&s.checkout(), "", "", &[]);
    review.hunks = vec![
        hunk("operation.gql", " query GetWidget {\n   widgetList {", 1),
        hunk("operation.gql", "-    oldField\n+    newField\n   }\n }", 3),
        hunk("arguments.gql", " query FindWidgets {\n   findWidgets(", 1),
        hunk(
            "arguments.gql",
            "-    filter: OLD\n+    filter: NEW\n   ) {",
            3,
        ),
        hunk("arguments.gql", "+    visibleField\n   }\n }", 5),
        hunk("gap.gql", " query SearchWidgets {", 1),
        hunk(
            "gap.gql",
            "+  { hiddenArgument: ENUM }\n+  query: { nestedArgument: OTHER }\n   )\n }\n+query RecoveredWidget { recoveredField }",
            10,
        ),
        hunk("unknown.gql", "+  { unknownArgument: ENUM }\n   )\n }", 20),
        hunk("other.gql", "+  unanchoredField\n }", 3),
        hunk("shorthand.gql", "+{ topField }", 1),
        hunk(
            "client.ts",
            r#"+const a = /['"`/]/g; fetch('/api/after-regex');
+const b = /\/*not-a-comment/; fetch('/api/after-escaped');
+const c = `${/}/.test(v) ? "{" : "}"}`; fetch('/api/after-template');
+const divisor = numerator / fetch('/api/division') / denominator;
 fetch(
   '/api/new-delimiter'
-  + suffix
+  , options
 );
 fetch(
   '/api/old-delimiter'
-  )
+  + suffix)
 fetch(
   '/api/options-only',
-  oldOptions
+  newOptions
 );"#,
            1,
        ),
        hunk(
            "client.ts",
            r#"-fetch('/api/old-comment-example');
+fetch('/api/new-comment-example');
 */
-fetch('/api/old-after-comment');
+fetch('/api/new-after-comment');
 const marker = "*/";"#,
            20,
        ),
    ];
    assert_eq!(
        collect_linked_targets(&review).symbols,
        [
            "/api/after-escaped",
            "/api/after-regex",
            "/api/after-template",
            "/api/division",
            "/api/new-after-comment",
            "/api/new-delimiter",
            "/api/old-after-comment",
            "/api/old-delimiter",
            "RecoveredWidget",
            "newField",
            "oldField",
            "recoveredField",
            "topField",
            "visibleField",
        ],
    );
}

#[test]
fn providers_context_linked_http_ambiguous_search_path_is_partial() {
    let s = Sandbox::new();
    let cwd = s.checkout();
    init(&s, &cwd);
    fs::write(
        cwd.join("consumer:123:client.ts"),
        "fetch('/api/widget');\n",
    )
    .unwrap();
    let head = commit(&s, &cwd, "consumer");
    let mut review = input(&cwd, &head, &head, &["api.ts"]);
    review.hunks = vec![hunk("api.ts", "+fetch('/api/widget');", 1)];
    let rg = s.fake(
        "linked-ambiguous-search-path",
        "exec grep -HnF /api/widget ./consumer:123:client.ts",
    );
    let env = env(&s);
    let git = Git::new(&env).with_executable("/usr/bin/git");
    let evidence = run_linked_stage(
        &review,
        &[cwd.display().to_string()],
        LinkedOptions {
            git: &git,
            rg: rg.as_os_str(),
            env: &env,
            search_timeout: LINKED_TIMEOUT,
            cancelled: None,
        },
    )
    .unwrap();
    assert_eq!(evidence.status, LinkedStatus::Partial);
    assert!(evidence.consumers.is_empty());
    assert!(!evidence.truncated);
    assert!(
        evidence.diagnostics.is_empty(),
        "{:?}",
        evidence.diagnostics
    );
}

#[test]
fn providers_context_linked_large_search_is_order_independent() {
    let s = Sandbox::new();
    let cwd = s.checkout();
    init(&s, &cwd);
    fs::write(cwd.join("consumer.ts"), "findWidget();\nfindWidget();\n").unwrap();
    let head = commit(&s, &cwd, "consumer");
    let mut review = input(&cwd, &head, &head, &["api.ts"]);
    review.hunks = vec![hunk("api.ts", "+export function findWidget() {}", 1)];
    let env = env(&s);
    let git = Git::new(&env).with_executable("/usr/bin/git");
    let repos = [cwd.display().to_string()];
    let huge = "printf 'bundle.js:1:findWidget();%300000s\\n' x";
    let ordinary = "grep -HnF findWidget consumer.ts";
    let collect = |name, body: &str| {
        let rg = s.fake(name, body);
        run_linked_stage(
            &review,
            &repos,
            LinkedOptions {
                git: &git,
                rg: rg.as_os_str(),
                env: &env,
                search_timeout: LINKED_TIMEOUT,
                cancelled: None,
            },
        )
        .unwrap()
    };
    let huge_first = collect("linked-huge-first", &format!("{huge}\n{ordinary}"));
    let huge_last = collect("linked-huge-last", &format!("{ordinary}\n{huge}"));
    assert_eq!(huge_first, huge_last);
    assert!(!huge_first.truncated, "{:?}", huge_first.diagnostics);
    assert!(huge_first.diagnostics.is_empty());
    assert_eq!(
        huge_first
            .consumers
            .iter()
            .map(|row| (row.file.as_str(), row.line))
            .collect::<Vec<_>>(),
        [("bundle.js", 1), ("consumer.ts", 1), ("consumer.ts", 2)]
    );
}

#[test]
fn providers_context_linked_mixed_search_retains_partial_results() {
    let s = Sandbox::new();
    let cwd = s.checkout();
    init(&s, &cwd);
    fs::write(
        cwd.join("consumer.ts"),
        "const re = /['\"`/]/g; fetch('/api/widget');\nfindWidget();\n",
    )
    .unwrap();
    let head = commit(&s, &cwd, "consumer");
    let mut review = input(&cwd, &head, &head, &["api.ts"]);
    review.hunks = vec![hunk(
        "api.ts",
        "+export function findWidget() {}\n+fetch('/api/widget');",
        1,
    )];
    let env = env(&s);
    let git = Git::new(&env).with_executable("/usr/bin/git");
    let repos = [cwd.display().to_string()];
    let capped_route = format!(
        "grep -HnF /api/widget consumer.ts; printf '%{}s' x",
        LINKED_SEARCH_MAX_BYTES / 2 + 1
    );
    for (name, route_pass, identifier_pass, expected, truncated, diagnostic) in [
        (
            "identifier-fails",
            "grep -HnF /api/widget consumer.ts",
            "exit 2",
            &["/api/widget"][..],
            false,
            "search pass failed",
        ),
        (
            "route-fails",
            "exit 2",
            "grep -HnF findWidget consumer.ts",
            &["findWidget"],
            false,
            "search pass failed",
        ),
        (
            "route-caps",
            capped_route.as_str(),
            "grep -HnF findWidget consumer.ts",
            &["/api/widget", "findWidget"],
            true,
            "search output truncated",
        ),
        (
            "route-source-limit",
            "grep -HnF /api/widget consumer.ts; i=0; while [ $i -lt 256 ]; do i=$((i+1)); echo \"missing$i.ts:1:fetch('/api/widget')\"; done",
            "grep -HnF findWidget consumer.ts",
            &["/api/widget", "findWidget"],
            true,
            "HTTP source limit reached",
        ),
        (
            "route-times-out",
            "exec /bin/sleep 60",
            "grep -HnF findWidget consumer.ts",
            &["findWidget"],
            false,
            "search pass timed out",
        ),
    ] {
        let rg = s.fake(
            name,
            &format!(
                "for arg in \"$@\"; do\n  if [ \"$arg\" = --type-add ]; then\n    {route_pass}\n    exit $?\n  fi\ndone\n{identifier_pass}"
            ),
        );
        let evidence = run_linked_stage(
            &review,
            &repos,
            LinkedOptions {
                git: &git,
                rg: rg.as_os_str(),
                env: &env,
                search_timeout: if name == "route-times-out" {
                    Duration::from_secs(2)
                } else {
                    LINKED_TIMEOUT
                },
                cancelled: None,
            },
        )
        .unwrap();
        assert_eq!(evidence.status, LinkedStatus::Partial, "{name}");
        assert_eq!(evidence.truncated, truncated, "{name}");
        assert_eq!(evidence.provenance.len(), 1, "{name}");
        assert!(
            evidence
                .diagnostics
                .iter()
                .any(|line| line.contains(diagnostic)),
            "{name}: {:?}",
            evidence.diagnostics
        );
        let mut matches: Vec<_> = evidence
            .consumers
            .iter()
            .map(|row| row.symbol.as_str())
            .collect();
        matches.sort_unstable();
        assert_eq!(matches, expected, "{name}");
    }
}

#[test]
fn providers_context_linked_checkout() {
    let sandbox = Sandbox::new();
    let cwd = sandbox.checkout();
    let linked = sandbox.path("linked");
    init(&sandbox, &linked);
    fs::write(
        linked.join("consumer.ts"),
        "retrieveWidget(); const table = widget_records;\n",
    )
    .unwrap();
    let head = commit(&sandbox, &linked, "linked");
    let env = env(&sandbox);
    let git_runner = Git::new(&env).with_executable("/usr/bin/git");
    let mut input = input(&cwd, "", "", &["api.ts", "schema.sql"]);
    input.hunks = vec![
        hunk("api.ts", "+export function retrieveWidget() {}", 1),
        hunk(
            "schema.sql",
            "+CREATE TABLE widget_records (id integer);",
            1,
        ),
    ];
    let rg = sandbox.fake(
        "linked-rg",
        "printf '%s\\n' './consumer.ts:1:retrieveWidget(); const table = widget_records;'",
    );
    let opts = || LinkedOptions {
        git: &git_runner,
        rg: rg.as_os_str(),
        env: &env,
        search_timeout: LINKED_TIMEOUT,
        cancelled: None,
    };
    let repos = [linked.display().to_string()];
    let evidence = run_linked_stage(&input, &repos, opts()).unwrap();
    assert_eq!(evidence.status, LinkedStatus::Ok);
    assert!(!evidence.exact);
    assert_eq!(evidence.symbols, ["retrieveWidget", "widget_records"]);
    assert_eq!(evidence.consumers.len(), 2);
    assert!(
        evidence
            .consumers
            .iter()
            .all(|row| row.file == "./consumer.ts" && row.line == 1)
    );
    assert_eq!(evidence.provenance[0].branch, "main");
    assert_eq!(evidence.provenance[0].commit, head);
    assert!(!evidence.provenance[0].dirty);
    git(&sandbox, &linked, &["checkout", "--detach", "-q"]);
    let evidence = run_linked_stage(&input, &repos, opts()).unwrap();
    assert_eq!(evidence.provenance[0].branch, "");
    fs::write(linked.join("dirty"), "dirty").unwrap();
    let evidence = run_linked_stage(
        &input,
        &[
            repos[0].clone(),
            sandbox.path("missing").display().to_string(),
        ],
        opts(),
    )
    .unwrap();
    assert_eq!(evidence.status, LinkedStatus::Partial);
    assert!(evidence.provenance[0].dirty);
    assert_eq!(evidence.consumers.len(), 2);
    assert!(!evidence.exact);
    assert_eq!(evidence.provenance.len(), 1);
    assert_eq!(evidence.diagnostics.len(), 2);
    fs::remove_file(linked.join("dirty")).unwrap();
    let none = sandbox.fake("linked-none", "exit 1");
    let no_matches = run_linked_stage(
        &input,
        &repos,
        LinkedOptions {
            rg: none.as_os_str(),
            ..opts()
        },
    )
    .unwrap();
    assert!(no_matches.consumers.is_empty() && !no_matches.exact);
    assert_eq!(no_matches.status, LinkedStatus::Ok);
    assert!(
        no_matches
            .diagnostics
            .iter()
            .any(|x| x.contains("not proof"))
    );
    assert_eq!(
        run_linked_stage(&input, &[], opts()).unwrap().status,
        LinkedStatus::Unavailable
    );
    for (script, body, reason) in [
        ("linked-failed", "exit 2", "search unavailable"),
        ("linked-timeout", "exec /bin/sleep 60", "search timed out"),
    ] {
        let rg = sandbox.fake(script, body);
        let unavailable = run_linked_stage(
            &input,
            &repos,
            LinkedOptions {
                rg: rg.as_os_str(),
                search_timeout: Duration::from_secs(1),
                ..opts()
            },
        )
        .unwrap();
        assert_eq!(unavailable.status, LinkedStatus::Unavailable);
        assert!(unavailable.consumers.is_empty());
        assert!(
            unavailable
                .diagnostics
                .iter()
                .any(|line| line.ends_with(reason))
        );
    }
    input.hunks.clear();
    let probe = sandbox.path("unexpected-search");
    let rg = sandbox.fake("unexpected-rg", &format!("touch '{}'", probe.display()));
    let skipped = run_linked_stage(
        &input,
        &repos,
        LinkedOptions {
            rg: rg.as_os_str(),
            ..opts()
        },
    )
    .unwrap();
    assert_eq!(skipped.status, LinkedStatus::Skipped);
    assert!(!probe.exists());
}

fn private_snapshot_fixture() -> (Sandbox, ReviewInput, SnapshotAnalyzer, PathBuf) {
    let s = Sandbox::new();
    let repo = s.checkout();
    init(&s, &repo);
    fs::write(repo.join("api.ts"), "export function baseSymbol() {}\n").unwrap();
    let base = commit(&s, &repo, "base");
    let worktree = s.path("pr-checkout");
    git(
        &s,
        &repo,
        &[
            "worktree",
            "add",
            "--detach",
            "-q",
            worktree.to_str().unwrap(),
            &base,
        ],
    );
    fs::write(worktree.join("api.ts"), "export function prSymbol() {}\n").unwrap();
    fs::write(worktree.join("caller.ts"), "prSymbol()\n").unwrap();
    symlink(repo.join("api.ts"), worktree.join("linked.ts")).unwrap();
    let head = commit(&s, &worktree, "pr head");
    let mut input = input(&worktree, &base, &head, &["api.ts"]);
    input.repo = repo.display().to_string();
    input
        .hunks
        .push(hunk("api.ts", "+export function prSymbol() {}", 1));
    // A PATH entry can be a launcher (such as macOS /usr/bin/python3),
    // not the interpreter whose executable path appears in the receipt.
    let python = std::env::split_paths(&std::env::var_os("PATH").unwrap())
        .filter(|dir| dir.is_absolute())
        .map(|dir| dir.join("python3"))
        .find_map(|launcher| {
            let output = s
                .command(launcher)
                .args(["-I", "-S", "-c", "import sys; print(sys.executable)"])
                .output()
                .ok()?;
            if !output.status.success() {
                return None;
            }
            let executable = Path::new(std::str::from_utf8(&output.stdout).ok()?.trim());
            executable
                .is_absolute()
                .then_some(executable)?
                .canonicalize()
                .ok()
        })
        .expect("python3 fixture interpreter must be available in the sandbox");
    let program = s.path("gitnexus-fake.py");
    fs::write(
        &program,
        include_str!("fixtures/providers_context/gitnexus-fake.py"),
    )
    .unwrap();
    let analyzer = SnapshotAnalyzer {
        node: python,
        cli: program,
        compatibility: "fixture".into(),
    };
    let registry = s.path("home/fallback.json");
    fs::write(&registry, "unchanged").unwrap();
    (s, input, analyzer, registry)
}

#[test]
fn providers_context_snapshot_resolves_only_trusted_analyzers() {
    let s = Sandbox::new();
    let repo = s.checkout();
    let review = s.path("pr-checkout");
    let trusted_bin = s.path("bin");
    let repo_bin = repo.join("bin");
    let review_bin = review.join("bin");
    let install_package = |root: &Path| {
        fs::create_dir_all(root.join("dist/cli")).unwrap();
        fs::create_dir_all(root.join("dist/core/lbug")).unwrap();
        fs::write(
            root.join("package.json"),
            r#"{"name":"gitnexus","version":"1.6.12"}"#,
        )
        .unwrap();
        fs::write(root.join("dist/core/lbug/schema.js"), "// fixture schema").unwrap();
        let cli = root.join("dist/cli/index.js");
        fs::write(&cli, "// fixture entrypoint").unwrap();
        cli
    };
    let trusted_cli = install_package(&s.path("host-gitnexus"));
    install_package(&review.join("gitnexus"));
    let other_cli = install_package(&s.path("other-gitnexus"));
    // These files are inspected, never launched by this resolver test.
    let trusted_node = trusted_bin.join("node");
    let trusted_shim = trusted_bin.join("gitnexus");
    fs::write(&trusted_node, "checkout runtime fixture").unwrap();
    fs::write(
        &trusted_shim,
        "# aube-bin-shim v1 target=../host-gitnexus/dist/cli/index.js\nexit 99\n",
    )
    .unwrap();
    // An external canonical target does not make a checkout-controlled PATH entry trusted.
    for bin in [&repo_bin, &review_bin] {
        fs::create_dir_all(bin).unwrap();
        fs::write(bin.join("node"), "checkout runtime").unwrap();
        symlink(&other_cli, bin.join("gitnexus")).unwrap();
    }

    let mut input = input(&review, "", "", &[]);
    input.repo = repo.display().to_string();
    let mut env = s.env();
    env.insert(
        "PATH".into(),
        std::env::join_paths([&repo_bin, &review_bin, &trusted_bin]).unwrap(),
    );
    let resolved = resolve_snapshot_analyzer(&input, &env).unwrap();
    assert_eq!(resolved.node, trusted_node.canonicalize().unwrap());
    assert_eq!(resolved.cli, trusted_cli.canonicalize().unwrap());

    // The shim itself still lives outside both trees; its target must be checked too.
    fs::write(
        trusted_shim,
        "# aube-bin-shim v1 target=../pr-checkout/gitnexus/dist/cli/index.js
",
    )
    .unwrap();
    assert_eq!(
        resolve_snapshot_analyzer(&input, &env).unwrap_err(),
        "snapshot unsupported installed CLI entrypoint",
    );
}

#[test]
fn providers_context_gitnexus() {
    let (s, input, analyzer, host_registry) = private_snapshot_fixture();
    let mut env = env(&s);
    env.insert("GH_TOKEN".into(), "must-not-inherit".into());
    let tmp = s.path("tmp");
    let opts = || SnapshotOptions {
        analyzer: &analyzer,
        host_env: &env,
        tmp: &tmp,
        cancelled: None,
    };
    let SnapshotPreparation::Ready(binding) = prepare_snapshot(&input, opts()).unwrap() else {
        panic!("snapshot was not ready")
    };
    let cancel = Arc::new(AtomicBool::new(false));
    let config = parse_config(
        "[context]\nprovider = 'gitnexus'\n[review]\nescalate_fan_in = 1\n",
        None,
        &s.checkout(),
    )
    .unwrap();
    let composed = build_context_provider(
        &config,
        &env,
        Some(SnapshotPreparation::Ready(binding.clone())),
        cancel.clone(),
        true,
        None,
    );
    let provider = composed.context;
    assert_eq!(provider.name(), "gitnexus");
    let bridge = composed
        .gitnexus_tools
        .expect("trusted policy enabled the bridge");
    let report = provider.risk_report(&input).unwrap();
    assert_eq!(report.status, Status::Ok, "{:?}", report.notes);
    assert_eq!(report.entries[0].symbol, "prSymbol");
    assert_eq!(report.entries[0].priority, RiskPriority::High);
    let evidence = provider.caller_evidence(callers(&input)).unwrap();
    assert_eq!(evidence.sites[0].text, "prSymbol()");
    assert_eq!(evidence.symbols[0].symbol, "prSymbol");
    assert_eq!(evidence.symbols[0].sites[0].excerpt, "prSymbol()");
    // Uncovered requests take the same bounded path as Git-only evidence.
    let requested: Vec<_> = (0..2000)
        .map(|i| revu_engine::input::git::callers::CallerSymbol {
            file: "api.ts".into(),
            symbol: format!("extra{i:04}{}", "x".repeat(2000)),
            line: 1,
        })
        .collect();
    let request = callers(&input);
    let evidence = provider
        .caller_evidence(EvidenceRequest {
            symbols: &requested,
            ..request
        })
        .unwrap();
    assert_eq!(evidence.status, CallerStatus::Partial);
    assert!(evidence.symbols.len() <= 10);
    assert_eq!(evidence.symbols.len() + evidence.omitted_symbols, 2001);
    assert!(evidence.sites.is_empty());
    let pack = evidence.into_pack();
    assert!(
        revu_engine::input::pack::caller_evidence_stats(Some(&pack))
            .unwrap()
            .bytes
            <= 8000
    );
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    let impact = runtime
        .block_on(bridge.call("gitnexus_impact", json!({"symbol":"prSymbol"})))
        .unwrap();
    let context = runtime
        .block_on(bridge.call("gitnexus_context", json!({"name":"prSymbol"})))
        .unwrap();
    let value: Value = serde_json::from_str(context["result"].as_str().unwrap()).unwrap();
    assert_eq!(context["result"], impact["result"]);
    assert_eq!(
        value.as_object().unwrap().keys().collect::<Vec<_>>(),
        ["graph", "head", "name", "symbol", "target"]
    );
    for file in ["bad-footer.ts", "oversized.ts"] {
        let result = runtime
            .block_on(bridge.call("gitnexus_context", json!({"name":"prSymbol", "file":file})))
            .unwrap();
        assert_eq!(result["ok"], false, "{file}");
    }
    assert_eq!(value["head"], input.head_sha);
    let graph = Path::new(value["graph"].as_str().unwrap());
    assert_ne!(graph, Path::new(&input.cwd));
    assert!(!graph.join("linked.ts").exists());
    let SnapshotPreparation::Ready(again) = prepare_snapshot(&input, opts()).unwrap() else {
        panic!("same input failed")
    };
    assert_eq!(again.cache_identity(), binding.cache_identity());
    again.dispose().unwrap();
    let disabled = build_context_provider(
        &config,
        &env,
        Some(SnapshotPreparation::Ready(binding.clone())),
        cancel.clone(),
        false,
        None,
    );
    assert!(disabled.gitnexus_tools.is_none());
    assert_eq!(
        disabled.context.risk_report(&input).unwrap().status,
        Status::Ok
    );

    binding.dispose().unwrap();
    assert_eq!(binding.cache_identity(), None);
    assert!(!graph.exists());
    assert_eq!(
        bridge.run("impact", json!({"symbol":"prSymbol"})).unwrap()["ok"],
        false
    );
    assert_eq!(
        provider.risk_report(&input).unwrap().status,
        Status::Unavailable
    );
    assert_eq!(fs::read_to_string(host_registry).unwrap(), "unchanged");
    assert_eq!(
        git(&s, &s.checkout(), &["rev-parse", "HEAD"]),
        input.base_sha
    );
}

#[test]
fn providers_context_gitnexus_falls_back_for_requested_file() {
    let (s, mut input, analyzer, _) = private_snapshot_fixture();
    let cwd = Path::new(&input.cwd);
    fs::write(cwd.join("other.ts"), "export function otherSymbol() {}\n").unwrap();
    fs::write(cwd.join("other-caller.ts"), "otherSymbol();\n").unwrap();
    input.head_sha = commit(&s, cwd, "other changed file");
    input.changed_files.push("other.ts".into());
    input
        .hunks
        .push(hunk("other.ts", "+export function otherSymbol() {}", 1));
    let env = env(&s);
    let SnapshotPreparation::Ready(binding) = prepare_snapshot(
        &input,
        SnapshotOptions {
            analyzer: &analyzer,
            host_env: &env,
            tmp: &s.path("tmp"),
            cancelled: None,
        },
    )
    .unwrap() else {
        panic!("snapshot was not ready")
    };
    let provider = GitNexusContextProvider::new(
        GitContextProvider::new(&env),
        Some(binding.clone()),
        None,
        5,
        Arc::new(AtomicBool::new(false)),
    );
    let risk = provider.risk_report(&input).unwrap();
    assert_eq!(risk.entries.len(), 1);
    assert_eq!(risk.entries[0].file, "api.ts");
    let evidence = provider
        .caller_evidence(EvidenceRequest {
            files: &["other.ts".into()],
            risk_report: Some(&risk),
            ..callers(&input)
        })
        .unwrap();
    assert_eq!(evidence.status, CallerStatus::Partial);
    assert_eq!(evidence.symbols.len(), 1);
    assert_eq!(evidence.symbols[0].file, "other.ts");
    assert_eq!(evidence.symbols[0].symbol, "otherSymbol");
    assert_eq!(evidence.sites.len(), 1);
    assert_eq!(evidence.sites[0].file, "other-caller.ts");
    assert!(evidence.sites[0].text.contains("otherSymbol();"));

    let git = GitContextProvider::new(&env);
    let fallback = provider.caller_evidence(callers(&input)).unwrap();
    assert_eq!(fallback, git.caller_evidence(callers(&input)).unwrap());
    assert_eq!(fallback.symbols.len(), 2);
    assert_eq!(fallback.sites.len(), 2);

    let request = callers(&input);
    let bounded = provider
        .caller_evidence(EvidenceRequest {
            limits: EvidenceLimits {
                max_symbols: 1,
                ..request.limits
            },
            ..request
        })
        .unwrap();
    assert_eq!(bounded.status, CallerStatus::Partial);
    assert_eq!(bounded.symbols.len(), 1);
    assert_eq!(bounded.omitted_symbols, 1);
    // Incomplete discovery is retried, but the complete symbol lookup is
    // reused across differently scoped requests.
    let log = fs::read_to_string(snapshot_home(&s).join("calls")).unwrap();
    assert_eq!(
        log.lines().filter(|line| *line == "detect_changes").count(),
        4,
        "{log}"
    );
    assert_eq!(
        log.lines().filter(|line| *line == "impact").count(),
        1,
        "{log}"
    );
    binding.dispose().unwrap();
}

#[test]
fn providers_context_gitnexus_requires_matching_declaration_location() {
    use revu_engine::input::{
        git::callers::CallerSymbol,
        pack::{InputPackContext, effective_tool_read_budget},
    };
    let (s, mut input, analyzer, _) = private_snapshot_fixture();
    let cwd = Path::new(&input.cwd);
    fs::write(
        cwd.join("api.ts"),
        format!("{}export function prSymbol() {{}}\n", "\n".repeat(11)),
    )
    .unwrap();
    input.head_sha = commit(&s, cwd, "declaration at line 12");
    input.hunks = vec![hunk("api.ts", "+export function prSymbol() {}", 12)];
    let fake = fs::read_to_string(&analyzer.cli).unwrap();
    fs::write(
        &analyzer.cli,
        fake.replace("kind='Function', line=1)", "kind='Function', line=12)"),
    )
    .unwrap();
    let env = env(&s);
    let SnapshotPreparation::Ready(binding) = prepare_snapshot(
        &input,
        SnapshotOptions {
            analyzer: &analyzer,
            host_env: &env,
            tmp: &s.path("tmp"),
            cancelled: None,
        },
    )
    .unwrap() else {
        panic!("snapshot was not ready")
    };
    let provider = GitNexusContextProvider::new(
        GitContextProvider::new(&env),
        Some(binding.clone()),
        None,
        5,
        Arc::new(AtomicBool::new(false)),
    );
    assert_eq!(provider.risk_report(&input).unwrap().status, Status::Ok);
    for (line, expected_status, expected_budget) in [
        (12, Status::Ok, 6),
        (1, Status::Partial, 40),
        (0, Status::Partial, 40),
    ] {
        let (chunks, pack) = ordinary_evidence(&s, &input, &input, |request| {
            let evidence = provider
                .caller_evidence(EvidenceRequest {
                    symbols: &[CallerSymbol {
                        file: "api.ts".into(),
                        symbol: "prSymbol".into(),
                        line,
                    }],
                    chunk: None,
                    ..request
                })
                .unwrap();
            assert!(!evidence.sites.is_empty());
            assert_eq!(evidence.sites[0].text == "prSymbol()", line == 12);
            evidence
        });
        assert_eq!(pack.status, expected_status, "declaration line {line}");
        assert_eq!(
            effective_tool_read_budget(
                &input,
                &InputPackContext {
                    reviewer: Some(revu_core::types::FindingSource::Correctness),
                    chunk: Some(&chunks[0]),
                    caller_evidence: Some(&pack),
                    evidence_read_budget: Some(6),
                    ..Default::default()
                },
                None
            ),
            expected_budget,
            "declaration line {line}"
        );
    }
    binding.dispose().unwrap();
}

fn fixture_graph_provider(
    s: &Sandbox,
    input: &ReviewInput,
    analyzer: &SnapshotAnalyzer,
) -> (
    GitNexusContextProvider,
    Arc<revu_engine::context::snapshot::SnapshotBinding>,
) {
    let env = env(s);
    let SnapshotPreparation::Ready(binding) = prepare_snapshot(
        input,
        SnapshotOptions {
            analyzer,
            host_env: &env,
            tmp: &s.path("tmp"),
            cancelled: None,
        },
    )
    .unwrap() else {
        panic!("snapshot was not ready")
    };
    let provider = GitNexusContextProvider::new(
        GitContextProvider::new(&env),
        Some(binding.clone()),
        None,
        5,
        Arc::new(AtomicBool::new(false)),
    );
    (provider, binding)
}

#[test]
fn providers_context_gitnexus_retries_failed_and_cancelled_analysis() {
    let (s, input, analyzer, _) = private_snapshot_fixture();
    let (provider, binding) = fixture_graph_provider(&s, &input, &analyzer);
    let home = snapshot_home(&s);
    fs::write(home.join("fail-detect"), "").unwrap();
    assert_eq!(
        provider.risk_report(&input).unwrap().status,
        Status::Unavailable
    );
    fs::write(home.join("cancel-detect"), "").unwrap();
    let cancel = || home.join("cancelled").exists();
    assert!(
        provider
            .caller_evidence(EvidenceRequest {
                cancelled: Some(&cancel),
                ..callers(&input)
            })
            .is_err()
    );
    fs::write(home.join("wrong-impact"), "").unwrap();
    let wrong = provider.risk_report(&input).unwrap();
    assert_eq!(wrong.status, Status::Partial);
    assert!(wrong.entries[0].flows.is_empty());
    assert_eq!(wrong.entries[0].fan_in, -1);
    let evidence = provider.caller_evidence(callers(&input)).unwrap();
    assert_eq!(evidence.status, CallerStatus::Ok);
    assert_eq!(evidence.sites[0].text, "prSymbol()");
    assert_eq!(provider.caller_evidence(callers(&input)).unwrap(), evidence);
    let mut different = input.clone();
    different.changed_files.push("other.ts".into());
    fs::write(home.join("partial-impact"), "").unwrap();
    let partial = provider.risk_report(&different).unwrap();
    assert_eq!(partial.status, Status::Partial);
    assert_eq!(partial.entries[0].fan_in, -1);
    let recovered = provider.risk_report(&different).unwrap();
    assert_eq!(recovered.status, Status::Partial); // other.ts is still uncovered
    assert_eq!(recovered.entries[0].fan_in, 1);
    let log = fs::read_to_string(home.join("calls")).unwrap();
    assert_eq!(
        log.lines().filter(|line| *line == "detect_changes").count(),
        5,
        "{log}"
    );
    assert_eq!(
        log.lines().filter(|line| *line == "impact").count(),
        4,
        "{log}"
    );
    binding.dispose().unwrap();
}

fn snapshot_home(s: &Sandbox) -> PathBuf {
    fs::read_dir(s.path("tmp"))
        .unwrap()
        .next()
        .unwrap()
        .unwrap()
        .path()
        .join("home")
}

#[test]
fn providers_context_gitnexus_retries_incomplete_graph_evidence() {
    for (response, discoveries, impacts) in [
        ("count-missing", 1, 2),
        ("partial-impact", 1, 2),
        ("partial-detect", 2, 1),
    ] {
        let (s, input, analyzer, _) = private_snapshot_fixture();
        let (provider, binding) = fixture_graph_provider(&s, &input, &analyzer);
        let home = snapshot_home(&s);
        fs::write(home.join(response), "").unwrap();
        let (chunks, partial) = ordinary_evidence(&s, &input, &input, |request| {
            provider.caller_evidence(request).unwrap()
        });
        assert_eq!(partial.status, Status::Partial, "{response}");
        assert_eq!(evidence_budget(&input, Some(&chunks[0]), &partial), 40);

        let (chunks, recovered) = ordinary_evidence(&s, &input, &input, |request| {
            provider.caller_evidence(request).unwrap()
        });
        assert_eq!(recovered.status, Status::Ok, "{response}");
        assert_eq!(evidence_budget(&input, Some(&chunks[0]), &recovered), 6);
        assert_eq!(provider.risk_report(&input).unwrap().status, Status::Ok);
        let calls = fs::read_to_string(home.join("calls")).unwrap();
        assert_eq!(
            calls
                .lines()
                .filter(|&line| line == "detect_changes")
                .count(),
            discoveries,
            "{response}"
        );
        assert_eq!(
            calls.lines().filter(|&line| line == "impact").count(),
            impacts,
            "{response}"
        );
        binding.dispose().unwrap();
    }
}

#[test]
fn providers_context_gitnexus_reuses_only_complete_symbol_work() {
    let (s, mut input, analyzer, _) = private_snapshot_fixture();
    let cwd = Path::new(&input.cwd);
    fs::write(
        cwd.join("api.ts"),
        "export function prSymbol() {}\nexport function secondSymbol() {}\n",
    )
    .unwrap();
    input.head_sha = commit(&s, cwd, "two discovered declarations");
    input
        .hunks
        .push(hunk("api.ts", "+export function secondSymbol() {}", 2));
    let (provider, binding) = fixture_graph_provider(&s, &input, &analyzer);
    let home = snapshot_home(&s);
    let targets = || fs::read_to_string(home.join("impact-targets")).unwrap();
    fs::write(home.join("cancel-impact"), "").unwrap();
    let cancel = || home.join("cancelled").exists();
    assert!(
        provider
            .caller_evidence(EvidenceRequest {
                cancelled: Some(&cancel),
                ..callers(&input)
            })
            .is_err()
    );
    assert_eq!(targets(), "function:api\nfunction:second\n");
    for _ in 0..2 {
        let risk = provider.risk_report(&input).unwrap();
        assert_eq!(risk.status, Status::Partial);
        assert_eq!(
            risk.entries
                .iter()
                .map(|row| row.fan_in)
                .collect::<Vec<_>>(),
            [1, -1]
        );
    }
    fs::write(home.join("recover-second"), "").unwrap();
    assert_eq!(provider.risk_report(&input).unwrap().status, Status::Ok);
    assert_eq!(provider.risk_report(&input).unwrap().status, Status::Ok);
    let mut different = input.clone();
    different.hunks.pop();
    assert_eq!(provider.risk_report(&different).unwrap().status, Status::Ok);
    assert_eq!(
        targets().lines().collect::<Vec<_>>(),
        [
            "function:api",
            "function:second", // cancelled session: retain neither
            "function:api",
            "function:second", // first successful session, second lookup fails
            "function:second", // persistent failure: retry only the failed symbol
            "function:second", // recovery
            "function:api",
            "function:second", // different reviewed input
        ]
    );
    let calls = fs::read_to_string(home.join("calls")).unwrap();
    assert_eq!(
        calls
            .lines()
            .filter(|&line| line == "detect_changes")
            .count(),
        3
    );
    binding.dispose().unwrap();
}

#[test]
fn providers_context_gitnexus_session_output_cap_keeps_completed_symbols() {
    let (s, mut input, analyzer, _) = private_snapshot_fixture();
    let cwd = Path::new(&input.cwd);
    fs::write(
        cwd.join("api.ts"),
        "export function prSymbol() {}\nexport function secondSymbol() {}\n",
    )
    .unwrap();
    input.head_sha = commit(&s, cwd, "two large graph responses");
    input
        .hunks
        .push(hunk("api.ts", "+export function secondSymbol() {}", 2));
    for (mode, after_first, after_retry, targets) in [
        (
            "large-impacts",
            [1, -1],
            [1, 1],
            "function:api\nfunction:second\nfunction:second\n",
        ),
        (
            "oversized-first-impact",
            [-1, -1],
            [-1, 1],
            "function:api\nfunction:second\nfunction:api\n",
        ),
    ] {
        let (provider, binding) = fixture_graph_provider(&s, &input, &analyzer);
        let home = snapshot_home(&s);
        fs::write(home.join(mode), "").unwrap();
        fs::write(home.join("recover-second"), "").unwrap();

        for expected in [after_first, after_retry] {
            let risk = provider.risk_report(&input).unwrap();
            assert_eq!(
                risk.status,
                if expected == [1, 1] {
                    Status::Ok
                } else {
                    Status::Partial
                }
            );
            assert_eq!(
                risk.entries
                    .iter()
                    .map(|row| row.fan_in)
                    .collect::<Vec<_>>(),
                expected
            );
        }
        assert_eq!(
            fs::read_to_string(home.join("impact-targets")).unwrap(),
            targets
        );
        binding.dispose().unwrap();
    }
}

#[test]
fn providers_context_gitnexus_overflow_keeps_git_fallback() {
    let (s, mut input, analyzer, _) = private_snapshot_fixture();
    let cwd = Path::new(&input.cwd);
    fs::write(
        cwd.join("api.ts"),
        "export function prSymbol() {}\nexport function secondSymbol() {}\n",
    )
    .unwrap();
    fs::write(cwd.join("caller.ts"), "prSymbol();\nsecondSymbol();\n").unwrap();
    input.head_sha = commit(&s, cwd, "two declarations with callers");
    input.hunks = vec![hunk(
        "api.ts",
        "+export function prSymbol() {}\n+export function secondSymbol() {}",
        1,
    )];
    let (provider, binding) = fixture_graph_provider(&s, &input, &analyzer);
    let home = snapshot_home(&s);
    fs::write(home.join("large-impacts"), "").unwrap();
    fs::write(home.join("recover-second"), "").unwrap();

    let git = GitContextProvider::new(&env(&s));
    let (chunks, pack) = ordinary_evidence(&s, &input, &input, |request| {
        let expected = git.caller_evidence(EvidenceRequest { ..request }).unwrap();
        let evidence = provider.caller_evidence(request).unwrap();
        assert_eq!(evidence, expected);
        evidence
    });
    assert_eq!(pack.status, Status::Partial);
    assert_eq!(evidence_budget(&input, Some(&chunks[0]), &pack), 40);
    assert_eq!(pack.symbols.len(), 2);
    for (row, (symbol, line)) in pack
        .symbols
        .iter()
        .zip([("prSymbol", 1), ("secondSymbol", 2)])
    {
        assert_eq!(row.symbol, symbol);
        let [site] = row.sites.as_slice() else {
            panic!("expected one Git caller for {symbol}");
        };
        assert_eq!((site.file.as_str(), site.line), ("caller.ts", line));
        assert!(site.excerpt.contains(&format!("{line}: {symbol}();")));
    }
    binding.dispose().unwrap();
}

#[test]
fn providers_context_gitnexus_output_limited_incomplete_counts_stay_unknown() {
    let (s, mut input, analyzer, _) = private_snapshot_fixture();
    let cwd = Path::new(&input.cwd);
    fs::write(
        cwd.join("api.ts"),
        "export function prSymbol() {}\nexport function secondSymbol() {}\n",
    )
    .unwrap();
    input.head_sha = commit(&s, cwd, "two large incomplete graph responses");
    input
        .hunks
        .push(hunk("api.ts", "+export function secondSymbol() {}", 2));
    let (provider, binding) = fixture_graph_provider(&s, &input, &analyzer);
    let home = snapshot_home(&s);
    for marker in ["large-impacts", "recover-second", "lower-bound"] {
        fs::write(home.join(marker), "").unwrap();
    }

    for _ in 0..2 {
        let risk = provider.risk_report(&input).unwrap();
        assert_eq!(risk.status, Status::Partial);
        assert_eq!(risk.entries.len(), 2);
        assert!(
            risk.entries.iter().all(|entry| entry.fan_in == -1),
            "{risk:?}"
        );
    }
    assert_eq!(
        fs::read_to_string(home.join("impact-targets")).unwrap(),
        "function:api\nfunction:second\nfunction:second\nfunction:api\n"
    );

    // Only a later complete reply can establish exact fan-in and be reused.
    for marker in ["large-impacts", "lower-bound"] {
        fs::remove_file(home.join(marker)).unwrap();
    }
    for _ in 0..2 {
        let risk = provider.risk_report(&input).unwrap();
        assert_eq!(risk.status, Status::Ok);
        assert_eq!(risk.entries.len(), 2);
        assert!(risk.entries.iter().all(|entry| entry.fan_in == 1));
    }
    assert_eq!(
        fs::read_to_string(home.join("impact-targets")).unwrap(),
        "function:api\nfunction:second\nfunction:second\nfunction:api\nfunction:api\nfunction:second\n"
    );
    binding.dispose().unwrap();
}

#[test]
fn providers_context_gitnexus_location_only_impact_requires_target_line() {
    let (s, mut input, analyzer, _) = private_snapshot_fixture();
    let cwd = Path::new(&input.cwd);
    fs::write(
        cwd.join("api.ts"),
        "export function prSymbol() {}\nnamespace Other { export function prSymbol() {} }\n",
    )
    .unwrap();
    input.head_sha = commit(&s, cwd, "same name at a different declaration line");
    let (provider, binding) = fixture_graph_provider(&s, &input, &analyzer);
    let home = snapshot_home(&s);
    fs::write(home.join("location-only"), "").unwrap();
    for marker in [None, Some("wrong-target-line"), Some("correct-target-line")] {
        if let Some(marker) = marker {
            fs::write(home.join(marker), "").unwrap();
        }
        let verified_line = marker == Some("correct-target-line");
        let risk = provider.risk_report(&input).unwrap();
        assert_eq!(
            risk.entries[0].fan_in,
            if verified_line { 1 } else { -1 },
            "{marker:?}"
        );
        let (chunks, pack) = ordinary_evidence(&s, &input, &input, |request| {
            let evidence = provider.caller_evidence(request).unwrap();
            assert_eq!(evidence.sites.len(), 1);
            assert_eq!(evidence.sites[0].file, "caller.ts");
            assert_eq!(evidence.sites[0].text, "1: prSymbol()\n2: ");
            assert!(!evidence.graph_verified); // graph source selection requires a UID
            evidence
        });
        assert_eq!(evidence_budget(&input, Some(&chunks[0]), &pack), 40);
    }
    binding.dispose().unwrap();
}

#[test]
fn providers_context_gitnexus_counts_distinct_direct_callers() {
    let (s, input, analyzer, _) = private_snapshot_fixture();
    for variant in ["same-location", "same-node", "distinct"] {
        let (provider, binding) = fixture_graph_provider(&s, &input, &analyzer);
        let home = snapshot_home(&s);
        fs::write(home.join("caller-rows"), variant).unwrap();
        let complete = variant == "distinct";
        let (chunks, pack) = ordinary_evidence(&s, &input, &input, |request| {
            let evidence = provider.caller_evidence(request).unwrap();
            assert_eq!(
                evidence.symbols[0].sites.len(),
                if complete { 2 } else { 1 },
                "{variant}"
            );
            assert_eq!(evidence.graph_verified, complete, "{variant}");
            evidence
        });
        assert_eq!(
            pack.status,
            if complete {
                Status::Ok
            } else {
                Status::Partial
            }
        );
        assert_eq!(
            evidence_budget(&input, Some(&chunks[0]), &pack),
            if complete { 6 } else { 40 }
        );
        binding.dispose().unwrap();
    }
}

#[test]
fn providers_context_gitnexus_drops_unlocated_declaration_callers() {
    use revu_engine::input::git::callers::CallerSymbol;

    let (s, mut input, analyzer, _) = private_snapshot_fixture();
    let cwd = Path::new(&input.cwd);
    fs::write(
        cwd.join("api.ts"),
        "export function prSymbol() {}\nnamespace Other { export function prSymbol() {} }\n",
    )
    .unwrap();
    fs::write(cwd.join("caller.ts"), "\nprSymbol();\n").unwrap();
    input.head_sha = commit(
        &s,
        cwd,
        "same-named declarations and a different Git caller line",
    );
    let symbols = [1, 2].map(|line| CallerSymbol {
        file: "api.ts".into(),
        symbol: "prSymbol".into(),
        line,
    });
    let request = || EvidenceRequest {
        symbols: &symbols,
        ..callers(&input)
    };
    let git = GitContextProvider::new(&env(&s));
    let expected = git.caller_evidence(request()).unwrap();
    assert_eq!(expected.symbols.len(), 2);
    assert_eq!(expected.symbols[0].sites[0].line, 2);

    for marker in ["zero", "missing"] {
        let (provider, binding) = fixture_graph_provider(&s, &input, &analyzer);
        fs::write(snapshot_home(&s).join("unlocated-declaration"), marker).unwrap();
        let risk = provider.risk_report(&input).unwrap();
        assert_eq!(risk.status, Status::Ok);
        assert_eq!(risk.entries[0].fan_in, 1);
        assert_eq!(
            provider.caller_evidence(request()).unwrap(),
            expected,
            "{marker}"
        );
        let first = || EvidenceRequest {
            symbols: &symbols[..1],
            ..request()
        };
        assert_eq!(
            provider.caller_evidence(first()).unwrap(),
            git.caller_evidence(first()).unwrap(),
            "{marker}: name alone must not cover even one requested declaration"
        );
        binding.dispose().unwrap();
    }
}

#[test]
fn providers_context_gitnexus_file_request_counts_unlocated_declarations() {
    assert_git_fallback_for_unlocated_declaration(2, 0);
}

#[test]
fn providers_context_gitnexus_file_request_only_counts_git_omissions_at_symbol_cap() {
    assert_git_fallback_for_unlocated_declaration(1, 1);
}

fn assert_git_fallback_for_unlocated_declaration(max_symbols: usize, expected_omissions: usize) {
    let (s, mut input, analyzer, _) = private_snapshot_fixture();
    let cwd = Path::new(&input.cwd);
    fs::write(
        cwd.join("api.ts"),
        "export function prSymbol() {}\nexport function secondSymbol() {}\n",
    )
    .unwrap();
    fs::write(cwd.join("caller.ts"), "prSymbol();\nsecondSymbol();\n").unwrap();
    input.head_sha = commit(&s, cwd, "two declarations with callers");
    input
        .hunks
        .push(hunk("api.ts", "+export function secondSymbol() {}", 2));
    let (provider, binding) = fixture_graph_provider(&s, &input, &analyzer);
    let home = snapshot_home(&s);
    fs::write(home.join("unlocated-declaration"), "second").unwrap();
    fs::write(home.join("recover-second"), "").unwrap();

    // Both UID-based impacts are exact, but one declaration cannot be located.
    // With a cap of one, that same declaration is already omitted by Git.
    assert_eq!(provider.risk_report(&input).unwrap().status, Status::Ok);
    let request = || {
        let mut request = callers(&input);
        request.limits.max_symbols = max_symbols;
        request
    };
    let evidence = provider.caller_evidence(request()).unwrap();
    let git = GitContextProvider::new(&env(&s));
    assert_eq!(evidence, git.caller_evidence(request()).unwrap());
    assert!(!evidence.graph_verified);
    assert_eq!(evidence.status, CallerStatus::Partial);
    assert_eq!(evidence.omitted_symbols, expected_omissions);
    assert_eq!(evidence.symbols.len(), max_symbols);
    for (row, (name, line)) in evidence
        .symbols
        .iter()
        .zip([("prSymbol", 1), ("secondSymbol", 2)])
    {
        assert_eq!((row.symbol.as_str(), row.declaration_line), (name, line));
        let [site] = row.sites.as_slice() else {
            panic!("expected one Git caller for {name}");
        };
        assert_eq!((site.file.as_str(), site.line), ("caller.ts", line));
        assert!(site.excerpt.contains(&format!("{line}: {name}();")));
    }
    assert_eq!(evidence_budget(&input, None, &evidence.into_pack()), 40);
    binding.dispose().unwrap();
}

#[test]
fn providers_context_gitnexus_does_not_add_uid_only_and_location_only_callers() {
    let (s, input, analyzer, _) = private_snapshot_fixture();
    let (provider, binding) = fixture_graph_provider(&s, &input, &analyzer);
    fs::write(snapshot_home(&s).join("split-caller-identities"), "").unwrap();
    let report = provider.risk_report(&input).unwrap();
    assert_eq!(report.status, Status::Partial);
    assert_eq!(report.entries[0].fan_in, -1);
    assert_eq!(report.entries[0].priority, RiskPriority::Medium);
    binding.dispose().unwrap();
}

#[test]
fn providers_context_gitnexus_retains_later_caller_under_site_and_byte_caps() {
    use revu_engine::input::pack::caller_evidence_stats;
    let (s, input, analyzer, _) = private_snapshot_fixture();
    for variant in ["oversized", "escaped"] {
        let (provider, binding) = fixture_graph_provider(&s, &input, &analyzer);
        fs::write(snapshot_home(&s).join("caller-rows"), variant).unwrap();
        let request = callers(&input);
        let evidence = provider
            .caller_evidence(EvidenceRequest {
                limits: EvidenceLimits {
                    max_sites_per_symbol: 1,
                    max_bytes: 1200,
                    ..request.limits
                },
                ..request
            })
            .unwrap();
        assert_eq!(evidence.status, CallerStatus::Partial);
        assert!(evidence.symbols[0].truncated && !evidence.symbols[0].missing);
        assert_eq!(evidence.sites.len(), 1);
        assert_eq!(evidence.sites[0].line, 2);
        assert!(
            caller_evidence_stats(Some(&evidence.into_pack()))
                .unwrap()
                .bytes
                <= 1200
        );
        binding.dispose().unwrap();
    }
}

#[test]
fn providers_context_gitnexus_contradictory_zero_is_unknown() {
    let (s, input, analyzer, _) = private_snapshot_fixture();
    let (provider, binding) = fixture_graph_provider(&s, &input, &analyzer);
    let home = snapshot_home(&s);
    fs::write(home.join("zero-with-caller"), "").unwrap();
    let report = provider.risk_report(&input).unwrap();
    assert_eq!(report.status, Status::Partial);
    assert_eq!(report.entries[0].fan_in, -1);
    let evidence = provider.caller_evidence(callers(&input)).unwrap();
    assert_eq!(evidence.status, CallerStatus::Partial);
    assert!(!evidence.graph_verified);
    assert_eq!(evidence.sites.len(), 1);
    binding.dispose().unwrap();
}

#[test]
fn providers_context_gitnexus_caller_without_excerpt_contradicts_zero() {
    let (s, input, analyzer, _) = private_snapshot_fixture();
    let (provider, binding) = fixture_graph_provider(&s, &input, &analyzer);
    let home = snapshot_home(&s);
    fs::write(home.join("zero-with-caller"), "").unwrap();
    fs::write(home.join("no-excerpts"), "").unwrap();
    let report = provider.risk_report(&input).unwrap();
    assert_eq!(report.status, Status::Partial);
    assert_eq!(report.entries[0].fan_in, -1);
    binding.dispose().unwrap();
}

#[test]
fn providers_context_gitnexus_verified_lower_bound_keeps_high_priority() {
    let (s, input, analyzer, _) = private_snapshot_fixture();
    let (_, binding) = fixture_graph_provider(&s, &input, &analyzer);
    let marker = snapshot_home(&s).join("caller-lower-bound");
    for (variant, threshold, priority) in [
        ("distinct-uids", 5, RiskPriority::High),
        ("distinct-locations", 5, RiskPriority::High),
        ("same-uid", 1, RiskPriority::High),
        ("same-uid", 2, RiskPriority::Medium),
        ("same-uid", 5, RiskPriority::Medium),
    ] {
        fs::write(&marker, variant).unwrap();
        let provider = GitNexusContextProvider::new(
            GitContextProvider::new(&env(&s)),
            Some(binding.clone()),
            None,
            threshold,
            Arc::new(AtomicBool::new(false)),
        );
        let report = provider.risk_report(&input).unwrap();
        assert_eq!(report.status, Status::Partial);
        assert_eq!(report.entries[0].fan_in, -1);
        assert_eq!(
            report.entries[0].priority, priority,
            "{variant}, {threshold}"
        );
    }
    binding.dispose().unwrap();
}

#[test]
fn providers_context_gitnexus_rejects_disposal_during_cached_validation() {
    let (s, input, analyzer, _) = private_snapshot_fixture();
    let (provider, binding) = fixture_graph_provider(&s, &input, &analyzer);
    assert_eq!(provider.risk_report(&input).unwrap().status, Status::Ok);
    let checks = std::cell::Cell::new(0);
    std::thread::scope(|scope| {
        let (start, started) = std::sync::mpsc::channel();
        let disposing = binding.clone();
        let disposer = scope.spawn(move || {
            if started.recv_timeout(Duration::from_secs(5)).is_ok() {
                disposing.dispose().unwrap();
            }
        });
        let cancel = || {
            checks.set(checks.get() + 1);
            // Fourth probe is the start of provenance validation, with the
            // ownership lock held. Disposal sets liveness before taking it.
            if checks.get() == 4 {
                start.send(()).unwrap();
                let deadline = Instant::now() + Duration::from_secs(5);
                while binding.is_usable() {
                    assert!(Instant::now() < deadline, "disposal did not start");
                    std::thread::yield_now();
                }
            }
            false
        };
        let risk = provider
            .risk_report_cancelled(&input, Some(&cancel))
            .unwrap();
        assert!(checks.get() >= 4);
        assert_eq!(risk.status, Status::Unavailable);
        disposer.join().unwrap();
    });
}

fn evidence_budget(
    input: &ReviewInput,
    chunk: Option<&revu_engine::input::chunk::ReviewChunk>,
    pack: &revu_engine::input::pack::PackCallerEvidence,
) -> usize {
    use revu_engine::input::pack::{InputPackContext, effective_tool_read_budget};
    effective_tool_read_budget(
        input,
        &InputPackContext {
            chunk,
            reviewer: Some(revu_core::types::FindingSource::Correctness),
            caller_evidence: Some(pack),
            evidence_read_budget: Some(6),
            ..Default::default()
        },
        None,
    )
}

fn ordinary_evidence(
    s: &Sandbox,
    input: &ReviewInput,
    scoped: &ReviewInput,
    lookup: impl Fn(EvidenceRequest<'_>) -> revu_engine::input::git::callers::CallerEvidence,
) -> (
    Vec<revu_engine::input::chunk::ReviewChunk>,
    revu_engine::input::pack::PackCallerEvidence,
) {
    use revu_engine::input::{
        chunk::{ChunkLimits, ChunkOptions, chunk_review_input},
        git::callers::enrich_caller_context_for_input,
    };
    let mut chunks = chunk_review_input(
        scoped,
        &Default::default(),
        ChunkLimits {
            max_files: 10,
            max_diff_lines: 100,
        },
        ChunkOptions::default(),
    );
    assert_eq!(chunks.len(), 1);
    let evidence = enrich_caller_context_for_input(
        &Git::new(&env(s)),
        input,
        &input.head_sha,
        &mut chunks,
        Default::default(),
        Some(&|request| Ok(lookup(request))),
    )
    .unwrap()
    .remove(0)
    .unwrap()
    .into_pack();
    (chunks, evidence)
}

#[test]
fn providers_context_git_lexical_shapes_never_discount_the_budget() {
    let s = Sandbox::new();
    let cwd = s.checkout();
    init(&s, &cwd);
    let declaration = "export function changed() {}";
    fs::write(cwd.join("api.ts"), format!("{declaration}\n")).unwrap();
    let provider = GitContextProvider::new(&env(&s));
    for (shape, text, expected_line) in [
        (
            "static import then call",
            "import { changed } from './api'; changed();\n",
            Some(1),
        ),
        (
            "dynamic import with whitespace",
            "import ('./api').then(m => m.changed());\n",
            Some(1),
        ),
        (
            "same-name parameter is an advisory name match",
            "function changed(changed: string) {}\n",
            Some(1),
        ),
        (
            "property access is an advisory name match",
            "unrelated.changed();\n",
            Some(1),
        ),
        (
            "external import does not resolve its alias",
            "import { changed as local } from 'external';\nlocal();\n",
            None,
        ),
        ("comment", "/* changed(); */\n", None),
        ("string", "const text = 'changed';\n", None),
        (
            "aliased import",
            "import { changed as local } from './api';\nlocal();\n",
            Some(2),
        ),
        (
            "aliased import passed as a callback",
            "import { changed as local } from './api';\nqueueMicrotask(local);\n",
            Some(2),
        ),
        (
            "aliased import assigned as a value",
            "import { changed as local } from './api';\nconst callback = local;\n",
            Some(2),
        ),
        ("regex literal", "const pattern = /changed/;\n", None),
        ("unimported same name", "changed();\n", Some(1)),
    ] {
        fs::write(cwd.join("caller.ts"), text).unwrap();
        let head = commit(&s, &cwd, shape);
        let mut input = input(&cwd, &head, &head, &["api.ts"]);
        input
            .hunks
            .push(hunk("api.ts", &format!("+{declaration}"), 1));
        let (chunks, mut pack) = ordinary_evidence(&s, &input, &input, |request| {
            provider.caller_evidence(request).unwrap()
        });
        assert_eq!(pack.status, Status::Partial, "{shape}");
        assert_eq!(
            evidence_budget(&input, Some(&chunks[0]), &pack),
            40,
            "{shape}"
        );
        if let Some(line) = expected_line {
            let [site] = pack.symbols[0].sites.as_slice() else {
                panic!("{shape}: expected exactly one caller site");
            };
            assert_eq!(
                (site.file.as_str(), site.line),
                ("caller.ts", line),
                "{shape}"
            );
            let use_line = text.lines().nth(line as usize - 1).unwrap();
            let excerpt_line = format!("{line}: {use_line}");
            assert!(
                site.excerpt.lines().any(|row| row == excerpt_line),
                "{shape}"
            );
        } else {
            assert!(pack.symbols[0].sites.is_empty(), "{shape}");
        }
        // Status alone cannot turn a lexical match into graph coverage.
        pack.status = Status::Ok;
        assert_eq!(
            evidence_budget(&input, Some(&chunks[0]), &pack),
            40,
            "{shape}"
        );
    }
}

#[test]
fn providers_context_git_commented_declarations_do_not_hide_callers() {
    let s = Sandbox::new();
    let cwd = s.checkout();
    init(&s, &cwd);
    let declaration = "export function changed() {}";
    fs::write(
        cwd.join("api.ts"),
        format!("{declaration}\n/*\n{declaration}\n*/\n"),
    )
    .unwrap();
    fs::write(
        cwd.join("caller.ts"),
        "import { changed } from './api';\nchanged();\n",
    )
    .unwrap();
    let head = commit(&s, &cwd, "commented declaration");
    let mut input = input(&cwd, &head, &head, &["api.ts"]);
    input.hunks.push(hunk(
        "api.ts",
        &format!("+{declaration}\n /*\n {declaration}\n */"),
        1,
    ));
    let provider = GitContextProvider::new(&env(&s));
    let (chunks, pack) = ordinary_evidence(&s, &input, &input, |request| {
        provider.caller_evidence(request).unwrap()
    });
    let sites = &pack.symbols[0].sites;
    assert_eq!(sites.len(), 1);
    assert_eq!((sites[0].file.as_str(), sites[0].line), ("caller.ts", 2));
    assert_eq!(evidence_budget(&input, Some(&chunks[0]), &pack), 40);
}

#[test]
fn providers_context_gitnexus_requires_every_changed_declaration() {
    use revu_engine::input::chunk::{ChunkLimits, ChunkOptions, chunk_review_input};
    use revu_engine::input::git::callers::enrich_caller_context_for_input;
    for (discovered, duplicate, expected_budget) in
        [(false, false, 40), (true, false, 6), (true, true, 40)]
    {
        let (s, mut input, analyzer, _) = private_snapshot_fixture();
        let cwd = Path::new(&input.cwd);
        let source = "export function prSymbol() {}\nexport function secondSymbol() {}\n";
        fs::write(cwd.join("api.ts"), source).unwrap();
        fs::write(cwd.join("caller.ts"), "prSymbol();\nsecondSymbol();\n").unwrap();
        input.head_sha = commit(&s, cwd, "two added declarations");
        input.hunks = vec![hunk(
            "api.ts",
            "+export function prSymbol() {}\n+export function secondSymbol() {}",
            1,
        )];
        let fake = fs::read_to_string(&analyzer.cli).unwrap();
        let fake = if discovered {
            fake
        } else {
            fake.replace("if 'secondSymbol' in source:", "if False:")
        };
        let fake = fake.replace("result = {'isError': True}", "result = dict(target=dict(id='function:second'), epistemic='exact', risk='LOW', summary=dict(direct=1), byDepthCounts={'1': 1}, affected_processes=[], byDepth={'1': [dict(filePath='caller.ts', line=2, excerpt='secondSymbol()')]})");
        let fake = if duplicate {
            fake.replace("elif name == 'impact' and ('target_uid' in args or 'line' in args):", "    result['changed_symbols'].append(result['changed_symbols'][0])\n        elif name == 'impact' and ('target_uid' in args or 'line' in args):")
        } else {
            fake
        };
        fs::write(&analyzer.cli, fake).unwrap();
        let (provider, binding) = fixture_graph_provider(&s, &input, &analyzer);
        // The missing-declaration response really is graph-complete by file.
        assert_eq!(
            provider.risk_report(&input).unwrap().status,
            if duplicate {
                Status::Partial
            } else {
                Status::Ok
            }
        );
        let mut chunks = chunk_review_input(
            &input,
            &Default::default(),
            ChunkLimits {
                max_files: 10,
                max_diff_lines: 100,
            },
            ChunkOptions::default(),
        );
        assert_eq!(chunks.len(), 1);
        let git = Git::new(&env(&s));

        // Inspect through interior mutability because CallerLookup is Fn, not FnMut.
        let inventory = std::cell::RefCell::new(None);
        let evidence = enrich_caller_context_for_input(
            &git,
            &input,
            &input.head_sha,
            &mut chunks,
            Default::default(),
            Some(&|request| {
                inventory.replace(Some((request.symbols.to_vec(), request.symbols_complete)));
                Ok(provider.caller_evidence(request).unwrap())
            }),
        )
        .unwrap()
        .remove(0)
        .unwrap();
        let (symbols, complete) = inventory.into_inner().unwrap();
        assert!(complete);
        let requests: Vec<_> = symbols
            .iter()
            .map(|s| (s.symbol.as_str(), s.line))
            .collect();
        assert_eq!(requests, [("prSymbol", 1), ("secondSymbol", 2)]);
        assert_eq!(evidence.symbols.len(), 2);
        assert_eq!(evidence.graph_verified, expected_budget == 6);
        for (row, (name, line)) in evidence.symbols.iter().zip(requests) {
            assert_eq!((row.symbol.as_str(), row.declaration_line), (name, line));
            assert!(!row.missing);
            let [site] = row.sites.as_slice() else {
                panic!("expected one caller for {name}");
            };
            assert_eq!((site.file.as_str(), site.line), ("caller.ts", line));
            if expected_budget == 6 {
                assert_eq!(site.excerpt, format!("{name}()"));
            } else {
                assert!(site.excerpt.contains(&format!("{line}: {name}();")));
            }
        }
        let pack = evidence.into_pack();
        assert_eq!(
            evidence_budget(&input, Some(&chunks[0]), &pack),
            expected_budget
        );
        // A provider claiming Ok with only one located row cannot bypass the gate.
        let mut claimed = pack;
        if expected_budget == 6 {
            claimed.omitted_symbols = 1;
            assert_eq!(evidence_budget(&input, Some(&chunks[0]), &claimed), 40);
            claimed.omitted_symbols = 0;
            assert_eq!(evidence_budget(&input, Some(&chunks[0]), &claimed), 6);
            let mut moved = chunks[0].clone();
            moved.input.hunks[0].new_start += 1;
            assert_eq!(evidence_budget(&input, Some(&moved), &claimed), 40);
            claimed.status = Status::Partial;
            assert_eq!(evidence_budget(&input, Some(&chunks[0]), &claimed), 40);
            claimed.status = Status::Ok;
            claimed.symbols.push(claimed.symbols[0].clone());
            assert_eq!(evidence_budget(&input, Some(&chunks[0]), &claimed), 40);
            claimed.symbols.pop();
        }
        claimed.status = Status::Ok;
        claimed.symbols.retain(|s| s.symbol == "prSymbol");
        claimed.symbols[0].missing = false;
        claimed.symbols[0].truncated = false;
        assert_eq!(evidence_budget(&input, Some(&chunks[0]), &claimed), 40);
        let empty = input.with_changes(vec![], input.changed_files.clone());
        assert_eq!(evidence_budget(&empty, None, &claimed), 40);
        binding.dispose().unwrap();
    }
}

#[test]
fn providers_context_git_distinct_same_name_declarations_are_ambiguous() {
    let s = Sandbox::new();
    let cwd = s.checkout();
    init(&s, &cwd);
    fs::write(cwd.join("run.ts"), "namespace A {\n  export function run() {}\n}\nnamespace B {\n  export function run() {}\n}\n").unwrap();
    let head = commit(&s, &cwd, "two namespaces");
    let mut input = input(&cwd, &head, &head, &["run.ts"]);
    input.hunks = vec![
        hunk("run.ts", "+  export function run() {}", 2),
        hunk("run.ts", "+  export function run() {}", 5),
    ];
    let provider = GitContextProvider::new(&env(&s));
    let evidence = provider.caller_evidence(callers(&input)).unwrap();
    assert_eq!(evidence.status, CallerStatus::Partial);
    assert_eq!(
        evidence
            .symbols
            .iter()
            .map(|s| (s.symbol.as_str(), s.declaration_line))
            .collect::<Vec<_>>(),
        [("run", 2), ("run", 5)]
    );
    assert!(evidence.sites.is_empty());
    assert!(
        evidence
            .symbols
            .iter()
            .all(|s| s.missing && s.sites.is_empty())
    );
    assert_eq!(evidence_budget(&input, None, &evidence.into_pack()), 40);
}

#[test]
fn providers_context_caller_rendered_byte_floor() {
    use revu_engine::input::pack::caller_evidence_stats;
    let s = Sandbox::new();
    let cwd = s.checkout();
    init(&s, &cwd);
    fs::write(cwd.join("api.ts"), "export function known() {}\n").unwrap();
    fs::write(cwd.join("caller.ts"), "known();\n").unwrap();
    let head = commit(&s, &cwd, "byte bound");
    let mut input = input(&cwd, &head, &head, &["api.ts"]);
    input
        .hunks
        .push(hunk("api.ts", "+export function known() {}", 1));
    let provider = GitContextProvider::new(&env(&s));
    let empty = input.with_changes(vec![], vec!["empty.ts".into()]);
    for (input, count) in [(&empty, 0), (&input, 1)] {
        let request = callers(input);
        // No discovered candidates for the empty-inventory case.
        let request = if count == 0 {
            EvidenceRequest {
                files: &[],
                ..request
            }
        } else {
            request
        };
        let minimal = provider
            .caller_evidence(EvidenceRequest {
                limits: EvidenceLimits {
                    max_symbols: 0,
                    ..request.limits
                },
                ..request
            })
            .unwrap()
            .into_pack();
        let minimum = caller_evidence_stats(Some(&minimal)).unwrap().bytes as usize;
        assert!(minimum > 1);
        for cap in [0, 1, minimum - 1, minimum, 8000] {
            let request = callers(input);
            let request = if count == 0 {
                EvidenceRequest {
                    files: &[],
                    ..request
                }
            } else {
                request
            };
            let evidence = provider
                .caller_evidence(EvidenceRequest {
                    limits: EvidenceLimits {
                        max_bytes: cap,
                        ..request.limits
                    },
                    ..request
                })
                .unwrap();
            assert_eq!(evidence.symbols.len() + evidence.omitted_symbols, count);
            let pack = evidence.into_pack();
            let stats = caller_evidence_stats(Some(&pack)).unwrap();
            assert!(stats.bytes <= cap as u64, "{cap}: {}", stats.bytes);
            if cap <= minimum {
                assert_eq!(pack.omitted_symbols, count);
                assert_eq!(stats.symbols, 0);
                assert_eq!(pack.suppressed, cap < minimum);
                assert_eq!(evidence_budget(input, None, &pack), 40);
            } else if count == 1 {
                let (chunks, lexical_pack) = ordinary_evidence(&s, input, input, |request| {
                    provider
                        .caller_evidence(EvidenceRequest {
                            limits: EvidenceLimits {
                                max_bytes: cap,
                                ..request.limits
                            },
                            ..request
                        })
                        .unwrap()
                });
                assert_eq!(evidence_budget(input, Some(&chunks[0]), &lexical_pack), 40);
            }
        }
    }
    // Graph results use the same total rendered-byte bound.
    let (s, input, analyzer, _) = private_snapshot_fixture();
    let (provider, binding) = fixture_graph_provider(&s, &input, &analyzer);
    for cap in [0, 1, 8000] {
        let (chunks, pack) = ordinary_evidence(&s, &input, &input, |request| {
            provider
                .caller_evidence(EvidenceRequest {
                    limits: EvidenceLimits {
                        max_bytes: cap,
                        ..request.limits
                    },
                    ..request
                })
                .unwrap()
        });
        assert_eq!(pack.symbols.len() + pack.omitted_symbols, 1);
        assert!(caller_evidence_stats(Some(&pack)).unwrap().bytes <= cap as u64);
        assert_eq!(
            evidence_budget(&input, Some(&chunks[0]), &pack),
            if cap == 8000 { 6 } else { 40 }
        );
    }
    binding.dispose().unwrap();
}

#[tokio::test]
async fn providers_context_body_tasks_require_owned_declaration_evidence() {
    use revu_core::types::{EffectiveProfile, ReviewTestsPolicy, Reviewer};
    use revu_engine::{
        input::{
            chunk::{ChunkLimits, ChunkOptions, ChunkWork, chunk_review_input},
            git::callers::enrich_caller_context_for_input,
            pack::InputPackContext,
            reviewed_source::ReviewedSource,
        },
        runner::decision::DecisionCancellation,
        stages::review::{
            ReviewConfig, ReviewPlanInput, ReviewRouting, ReviewRunOptions, plan_review_tasks,
            run_configured_reviews,
        },
    };
    use std::collections::BTreeMap;
    use support::stages::FakeRunner;
    use tokio_util::sync::CancellationToken;
    for (discovered, unaccounted, sibling_deletion, budget) in [
        (false, false, false, 40),
        (true, false, false, 6),
        (true, true, false, 40),
        (true, false, true, 6),
    ] {
        let (s, mut input, analyzer, _) = private_snapshot_fixture();
        let cwd = Path::new(&input.cwd);
        let first = format!(
            "export function prSymbol() {{\n{}}}\n",
            "  const x = 1;\n".repeat(210)
        );
        let gap = if unaccounted {
            "// boundary outside the declaration\n"
        } else {
            ""
        };
        let second = format!(
            "export function secondSymbol() {{\n{}}}\n{gap}",
            "  const y = 2;\n".repeat(210)
        );
        let source = format!("{first}{second}");
        let second_line = first.lines().count() as u64 + 1;
        if sibling_deletion {
            fs::write(
                cwd.join("api.ts"),
                "export function prSymbol() {\n  retired();\n}\n",
            )
            .unwrap();
            input.base_sha = commit(&s, cwd, "old first declaration");
        }
        fs::write(cwd.join("api.ts"), &source).unwrap();
        fs::write(cwd.join("caller.ts"), "prSymbol();\nsecondSymbol();\n").unwrap();
        input.head_sha = commit(&s, cwd, "large added declarations");
        input.hunks = if sibling_deletion {
            let diff = git(
                &s,
                cwd,
                &["diff", &input.base_sha, &input.head_sha, "--", "api.ts"],
            );
            let hunks = revu_engine::diff::parse::parse_unified_diff(&diff).unwrap();
            assert!(
                hunks[0]
                    .text
                    .contains("\n export function prSymbol() {\n-  retired();")
            );
            assert!(!hunks[0].added_lines.contains(&1));
            hunks
        } else {
            let rows = source
                .lines()
                .map(|line| format!("+{line}"))
                .collect::<Vec<_>>();
            vec![hunk("api.ts", &rows.join("\n"), 1)]
        };
        let fake = fs::read_to_string(&analyzer.cli).unwrap().replace(
            "kind='Function', line=2)",
            &format!("kind='Function', line={second_line})"),
        );
        let fake = if discovered {
            fake.replace("result = {'isError': True}", "result = dict(target=dict(id='function:second'), epistemic='exact', risk='LOW', summary=dict(direct=1), byDepthCounts={'1': 1}, affected_processes=[], byDepth={'1': [dict(filePath='caller.ts', line=2, excerpt='secondSymbol()')]})")
        } else {
            fake.replace("if 'secondSymbol' in source:", "if False:")
        };
        fs::write(&analyzer.cli, fake).unwrap();
        let (provider, binding) = fixture_graph_provider(&s, &input, &analyzer);
        let sources = BTreeMap::from([("api.ts".into(), ReviewedSource::Ok { text: source })]);
        let rules = BTreeMap::new();
        let mut chunks = chunk_review_input(
            &input,
            &rules,
            ChunkLimits {
                max_files: 10,
                max_diff_lines: 1000,
            },
            ChunkOptions {
                sources: Some(&sources),
                ..Default::default()
            },
        );
        assert_eq!(
            chunks.len(),
            3,
            "expected two body chunks and one file-level chunk"
        );
        let body_id = chunks.iter().find(|chunk| matches!(&chunk.work, ChunkWork::Body { declarations, .. } if declarations.iter().any(|d| d.declaration.name == "secondSymbol"))).unwrap().chunk.wire.id.clone();
        let git = Git::new(&env(&s));
        let requested = std::cell::RefCell::new(None);
        let evidence = enrich_caller_context_for_input(
            &git,
            &input,
            &input.head_sha,
            &mut chunks,
            Default::default(),
            Some(&|request| {
                if request.chunk.is_some_and(|c| c.chunk.wire.id == body_id) {
                    requested.replace(Some((request.symbols.to_vec(), request.symbols_complete)));
                }
                Ok(provider.caller_evidence(request).unwrap())
            }),
        )
        .unwrap();
        let (symbols, complete) = requested.into_inner().unwrap();
        assert_eq!(
            symbols
                .iter()
                .map(|s| (s.symbol.as_str(), s.line))
                .collect::<Vec<_>>(),
            [("secondSymbol", second_line)]
        );
        assert_eq!(complete, !unaccounted);
        let evidence = chunks
            .iter()
            .zip(evidence)
            .map(|(chunk, ev)| (chunk.chunk.wire.id.clone(), ev.unwrap().into_pack()))
            .collect::<BTreeMap<_, _>>();
        let body = chunks
            .iter()
            .find(|chunk| chunk.chunk.wire.id == body_id)
            .unwrap();
        assert_eq!(
            evidence_budget(&input, Some(body), &evidence[&body_id]),
            budget
        );
        let file_level = chunks
            .iter()
            .find(|chunk| matches!(chunk.work, ChunkWork::FileLevel { .. }))
            .unwrap();
        assert_eq!(
            evidence_budget(
                &input,
                Some(file_level),
                &evidence[&file_level.chunk.wire.id]
            ),
            if sibling_deletion { 40 } else { budget }
        );
        if sibling_deletion {
            let first_body = chunks
                .iter()
                .find(|chunk| {
                    chunk.chunk.wire.id != body_id && matches!(chunk.work, ChunkWork::Body { .. })
                })
                .unwrap();
            assert_eq!(
                evidence_budget(
                    &input,
                    Some(first_body),
                    &evidence[&first_body.chunk.wire.id]
                ),
                40
            );
        }
        // Missing body identities cannot be replaced by complete evidence from
        // another task, even if the chunk ID is reused.
        let mut unidentified = body.clone();
        if let ChunkWork::Body { declarations, .. } = &mut unidentified.work {
            declarations.clear();
        }
        assert_eq!(
            evidence_budget(&input, Some(&unidentified), &evidence[&body_id]),
            40
        );
        let profile: EffectiveProfile = serde_json::from_value(json!({"name":"standard","source":"cli","reason":"fixture","reviewers":["correctness"],"samples":{"correctness":1,"guidelines":1,"security":1},"samples_explicit":true,"chunk_max_files":10,"chunk_max_lines":1000,"max_tool_reads":40,"verifier_effort":"low","correctness_model":"correctness","verify":true,"max_parallel":1})).unwrap();
        let reviewers = [ReviewConfig {
            reviewer: Reviewer::Correctness,
            model: "fixture/reviewer",
            effort: None,
            required: true,
            timeout: None,
            max_turns: None,
        }];
        let routing = ReviewRouting::default();
        let decisions = DecisionCancellation::default();
        let mut plan = plan_review_tasks(&ReviewPlanInput {
            chunks: &chunks,
            reviewers: &reviewers,
            profile: &profile,
            routing: &routing,
            review_tests: ReviewTestsPolicy::Full,
            correctness_tests_model: "fixture/reviewer",
            security_lens: false,
            learnings: &[],
            documentation: None,
            docs_contract: None,
            custom_agents: &[],
            custom_reviewer: None,
            decisions: None,
            cancellation: &decisions,
        })
        .await;
        assert_eq!(plan.tasks.len(), 3);
        plan.tasks
            .retain(|task| task.chunk.chunk.wire.id == body_id);
        assert_eq!(plan.tasks.len(), 1);
        let task_id = plan.tasks[0].task_id.clone();
        assert!(matches!(plan.tasks[0].chunk.work, ChunkWork::Body { .. }));
        let mut runner = FakeRunner::new([FakeRunner::text("```json\n[]\n```")]);
        let result = run_configured_reviews(
            plan,
            &mut [&mut runner],
            &ReviewRunOptions {
                input: &input,
                rules: &rules,
                profile: &profile,
                pack: InputPackContext {
                    caller_evidence_by_chunk: Some(&evidence),
                    evidence_read_budget: Some(6),
                    ..Default::default()
                },
                run_id: Some("fixture-run"),
                cancel: &CancellationToken::new(),
                timeout: Duration::from_secs(2),
                max_parallel: Some(1),
                reused: None,
                build_pack: None,
                on_reviewer_output: None,
            },
        )
        .await
        .unwrap();
        runner.assert_consumed();
        assert_eq!(runner.calls.len(), 1);
        assert!(
            runner.calls[0]
                .prompt
                .contains(&format!("Use at most {budget} weighted read/search units")),
            "task {task_id}"
        );
        assert_eq!(result.reviewer_instances.len(), 1);
        assert_eq!(
            result.reviewer_instances[0].task_id.as_deref(),
            Some(task_id.as_str())
        );
        binding.dispose().unwrap();
    }
}

#[test]
fn providers_context_snapshot_partial_limits_and_metadata_invalidation() {
    let (s, mut input, analyzer, _) = private_snapshot_fixture();
    let tmp = s.path("tmp");
    let env = env(&s);
    let opts = || SnapshotOptions {
        analyzer: &analyzer,
        host_env: &env,
        tmp: &tmp,
        cancelled: None,
    };
    let cwd = Path::new(&input.cwd);
    fs::write(
        cwd.join("api.ts"),
        "export function prSymbol() {} // ingestion_missing\nexport function secondSymbol() {}\n",
    )
    .unwrap();
    fs::write(cwd.join("at-bound"), vec![0; 512 * 1024]).unwrap();
    input.head_sha = commit(&s, cwd, "partial and at bound");
    let SnapshotPreparation::Ready(binding) = prepare_snapshot(&input, opts()).unwrap() else {
        panic!("at-bound snapshot was not ready")
    };
    let config = parse_config("[context]\nprovider = 'gitnexus'\n", None, cwd).unwrap();
    let providers = build_context_provider(
        &config,
        &env,
        Some(SnapshotPreparation::Ready(binding.clone())),
        Arc::new(AtomicBool::new(false)),
        true,
        None,
    );
    let risk = providers.context.risk_report(&input).unwrap();
    assert_eq!(risk.status, Status::Partial);
    assert_eq!(
        risk.entries
            .iter()
            .map(|entry| entry.fan_in)
            .collect::<Vec<_>>(),
        [1, -1]
    );
    assert!(
        risk.notes
            .unwrap()
            .iter()
            .any(|note| note.contains("ingestion incomplete"))
    );
    let tool = providers.gitnexus_tools.unwrap();
    let value = tool.run("context", json!({"name":"prSymbol"})).unwrap();
    let value: Value = serde_json::from_str(value["result"].as_str().unwrap()).unwrap();
    let root = Path::new(value["graph"].as_str().unwrap())
        .parent()
        .unwrap();
    fs::write(root.join("storage/gitnexus.json"), "{}").unwrap();
    assert_eq!(binding.cache_identity(), None);
    assert_eq!(
        tool.run("context", json!({"name":"prSymbol"})).unwrap()["ok"],
        false
    );
    binding.dispose().unwrap();
    fs::write(cwd.join("at-bound"), vec![0; 512 * 1024 + 1]).unwrap();
    input.head_sha = commit(&s, cwd, "over bound");
    let SnapshotPreparation::Ready(larger) = prepare_snapshot(&input, opts()).unwrap() else {
        panic!("the per-file analyzer limit is not a snapshot rejection")
    };
    assert!(!larger.ingested("at-bound"));
    larger.dispose().unwrap();
    fs::create_dir(cwd.join(".gitnexus")).unwrap();
    fs::write(cwd.join(".gitnexus/meta.json"), "{}").unwrap();
    input.head_sha = commit(&s, cwd, "mutable analyzer output collision");
    assert!(matches!(
        prepare_snapshot(&input, opts()).unwrap(),
        SnapshotPreparation::Unavailable("unsupported tree or path collision")
    ));
    assert_eq!(fs::read_dir(&tmp).unwrap().count(), 0);
    let cancel = || true;
    assert!(
        matches!(prepare_snapshot(&input, SnapshotOptions { cancelled: Some(&cancel), ..opts() }), Err(e) if e.kind() == io::ErrorKind::Interrupted)
    );
    assert_eq!(fs::read_dir(&tmp).unwrap().count(), 0);
}

#[test]
fn providers_context_prompt_is_bounded_data_only() {
    let s = Sandbox::new();
    let cwd = s.checkout();
    s.fake("lean-ctx", "echo launched > launched; exit 3");
    let provider = GitNexusContextProvider::new(
        GitContextProvider::new(&s.env()),
        None,
        None,
        5,
        Arc::new(AtomicBool::new(false)),
    );
    assert_eq!(
        provider.tool_hints(),
        "GitNexus provider hints: cheapest first: lean-ctx signatures, lines:N-M, and search each cost 1 weighted read unit; full-file reads cost 3. Use GitNexus impact/routes/tool maps/shape checks only for reviewed diff questions and keep MCP calls read-only and bounded."
    );
    assert_eq!(provider.tool_hints(), LEAN_CTX_HINTS);
    assert!(!cwd.join("launched").exists());
}

#[test]
fn providers_context_linked_limits_and_cancellation() {
    use revu_engine::context::linked::{LINKED_MAX_SYMBOLS, collect_linked_targets};
    let s = Sandbox::new();
    let cwd = s.checkout();
    init(&s, &cwd);
    fs::write(cwd.join("caller.ts"), "widget00();\n").unwrap();
    let head = commit(&s, &cwd, "consumer");
    let mut input = input(&cwd, &head, &head, &["api.ts"]);
    input.hunks.push(hunk(
        "api.ts",
        &(0..35)
            .map(|i| format!("+export function widget{i:02}() {{}}\n"))
            .collect::<String>(),
        1,
    ));
    assert_eq!(
        collect_linked_targets(&input).symbols.len(),
        LINKED_MAX_SYMBOLS
    );
    let env = env(&s);
    let git_runner = Git::new(&env).with_executable("/usr/bin/git");
    let probe = s.path("probe");
    let rg = s.fake("rg-limit", &format!("echo $$ >> '{}'\nprintf '%s\\n' 'caller.ts:1:widget00()' 'caller.ts:2:widget00()' 'caller.ts:3:widget00()' 'caller.ts:4:widget00()' 'caller.ts:5:widget00()' 'caller.ts:6:widget00()'", probe.display()));
    let opts = || LinkedOptions {
        git: &git_runner,
        rg: rg.as_os_str(),
        env: &env,
        search_timeout: LINKED_TIMEOUT,
        cancelled: None,
    };
    let alias = s.path("same-checkout");
    std::os::unix::fs::symlink(&cwd, &alias).unwrap();
    let mut repos = vec![cwd.display().to_string(); 9];
    repos[1] = alias.display().to_string();
    let result = run_linked_stage(&input, &repos, opts()).unwrap();
    assert_eq!(fs::read_to_string(&probe).unwrap().lines().count(), 1);
    assert_eq!(result.status, LinkedStatus::Partial);
    assert!(result.truncated);
    assert_eq!(result.provenance.len(), 1);
    assert_eq!(
        result
            .consumers
            .iter()
            .map(|row| row.line)
            .collect::<Vec<_>>(),
        [1, 2, 3, 4, 5]
    );
    assert!(
        result
            .diagnostics
            .iter()
            .any(|d| d.contains("consumer matches capped"))
    );
    fs::remove_file(&probe).unwrap();
    // A distinct ninth checkout is searchable but past the repository cap.
    let mut past_cap: Vec<_> = (0..8)
        .map(|i| s.path(&format!("missing-{i}")).display().to_string())
        .collect();
    past_cap.push(cwd.display().to_string());
    let result = run_linked_stage(&input, &past_cap, opts()).unwrap();
    assert!(!probe.exists());
    assert!(result.consumers.is_empty());
    let blocked = s.fake(
        "rg-stop",
        &format!("echo $$ >> '{}'; while :; do :; done", probe.display()),
    );
    let cancelled = || fs::metadata(&probe).is_ok_and(|m| m.len() > 0);
    let error = run_linked_stage(
        &input,
        &repos,
        LinkedOptions {
            rg: blocked.as_os_str(),
            cancelled: Some(&cancelled),
            ..opts()
        },
    )
    .unwrap_err();
    assert_eq!(error.kind(), io::ErrorKind::Interrupted);
    assert_eq!(fs::read_to_string(&probe).unwrap().lines().count(), 1);
    assert_reaped(&probe);
    assert!(git(&s, &cwd, &["status", "--porcelain"]).is_empty());
}

#[test]
fn providers_context_linked_mixed_consumer_limit_shares_checkout_slots() {
    let s = Sandbox::new();
    let cwd = s.checkout();
    init(&s, &cwd);
    let routes = ["/alpha", "/bravo", "/charlie", "/delta"];
    let identifiers = ["WidgetOne", "WidgetTwo", "WidgetThree", "WidgetFour"];
    let calls = routes.map(|route| format!("fetch('{route}');\n")).concat();
    let references = identifiers.map(|name| format!("{name}();\n")).concat();
    fs::write(cwd.join("client.ts"), calls.repeat(6)).unwrap();
    fs::write(cwd.join("widgets.ts"), references.repeat(6)).unwrap();
    let head = commit(&s, &cwd, "mixed consumers");
    let rg = s.fake(
        "linked-mixed-cap",
        "case \" $* \" in\n  *' --type-add '*) exec grep -Hn fetch client.ts ;;\n  *) exec grep -Hn Widget widgets.ts ;;\nesac",
    );
    let env = env(&s);
    let git = Git::new(&env).with_executable("/usr/bin/git");
    let repos = [cwd.display().to_string()];
    for (route_count, identifier_count, expected) in [(4, 4, 10), (4, 1, 15), (1, 4, 5)] {
        let mut review = input(&cwd, &head, &head, &["api.ts"]);
        let changed: String = routes[..route_count]
            .iter()
            .map(|route| format!("+fetch('{route}');\n"))
            .chain(
                identifiers[..identifier_count]
                    .iter()
                    .map(|name| format!("+export const {name} = 1;\n")),
            )
            .collect();
        review.hunks.push(hunk("api.ts", &changed, 1));
        let evidence = run_linked_stage(
            &review,
            &repos,
            LinkedOptions {
                git: &git,
                rg: rg.as_os_str(),
                env: &env,
                search_timeout: LINKED_TIMEOUT,
                cancelled: None,
            },
        )
        .unwrap();
        assert_eq!(evidence.consumers.len(), 20);
        assert_eq!(
            evidence
                .consumers
                .iter()
                .filter(|row| row.symbol.starts_with('/'))
                .count(),
            expected,
            "routes retained with {route_count} route targets and {identifier_count} identifiers"
        );
        assert_eq!(evidence.status, LinkedStatus::Partial);
        assert!(evidence.truncated);
    }
}

#[test]
fn providers_context_linked_global_consumer_limit() {
    let s = Sandbox::new();
    let cwd = s.checkout();
    init(&s, &cwd);
    let symbols = ["WidgetOne", "WidgetTwo", "WidgetThree", "WidgetFour"];
    let lines = symbols.map(|symbol| format!("{symbol}();\n")).concat();
    fs::write(cwd.join("caller.ts"), lines.repeat(5)).unwrap();
    let head = commit(&s, &cwd, "consumers");
    let mut repos = Vec::new();
    for index in 1..=4 {
        let repo = s.path(&format!("linked-{index}"));
        git(
            &s,
            &cwd,
            &["worktree", "add", "--detach", repo.to_str().unwrap(), &head],
        );
        if index == 4 {
            fs::write(repo.join("caller.ts"), "WidgetOne();\n").unwrap();
            commit(&s, &repo, "one consumer");
        }
        repos.push(repo.display().to_string());
    }
    let mut review = input(&cwd, &head, &head, &["api.ts"]);
    review.hunks.push(hunk(
        "api.ts",
        &symbols
            .map(|symbol| format!("+export const {symbol} = 1;\n"))
            .concat(),
        1,
    ));
    let rg = s.fake(
        "linked-global-cap",
        "exec grep -HnE 'Widget(One|Two|Three|Four)' caller.ts",
    );
    let env = env(&s);
    let git = Git::new(&env).with_executable("/usr/bin/git");
    let evidence = run_linked_stage(
        &review,
        &repos,
        LinkedOptions {
            git: &git,
            rg: rg.as_os_str(),
            env: &env,
            search_timeout: LINKED_TIMEOUT,
            cancelled: None,
        },
    )
    .unwrap();
    assert_eq!(evidence.consumers.len(), 60);
    for (repo, count) in repos.iter().zip([20, 20, 20, 0]) {
        assert_eq!(
            evidence
                .consumers
                .iter()
                .filter(|row| &row.repo == repo)
                .count(),
            count
        );
    }
    assert_eq!(evidence.status, LinkedStatus::Partial);
    assert!(evidence.truncated);
}

#[test]
fn providers_context_linked_cancels_during_discovery() {
    use std::cell::Cell;
    let s = Sandbox::new();
    let cwd = s.checkout();
    let mut review = input(&cwd, "", "", &["api.ts"]);
    // One changed row: cancellation must be checked during token scanning,
    // not just before discovery or during hunk reconstruction.
    review
        .hunks
        .push(hunk("api.ts", &format!("+{}", "x++;".repeat(20_000)), 1));
    let polls = Cell::new(0);
    let cancel = || {
        polls.set(polls.get() + 1);
        polls.get() >= 16
    };
    let env = env(&s);
    let git = Git::new(&env).with_executable("/usr/bin/git");
    let err = run_linked_stage(
        &review,
        &[cwd.display().to_string()],
        LinkedOptions {
            git: &git,
            rg: std::ffi::OsStr::new("unused-search"),
            env: &env,
            search_timeout: LINKED_TIMEOUT,
            cancelled: Some(&cancel),
        },
    )
    .unwrap_err();
    assert_eq!(err.kind(), io::ErrorKind::Interrupted);
    assert_eq!(polls.get(), 16);
}

#[test]
fn providers_context_mcp_reaps_all_exchanges() {
    for (mode, body) in [
        (
            "success",
            "printf '%s\\n' '{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{}}'",
        ),
        (
            "init-error",
            "printf '%s\\n' '{\"jsonrpc\":\"2.0\",\"id\":1,\"error\":{}}'",
        ),
        ("malformed", "printf '%s\\n' '{invalid'"),
        ("oversized", "printf 'Content-Length: 999999\\r\\n\\r\\n'"),
        ("timeout", ""),
        ("cancel", "IFS= read -r header; : > ready"),
        ("transport", "exit 7"),
    ] {
        let s = Sandbox::new();
        let script = s.fake("mcp", &format!("{body}\nexec /bin/sleep 60"));
        // The parent knows the PID even if the deadline expires before the shell runs.
        let mut spawned_pid = None;
        let ready = s.checkout().join("ready");
        let cancel = || mode == "cancel" && ready.is_file();
        let timeout = if mode == "timeout" {
            Duration::from_millis(750)
        } else {
            Duration::from_secs(10)
        };
        let start = Instant::now();
        let result = McpSession::start_observing_spawn(
            &mut s.command(script),
            timeout,
            1024,
            Some(&cancel),
            |pid| spawned_pid = Some(pid),
        );
        let pid = spawned_pid.unwrap_or_else(|| match &result {
            Err(error) => panic!("{mode}: MCP child did not spawn: {error}"),
            Ok(_) => panic!("{mode}: MCP spawn observer was not called"),
        });
        match (mode, result) {
            ("success", Ok(_))
            | ("init-error", Err(McpError::Tool))
            | ("malformed", Err(McpError::Malformed))
            | ("oversized", Err(McpError::Overflow)) => (),
            ("timeout", Err(McpError::Transport(error))) => {
                assert_eq!(error.kind(), io::ErrorKind::TimedOut);
            }
            ("cancel", Err(McpError::Transport(error))) => {
                assert_eq!(error.kind(), io::ErrorKind::Interrupted);
            }
            ("transport", Err(McpError::Transport(error))) => {
                // Either stdout EOF or the broken write may be observed first.
                assert!(
                    matches!(
                        error.kind(),
                        io::ErrorKind::UnexpectedEof | io::ErrorKind::BrokenPipe
                    ),
                    "{error}"
                );
            }
            (_, Ok(_)) => panic!("{mode}: unexpected MCP success"),
            (_, Err(error)) => panic!("{mode}: unexpected MCP error: {error}"),
        }
        let elapsed = start.elapsed();
        if mode == "timeout" {
            assert!(elapsed >= timeout, "MCP timed out early after {elapsed:?}");
            assert!(
                elapsed < Duration::from_secs(30),
                "MCP timeout and child cleanup exceeded the 30 s hang guard: {elapsed:?}"
            );
        } else {
            assert!(elapsed < timeout, "{mode} waited for the deadline");
        }
        assert_pid_reaped(pid);
    }
}
