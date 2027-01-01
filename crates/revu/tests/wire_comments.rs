//! Offline reference fixtures for the Rust output renderers.
mod wire_fixtures;

use chrono::{DateTime, Utc};
use revu_core::{
    cost::{ModelPrice, Prices, StageCostInput},
    runner::RunUsage,
    test_support::TestContext,
    types::{
        EffectiveProfile, Finding, FindingSource, ReviewInput, Severity, StaticCheckStat,
        StaticStatus, Verdict,
    },
};
use revu_engine::output::{
    approval::{ApprovalMode, ApprovalRunStatus, decide_approval, format_approval},
    documentation::{
        DocumentationCitation, DocumentationEvidence, DocumentationLink, DocumentationOutput,
    },
    fix_prompt::{FixPromptInput, FixPromptOutcome, render_fix_prompt},
    github::{
        CommentSide, GITHUB_COMMENT_BODY_LIMIT, InlineReviewComment, build_github_review_plan,
        build_revision_bound_review_plan, inline_body, is_revu_marker_body,
        normalize_inline_comment_body, strip_agent_prompt,
    },
    question::{AskCitation, AskResult, render_question_answer},
    report::{ReportOptions, render_report, render_terminal, write_markdown_report},
    review_body::{ReviewBodyContext, ReviewBodyInput, render_review_body},
    suggestion::{
        SuggestionHunk, SuggestionRejection, render_suggestion, strip_suggestion_section,
        validate_suggestion,
    },
    suggestion_source::{
        PrepareSuggestionsInput, prepare_inline_suggestions, read_suggestion_source,
    },
    summary::{
        FooterOptions, PrSummaryInput, ProfileOptions, StaticContext, WalkthroughRow,
        render_pr_summary, render_walkthrough_table, replace_ci_sections,
    },
};
use serde::Deserialize;
use serde_json::json;
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    path::Path,
};
use wire_fixtures::{compare, fixture};

#[test]
fn wire_comments_fixture_covers_distinct_unicode_lengths() -> anyhow::Result<()> {
    use revu_engine::output::{github::truncate_github_comment_body, question::question_text};

    let lengths: serde_json::Value = serde_json::from_slice(&fixture("comments/lengths.json"))?;
    assert_eq!(lengths["question"], question_text("é🦊x <&@>", 2));
    let input = format!("{}é", "🦊".repeat(15_000));
    let truncated = truncate_github_comment_body(&input, "…");
    assert_eq!(lengths["comment_bytes"], truncated.len());
    assert_eq!(
        lengths["comment_code_units"],
        truncated.encode_utf16().count()
    );
    assert_eq!(lengths["comment_code_points"], truncated.chars().count());
    let tail = lengths["comment_tail"]
        .as_str()
        .filter(|tail| !tail.is_empty())
        .ok_or_else(|| anyhow::anyhow!("missing comment_tail in lengths fixture"))?;
    assert!(truncated.ends_with(tail), "expected comment tail {tail:?}");
    Ok(())
}

const HEAD: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const MARKER: &str = "<!-- revu:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa -->";
fn finding() -> Finding {
    serde_json::from_value(json!({"id":"f","source":"correctness","kind":"bug","severity":"high","file":"src/a.rs","line":2,"end_line":3,"title":"A < B","body":"Use the existing block.","suggestion_base":"old\nother","suggestion":"new","confidence":0.8,"fingerprint":HEAD,"custom_agent_name":"Check & Review","verdict":"real"})).unwrap()
}
fn input() -> ReviewInput {
    serde_json::from_value(json!({"repo":"a/b","cwd":".","mode":"staged","base_sha":"a.b","head_sha":"c#d","hunks":[],"changed_files":["src/a.rs"]})).unwrap()
}
fn now() -> DateTime<Utc> {
    "2025-02-03T04:05:06.789Z".parse().unwrap()
}

// CRC32 of exact UTF-8 bytes captured with the TypeScript renderer (Bun.hash.crc32).
fn reference_bytes(s: &str, expected: u32) {
    let mut crc = !0u32;
    for b in s.bytes() {
        crc ^= u32::from(b);
        for _ in 0..8 {
            crc = (crc >> 1) ^ (0xedb8_8320u32 & 0u32.wrapping_sub(crc & 1));
        }
    }
    assert_eq!(!crc, expected, "{s}");
}

