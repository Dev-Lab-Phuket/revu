use super::*;
use revu_tui::theme::{Color, Source};
use std::fs;

#[test]
fn tui_render_ghostty_capability_matches_reference() {
    let temp = tempfile::tempdir().unwrap();
    let config = revu_core::config::parse_config(
        "[tui]\ntheme = 'catppuccin'\n[[repos]]\npath = '~/Development/Groove/kb-themes'",
        None,
        temp.path(),
    )
    .unwrap();
    for (term, colorterm, no_color, expected) in [
        (
            "xterm-ghostty",
            Some("truecolor"),
            None,
            Capability::Truecolor,
        ),
        ("xterm-ghostty", Some("24BIT"), None, Capability::Truecolor),
        ("XTERM-256COLOR", None, None, Capability::Ansi256),
        ("dumb", None, None, Capability::Ansi16),
        (
            "xterm-ghostty",
            Some("truecolor"),
            Some(""),
            Capability::Monochrome,
        ),
        (
            "xterm-ghostty",
            Some("truecolor"),
            Some("0"),
            Capability::Monochrome,
        ),
    ] {
        let app = Appearance::launch(
            &config,
            &temp.path().join("config.toml"),
            temp.path(),
            None,
            false,
            |key| match key {
                "TERM" => Some(term.into()),
                "COLORTERM" => colorterm.map(str::to_owned),
                "NO_COLOR" => no_color.map(str::to_owned),
                "TERM_PROGRAM" => Some("ghostty".into()),
                "CLICOLOR" | "FORCE_COLOR" => Some("0".into()),
                "CLICOLOR_FORCE" => Some("1".into()),
                _ => None,
            },
            &mut |_| {},
        )
        .unwrap();
        assert_eq!(app.theme.capability, expected);
        assert_eq!(app.theme.range_cue(), expected == Capability::Monochrome);
        assert_eq!(
            app.theme.name,
            if expected == Capability::Monochrome {
                "monochrome"
            } else {
                "catppuccin"
            }
        );
    }
}

