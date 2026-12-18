use super::*;
use std::{
    sync::atomic::{AtomicUsize, Ordering},
    time::{Duration, Instant},
};

#[test]
fn tui_render_embedded_parser_catalog_integrity_and_plain_text_fallback() {
    use base64::{Engine, engine::general_purpose::STANDARD};
    use sha2::{Digest, Sha256};
    for (bytes, expected) in [
        (
            catalog::REFERENCE_JSON,
            "48e286d4f8500b61593a813e90896555e88242d994fccc42473769ea9bcccce3",
        ),
        (
            catalog::FILENAMES,
            "9d5ec208c011c040699cba5c94f46b198d716355f03e93d76d1b95ddbb4ab2fc",
        ),
        (
            include_str!("../../assets/syntax/c-sharp.scm"),
            "77cf520a0256a61b66db84b683861d78fdfe4c6724a5cbb7fd6c2eb5b55bc544",
        ),
    ] {
        assert_eq!(
            revu_core::digest::lower_hex(&Sha256::digest(bytes)),
            expected
        );
    }
    let assets = catalog::reference()["assets"].as_object().unwrap();
    assert_eq!(assets.len(), 105);
    assert_eq!(
        entries().filter(|(_, grammar)| grammar.is_some()).count(),
        17
    );
    for asset in assets.values() {
        for part in ["wasm", "highlights"] {
            let Some(part) = asset.get(part) else {
                continue;
            };
            assert!(part["size"].as_u64().is_some_and(|size| size > 0));
            let sha = part["integrity"]
                .as_str()
                .unwrap()
                .strip_prefix("sha256-")
                .unwrap();
            assert_eq!(STANDARD.decode(sha).unwrap().len(), 32);
        }
    }
    let mut session = Session::default();
    for path in [
        "example.cu",
        "example.xml",
        "example.json",
        "example.unknown",
    ] {
        assert!(session.spans(path, "untouched fixture source").is_none());
    }
    assert!(!session.poll());
}

#[test]
fn tui_render_real_grammar_catalog_and_inherited_queries() {
    assert_eq!(
        filetype_for_path("Dir\\Component.TSX"),
        Some("typescriptreact")
    );
    assert_eq!(filetype_for_path("pkg/go.mod"), None);
    assert_eq!(canonical_filetype("C#").as_deref(), Some("c_sharp"));
    assert_eq!(canonical_filetype("xml"), None);
    assert_eq!(ref_query_closure("cuda"), Some(vec!["c", "cpp", "cuda"]));
    assert!(entries().any(|(name, entry)| name == "cuda" && entry.is_none()));
    for (_, grammar) in entries().filter_map(|(name, entry)| entry.map(|entry| (name, entry))) {
        let spans = Loaded::new(grammar)
            .unwrap_or_else(|error| panic!("{}: {error}", grammar.id))
            .highlight(grammar.example);
        assert!(
            spans.iter().any(|span| span.style == Highlight::Comment),
            "{}: {spans:?}",
            grammar.id
        );
        assert!(
            spans.iter().any(|span| span.style == Highlight::Keyword),
            "{}: {spans:?}",
            grammar.id
        );
        assert!(
            spans
                .windows(2)
                .all(|pair| pair[0].bytes.end <= pair[1].bytes.start)
        );
        assert!(
            spans
                .iter()
                .all(|span| grammar.example.get(span.bytes.clone()).is_some())
        );
    }
    let cpp = grammar("cpp").unwrap();
    let spans = Loaded::new(cpp).unwrap().highlight(cpp.example);
    assert!(spans.iter().any(
        |span| span.style == Highlight::Keyword && &cpp.example[span.bytes.clone()] == "return"
    ));
}