#[test]
fn wire_comments_matches_typescript_report_summary_and_review_bytes() {
    #[derive(Deserialize)]
    struct SuggestionInput {
        finding: Finding,
        source: String,
        head: String,
    }
    let SuggestionInput {
        finding: patch,
        source,
        head,
    } = serde_json::from_slice(&fixture("comments/suggestion-input.json")).unwrap();
    let ctx = TestContext::new().unwrap();
    let repo = &ctx.repo;
    fs::create_dir(repo.join("src")).unwrap();
    fs::write(repo.join(&patch.file), source).unwrap();
    let hunks = BTreeMap::from([(
        patch.file.clone(),
        vec![SuggestionHunk { start: 2, end: 2 }],
    )]);
    let added = BTreeMap::from([(patch.file.clone(), BTreeSet::from([2]))]);
    let blobs = BTreeMap::from([(
        patch.file.clone(),
        "99bdfaa62303a56b1b06f0450ec0ea3c26a1d667".into(),
    )]);
    let inline = [patch.clone()];
    let suggestions = PrepareSuggestionsInput {
        cwd: repo,
        head_sha: &head,
        current_head_sha: &head,
        inline: &inline,
        full_hunks: &hunks,
        added_lines: &added,
        head_blobs: Some(&blobs),
    };
    let (plan, diagnostic) = build_revision_bound_review_plan(&suggestions, &[]).unwrap();
    assert_eq!(diagnostic, None);
    compare(
        "comments/inline.json",
        &serde_json::to_vec(&plan.comments).unwrap(),
    );
    let (stale, diagnostic) = build_revision_bound_review_plan(
        &PrepareSuggestionsInput {
            current_head_sha: "moved",
            ..suggestions
        },
        &[],
    )
    .unwrap();
    assert_eq!(
        diagnostic.as_deref(),
        Some("Inline suggestions: stale_head=1.")
    );
    assert!(!stale.comments[0].body.contains("```suggestion"));

    let original = Finding {
        suggestion: None,
        suggestion_base: None,
        ..patch
    };
    compare(
        "comments/review-body.md",
        render_review_body(&ReviewBodyInput {
            repo: "fixture/cafe",
            number: 7,
            commit_id: &head,
            context: None,
            comments: &plan.comments,
            findings: std::slice::from_ref(&original),
        })
        .as_bytes(),
    );
    let nitpicks = [Finding {
        id: "nit-1".into(),
        severity: Severity::Low,
        title: "Nit | <tag> @someone".into(),
        ..original.clone()
    }];
    let findings = [original, nitpicks[0].clone()];
    let walkthrough = ["z.ts", "ä.ts", "A.ts", "a.ts"].map(|path| WalkthroughRow {
        path: path.into(),
        change: "edit".into(),
        reason: "Café".into(),
    });
    let approval = decide_approval(
        Some(ApprovalMode::Shadow),
        ApprovalRunStatus::Completed,
        &findings[..1],
    );
    compare(
        "comments/summary.md",
        render_pr_summary(&PrSummaryInput {
            findings: &findings,
            inline: &findings[..1],
            nitpicks: &nitpicks,
            walkthrough: &walkthrough,
            approval: approval.as_ref(),
            ..Default::default()
        })
        .as_bytes(),
    );

    let input: ReviewInput = serde_json::from_value(json!({
        "repo": "fixture/cafe", "cwd": repo, "mode": "branch", "base_sha": HEAD,
        "head_sha": head, "hunks": [], "changed_files": [findings[0].file],
    }))
    .unwrap();
    let profile: EffectiveProfile = serde_json::from_value(json!({
        "name":"standard", "source":"cli", "reason":"Café 🦊", "reviewers":["correctness"],
        "samples":{"correctness":1,"guidelines":0,"security":0}, "chunk_max_files":1,
        "chunk_max_lines":10, "max_tool_reads":0, "verifier_effort":"low",
        "correctness_model":"correctness", "verify":true, "max_parallel":1,
    }))
    .unwrap();
    let prices = Prices::from([(
        "known".into(),
        ModelPrice {
            input: 1.0,
            output: 1.0,
            ..Default::default()
        },
    )]);
    let usage = RunUsage {
        input: 2,
        cache_read: 1,
        output: 1,
        turns: 1,
        ..Default::default()
    };
    let options = ReportOptions {
        nitpicks: &nitpicks,
        walkthrough: &walkthrough,
        approval: approval.as_ref(),
        profile: ProfileOptions {
            profile: Some(&profile),
            prices: Some(&prices),
            prefix_cache_hits: Some(1),
            prefix_cache_measured: Some(3),
            stage_usage: &[StageCostInput {
                name: "verify",
                model: "known",
                usage: &usage,
                attempts: 1,
                usage_complete: None,
                cost_reported: None,
                attempt_costs: None,
            }],
            ..Default::default()
        },
        ..Default::default()
    };
    let report = write_markdown_report(repo, &input, &findings, None, &options, now()).unwrap();
    assert_eq!(
        report.path.file_name().unwrap(),
        "2025-02-03T04-05-06-789Z.md"
    );
    compare(
        "comments/2025-02-03T04-05-06-789Z.md",
        &fs::read(report.path).unwrap(),
    );
    compare(
        "comments/report-ignore.txt",
        &fs::read(repo.join(".revu/.gitignore")).unwrap(),
    );
}

#[test]
fn wire_comments_report_and_terminal() {
    let context = TestContext::new().unwrap();
    let repo = context.root();
    let input = input();
    let findings = [finding()];
    let options = ReportOptions::default();
    let expected = "# revu staged report\n\nBase: a\\.b\nHead: c\\#d\n\n## high — src/a\\.rs:2 — A \\< B\n\nUse the existing block.\n\nConfidence: 0.8\n\n```suggestion\nnew\n```\n<sub>Custom agent: Check &amp; Review</sub>\n\n";
    assert_eq!(render_report(&input, &findings, &options), expected);
    assert_eq!(
        render_report(&input, &[], &options),
        "# revu staged report\n\nBase: a\\.b\nHead: c\\#d\n\nNo findings.\n"
    );
    let shown = Path::new(".revu/reports/x.md");
    assert_eq!(
        render_terminal(&[], shown, &options),
        "No findings.\nReport: .revu/reports/x.md"
    );
    use revu_core::cost::{AccountingTotals, CostComponents, CostTotal, UsageCostTotals};
    for estimate in [None, Some(0.25)] {
        let cost = CostTotal {
            cost_usd: 0.5,
            cost_complete: false,
            cost_estimated_usd: estimate,
        };
        let accounting = UsageCostTotals {
            totals: AccountingTotals {
                cost,
                cost_components: Some(CostComponents {
                    subscription: Some(cost),
                    ..Default::default()
                }),
                ..Default::default()
            },
            ..Default::default()
        };
        let options = ReportOptions {
            profile: ProfileOptions {
                accounting: Some(&accounting),
                ..Default::default()
            },
            ..Default::default()
        };
        assert_eq!(
            render_terminal(&[], shown, &options),
            if estimate.is_some() {
                "No findings.\nCost: ≥ $0.50 + ~$0.25 estimated (subscription notional ≥ $0.50)\nReport: .revu/reports/x.md"
            } else {
                "No findings.\nReport: .revu/reports/x.md"
            }
        );
    }
    assert_eq!(
        render_terminal(
            &findings,
            shown,
            &ReportOptions {
                nitpicks: &findings,
                ..Default::default()
            }
        ),
        "Nitpicks:\nhigh     src/a.rs:2 A  B\nReport: .revu/reports/x.md"
    );
    fs::create_dir(repo.join(".revu")).unwrap();
    fs::write(repo.join(".revu/.gitignore"), "foo\r\n\r\nbar\n \n").unwrap();
    for extra in [None, Some(""), Some("## Extra\n α")] {
        let report =
            write_markdown_report(repo, &input, &findings, extra, &options, now()).unwrap();
        assert_eq!(
            report.path,
            repo.join(".revu/reports/2025-02-03T04-05-06-789Z.md")
        );
        let text = extra
            .filter(|s| !s.is_empty())
            .map_or_else(|| expected.into(), |s| format!("{expected}\n{s}\n"));
        assert_eq!(report.text, text);
        assert_eq!(fs::read_to_string(report.path).unwrap(), text);
        assert_eq!(
            fs::read_to_string(repo.join(".revu/.gitignore")).unwrap(),
            "foo\nbar\n \nreports/\n"
        );
    }
}

