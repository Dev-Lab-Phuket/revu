use revu_core::{
    config::{parse_config, resolve_repo_runtime_config},
    model_overrides::*,
    profile::*,
    types::{CorrectnessModel, DiffHunk, ModelStage, ModelStats, ProfileSource, RiskReport},
};
use serde_json::{Value, json};
use std::{collections::HashSet, path::Path};

fn config(text: &str) -> revu_core::config::Config {
    parse_config(text, None, Path::new("/fixture")).unwrap()
}
fn risk(status: &str, fan_in: i64, flows: usize) -> RiskReport {
    serde_json::from_value(json!({"status":status,"summary":"fixture","entries":[{"priority":"high","file":"a.ts","symbol":"x","fan_in":fan_in,"has_test":"unknown","flows":vec!["flow"; flows]}]})).unwrap()
}
fn hunk(file: &str, lines: usize) -> DiffHunk {
    DiffHunk {
        file: file.into(),
        text: format!(
            "@@ hunk\r\n context\n{}",
            "+added\r\n-deleted\n".repeat(lines / 2)
        ) + if lines % 2 == 1 { "+last\n" } else { "" },
        new_start: 1,
        new_lines: 1,
        added_lines: vec![],
    }
}

#[test]
fn core_profile_default_builtins_and_strength_order_match_typescript() {
    let config = config("");
    let fixture: Vec<Value> =
        serde_json::from_str(include_str!("fixtures/core_behavior/profiles.json")).unwrap();
    for expected in fixture {
        let mut input = ResolveProfileInput::new(&config);
        input.cli_profile = expected["name"].as_str();
        assert_eq!(json!(resolve_profile(input).unwrap()), expected);
    }
    let strengths = [
        ("triage", 0),
        ("quick", 1),
        ("standard", 2),
        ("scan", 2),
        ("deep", 3),
    ];
    for (a, rank_a) in strengths {
        for (b, rank_b) in strengths {
            assert_eq!(is_stronger_profile(Some(a), Some(b)), rank_a > rank_b);
        }
    }
    assert!(!is_stronger_profile(Some("deep"), Some("custom")));
    assert!(!is_stronger_profile(None, Some("triage")));
}

#[test]
fn core_profile_risk_security_escalation_and_size_boundaries() {
    let config = config("");
    let repo = json!({"security_paths":["apps\\admin\\**"]});
    let hits = [
        "./apps/admin/.secret.ts".into(),
        "apps/admin/nested/path.ts".into(),
    ];
    let misses = [
        "apps/administrator/a.ts".into(),
        "x/apps/admin/a.ts".into(),
        "./apps/admin/../a.ts".into(),
    ];
    let partial = risk("partial", 20, 4);
    let unavailable = risk("unavailable", 20, 4);
    let unknown = risk("ok", -1, 2);
    let flow_risk = risk("ok", -1, 3);
    let fan_risk = risk("ok", 5, 0);
    let mut input = ResolveProfileInput::new(&config);
    input.automatic = true;
    input.ladder = true;
    input.repo = Some(&repo);
    input.provider = Some("git");
    for report in [&partial, &unavailable, &unknown] {
        input.risk = Some(report);
        input.security_files = &misses;
        let selected = resolve_profile(ResolveProfileInput { ..input }).unwrap();
        assert_eq!(selected.name, "quick");
        assert_eq!(selected.source, ProfileSource::Poll);
        let reason = if std::ptr::eq(report, &partial) {
            "escalation: not eligible (risk partial, provider git)"
        } else if std::ptr::eq(report, &unavailable) {
            "escalation: not eligible (risk unavailable, provider git)"
        } else {
            "automatic default: quick"
        };
        assert_eq!(selected.reason, reason);
    }
    input.risk = Some(&fan_risk);
    let files = (0..21).map(|i| format!("src/{i}.ts")).collect::<Vec<_>>();
    for (file_count, lines, oversized) in [
        (19, 1499, false),
        (20, 1500, false),
        (21, 1500, true),
        (20, 1501, true),
    ] {
        let hunks = [hunk("src/0.ts", lines)];
        let scope = ReviewScope {
            changed_files: &files[..file_count],
            hunks: &hunks,
        };
        assert_eq!(
            review_input_size(scope),
            ReviewInputSize {
                files: file_count,
                diff_lines: lines
            }
        );
        let risk = resolve_profile(ResolveProfileInput {
            input: Some(scope),
            ladder: false,
            ..input
        })
        .unwrap();
        assert_eq!(risk.name, if oversized { "quick" } else { "deep" });
        assert_eq!(
            risk.reason,
            if oversized {
                format!("deep skipped: diff too large ({file_count} files / {lines} lines)")
            } else {
                "escalated by risk: 1 entry with fan_in >= 5".into()
            }
        );
        let security = resolve_profile(ResolveProfileInput {
            input: Some(scope),
            security_files: &hits,
            ..input
        })
        .unwrap();
        assert_eq!(security.name, if oversized { "standard" } else { "deep" });
        assert_eq!(security.source, ProfileSource::Security);
        assert_eq!(
            security.reason,
            if oversized {
                format!(
                    "security deep skipped: diff too large ({file_count} files / {lines} lines)"
                )
            } else {
                "security path: apps\\admin\\** (2 files)".into()
            }
        );
    }
    let alternate = resolve_profile(ResolveProfileInput {
        risk: Some(&flow_risk),
        ..input
    })
    .unwrap();
    assert_eq!(alternate.name, "standard");
    assert_eq!(
        alternate.reason,
        "escalated by risk: 1 entry with >= 3 flows"
    );
    let cli = resolve_profile(ResolveProfileInput {
        cli_profile: Some("triage"),
        security_files: &hits,
        ..input
    })
    .unwrap();
    assert_eq!(cli.name, "triage");
    assert_eq!(cli.source, ProfileSource::Cli);
}

