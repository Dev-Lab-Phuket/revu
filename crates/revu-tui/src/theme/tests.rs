use super::*;

#[test]
fn tui_render_finding_surface_all_bundled_variants_and_capabilities() {
    for name in Resolver::default()
        .names()
        .unwrap()
        .into_iter()
        .filter(|name| name != "monochrome")
    {
        for variant in [Variant::Dark, Variant::Light] {
            for capability in [
                Capability::Truecolor,
                Capability::Ansi256,
                Capability::Ansi16,
            ] {
                let theme = Resolver {
                    variant,
                    capability,
                    ..Default::default()
                }
                .load(&name)
                .unwrap();
                assert!(!theme.range_cue(), "{name} {variant:?} {capability:?}");
                for token in [
                    "fg", "accent", "success", "warning", "info", "heading", "muted",
                ] {
                    let color = theme.color(token);
                    match capability {
                        Capability::Ansi16 => assert!(matches!(color, Color::Ansi(0..=15))),
                        Capability::Ansi256 => assert!(matches!(color, Color::Ansi(_))),
                        _ => (),
                    }
                    for bg in ["bg", "finding_bg"] {
                        let ratio =
                            contrast(color.nominal().unwrap(), theme.color(bg).nominal().unwrap());
                        assert!(
                            ratio >= if token == "muted" { 3.0 } else { 4.5 },
                            "{name} {variant:?} {capability:?} {token}/{bg}: {ratio}"
                        );
                    }
                }
            }
        }
    }
}

#[test]
fn tui_render_finding_surface_unknown_and_exhausted_fallback() {
    let temp = revu_core::test_support::TestContext::new().unwrap();
    let resolver = Resolver {
        user_dir: Some(temp.root().to_owned()),
        capability: Capability::Truecolor,
        ..Default::default()
    };
    for (name, asset) in [
        (
            "unknown",
            r##"{"theme":{"background":"none","text":"#ffffff","diffHighlight":"#ffffff"}}"##,
        ),
        (
            "exhausted",
            r##"{"theme":{"background":"#000000","text":"#ffffff","primary":1,"diffHighlight":"#ffffff"}}"##,
        ),
        (
            "unknownText",
            r##"{"theme":{"background":"#000000","text":"none","diffHighlight":"#ffffff"}}"##,
        ),
    ] {
        std::fs::write(temp.root().join(format!("{name}.json")), asset).unwrap();
        let theme = resolver.load(name).unwrap();
        assert!(theme.range_cue(), "{name}");
        assert_eq!(theme.color("finding_bg"), theme.color("bg"));
        assert!(theme.diagnostics.iter().any(|d| d.token == "finding_bg"));
        if name == "exhausted" {
            assert_eq!(theme.color("accent"), Color::Ansi(1));
            assert!(
                Resolver {
                    strict: true,
                    ..resolver.clone()
                }
                .load(name)
                .is_err()
            );
        }
    }
}

#[test]
fn tui_render_explicit_indexed_duplicate_slots_remain_stable() {
    let temp = revu_core::test_support::TestContext::new().unwrap();
    let resolver = Resolver {
        user_dir: Some(temp.root().to_owned()),
        capability: Capability::Ansi256,
        strict: true,
        ..Default::default()
    };
    for (fg, bg, surface) in [
        (15, 0, 236),
        (231, 0, 236),
        (0, 15, 7),
        (16, 15, 7),
        (15, 236, 0),
        (15, 236, 16),
        (0, 7, 15),
        (0, 7, 231),
    ] {
        let mut theme = serde_json::Map::new();
        for &(_, key) in TOKENS {
            theme.insert(key.into(), serde_json::json!(fg));
        }
        theme.insert("background".into(), serde_json::json!(bg));
        theme.insert("backgroundElement".into(), serde_json::json!(bg));
        theme.insert("diffHighlight".into(), serde_json::json!(surface));
        std::fs::write(
            temp.root().join("stable.json"),
            serde_json::json!({ "theme": theme }).to_string(),
        )
        .unwrap();
        let loaded = resolver.load("stable").unwrap();
        assert_eq!(loaded.color("finding_bg"), Color::Ansi(surface));
        for token in [
            "fg",
            "accent",
            "muted",
            "success",
            "warning",
            "info",
            "heading",
            "selection_fg",
        ] {
            assert_eq!(loaded.color(token), Color::Ansi(fg));
        }
        assert!(
            loaded
                .diagnostics
                .iter()
                .all(|d| d.kind != DiagnosticKind::Adjusted)
        );
    }
}

#[test]
fn tui_render_embedded_reference_assets_and_color_capabilities() {
    assert_eq!(
        bundled_bytes("nord"),
        Some(include_bytes!("../../../../themes/nord.json").as_slice())
    );
    assert_eq!(
        Resolver::default().names().unwrap(),
        [
            "catppuccin",
            "default",
            "dracula",
            "github",
            "gruvbox",
            "monochrome",
            "nord",
            "one-dark",
            "solarized",
            "tokyonight"
        ]
    );
    for capability in [
        Capability::Truecolor,
        Capability::Ansi256,
        Capability::Ansi16,
        Capability::Monochrome,
    ] {
        let theme = Resolver {
            capability,
            ..Default::default()
        }
        .load("default")
        .unwrap();
        match capability {
            Capability::Truecolor => assert!(matches!(
                theme.color("fg").terminal(),
                ratatui::style::Color::Rgb(..)
            )),
            Capability::Ansi256 => assert!(matches!(
                theme.color("fg").terminal(),
                ratatui::style::Color::Indexed(_)
            )),
            Capability::Ansi16 => assert!(matches!(theme.color("fg"), Color::Ansi(0..=15))),
            Capability::Monochrome => assert!(
                theme
                    .colors
                    .values()
                    .all(|&color| color.terminal() == ratatui::style::Color::Reset)
            ),
        }
    }
    let no_color = Resolver {
        no_color: true,
        capability: Capability::Truecolor,
        ..Default::default()
    }
    .load("default")
    .unwrap();
    assert_eq!(no_color.source, Source::Monochrome);
    assert!(no_color.range_cue());
}