#[test]
fn wire_comments_report_write_errors_do_not_return_a_path() {
    let scratch = TestContext::new().unwrap();
    for blocked in [
        ".revu",
        ".revu/reports",
        ".revu/.gitignore",
        ".revu/reports/2025-02-03T04-05-06-789Z.md",
    ] {
        let repo = scratch.root().join(blocked.replace('/', "-"));
        fs::create_dir(&repo).unwrap();
        let path = repo.join(blocked);
        if matches!(blocked, ".revu" | ".revu/reports") {
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, "not a directory").unwrap();
        } else {
            fs::create_dir_all(path).unwrap();
        }
        assert!(
            write_markdown_report(&repo, &input(), &[], None, &ReportOptions::default(), now())
                .is_err()
        );
        assert!(
            !repo
                .join(".revu/reports/2025-02-03T04-05-06-789Z.md")
                .is_file()
        );
    }
}

#[test]
fn wire_comments_report_rejects_symlinks_at_every_output_component() {
    use std::os::unix::fs::symlink;

    let scratch = TestContext::new().unwrap();
    let report = "2025-02-03T04-05-06-789Z.md";
    for (i, blocked) in [".revu", ".revu/reports", ".revu/.gitignore", report]
        .into_iter()
        .enumerate()
    {
        let repo = scratch.root().join(format!("checkout-{i}"));
        let outside = scratch.root().join(format!("outside-{i}"));
        fs::create_dir_all(outside.join("reports")).unwrap();
        fs::write(outside.join(".gitignore"), "keep ignore\n").unwrap();
        fs::write(outside.join("reports").join(report), "keep report\n").unwrap();

        let link = if blocked == report {
            repo.join(".revu/reports").join(report)
        } else {
            repo.join(blocked)
        };
        let target = match blocked {
            ".revu" => outside.clone(),
            ".revu/reports" => outside.join("reports"),
            ".revu/.gitignore" => outside.join(".gitignore"),
            _ => outside.join("reports").join(report),
        };
        fs::create_dir_all(link.parent().unwrap()).unwrap();
        symlink(&target, &link).unwrap();
        assert!(
            write_markdown_report(&repo, &input(), &[], None, &ReportOptions::default(), now())
                .is_err(),
            "accepted symlink at {blocked}"
        );
        assert_eq!(fs::read_link(&link).unwrap(), target);
        assert_eq!(
            fs::read_to_string(outside.join(".gitignore")).unwrap(),
            "keep ignore\n"
        );
        assert_eq!(
            fs::read_to_string(outside.join("reports").join(report)).unwrap(),
            "keep report\n"
        );
    }
}

#[test]
fn wire_comments_markdown_footer_encodes_link_parentheses() {
    let footer = FooterOptions {
        enabled: true,
        url: "https://example.com/a)b(c\\d".into(),
        ..Default::default()
    };
    let report = render_report(
        &input(),
        &[],
        &ReportOptions {
            footer: Some(&footer),
            ..Default::default()
        },
    );
    assert!(report.contains("Reviewed by [revu](https://example.com/a%29b%28c%5Cd) · revu"));
}

#[test]
fn wire_comments_permission_denials() {
    use std::os::unix::fs::PermissionsExt;

    let scratch = TestContext::new().unwrap();
    let repo = &scratch.repo;
    let revu = repo.join(".revu");
    fs::create_dir(&revu).unwrap();
    let denied = fs::Permissions::from_mode(0o500);
    fs::set_permissions(&revu, denied).unwrap();
    // Privileged environments can bypass filesystem mode bits.
    if fs::create_dir(revu.join("permission-probe")).is_ok() {
        fs::set_permissions(&revu, fs::Permissions::from_mode(0o700)).unwrap();
        return;
    }
    let write =
        || write_markdown_report(repo, &input(), &[], None, &ReportOptions::default(), now());
    let err = write().unwrap_err();
    fs::set_permissions(&revu, fs::Permissions::from_mode(0o700)).unwrap();
    assert_eq!(err.kind(), std::io::ErrorKind::PermissionDenied);
    let path = revu.join("reports/2025-02-03T04-05-06-789Z.md");
    let ignore = revu.join(".gitignore");
    fs::write(&ignore, "keep\n").unwrap();
    fs::set_permissions(&ignore, fs::Permissions::from_mode(0o400)).unwrap();
    assert_eq!(
        write().unwrap_err().kind(),
        std::io::ErrorKind::PermissionDenied
    );
    assert!(!path.exists());
    assert_eq!(fs::read_to_string(&ignore).unwrap(), "keep\n");
    fs::set_permissions(&ignore, fs::Permissions::from_mode(0o600)).unwrap();
    fs::write(&path, "previous bytes").unwrap();
    fs::set_permissions(&path, fs::Permissions::from_mode(0o400)).unwrap();
    assert_eq!(
        write().unwrap_err().kind(),
        std::io::ErrorKind::PermissionDenied
    );
    assert_eq!(fs::read_to_string(&path).unwrap(), "previous bytes");
    fs::set_permissions(&path, fs::Permissions::from_mode(0o000)).unwrap();
    assert_eq!(
        read_suggestion_source(repo, ".revu/reports/2025-02-03T04-05-06-789Z.md", None),
        None
    );
}