#[test]
fn tui_render_launch_theme_precedence_and_stderr_diagnostics() {
    let temp = tempfile::tempdir().unwrap();
    let repo = temp.path().join("repo");
    let path = temp.path().join("config.toml");
    let config = revu_core::config::parse_config(
        "[tui]\ntheme = \"github\"\nvariant = \"auto\"\nsyntax_downloads = false",
        None,
        temp.path(),
    )
    .unwrap();
    fs::create_dir_all(repo.join(".revu/themes")).unwrap();
    fs::create_dir(temp.path().join("themes")).unwrap();
    let user = temp.path().join("themes/custom.json");
    let local = repo.join(".revu/themes/custom.json");
    let repair = r##"{"theme":{"text":"#000000","background":"#000000"}}"##;
    fs::write(&user, repair).unwrap();
    fs::write(&local, r##"{"theme":{"text":"#ffffff"}}"##).unwrap();
    let env = |key: &str| match key {
        "REVU_THEME" => Some(" custom ".into()),
        "COLORTERM" => Some("24bit".into()),
        _ => None,
    };
    let mut warnings = Vec::new();
    let app = Appearance::launch(&config, &path, &repo, None, false, env, &mut |warning| {
        warnings.push(warning.to_owned())
    })
    .unwrap();
    assert_eq!(app.theme.source, Source::User);
    assert_eq!(app.theme.capability, Capability::Truecolor);
    assert_eq!(app.theme.variant, Variant::Dark);
    assert_eq!(app.theme.color("fg"), Color::Rgb([255; 3]));
    assert!(
        warnings
            .iter()
            .any(|warning| warning == "warning: theme fg adjusted for contrast")
    );
    assert!(
        Appearance::launch(&config, &path, &repo, None, true, env, &mut |_| {})
            .err()
            .is_some_and(|error| error == "theme contrast adjustment required")
    );
    assert_eq!(
        Appearance::launch(&config, &path, &repo, Some("nord"), false, env, &mut |_| {})
            .unwrap()
            .theme
            .name,
        "nord"
    );
    assert_eq!(
        Appearance::launch(&config, &path, &repo, None, false, |_| None, &mut |_| {})
            .unwrap()
            .theme
            .name,
        "github"
    );
    fs::remove_file(&user).unwrap();
    assert_eq!(
        Appearance::launch(&config, &path, &repo, None, false, env, &mut |_| {})
            .unwrap()
            .theme
            .source,
        Source::Repo
    );
    fs::write(&user, "not json").unwrap();
    assert!(Appearance::launch(&config, &path, &repo, None, false, env, &mut |_| {}).is_err());
    fs::write(&user, r#"{"defs":{"a":"b","b":"a"},"theme":{"text":"a"}}"#).unwrap();
    assert!(
        Appearance::launch(&config, &path, &repo, None, false, env, &mut |_| {})
            .err()
            .is_some_and(|error| error == "theme reference cycle")
    );
    for name in ["../custom", "missing"] {
        assert!(app.resolve_preview(name).is_err());
    }
    let app = Appearance::launch(
        &config,
        &path,
        &repo,
        Some("nord"),
        false,
        |key| (key == "NO_COLOR").then(String::new),
        &mut |_| {},
    )
    .unwrap();
    assert!(
        app.theme
            .colors
            .values()
            .all(|color| *color == Color::Default)
    );
    assert!(app.theme.range_cue());
}

#[test]
fn tui_render_picker_ignores_queued_confirmation_from_earlier_preview() {
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("config.toml");
    let config = revu_core::config::parse_config("", None, temp.path()).unwrap();
    let mut app = Appearance::launch(
        &config,
        &path,
        temp.path(),
        None,
        false,
        |_| None,
        &mut |_| {},
    )
    .unwrap();
    app.begin_picker();
    let previous = app.picker.select("nord");
    assert_eq!(app.picker.confirm(), None);
    let next = app.picker.select("dracula");
    assert!(
        !app.settle_preview(previous, app.resolve_preview("nord"))
            .unwrap()
    );
    assert!(
        !app.settle_preview(next, app.resolve_preview("dracula"))
            .unwrap()
    );
    assert!(!path.exists());
    assert_eq!(app.theme.name, "dracula");
    let confirmed = app.picker.confirm().unwrap();
    assert!(app.save_preview(confirmed).unwrap());
    assert_eq!(
        fs::read_to_string(path).unwrap(),
        "[tui]\ntheme = \"dracula\"\n"
    );
    app.begin_picker();
    let generation = app.picker.select("github");
    app.settle_preview(generation, app.resolve_preview("github"))
        .unwrap();
    app.cancel_picker();
    assert_eq!(app.theme.name, "dracula");
}

#[test]
fn tui_render_picker_save_failure_restores_original_and_accepts_fresh_preview() {
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("config.toml");
    let text = "tui = { theme = \"default\" }\n";
    fs::write(&path, text).unwrap();
    let config = revu_core::config::parse_config(text, None, temp.path()).unwrap();
    let mut app = Appearance::launch(
        &config,
        &path,
        temp.path(),
        None,
        false,
        |_| None,
        &mut |_| {},
    )
    .unwrap();
    app.begin_picker();
    assert!(
        app.picker_lines()
            .iter()
            .any(|line| line.text == "▸ default (active)"
                && line.bg == Some("selection_bg")
                && line.fg == Some("selection_fg"))
    );
    assert!(app.picker_lines()[0].bold);
    assert_eq!(app.picker_lines()[0].fg, Some("heading"));
    let generation = app.picker.select("nord");
    app.settle_preview(generation, app.resolve_preview("nord"))
        .unwrap();
    assert_eq!(app.theme.name, "nord");
    let generation = app.picker.confirm().unwrap();
    assert_eq!(
        app.save_preview(generation),
        Err("unsupported TOML theme layout".into())
    );
    assert_eq!(app.theme.name, "default");
    assert_eq!(fs::read_to_string(&path).unwrap(), text);
    assert!(app.picker.is_open());
    let (generation, name) = app.move_picker(1).unwrap();
    assert_eq!(name, "dracula");
    app.settle_preview(generation, app.resolve_preview(&name))
        .unwrap();
    assert_eq!(app.theme.name, "dracula");
}
