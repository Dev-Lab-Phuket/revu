use revu_core::test_support::TestContext;
use std::{
    fs,
    io::Write,
    os::unix::fs::{OpenOptionsExt, PermissionsExt},
    path::{Path, PathBuf},
    process::{Command, Output},
};

const STORAGE: &str = "Codex auth storage unavailable or unsafe; verify ownership, a private directory (0700; chmod 700) and single-link regular file (0600; chmod 600); no symlinks or repository paths";
const LOCAL_LOGOUT: &str = "openai-codex: local credentials removed; upstream session not revoked";
const SIGNED_OUT: &str = "openai-codex: not logged in (optional; API reviews are unaffected)";

fn cli(context: &TestContext, xdg: &Path, args: &[&str]) -> Output {
    Command::new(env!("CARGO_BIN_EXE_revu"))
        .env_clear()
        .env("HOME", &context.home)
        .env("XDG_CONFIG_HOME", xdg)
        .env("CI", "1")
        .env("REVU_LIVE_OPENAI_CODEX", "1")
        .env("REVU_STATE_PATH", &context.state)
        .env("OPENAI_API_KEY", "fixture-must-not-substitute")
        .current_dir(&context.home)
        .args(args)
        .output()
        .unwrap()
}
fn write(path: &Path, text: &str) {
    let parent = path.parent().unwrap();
    fs::create_dir_all(parent).unwrap();
    fs::set_permissions(parent, fs::Permissions::from_mode(0o700)).unwrap();
    fs::OpenOptions::new()
        .create_new(true)
        .write(true)
        .mode(0o600)
        .open(path)
        .unwrap()
        .write_all(text.as_bytes())
        .unwrap();
}
fn expect(output: Output, code: i32, stdout: &str) {
    assert_eq!(output.status.code(), Some(code));
    assert_eq!(
        String::from_utf8(output.stdout).unwrap(),
        format!("{stdout}\n")
    );
    assert!(output.stderr.is_empty());
}

#[test]
fn codex_auth_doctor_is_offline_even_with_live_opt_in_in_ci() {
    let context = TestContext::new_private_ancestors().unwrap();
    let output = cli(
        &context,
        &context.home,
        &[
            "doctor",
            "--deep",
            "--endpoint",
            "one",
            "two",
            "--model-probe",
            "test/model",
        ],
    );
    assert_eq!(output.status.code(), Some(1));
    assert!(output.stderr.is_empty());
    let text = String::from_utf8(output.stdout).unwrap();
    assert!(text.contains("[pass] native:openai-codex:"));
    assert!(text.contains("[warn] codex-deep: Subscription probe not dispatched:"));
    assert!(!text.contains("codex-deep:one"));
    assert!(!text.contains("codex-deep:two"));
    assert!(text.contains("[fail] runner: no direct models configured"));
    assert!(!text.contains("[pass] model-probe:"));
    assert!(!text.contains("accounting"));
    assert!(!context.state.exists());
    assert!(!context.home.join(".config").exists());
}