#[test]
fn wire_comments_markers_generated_sections_and_bounds() {
    for m in ["<!-- revu:summary -->", "<!-- revu:ack -->"] {
        assert!(is_revu_marker_body(&format!("\r\n {m}\r\nbody\r\n")));
        assert!(!is_revu_marker_body(&format!("before\r\n{m}\r\n")));
    }
    assert!(is_revu_marker_body(&format!("body\r\n{MARKER}\r\n  \r\n")));
    for body in [
        format!("{MARKER}\nbody"),
        format!("> {MARKER}"),
        format!("body {MARKER}"),
    ] {
        assert!(!is_revu_marker_body(&body));
    }
    for empty in ["\0\u{7f}", " \t\r\n", "\u{feff}"] {
        assert_eq!(
            normalize_inline_comment_body(empty),
            "[revu: empty comment]"
        );
    }
    let f = finding();
    let inline = inline_body(&f, None).unwrap();
    reference_bytes(&inline, 2436864587);
    assert_eq!(
        strip_agent_prompt(&inline),
        format!("{}\n\n{MARKER}", f.body)
    );
    let legacy = format!(
        "authored\n\n<!-- revu-agent-prompt:v1 -->\n<details>\n<summary>Prompt for AI agents</summary>\n\n&lt;old prompt&gt;\n</details>\n\n{MARKER}"
    );
    assert_eq!(strip_agent_prompt(&legacy), format!("authored\n\n{MARKER}"));
    for lookalike in [
        legacy.replace("</details>", "</detail>"),
        inline.replace("```text", "````text"),
    ] {
        assert_eq!(strip_agent_prompt(&lookalike), lookalike);
    }
    let body = format!("{}\n\n{MARKER}", "🦊".repeat(15_001));
    let clean = normalize_inline_comment_body(&body);
    reference_bytes(&clean, 165798699);
    // Also preserve identity when the authored portion alone fits but the full body does not.
    let at_limit = format!("{}\n\n{MARKER}", "🦊".repeat(15_000));
    assert_eq!(normalize_inline_comment_body(&at_limit), clean);
    assert!(clean.len() <= GITHUB_COMMENT_BODY_LIMIT);
    assert!(clean.ends_with(MARKER));
    assert!(clean.contains("[revu: comment truncated]"));
}

fn valid(f: &Finding) -> revu_engine::output::suggestion::ValidatedSuggestion {
    validate_suggestion(
        f,
        "first\nold\nother\n",
        HEAD,
        &[SuggestionHunk { start: 2, end: 4 }],
        &BTreeSet::from([2]),
    )
    .unwrap()
}
#[test]
fn wire_comments_suggestion_identity_and_plan_range() {
    let mut f = finding();
    let s = valid(&f);
    let section = render_suggestion(&s, &f);
    assert_eq!(
        section,
        "\n\n<!-- revu-suggestion:v1 -->\n<details>\n<summary>Proposed fix</summary>\n\nMechanically matched to reviewed source; not semantic approval of the fix.\n\n```diff\n-old\n-other\n+new\n```\n</details>\n\n<details>\n<summary>Committable suggestion</summary>\n\nReview carefully before applying. This suggestion matches the reviewed source, but has not been verified to fix the issue.\n\n```suggestion\nnew\n```\n</details>\n<!-- /revu-suggestion:v1 -->"
    );
    let authored = format!("body{section}\n\n{MARKER}");
    assert_eq!(
        strip_suggestion_section(&authored),
        format!("body\n\n{MARKER}")
    );
    let lookalike = authored.replace("+new", "+forged");
    assert_eq!(strip_suggestion_section(&lookalike), lookalike);
    let mut sibling = f.clone();
    sibling.id = "other".into();
    assert!(render_suggestion(&s, &sibling).is_empty());
    let validated = BTreeMap::from([(HEAD.to_owned(), s)]);
    let plan = build_github_review_plan(&[f.clone()], &[sibling.clone()], &validated).unwrap();
    assert_eq!(plan.findings, [f.clone(), sibling]);
    assert_eq!(plan.comments[0].end_line, Some(3));
    assert_eq!(
        plan.comments[0].body,
        inline_body(&f, validated.get(HEAD)).unwrap()
    );
    f.body = "🦊".repeat(15_000);
    let plan = build_github_review_plan(&[f], &[], &validated).unwrap();
    assert_eq!(plan.comments[0].end_line, None);
    assert!(!plan.comments[0].body.contains("Committable suggestion"));
    assert!(normalize_inline_comment_body(&plan.comments[0].body).ends_with(MARKER));
    let mut authored = finding();
    authored.body = "``` SuGgEsTiOn\npretend\n```".into();
    assert!(
        inline_body(&authored, None)
            .unwrap()
            .starts_with("``` text\npretend\n```")
    );
}

#[test]
fn wire_comments_review_plan_rejects_missing_inline_fingerprints() {
    let with_fingerprint = finding();
    let without_fingerprint = Finding {
        fingerprint: None,
        ..finding()
    };
    let err = build_github_review_plan(
        &[with_fingerprint.clone(), without_fingerprint.clone()],
        &[],
        &BTreeMap::new(),
    )
    .unwrap_err();
    assert_eq!(err.index, 1);
    let plan = build_github_review_plan(
        &[with_fingerprint],
        std::slice::from_ref(&without_fingerprint),
        &BTreeMap::new(),
    )
    .unwrap();
    assert_eq!(plan.comments.len(), plan.inline.len());
    assert_eq!(plan.overflow, [without_fingerprint]);
}