#[test]
fn core_profile_security_posix_classes_escalate_only_on_matches() {
    let config =
        config("[[repos]]\npath='.'\nprofile='quick'\nsecurity_paths=['src/[[:digit:]].ts']");
    for (file, name, source) in [
        ("src/1.ts", "deep", ProfileSource::Security),
        ("src/a.ts", "quick", ProfileSource::Repo),
        ("src/١.ts", "quick", ProfileSource::Repo),
    ] {
        let files = [file.into()];
        let hunks = [hunk(file, 2)];
        let selected = resolve_profile(ResolveProfileInput {
            repo: Some(&config["repos"][0]),
            security_files: &files,
            input: Some(ReviewScope {
                changed_files: &files,
                hunks: &hunks,
            }),
            ..ResolveProfileInput::new(&config)
        })
        .unwrap();
        assert_eq!(selected.name, name, "{file}");
        assert_eq!(selected.source, source, "{file}");
    }

    let files = ["src/1.ts", "src/a.ts", "src/z.ts", "src/١.ts", "src//.ts"].map(String::from);
    for (pattern, expected) in [
        ("src/[a[:digit:]].ts", &["src/1.ts", "src/a.ts"][..]),
        (
            "src/[[:lower:][:digit:]].ts",
            &["src/1.ts", "src/a.ts", "src/z.ts"],
        ),
        (
            "src/[^[:digit:]].ts",
            &["src/a.ts", "src/z.ts", "src/١.ts", "src//.ts"],
        ),
        ("src/[[:digit:].ts", &[]),
        ("src/[[:unknown:]].ts", &[]),
    ] {
        assert_eq!(
            matching_security_paths(&[pattern], &files),
            expected.iter().copied().collect(),
            "{pattern}"
        );
    }
}

#[test]
fn core_profile_saved_profiles_and_diagnostics() {
    let saved = config(
        "[review]\nprofile='quick'\nmax_tool_reads=0\nsamples={maintainability=3}\nreviewers=['maintainability']\n[review.max_turns]\nmaintainability=17\n[profiles.custom]\nsamples=2\n[[repos]]\npath='.'\nprofile='custom'",
    );
    let selection = resolve_profile(ResolveProfileInput {
        automatic: true,
        ..ResolveProfileInput::new(&saved)
    })
    .unwrap();
    assert_eq!(selection.name, "quick");
    assert_eq!(selection.source, ProfileSource::Global);
    assert_eq!(selection.samples.maintainability, Some(3));
    assert_eq!(selection.max_tool_reads, 0);
    assert_eq!(selection.max_tool_reads_explicit, Some(true));
    let repo = resolve_profile(ResolveProfileInput {
        repo: Some(&saved["repos"][0]),
        explicit_review_overrides: Some(&[]),
        ..ResolveProfileInput::new(&saved)
    })
    .unwrap();
    assert_eq!(repo.name, "custom");
    assert_eq!(repo.source, ProfileSource::Repo);
    assert_eq!(repo.samples.correctness, 2);
    assert_eq!(repo.samples_explicit, Some(true));
    for (contents, field) in [
        ("[review]\nprofile='missing'", "review.profile"),
        ("[[repos]]\npath='.'\nprofile='missing'", "repos[0].profile"),
    ] {
        assert!(
            parse_config(contents, None, Path::new("/fixture"))
                .unwrap_err()
                .to_string()
                .contains(field)
        );
    }
    let root = tempfile::tempdir().unwrap();
    std::fs::write(
        root.path().join(".revu.yaml"),
        "revu:\n  profile: missing\n",
    )
    .unwrap();
    std::fs::write(
        root.path().join(".coderabbit.yaml"),
        "revu:\n  profile: deep\n",
    )
    .unwrap();
    let message = resolve_repo_runtime_config(&saved, None, root.path())
        .unwrap_err()
        .to_string();
    assert!(message.contains("unknown profile \"missing\""));
    assert!(message.ends_with("/.revu.yaml"));
}

