use revu_core::child_env::{ChildEnv, sanitized_child_env, sanitized_git_env};
use revu_core::control::{has_control, has_unsafe_text_control};
use revu_core::path::{
    canonical_path, canonical_repo_paths, expand_path, is_repo_relative_path, parse_github_origin,
};
use revu_core::test_support::TestContext;
use std::os::unix::fs::symlink;

#[test]
fn foundation_path_and_control_guards() {
    for path in [
        "",
        "~",
        "~/x",
        "/abs",
        "C:\\x",
        "c:relative",
        "\\\\server\\share",
        "a\\..\\b",
        "../x",
        "a/../b",
    ] {
        assert!(!is_repo_relative_path(path), "{path}");
    }
    for path in ["src/file.rs", "./file", "..bak/file", "a..b", "a\\b"] {
        assert!(is_repo_relative_path(path), "{path}");
    }
    for point in 0..=160 {
        let ch = char::from_u32(point).unwrap().to_string();
        assert_eq!(
            has_control(&ch),
            point <= 31 || (127..=159).contains(&point)
        );
        assert_eq!(
            has_unsafe_text_control(&ch),
            (point <= 31 && !matches!(point, 9 | 10 | 13)) || (127..=159).contains(&point)
        );
    }
}

#[test]
fn foundation_path_canonicalization_git_and_child_env() {
    let fixture = TestContext::new().unwrap();
    let home = Some(fixture.home.as_path());
    let cwd = fixture.root();
    assert_eq!(expand_path("~", home, cwd), fixture.home);
    assert_eq!(
        expand_path("~/child", home, cwd),
        fixture.home.join("child")
    );
    assert_eq!(
        expand_path("relative/../missing", home, cwd),
        cwd.join("missing")
    );
    let link = cwd.join("alias");
    symlink(&fixture.repo, &link).unwrap();
    assert_eq!(canonical_path("alias", home, cwd), fixture.repo);
    assert_eq!(canonical_path("missing", home, cwd), cwd.join("missing"));
    assert!(!cwd.join("missing").exists());
    let mut env = ChildEnv::from_iter([
        ("CONTEXT7_API_KEY".into(), "fixture".into()),
        ("GIT_DIR".into(), "bad".into()),
        ("HTTPS_PROXY".into(), "ambient".into()),
        ("HOME".into(), fixture.home.as_os_str().into()),
        ("PATH".into(), "/usr/bin:/bin".into()),
    ]);
    assert_eq!(sanitized_child_env(&env).len(), env.len() - 1);
    assert_eq!(sanitized_git_env(&env).len(), env.len() - 2);
    env.remove(std::ffi::OsStr::new("HTTPS_PROXY"));
    fixture.git(&["init", "-q"]).unwrap();
    let paths = ["alias".into()];
    assert_eq!(canonical_repo_paths(&paths, home, cwd, &env).len(), 1);
    for url in [
        "https://github.com/Owner/Repo.git",
        "ssh://git@github.com/Owner/Repo.git/",
        "git@github.com:Owner/Repo",
    ] {
        fixture.git(&["config", "remote.origin.url", url]).unwrap();
        let mapping = canonical_repo_paths(&paths, home, cwd, &env);
        assert_eq!(mapping["owner/repo"], fixture.repo);
        assert_eq!(mapping[link.to_str().unwrap()], fixture.repo);
    }
    fixture
        .git(&[
            "config",
            "remote.origin.url",
            "https://example.com/Owner/Repo",
        ])
        .unwrap();
    assert!(parse_github_origin("https://example.com/Owner/Repo").is_err());
    assert_eq!(canonical_repo_paths(&paths, home, cwd, &env).len(), 1);
}