#[test]
fn codex_auth_default_is_home_relative_and_never_uses_environment_or_xdg_credentials() {
    let context = TestContext::new_private_ancestors().unwrap();
    let xdg = context.home.join("different-xdg");
    let home_path = context
        .home
        .join(".config/revu/auth-owner/openai-codex.json");
    let xdg_path = xdg.join("revu/auth-owner/openai-codex.json");
    let legacy = context.home.join(".config/revu/auth/openai-codex.json");
    write(&xdg_path, "do not read or remove");
    write(&legacy, "do not read or remove");
    expect(cli(&context, &xdg, &["auth", "status"]), 0, SIGNED_OUT);
    for command in ["login", "logout"] {
        let result = cli(&context, &xdg, &["auth", command]);
        assert_eq!(result.status.code(), Some(1));
        assert!(result.stdout.is_empty());
        assert_eq!(
            result.stderr,
            b"error: missing required argument 'provider'\n"
        );
    }
    write(
        &home_path,
        r#"{"access":"fixture","refresh":"fixture","expires":0,"accountId":"ab"}"#,
    );
    expect(
        cli(&context, &xdg, &["auth", "status"]),
        0,
        "openai-codex: logged in; expiry 1970-01-01T00:00:00.000Z (expired); permissions owned 0700 directory / 0600 file",
    );
    expect(
        cli(&context, &xdg, &["auth", "status", "unknown"]),
        1,
        "Unknown auth provider; supported provider: openai-codex",
    );
    expect(
        cli(&context, &xdg, &["auth", "login", "openai-codex"]),
        1,
        "Codex login requires an interactive owner terminal outside CI",
    );
    fs::write(&home_path, "corrupt private record").unwrap();
    expect(cli(&context, &xdg, &["auth", "status"]), 1, STORAGE);
    for _ in 0..2 {
        expect(
            cli(&context, &xdg, &["auth", "logout", "openai-codex"]),
            0,
            LOCAL_LOGOUT,
        );
    }
    assert!(!home_path.exists());
    assert_eq!(
        fs::read_to_string(xdg_path).unwrap(),
        "do not read or remove"
    );
    assert_eq!(fs::read_to_string(legacy).unwrap(), "do not read or remove");
}

#[test]
fn codex_auth_status_coalesces_aliases_and_selected_logout_leaves_other_stores_intact() {
    let context = TestContext::new_private_ancestors().unwrap();
    let xdg: PathBuf = context.home.join("xdg");
    let primary = context.home.join("primary/auth.json");
    let other = context.home.join("other/auth.json");
    let path = xdg.join("revu/config.toml");
    write(
        &path,
        r#"
[engine.direct.endpoints.one]
transport = "openai-codex"
auth_file = "~/primary/auth.json"
[engine.direct.endpoints.alias]
transport = "openai-codex"
auth_file = "~/primary/./auth.json"
[engine.direct.endpoints.other]
transport = "openai-codex"
auth_file = "~/other/auth.json"
"#,
    );
    write(&primary, "corrupt selected record");
    write(
        &other,
        r#"{"access":"private-access-canary","refresh":"private-refresh-canary","expires":0,"accountId":"private-account-Z9Y8"}"#,
    );
    let status = cli(&context, &xdg, &["auth", "status"]);
    let stdout = std::str::from_utf8(&status.stdout).unwrap();
    for canary in [
        "private-account-Z9Y8",
        "Z9Y8",
        "private-access-canary",
        "private-refresh-canary",
    ] {
        assert!(!stdout.contains(canary));
    }
    expect(
        status,
        1,
        &format!(
            "[one, alias] {STORAGE}\n[other] openai-codex: logged in; expiry 1970-01-01T00:00:00.000Z (expired); permissions owned 0700 directory / 0600 file"
        ),
    );
    expect(
        cli(&context, &xdg, &["auth", "logout", "openai-codex"]),
        1,
        "Multiple Codex auth stores configured; select --endpoint for login/logout",
    );
    expect(
        cli(
            &context,
            &xdg,
            &["auth", "logout", "openai-codex", "--endpoint", "unknown"],
        ),
        1,
        "Unknown openai-codex endpoint; select a trusted configured --endpoint",
    );
    let other_before = fs::read(&other).unwrap();
    for _ in 0..2 {
        expect(
            cli(
                &context,
                &xdg,
                &["auth", "logout", "openai-codex", "--endpoint", "alias"],
            ),
            0,
            LOCAL_LOGOUT,
        );
        assert!(!primary.exists());
        assert_eq!(fs::read(&other).unwrap(), other_before);
    }
    expect(
        cli(
            &context,
            &xdg,
            &["auth", "status", "openai-codex", "--endpoint", "one"],
        ),
        0,
        SIGNED_OUT,
    );
}