#[test]
fn core_profile_source_sampling_counts_distinct_scoped_files_and_lines() {
    let config = config("");
    let mut profile = resolve_profile(ResolveProfileInput::new(&config)).unwrap();
    profile.chunk_max_files = 2;
    profile.chunk_max_lines = 5;
    let files = ["a.ts", "b.ts", "c.ts", "a.ts", "docs.md"].map(String::from);
    let classify = |f: &str| f.ends_with(".ts");
    let scoped = HashSet::from(["a.ts".into(), "b.ts".into(), "docs.md".into()]);
    for (lines, exceeds) in [(4, false), (5, false), (6, true)] {
        let hunks = [
            hunk("a.ts", lines - 1),
            hunk("b.ts", 1),
            hunk("c.ts", 100),
            hunk("docs.md", 100),
        ];
        let input = ReviewScope {
            changed_files: &files,
            hunks: &hunks,
        };
        assert_eq!(
            exceeds_source_sample_threshold(input, classify, &profile, Some(&scoped)),
            exceeds
        );
        assert!(exceeds_source_sample_threshold(
            ReviewScope {
                hunks: &[],
                ..input
            },
            classify,
            &profile,
            None
        ));
    }
    assert_eq!(
        matching_security_paths(
            &["src/{auth,billing}/**", "foo/*/end.ts", "foo/!(test).ts"],
            &[
                "src/auth/.token".into(),
                "src/billing/a.ts".into(),
                "src/billings/a.ts".into(),
                "foo/a/end.ts".into(),
                "foo/a/b/end.ts".into(),
                "foo/test.ts".into(),
                "foo/real.ts".into(),
            ]
        ),
        HashSet::from([
            "src/auth/.token",
            "src/billing/a.ts",
            "foo/a/end.ts",
            "foo/real.ts"
        ])
    );
}

#[test]
fn core_model_validation_and_fallbacks() {
    use ModelStage::*;
    for (input, error) in [
        (
            "correctness=route/base,broken",
            "invalid model override: broken",
        ),
        ("unknown=route/r", "unknown model stage: unknown"),
        ("fixer=route/r", "unknown model stage: fixer"),
        ("constructor=route/r", "duplicate model stage: constructor"),
        (
            "correctness=route/base, correctness=route/x",
            "duplicate model stage: correctness",
        ),
        ("ask=route//x", "invalid model: route//x"),
        ("ask=route/-x", "invalid model: route/-x"),
        ("ask=route/", "invalid model: route/"),
        ("ask=", "invalid model: "),
        ("ask=ro\u{7f}ute/x", "invalid model: ro\u{7f}ute/x"),
        ("ask=route/x\ny", "invalid model: route/x\ny"),
    ] {
        assert_eq!(parse_model_overrides(input).unwrap_err().to_string(), error);
    }
    assert!(validate_model_route(&format!("r/{}", "🦀".repeat(59))).is_ok());
    assert!(validate_model_route(&format!("r/{}x", "🦀".repeat(59))).is_err());
    assert!(validate_model_route("r/\u{80}").is_ok());
    let no_overrides = parse_model_overrides("\u{feff}, , ").unwrap();
    assert!(no_overrides.is_empty());
    let saved = config(
        "[models]\ncorrectness='r/c'\ncorrectness_tests='r/t'\nguidelines='r/g'\nverifier='r/v'\nfixer='r/f'",
    );
    let override_verifier = parse_model_overrides(",verifier=r/v2,,").unwrap();
    let model = resolve_effective_models(&saved, &override_verifier).unwrap();
    assert_eq!(model[&Ask], "r/v");
    assert_eq!(model[&Verifier], "r/v2");
    assert_eq!(model[&Fixer], "r/f");
    let fixer_override = [(Fixer, "r/other".into())].into();
    assert_eq!(
        resolve_effective_models(&saved, &fixer_override)
            .unwrap_err()
            .to_string(),
        "unknown model stage: fixer"
    );
    assert_eq!(
        model_for_reviewer(
            Correctness,
            &model,
            Some(CorrectnessModel::CorrectnessTests),
            &no_overrides
        ),
        Some("r/t")
    );
    assert_eq!(
        model_for_reviewer(Maintainability, &model, None, &no_overrides),
        Some("r/g")
    );
    let overrides = parse_model_overrides(
        "ask=r/a, correctness=r/c2, maintainability=r/m, correctness_tests=r/t2",
    )
    .unwrap();
    let model = resolve_effective_models(&saved, &overrides).unwrap();
    assert_eq!(model[&Ask], "r/a");
    assert_eq!(
        model_for_reviewer(
            Correctness,
            &model,
            Some(CorrectnessModel::CorrectnessTests),
            &overrides
        ),
        Some("r/c2")
    );
    assert_eq!(
        model_for_reviewer(Maintainability, &model, None, &overrides),
        Some("r/m")
    );
    let saved: ModelStats = [
        (Ask, "r/configured".into()),
        (Verifier, "r/verifier".into()),
    ]
    .into();
    assert_eq!(
        resolve_models(&saved, &override_verifier).unwrap()[&Ask],
        "r/configured"
    );
}
