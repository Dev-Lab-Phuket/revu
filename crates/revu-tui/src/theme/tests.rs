use super::*;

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