#[test]
fn tui_render_syntax_styles_distinguish_keyword_and_comment_without_changing_bytes() {
    use ratatui::style::{Color, Modifier};
    let theme = crate::theme::Resolver {
        capability: crate::theme::Capability::Truecolor,
        ..Default::default()
    }
    .load("default")
    .unwrap();
    let source = "fn demo() { /* 🦀 stays */ }\n";
    let spans = Loaded::new(grammar("rust").unwrap())
        .unwrap()
        .highlight(source);
    let line = styled_line(source, 0..source.len() - 1, &spans, &theme).unwrap();
    assert_eq!(
        line.spans
            .iter()
            .map(|span| span.content.as_ref())
            .collect::<String>(),
        source.trim_end_matches('\n')
    );
    let keyword = line.spans.iter().find(|span| span.content == "fn").unwrap();
    let comment = line
        .spans
        .iter()
        .find(|span| span.content == "/* 🦀 stays */")
        .unwrap();
    assert!(keyword.style.add_modifier.contains(Modifier::BOLD));
    assert!(comment.style.add_modifier.contains(Modifier::ITALIC));
    assert_ne!(keyword.style.fg, comment.style.fg);
    let mono = crate::theme::Resolver {
        no_color: true,
        ..Default::default()
    }
    .load("default")
    .unwrap();
    let monochrome = styled_line(source, 0..source.len() - 1, &spans, &mono).unwrap();
    assert!(
        monochrome
            .spans
            .iter()
            .all(|span| span.style.fg.is_none_or(|color| color == Color::Reset))
    );
}

#[test]
fn tui_render_missing_and_invalid_required_queries_are_not_usable() {
    let rust = grammar("rust").unwrap();
    let missing = Grammar {
        id: rust.id,
        language: rust.language,
        queries: &[],
        example: rust.example,
    };
    assert!(Loaded::new(&missing).is_err());
    let invalid = Grammar {
        queries: &[QuerySource {
            name: "rust",
            text: "(this_node_does_not_exist) @keyword",
        }],
        ..missing
    };
    assert!(Loaded::new(&invalid).is_err());
    let cpp = grammar("cpp").unwrap();
    let missing_parent = Grammar {
        id: cpp.id,
        language: cpp.language,
        queries: &cpp.queries[1..],
        example: cpp.example,
    };
    assert!(Loaded::new(&missing_parent).is_err());
}

#[test]
fn tui_render_async_grammar_ready_preserves_current_excerpt_and_failed_load_is_memoized() {
    static ATTEMPTS: AtomicUsize = AtomicUsize::new(0);
    static RELEASE: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
    fn load(grammar: &Grammar) -> Result<Loaded, String> {
        if grammar.id == "go" {
            ATTEMPTS.fetch_add(1, Ordering::SeqCst);
            return Err("unusable".into());
        }
        let start = Instant::now();
        while !RELEASE.load(Ordering::SeqCst) && start.elapsed() < Duration::from_secs(2) {
            thread::park_timeout(Duration::from_millis(1));
        }
        Loaded::new(grammar)
    }
    let mut session = Session::with_loader(load);
    assert!(session.spans("a.rs", "// previous excerpt").is_none());
    assert!(session.spans("b.rs", "fn current() {}").is_none());
    assert!(!session.poll());
    RELEASE.store(true, Ordering::SeqCst);
    let start = Instant::now();
    while !session.poll() && start.elapsed() < Duration::from_secs(2) {
        thread::park_timeout(Duration::from_millis(1));
    }
    let current = "fn current() {}";
    assert!(
        session
            .spans("b.rs", current)
            .unwrap()
            .iter()
            .any(|span| span.style == Highlight::Keyword && &current[span.bytes.clone()] == "fn")
    );
    for _ in 0..100 {
        assert!(session.spans("main.go", "package main").is_none());
        session.poll();
        if ATTEMPTS.load(Ordering::SeqCst) != 0 {
            break;
        }
        thread::park_timeout(Duration::from_millis(1));
    }
    for _ in 0..10 {
        session.poll();
        assert!(session.spans("main.go", "package main").is_none());
    }
    assert_eq!(ATTEMPTS.load(Ordering::SeqCst), 1);
}
