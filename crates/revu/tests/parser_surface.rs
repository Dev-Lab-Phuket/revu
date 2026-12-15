#[path = "../src/cli/mod.rs"]
mod cli;

fn parse(args: &[&str]) -> cli::Outcome {
    cli::evaluate(
        std::iter::once("revu")
            .chain(args.iter().copied())
            .map(Into::into),
        false,
    )
}

#[test]
fn cli_surface_reference_failures() {
    for (args, message, code) in [
        (
            &["--config"][..],
            "error: option '--config <path>' argument missing\n",
            1,
        ),
        (
            &["prs"],
            "error: unknown command 'prs'\n(Did you mean pr?)\n",
            1,
        ),
        (&["pr"], "error: missing required argument 'number'\n", 1),
        (
            &["pr", "--dry-rn"],
            "error: unknown option '--dry-rn'\n(Did you mean --dry-run?)\n",
            1,
        ),
        (
            &["pr", "1", "2", "3"],
            "error: too many arguments for 'pr'. Expected 1 argument but got 3: 1, 2, 3.\n",
            1,
        ),
        (&["pr", "0"], "PR number must be a positive integer\n", 1),
        (&["pr", "-ABC"], "error: unknown option '-ABC'\n", 1),
        (
            &["pr", "1", "--dry-run=false"],
            "error: unknown option '--dry-run=false'\n",
            1,
        ),
        (
            &["runs", "thing"],
            "error: too many arguments for 'runs'. Expected 0 arguments but got 1: thing.\n",
            1,
        ),
        (&["pr", "-1"], "PR number must be a positive integer\n", 1),
        (
            &["pr", "1", "--fix-prompt"],
            "pr --fix-prompt requires --dry-run\n",
            1,
        ),
        (
            &["staged", "--fail-on", "severe"],
            "invalid severity: severe\n",
            1,
        ),
        (
            &["poll", "--once", "--install"],
            "choose only one poll mode\n",
            1,
        ),
        (
            &["skills", "install", "--to"],
            "error: option '--to <target>' argument missing\n",
            1,
        ),
        (
            &["skills", "install", "--to", "--force"],
            "--to must be claude|opencode|codex|universal\n",
            1,
        ),
        (
            &["skills", "install", "--wat"],
            "error: required option '--to <target>' not specified\n",
            1,
        ),
        (
            &["webhook", "serve", "--ack-only", "--execute"],
            "--ack-only and --execute are mutually exclusive\n",
            2,
        ),
        (
            &["decisions", "export"],
            "error: required option '--question <id>' not specified\n",
            1,
        ),
        (
            &[
                "decisions",
                "export",
                "--question",
                "gate",
                "--since",
                "2025-02-29",
            ],
            "--since must contain a valid calendar date\n",
            1,
        ),
        (&["rules"], "error: missing required argument 'files'\n", 1),
        (
            &["prune", "--confirm"],
            "--compact/--confirm require --database\n",
            1,
        ),
        (
            &["prune", "--database", "--compact", "--dry-run"],
            "--compact cannot be combined with --dry-run\n",
            1,
        ),
        (
            &["learnings", "edit", "item"],
            "--statement, --scope, and --pattern are required\n",
            1,
        ),
    ] {
        let result = parse(args);
        assert_eq!(
            (result.stdout.as_str(), result.stderr.as_str(), result.code),
            ("", message, code),
            "{args:?}"
        );
    }
}

#[test]
fn cli_surface_machine_errors() {
    let result = parse(&["auth", "status", "unknown"]);
    assert_eq!(
        result.stdout,
        "Unknown auth provider; supported provider: openai-codex\n"
    );
    assert!(result.stderr.is_empty());
    assert_eq!(result.code, 1);

    let missing_value = parse(&["learnings", "apply", "a", "--json", "--repo"]);
    assert_eq!(
        missing_value.stdout,
        "{\"version\":1,\"status\":\"failed\",\"error\":\"error: option '--repo <path>' argument missing\",\"exitCode\":1}\n"
    );
    assert!(missing_value.stderr.is_empty());
    assert_eq!(missing_value.code, 1);

    let result = parse(&["learnings", "propose", "--json"]);
    assert_eq!(
        result.stdout,
        "{\"version\":1,\"status\":\"failed\",\"error\":\"error: required option '--repo <path>' not specified\",\"exitCode\":1}\n"
    );
    assert!(result.stderr.is_empty());
    assert_eq!(result.code, 1);
}