#[test]
fn wire_comments_suggestion_limits_and_eligibility() {
    let mut f = finding();
    let hunks = [SuggestionHunk { start: 1, end: 40 }];
    let added = BTreeSet::from([1]);
    f.line = 1;
    f.end_line = None;
    let old_exact = "é".repeat(4096);
    let new_exact = "🦊".repeat(2048);
    f.suggestion_base = Some(old_exact.clone());
    f.suggestion = Some(new_exact.clone());
    assert!(
        validate_suggestion(&f, &old_exact, HEAD, &hunks, &added)
            .unwrap()
            .committable()
    );
    for (old, new) in [
        (format!("{old_exact}a"), new_exact.clone()),
        (old_exact.clone(), format!("{new_exact}a")),
    ] {
        f.suggestion_base = Some(old.clone());
        f.suggestion = Some(new);
        assert_eq!(
            validate_suggestion(&f, &old, HEAD, &hunks, &added).unwrap_err(),
            SuggestionRejection::Limit
        );
    }
    let old_lines = ["a"; 40].join("\n");
    let new_lines = ["b"; 40].join("\n");
    f.end_line = Some(40);
    f.suggestion_base = Some(old_lines.clone());
    f.suggestion = Some(new_lines.clone());
    assert!(
        validate_suggestion(&f, &old_lines, HEAD, &hunks, &added)
            .unwrap()
            .committable()
    );
    assert!(
        !validate_suggestion(&f, &old_lines, HEAD, &[hunks[0], hunks[0]], &added)
            .unwrap()
            .committable()
    );
    assert!(
        !validate_suggestion(&f, &old_lines, HEAD, &hunks, &BTreeSet::new())
            .unwrap()
            .committable()
    );
    for (old, new) in [
        (format!("{old_lines}\na"), new_lines.clone()),
        (old_lines.clone(), format!("{new_lines}\nb")),
    ] {
        f.suggestion_base = Some(old.clone());
        f.suggestion = Some(new);
        assert_eq!(
            validate_suggestion(&f, &old, HEAD, &hunks, &added).unwrap_err(),
            SuggestionRejection::Limit
        );
    }
    let f = finding();
    for excluded in [
        Finding {
            verdict: Verdict::Unsure,
            ..f.clone()
        },
        Finding {
            source: FindingSource::Static,
            ..f.clone()
        },
        Finding {
            source: FindingSource::Risk,
            ..f.clone()
        },
        Finding {
            rule_id: Some("docs:rule".into()),
            ..f.clone()
        },
    ] {
        assert_eq!(
            validate_suggestion(&excluded, "first\nold\nother", HEAD, &hunks, &added).unwrap_err(),
            SuggestionRejection::Ineligible
        );
    }
    for (case, source, expected) in [
        (
            Finding {
                line: 0,
                ..f.clone()
            },
            "first\nold\nother",
            SuggestionRejection::Range,
        ),
        (
            Finding {
                suggestion_base: None,
                ..f.clone()
            },
            "first\nold\nother",
            SuggestionRejection::Missing,
        ),
        (
            Finding {
                suggestion: Some("```".into()),
                ..f.clone()
            },
            "first\nold\nother",
            SuggestionRejection::Unsafe,
        ),
        (
            Finding {
                suggestion: f.suggestion_base.clone(),
                ..f.clone()
            },
            "first\nold\nother",
            SuggestionRejection::Noop,
        ),
        (f, "first\nwrong\nother", SuggestionRejection::Source),
    ] {
        assert_eq!(
            validate_suggestion(&case, source, HEAD, &hunks, &added).unwrap_err(),
            expected
        );
    }
}

#[test]
fn wire_comments_sticky_summary_and_whole_section_fallbacks() {
    let findings = [finding()];
    let input = PrSummaryInput {
        findings: &findings,
        nitpicks: &findings,
        inline_overflow: &findings,
        ..Default::default()
    };
    reference_bytes(&render_pr_summary(&input), 2598623200);
    let sorted = ["z.ts", "ä.ts", "A.ts", "a.ts"].map(|path| WalkthroughRow {
        path: path.into(),
        change: "edit".into(),
        reason: "Café".into(),
    });
    reference_bytes(&render_walkthrough_table(&sorted), 2373330504);
    let rows: Vec<_> = (0..100)
        .map(|_| WalkthroughRow {
            path: "🦊".repeat(120),
            change: "x".repeat(240),
            reason: "🦊".repeat(120),
        })
        .collect();
    assert_eq!(
        render_pr_summary(&PrSummaryInput {
            walkthrough: &rows,
            ..input
        }),
        render_pr_summary(&PrSummaryInput {
            findings: &findings,
            nitpicks: &findings,
            inline_overflow: &findings,
            ..Default::default()
        })
    );
    let mut doc = DocumentationOutput::empty(true);
    for i in 0..4 {
        doc.citations.push(DocumentationCitation {
            finding_id: "f".into(),
            candidate_id: format!("c{i}"),
            group_id: "group".into(),
            digest: "digest".into(),
            receipt_digest: "receipt".into(),
            claims: vec![DocumentationLink {
                claim_id: format!("q{i}"),
                evidence_id: format!("e{i}"),
            }],
        });
        doc.evidence.push(DocumentationEvidence {
            evidence_id: format!("e{i}"),
            source_id: "source".into(),
            library_id: "library".into(),
            version: "1".into(),
            excerpt: "🦊".repeat(5500),
            content_sha256: HEAD.into(),
            retrieved_at: "2025-02-03".into(),
        });
    }
    let summary = render_pr_summary(&PrSummaryInput {
        documentation: Some(&doc),
        inline: &findings,
        ..Default::default()
    });
    assert!(summary.len() <= GITHUB_COMMENT_BODY_LIMIT);
    reference_bytes(&summary, 3879907341);
    assert!(summary.contains("Summary limit: 2 evidence bundles omitted."));
    assert!(summary.contains("- f → e0, e1"));
    assert!(!summary.contains("Evidence e2"));
    let many = vec![
        Finding {
            title: "🦊".repeat(120),
            ..finding()
        };
        160
    ];
    let summary = render_pr_summary(&PrSummaryInput {
        findings: &many,
        inline_overflow: &many,
        ..Default::default()
    });
    assert!(summary.starts_with("<!-- revu:summary -->\n"));
    reference_bytes(&summary, 3497304170);
    assert!(summary.contains("Summary truncated to GitHub comment limit."));
    assert!(summary.ends_with("</details>\n"));
    assert!(summary.len() <= GITHUB_COMMENT_BODY_LIMIT);
    assert_eq!(
        render_pr_summary(&PrSummaryInput {
            findings: &many,
            inline_overflow: &many,
            documentation: Some(&doc),
            ..Default::default()
        }),
        summary
    );
    let notice = "Review rule files: 1 added, 2 changed, 3 deleted. Path filters, path instructions and their documents come from the merge base; changes to them take effect after merge.";
    let summary = render_pr_summary(&PrSummaryInput {
        findings: &many,
        inline_overflow: &many,
        rule_change_notice: Some(notice),
        ..Default::default()
    });
    assert!(summary.contains("Summary truncated to GitHub comment limit."));
    assert!(summary.contains(notice));
    assert!(summary.len() <= GITHUB_COMMENT_BODY_LIMIT);
}

