use super::*;
use std::{
    fs::{self, Permissions},
    os::unix::fs::{PermissionsExt, symlink},
};

#[test]
fn tui_render_theme_save_keeps_format_mode_and_concurrent_edit() {
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("config.toml");
    let input =
        "# config\r\n[tui] # prefs\r\n  theme  =  \"default\"  # keep\r\nvariant = \"auto\"\r\n";
    fs::write(&path, input).unwrap();
    fs::set_permissions(&path, Permissions::from_mode(0o640)).unwrap();
    write_theme(&path, "nord", || {}).unwrap();
    assert_eq!(
        fs::read_to_string(&path).unwrap(),
        input.replace("default", "nord")
    );
    assert_eq!(
        fs::metadata(&path).unwrap().permissions().mode() & 0o777,
        0o640
    );
    let concurrent = input.replace("default", "github");
    assert_eq!(
        write_theme(&path, "dracula", || fs::write(&path, &concurrent).unwrap()),
        Err(CHANGED.into())
    );
    assert_eq!(fs::read_to_string(&path).unwrap(), concurrent);
    let bare_cr = "first = 1\r[tui]\rtheme = \"nord\" # keep\r";
    fs::write(&path, bare_cr).unwrap();
    write_theme(&path, "github", || {}).unwrap();
    assert_eq!(
        fs::read_to_string(&path).unwrap(),
        bare_cr.replace("nord", "github")
    );
}

#[test]
fn tui_render_theme_save_rejects_symlinks_and_unsupported_layout() {
    let temp = tempfile::tempdir().unwrap();
    let real = temp.path().join("real");
    let config = temp.path().join("config.toml");
    fs::write(&real, "tui = { theme = \"nord\" }\n").unwrap();
    symlink(&real, &config).unwrap();
    assert!(write_theme(&config, "github", || {}).is_err());
    assert_eq!(write_theme(&real, "github", || {}), Err(UNSUPPORTED.into()));
    assert_eq!(
        fs::read_to_string(real).unwrap(),
        "tui = { theme = \"nord\" }\n"
    );
}