#[test]
fn cli_surface_ask_question_refusal() {
    let result = parse(&["ask", "1", " "]);
    assert_eq!(
        result.stdout,
        concat!(
            "Ask refused: question must be 1-2000 Unicode code points\n",
            "Limitations: question must be 1-2000 Unicode code points\n",
            "Usage: input=0 cache_read=0 cache_write=0 output=0 reasoning=0 turns=0\n",
            "Cost: $0.000000 (complete)\n",
        )
    );
    assert!(result.stderr.is_empty());
    assert_eq!(result.code, 2);

    let overlong = "é".repeat(2001);
    let json = parse(&["ask", "1", &overlong, "--output-format", "json"]);
    assert_eq!(
        json.stdout,
        concat!(
            "{\"status\":\"refused\",\"run_id\":\"ask\",\"pr\":1,\"answer\":\"\",\"citations\":[],\"dropped_citations\":0,",
            "\"uncited\":true,\"answer_truncated\":false,\"limitations\":[\"question must be 1-2000 Unicode code points\"],",
            "\"usage\":{\"input\":0,\"cache_read\":0,\"cache_write\":0,\"output\":0,\"reasoning\":0,\"turns\":0},",
            "\"cost_usd\":0,\"cost_complete\":true,\"message\":\"question must be 1-2000 Unicode code points\",\"exit_code\":2}\n",
        )
    );
    assert!(json.stderr.is_empty());
    assert_eq!(json.code, 2);
    let stream = parse(&["ask", "1", " ", "--output-format", "stream-json"]);
    let (prefix, stamp) = stream
        .stdout
        .split_once(",\"type\":\"ask.completed\",\"ts\":\"")
        .unwrap();
    assert_eq!(prefix, json.stdout.strip_suffix("}\n").unwrap());
    assert_eq!(stamp.strip_suffix("Z\"}\n").unwrap().len(), 23);
    assert!(stream.stderr.is_empty());
    assert_eq!(stream.code, 2);
}

#[test]
fn cli_surface_unported_dispatch() {
    for args in [
        &["--config", "nonexistent", "pr", "1", "--dry-run"][..],
        &["pr", "1", "--config", "nonexistent", "--post"],
        &["ask", "1", "What changed?"],
        &["tui", "--attach", "--attach-timeout", "2"],
        &["skills", "install", "--to", "codex", "--force"],
        &["doctor", "--deep", "--endpoint", "one", "two"],
        &["webhook", "serve"],
        &["runs", "inspect", "first", "--include-output"],
        &["rules", "migrate", "--dir", "subdir", "--yes"],
        &["rules", "foo.rs", "bar.rs"],
        &[
            "learnings",
            "propose-miss",
            "run",
            "--repo",
            ".",
            "--file",
            "x",
            "--line",
            "2",
            "--commit",
            "0123456789012345678901234567890123456789",
            "--source",
            "human",
            "--external-ref",
            "2",
            "--title",
            "title",
            "--reason",
            "reason",
            "--evidence",
            "evidence",
            "--distinct",
            "a",
            "--distinct",
            "b",
        ],
        &["prune", "--database", "--compact", "--confirm"],
    ] {
        let result = parse(args);
        assert!(result.stdout.is_empty(), "{args:?}: {result:?}");
        assert_eq!(result.code, 1, "{args:?}: {result:?}");
        assert!(
            result
                .stderr
                .ends_with(": not yet implemented in the Rust port\n"),
            "{args:?}: {result:?}"
        );
    }
}

#[test]
fn cli_surface_reference_help_and_version() {
    let expected = concat!(
        "Usage: revu skills install [options]\n\n",
        "Options:\n",
        "  --to <target>  claude, opencode, codex, or universal (home-wide)\n",
        "  --force        replace fixed skill files; preserve siblings\n",
        "  -h, --help     display help for command\n",
    );
    let result = parse(&["skills", "install", "--help"]);
    assert_eq!(
        (result.stdout.as_str(), result.stderr.as_str(), result.code),
        (expected, "", 0)
    );
    let root = parse(&["--help"]);
    assert_eq!(root.code, 0);
    assert!(root.stderr.is_empty());
    assert_eq!(parse(&[]).stderr, root.stdout);
    assert_eq!(parse(&[]).code, 1);
    for args in [&["-V"][..], &["--version"], &["pr", "-V"]] {
        let result = parse(args);
        assert_eq!(
            (result.stdout.as_str(), result.stderr.as_str(), result.code),
            (concat!(env!("CARGO_PKG_VERSION"), "\n"), "", 0)
        );
    }
}

#[test]
fn cli_surface_captured_reference() {
    fn check(directory: &std::path::Path, count: &mut usize) {
        let spec = directory.join("case.json");
        if spec.is_file() {
            let case: serde_json::Value =
                serde_json::from_str(&std::fs::read_to_string(&spec).unwrap()).unwrap();
            let args: Vec<_> = case["args"]
                .as_array()
                .unwrap()
                .iter()
                .map(|arg| arg.as_str().unwrap())
                .collect();
            let result = parse(&args);
            let expected =
                |field| std::fs::read_to_string(directory.join("expected").join(field)).unwrap();
            assert_eq!(
                (result.stdout, result.stderr, result.code),
                (
                    expected("stdout"),
                    expected("stderr"),
                    expected("status").trim().parse().unwrap()
                ),
                "{}: {args:?}",
                directory.display()
            );
            *count += 1;
        } else {
            for entry in std::fs::read_dir(directory).unwrap() {
                let entry = entry.unwrap();
                if entry.file_type().unwrap().is_dir() {
                    check(&entry.path(), count);
                }
            }
        }
    }
    let mut count = 0;
    check(
        &std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/golden/cli_surface"),
        &mut count,
    );
    assert!(count > 0);
}

#[test]
fn cli_surface_entry_point_signature() {
    let _: fn() -> std::process::ExitCode = cli::run;
}