#[test]
fn wire_comments_initial_ci_reasons_are_escaped_and_bounded() {
    use revu_core::types::StaticResult;
    use revu_engine::stages::r#static::project_static_checks;

    let detail = format!(
        "Partial coverage: <report>|\n{}not-rendered",
        "x".repeat(500)
    );
    let checks = project_static_checks(
        &[StaticResult {
            tool: "artifact".into(),
            status: StaticStatus::Failed,
            detail: Some(detail.clone()),
            findings: vec![],
            builtin: false,
        }],
        &["artifact"],
    );
    let body = render_pr_summary(&PrSummaryInput {
        static_tools: Some(&[StaticContext {
            tool: "artifact".into(),
            status: StaticStatus::Failed,
            detail: Some(detail),
            findings: vec![],
        }]),
        static_checks: &checks,
        ..Default::default()
    });
    let rows: Vec<_> = body
        .lines()
        .filter(|line| {
            line.starts_with("| artifact | failed | 0 | Partial coverage: &lt;report&gt;\\| ")
        })
        .collect();
    assert_eq!(rows.len(), 2);
    assert_eq!(rows[0], rows[1]);
    assert!(rows[0].ends_with("… |"));
    assert!(!body.contains("not-rendered"));
}

#[test]
fn wire_comments_static_sections_replace_insert_and_repeat() {
    let start = "<!-- revu:summary -->\n\nExisting";
    let header = "| Tool | Status | Findings | Detail |\n| --- | --- | ---: | --- |";
    let original = |title| {
        format!(
            "{start}\n\n### {title}\n\n{header}\n| Z | invalid | not a count | raw | detail\n| Keep | ok | 8 | untouched |\n\nFooter\n"
        )
    };
    let expected = |title| {
        format!(
            "{start}\n\n### {title}\n\n{header}\n| Z | ok | 1 | a\\|b |\n| Keep | ok | 8 | untouched |\n| a | failed | 0 |  |\n\nFooter\n"
        )
    };
    let checks = [
        StaticCheckStat {
            tool: "Z".into(),
            status: StaticStatus::Ok,
            detail: Some("a|b".into()),
            findings_n: 1,
        },
        StaticCheckStat {
            tool: "a".into(),
            status: StaticStatus::Failed,
            detail: None,
            findings_n: 0,
        },
    ];
    let tools = [
        StaticContext {
            tool: "Z".into(),
            status: StaticStatus::Ok,
            detail: Some("a|b".into()),
            findings: vec![
                Finding {
                    source: FindingSource::Static,
                    ..finding()
                },
                finding(),
            ],
        },
        StaticContext {
            tool: "a".into(),
            status: StaticStatus::Failed,
            detail: None,
            findings: vec![],
        },
    ];
    let ci = ["Z", "a"];
    for (title, tools, checks, golden) in [
        (
            "Static tools",
            &tools[..],
            &[][..],
            "comments/static-tools-refresh.md",
        ),
        (
            "Static checks",
            &[][..],
            &checks[..],
            "comments/static-checks-refresh.md",
        ),
    ] {
        let refreshed = replace_ci_sections(&original(title), &ci, tools, checks).unwrap();
        compare(golden, refreshed.as_bytes());
        assert_eq!(refreshed, expected(title));
        assert_eq!(
            replace_ci_sections(&refreshed, &ci, tools, checks),
            Some(refreshed.clone())
        );
        let stripped = replace_ci_sections(&refreshed, &ci, &[], &[]).unwrap();
        assert_eq!(
            stripped,
            format!(
                "{start}\n\n### {title}\n\n{header}\n| Keep | ok | 8 | untouched |\n\nFooter\n"
            )
        );
        let keep = "| Keep | ok | 8 | untouched |";
        let duplicate_non_ci =
            "| osv | ok | 8 | C:\\repo\\ |\n| osv | skipped | 0 | Builtin\\\\|detail |";
        assert_eq!(
            replace_ci_sections(
                &original(title).replace(keep, duplicate_non_ci),
                &ci,
                tools,
                checks,
            ),
            Some(expected(title).replace(keep, duplicate_non_ci))
        );
        assert_eq!(
            replace_ci_sections(&refreshed.replace(keep, duplicate_non_ci), &ci, &[], &[]),
            Some(stripped.replace(keep, duplicate_non_ci))
        );
    }
    let header_only = |title| format!("{start}\n\n### {title}\n\n{header}\n\nFooter\n");
    let empty_tools = header_only("Static tools");
    assert_eq!(
        replace_ci_sections(&empty_tools, &ci, &[], &[]).as_deref(),
        Some(empty_tools.as_str())
    );
    assert!(replace_ci_sections(&header_only("Static checks"), &ci, &[], &[]).is_none());
    for suffix in ["", "\n", "  \n\n\n"] {
        let original = format!("{start}{suffix}");
        let (content, trailing) = original.split_at(original.trim_end_matches('\n').len());
        let inserted = replace_ci_sections(&original, &ci, &tools, &checks).unwrap();
        assert!(inserted.contains(&format!(
            "\n\n### Static tools\n\n{header}\n| a | failed | 0 |  |\n| Z | ok | 1 | a\\|b |"
        )));
        assert!(inserted.contains("\n\n### Static checks\n"));
        assert_eq!(
            replace_ci_sections(&inserted, &ci, &[], &[]),
            Some(format!(
                "{content}\n\n### Static tools\n\n{header}\n\n### Static checks\n\n{header}{trailing}",
            )),
        );
    }
    let prefix = "🧪".repeat(48);
    let name = format!(r"{prefix}<\|>tail");
    let projected = format!(r"{prefix}<\|>");
    let escaped = format!(r"{prefix}&lt;\\|&gt;");
    let inserted = replace_ci_sections(
        start,
        &[&name],
        &[],
        &[StaticCheckStat {
            tool: projected,
            status: StaticStatus::Ok,
            detail: None,
            findings_n: 0,
        }],
    )
    .unwrap();
    assert!(inserted.contains(&format!("| {escaped} | ok |")));
    assert_eq!(
        replace_ci_sections(&inserted, &[&name], &[], &[]).as_deref(),
        Some(format!("{start}\n\n### Static checks\n\n{header}").as_str())
    );
    for malformed in [
        format!("{start}\n\n### Static tools\n\nwrong header\n"),
        format!("{}\n{}", original("Static tools"), original("Static tools")),
        original("Static tools").replace("| Keep | ok | 8 | untouched |", "not a table row"),
        original("Static checks").replace(
            "| Keep | ok | 8 | untouched |",
            "| Z | ok | 8 | duplicate |",
        ),
    ] {
        assert!(
            replace_ci_sections(&malformed, &ci, &[], &[]).is_none(),
            "{malformed}"
        );
    }
}

#[test]
fn wire_comments_fix_prompts_and_submitted_batch() {
    let f = finding();
    let findings = [f.clone()];
    let fix = FixPromptInput {
        repo: "a/b",
        base: "a",
        head: "b",
        findings: &findings,
        outcomes: None,
    };
    reference_bytes(&render_fix_prompt(&fix), 2534445029);
    let empty = "No review findings to fix. Re-run `revu staged` before committing.";
    assert_eq!(
        render_fix_prompt(&FixPromptInput {
            findings: &[],
            ..fix
        }),
        empty
    );
    let outcomes = BTreeMap::from([(f.id.clone(), FixPromptOutcome::Fixed)]);
    assert_eq!(
        render_fix_prompt(&FixPromptInput {
            outcomes: Some(&outcomes),
            ..fix
        }),
        empty
    );
    let hostile = [Finding {
        title: "Title\u{0001}".into(),
        body: "é".repeat(4097),
        ..f.clone()
    }];
    let prompt = render_fix_prompt(&FixPromptInput {
        findings: &hostile,
        ..fix
    });
    reference_bytes(&prompt, 2556317855);
    assert!(prompt.contains("Title[U+0001]\n[Title: control or malformed Unicode"));
    assert!(prompt.contains("[Body omitted: exceeds 8192 UTF-8 bytes;"));
    assert!(!prompt.contains("é"));
    let comment = InlineReviewComment {
        fingerprint: HEAD.into(),
        path: f.file.clone(),
        line: 2,
        end_line: None,
        side: CommentSide::Right,
        body: String::new(),
    };
    let comments = [comment.clone()];
    let review = ReviewBodyInput {
        repo: "a/b",
        number: 1,
        commit_id: "actual",
        context: None,
        comments: &comments,
        findings: &findings,
    };
    reference_bytes(&render_review_body(&review), 2001473320);
    let omitted = [
        InlineReviewComment {
            side: CommentSide::Left,
            ..comment.clone()
        },
        InlineReviewComment {
            path: "other".into(),
            ..comment.clone()
        },
        InlineReviewComment {
            end_line: Some(8),
            ..comment.clone()
        },
    ];
    let output = render_review_body(&ReviewBodyInput {
        comments: &omitted,
        ..review
    });
    assert!(output.contains("included 0 / omitted 3 of 3 inline comments"));
    assert!(output.contains("this does not mean there is nothing to fix"));
    let duplicate = [f.clone(), f.clone()];
    assert!(
        render_review_body(&ReviewBodyInput {
            findings: &duplicate,
            ..review
        })
        .contains("included 0 / omitted 1")
    );
    let c = ReviewBodyContext {
        base_sha: "base".into(),
        head_sha: "wrong".into(),
        profile: "@profile <!--".into(),
        scope: "full".into(),
        scope_reason: None,
        run_id: "run".into(),
        partial: true,
        skipped_reason: None,
    };
    let output = render_review_body(&ReviewBodyInput {
        repo: "a/@b",
        context: Some(&c),
        ..review
    });
    reference_bytes(&output, 4265160973);
    assert!(output.contains("a/\\u0040b"));
    assert!(output.contains("\\u0040profile \\u003c!--"));
    assert!(output.contains("\"actual\""));
    assert!(!output.contains("\"wrong\""));
    let large = Finding {
        file: "🦊".repeat(20_000),
        fingerprint: Some("big".into()),
        ..f.clone()
    };
    let large_comment = InlineReviewComment {
        fingerprint: "big".into(),
        path: large.file.clone(),
        ..comment.clone()
    };
    let two = [large, f];
    let batch = [large_comment, comment];
    let output = render_review_body(&ReviewBodyInput {
        findings: &two,
        comments: &batch,
        ..review
    });
    assert!(output.len() <= GITHUB_COMMENT_BODY_LIMIT);
    reference_bytes(&output, 929487603);
    assert!(output.contains("included 1 / omitted 1 of 2 inline comments"));
    assert!(output.contains("src/a.rs:2-3"));
}

#[test]
fn wire_comments_question_literal_pinned_and_bounded() {
    let mut ask = AskResult {
        head_sha: Some(HEAD.into()),
        answer: "<b>@x</b>\r\n\0````".into(),
        citations: vec![AskCitation {
            path: "a (b)/é.rs".into(),
            line: 2,
            end_line: Some(3),
            quote: None,
        }],
        limitations: vec!["<no>".into()],
        status: revu_core::output::wire::AskStatus::Completed,
        repo: None,
        pr: None,
        model: None,
        base_sha: None,
        dropped_citations: 0,
        uncited: false,
        answer_truncated: false,
        usage: Default::default(),
        usage_detail_complete: None,
        cost_usd: 0.0,
        cost_complete: true,
        message: None,
        exit_code: 0,
    };
    reference_bytes(
        &render_question_answer(&ask, "a/b", true).unwrap(),
        1437913438,
    );
    assert!(render_question_answer(&ask, "a/b/c", false).is_err());
    let mut bad = ask.clone();
    bad.head_sha = Some("invalid".into());
    assert!(render_question_answer(&bad, "a/b", false).is_err());
    ask.citations.push(AskCitation {
        path: "../escape".into(),
        line: 1,
        end_line: None,
        quote: None,
    });
    ask.citations.push(AskCitation {
        path: "name".into(),
        line: 2,
        end_line: Some(1),
        quote: None,
    });
    ask.uncited = true;
    let output = render_question_answer(&ask, "a/b", false).unwrap();
    assert_eq!(output.matches("github.com/").count(), 1);
    assert!(output.contains("No validated citations.\nInvalid or excess citations omitted."));
    ask.answer = "🦊".repeat(4001);
    ask.citations = (0..17)
        .map(|_| AskCitation {
            path: "🦊".repeat(1024),
            line: 1,
            end_line: None,
            quote: None,
        })
        .collect();
    let output = render_question_answer(&ask, "a/b", false).unwrap();
    assert!(output.len() <= GITHUB_COMMENT_BODY_LIMIT - 512);
    reference_bytes(&output, 3906901443);
    assert!(output.ends_with("Sections omitted to fit the GitHub comment limit."));
    assert!(!output.contains("Sources:"));
    ask.citations.clear();
    assert!(
        render_question_answer(&ask, "a/b", false)
            .unwrap()
            .contains("Answer truncated.")
    );
}

#[test]
fn wire_comments_approval_modes_and_run_status() {
    use ApprovalRunStatus::*;
    let show = |status, findings: &[Finding]| {
        format_approval(decide_approval(Some(ApprovalMode::Shadow), status, findings).as_ref())
            .unwrap()
    };
    let rejected = Finding {
        verdict: Verdict::False,
        severity: Severity::Critical,
        ..finding()
    };
    assert_eq!(
        show(Completed, &[rejected]),
        "Approval (shadow): would approve — no blocking findings"
    );
    assert_eq!(
        show(Completed, &[finding()]),
        "Approval (shadow): not eligible — 1 blocking finding"
    );
    for (s, reason) in [
        (Partial, "partial"),
        (Refused, "refused"),
        (Aborted, "aborted"),
        (Failed, "failed"),
    ] {
        assert_eq!(
            show(s, &[]),
            format!("Approval (shadow): not eligible — run {reason}")
        );
    }
    assert_eq!(
        format_approval(decide_approval(Some(ApprovalMode::Live), Completed, &[]).as_ref())
            .as_deref(),
        Some("Approval (live): blocked — live approval is not supported in v1")
    );
    assert!(format_approval(decide_approval(None, Completed, &[]).as_ref()).is_none());
}

#[test]
fn wire_comments_source_reads_and_diagnostics() {
    let scratch = TestContext::new().unwrap();
    let root = scratch.root();
    fs::create_dir(root.join("src")).unwrap();
    fs::write(root.join("src/a.rs"), "first\nold\nother\n").unwrap();
    fs::write(root.join("bad"), [0xff]).unwrap();
    fs::write(root.join("big"), vec![b'a'; 1024 * 1024 + 1]).unwrap();
    std::os::unix::fs::symlink(root.join("src/a.rs"), root.join("link")).unwrap();
    for path in ["../escape", "src", "link", "bad", "big"] {
        assert_eq!(read_suggestion_source(root, path, None), None, "{path}");
    }
    let blob = "a5678caae06dd8f5b175dabb5bd9e9f1bc970285";
    for oid in [
        blob,
        "b1650f525aff56e4ca2ff0db984b41809f798a427b5d596c908db1542b9c27b1",
    ] {
        assert_eq!(
            read_suggestion_source(root, "src/a.rs", Some(oid)).as_deref(),
            Some("first\nold\nother\n"),
            "{oid}"
        );
    }
    assert_eq!(read_suggestion_source(root, "src/a.rs", Some(HEAD)), None);
    assert_eq!(
        read_suggestion_source(root, "src/a.rs", Some(&"0".repeat(64))),
        None
    );
    let f = finding();
    let inline = [
        f.clone(),
        Finding {
            file: "missing".into(),
            fingerprint: Some("missing".into()),
            ..f.clone()
        },
        Finding {
            file: "bad".into(),
            fingerprint: Some("bad".into()),
            ..f
        },
    ];
    let hunks = BTreeMap::from([("src/a.rs".into(), vec![SuggestionHunk { start: 2, end: 3 }])]);
    let added = BTreeMap::from([("src/a.rs".into(), BTreeSet::from([2]))]);
    let blobs = BTreeMap::from([
        ("src/a.rs".into(), blob.into()),
        ("bad".into(), HEAD.into()),
    ]);
    let inputs = PrepareSuggestionsInput {
        cwd: root,
        head_sha: HEAD,
        current_head_sha: HEAD,
        inline: &inline,
        full_hunks: &hunks,
        added_lines: &added,
        head_blobs: Some(&blobs),
    };
    let prepared = prepare_inline_suggestions(&inputs);
    assert_eq!(prepared.suggestions.len(), 1);
    assert!(prepared.suggestions[HEAD].committable());
    assert_eq!(
        prepared.diagnostic.as_deref(),
        Some("Inline suggestions: blob_missing=1, unreadable=1.")
    );
    let prepared = prepare_inline_suggestions(&PrepareSuggestionsInput {
        current_head_sha: "stale",
        ..inputs
    });
    assert!(prepared.suggestions.is_empty());
    assert_eq!(
        prepared.diagnostic.as_deref(),
        Some("Inline suggestions: stale_head=3.")
    );
}
